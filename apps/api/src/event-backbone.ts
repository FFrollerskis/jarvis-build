// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { randomUUID } from "node:crypto";
import type pg from "pg";
import {
  CORRELATION_ID_FORMAT, EVENT_TYPE_REGISTRY, classifyTaskFamily, legacySpanToW3c, legacyTraceToW3c, type TaskCompletedPayload
} from "@jarvis/contracts";
import { appendEventV2, EventOutboxError } from "@jarvis/core";
import { combinedSensitivity, erasedSince, exclusionOf, jobMarkedRestrictedSql, learningSpace, readErasureCutoffs } from "@jarvis/learning";
import type { TaskQueueHooks, TerminalStatus, TerminalTransition } from "@jarvis/tasks";
import { createExperiencePorts } from "./experience-ledger-wiring.ts";

/**
 * WP-DX1b del a: koblingen av postboksen (WP-DX1a) til kjørende kode. Her: flagget `JARVIS_EVENT_BACKBONE` og den første PRODUSENTEN, `TaskCompleted`, i samme transaksjon som køens overgang til en terminal status
 * (api og worker bygger køen med samme krok). AV som standard: uten flagg finnes ingen krok, ingen hendelser og ingen ekstra SQL.
 *
 * Hendelsen bærer KUN referanser og lukkede verdier (familie, utfall, risikoklasse, jobb-id, sluttidspunkt): aldri mål, resultat, feiltekst eller kontrakt. Utvalget er CI1a sine regler i samme rekkefølge som
 * `modules/learning/src/producers/tasks.ts` (samme porter, samme funksjoner): slettet, helse/begrenset eller ukjent område gir ingen hendelse, og kun eierens egne tenanter (eksterne organisasjoner er DEFERRED).
 * Aktøren er en tjeneste (aldri `user:`); personen nås via `task_id`. En feil her kan aldri påvirke jobben: køen ruller kroken tilbake til sitt eget savepoint.
 */
/** Konsument-id i utboksen (`event_consumer_cursors`). Delt mellom konsumenten (api), vakthundsjekken (worker) og eierens kommandolinje. */
export const EXPERIENCE_CONSUMER_ID = "ci.experience-ledger";
export const EVENT_BACKBONE_FLAG = "JARVIS_EVENT_BACKBONE";
export const TASK_EVENT_SOURCE = "core.tasks";
export const TASK_EVENT_ACTOR = "service:core.tasks";

/** Kun eksakt «on» slår på; usatt, tom og «off» er av. Alt annet nekter oppstart (verdien gjengis aldri). */
export function parseEventBackboneFlag(env: Readonly<Record<string, string | undefined>>): boolean {
  const raw = env["JARVIS_EVENT_BACKBONE"];
  if (raw === "on") return true;
  if (raw === undefined || raw === "" || raw === "off") return false;
  throw new Error("event_backbone_flag_invalid: JARVIS_EVENT_BACKBONE har en ukjent verdi (kun «on» slår på; usatt, tom og off er av)");
}

/** Utfallet følger aldri mer enn det vi vet: «ferdig» har ikke bevist noe (samme regel som CI1a). */
const TASK_OUTCOME: Readonly<Record<TerminalStatus, TaskCompletedPayload["outcome"]>> = Object.freeze({ completed: "UNKNOWN", failed: "FAILED", cancelled: "ABORTED" });

/** Porten for jobbfaktaene bruker ingen verktøy: registeret trenger kun å finnes. */
const NO_TOOLS = Object.freeze({ get: () => undefined });

interface TaskRow {
  owner_person_id: string;
  contract: unknown;
  /** Kun til klassifiseringen i flukt (`jobContentRestricted`); skrives aldri videre. */
  result: unknown;
  last_error: string | null;
  finished_at: Date | null;
  created_ms: number;
  observed_at: Date;
  marked: boolean;
}

const TASK_ROW_SQL = `
  SELECT k.owner_person_id, k.contract, k.result, k.last_error, k.finished_at, (extract(epoch FROM k.created_at) * 1000)::float8 AS created_ms,
         clock_timestamp() AS observed_at, ${jobMarkedRestrictedSql("k")} AS marked
    FROM tasks k WHERE k.task_id = $1 AND k.tenant_id = $2`;

export interface TaskEventOptions {
  /** Eierens egne tenanter: kun de får hendelser. */
  ownerTenants: readonly string[];
  /** Linjer med faste felt (aldri innhold eller feiltekst). Standard: `console.warn`. */
  log?: (line: string) => void;
}

async function emitTaskCompleted(client: pg.PoolClient, { tenantId, taskId, status }: TerminalTransition, log: (line: string) => void): Promise<void> {
  const row = (await client.query<TaskRow>(TASK_ROW_SQL, [taskId, tenantId])).rows[0];
  if (row === undefined || row.finished_at === null) return;

  const ports = createExperiencePorts(NO_TOOLS);
  const facts = ports.taskFacts(row.contract);
  if (facts.erased) return;
  if (row.marked || ports.jobContentRestricted(row)) return;
  const choice = learningSpace(facts.memory_spaces);
  if (choice.kind !== "space") return;
  if (erasedSince(await readErasureCutoffs(client, tenantId), row.created_ms, [row.owner_person_id], choice.space)) return;
  const sensitivity = combinedSensitivity([facts.data_sensitivity, ports.spaceSensitivity(choice.space)]);
  const decision = classifyTaskFamily({ source: "agent_task", agent_profile: facts.agent_profile, memory_space: choice.space, data_sensitivity: sensitivity });
  if (exclusionOf(decision) !== null) return;

  const dedupeKey = `task:${taskId}:${status}`;
  if (!CORRELATION_ID_FORMAT.test(dedupeKey)) {
    log(JSON.stringify({ msg: "task_event_skipped", reason: "task_id_not_representable", status }));
    return;
  }
  const finishedAt = row.finished_at.toISOString();
  try {
    const appended = await appendEventV2(client, {
      event_id: randomUUID(),
      event_type: "TaskCompleted",
      payload_schema_version: EVENT_TYPE_REGISTRY.get("TaskCompleted")?.payload_schema_version,
      trace_id: legacyTraceToW3c(`task:${taskId}`),
      span_id: legacySpanToW3c(dedupeKey),
      tenant_id: tenantId,
      memory_space_id: choice.space,
      actor_ref: TASK_EVENT_ACTOR,
      source_system: TASK_EVENT_SOURCE,
      task_id: taskId,
      occurred_at: finishedAt,
      observed_at: row.observed_at.toISOString(),
      dedupe_key: dedupeKey,
      trust_level: "internal",
      payload: {
        task_family: decision.task_family,
        outcome: TASK_OUTCOME[status],
        outcome_ref: { kind: "task", id: taskId },
        risk_class: decision.risk_ceiling ?? "D",
        completed_at: finishedAt
      } satisfies TaskCompletedPayload
    });
    if (appended.status === "conflict") log(JSON.stringify({ msg: "task_event_conflict", reason: appended.reason, status }));
  } catch (error) {
    // Lukket kode i loggen; feilen forplantes så køen ruller hele kroken tilbake.
    if (error instanceof EventOutboxError) log(JSON.stringify({ msg: "task_event_rejected", reason: error.reason, status }));
    throw error;
  }
}

export function createTaskEventHooks(opts: TaskEventOptions): TaskQueueHooks {
  const owners: readonly string[] = Object.freeze([...opts.ownerTenants]);
  const log = opts.log ?? ((line: string): void => console.warn(line));
  return {
    async onTerminal(client, transition) {
      if (!owners.includes(transition.tenantId)) return;
      await emitTaskCompleted(client, transition, log);
    }
  };
}

/** Køens kroker for denne prosessen: `undefined` når flagget er av (da sender køen nøyaktig samme SQL som før). */
export function taskEventHooksFromEnv(env: Readonly<Record<string, string | undefined>>, ownerTenants: readonly string[]): TaskQueueHooks | undefined {
  return parseEventBackboneFlag(env) ? createTaskEventHooks({ ownerTenants }) : undefined;
}
