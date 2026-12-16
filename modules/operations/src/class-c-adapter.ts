/**
 * WP-AUTH2b: klasse C-adaptere for driftsoppgaver (JARVIS_CANONICAL, D-64: Jarvis eier oppgavemodellen; ingen leverandør er domeneeier).
 *   - `operations.set_status`: den felles fabrikken (`statusMachineAdapter`, tool-gateway) med domenets EGEN tilstandsmaskin (`canTransitionOperationsTask`/`OPERATIONS_TASK_TRANSITIONS`) og den eksisterende lesehandlingen
 *     `operations.get_task`. `done`/`cancelled` setter lukketidspunktet (`closed_at`), og gjenåpning nullstiller det; en uendret status er en no-op i tjenesten.
 *   - `operations.escalate_task`: eskalering er en akkumulerende historikk uten no-op-vern (hvert kall øker nivået og setter tidspunkt og mottaker) og er IKKE reverserbar. Før: oppgaven finnes. Etter: `get_task` viser nivået økt med
 *     nøyaktig én, eskaleringstidspunktet er satt, og en uttrykkelig mottaker er den oppgitte (uten mottaker faller tjenesten tilbake til leverandørens eskaleringskontakt, og mottakeren kan ikke forutsies: den er tolerert).
 *     Rollback: MANUELL (nivået kan aldri senkes; hendelsen `escalated` står i `operations_task_events`).
 * Oppgavens fritekst (tittel, beskrivelse) leses aldri inn i bevis.
 */
import type { JsonValue } from "@jarvis/contracts";
import { statusMachineAdapter, type ClassCAdapter, type ClassCReads } from "@jarvis/tool-gateway";
import { OPERATIONS_TASK_TRANSITIONS, canTransitionOperationsTask } from "./state-machine.ts";
import type { OperationsTaskStatus } from "./types.ts";

type Obj = Record<string, JsonValue>;
const STATUSES = Object.keys(OPERATIONS_TASK_TRANSITIONS) as OperationsTaskStatus[];
const CLOSING: ReadonlySet<string> = new Set(["done", "cancelled"]);

export const operationsSetStatusAdapter: ClassCAdapter = statusMachineAdapter<OperationsTaskStatus>({
  key: "operations.set_status",
  tool_id: "operations",
  id_field: "task_id",
  read_action: "get_task",
  noun: "task",
  statuses: STATUSES,
  can_transition: canTransitionOperationsTask,
  transitions: OPERATIONS_TASK_TRANSITIONS,
  closing: CLOSING
});

const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
const isObj = (value: unknown): value is Obj => value !== null && typeof value === "object" && !Array.isArray(value);

function taskOf(reads: ClassCReads): Obj | null {
  const result = reads["task"];
  if (result === undefined || !result.ok) return null;
  return isObj(result.data) ? result.data : null;
}

function readParams(p: Record<string, JsonValue>): Record<string, JsonValue> {
  return { tenant_id: p["tenant_id"] ?? null, ...(p["memory_space"] !== undefined ? { memory_space: p["memory_space"] } : {}), task_id: p["task_id"] ?? null };
}

function escalationState(task: Obj): Obj {
  return {
    escalation_level: typeof task["escalation_level"] === "number" ? task["escalation_level"] : null,
    escalated: task["escalated_at"] !== null && task["escalated_at"] !== undefined && task["escalated_at"] !== "",
    escalated_to: typeof task["escalated_to_person_id"] === "string" ? task["escalated_to_person_id"] : null
  };
}

const escalationContext = (task: Obj): Obj => ({ task_id: typeof task["task_id"] === "string" ? task["task_id"] : null, status: typeof task["status"] === "string" ? task["status"] : null });

export const operationsEscalateTaskAdapter: ClassCAdapter = {
  key: "operations.escalate_task",
  // Uten uttrykkelig mottaker velger tjenesten leverandørens eskaleringskontakt: mottakeren kan ikke forutsies (en uttrykkelig mottaker har sin egen `equals`-forventning).
  tolerated: ["escalated_to"],

  validate: (p) => (!nonEmpty(p["tenant_id"]) ? "tenant_id_missing" : !nonEmpty(p["task_id"]) ? "task_id_missing" : p["escalated_to_person_id"] !== undefined && !nonEmpty(p["escalated_to_person_id"]) ? "escalated_to_person_id_invalid" : null),

  before: {
    reads: (p) => [{ id: "task", action: "get_task", parameters: readParams(p) }],
    judge(_p, reads) {
      const task = taskOf(reads);
      if (task === null) return { block: "task_not_found" };
      if (typeof task["escalation_level"] !== "number") return { block: "unknown_escalation_level" };
      return { block: null, warnings: task["status"] === "done" || task["status"] === "cancelled" ? ["task_closed"] : [] };
    },
    snapshot(_p, reads) {
      const task = taskOf(reads) ?? {};
      return { state: escalationState(task), context: escalationContext(task) };
    }
  },

  after: {
    reads: (p) => [{ id: "task", action: "get_task", parameters: readParams(p) }],
    snapshot(_p, _m, reads) {
      const task = taskOf(reads);
      if (task === null) throw new Error("class_c_operations_task_unreadable");
      return { state: escalationState(task), context: escalationContext(task) };
    }
  },

  expect(p, _m, before) {
    const level = before.state["escalation_level"];
    return [
      typeof level === "number" ? { path: "escalation_level", op: "equals", value: level + 1 } : { path: "escalation_level", op: "unobservable", reason: "escalation_level_unknown_before" },
      { path: "escalated", op: "equals", value: true },
      ...(typeof p["escalated_to_person_id"] === "string" ? [{ path: "escalated_to", op: "equals" as const, value: p["escalated_to_person_id"] }] : [])
    ];
  },

  rollback: (p, _m, before) => ({
    kind: "manual",
    steps: [],
    // F-5: under sladdegrensen (200 tegn) også med en ekte oppgave-id (`ops-tk-<uuid>`, 43 tegn): anvisningen først, forklaringen kort.
    note: `Eskaleringen kan ikke angres (nivået tilbakestilles aldri). Oppgave ${String(p["task_id"] ?? "ukjent")} hadde nivå ${typeof before.state["escalation_level"] === "number" ? before.state["escalation_level"] : "ukjent"} før kallet; se 'escalated' i operations_task_events.`
  })
};

export const operationsClassCAdapters = (): ClassCAdapter[] => [operationsSetStatusAdapter, operationsEscalateTaskAdapter];
