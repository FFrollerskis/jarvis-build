// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import { consumeEvents, readConsumerCursor, redactForLog, registerSignalDrain, type BlockedEvent, type OutboxHandler, type SignalDrainProc } from "@jarvis/core";
import { EXPERIENCE_CONSUMER_ID, parseEventBackboneFlag } from "./event-backbone.ts";
import { createExperienceLoop, type ExperienceLedger, type ExperienceLoop } from "./experience-ledger-wiring.ts";
import { underBrake, type BrakeReader } from "./kill-switch-brake.ts";

/**
 * WP-DX1b (HF6 §15): utboks-konsumentene i api-prosessen. Første konsument er `ci.experience-ledger`: den VEKKER erfaringsregisterets prosjektor når en jobb er avsluttet eller en rettelse er skrevet.
 *
 * Konsumenten er en vekker, aldri sannhetskilden: prosjektoren leser kildene selv, og femminuttersløkken går uendret. Handleren gjør kun database-arbeid (tidsgrenser) og merker; hendelser den ikke bryr seg om kvitteres.
 * Blir en hendelse uleselig eller feiler, står markøren (ingen auto-hopp): nye forsøk med økende mellomrom, vakthunden varsler, og kun eierens `event-consumers-cli` kan hoppe over den (auditert).
 * Runden står under nødbremsen. Ingen modell, ingen verktøy, ingen ekstern virkning. Starter KUN med BÅDE hendelsesbærebjelken og erfaringsregisteret på.
 */
export const EVENT_CONSUMER_JOB = "experience-event-consumer";
export const EVENT_CONSUMER_INTERVAL_MS = 15_000;
export const EVENT_CONSUMER_BATCH = 100;
/** En runde tømmer høyst dette mange partier; resten tas neste runde (ingen evig runde mot en produsent som skriver raskere). */
export const EVENT_CONSUMER_MAX_BATCHES = 20;
export const EVENT_CONSUMER_RETRY_BASE_MS = 15_000;
export const EVENT_CONSUMER_RETRY_MAX_MS = 3_600_000;
export const EVENT_CONSUMER_DRAIN_DEADLINE_MS = 5_000;
export const EVENT_CONSUMER_BRAKE_LOG_EVERY_MS = 900_000;
const HANDLER_STATEMENT_TIMEOUT = "5s";
const HANDLER_IDLE_TIMEOUT = "10s";
/** Typene som vekker prosjektoren. Alle andre typer kvitteres uten virkning. */
const WAKE_TYPES: ReadonlySet<string> = new Set(["TaskCompleted", "CorrectionReceived"]);

/** Samlet ventetid fra FØRSTE blokkering til forsøk nummer `attempts` + 1: 15 s, 30 s, 60 s ... (taket er én time pr steg). */
export function retryDelayMs(attempts: number): number {
  let total = 0;
  for (let i = 0; i < attempts; i += 1) total += Math.min(EVENT_CONSUMER_RETRY_BASE_MS * 2 ** Math.min(i, 30), EVENT_CONSUMER_RETRY_MAX_MS);
  return total;
}

/** Er det på tide å prøve den blokkerte hendelsen igjen? Et uleselig tidspunkt gir et forsøk (aldri evig venting). */
export function retryDue(blocked: Pick<BlockedEvent, "attempts" | "blocked_at">, nowMs: number): boolean {
  const since = Date.parse(blocked.blocked_at);
  return Number.isNaN(since) || nowMs >= since + retryDelayMs(blocked.attempts);
}

export interface EventConsumerDeps {
  pool: pg.Pool;
  env: Readonly<Record<string, string | undefined>>;
  killSwitch: BrakeReader;
  /** Eierens tenant: samme som erfaringsregisteret arbeider i. */
  tenantId: string;
  /** Erfaringsregisteret når det er på. Uten det er det ingen å vekke, og ingen konsument starter. */
  ledger: ExperienceLedger | undefined;
  log?: (line: Record<string, unknown>) => void;
  proc?: SignalDrainProc;
  now?: () => number;
}

export interface EventConsumers {
  /** Løkken (`tick` kjører én runde under nødbremsen). */
  loop: ExperienceLoop;
  start(): void;
  stop(): Promise<void>;
}

/** `undefined` (ingenting skjer) uten begge flaggene. Ingenting kjører før `start()`. */
export function createEventConsumers(deps: EventConsumerDeps): EventConsumers | undefined {
  const log = deps.log ?? ((line: Record<string, unknown>): void => console.log(JSON.stringify(line)));
  if (!parseEventBackboneFlag(deps.env)) return undefined;
  const ledger = deps.ledger;
  if (ledger === undefined) {
    log({ msg: "event_consumers_idle", reason: "experience_ledger_off" });
    return undefined;
  }
  const { pool, tenantId, killSwitch } = deps;
  const now = deps.now ?? ((): number => Date.now());
  let reportedBlock = "";

  const drain = async (): Promise<void> => {
    let wake = false;
    const handler: OutboxHandler = async (event, { client }) => {
      await client.query(`SET LOCAL statement_timeout = '${HANDLER_STATEMENT_TIMEOUT}'`);
      await client.query(`SET LOCAL idle_in_transaction_session_timeout = '${HANDLER_IDLE_TIMEOUT}'`);
      if (WAKE_TYPES.has(event.envelope.event_type)) wake = true;
    };
    try {
      for (let batch = 0; batch < EVENT_CONSUMER_MAX_BATCHES; batch += 1) {
        const cursor = await readConsumerCursor(pool, tenantId, EXPERIENCE_CONSUMER_ID);
        const retryBlocked = cursor?.blocked ? retryDue(cursor.blocked, now()) : true;
        const result = await consumeEvents(pool, tenantId, EXPERIENCE_CONSUMER_ID, handler, { limit: EVENT_CONSUMER_BATCH, retryBlocked });
        if (result.blocked !== null) {
          const key = `${result.blocked.event_id}:${result.blocked.attempts}`;
          if (key !== reportedBlock) log({ msg: "event_consumer_blocked", consumer: EXPERIENCE_CONSUMER_ID, event_id: result.blocked.event_id, attempts: result.blocked.attempts, error_class: result.blocked.error_class });
          reportedBlock = key;
        }
        if (result.outcome !== "limit") break;
      }
    } finally {
      // Vekkingen gjelder også når en senere hendelse blokkerer eller runden feiler: det som ER levert skal leses.
      if (wake) await ledger.projector.kick();
    }
  };

  const loop = createExperienceLoop({
    intervalMs: EVENT_CONSUMER_INTERVAL_MS,
    onError: (err) => log({ msg: "event_consumer_failed", consumer: EXPERIENCE_CONSUMER_ID, error: redactForLog(err, 200) }),
    run: async () => {
      await underBrake(killSwitch, EVENT_CONSUMER_JOB, drain, { logEveryMs: EVENT_CONSUMER_BRAKE_LOG_EVERY_MS });
    }
  });

  let unregister: (() => void) | undefined;
  return {
    loop,
    start() {
      log({ msg: "event_consumers_started", consumers: [EXPERIENCE_CONSUMER_ID] });
      loop.start();
      unregister = registerSignalDrain({ name: "event_consumers", drain: () => loop.stop(), deadlineMs: EVENT_CONSUMER_DRAIN_DEADLINE_MS }, deps.proc !== undefined ? { proc: deps.proc } : {});
    },
    async stop() {
      unregister?.();
      unregister = undefined;
      await loop.stop();
    }
  };
}

/** Oppstartskoblingen i main.ts: bygger og STARTER konsumenten. `undefined` når ett av flaggene er av. Kaster ved en ugyldig flaggverdi (oppstarten stopper). */
export function startEventConsumers(deps: EventConsumerDeps): EventConsumers | undefined {
  const consumers = createEventConsumers(deps);
  consumers?.start();
  return consumers;
}
