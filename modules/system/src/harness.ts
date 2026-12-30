import { rmSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertCleanState } from "./clean.ts";
import { LogScanner, type LogFinding, type StderrAllow } from "./log-scanner.ts";
import { ManagedProcess, ProcessManager, onHardExit } from "./process-manager.ts";
import { buildServiceEnv, loadProfile, type Profile } from "./profile.ts";
import { Rows } from "./rows.ts";
import { SystemDb } from "./system-db.ts";
import { freePort } from "./util.ts";
import { FakeWorld } from "./world/fake-world.ts";
import { registerAllVendors, type WorldVendors } from "./world/vendors/index.ts";

export interface SystemOptions {
  /** Kort navn som havner i tmp-mappen (kun for lesbarhet). */
  readonly label: string;
  /** Profil under infra/local/profiles (standard: baseline). */
  readonly profile?: string;
  /** Ekstra env KUN til den innledende migrate-kjøringen (kun navn i `SERVICE_ENV.migrate`). */
  readonly migrateFlags?: Readonly<Record<string, string>>;
}

export interface StartOptions {
  /** Flyt-flagg: kun navn som står i `SERVICE_ENV[service]` (valideres), overstyrer profilen. */
  readonly flags?: Readonly<Record<string, string>>;
  readonly name?: string;
  /** Start denne prosessen med en ANNEN profil enn systemets (tilbakerulling: samme database, færre flagg). Profilens faste stderr-tillatelser legges til. */
  readonly profile?: string;
  /** Klokkeforskyvningen installeres før applikasjonen lastes, så `shiftTime` også flytter rategrensene (de måler med den monotone klokken, som da forskyves sammen med `Date`). */
  readonly earlyClock?: boolean;
}

export interface ApiHandle {
  readonly proc: ManagedProcess;
  readonly port: number;
  readonly baseUrl: string;
  readonly traceFile: string;
}

/**
 * Stderr-linjer en ren kjøring av profilen alltid har (alt annet på stderr er en feil, se `LogScanner.failures`). Tom standard: en profil uten
 * oppføring tillater ingenting.
 */
const CONSTITUTION_UNSIGNED: StderrAllow = {
  msg: "ev0_constitution_boot",
  match: { status: "not_verified", code: "constitution_unsigned" },
  reason: "JARVIS_ENV=dev uten signert konstitusjon; oppstarten melder dette som advarsel (stderr), og det er forventet"
};

/** WP-SECFIX28 (D-534 d): det finnes ingen innebygd Google-adresse, så en prosess uten `JARVIS_GOOGLE_ACCOUNT` varsler ved oppstart (Gmail/Kalender er AV). Baseline setter ingen konto. */
const GOOGLE_ACCOUNT_UNSET: StderrAllow = {
  msg: "google_account_not_configured",
  match: { env: "JARVIS_GOOGLE_ACCOUNT" },
  reason: "profil uten Google-konto: Gmail/Kalender er AV og oppstartsvarselet er forventet (D-534 d)"
};

const PROFILE_STDERR_ALLOW: Readonly<Record<string, readonly StderrAllow[]>> = {
  baseline: [CONSTITUTION_UNSIGNED, GOOGLE_ACCOUNT_UNSET],
  full: [
    CONSTITUTION_UNSIGNED,
    ...["JARVIS_GOOGLE_CLIENT_ID", "JARVIS_GOOGLE_CLIENT_SECRET"].map((ref) => ({
      msg: "credential_env_fallback_deprecated",
      match: { ref },
      reason: "full uten Infisical-hvelv: Google-klienten leses fra miljøet, og den dokumenterte utfasingsmeldingen er forventet"
    }))
  ]
};

/**
 * Et helt testsystem: ekte embedded Postgres (ekte migrering), FakeWorld for alle ytre grenser og de ekte api-/worker-prosessene
 * (`apps/api/src/main.ts`, `worker-main.ts`) startet med nøyaktig env fra `SERVICE_ENV[service]` + profil. Én instans per testfil.
 */
export class System {
  readonly tmp: string;
  readonly profile: Profile;
  readonly world: FakeWorld;
  readonly vendors: WorldVendors;
  readonly procs: ProcessManager;
  readonly db: SystemDb;
  readonly rows: Rows;
  /** Kjente test-hemmeligheter (kanarier) og hemmelighetsmønstre: den som lager en hemmelighet (databasen, OwnerDevice) melder den hit selv. */
  readonly scanner: LogScanner;
  readonly timings: Record<string, number> = {};
  readonly #stderrAllow: StderrAllow[];
  readonly #allowedExits = new Set<string>();
  readonly #refusedCli = new Set<string>();
  readonly #unhook: () => void;
  #stopped = false;

  private constructor(tmp: string, profile: Profile, world: FakeWorld, vendors: WorldVendors, procs: ProcessManager, db: SystemDb, scanner: LogScanner, unhook: () => void) {
    this.tmp = tmp;
    this.profile = profile;
    this.world = world;
    this.vendors = vendors;
    this.procs = procs;
    this.db = db;
    this.rows = new Rows(db);
    this.scanner = scanner;
    this.#unhook = unhook;
    this.#stderrAllow = [...(PROFILE_STDERR_ALLOW[profile.name] ?? [])];
  }

  /** Reglene som akkurat nå tillater en stderr-linje (profilens faste + de flyten selv har lagt til). */
  stderrAllowRules(): readonly StderrAllow[] {
    return [...this.#stderrAllow];
  }

  /**
   * En flyt som med vilje utløser en feillinje på stderr (for eksempel et databaseutfall) tillater den her, med årsak. Reglene gjelder fra nå og
   * ut kjøringen; en flyt bør først vise at linjen faktisk ble sett (`startupFailures()`), så tillatelsen aldri skjuler en tom detektor.
   */
  allowStderr(rule: StderrAllow): void {
    if (rule.msg.trim() === "") throw new Error("stderr_allow_needs_msg");
    if (rule.reason.trim().length < 12) throw new Error(`stderr_allow_needs_reason:${rule.msg}`);
    this.#stderrAllow.push(rule);
  }

  static async create(options: SystemOptions): Promise<System> {
    const started = Date.now();
    const tmp = await mkdtemp(join(tmpdir(), `jarvis-sys-${options.label.replace(/[^a-z0-9-]/gi, "")}-`));
    await mkdir(join(tmp, "home"), { recursive: true });
    const profile = loadProfile(options.profile ?? "baseline");
    const world = await FakeWorld.start();
    const vendors = registerAllVendors(world);
    const procs = new ProcessManager(world, join(tmp, "logs"));
    const scanner = new LogScanner();
    // Nødopprydding av tmp hvis testløperen avsluttes uten `stop()` (se `onHardExit`): samme regel som `stop()` (SYS_KEEP_TMP=1 beholder mappen).
    const unhook = onHardExit(() => {
      if (process.env["SYS_KEEP_TMP"] !== "1") rmSync(tmp, { recursive: true, force: true });
    });
    let db: SystemDb;
    try {
      db = await SystemDb.start({ world, procs, profile, tmp, secrets: scanner, ...(options.migrateFlags === undefined ? {} : { migrateFlags: options.migrateFlags }) });
    } catch (error) {
      await procs.stopAll().catch(() => undefined);
      await world.stop().catch(() => undefined);
      await rm(tmp, { recursive: true, force: true });
      unhook();
      throw error;
    }
    const system = new System(tmp, profile, world, vendors, procs, db, scanner, unhook);
    system.timings["db_ready_ms"] = Date.now() - started;
    return system;
  }

  #ownerEnv(): Record<string, string> {
    return { JARVIS_TENANT_ID: this.db.owner.tenantId, JARVIS_OWNER_PERSON_ID: this.db.owner.personId, JARVIS_OWNER_NAME: this.db.owner.name };
  }

  /** Profilen en prosess startes med: systemets, eller en annen (da med den profilens faste stderr-tillatelser i tillegg). */
  #profileFor(name: string | undefined): Profile {
    if (name === undefined || name === this.profile.name) return this.profile;
    const profile = loadProfile(name);
    for (const rule of PROFILE_STDERR_ALLOW[profile.name] ?? []) this.#stderrAllow.push(rule);
    return profile;
  }

  /** Ekte `main.ts`: `/live`, `/health` og `/ready` svarer 200 og loggfrasen «jarvis-api listening» er sett før start regnes som ferdig. */
  async startApi(options: StartOptions = {}): Promise<ApiHandle> {
    const started = Date.now();
    const name = options.name ?? "api";
    const traceFile = join(this.tmp, `${name}.traces.jsonl`);
    const profile = this.#profileFor(options.profile);
    const envFor = (port: number): Record<string, string> =>
      buildServiceEnv({
        service: "api",
        profile,
        infra: this.db.infraEnv(),
        serviceEnv: { ...this.db.runtimeServiceEnv(), ...this.#ownerEnv(), JARVIS_API_PORT: String(port), JARVIS_TRACE_FILE: traceFile, ...(options.flags ?? {}) }
      });
    const readinessFor = (port: number) => ({ phrase: "jarvis-api listening", http: { port, paths: ["/live", "/health", "/ready"] } });
    // Et nytt startforsøk (etter EADDRINUSE eller tidsfrist) får en NY port: å prøve den som allerede var tatt feiler like sikkert hver gang.
    let port = await freePort();
    const cwd = join(this.tmp, `cwd-${name}`);
    await mkdir(cwd, { recursive: true });
    const proc = await this.procs.spawn({
      name, service: "api", entry: "main.ts", env: envFor(port), cwd, readiness: readinessFor(port), ...(options.earlyClock === true ? { earlyClock: true } : {}),
      perAttempt: async (attempt) => {
        if (attempt > 0) port = await freePort();
        return { env: envFor(port), readiness: readinessFor(port) };
      }
    });
    this.timings[`${name}_boot_ms`] = Date.now() - started;
    return { proc, port, baseUrl: `http://127.0.0.1:${port}`, traceFile };
  }

  /**
   * Ekte `main.ts` UTEN databasekonfig (verken vert eller passord): «helse-modus», uten avhengigheter. Kun port og sporfil går inn (PATH/HOME som ellers), så prosessen får aldri en tilkobling å prøve. Brukes der en flyt skal
   * vise at en ukonfigurert api aldri later som den virker (OP-06).
   */
  async startApiWithoutDatabase(name = "api-no-db"): Promise<ApiHandle> {
    const started = Date.now();
    const traceFile = join(this.tmp, `${name}.traces.jsonl`);
    const infra = this.db.infraEnv();
    const envFor = (port: number): Record<string, string> =>
      buildServiceEnv({ service: "api", profile: this.profile, infra: { PATH: infra["PATH"] as string, HOME: infra["HOME"] as string }, serviceEnv: { JARVIS_API_PORT: String(port), JARVIS_TRACE_FILE: traceFile } });
    const readinessFor = (port: number) => ({ phrase: "jarvis-api listening", http: { port, paths: ["/live", "/health", "/ready"] } });
    let port = await freePort();
    const cwd = join(this.tmp, `cwd-${name}`);
    await mkdir(cwd, { recursive: true });
    const proc = await this.procs.spawn({
      name, service: "api", entry: "main.ts", env: envFor(port), cwd, readiness: readinessFor(port),
      perAttempt: async (attempt) => {
        if (attempt > 0) port = await freePort();
        return { env: envFor(port), readiness: readinessFor(port) };
      }
    });
    this.timings[`${name}_boot_ms`] = Date.now() - started;
    return { proc, port, baseUrl: `http://127.0.0.1:${port}`, traceFile };
  }

  /**
   * Ekte `main.ts` MED databasekonfig, men mot en port der ingenting lytter (død base ved oppstart): en annen vei enn helse-modus. Prosessen skal aldri komme opp; den avsluttede prosessen returneres
   * sammen med porten den forsøkte (til en smal stderr-tillatelse). Kaster hvis den likevel startet (OP-06).
   */
  async startApiWithDeadDatabase(name = "api-dead-db"): Promise<{ proc: ManagedProcess; dbPort: number }> {
    const dbPort = await freePort();
    const port = await freePort();
    const env = buildServiceEnv({
      service: "api",
      profile: this.profile,
      infra: { ...this.db.infraEnv(), JARVIS_DB_PORT: String(dbPort) },
      serviceEnv: { ...this.db.runtimeServiceEnv(), ...this.#ownerEnv(), JARVIS_API_PORT: String(port), JARVIS_TRACE_FILE: join(this.tmp, `${name}.traces.jsonl`) }
    });
    const cwd = join(this.tmp, `cwd-${name}`);
    await mkdir(cwd, { recursive: true });
    const proc = this.procs.create({ name, service: "api", entry: "main.ts", env, cwd, readiness: { phrase: "jarvis-api listening", http: { port, paths: ["/live"] } } });
    if (await proc.start().then(() => true, () => false)) throw new Error(`api_started_with_dead_database:${name}`);
    return { proc, dbPort };
  }

  /** Ekte `worker-main.ts`: logger «jarvis-worker started». */
  async startWorker(options: StartOptions = {}): Promise<ManagedProcess> {
    const started = Date.now();
    const name = options.name ?? "worker";
    const env = buildServiceEnv({
      service: "worker",
      profile: this.#profileFor(options.profile),
      infra: this.db.infraEnv(),
      serviceEnv: { ...this.db.runtimeServiceEnv(), ...this.#ownerEnv(), JARVIS_TRACE_FILE: join(this.tmp, `${name}.traces.jsonl`), ...(options.flags ?? {}) }
    });
    const cwd = join(this.tmp, `cwd-${name}`);
    await mkdir(cwd, { recursive: true });
    const proc = await this.procs.spawn({ name, service: "worker", entry: "worker-main.ts", env, cwd, readiness: { phrase: "jarvis-worker started" }, ...(options.earlyClock === true ? { earlyClock: true } : {}) });
    this.timings[`${name}_boot_ms`] = Date.now() - started;
    return proc;
  }

  /** Funn i prosessloggene (hemmelighetsmønstre + kjente test-hemmeligheter). */
  async scanLogs(): Promise<LogFinding[]> {
    for (const p of this.procs.list()) await p.flush();
    return this.scanner.scanFiles(this.procs.list().map((p) => p.logFile));
  }

  /**
   * Feillinjer i alle prosesslogger, alle generasjoner (stdout og stderr): feilmønstre i begge kanaler, og ALT på stderr som ikke er tillatt
   * (se `StderrAllow`). Tom liste = ren kjøring.
   */
  async startupFailures(): Promise<string[]> {
    for (const p of this.procs.list()) await p.flush();
    return this.procs.list().filter((p) => !this.#refusedCli.has(p.spec.name)).flatMap((p) => [
      ...this.scanner.failures({ all: p.allOutput(), stderr: p.allStderr() }, this.#stderrAllow).map((line) => `${p.spec.name}: ${line}`),
      // En prosess som døde uten at harnessen stoppet den (OOM, krasj uten logglinje, drap utenfra) etterlater ingen feillinje: dødsfallet selv er funnet.
      ...(this.#allowedExits.has(p.spec.name) ? [] : p.unexpectedExits().map((exit) => `${p.spec.name}: process_exited_unexpectedly code=${exit.code} signal=${exit.signal}`))
    ]);
  }

  /**
   * En flyt som MED VILJE dreper en prosess (for eksempel en worker som SIGKILLes for å vise at systemet tåler det) tillater dødsfallet her, med
   * årsak. Gjelder navngitt prosess (alle generasjoner) fra nå og ut kjøringen; ukjent navn kaster, så en skrivefeil aldri blir en stille tillatelse.
   */
  allowProcessExit(name: string, reason: string): void {
    this.procs.get(name);
    if (reason.trim().length < 12) throw new Error(`process_exit_allow_needs_reason:${name}`);
    this.#allowedExits.add(name);
  }

  /**
   * En eier-CLI som MED VILJE avvises (annen avslutningskode enn 0, med forklaringen på stderr) tillates her, med årsak: den navngitte prosessens
   * feillinjer og dødsfall er da ventet. Gjelder KUN engangs-CLI-er (tjenesten `migrate`), aldri api eller worker; ukjent navn kaster, og utgående
   * trafikk og hemmelighetsskanningen (`assertClean`) kontrolleres fortsatt for den.
   */
  allowRefusedCli(name: string, reason: string): void {
    if (this.procs.get(name).spec.service !== "migrate") throw new Error(`cli_refusal_allow_only_for_cli:${name}`);
    if (reason.trim().length < 12) throw new Error(`cli_refusal_allow_needs_reason:${name}`);
    this.#refusedCli.add(name);
  }

  /** Flytens sluttkontroll (L4): ingen uventet utgående trafikk, ingen hemmeligheter i prosessloggene. Kaster med detaljer. */
  async assertClean(): Promise<void> {
    await assertCleanState({ world: this.world, collect: () => this.procs.collectEgress(), scan: () => this.scanLogs() });
  }

  /** Stopper alt (prosessgrupper, FakeWorld, Postgres) og rydder tmp. Samler feil i stedet for å la en stoppe de andre. */
  async stop(): Promise<void> {
    if (this.#stopped) return;
    this.#stopped = true;
    const errors: string[] = [];
    await this.procs.stopAll().catch((e: Error) => errors.push(e.message));
    await this.world.stop().catch((e: Error) => errors.push(e.message));
    await this.db.stop().catch((e: Error) => errors.push(e.message));
    if (process.env["SYS_KEEP_TMP"] !== "1") await rm(this.tmp, { recursive: true, force: true }).catch((e: Error) => errors.push(e.message));
    if (errors.length === 0) this.#unhook();
    if (errors.length > 0) throw new Error(`system_stop_feilet:\n${errors.join("\n")}`);
  }
}
