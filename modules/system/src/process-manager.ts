import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, type WriteStream } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { API_SRC_DIR, NODE_FLAGS, PRELOAD_PATH } from "./paths.ts";
import { assertEnvAllowed, type ServiceName } from "./profile.ts";
import { sleep, until } from "./util.ts";
import type { FakeWorld } from "./world/fake-world.ts";
import type { EgressEvent } from "./world/vendor.ts";

/** Økende frister per oppstartsforsøk (maks 3 forsøk). Alle ventinger har tak. */
export const STARTUP_TIMEOUTS_MS: readonly number[] = [60_000, 90_000, 120_000];
const HANDSHAKE_TIMEOUT_MS = 20_000;
const STOP_TERM_WAIT_MS = 8_000;
const STOP_KILL_WAIT_MS = 5_000;
const MEMORY_LOG_CAP = 4 * 1024 * 1024;

/**
 * Hooks preloaden MÅ melde i håndtrykket (`SYS_PRELOAD_ACTIVE.hooks`). Mangler én, avbrytes oppstarten: en delvis installert preload (en node-
 * oppgradering som endrer en intern, en feil under install) skal aldri gi en prosess som tror den er avskjermet. Hver hook har egne rader i
 * `test/guard/egress-matrix.guard.test.ts`.
 */
export const REQUIRED_PRELOAD_HOOKS: readonly string[] = ["fetch", "net", "unix", "listen", "dns", "dgram", "spawn", "worker", "binding"];

export interface ProcessSpec {
  /** Unikt innen ProcessManager: `api`, `worker`, `migrate`, `enroll-<n>`. */
  readonly name: string;
  readonly service: ServiceName;
  /** Filnavn under apps/api/src (de ekte prosessinngangene). */
  readonly entry: string;
  readonly args?: readonly string[];
  /** Ferdig validert env (`buildServiceEnv`): prosessen får NØYAKTIG dette, ingen arv fra testprosessen. */
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  /** Tjenester: loggfrase + (for api) HTTP-helsesjekker. CLI-er (engangskjøring) har ingen readiness. */
  readonly readiness?: { readonly phrase: string; readonly http?: { readonly port: number; readonly paths: readonly string[] } };
  /** Overstyrer `STARTUP_TIMEOUTS_MS` (vaktene bruker korte frister). */
  readonly startupTimeoutsMs?: readonly number[];
  /** false = uten preload (kun vaktenes egne prober; flyter bruker alltid preload). */
  readonly preload?: boolean;
  /** Overstyrer entry-stien (vaktene starter egne småskript); `entry` brukes da kun som navn. */
  readonly entryPath?: string;
  /** Kun vaktene: annen preload-fil / kortere håndtrykkfrist (bevis for at oppstart uten aktiv preload avbrytes). */
  readonly preloadPath?: string;
  readonly handshakeTimeoutMs?: number;
  /**
   * Kun vaktenes egne prober-skript (krever `entryPath`): absolutte kommandoer preloaden slipper gjennom å starte. Tom/uten = ingen prosesstart i det
   * hele tatt, og det er det flytene (api, worker, CLI-er) alltid får: de ekte inngangene kan aldri startes med en tillatelse.
   */
  readonly spawnAllow?: readonly string[];
}

export interface ExitInfo {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

interface Waiter {
  readonly type: string;
  readonly id: number;
  readonly resolve: (message: Record<string, unknown>) => void;
}

/** En prosess startet av harnessen: egen prosessgruppe, loggfil, IPC-handshake fra preloaden og kontrollert avslutning av HELE gruppen. */
export class ManagedProcess {
  readonly spec: ProcessSpec;
  readonly logFile: string;
  /** Kun stderr (samme innhold som i `logFile`, uten stdout): produksjonskoden logger feil som JSON på stderr. */
  readonly stderrFile: string;
  readonly egressFile: string;
  generation = 0;
  #child: ChildProcess | undefined;
  #log = "";
  /** Kumulativt over ALLE generasjoner (aldri nullstilt): en feil før en restart skal fortsatt telle i sluttkontrollen. */
  #history = "";
  #historyStderr = "";
  #logStream: WriteStream | undefined;
  #stderrStream: WriteStream | undefined;
  #exit: ExitInfo | undefined;
  #exitPromise: Promise<ExitInfo> | undefined;
  #pids: number[] = [];
  #active = false;
  #handshakeError: string | undefined;
  #waiters: Waiter[] = [];
  #nextId = 0;
  #egressConsumed = 0;
  readonly #world: FakeWorld;
  readonly #logDir: string;

  constructor(spec: ProcessSpec, world: FakeWorld, logDir: string) {
    assertEnvAllowed(spec.env, spec.service);
    if (spec.spawnAllow !== undefined && spec.spawnAllow.length > 0 && spec.entryPath === undefined) throw new Error(`spawn_allow_only_for_guard_probes:${spec.name}`);
    this.spec = spec;
    this.#world = world;
    this.#logDir = logDir;
    this.logFile = join(logDir, `${spec.name}.log`);
    this.stderrFile = join(logDir, `${spec.name}.stderr.log`);
    this.egressFile = join(logDir, `${spec.name}.egress.jsonl`);
  }

  get pid(): number | undefined {
    return this.#child?.pid;
  }

  /** Alle pid-er (en per generasjon) denne prosessen har hatt: brukes av orphan-vakten. */
  get allPids(): readonly number[] {
    return this.#pids;
  }

  /** Siste generasjons samlede utdata (stdout + stderr i ankomstrekkefølge). */
  output(): string {
    return this.#log;
  }

  /** ALLE generasjoners samlede utdata (taket er 4 MB; eldste kuttes). */
  allOutput(): string {
    return this.#history;
  }

  /** ALLE generasjoners stderr alene. */
  allStderr(): string {
    return this.#historyStderr;
  }

  tail(chars = 3000): string {
    return this.#log.slice(-chars);
  }

  alive(): boolean {
    return this.#child !== undefined && this.#exit === undefined;
  }

  exitInfo(): ExitInfo | undefined {
    return this.#exit;
  }

  /** Starter prosessen (med handshake og readiness). Kaster med loggtail hvis den ikke kommer opp innen forsøkene. */
  async start(): Promise<void> {
    const timeouts = this.spec.startupTimeoutsMs ?? STARTUP_TIMEOUTS_MS;
    const failures: string[] = [];
    for (let attempt = 0; attempt < Math.min(3, timeouts.length); attempt += 1) {
      try {
        await this.#startOnce(timeouts[attempt] as number);
        return;
      } catch (error) {
        const message = (error as Error).message;
        failures.push(`forsøk ${attempt + 1}: ${message}`);
        await this.stop();
        const retriable = /^timeout:/.test(message) || /EADDRINUSE/.test(this.#log);
        if (!retriable) break;
      }
    }
    throw new Error(`prosess_start_feilet:${this.spec.name}\n${failures.join("\n")}\n--- loggtail ---\n${this.tail(2500)}`);
  }

  async #startOnce(timeoutMs: number): Promise<void> {
    mkdirSync(this.#logDir, { recursive: true });
    this.generation += 1;
    this.#exit = undefined;
    this.#active = false;
    this.#handshakeError = undefined;
    this.#log = "";
    const proc = `${this.spec.name}@${this.generation}`;
    const preload = this.spec.preload !== false;
    const loader = pathToFileURL(this.spec.preloadPath ?? PRELOAD_PATH);
    loader.searchParams.set("name", proc);
    loader.searchParams.set("world", this.#world.url);
    loader.searchParams.set("log", this.egressFile);
    loader.searchParams.set("routes", JSON.stringify(this.#world.routes()));
    // Unix-sokler er kun tillatt under harnessens rotmappe (forelderen til loggmappen = testens tmp): aldri docker.sock eller verts-sokler.
    loader.searchParams.set("unix", dirname(resolve(this.#logDir)));
    loader.searchParams.set("spawnAllow", JSON.stringify(this.spec.spawnAllow ?? []));
    const entry = this.spec.entryPath ?? join(API_SRC_DIR, this.spec.entry);
    const argv = [...NODE_FLAGS, ...(preload ? ["--import", loader.href] : []), entry, ...(this.spec.args ?? [])];
    const child = spawn(process.execPath, argv, { env: { ...this.spec.env }, cwd: this.spec.cwd, detached: true, stdio: ["ignore", "pipe", "pipe", "ipc"] });
    this.#child = child;
    if (child.pid !== undefined) this.#pids.push(child.pid);
    this.#logStream = createWriteStream(this.logFile, { flags: "a" });
    this.#logStream.write(`--- start ${proc} pid=${child.pid} ---\n`);
    this.#stderrStream = createWriteStream(this.stderrFile, { flags: "a" });
    this.#history = (this.#history + `--- start ${proc} ---\n`).slice(-MEMORY_LOG_CAP);
    const onData = (stderr: boolean) => (buf: Buffer): void => {
      const text = buf.toString("utf8");
      this.#log = (this.#log + text).slice(-MEMORY_LOG_CAP);
      this.#history = (this.#history + text).slice(-MEMORY_LOG_CAP);
      this.#logStream?.write(text);
      if (stderr) {
        this.#historyStderr = (this.#historyStderr + text).slice(-MEMORY_LOG_CAP);
        this.#stderrStream?.write(text);
      }
    };
    child.stdout?.on("data", onData(false));
    child.stderr?.on("data", onData(true));
    child.on("message", (message) => this.#onMessage(message as Record<string, unknown>));
    this.#exitPromise = new Promise<ExitInfo>((resolve) => {
      child.once("exit", (code, signal) => {
        this.#exit = { code, signal };
        this.#logStream?.write(`--- exit code=${code} signal=${signal} ---\n`);
        resolve(this.#exit);
      });
    });
    child.once("error", (error) => {
      this.#log += `spawn_error:${error.message}\n`;
    });

    if (preload) {
      // Handshake FØR oppstarten regnes som ferdig: uten bevist aktiv preload har vi ingen egress-blokkering, og harnessen avbryter.
      try {
        await until(
          "preload_handshake",
          () => {
            if (this.#handshakeError !== undefined) throw new Error(this.#handshakeError);
            if (this.#active) return true;
            if (this.#exit !== undefined) throw new Error(`exit_before_handshake:${this.#exit.code}`);
            return undefined;
          },
          this.spec.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS,
          25
        );
      } catch (error) {
        throw new Error(`sys_preload_not_active:${this.spec.name}:${(error as Error).message}\n${this.tail(1500)}`);
      }
    }
    if (this.spec.readiness === undefined) return;
    const { phrase, http } = this.spec.readiness;
    await until(
      `log_phrase:${phrase}`,
      () => {
        if (this.#exit !== undefined) throw new Error(`prosessen avsluttet (exit ${this.#exit.code}/${this.#exit.signal}) før «${phrase}»`);
        return this.#log.includes(phrase) ? true : undefined;
      },
      timeoutMs,
      100
    );
    if (http !== undefined) {
      for (const path of http.paths) {
        await until(
          `http:${path}`,
          async () => {
            if (this.#exit !== undefined) throw new Error(`prosessen avsluttet før ${path}`);
            try {
              const res = await fetch(`http://127.0.0.1:${http.port}${path}`, { signal: AbortSignal.timeout(2_000) });
              return res.status === 200 ? true : undefined;
            } catch {
              return undefined;
            }
          },
          timeoutMs,
          150
        );
      }
    }
  }

  #onMessage(message: Record<string, unknown>): void {
    const type = message["type"];
    if (type === "SYS_PRELOAD_ACTIVE") {
      const hooks = Array.isArray(message["hooks"]) ? (message["hooks"] as unknown[]).map(String) : [];
      const missing = REQUIRED_PRELOAD_HOOKS.filter((hook) => !hooks.includes(hook));
      if (missing.length > 0) this.#handshakeError = `hooks_missing:${missing.join(",")}`;
      else this.#active = true;
      return;
    }
    if (type === "SYS_EVENT") {
      const event = message["event"] as EgressEvent | undefined;
      if (event !== undefined) this.#world.reportEgress(event);
      return;
    }
    const id = message["id"];
    const index = this.#waiters.findIndex((w) => w.type === type && w.id === id);
    if (index >= 0) {
      const [waiter] = this.#waiters.splice(index, 1);
      waiter?.resolve(message);
    }
  }

  /** IPC-forespørsel med korrelasjons-id til preloaden (eller et prober-skript som svarer med `replyType` + samme `id`). */
  async request(type: string, replyType: string, payload: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    const child = this.#child;
    if (child === undefined || this.#exit !== undefined || !child.connected) throw new Error(`ipc_unavailable:${this.spec.name}`);
    const id = (this.#nextId += 1);
    const reply = new Promise<Record<string, unknown>>((resolve, reject) => {
      this.#waiters.push({ type: replyType, id, resolve });
      setTimeout(() => reject(new Error(`ipc_timeout:${type}`)), timeoutMs).unref();
    });
    child.send({ type, id, ...payload });
    return reply;
  }

  /** Beviser INNE I prosessen at egress-blokkeringen virker (net, fetch, dns). */
  async selfTest(timeoutMs = 10_000): Promise<{ ok: boolean; result: Record<string, boolean> }> {
    const message = await this.request("SYS_SELFTEST", "SYS_SELFTEST_RESULT", {}, timeoutMs);
    return { ok: message["ok"] === true, result: (message["result"] ?? {}) as Record<string, boolean> };
  }

  /** Forberedt tidsflytt (full klokkeakselerasjon er SYS1b). */
  async shiftTime(offsetMs: number, timeoutMs = 5_000): Promise<number> {
    const message = await this.request("SYS_TIME_SHIFT", "SYS_TIME_SHIFT_RESULT", { offsetMs }, timeoutMs);
    return Number(message["shift_ms"]);
  }

  async fireIntervals(minDelayMs?: number, timeoutMs = 10_000): Promise<{ fired: number; errors: number; registered: number }> {
    const message = await this.request("SYS_FIRE_INTERVALS", "SYS_FIRE_RESULT", minDelayMs === undefined ? {} : { minDelayMs }, timeoutMs);
    return { fired: Number(message["fired"]), errors: Number(message["errors"]), registered: Number(message["registered"]) };
  }

  /** Leser preloadens egress-loggfil (sannhetskilden: skrives synkront) og rapporterer nye hendelser til FakeWorld. */
  collectEgress(): readonly EgressEvent[] {
    if (!existsSync(this.egressFile)) return [];
    const events: EgressEvent[] = [];
    for (const line of readFileSync(this.egressFile, "utf8").split("\n")) {
      if (line.trim() === "") continue;
      try {
        events.push(JSON.parse(line) as EgressEvent);
      } catch {
        // en halvskrevet siste linje etter en krasj: hoppes over
      }
    }
    for (const event of events.slice(this.#egressConsumed)) this.#world.reportEgress(event);
    this.#egressConsumed = events.length;
    return events;
  }

  /** Skriver ventende logg til disk (loggfilen leses av skanneren). */
  async flush(): Promise<void> {
    for (const stream of [this.#logStream, this.#stderrStream]) {
      if (stream !== undefined && !stream.destroyed && !stream.writableEnded) await new Promise<void>((resolve) => stream.write("", () => resolve()));
    }
  }

  async waitForLog(pattern: string | RegExp, timeoutMs: number): Promise<void> {
    await until(`log:${String(pattern)}`, () => (typeof pattern === "string" ? this.#log.includes(pattern) : pattern.test(this.#log)) || undefined, timeoutMs, 100);
  }

  async waitForExit(timeoutMs: number): Promise<ExitInfo> {
    if (this.#exitPromise === undefined) throw new Error(`not_started:${this.spec.name}`);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`timeout:exit:${this.spec.name}:${timeoutMs}ms`)), timeoutMs);
    });
    try {
      return await Promise.race([this.#exitPromise, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Avslutter HELE prosessgruppen: SIGTERM, vent, SIGKILL, vent. Kaster hvis noe i gruppen fortsatt lever. */
  async stop(): Promise<void> {
    const child = this.#child;
    if (child === undefined || child.pid === undefined) return;
    const pid = child.pid;
    const signalGroup = (signal: NodeJS.Signals): void => {
      try {
        process.kill(-pid, signal);
      } catch {
        // ESRCH: gruppen er allerede borte
      }
    };
    signalGroup("SIGTERM");
    const gone = async (ms: number): Promise<boolean> => {
      try {
        await until("group_gone", () => (groupAlive(pid) ? undefined : true), ms, 50);
        return true;
      } catch {
        return false;
      }
    };
    if (!(await gone(STOP_TERM_WAIT_MS))) {
      signalGroup("SIGKILL");
      if (!(await gone(STOP_KILL_WAIT_MS))) throw new Error(`orphan_process_group_alive:${this.spec.name}:${pid}`);
    }
    if (this.#exitPromise !== undefined) await Promise.race([this.#exitPromise, sleep(2_000)]);
    this.collectEgress();
    await new Promise<void>((resolve) => (this.#logStream === undefined ? resolve() : this.#logStream.end(resolve)));
    this.#logStream = undefined;
    await new Promise<void>((resolve) => (this.#stderrStream === undefined ? resolve() : this.#stderrStream.end(resolve)));
    this.#stderrStream = undefined;
  }

  async restart(): Promise<void> {
    await this.stop();
    this.#child = undefined;
    await this.start();
  }
}

/** true så lenge noe i prosessgruppen (leder-pid = gruppe-id) lever. */
export function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const LIVE_MANAGERS = new Set<ProcessManager>();
let exitHookInstalled = false;

/** Eier alle prosesser en test starter: stopper dem samlet og beviser at ingen lever igjen. */
export class ProcessManager {
  readonly #processes = new Map<string, ManagedProcess>();
  readonly #world: FakeWorld;
  readonly #logDir: string;

  constructor(world: FakeWorld, logDir: string) {
    this.#world = world;
    this.#logDir = logDir;
    LIVE_MANAGERS.add(this);
    if (!exitHookInstalled) {
      exitHookInstalled = true;
      // Siste skanse hvis testløperen dør uten afterAll: drep alle gjenværende grupper synkront (preloadens disconnect-vakt er andre skanse).
      process.once("exit", () => {
        for (const manager of LIVE_MANAGERS) manager.killAllSync();
      });
    }
  }

  get logDir(): string {
    return this.#logDir;
  }

  create(spec: ProcessSpec): ManagedProcess {
    if (this.#processes.has(spec.name)) throw new Error(`process_name_in_use:${spec.name}`);
    const managed = new ManagedProcess(spec, this.#world, this.#logDir);
    this.#processes.set(spec.name, managed);
    return managed;
  }

  async spawn(spec: ProcessSpec): Promise<ManagedProcess> {
    const managed = this.create(spec);
    await managed.start();
    return managed;
  }

  get(name: string): ManagedProcess {
    const managed = this.#processes.get(name);
    if (managed === undefined) throw new Error(`process_unknown:${name}`);
    return managed;
  }

  list(): readonly ManagedProcess[] {
    return [...this.#processes.values()];
  }

  /** Hendelsene fra ALLE prosessers egress-logger flettes inn i FakeWorld. */
  collectEgress(): void {
    for (const managed of this.#processes.values()) managed.collectEgress();
  }

  async stopAll(): Promise<void> {
    const results = await Promise.allSettled([...this.#processes.values()].map((p) => p.stop()));
    this.collectEgress();
    LIVE_MANAGERS.delete(this);
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed.length > 0) throw new Error(`stopAll_feilet:${failed.map((f) => (f.reason as Error).message).join("; ")}`);
    this.assertNoOrphans();
  }

  /** Ingen pid (leder eller gruppe) fra noen generasjon lever. */
  assertNoOrphans(): void {
    const alive = this.list().flatMap((p) => p.allPids.filter((pid) => groupAlive(pid)).map((pid) => `${p.spec.name}:${pid}`));
    if (alive.length > 0) throw new Error(`orphan_processes:${alive.join(",")}`);
  }

  killAllSync(): void {
    for (const managed of this.#processes.values()) {
      for (const pid of managed.allPids) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // allerede borte
        }
      }
    }
  }
}
