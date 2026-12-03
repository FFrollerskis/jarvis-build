import type { CiEventType } from "../src/learning-events.ts";

/**
 * WP-CI0: delte testbyggere for hendelseskatalogen. Alt er syntetisk. Hemmelighetsformede, e-postformede, telefonformede og URL-formede verdier bygges SAMMENSATT ved kjøring (aldri som literaler i en fil).
 * `validView(type)` gir en GYLDIG, minimal konsumentvisning (eller produsert hendelse) for hver av de 19 hendelsene som har et skjema; testene endrer ÉN ting om gangen.
 */
const cp = (...codes: number[]): string => String.fromCodePoint(...codes);

export const BAD_STRINGS = Object.freeze({
  email: ["navn", cp(0x40), "eksempel", ".invalid"].join(""),
  url: ["https", ":", cp(0x2f), cp(0x2f), "eksempel.invalid", cp(0x2f), "sti"].join(""),
  phone: [cp(0x2b), "47", "00000000"].join(""),
  freeText: "dette er fritekst med mellomrom og innhold",
  multiline: ["linje1", cp(0x0a), "linje2"].join(""),
  bearer: ["Bearer", " ", "q".repeat(24)].join(""),
  keyValue: ["api_", "key", "=", "Z".repeat(20)].join(""),
  pem: ["-----", "BEGIN ", "PRIVATE ", "KEY", "-----"].join(""),
  longBlob: "x".repeat(2000),
  empty: ""
});

export const SECRETISH = Object.freeze({
  /** Skal aldri gjengis i en feilmelding eller et resultat. */
  value: ["tok", "en=", "ABCD".repeat(10)].join("")
});

const EVENT_REF = "event:3f2b8f2e-aaaa-4bbb-8ccc-0123456789ab";
const TRACE = "0af7651916cd43dd8448eb211c80319c";

export const SCOPE_FIXTURE = Object.freeze({ tenant_id: "tenant-1", memory_space_id: "business" });

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

const common = (type: string, version = "1.0.0"): Record<string, Json> => ({
  event_type: type,
  schema_version: version,
  scope: { ...SCOPE_FIXTURE },
  payload_ref: EVENT_REF,
  occurred_at: "2026-12-03T10:00:00.000Z",
  dedupe_key: `${type}:k1`
});

const SPECIFIC: Readonly<Record<string, Record<string, Json>>> = {
  TaskCompleted: { trace_ref: TRACE, task_family: "tool.read", outcome: "SUCCESS", outcome_ref: "tool_execution:te-1", risk_class: "A" },
  CommitmentClosed: { commitment_ref: "commitment:c-1", delivery_state: "delivered", closure_state: "closed", source_ref: "message:m-1" },
  ReminderMissed: { commitment_ref: "commitment:c-2", delivery_state: "not_delivered", closure_state: "open", source_ref: "message:m-2" },
  CallCompleted: { call_ref: "call:ca-1", contact_ref: "contact:co-1", task_ref: "task:t-1", outcome: "SUCCESS", identity_confidence: 0.9 },
  CRMOutcome: { contact_ref: "contact:co-1", task_ref: "task:t-1", outcome: "PARTIAL", identity_confidence: 0.5 },
  CorrectionReceived: { experience_ref: "session:s-1", correction_scope: "session", actor_ref: "user:u-1", confirmation: "confirmed" },
  ObservationDeferred: { observation_ref: "signal:sig-1", decision_state: "ignore", reason_code: "below_threshold", policy_version: "policy:v7" },
  KnowledgeNeeded: { question_ref: "gap:g-1", trigger: "capture_gap", impact: "medium", urgency: "soon" },
  EvalRequested: { candidate_ref: "candidate:cand-1", evidence_refs: ["evidence:e-1"], dataset_plan_ref: "plan:p-1", risk_class: "B" },
  EvaluationCompleted: { eval_ref: "eval:ev-1", dataset_version: "dataset:d-v3", metrics: [{ name: "task_success", value: 0.82, n: 120, uncertainty: 0.07 }], safety: "pass" },
  CapabilityStateChanged: { ev_capability_id: "capability:cap-1", prior_state: "SANDBOX", new_state: "VERIFIED", capability_version: "capability-version:1.2.0", policy_refs: ["policy:v7"] },
  PersonalityProposalDisposition: { proposal_ref: "proposal:pr-1", disposition: "accepted", applied_version: "persona:v3" },
  ExpertVersionRecalled: { expert_ref: "expert:ex-1", expert_version: "expert-version:1.0.0", recall_reason: "poisoned_source" },
  DataDeletionRequired: { source_refs: ["source:s-1"], policy_ref: "policy:erasure-1" },
  ProgramContractMismatch: { component_id: "ev.eval-lab", expected_version: "1.0.0", actual_version: "0.1.0", deploy_ref: "deploy:d-1" },
  IncidentOpened: { incident_ref: "incident:i-1", severity: "high", trace_ref: TRACE, component_id: "core.tool-gateway", error_code: "TOOL_CONNECTOR.API_SERVER_ERROR" },
  DiagnosticBundleReady: { incident_ref: "incident:i-1", evidence_refs: ["evidence:e-1", "evidence:e-2"], last_known_good_ref: "baseline:b-1" },
  FaultFingerprintMatched: { incident_ref: "incident:i-1", fingerprint_ref: "fingerprint:f-1", evidence_score: 0.93, known_fix_ref: "fix:fx-1" },
  RuntimeBaselineChanged: { component_id: "core.tool-gateway", prior_version_set_ref: "versionset:v-1", new_version_set_ref: "versionset:v-2", evidence_ref: "evidence:e-9" }
};

/** Typene som har et skjema (alle unntatt `OperationalGateChanged`, som har sin egen kontraktfil). */
export const SCHEMA_TYPES: readonly CiEventType[] = Object.freeze(Object.keys(SPECIFIC) as CiEventType[]);

/** En gyldig, minimal visning for `type`. En ny kopi hver gang (testene endrer den). */
export function validView(type: CiEventType): Record<string, Json> {
  const specific = SPECIFIC[type];
  if (specific === undefined) throw new Error(`ingen fixtur for ${type}`);
  return structuredClone({ ...common(type), ...specific }) as Record<string, Json>;
}

/** Alle blad (streng/tall) i en visning som stier, f.eks. `["scope","tenant_id"]` og `["metrics",0,"name"]`. */
export function leafPaths(value: Json, path: Array<string | number> = []): Array<Array<string | number>> {
  if (typeof value === "string" || typeof value === "number") return [path];
  if (Array.isArray(value)) return value.flatMap((item, index) => leafPaths(item, [...path, index]));
  if (value !== null && typeof value === "object") return Object.entries(value).flatMap(([key, child]) => leafPaths(child, [...path, key]));
  return [];
}

/** Kopi av `view` med bladet på `path` satt til `replacement`. */
export function withLeaf(view: Record<string, Json>, path: ReadonlyArray<string | number>, replacement: Json): Record<string, Json> {
  const copy = structuredClone(view) as Record<string, Json>;
  let node: Json = copy;
  for (const step of path.slice(0, -1)) node = (node as Record<string | number, Json>)[step] as Json;
  (node as Record<string | number, Json>)[path[path.length - 1] as string | number] = replacement;
  return copy;
}

/** Kopi av `view` uten feltet på toppnivå. */
export function without(view: Record<string, Json>, field: string): Record<string, Json> {
  const copy = structuredClone(view) as Record<string, Json>;
  delete copy[field];
  return copy;
}
