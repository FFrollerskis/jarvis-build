import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, type WriteStream } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { API_SRC_DIR, NODE_FLAGS, PRELOAD_PATH } from "./paths.ts";
import { assertEnvAllowed, type ServiceName } from "./profile.ts";
import { ownedGroupAlive, registerGroup, signalOwnedGroup, type GroupRef } from "./proc-table.ts";
import { sleep, until } from "./util.ts";
import type { FakeWorld } from "./world/fake-world.ts";
import type { EgressEvent } from "./world/vendor.ts";

/** Økende frister per oppstartsforsøk (maks 3 forsøk). Alle ventinger har tak. */
export const STARTUP_TIMEOUTS_MS: readonly number[] = [60_000, 90_000, 120_000];
const HANDSHAKE_TIMEOUT_MS = 20_000;
const STOP_TERM_WAIT_MS = 8_000;
const STOP_KILL_WAIT_MS = 5_000;
const MEMORY_LOG_CAP = 4 * 1024 * 1024;
/** De første tegnene av historikken som aldri kuttes: en tidlig feillinje skal ikke forsvinne bak megabyte med senere utdata. */
export const HISTORY_HEAD_CAP = 256 * 1024;

/** Kumulativ historikk: de første `HISTORY_HEAD_CAP` tegnene uavkortet, deretter en hale på høyst `MEMORY_LOG_CAP`; det som ligger imellom er merket som utelatt. */
export class CappedHistory {
  #head = "";
  #tail = "";
  #dropped = 0;

  constructor(
    private readonly headCap = HISTORY_HEAD_CAP,
    private readonly tailCap = MEMORY_LOG_CAP
  ) {}

  push(text: string): void {
    let rest = text;
    if (this.#head.length < this.headCap) {
      const room = this.headCap - this.#head.length;
      this.#head += rest.slice(0, room);
      rest = rest.slice(room);
    }
    this.#tail += rest;
    if (this.#tail.length > this.tailCap) {
      this.#dropped += this.#tail.length - this.tailCap;
      this.#tail = this.#tail.slice(-this.tailCap);
    }
  }

  toString(): string {
    return this.#dropped > 0 ? `${this.#head}\n--- ${this.#dropped} tegn utelatt ---\n${this.#tail}` : this.#head + this.#tail;
  }
}

/**
 * Hvordan harnessen leser og signalerer en prosessgruppe den har startet. Standarden (`REAL_GROUP_OPS`) sjekker pid-eierskap mot kjernen, så et
 * gjenbrukt pid-nummer aldri signaleres. Kun vaktene sender en annen (en gruppe som later som den ikke dør, for å bevise at `stop()` melder det).
 */
export interface GroupOps {
  /** true så lenge gruppen VI startet lever. */
  alive(ref: GroupRef): boolean;
  /** Signalerer gruppen kun hvis den fortsatt er vår; true når signalet ble sendt. */
  signal(ref: GroupRef, signal: NodeJS.Signals): boolean;
}

export const REAL_GROUP_OPS: GroupOps = { alive: ownedGroupAlive, signal: signalOwnedGroup };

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
  /**
   * For en tjeneste med fast port: kalles før HVERT startforsøk (også det første) og gir env + readiness for det forsøket, så et nytt forsøk etter
   * EADDRINUSE får en ny port i stedet for den som allerede var tatt. Erstatter `env`/`readiness` fra og med første forsøk.
   */
  readonly perAttempt?: (attempt: number) => Promise<{ readonly env: Readonly<Record<string, string>>; readonly readiness: ProcessSpec["readiness"] }>;
  /** Overstyrer `STARTUP_TIMEOUTS_MS` (vaktene bruker korte frister). */
  readonly startupTimeoutsMs?: readonly number[];
  /** false = uten preload (kun vaktenes egne prober; flyter bruker alltid preload). */
  readonly preload?: boolean;
  /** Installer klokkeforskyvningen før applikasjonen lastes (ellers først ved første `shiftTime`), så tidskilder som fanges ved oppstart følger med. */
  readonly earlyClock?: boolean;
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
  /** Kun vaktene: erstatter pid-eierskapssjekken (se `GroupOps`). */
  readonly groupOps?: GroupOps;
  /** Kun vaktene: kortere frister i `stop()` (SIGTERM-venting, SIGKILL-venting) så en gruppe som ikke dør kan prøves uten å vente 13 s. */
  readonly stopWaitsMs?: { readonly term: number; readonly kill: number };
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
  #history = new CappedHistory();
  #historyStderr = new CappedHistory();
  #logStream: WriteStream | undefined;
  #stderrStream: WriteStream | undefined;
  #exit: ExitInfo | undefined;
  #exitPromise: Promise<ExitInfo> | undefined;
  /** Satt først i `stop()`: en avslutning etter dette er harnessens egen, aldri en stille død. Nullstilles ved hver (re)start. */
  #stopRequested = false;
  /** Sann fra en generasjons oppstart er ferdig til `stop()` eller exit: en død under oppstart er en oppstartsfeil (kastes av `start()`), ikke en stille død. */
  #serving = false;
  /** Kumulativt over alle generasjoner: avslutninger som ikke kom fra `stop()` (en prosess som dør av seg selv, OOM, et drap utenfra). */
  readonly #unexpectedExits: Array<ExitInfo & { readonly generation: number }> = [];
  /** En prosessgruppe per generasjon, registrert (pid + starttid) i samme øyeblikk prosessen ble startet: eierskapet til et pid-nummer bevises mot kjernen. */
  readonly #groups: GroupRef[] = [];
  readonly #ops: GroupOps;
  #active = false;
  #handshakeError: string | undefined;
  #waiters: Waiter[] = [];
  #nextId = 0;
  #egressConsumed = 0;
  readonly #world: FakeWorld;
  readonly #logDir: string;

  /** env og readiness for det pågående forsøket: spec-ens egne verdier, eller det `perAttempt` ga for dette forsøket. */
  #env: Readonly<Record<string, string>>;
  #readiness: ProcessSpec["readiness"];

  constructor(spec: ProcessSpec, world: FakeWorld, logDir: string) {
    assertEnvAllowed(spec.env, spec.service);
    this.#env = spec.env;
    this.#readiness = spec.readiness;
    if (spec.spawnAllow !== undefined && spec.spawnAllow.length > 0 && spec.entryPath === undefined) throw new Error(`spawn_allow_only_for_guard_probes:${spec.name}`);
    this.spec = spec;
    this.#ops = spec.groupOps ?? REAL_GROUP_OPS;
    this.#world = world;
    this.#logDir = logDir;
    this.logFile = join(logDir, `${spec.name}.log`);
    this.stderrFile = join(logDir, `${spec.name}.stderr.log`);
    this.egressFile = join(logDir, `${spec.name}.egress.jsonl`);
  }

  get pid(): number | undefined {
    return this.#child?.pid;
  }

  /** Alle pid-er (en per generasjon) denne prosessen har hatt. */
  get allPids(): readonly number[] {
    return this.#groups.map((group) => group.pid);
  }

  /** Prosessgruppene (pid + registrert starttid, en per generasjon). Kun lesing; vaktene bruker den til å bevise pid-eierskapet. */
  groups(): readonly GroupRef[] {
    return this.#groups;
  }

  /** Leder-pid-ene til gruppene (alle generasjoner) som fortsatt lever OG er våre: grunnlaget for orphan-vakten. */
  liveGroupPids(): readonly number[] {
    return this.#groups.filter((group) => this.#ops.alive(group)).map((group) => group.pid);
  }

  /** Synkron nødstopp av alle generasjoners grupper (SIGKILL), kun mens de fortsatt er våre. Brukes av exit-/signalkroken. */
  killGroupsSync(): void {
    for (const group of this.#groups) this.#ops.signal(group, "SIGKILL");
  }

  /** Siste generasjons samlede utdata (stdout + stderr i ankomstrekkefølge). */
  output(): string {
    return this.#log;
  }

  /** ALLE generasjoners samlede utdata: de første 256 kB uavkortet + en hale på 4 MB; det imellom er merket «utelatt» (se `CappedHistory`). */
  allOutput(): string {
    return this.#history.toString();
  }

  /** ALLE generasjoners stderr alene (samme tak som `allOutput`). */
  allStderr(): string {
    return this.#historyStderr.toString();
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

  /**
   * Avslutninger (alle generasjoner) av en prosess som var ferdig startet og IKKE ble stoppet av `stop()`. En tjeneste (med `readiness`) skal aldri
   * avslutte av seg selv; en engangs-CLI (uten `readiness`) er ferdig når den avslutter med kode 0, og det regnes ikke her. Grunnlaget for
   * `System.startupFailures()` («process_exited_unexpectedly»).
   */
  unexpectedExits(): ReadonlyArray<ExitInfo & { readonly generation: number }> {
    return [...this.#unexpectedExits];
  }

  /** Starter prosessen (med handshake og readiness). Kaster med loggtail hvis den ikke kommer opp innen forsøkene. */
  async start(): Promise<void> {
    const timeouts = this.spec.startupTimeoutsMs ?? STARTUP_TIMEOUTS_MS;
    const failures: string[] = [];
    for (let attempt = 0; attempt < Math.min(3, timeouts.length); attempt += 1) {
      try {
        if (this.spec.perAttempt !== undefined) {
          const next = await this.spec.perAttempt(attempt);
          assertEnvAllowed(next.env, this.spec.service);
          this.#env = next.env;
          this.#readiness = next.readiness;
        }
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
    this.#stopRequested = false;
    this.#serving = false;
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
    if (this.spec.earlyClock === true) loader.searchParams.set("clock", "early");
    const entry = this.spec.entryPath ?? join(API_SRC_DIR, this.spec.entry);
    const argv = [...NODE_FLAGS, ...(preload ? ["--import", loader.href] : []), entry, ...(this.spec.args ?? [])];
    const child = spawn(process.execPath, argv, { env: { ...this.#env }, cwd: this.spec.cwd, detached: true, stdio: ["ignore", "pipe", "pipe", "ipc"] });
    this.#child = child;
    // Gruppen registreres (pid + starttid) FØR noe annet skjer: fra nå av er (pid, starttid) beviset på at et signal treffer VÅR gruppe.
    if (child.pid !== undefined) this.#groups.push(registerGroup(child.pid));
    this.#logStream = createWriteStream(this.logFile, { flags: "a" });
    this.#logStream.write(`--- start ${proc} pid=${child.pid} ---\n`);
    this.#stderrStream = createWriteStream(this.stderrFile, { flags: "a" });
    this.#history.push(`--- start ${proc} ---\n`);
    const onData = (stderr: boolean) => (buf: Buffer): void => {
      const text = buf.toString("utf8");
      this.#log = (this.#log + text).slice(-MEMORY_LOG_CAP);
      this.#history.push(text);
      this.#logStream?.write(text);
      if (stderr) {
        this.#historyStderr.push(text);
        this.#stderrStream?.write(text);
      }
    };
    child.stdout?.on("data", onData(false));
    child.stderr?.on("data", onData(true));
    child.on("message", (message) => this.#onMessage(message as Record<string, unknown>));
    const generation = this.generation;
    this.#exitPromise = new Promise<ExitInfo>((resolve) => {
      child.once("exit", (code, signal) => {
        this.#exit = { code, signal };
        const finishedOneShot = this.#readiness === undefined && code === 0 && signal === null;
        if (this.#serving && !this.#stopRequested && !finishedOneShot) this.#unexpectedExits.push({ code, signal, generation });
        this.#serving = false;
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
    if (this.#readiness === undefined) {
      this.#markServing(generation);
      return;
    }
    const { phrase, http } = this.#readiness;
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
    this.#markServing(generation);
  }

  /** Oppstarten er ferdig: fra nå er en avslutning uten `stop()` en stille død. Døde prosessen i vinduet rett før dette, telles det også. */
  #markServing(generation: number): void {
    const exit = this.#exit;
    if (exit === undefined) {
      this.#serving = true;
      return;
    }
    if (this.#readiness !== undefined || exit.code !== 0 || exit.signal !== null) this.#unexpectedExits.push({ ...exit, generation });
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

  /**
   * Avslutter HELE prosessgruppen: SIGTERM, vent, SIGKILL, vent. Kaster hvis noe i gruppen fortsatt lever. Signalene går kun til en gruppe som
   * fortsatt er vår (pid + starttid mot registreringen): et pid-nummer en fremmed prosess har overtatt etter at vår døde, røres aldri.
   */
  async stop(): Promise<void> {
    // FØR noe signal: en avslutning fra nå av er harnessens egen og skal ikke meldes som en stille død (se `unexpectedExits`).
    this.#stopRequested = true;
    const child = this.#child;
    const ref = this.#groups.at(-1);
    if (child === undefined || child.pid === undefined || ref === undefined) return;
    const pid = ref.pid;
    const waits = this.spec.stopWaitsMs ?? { term: STOP_TERM_WAIT_MS, kill: STOP_KILL_WAIT_MS };
    const gone = async (ms: number): Promise<boolean> => {
      try {
        await until("group_gone", () => (this.#ops.alive(ref) ? undefined : true), ms, 50);
        return true;
      } catch {
        return false;
      }
    };
    this.#ops.signal(ref, "SIGTERM");
    if (!(await gone(waits.term))) {
      this.#ops.signal(ref, "SIGKILL");
      if (!(await gone(waits.kill))) throw new Error(`orphan_process_group_alive:${this.spec.name}:${pid}`);
    }
    if (this.#exitPromise !== undefined) await Promise.race([this.#exitPromise, sleep(2_000)]);
    this.collectEgress();
    // Strømmene tas ut av feltene FØR de avsluttes: en prosess utenfor gruppen (som fortsatt holder rørene) kan skrive mens end() venter på siste skriving
    // til disk, og en skriving på en strøm som er i ferd med å avsluttes er en ufanget ERR_STREAM_WRITE_AFTER_END. Senere utdata havner kun i minnet.
    const streams = [this.#logStream, this.#stderrStream];
    this.#logStream = undefined;
    this.#stderrStream = undefined;
    for (const stream of streams) await new Promise<void>((resolve) => (stream === undefined ? resolve() : stream.end(resolve)));
  }

  async restart(): Promise<void> {
    await this.stop();
    this.#child = undefined;
    await this.start();
  }
}

const LIVE_MANAGERS = new Set<ProcessManager>();
const HARD_EXIT_CLEANUPS = new Set<() => void>();
let hooksInstalled = false;

/**
 * Nødopprydding når testløperen avsluttes uten sin vanlige opprydding (en feil som slipper forbi `afterAll`, Ctrl+C, `timeout`/SIGTERM): alle
 * app-prosessgrupper drepes, deretter kjøres de registrerte oppryddingene (Postgres, tmp-mapper). Kroken sitter på `process.once("exit")`, og
 * Node sender `exit` høyst én gang per prosess, så den kjøres høyst én gang uten eget flagg (oppryddingene er dessuten idempotente). SIGKILL av
 * selve testløperen kan ingen krok fange: da står kun preloadens IPC-vakt igjen (api/worker dør selv), og Postgres + tmp-mapper ligger igjen.
 */
function runHardExit(): void {
  for (const manager of LIVE_MANAGERS) {
    try {
      manager.killAllSync();
    } catch {
      // nødopprydding: én feil stopper ikke de andre
    }
  }
  for (const cleanup of [...HARD_EXIT_CLEANUPS]) {
    try {
      cleanup();
    } catch {
      // som over
    }
  }
}

function installHooks(): void {
  if (hooksInstalled) return;
  hooksInstalled = true;
  process.once("exit", runHardExit);
  // Node avslutter ved et signal uten å kjøre exit-kroken: SIGINT (Ctrl+C) og SIGTERM (timeout, kill) gjør derfor et vanlig `process.exit` med de vanlige
  // kodene (128 + signalnummer), og exit-kroken ovenfor rydder.
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
    try {
      process.once(signal, () => process.exit(code));
    } catch {
      // en arbeidertråd kan ikke lytte på signaler: exit-kroken står igjen
    }
  }
}

/**
 * Registrerer en synkron nødopprydding som kjøres når testløperen avsluttes uten vanlig opprydding (se `runHardExit`). Returnerer funksjonen som
 * tar den bort igjen når den vanlige oppryddingen er gjort.
 */
export function onHardExit(cleanup: () => void): () => void {
  installHooks();
  HARD_EXIT_CLEANUPS.add(cleanup);
  return () => {
    HARD_EXIT_CLEANUPS.delete(cleanup);
  };
}

/** Hvor mange nødoppryddinger som står registrert nå (vaktene og selvkontrollen beviser at en stoppet kjøring har tatt bort sin egen). */
export function hardExitCleanupCount(): number {
  return HARD_EXIT_CLEANUPS.size;
}

/** Eier alle prosesser en test starter: stopper dem samlet og beviser at ingen lever igjen. */
export class ProcessManager {
  readonly #processes = new Map<string, ManagedProcess>();
  readonly #world: FakeWorld;
  readonly #logDir: string;

  constructor(world: FakeWorld, logDir: string) {
    this.#world = world;
    this.#logDir = logDir;
    LIVE_MANAGERS.add(this);
    installHooks();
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

  /** Ingen gruppe (leder eller medlem) fra noen generasjon lever, og et gjenbrukt pid-nummer en fremmed prosess eier telles ikke. */
  assertNoOrphans(): void {
    const alive = this.list().flatMap((p) => p.liveGroupPids().map((pid) => `${p.spec.name}:${pid}`));
    if (alive.length > 0) throw new Error(`orphan_processes:${alive.join(",")}`);
  }

  /** SIGKILL til alle generasjoners grupper som fortsatt er våre (synkront: brukes av exit-/signalkroken). */
  killAllSync(): void {
    for (const managed of this.#processes.values()) managed.killGroupsSync();
  }
}
