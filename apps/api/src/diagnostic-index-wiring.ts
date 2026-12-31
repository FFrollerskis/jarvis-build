// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import { registerSignalDrain, type SignalDrainProc } from "@jarvis/core";
import { createFailureHoldback, describeError, runDiagnosticProjection, type DiagnosticProjectionResult } from "@jarvis/diagnostics";

/**
 * WP-DX3a (HF6 DX-3): kobler diagnoseprosjektoren (`@jarvis/diagnostics`) til API-prosessen. Den leser hendelser Jarvis allerede har, gir dem et deterministisk avtrykk og lenker dem, og
 * skriver KUN i Jarvis' egne diagnosetabeller (og revisjonsspor med id-er). Ingen modell, ingen verktøy, ingen ekstern virkning, ingen endring av hendelsene.
 *
 * AV som standard (`JARVIS_DIAGNOSTIC_INDEX_ENABLED`, kun eksakt «true» slår på). AV er identisk med main: ingen timer, ingen lytter, ingen loggline og ingen databasekall.
 */
export const DIAGNOSTIC_INDEX_MEMORY_SPACE = "business" as const;
export const DIAGNOSTIC_INDEX_INTERVAL_MS_DEFAULT = 30_000;
export const DIAGNOSTIC_INDEX_INTERVAL_MS_MIN = 5_000;
export const DIAGNOSTIC_INDEX_INTERVAL_MS_MAX = 600_000;
export const DIAGNOSTIC_INDEX_BATCH_DEFAULT = 50;
export const DIAGNOSTIC_INDEX_BATCH_MIN = 1;
export const DIAGNOSTIC_INDEX_BATCH_MAX = 500;
/** Nedstenging venter høyst så lenge på en pågående kjøring (transaksjonen rulles ellers tilbake av databasen og tas på nytt neste gang). */
export const DIAGNOSTIC_INDEX_DRAIN_DEADLINE_MS = 5_000;
/** En hendelse som feilet prøves igjen tidligst etter denne tiden (kun i minnet), så den ikke sulter ut nyere. */
export const DIAGNOSTIC_INDEX_FAILURE_HOLD_MS = 600_000;

export interface DiagnosticIndexConfig {
  enabled: boolean;
  intervalMs: number;
  batch: number;
}

function integer(env: Record<string, string | undefined>, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} ugyldig: "${raw.slice(0, 40)}" - heltall mellom ${min} og ${max}`);
  return value;
}

/** Avslått (standard) leser ingenting annet. Påslått med en ugyldig verdi KASTER (fail-closed oppstart, samme prinsipp som `parseIncidentProducerConfig`). */
export function parseDiagnosticIndexConfig(env: Record<string, string | undefined>): DiagnosticIndexConfig {
  if (env["JARVIS_DIAGNOSTIC_INDEX_ENABLED"] !== "true") return { enabled: false, intervalMs: DIAGNOSTIC_INDEX_INTERVAL_MS_DEFAULT, batch: DIAGNOSTIC_INDEX_BATCH_DEFAULT };
  return {
    enabled: true,
    intervalMs: integer(env, "JARVIS_DIAGNOSTIC_INDEX_INTERVAL_MS", DIAGNOSTIC_INDEX_INTERVAL_MS_DEFAULT, DIAGNOSTIC_INDEX_INTERVAL_MS_MIN, DIAGNOSTIC_INDEX_INTERVAL_MS_MAX),
    batch: integer(env, "JARVIS_DIAGNOSTIC_INDEX_BATCH", DIAGNOSTIC_INDEX_BATCH_DEFAULT, DIAGNOSTIC_INDEX_BATCH_MIN, DIAGNOSTIC_INDEX_BATCH_MAX)
  };
}

export interface DiagnosticIndexLoop {
  /** Kjører ÉN runde nå. `null` = en forrige runde pågår fortsatt (aldri to samtidig) eller løkka er stoppet. */
  tick(): Promise<DiagnosticProjectionResult | null>;
  start(): void;
  /** Stopper timeren og venter på en pågående runde. */
  stop(): Promise<void>;
}

export function createDiagnosticIndexLoop(opts: {
  intervalMs: number;
  run: () => Promise<DiagnosticProjectionResult>;
  log?: (line: Record<string, unknown>) => void;
}): DiagnosticIndexLoop {
  const log = opts.log ?? ((line) => console.log(JSON.stringify(line)));
  let inFlight: Promise<DiagnosticProjectionResult | null> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const runOnce = async (): Promise<DiagnosticProjectionResult | null> => {
    try {
      const r = await opts.run();
      // Kun tall (aldri innhold), og stille når det ikke skjedde noe.
      if (r.examined > 0 || r.edges > 0 || r.failed > 0) log({ msg: "diagnostic_index_run", ...r });
      return r;
    } catch (err) {
      log({ msg: "diagnostic_index_error", ...describeError(err) });
      return null;
    }
  };
  const tick = async (): Promise<DiagnosticProjectionResult | null> => {
    if (stopped) return null;
    if (inFlight) {
      log({ msg: "diagnostic_index_skipped_overlap" });
      return null;
    }
    inFlight = runOnce();
    try {
      return await inFlight;
    } finally {
      inFlight = undefined;
    }
  };
  return {
    tick,
    start() {
      if (stopped || timer) return;
      timer = setInterval(() => void tick(), opts.intervalMs);
      timer.unref();
    },
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      await inFlight;
    }
  };
}

export interface DiagnosticIndexDeps {
  pool: pg.Pool;
  env: Record<string, string | undefined>;
  /** Eierens tenant (hendelsesprodusentene skriver dit, i `business`-rommet). */
  tenantId: string;
  log?: (line: Record<string, unknown>) => void;
  proc?: SignalDrainProc;
}

/** Starter prosjektoren. Avslått: returnerer `undefined` uten å gjøre noe som helst. Påslått med ugyldig verdi: kaster (oppstarten stopper). */
export function startDiagnosticIndexProjector(deps: DiagnosticIndexDeps): DiagnosticIndexLoop | undefined {
  const config = parseDiagnosticIndexConfig(deps.env);
  if (!config.enabled) return undefined;
  const log = deps.log ?? ((line: Record<string, unknown>) => console.log(JSON.stringify(line)));
  const holdback = createFailureHoldback({ holdMs: DIAGNOSTIC_INDEX_FAILURE_HOLD_MS });
  const loop = createDiagnosticIndexLoop({
    intervalMs: config.intervalMs,
    log,
    run: () => runDiagnosticProjection(
      { pool: deps.pool, log: (line) => console.error(line), holdback },
      { tenantId: deps.tenantId, spaceId: DIAGNOSTIC_INDEX_MEMORY_SPACE, limit: config.batch }
    )
  });
  loop.start();
  const unregister = registerSignalDrain(
    { name: "diagnostic_index", drain: () => loop.stop(), deadlineMs: DIAGNOSTIC_INDEX_DRAIN_DEADLINE_MS },
    deps.proc !== undefined ? { proc: deps.proc } : {}
  );
  return {
    tick: loop.tick,
    start: loop.start,
    async stop() {
      unregister();
      await loop.stop();
    }
  };
}
