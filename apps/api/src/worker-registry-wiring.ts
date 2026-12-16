// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { randomUUID } from "node:crypto";
import { statfs } from "node:fs/promises";
import { envInt } from "@jarvis/contracts";
import {
  WORKER_BUILD_PATTERN, WORKER_DEFAULT_INTERVAL_MS, WORKER_DISK_LABEL_PATTERN, WORKER_EXPECTED_ROLES, WORKER_INTERVAL_BOUNDS, WORKER_MAX_DISK_READINGS, WORKER_PRUNE_EVERY_BEATS, WORKER_REGISTRY_CONTRACT_VERSION, WorkerCounters, registerSignalDrain, setSecretScanObserver,
  type DiskReading, type SignalDrainProc, type WorkerRegistryPort, type WorkerSelfStatus
} from "@jarvis/core";
import { setCloudScreenObserver } from "./cloud-tool-screen.ts";

/**
 * WP-H3 (HF1-rest): koblingen mellom worker-registeret (`@jarvis/core`, migrasjon 300) og de to prosessene (api og worker), KUN med `JARVIS_WORKER_REGISTRY=on` (eksakt; alt annet er AV).
 *
 * AV: ingenting skjer - ingen timer, ingen databaseskriving, ingen observatør, ingen ny loggline (prosessen er identisk med main). PÅ: prosessen skriver et hjerteslag per eier-tenant hvert intervall (standard 30 s),
 * måler ledig diskplass for de oppgitte stiene (hvert 5. minutt, aldri stien i databasen, kun en etikett) og flusher prosess-tellerne (skannerens fjerninger, skyskjermens tilbakeholdelser) sammen med hjerteslaget.
 * Tellerne er prosess-globale og skrives til ÉN eier-tenant (den første i sortert rekkefølge), ikke til alle.
 * Ingenting her kan velte prosessen: alle feil fanges og telles, og tidtakerne er `unref`. `heartbeat-sender.ts` / `watchdog-heartbeat.ts` (den eksterne dead-man's switchen) er UBERØRT: dette er en annen ting (registeret
 * er en intern oversikt per prosess, ikke et varsel utenfra).
 */
export const WORKER_REGISTRY_FLAG = "JARVIS_WORKER_REGISTRY";
export const WORKER_REGISTRY_ENV = { intervalMs: "JARVIS_WORKER_REGISTRY_INTERVAL_MS", diskPaths: "JARVIS_DISK_PROBE_PATHS", build: "JARVIS_BUILD_SHA" } as const;
/** Rollene registeret forventer (definert i kjernen, så kontrollsentrene ikke importerer denne filen). */
export { WORKER_EXPECTED_ROLES };
/** Hvor ofte disken måles (uavhengig av hjerteslaget), og hvor lenge en måling får vare før den regnes som tidsavbrudd. */
export const DISK_PROBE_EVERY_MS = 300_000;
export const DISK_PROBE_TIMEOUT_MS = 2_000;
/** Like mange stier som registeret tar imot målinger (`worker_registry_detail_ck` og `sanitizeDiskReadings`): flere ville felle hvert hjerteslag. */
const MAX_DISK_TARGETS = WORKER_MAX_DISK_READINGS;
const DISK_LABEL = WORKER_DISK_LABEL_PATTERN;
/** Bygg-id for `JARVIS_BUILD_SHA`: nøyaktig formatet registeret (`worker_registry_build_ck` og `validateWorkerBeat`) tar imot, så oppstarten stopper i stedet for at hvert hjerteslag feiler (se `WORKER_BUILD_PATTERN`). */
const BUILD_ID = WORKER_BUILD_PATTERN;

export interface DiskProbeTarget {
  label: string;
  path: string;
}

export interface WorkerRegistryConfig {
  intervalMs: number;
  diskTargets: DiskProbeTarget[];
  build: string;
}

/** Kastes ved en ugyldig konfigurasjon. Meldingen bærer kun problemkodene (aldri verdier). */
export class WorkerRegistryConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`worker_registry_config_invalid: ${problems.join(",")}`);
    this.name = "WorkerRegistryConfigError";
  }
}

/** `label=/sti,label2=/sti2`: lukket form. Tom/usatt = én måling av rotfilsystemet i prosessens container (`root=/`). */
export function parseDiskTargets(raw: string | undefined): DiskProbeTarget[] {
  if (raw === undefined || raw.trim() === "") return [{ label: "root", path: "/" }];
  const out: DiskProbeTarget[] = [];
  const seen = new Set<string>();
  const problems: string[] = [];
  for (const part of raw.split(",")) {
    const entry = part.trim();
    const eq = entry.indexOf("=");
    const label = eq < 0 ? "" : entry.slice(0, eq).trim();
    const path = eq < 0 ? "" : entry.slice(eq + 1).trim();
    if (!DISK_LABEL.test(label) || seen.has(label)) problems.push("disk_label");
    else if (!path.startsWith("/") || path.length > 200 || path.includes("\0")) problems.push("disk_path");
    else {
      seen.add(label);
      out.push({ label, path });
    }
  }
  if (out.length > MAX_DISK_TARGETS) problems.push("disk_targets_max");
  if (problems.length > 0) throw new WorkerRegistryConfigError([...new Set(problems)]);
  return out;
}

/** `null` = AV (flagget er ikke eksakt `on`). PÅ: validerer intervall, disk-stier og bygg-id (en ugyldig verdi kaster `WorkerRegistryConfigError`; aldri en stille standard). */
export function workerRegistryConfigFromEnv(env: Readonly<Record<string, string | undefined>>): WorkerRegistryConfig | null {
  if (env[WORKER_REGISTRY_FLAG] !== "on") return null;
  const problems: string[] = [];
  let intervalMs: number = WORKER_DEFAULT_INTERVAL_MS;
  try {
    intervalMs = envInt(WORKER_REGISTRY_ENV.intervalMs, WORKER_DEFAULT_INTERVAL_MS, WORKER_INTERVAL_BOUNDS, env as Record<string, string | undefined>);
  } catch {
    problems.push("interval_ms");
  }
  let diskTargets: DiskProbeTarget[] = [];
  try {
    diskTargets = parseDiskTargets(env[WORKER_REGISTRY_ENV.diskPaths]);
  } catch (err) {
    problems.push(...(err instanceof WorkerRegistryConfigError ? err.problems : ["disk_paths"]));
  }
  const rawBuild = env[WORKER_REGISTRY_ENV.build]?.trim();
  if (rawBuild !== undefined && rawBuild !== "" && !BUILD_ID.test(rawBuild)) problems.push("build_id");
  if (problems.length > 0) throw new WorkerRegistryConfigError(problems);
  return { intervalMs, diskTargets, build: rawBuild === undefined || rawBuild === "" ? "unknown" : rawBuild };
}

/** For `main.ts`/`worker-main.ts`: som `workerRegistryConfigFromEnv`, men en ugyldig konfigurasjon stopper oppstarten (fail closed; kun problemkodene i meldingen). */
export function workerRegistryConfigOrExit(env: Readonly<Record<string, string | undefined>> = process.env, proc: { exit(code: number): never } = process): WorkerRegistryConfig | null {
  try {
    return workerRegistryConfigFromEnv(env);
  } catch (err) {
    console.error(JSON.stringify({ msg: "worker_registry_startup_failed", error: err instanceof WorkerRegistryConfigError ? err.message : "worker_registry_config_invalid" }));
    return proc.exit(1);
  }
}

/** Én unik id per api-prosess (worker-prosessen bruker `InProcessWorker.workerId`, så registeret og `tasks.worker_id` peker på samme id). */
export const newApiWorkerId = (): string => `api-${randomUUID().slice(0, 8)}`;

export type DiskProbe = (path: string) => Promise<{ free_bytes: number; total_bytes: number }>;

/** `statfs` på stien: ledig til vanlige brukere (`bavail`) og total størrelse. Kaster ved en ugyldig sti. */
export const statfsProbe: DiskProbe = async (path) => {
  const s = await statfs(path);
  return { free_bytes: Number(s.bavail) * Number(s.bsize), total_bytes: Number(s.blocks) * Number(s.bsize) };
};

/** Målinger som er STARTET og ennå ikke har avgjort seg (verken oppfylt eller avvist), per sti. Eies av ett register (se `startWorkerRegistry`), slik at den overlever mellom målerundene. */
export type DiskProbeInFlight = Map<string, Promise<DiskProbeResult>>;
type DiskProbeResult = Awaited<ReturnType<DiskProbe>>;

/**
 * Måler alle målene med en frist per mål; en feil eller en frist gir en lukket feilkode (aldri meldingen, aldri stien). Kaster aldri.
 *
 * WP-H3 fiksrunde 1 (review A-M3/B-3, D3): fristen avbryter IKKE selve målingen (`statfs` kan ikke avbrytes). På en nettverksmontert sti (NAS/NFS/SMB) som ikke svarer, kan en `statfs` henge i minutter eller timer - og hver ny
 * runde ville startet en NY hengende `statfs` i libuv-trådpoolen (4 tråder som standard, delt med filsystem, DNS og kryptering) til hele poolen sto fast og prosessen sluttet å svare. Derfor holdes de pågående målingene per sti i
 * `inFlight`: så lenge FORRIGE måling av en sti ikke har avgjort seg, startes INGEN ny `statfs` for den (avlesningen er `probe_timeout`), og en ny måling startes først når den forrige er avgjort. Stier er uavhengige av hverandre.
 * To etiketter på SAMME sti i samme runde deler én måling. Dette begrenser bruken til høyst ÉN hengende `statfs` per sti; det fjerner ikke risikoen for selve den hengende tråden (se runbooken: nettverksmonterte stier kan henge, og
 * `UV_THREADPOOL_SIZE` er en lettelse, ikke en løsning).
 */
export async function probeDisks(
  targets: readonly DiskProbeTarget[],
  probe: DiskProbe,
  measuredAt: Date,
  timeoutMs = DISK_PROBE_TIMEOUT_MS,
  inFlight: DiskProbeInFlight = new Map()
): Promise<DiskReading[]> {
  const stamp = measuredAt.toISOString();
  // Stiene med en måling fra en TIDLIGERE runde som ikke har avgjort seg ennå (tatt FØR denne runden starter noe nytt).
  const hanging = new Set(inFlight.keys());
  return Promise.all(targets.map(async (target): Promise<DiskReading> => {
    if (hanging.has(target.path)) return { label: target.label, free_bytes: null, total_bytes: null, measured_at: stamp, error: "probe_timeout" };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      let started = inFlight.get(target.path);
      if (started === undefined) {
        // `Promise.resolve().then(...)`: også en probe som kaster synkront blir en avvisning (probe_failed), ikke en unntaksfeil her.
        const own: Promise<DiskProbeResult> = Promise.resolve().then(() => probe(target.path));
        started = own;
        inFlight.set(target.path, own);
        const settled = (): void => { if (inFlight.get(target.path) === own) inFlight.delete(target.path); };
        own.then(settled, settled);
      }
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs);
        timer.unref?.();
      });
      const result = await Promise.race([started, timeout]);
      if (result === "timeout") return { label: target.label, free_bytes: null, total_bytes: null, measured_at: stamp, error: "probe_timeout" };
      if (!Number.isFinite(result.free_bytes) || !Number.isFinite(result.total_bytes) || result.free_bytes < 0 || result.total_bytes < 0 || result.free_bytes > result.total_bytes || result.total_bytes > Number.MAX_SAFE_INTEGER) {
        return { label: target.label, free_bytes: null, total_bytes: null, measured_at: stamp, error: "probe_failed" };
      }
      return { label: target.label, free_bytes: Math.round(result.free_bytes), total_bytes: Math.round(result.total_bytes), measured_at: stamp };
    } catch {
      return { label: target.label, free_bytes: null, total_bytes: null, measured_at: stamp, error: "probe_failed" };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }));
}

export interface WorkerRegistryTimers {
  setInterval(fn: () => void, ms: number): { unref?(): unknown };
  clearInterval(handle: unknown): void;
}

export interface StartWorkerRegistryOptions {
  registry: WorkerRegistryPort;
  /** `api` eller `worker` (HF5 JX1b kan legge til flere). */
  role: string;
  workerId: string;
  /**
   * Eier-tenantene (`ownerTenants`): hjerteslaget skrives per tenant, hver i sin egen RLS-transaksjon. Tellerne er derimot PROSESS-GLOBALE (observatørene ser all skanning og skjerming i prosessen, uavhengig av tenant) og skrives
   * kun til ÉN tenant, den første i sortert rekkefølge (D7: aldri kopiert til alle, ellers ble summen N ganger for stor og hver tenant viste samme tall).
   */
  tenants: readonly string[];
  config: WorkerRegistryConfig;
  /** Første slag er `running` (registeret startes når sammensetningen er ferdig); `starting` finnes for en tidligere start. */
  initialStatus?: WorkerSelfStatus;
  now?: () => Date;
  startedAt?: Date;
  probe?: DiskProbe;
  counters?: WorkerCounters;
  timers?: WorkerRegistryTimers;
  log?: (line: Record<string, unknown>) => void;
  /** Standard sant: skanner- og skyskjerm-observatørene kobles til tellerne mens registeret kjører. */
  observeCounters?: boolean;
  stopTimeoutMs?: number;
}

export interface WorkerRegistryHandle {
  readonly workerId: string;
  /** Ett slag nå (tester og `markRunning`). Kaster aldri; `false` hvis noe feilet eller et slag allerede pågikk. */
  beatNow(): Promise<boolean>;
  /** Setter status `running` og slår straks. */
  markRunning(): Promise<boolean>;
  /** Siste slag med status `stopping` (innen fristen), stopper timeren og fjerner observatørene. Kaster aldri. */
  stop(): Promise<boolean>;
}

const realTimers: WorkerRegistryTimers = { setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>) };
const errorCode = (err: unknown): string => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Za-z0-9_]{1,40}$/.test(code) ? code : err instanceof Error && /^[A-Za-z0-9_]{1,40}$/.test(err.name) ? err.name : "error";
};

/** Starter hjerteslagene. Første slag sendes straks (uten å vente). Alle feil fanges; prosessen kan ikke velte av registeret. */
export function startWorkerRegistry(options: StartWorkerRegistryOptions): WorkerRegistryHandle {
  const counterTenant = [...options.tenants].sort()[0];
  if (counterTenant === undefined) throw new WorkerRegistryConfigError(["tenants_empty"]);
  const now = options.now ?? (() => new Date());
  const timers = options.timers ?? realTimers;
  const counters = options.counters ?? new WorkerCounters();
  const probe = options.probe ?? statfsProbe;
  const log = options.log ?? ((line: Record<string, unknown>): void => console.log(JSON.stringify(line)));
  const startedAt = options.startedAt ?? now();
  const stopTimeoutMs = options.stopTimeoutMs ?? 2_000;
  let status: WorkerSelfStatus = options.initialStatus ?? "running";
  let current: Promise<boolean> | null = null;
  let stopped = false;
  let consecutiveFailures = 0;
  let disk: DiskReading[] = [];
  let lastDiskAt = Number.NEGATIVE_INFINITY;
  /** Pågående diskmålinger per sti (D3): en måling som henger blokkerer ikke nye runder, og en ny `statfs` startes ikke for en sti før den forrige har avgjort seg. */
  const probesInFlight: DiskProbeInFlight = new Map();

  const observe = options.observeCounters !== false;
  if (observe) {
    setSecretScanObserver(({ redactions }) => counters.add("secret_scan_redactions", redactions));
    setCloudScreenObserver(({ withheld }) => counters.add("cloud_screen_withheld", withheld));
  }

  async function run(): Promise<boolean> {
    try {
      const at = now();
      if (at.getTime() - lastDiskAt >= DISK_PROBE_EVERY_MS) {
        lastDiskAt = at.getTime();
        disk = await probeDisks(options.config.diskTargets, probe, at, DISK_PROBE_TIMEOUT_MS, probesInFlight);
      }
      const deltas = counters.drain();
      let allOk = true;
      // Tellerne er prosess-globale: de skrives til ÉN tenant (`counterTenant`), én gang per slag - aldri kopiert til alle eier-tenantene. Lykkes ikke den ene skrivingen, legges de tilbake (`restore`) og prøves igjen neste slag.
      let countersOk = deltas.length === 0;
      let countersTried = false;
      for (const tenant of options.tenants) {
        try {
          const { beats } = await options.registry.beat(tenant, {
            worker_id: options.workerId, role: options.role, build: options.config.build, contract_version: WORKER_REGISTRY_CONTRACT_VERSION, capabilities: [], status,
            interval_ms: options.config.intervalMs, started_at: startedAt, disk
          });
          if (beats === 1 || beats % WORKER_PRUNE_EVERY_BEATS === 0) await options.registry.prune(tenant).catch(() => undefined);
        } catch (err) {
          allOk = false;
          consecutiveFailures += 1;
          if (consecutiveFailures === 1 || consecutiveFailures % 20 === 0) log({ msg: "worker_registry_beat_failed", role: options.role, consecutive_failures: consecutiveFailures, error: errorCode(err) });
          continue;
        }
        if (deltas.length > 0 && tenant === counterTenant && !countersTried) {
          countersTried = true;
          try {
            await options.registry.addCounters(tenant, options.role, deltas);
            countersOk = true;
          } catch {
            allOk = false;
          }
        }
      }
      // Tellerne ble ikke skrevet (tenanten sitt hjerteslag eller selve skrivingen feilet): legg dem tilbake, så de ikke går tapt (neste slag prøver igjen).
      if (!countersOk) counters.restore(deltas);
      if (allOk) consecutiveFailures = 0;
      return allOk;
    } catch (err) {
      consecutiveFailures += 1;
      if (consecutiveFailures === 1 || consecutiveFailures % 20 === 0) log({ msg: "worker_registry_beat_failed", role: options.role, consecutive_failures: consecutiveFailures, error: errorCode(err) });
      return false;
    }
  }

  /** Ett slag om gangen: et nytt kall mens et slag pågår returnerer `false` uten å starte et til (ingen opphopning). Aldri avvist. */
  function beatOnce(): Promise<boolean> {
    if (current !== null) return Promise.resolve(false);
    const pending = run().finally(() => {
      current = null;
    });
    current = pending;
    return pending;
  }

  const timer = timers.setInterval(() => void beatOnce(), options.config.intervalMs);
  timer.unref?.();
  log({ msg: "worker_registry_started", role: options.role, worker_id: options.workerId, interval_ms: options.config.intervalMs, tenants: options.tenants.length, disk_targets: options.config.diskTargets.map((t) => t.label) });
  void beatOnce();

  return {
    workerId: options.workerId,
    beatNow: beatOnce,
    async markRunning() {
      status = "running";
      return beatOnce();
    },
    async stop() {
      if (stopped) return true;
      stopped = true;
      timers.clearInterval(timer);
      setSecretScanObserver(undefined);
      setCloudScreenObserver(undefined);
      status = "stopping";
      // Et slag som allerede pågår får fullføre; så ett siste slag med `stopping`. Aldri lenger enn fristen.
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          (async () => {
            if (current !== null) await current;
            return beatOnce();
          })(),
          new Promise<boolean>((resolve) => {
            timeout = setTimeout(() => resolve(false), stopTimeoutMs);
            timeout.unref?.();
          })
        ]);
      } finally {
        if (timeout !== undefined) clearTimeout(timeout);
      }
    }
  };
}

/** Frist for registerets stopp i koordinatoren: `stop()` er selv avgrenset til `stopTimeoutMs` (standard 2 s); dette er sikkerhetsnettet utenfor. Under dockers standard stopp-frist (10 s) med god margin. */
export const WORKER_REGISTRY_DRAIN_DEADLINE_MS = 3_000;

/**
 * Ryddig stopp ved SIGTERM/SIGINT (docker stop): ett siste slag med status `stopping` FØR prosessen avsluttes (kort frist), og signalet sendes på nytt etterpå slik at standard avslutning (og exit-status) er uendret.
 * Best effort: en annen avslutningshåndterer kan avslutte prosessen først, og da vises instansen som `stale` og senere `gone` i stedet for `stopped`. Returnerer en funksjon som melder deltakeren av igjen (tester).
 *
 * WP-H3 fiksrunde 1 (review A-M1): deltaker i den DELTE nedstengingskoordinatoren (`signal-drain.ts` i `@jarvis/core`), samme som `installPolicyAuditDrain`. Tidligere hadde hver installatør sine egne lyttere og sendte signalet på nytt
 * da DEN ENE var ferdig, så den raskeste draineren (journalen eller registeret) drepte prosessen mens den andre fortsatt skrev. Nå venter koordinatoren på ALLE (hver med sin egen frist) og sender signalet på nytt NØYAKTIG én gang.
 */
export function installWorkerRegistryDrain(
  handle: Pick<WorkerRegistryHandle, "stop">,
  options: { proc?: SignalDrainProc; deadlineMs?: number } = {}
): () => void {
  return registerSignalDrain({
    name: "worker_registry",
    drain: () => handle.stop(),
    deadlineMs: options.deadlineMs ?? WORKER_REGISTRY_DRAIN_DEADLINE_MS
  }, options.proc !== undefined ? { proc: options.proc } : {});
}
