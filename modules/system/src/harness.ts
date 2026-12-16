import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LogScanner, type LogFinding } from "./log-scanner.ts";
import { ManagedProcess, ProcessManager } from "./process-manager.ts";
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
}

export interface StartOptions {
  /** Flyt-flagg: kun navn som står i `SERVICE_ENV[service]` (valideres), overstyrer profilen. */
  readonly flags?: Readonly<Record<string, string>>;
  readonly name?: string;
}

export interface ApiHandle {
  readonly proc: ManagedProcess;
  readonly port: number;
  readonly baseUrl: string;
  readonly traceFile: string;
}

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
  readonly scanner = new LogScanner();
  readonly timings: Record<string, number> = {};
  #stopped = false;

  private constructor(tmp: string, profile: Profile, world: FakeWorld, vendors: WorldVendors, procs: ProcessManager, db: SystemDb) {
    this.tmp = tmp;
    this.profile = profile;
    this.world = world;
    this.vendors = vendors;
    this.procs = procs;
    this.db = db;
    this.rows = new Rows(db);
    this.scanner.addCanary("db_runtime_password", db.runtimePassword);
  }

  static async create(options: SystemOptions): Promise<System> {
    const started = Date.now();
    const tmp = await mkdtemp(join(tmpdir(), `jarvis-sys-${options.label.replace(/[^a-z0-9-]/gi, "")}-`));
    await mkdir(join(tmp, "home"), { recursive: true });
    const profile = loadProfile(options.profile ?? "baseline");
    const world = await FakeWorld.start();
    const vendors = registerAllVendors(world);
    const procs = new ProcessManager(world, join(tmp, "logs"));
    let db: SystemDb;
    try {
      db = await SystemDb.start({ world, procs, profile, tmp });
    } catch (error) {
      await procs.stopAll().catch(() => undefined);
      await world.stop().catch(() => undefined);
      await rm(tmp, { recursive: true, force: true });
      throw error;
    }
    const system = new System(tmp, profile, world, vendors, procs, db);
    system.timings["db_ready_ms"] = Date.now() - started;
    return system;
  }

  #ownerEnv(): Record<string, string> {
    return { JARVIS_TENANT_ID: this.db.owner.tenantId, JARVIS_OWNER_PERSON_ID: this.db.owner.personId, JARVIS_OWNER_NAME: this.db.owner.name };
  }

  /** Ekte `main.ts`: `/live`, `/health` og `/ready` svarer 200 og loggfrasen «jarvis-api listening» er sett før start regnes som ferdig. */
  async startApi(options: StartOptions = {}): Promise<ApiHandle> {
    const started = Date.now();
    const name = options.name ?? "api";
    const port = await freePort();
    const traceFile = join(this.tmp, `${name}.traces.jsonl`);
    const env = buildServiceEnv({
      service: "api",
      profile: this.profile,
      infra: this.db.infraEnv(),
      serviceEnv: { ...this.db.runtimeServiceEnv(), ...this.#ownerEnv(), JARVIS_API_PORT: String(port), JARVIS_TRACE_FILE: traceFile, ...(options.flags ?? {}) }
    });
    const cwd = join(this.tmp, `cwd-${name}`);
    await mkdir(cwd, { recursive: true });
    const proc = await this.procs.spawn({
      name, service: "api", entry: "main.ts", env, cwd,
      readiness: { phrase: "jarvis-api listening", http: { port, paths: ["/live", "/health", "/ready"] } }
    });
    this.timings[`${name}_boot_ms`] = Date.now() - started;
    return { proc, port, baseUrl: `http://127.0.0.1:${port}`, traceFile };
  }

  /** Ekte `worker-main.ts`: logger «jarvis-worker started». */
  async startWorker(options: StartOptions = {}): Promise<ManagedProcess> {
    const started = Date.now();
    const name = options.name ?? "worker";
    const env = buildServiceEnv({
      service: "worker",
      profile: this.profile,
      infra: this.db.infraEnv(),
      serviceEnv: { ...this.db.runtimeServiceEnv(), ...this.#ownerEnv(), JARVIS_TRACE_FILE: join(this.tmp, `${name}.traces.jsonl`), ...(options.flags ?? {}) }
    });
    const cwd = join(this.tmp, `cwd-${name}`);
    await mkdir(cwd, { recursive: true });
    const proc = await this.procs.spawn({ name, service: "worker", entry: "worker-main.ts", env, cwd, readiness: { phrase: "jarvis-worker started" } });
    this.timings[`${name}_boot_ms`] = Date.now() - started;
    return proc;
  }

  /** Funn i prosessloggene (hemmelighetsmønstre + kjente test-hemmeligheter). */
  async scanLogs(): Promise<LogFinding[]> {
    for (const p of this.procs.list()) await p.flush();
    return this.scanner.scanFiles(this.procs.list().map((p) => p.logFile));
  }

  /** `*_failed`-/krasjlinjer i alle prosesslogger (oppstart må være ren). */
  async startupFailures(): Promise<string[]> {
    for (const p of this.procs.list()) await p.flush();
    return this.procs.list().flatMap((p) => this.scanner.failureLines(p.output()).map((line) => `${p.spec.name}: ${line}`));
  }

  /** Flytens sluttkontroll (L4): ingen uventet utgående trafikk, ingen hemmeligheter i prosessloggene. Kaster med detaljer. */
  async assertClean(): Promise<void> {
    this.procs.collectEgress();
    const egress = this.world.unexpectedEgress();
    if (egress.length > 0) throw new Error(`uventet utgående trafikk (${egress.length}):\n${egress.map((e) => `- ${e.kind}: ${e.detail}`).join("\n")}`);
    const findings = await this.scanLogs();
    if (findings.length > 0) throw new Error(`hemmeligheter i prosesslogger:\n${findings.map((f) => `- ${f.source} ${f.rule} x${f.count}`).join("\n")}`);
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
    if (errors.length > 0) throw new Error(`system_stop_feilet:\n${errors.join("\n")}`);
  }
}
