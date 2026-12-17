import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CI_OUTCOME_STATES,
  DENY_ALL_CROSS_SPACE,
  EVENT_REF_KINDS,
  MemorySpaceSchema,
  OUTCOME_ACTION_STATUSES,
  OUTCOME_BACKDATE_LIMIT_DAYS,
  OUTCOME_EARLIEST_TIME,
  OUTCOME_HOLDOUT_MAX_CONTROL_SHARE_BP,
  OUTCOME_MAX_WINDOW_DAYS,
  OUTCOME_CAUSAL_CONFIDENCE,
  OUTCOME_CAUSAL_METHODS,
  OUTCOME_CLAIMS,
  OUTCOME_CONFOUNDERS,
  OUTCOME_CONTROLLED_METHODS,
  OUTCOME_DATA_QUALITIES,
  OUTCOME_DESIGN_METHODS,
  OUTCOME_DIRECTIONS,
  OUTCOME_DOMAINS,
  OUTCOME_EXPERIMENT_STATUSES,
  OUTCOME_EXPERIMENT_STATUS_RANK,
  OUTCOME_LEARNABLE_SPACES,
  OUTCOME_LEDGER_CONTRACT_VERSION,
  OUTCOME_LEDGER_TABLES,
  OUTCOME_METRIC_KINDS,
  OUTCOME_MIN_EVENTS_PER_ARM,
  OUTCOME_MIN_SAMPLE_PER_ARM_FLOOR,
  OUTCOME_NON_LEARNABLE_SPACES,
  OUTCOME_REJECT_REASONS,
  OUTCOME_RETENTION_DEFAULT_DAYS,
  OUTCOME_RETENTION_MAX_DAYS,
  OUTCOME_RETENTION_MIN_DAYS,
  OUTCOME_SOURCE_TRUST,
  OUTCOME_TRUST_SIGNALS,
  OUTCOME_VERIFIER_KINDS,
  OUTCOME_WRITE_SOURCES,
  OUTCOME_Z_95,
  OutcomeActionInputSchema,
  OutcomeActionRecordSchema,
  OutcomeAssessmentSchema,
  OutcomeDecisionInputSchema,
  OutcomeDecisionRecordSchema,
  OutcomeExperimentInputSchema,
  OutcomeExperimentRecordSchema,
  OutcomeExperimentStatusUpdateSchema,
  OutcomeLedgerCountsSchema,
  OutcomeLedgerExportSchema,
  OutcomeObservationInputSchema,
  OutcomeObservationRecordSchema,
  OutcomeReadScopeSchema,
  OutcomeStateSchema,
  OutcomeTrackRecordSchema,
  OutcomeWriteContextSchema,
  isOutcomeLearnableSpace,
  outcomeObservationRef
} from "../src/index.ts";

/**
 * WP-EV11 punkt 1: kontrakten for utfalls- og evidenslageret. Lukkede ordforråd (låst her og mot migrasjonen i `modules/outcome-ledger/test`), poster UTEN fritekst, strenge skjemaer, tverr-rom deny-all, og ingen avhengighet fra kontrakten til modulen.
 */

const T0 = "2026-03-01T00:00:00.000Z";
const T1 = "2026-03-08T00:00:00.000Z";
const TREC = "2026-03-09T12:00:00.000Z";

const ctxTags = { tenant_id: "tenant-a", memory_space_id: "business", actor_person_id: "person-a", source: "growth_experiment_projector", task_id: "task-1", session_id: "session-1", recorded_at: TREC, content_digest: "a".repeat(64) } as const;
const hex = (n: number): string => "0123456789abcdef".repeat(4).slice(0, n);
/** Kopi av et objekt uten de oppgitte nøklene (i stedet for en destrukturering med ubrukte variabler). */
const omit = <T extends Record<string, unknown>>(value: T, ...keys: string[]): Record<string, unknown> => Object.fromEntries(Object.entries(value).filter(([k]) => !keys.includes(k)));

const experimentInput = {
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
  window_start: T0,
  window_end: T1,
  status: "registered"
};
const decisionInput = {
  idempotency_key: "dec-1",
  domain: "ads",
  decision_kind: "ad_variant_test",
  strategy_key: "headline_length",
  subject_kind: "campaign",
  subject_id: "campaign-1",
  risk_class: "A",
  expected_metric_key: "ctr",
  expected_direction: "increase",
  expected_window_days: 7,
  experiment_id: `oex_${hex(32)}`,
  arm: "variant_b",
  decided_at: T0
};
const actionInput = { idempotency_key: "act-1", decision_id: `odc_${hex(32)}`, action_ref: { kind: "audit_event", id: "audit-1" }, status: "executed", acted_at: T0 };
const observationInput = {
  idempotency_key: "obs-1",
  decision_id: `odc_${hex(32)}`,
  experiment_id: `oex_${hex(32)}`,
  arm_key: "variant_b",
  metric_key: "ctr",
  metric_kind: "proportion",
  treatment: { n: 1000, value: 120 },
  control: { n: 1000, value: 90 },
  window_start: T0,
  window_end: T1,
  measurement_source_kind: "growth_experiment_outcome",
  measurement_source_id: "outcome-1",
  source_trust: "deterministic",
  verifier_kind: "rule",
  verifier_ref: "rule-1",
  outcome_state: "SUCCESS",
  data_quality: "ok",
  confounders: ["seasonality"],
  method: "ab_test"
};

describe("vokabularene er låst", () => {
  it("hvert lukket ordforråd har eksakt det avtalte innholdet", () => {
    expect([...OUTCOME_DOMAINS]).toEqual(["ads", "sales", "coding", "models", "voice", "personal"]);
    expect([...OUTCOME_CAUSAL_METHODS]).toEqual(["ab_test", "holdout", "control_period", "none"]);
    expect([...OUTCOME_DESIGN_METHODS]).toEqual(["ab_test", "holdout", "control_period"]);
    expect([...OUTCOME_CONTROLLED_METHODS]).toEqual(["ab_test", "holdout"]);
    expect([...OUTCOME_CAUSAL_CONFIDENCE]).toEqual(["none", "low", "medium", "high"]);
    expect([...OUTCOME_CLAIMS]).toEqual(["improved", "worsened", "no_detectable_change", "observed_after", "insufficient_evidence"]);
    expect([...OUTCOME_SOURCE_TRUST]).toEqual(["deterministic", "owner_confirmed"]);
    expect([...OUTCOME_EXPERIMENT_STATUSES]).toEqual(["registered", "running", "closed", "aborted"]);
    expect([...OUTCOME_ACTION_STATUSES]).toEqual(["planned", "executed", "skipped", "failed"]);
    expect([...OUTCOME_DATA_QUALITIES]).toEqual(["ok", "degraded", "unknown"]);
    expect([...OUTCOME_DIRECTIONS]).toEqual(["increase", "decrease"]);
    expect([...OUTCOME_METRIC_KINDS]).toEqual(["proportion", "mean", "ratio_of_sums"]);
    expect([...OUTCOME_VERIFIER_KINDS]).toEqual(["rule", "owner"]);
    expect([...OUTCOME_TRUST_SIGNALS]).toEqual(["lower", "hold", "review_candidate"]);
    expect([...OUTCOME_WRITE_SOURCES]).toEqual(["growth_experiment_projector", "owner_confirmed_entry"]);
    expect([...OUTCOME_CONFOUNDERS]).toEqual(["seasonality", "concurrent_change", "traffic_mix_shift", "budget_change", "tracking_change", "external_event", "novelty_effect", "selection_bias", "data_gap"]);
    expect([...OUTCOME_REJECT_REASONS]).toEqual([
      "invalid_input",
      "source_not_allowed",
      "space_not_learnable",
      "secret_detected",
      "idempotency_conflict",
      "parent_not_found",
      "design_invalid",
      "status_transition_invalid",
      "scope_denied",
      "cross_space_denied",
      "ledger_unavailable"
    ]);
    expect([...OUTCOME_LEDGER_TABLES]).toEqual(["outcome_ledger_actions", "outcome_ledger_observations", "outcome_ledger_decisions", "outcome_ledger_experiments"]);
    expect(OUTCOME_LEDGER_CONTRACT_VERSION).toBe(1);
  });

  it("ordforrådene er frosne (kan ikke utvides ved kjøring)", () => {
    for (const list of [OUTCOME_DOMAINS, OUTCOME_CAUSAL_METHODS, OUTCOME_CLAIMS, OUTCOME_SOURCE_TRUST, OUTCOME_REJECT_REASONS, OUTCOME_LEARNABLE_SPACES, OUTCOME_NON_LEARNABLE_SPACES]) {
      expect(Object.isFrozen(list)).toBe(true);
      expect(() => (list as unknown as string[]).push("x")).toThrow();
    }
  });

  it("utfallstilstanden gjenbruker HF6s liste og refene gjenbruker EventPayloadRef-slagene", () => {
    expect([...OutcomeStateSchema.options]).toEqual([...CI_OUTCOME_STATES]);
    for (const state of CI_OUTCOME_STATES) expect(OutcomeObservationInputSchema.safeParse({ ...observationInput, outcome_state: state }).success).toBe(true);
    expect(OutcomeObservationInputSchema.safeParse({ ...observationInput, outcome_state: "DONE" }).success).toBe(false);
    for (const kind of EVENT_REF_KINDS) expect(OutcomeActionInputSchema.safeParse({ ...actionInput, action_ref: { kind, id: "x-1" } }).success).toBe(true);
    expect(OutcomeActionInputSchema.safeParse({ ...actionInput, action_ref: { kind: "url", id: "x-1" } }).success).toBe(false);
    expect(outcomeObservationRef(`oob_${hex(32)}`)).toEqual({ kind: "evidence", id: `oob_${hex(32)}` });
  });

  it("rom: lærbare + ikke-lærbare = alle rom, og helse/gjest er aldri lærbare", () => {
    expect([...OUTCOME_LEARNABLE_SPACES, ...OUTCOME_NON_LEARNABLE_SPACES].sort()).toEqual([...MemorySpaceSchema.options].sort());
    expect([...OUTCOME_NON_LEARNABLE_SPACES]).toEqual(["health", "guest"]);
    for (const s of OUTCOME_NON_LEARNABLE_SPACES) expect(isOutcomeLearnableSpace(s)).toBe(false);
    for (const s of OUTCOME_LEARNABLE_SPACES) expect(isOutcomeLearnableSpace(s)).toBe(true);
    expect(OutcomeReadScopeSchema.safeParse({ tenant_id: "t", memory_space_id: "health" }).success).toBe(false);
    expect(OutcomeReadScopeSchema.safeParse({ tenant_id: "t", memory_space_id: "business" }).success).toBe(true);
  });

  it("statusrang og oppbevaringsgrenser", () => {
    expect(OUTCOME_EXPERIMENT_STATUS_RANK).toEqual({ registered: 0, running: 1, closed: 2, aborted: 2 });
    expect([OUTCOME_RETENTION_DEFAULT_DAYS, OUTCOME_RETENTION_MIN_DAYS, OUTCOME_RETENTION_MAX_DAYS]).toEqual([365, 30, 3650]);
    expect(OUTCOME_Z_95).toBe(1.959963984540054);
  });
});

describe("gyldige poster godtas (positiv kontroll)", () => {
  it("input og lagrede poster", () => {
    expect(OutcomeExperimentInputSchema.safeParse(experimentInput).success).toBe(true);
    expect(OutcomeDecisionInputSchema.safeParse(decisionInput).success).toBe(true);
    expect(OutcomeActionInputSchema.safeParse(actionInput).success).toBe(true);
    expect(OutcomeObservationInputSchema.safeParse(observationInput).success).toBe(true);
    expect(OutcomeExperimentRecordSchema.safeParse({ ...experimentInput, ...ctxTags, id: `oex_${hex(32)}`, registered_at: T0, status_changed_at: null }).success).toBe(true);
    expect(OutcomeDecisionRecordSchema.safeParse({ ...decisionInput, ...ctxTags, id: `odc_${hex(32)}` }).success).toBe(true);
    expect(OutcomeActionRecordSchema.safeParse({ ...actionInput, ...ctxTags, id: `oac_${hex(32)}` }).success).toBe(true);
    expect(OutcomeObservationRecordSchema.safeParse({ ...observationInput, ...ctxTags, id: `oob_${hex(32)}`, causal_confidence: "high" }).success).toBe(true);
    expect(OutcomeExperimentStatusUpdateSchema.safeParse({ experiment_id: `oex_${hex(32)}`, status: "running" }).success).toBe(true);
    expect(OutcomeWriteContextSchema.safeParse({ tenant_id: "t", memory_space_id: "business", person_id: "p", source: "growth_experiment_projector", task_id: "k", session_id: "s" }).success).toBe(true);
  });

  it("en observasjon uten metode-krav (none) trenger ikke eksperiment", () => {
    const rest = omit(observationInput, "experiment_id", "arm_key", "control");
    expect(OutcomeObservationInputSchema.safeParse({ ...rest, method: "none" }).success).toBe(true);
  });

  it("et vindu er høyst 366 døgn (F-A4): 366 døgn er innenfor, ett millisekund over er det ikke, for design og observasjon, input og lagret post", () => {
    const start = "2026-01-01T00:00:00.000Z";
    const within = "2027-01-02T00:00:00.000Z"; // nøyaktig 366 døgn
    const over = "2027-01-02T00:00:00.001Z";
    const issuesOf = (result: { success: boolean; error?: { issues: Array<{ message: string }> } }): string[] => (result.success ? [] : (result.error?.issues ?? []).map((i) => i.message));
    for (const [name, schema, base] of [
      ["eksperiment", OutcomeExperimentInputSchema, experimentInput],
      ["observasjon", OutcomeObservationInputSchema, observationInput]
    ] as const) {
      expect(schema.safeParse({ ...base, window_start: start, window_end: within }).success, `${name} 366 døgn`).toBe(true);
      const long = schema.safeParse({ ...base, window_start: start, window_end: over });
      expect(long.success, `${name} 366 døgn + 1 ms`).toBe(false);
      expect(issuesOf(long), name).toContain("window_too_long");
      expect(schema.safeParse({ ...base, window_start: "2025-01-01T00:00:00.000Z", window_end: "2026-06-01T00:00:00.000Z" }).success, `${name} 17 måneder`).toBe(false);
    }
    expect(OutcomeExperimentRecordSchema.safeParse({ ...experimentInput, ...ctxTags, id: `oex_${hex(32)}`, registered_at: T0, status_changed_at: null, window_start: start, window_end: over }).success).toBe(false);
    expect(OutcomeObservationRecordSchema.safeParse({ ...observationInput, ...ctxTags, id: `oob_${hex(32)}`, causal_confidence: "high", window_start: start, window_end: over }).success).toBe(false);
  });
});

describe("strengt: ukjente felt, fritekst og ikke-endelige tall avvises", () => {
  const inputs: [string, z.ZodTypeAny, Record<string, unknown>][] = [
    ["experiment", OutcomeExperimentInputSchema, experimentInput],
    ["decision", OutcomeDecisionInputSchema, decisionInput],
    ["action", OutcomeActionInputSchema, actionInput],
    ["observation", OutcomeObservationInputSchema, observationInput]
  ];

  for (const [name, schema, base] of inputs) {
    it(`${name}: et ukjent felt avvises`, () => {
      expect(schema.safeParse({ ...base, notes: "kommentar" }).success).toBe(false);
      expect(schema.safeParse({ ...base, tenant_id: "tenant-a" }).success).toBe(false);
    });
    it(`${name}: hvert tekstfelt avviser fritekst, linjeskift og for lang tekst`, () => {
      for (const [field, value] of Object.entries(base)) {
        if (typeof value !== "string") continue;
        for (const bad of ["to ord", "linje\nskift", "x".repeat(200), "", "<script>", "ÆØÅ"]) {
          expect(schema.safeParse({ ...base, [field]: bad }).success, `${name}.${field}=${JSON.stringify(bad).slice(0, 20)}`).toBe(false);
        }
      }
    });
  }

  it("tall: NaN, Infinity og -Infinity avvises overalt", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(OutcomeObservationInputSchema.safeParse({ ...observationInput, metric_kind: "mean", treatment: { n: 10, value: bad, spread: 1 }, control: { n: 10, value: 1, spread: 1 } }).success).toBe(false);
      expect(OutcomeObservationInputSchema.safeParse({ ...observationInput, metric_kind: "mean", treatment: { n: 10, value: 1, spread: bad }, control: { n: 10, value: 1, spread: 1 } }).success).toBe(false);
      expect(OutcomeObservationInputSchema.safeParse({ ...observationInput, treatment: { n: bad, value: 1 } }).success).toBe(false);
      expect(OutcomeExperimentInputSchema.safeParse({ ...experimentInput, control_share_bp: bad }).success).toBe(false);
      expect(OutcomeExperimentInputSchema.safeParse({ ...experimentInput, min_sample_per_arm: bad }).success).toBe(false);
      expect(OutcomeDecisionInputSchema.safeParse({ ...decisionInput, expected_window_days: bad }).success).toBe(false);
    }
    expect(OutcomeObservationInputSchema.safeParse({ ...observationInput, treatment: { n: 1.5, value: 1 } }).success).toBe(false);
    expect(OutcomeObservationInputSchema.safeParse({ ...observationInput, treatment: { n: -1, value: 0 } }).success).toBe(false);
    // basisen er gyldig (inkl. `truncated`), så avvisningen under skyldes NaN og ikke en manglende nøkkel
    const trackRecord = { key: { domain: "ads", decision_kind: "kk", strategy_key: "ss" }, observations: 0, claims: { improved: 0, worsened: 0, no_detectable_change: 0, observed_after: 0, insufficient_evidence: 0 }, controlled_improved: 0, negative_observed: 0, trust_signal: "hold", truncated: false };
    expect(OutcomeTrackRecordSchema.safeParse(trackRecord).success).toBe(true);
    expect(OutcomeTrackRecordSchema.safeParse({ ...trackRecord, observations: Number.NaN }).success).toBe(false);
  });

  it("strategihistorikken bærer `truncated` (L-1): påkrevd og boolsk, så en avkortet historikk aldri kan utelates eller gis en annen form enn ja/nei", () => {
    const record = { key: { domain: "ads", decision_kind: "kk", strategy_key: "ss" }, observations: 3, claims: { improved: 3, worsened: 0, no_detectable_change: 0, observed_after: 0, insufficient_evidence: 0 }, controlled_improved: 3, negative_observed: 0, trust_signal: "review_candidate" };
    expect(OutcomeTrackRecordSchema.safeParse({ ...record, truncated: false }).success).toBe(true);
    expect(OutcomeTrackRecordSchema.safeParse({ ...record, truncated: true }).success).toBe(true);
    expect(OutcomeTrackRecordSchema.safeParse(record).success).toBe(false);
    for (const bad of [undefined, null, "true", "false", 0, 1]) expect(OutcomeTrackRecordSchema.safeParse({ ...record, truncated: bad }).success, String(bad)).toBe(false);
    expect(OutcomeTrackRecordSchema.safeParse({ ...record, truncated: false, extra: 1 }).success).toBe(false);
  });

  it("minste utvalg per arm: gulvet er 30 (lead-beslutning under D-497, D-nummer tildeles i docs-bølgen; ett utvalg under det bærer ingen normaltilnærming) og taket er 1 000 000 000", () => {
    expect(OUTCOME_MIN_SAMPLE_PER_ARM_FLOOR).toBe(30);
    expect(OUTCOME_MIN_EVENTS_PER_ARM).toBe(5);
    for (const [n, ok] of [[0, false], [1, false], [2, false], [3, false], [29, false], [29.5, false], [30, true], [31, true], [1_000_000_000, true], [1_000_000_001, false]] as const) {
      expect(OutcomeExperimentInputSchema.safeParse({ ...experimentInput, min_sample_per_arm: n }).success, String(n)).toBe(ok);
    }
  });

  it("lagrede poster er strenge og krever hele merkingen (person, tenant, rom, kilde, task, økt)", () => {
    const rec = { ...decisionInput, ...ctxTags, id: `odc_${hex(32)}` };
    expect(OutcomeDecisionRecordSchema.safeParse({ ...rec, extra: 1 }).success).toBe(false);
    for (const field of ["tenant_id", "memory_space_id", "actor_person_id", "source", "task_id", "session_id", "recorded_at", "content_digest", "id"]) {
      expect(OutcomeDecisionRecordSchema.safeParse(omit(rec, field)).success, field).toBe(false);
    }
    expect(OutcomeDecisionRecordSchema.safeParse({ ...rec, memory_space_id: "health" }).success).toBe(false);
    expect(OutcomeDecisionRecordSchema.safeParse({ ...rec, memory_space_id: "guest" }).success).toBe(false);
    expect(OutcomeDecisionRecordSchema.safeParse({ ...rec, id: "odc_zz" }).success).toBe(false);
    expect(OutcomeDecisionRecordSchema.safeParse({ ...rec, content_digest: "ABC" }).success).toBe(false);
  });

  it("skriveren kan ikke oppgi kausal tillit eller påstand (de utledes)", () => {
    expect(OutcomeObservationInputSchema.safeParse({ ...observationInput, causal_confidence: "high" }).success).toBe(false);
    expect(OutcomeObservationInputSchema.safeParse({ ...observationInput, claim: "improved" }).success).toBe(false);
    expect(OutcomeAssessmentSchema.safeParse({ claim: "improved", reason: "controlled_effect", causal_confidence: "high", controlled: true, effect: null, extra: 1 }).success).toBe(false);
  });
});

describe("tverrfeltsregler", () => {
  it("ab_test/holdout krever eksperiment OG arm; eksperiment og arm kommer sammen", () => {
    const noDesign = omit(observationInput, "experiment_id", "arm_key");
    for (const method of ["ab_test", "holdout"]) {
      expect(OutcomeObservationInputSchema.safeParse({ ...noDesign, method }).success).toBe(false);
      expect(OutcomeObservationInputSchema.safeParse({ ...observationInput, method, arm_key: undefined }).success).toBe(false);
    }
    expect(OutcomeObservationInputSchema.safeParse({ ...observationInput, method: "control_period", arm_key: undefined }).success).toBe(false);
    expect(OutcomeObservationInputSchema.safeParse({ ...noDesign, method: "control_period" }).success).toBe(true);
    expect(OutcomeDecisionInputSchema.safeParse({ ...decisionInput, arm: undefined }).success).toBe(false);
    expect(OutcomeDecisionInputSchema.safeParse({ ...decisionInput, experiment_id: undefined }).success).toBe(false);
    expect(OutcomeDecisionInputSchema.safeParse(omit(decisionInput, "experiment_id", "arm")).success).toBe(true);
  });

  it("kausal tillit over low er umulig for none/control_period (også i lagret post)", () => {
    const base = omit(observationInput, "experiment_id", "arm_key", "control");
    for (const method of ["none", "control_period"]) {
      for (const confidence of OUTCOME_CAUSAL_CONFIDENCE) {
        const ok = confidence === "none" || confidence === "low";
        expect(OutcomeObservationRecordSchema.safeParse({ ...base, ...ctxTags, id: `oob_${hex(32)}`, method, causal_confidence: confidence }).success, `${method}/${confidence}`).toBe(ok);
      }
    }
  });

  it("tallformene per metrikk", () => {
    expect(OutcomeObservationInputSchema.safeParse({ ...observationInput, treatment: { n: 10, value: 11 } }).success).toBe(false);
    expect(OutcomeObservationInputSchema.safeParse({ ...observationInput, treatment: { n: 10, value: 2.5 } }).success).toBe(false);
    expect(OutcomeObservationInputSchema.safeParse({ ...observationInput, treatment: { n: 10, value: 2, spread: 1 } }).success).toBe(false);
    expect(OutcomeObservationInputSchema.safeParse({ ...observationInput, metric_kind: "mean", treatment: { n: 10, value: 2 }, control: { n: 10, value: 2, spread: 1 } }).success).toBe(false);
    expect(OutcomeObservationInputSchema.safeParse({ ...observationInput, metric_kind: "mean", treatment: { n: 10, value: -2, spread: 1 }, control: { n: 10, value: 2, spread: 1 } }).success).toBe(true);
    expect(OutcomeObservationInputSchema.safeParse({ ...observationInput, metric_kind: "ratio_of_sums", treatment: { n: 10, value: -0.5 }, control: { n: 10, value: 0.5 } }).success).toBe(false);
    expect(OutcomeObservationInputSchema.safeParse({ ...observationInput, metric_kind: "ratio_of_sums", treatment: { n: 10, value: 0.5 }, control: { n: 10, value: 0.5 } }).success).toBe(true);
  });

  it("holdout holder tilbake et mindretall (F-A5): kontrollandelen er høyst 5000 bp, i input og i lagret post; ab_test og control_period er uberørt", () => {
    expect(OUTCOME_HOLDOUT_MAX_CONTROL_SHARE_BP).toBe(5000);
    const issuesOf = (result: { success: boolean; error?: { issues: Array<{ message: string; path: Array<string | number> }> } }): string[] => (result.success ? [] : (result.error?.issues ?? []).map((i) => `${i.path.join(".")}:${i.message}`));
    for (const [bp, ok] of [[1, true], [2500, true], [4999, true], [5000, true], [5001, false], [9999, false]] as const) {
      const input = OutcomeExperimentInputSchema.safeParse({ ...experimentInput, method: "holdout", control_share_bp: bp });
      expect(input.success, `holdout ${bp}`).toBe(ok);
      if (!ok) expect(issuesOf(input), `holdout ${bp}`).toContain("control_share_bp:holdout_share_too_large");
      const record = OutcomeExperimentRecordSchema.safeParse({ ...experimentInput, ...ctxTags, id: `oex_${hex(32)}`, registered_at: T0, status_changed_at: null, method: "holdout", control_share_bp: bp });
      expect(record.success, `lagret holdout ${bp}`).toBe(ok);
    }
    for (const method of ["ab_test", "control_period"] as const) {
      for (const bp of [1, 5000, 5001, 9999]) expect(OutcomeExperimentInputSchema.safeParse({ ...experimentInput, method, control_share_bp: bp }).success, `${method} ${bp}`).toBe(true);
    }
  });

  it("oppgitt registered_at og decided_at har et absolutt gulv (F-A5): før 2015-01-01 avvises i input med time_before_floor, gulvet selv og senere er innenfor; lagrede poster har det relative gulvet i databasen", () => {
    expect(OUTCOME_EARLIEST_TIME).toBe("2015-01-01T00:00:00.000Z");
    expect(OUTCOME_BACKDATE_LIMIT_DAYS).toBe(OUTCOME_RETENTION_MAX_DAYS + OUTCOME_MAX_WINDOW_DAYS);
    expect(OUTCOME_BACKDATE_LIMIT_DAYS).toBe(4016);
    const messages = (result: { success: boolean; error?: { issues: Array<{ message: string; path: Array<string | number> }> } }): string[] => (result.success ? [] : (result.error?.issues ?? []).map((i) => `${i.path.join(".")}:${i.message}`));
    for (const [label, value, ok] of [
      ["ett millisekund før gulvet", "2014-12-31T23:59:59.999Z", false],
      ["år 2000", "2000-01-01T00:00:00.000Z", false],
      ["år 1999 uten millisekunder", "1999-01-01T00:00:00Z", false],
      ["epoken", "1970-01-01T00:00:00.000Z", false],
      ["gulvet selv", "2015-01-01T00:00:00.000Z", true],
      ["ett millisekund etter gulvet", "2015-01-01T00:00:00.001Z", true],
      ["et vanlig tidspunkt", T0, true]
    ] as const) {
      const experiment = OutcomeExperimentInputSchema.safeParse({ ...experimentInput, registered_at: value });
      const decision = OutcomeDecisionInputSchema.safeParse({ ...decisionInput, decided_at: value });
      expect(experiment.success, `registered_at ${label}`).toBe(ok);
      expect(decision.success, `decided_at ${label}`).toBe(ok);
      if (!ok) {
        expect(messages(experiment), label).toContain("registered_at:time_before_floor");
        expect(messages(decision), label).toContain("decided_at:time_before_floor");
      }
    }
    // uten registered_at (databasen setter den) gjelder ingenting; et ikke-tidsformat avvises som før av formatet, ikke av gulvet
    expect(OutcomeExperimentInputSchema.safeParse(experimentInput).success).toBe(true);
    expect(OutcomeExperimentInputSchema.safeParse({ ...experimentInput, registered_at: "i går" }).success).toBe(false);
    // gulvet gjelder skrivesiden: en lagret post bærer tidspunkter databasen allerede har godtatt (det relative gulvet), så lesing feiler aldri på dem
    expect(OutcomeExperimentRecordSchema.safeParse({ ...experimentInput, ...ctxTags, id: `oex_${hex(32)}`, registered_at: "2014-12-31T23:59:59.999Z", status_changed_at: null }).success).toBe(true);
    expect(OutcomeDecisionRecordSchema.safeParse({ ...decisionInput, ...ctxTags, id: `odc_${hex(32)}`, decided_at: "2014-12-31T23:59:59.999Z" }).success).toBe(true);
  });

  it("vinduer går fremover, armer er unike og kontrollarmen er aldri også en behandlingsarm", () => {
    expect(OutcomeExperimentInputSchema.safeParse({ ...experimentInput, window_end: T0 }).success).toBe(false);
    expect(OutcomeExperimentInputSchema.safeParse({ ...experimentInput, treatment_arm_keys: ["a_1", "a_1"] }).success).toBe(false);
    expect(OutcomeExperimentInputSchema.safeParse({ ...experimentInput, treatment_arm_keys: ["control"] }).success).toBe(false);
    expect(OutcomeExperimentInputSchema.safeParse({ ...experimentInput, treatment_arm_keys: [] }).success).toBe(false);
    expect(OutcomeExperimentInputSchema.safeParse({ ...experimentInput, control_share_bp: 0 }).success).toBe(false);
    expect(OutcomeExperimentInputSchema.safeParse({ ...experimentInput, control_share_bp: 10000 }).success).toBe(false);
    expect(OutcomeExperimentInputSchema.safeParse({ ...experimentInput, method: "none" }).success).toBe(false);
    expect(OutcomeObservationInputSchema.safeParse({ ...observationInput, window_end: T0 }).success).toBe(false);
    expect(OutcomeObservationInputSchema.safeParse({ ...observationInput, confounders: ["seasonality", "seasonality"] }).success).toBe(false);
    expect(OutcomeObservationInputSchema.safeParse({ ...observationInput, confounders: ["luck"] }).success).toBe(false);
    expect(OutcomeObservationInputSchema.safeParse({ ...observationInput, source_trust: "model_claim" }).success).toBe(false);
  });
});

describe("strukturell gange: ingen ubegrenset streng og intet ubegrenset tall i noe skjema", () => {
  const all: [string, z.ZodTypeAny][] = [
    ["experiment_input", OutcomeExperimentInputSchema],
    ["experiment_record", OutcomeExperimentRecordSchema],
    ["decision_input", OutcomeDecisionInputSchema],
    ["decision_record", OutcomeDecisionRecordSchema],
    ["action_input", OutcomeActionInputSchema],
    ["action_record", OutcomeActionRecordSchema],
    ["observation_input", OutcomeObservationInputSchema],
    ["observation_record", OutcomeObservationRecordSchema],
    ["assessment", OutcomeAssessmentSchema],
    ["track_record", OutcomeTrackRecordSchema],
    ["counts", OutcomeLedgerCountsSchema],
    ["export", OutcomeLedgerExportSchema],
    ["write_context", OutcomeWriteContextSchema],
    ["read_scope", OutcomeReadScopeSchema]
  ];

  function walk(schema: z.ZodTypeAny, path: string, problems: string[]): void {
    const def = schema._def as { typeName: string; [k: string]: unknown };
    switch (def.typeName) {
      case "ZodObject": {
        expect((def as unknown as { unknownKeys: string }).unknownKeys, `${path} er strict`).toBe("strict");
        for (const [key, child] of Object.entries((schema as z.ZodObject<z.ZodRawShape>).shape)) walk(child, `${path}.${key}`, problems);
        return;
      }
      case "ZodEffects": walk(def.schema as z.ZodTypeAny, path, problems); return;
      case "ZodOptional":
      case "ZodNullable": walk(def.innerType as z.ZodTypeAny, path, problems); return;
      case "ZodArray": {
        const hasMax = (def.maxLength as { value: number } | null) !== null;
        if (!hasMax) problems.push(`${path}: ubegrenset liste`);
        walk(def.type as z.ZodTypeAny, `${path}[]`, problems);
        return;
      }
      case "ZodString": {
        const checks = def.checks as { kind: string }[];
        if (!checks.some((c) => c.kind === "regex" || c.kind === "datetime")) problems.push(`${path}: streng uten format`);
        return;
      }
      case "ZodNumber": {
        const checks = def.checks as { kind: string }[];
        if (!checks.some((c) => c.kind === "int" || c.kind === "finite")) problems.push(`${path}: tall uten int/finite`);
        return;
      }
      case "ZodEnum":
      case "ZodLiteral":
      case "ZodBoolean": return;
      default: problems.push(`${path}: ukjent skjematype ${def.typeName}`);
    }
  }

  for (const [name, schema] of all) {
    it(`${name}`, () => {
      const problems: string[] = [];
      walk(schema, name, problems);
      expect(problems).toEqual([]);
    });
  }
});

describe("tverr-rom er deny-all (L8)", () => {
  it("alle par og alle formål gir cross_space_denied", () => {
    for (const source of MemorySpaceSchema.options) {
      for (const target of MemorySpaceSchema.options) {
        for (const purpose of ["read", "aggregate", "learn"] as const) {
          expect(DENY_ALL_CROSS_SPACE.evaluate({ tenant_id: "t", source_space: source, target_space: target, purpose })).toEqual({ allowed: false, reason: "cross_space_denied" });
        }
      }
    }
    expect(Object.isFrozen(DENY_ALL_CROSS_SPACE)).toBe(true);
  });
});

describe("kontrakten avhenger ikke av modulen", () => {
  it("importerer bare zod og søsken-filer i kontraktpakken", () => {
    const text = readFileSync(fileURLToPath(new URL("../src/outcome-ledger.ts", import.meta.url)), "utf8");
    const specifiers = [...text.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1] as string);
    expect(specifiers.length).toBeGreaterThan(0);
    for (const s of specifiers) expect(s === "zod" || /^\.\/[a-z0-9-]+\.ts$/.test(s), s).toBe(true);
  });

  it("ingen kildefil i kontraktpakken importerer modulen (kun importspesifikasjoner telles, ikke kommentarer)", () => {
    const root = fileURLToPath(new URL("../src/", import.meta.url));
    const files: string[] = [];
    const visit = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = `${dir}${entry.name}`;
        if (entry.isDirectory()) visit(`${full}/`);
        else if (entry.name.endsWith(".ts")) files.push(full);
      }
    };
    visit(root);
    expect(files.length).toBeGreaterThan(20);
    for (const file of files) {
      const specifiers = [...readFileSync(file, "utf8").matchAll(/(?:from|import)\s+"([^"]+)"/g)].map((m) => m[1] as string);
      for (const s of specifiers) expect(/outcome-ledger/.test(s) && s !== "./outcome-ledger.ts" && !s.endsWith("/outcome-ledger.ts"), `${file}: ${s}`).toBe(false);
    }
  });
});
