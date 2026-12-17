import type { OutcomeActionInput, OutcomeDecisionInput, OutcomeExperimentInput, OutcomeObservationInput, OutcomeWriteContext } from "@jarvis/contracts";

/** Nøytrale IDer (ingen personnavn, ingen kundedata). Tidspunktene ligger i fortiden: DB-klokka er alltid senere. */
export const TENANT_A = "ev11-tenant-a";
export const TENANT_B = "ev11-tenant-b";
export const PERSON_A = "ev11-person-a";
export const PERSON_B = "ev11-person-b";

export const TIMES = {
  registered: "2026-03-01T12:00:00.000Z",
  windowStart: "2026-03-02T00:00:00.000Z",
  windowEnd: "2026-03-09T00:00:00.000Z",
  decided: "2026-03-02T01:00:00.000Z",
  acted: "2026-03-02T01:05:00.000Z"
} as const;

export const ctx = (over: Partial<OutcomeWriteContext> = {}): OutcomeWriteContext => ({
  tenant_id: TENANT_A,
  memory_space_id: "business",
  person_id: PERSON_A,
  source: "growth_experiment_projector",
  task_id: "task-ev11-1",
  session_id: "session-ev11-1",
  ...over
});

export const experimentInput = (over: Partial<OutcomeExperimentInput> = {}): OutcomeExperimentInput => ({
  idempotency_key: "exp-1",
  domain: "ads",
  method: "ab_test",
  control_arm_key: "control",
  treatment_arm_keys: ["variant_b"],
  control_share_bp: 5000,
  min_sample_per_arm: 100,
  primary_metric_key: "ctr",
  primary_metric_kind: "proportion",
  expected_direction: "increase",
  window_start: TIMES.windowStart,
  window_end: TIMES.windowEnd,
  status: "registered",
  ...over
});

export const decisionInput = (experimentId: string | undefined, arm: string | undefined, over: Partial<OutcomeDecisionInput> = {}): OutcomeDecisionInput => ({
  idempotency_key: "dec-1",
  domain: "ads",
  decision_kind: "ad_variant_test",
  strategy_key: "creative",
  subject_kind: "campaign",
  subject_id: "campaign-1",
  risk_class: "B",
  expected_metric_key: "ctr",
  expected_direction: "increase",
  expected_window_days: 7,
  ...(experimentId !== undefined && arm !== undefined ? { experiment_id: experimentId, arm } : {}),
  decided_at: TIMES.decided,
  ...over
});

export const actionInput = (decisionId: string, over: Partial<OutcomeActionInput> = {}): OutcomeActionInput => ({
  idempotency_key: "act-1",
  decision_id: decisionId,
  action_ref: { kind: "tool_execution", id: "exec-1" },
  status: "executed",
  acted_at: TIMES.acted,
  ...over
});

/** Kontrollert observasjon (A/B): behandling 120/1000 mot kontroll 90/1000 (forskjell 3 prosentpoeng). */
export const observationInput = (decisionId: string, experimentId: string | undefined, arm: string | undefined, over: Partial<OutcomeObservationInput> = {}): OutcomeObservationInput => ({
  idempotency_key: "obs-1",
  decision_id: decisionId,
  ...(experimentId !== undefined && arm !== undefined ? { experiment_id: experimentId, arm_key: arm } : {}),
  metric_key: "ctr",
  metric_kind: "proportion",
  treatment: { n: 1000, value: 120 },
  control: { n: 1000, value: 90 },
  window_start: TIMES.windowStart,
  window_end: TIMES.windowEnd,
  measurement_source_kind: "growth_experiment_outcome",
  measurement_source_id: "outcome-1",
  source_trust: "deterministic",
  verifier_kind: "rule",
  outcome_state: "SUCCESS",
  data_quality: "ok",
  confounders: [],
  method: experimentId !== undefined ? "ab_test" : "none",
  ...over
});
