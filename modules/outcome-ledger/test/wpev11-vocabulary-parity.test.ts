import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ZodTypeAny } from "zod";
import {
  CI_OUTCOME_STATES,
  CI_RISK_CLASSES,
  EVENT_REF_KINDS,
  OUTCOME_ACTION_ID_FORMAT,
  OUTCOME_ACTION_STATUSES,
  OUTCOME_BACKDATE_LIMIT_DAYS,
  OUTCOME_CAUSAL_CONFIDENCE,
  OUTCOME_CAUSAL_METHODS,
  OUTCOME_CONFOUNDERS,
  OUTCOME_DATA_QUALITIES,
  OUTCOME_DECISION_ID_FORMAT,
  OUTCOME_DESIGN_METHODS,
  OUTCOME_DIGEST_FORMAT,
  OUTCOME_DIRECTIONS,
  OUTCOME_DOMAINS,
  OUTCOME_EXPERIMENT_ID_FORMAT,
  OUTCOME_EXPERIMENT_STATUSES,
  OUTCOME_HOLDOUT_MAX_CONTROL_SHARE_BP,
  OUTCOME_ID_FORMAT,
  OUTCOME_LEARNABLE_SPACES,
  OUTCOME_LEDGER_TABLES,
  OUTCOME_MAX_CONFOUNDERS,
  OUTCOME_MAX_WINDOW_DAYS,
  OUTCOME_METRIC_KINDS,
  OUTCOME_MIN_SAMPLE_PER_ARM_FLOOR,
  OUTCOME_OBSERVATION_ID_FORMAT,
  OUTCOME_SLUG_FORMAT,
  OUTCOME_SOURCE_TRUST,
  OUTCOME_VERIFIER_KINDS,
  OutcomeActionInputSchema,
  OutcomeActionRecordSchema,
  OutcomeDecisionInputSchema,
  OutcomeDecisionRecordSchema,
  OutcomeExperimentInputSchema,
  OutcomeExperimentRecordSchema,
  OutcomeObservationInputSchema,
  OutcomeObservationRecordSchema
} from "@jarvis/contracts";
import { actionInput, decisionInput, experimentInput, observationInput } from "./support/fixtures.ts";
import { ROOT } from "./support/ast.ts";

/**
 * WP-EV11 punkt 1/2: ORDFORRÅDSPARITET. Hvert lukket ordforråd i kontrakten har en CHECK-liste i migrasjon 285; denne testen leser SQL-teksten og pinner at listene er LIKE (som mengder), at formatene er de samme regulære uttrykkene, at tall-
 * grensene i SQL er de kontrakten godtar, og at kolonnene i hver tabell er nøyaktig feltene i kontraktens radtype. Endrer noen den ene siden uten den andre, feiler dette.
 */

const SQL = readFileSync(join(ROOT, "modules", "core", "src", "db", "migrations", "285_outcome_ledger.sql"), "utf8");

/** Uttrykket inni `CONSTRAINT <name> CHECK ( ... )` (balanserte parenteser; strenger med parenteser er ikke i bruk i migrasjonen). */
function checkExpression(name: string): string {
  const start = SQL.indexOf(`CONSTRAINT ${name} CHECK (`);
  if (start < 0) throw new Error(`fant ikke CHECK ${name}`);
  let depth = 0;
  const from = SQL.indexOf("(", start);
  for (let i = from; i < SQL.length; i += 1) {
    const ch = SQL[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return SQL.slice(from + 1, i);
    }
  }
  throw new Error(`ubalansert CHECK ${name}`);
}

/** Verdiene i den FØRSTE `IN ( 'a', 'b' ... )`-listen i et CHECK-uttrykk. */
function inList(expression: string): string[] {
  const m = /\bIN\s*\(([^)]*)\)/.exec(expression);
  if (m === null) throw new Error(`ingen IN-liste i: ${expression}`);
  return [...(m[1] ?? "").matchAll(/'([^']*)'/g)].map((x) => x[1] ?? "");
}

/** Verdiene i en `ARRAY['a', 'b']`-liste. */
function arrayList(expression: string): string[] {
  const m = /ARRAY\[([^\]]*)\]/.exec(expression);
  if (m === null) throw new Error(`ingen ARRAY-liste i: ${expression}`);
  return [...(m[1] ?? "").matchAll(/'([^']*)'/g)].map((x) => x[1] ?? "");
}

/** Det regulære uttrykket i `col ~ '...'` (første forekomst). */
function regexOf(expression: string): string {
  const m = /~\s*'([^']*)'/.exec(expression);
  if (m === null) throw new Error(`ingen regex i: ${expression}`);
  return m[1] ?? "";
}

const sorted = (values: readonly string[]): string[] => [...values].sort();

describe("lukkede ordforråd: SQL-CHECK-listene er mengdene i kontrakten", () => {
  const LISTS: ReadonlyArray<readonly [string, readonly string[]]> = [
    ["outcome_ledger_experiments_space_ck", OUTCOME_LEARNABLE_SPACES],
    ["outcome_ledger_experiments_domain_ck", OUTCOME_DOMAINS],
    ["outcome_ledger_experiments_method_ck", OUTCOME_DESIGN_METHODS],
    ["outcome_ledger_experiments_metric_kind_ck", OUTCOME_METRIC_KINDS],
    ["outcome_ledger_experiments_direction_ck", OUTCOME_DIRECTIONS],
    ["outcome_ledger_experiments_status_ck", OUTCOME_EXPERIMENT_STATUSES],
    ["outcome_ledger_decisions_space_ck", OUTCOME_LEARNABLE_SPACES],
    ["outcome_ledger_decisions_domain_ck", OUTCOME_DOMAINS],
    ["outcome_ledger_decisions_risk_ck", CI_RISK_CLASSES],
    ["outcome_ledger_decisions_direction_ck", OUTCOME_DIRECTIONS],
    ["outcome_ledger_actions_space_ck", OUTCOME_LEARNABLE_SPACES],
    ["outcome_ledger_actions_ref_kind_ck", EVENT_REF_KINDS],
    ["outcome_ledger_actions_status_ck", OUTCOME_ACTION_STATUSES],
    ["outcome_ledger_observations_space_ck", OUTCOME_LEARNABLE_SPACES],
    ["outcome_ledger_observations_metric_kind_ck", OUTCOME_METRIC_KINDS],
    ["outcome_ledger_observations_trust_ck", OUTCOME_SOURCE_TRUST],
    ["outcome_ledger_observations_state_ck", CI_OUTCOME_STATES],
    ["outcome_ledger_observations_quality_ck", OUTCOME_DATA_QUALITIES],
    ["outcome_ledger_observations_method_ck", OUTCOME_CAUSAL_METHODS],
    ["outcome_ledger_observations_confidence_ck", OUTCOME_CAUSAL_CONFIDENCE]
  ];

  it.each(LISTS.map(([name, values]) => ({ name, values })))("$name", ({ name, values }) => {
    const found = inList(checkExpression(name));
    expect(sorted(found)).toEqual(sorted(values));
    expect(new Set(found).size, "dubletter i SQL-listen").toBe(found.length);
  });

  it("verifikatorslagene (`verifier_ck`) er de i kontrakten, og `verifier_ref` har ID-formatet", () => {
    const expression = checkExpression("outcome_ledger_observations_verifier_ck");
    expect(sorted(inList(expression))).toEqual(sorted(OUTCOME_VERIFIER_KINDS));
    expect(regexOf(expression)).toBe(OUTCOME_ID_FORMAT.source);
  });

  it("forstyrrende faktorer: listen og taket (8) er kontraktens", () => {
    const expression = checkExpression("outcome_ledger_observations_confounders_ck");
    expect(sorted(arrayList(expression))).toEqual(sorted(OUTCOME_CONFOUNDERS));
    expect(new RegExp(`cardinality\\(confounders\\) <= ${OUTCOME_MAX_CONFOUNDERS}\\b`).test(expression)).toBe(true);
  });

  it("ordforrådene er ikke tomme og har ingen dubletter i kontrakten", () => {
    for (const [name, values] of LISTS) {
      expect(values.length, name).toBeGreaterThan(1);
      expect(new Set(values).size, name).toBe(values.length);
    }
  });
});

describe("formater: SQL-regexene er kontraktens", () => {
  it.each([
    ["outcome_ledger_experiments_id_ck", OUTCOME_EXPERIMENT_ID_FORMAT],
    ["outcome_ledger_decisions_id_ck", OUTCOME_DECISION_ID_FORMAT],
    ["outcome_ledger_actions_id_ck", OUTCOME_ACTION_ID_FORMAT],
    ["outcome_ledger_observations_id_ck", OUTCOME_OBSERVATION_ID_FORMAT],
    ["outcome_ledger_actions_decision_ck", OUTCOME_DECISION_ID_FORMAT],
    ["outcome_ledger_observations_decision_ck", OUTCOME_DECISION_ID_FORMAT]
  ] as const)("%s", (name, format) => {
    expect(regexOf(checkExpression(name))).toBe(format.source);
  });

  it("alle sporings- og nøkkelfelt har ID-formatet (samme alfabet som korrelasjonskontrakten)", () => {
    for (const table of ["experiments", "decisions", "actions", "observations"]) {
      for (const field of ["actor", "task", "session", "idem"]) expect(regexOf(checkExpression(`outcome_ledger_${table}_${field}_ck`)), `${table}/${field}`).toBe(OUTCOME_ID_FORMAT.source);
      expect(regexOf(checkExpression(`outcome_ledger_${table}_digest_ck`)), `${table}/digest`).toBe(OUTCOME_DIGEST_FORMAT.source);
      expect(regexOf(checkExpression(`outcome_ledger_${table}_source_ck`)), `${table}/source`).toBe("^[a-z][a-z0-9_.-]{1,63}$");
    }
  });

  it("slug-feltene har slug-formatet", () => {
    const slugs = [
      "outcome_ledger_experiments_control_arm_ck",
      "outcome_ledger_experiments_metric_ck",
      "outcome_ledger_decisions_kind_ck",
      "outcome_ledger_decisions_strategy_ck",
      "outcome_ledger_decisions_subject_kind_ck",
      "outcome_ledger_decisions_metric_ck",
      "outcome_ledger_observations_metric_ck",
      "outcome_ledger_observations_source_kind_ck"
    ];
    for (const name of slugs) expect(regexOf(checkExpression(name)), name).toBe(OUTCOME_SLUG_FORMAT.source);
    // arm-feltene (kan være null) bruker samme slug-format
    expect(checkExpression("outcome_ledger_decisions_arm_ck")).toContain(`arm ~ '${OUTCOME_SLUG_FORMAT.source}'`);
    expect(checkExpression("outcome_ledger_observations_design_ck")).toContain(`arm_key ~ '${OUTCOME_SLUG_FORMAT.source}'`);
    expect(regexOf(checkExpression("outcome_ledger_decisions_subject_id_ck"))).toBe(OUTCOME_ID_FORMAT.source);
    expect(regexOf(checkExpression("outcome_ledger_actions_ref_id_ck"))).toBe(OUTCOME_ID_FORMAT.source);
    expect(regexOf(checkExpression("outcome_ledger_observations_source_id_ck"))).toBe(OUTCOME_ID_FORMAT.source);
  });

  it("treatment_arm_keys-listen er slugs (komma-skilt, 1-8) og alle ulike", () => {
    const expression = checkExpression("outcome_ledger_experiments_arms_ck");
    expect(expression).toContain("cardinality(treatment_arm_keys) BETWEEN 1 AND 8");
    const slugBody = OUTCOME_SLUG_FORMAT.source.replace(/^\^/, "").replace(/\$$/, "");
    expect(regexOf(expression)).toBe(`^${slugBody}(,${slugBody}){0,7}$`);
    expect(expression).toContain("outcome_ledger_all_distinct(treatment_arm_keys)");
    expect(expression).toContain("NOT (control_arm_key = ANY (treatment_arm_keys))");
  });
});

describe("tallgrenser: SQL og kontraktens skjema godtar og avviser det samme ved grensene", () => {
  it("kontrollandel 1..9999 bp (eksperiment)", () => {
    expect(checkExpression("outcome_ledger_experiments_share_ck")).toBe("control_share_bp BETWEEN 1 AND 9999");
    for (const [bp, ok] of [[0, false], [1, true], [9999, true], [10_000, false]] as const) expect(OutcomeExperimentInputSchema.safeParse(experimentInput({ control_share_bp: bp })).success, String(bp)).toBe(ok);
  });

  it("minste utvalg per arm: gulvet (30, lead-beslutning under D-497, D-nummer tildeles i docs-bølgen) til 1 000 000 000", () => {
    expect(OUTCOME_MIN_SAMPLE_PER_ARM_FLOOR).toBe(30);
    expect(checkExpression("outcome_ledger_experiments_min_sample_ck")).toBe(`min_sample_per_arm BETWEEN ${OUTCOME_MIN_SAMPLE_PER_ARM_FLOOR} AND 1000000000`);
    for (const [n, ok] of [[0, false], [1, false], [29, false], [30, true], [31, true], [1_000_000_000, true], [1_000_000_001, false]] as const) expect(OutcomeExperimentInputSchema.safeParse(experimentInput({ min_sample_per_arm: n })).success, String(n)).toBe(ok);
  });

  it("holdout: kontrollandel høyst 5000 bp (F-A5), samme tall i SQL og kontraktens skjema; ab_test og control_period er uberørt", () => {
    expect(OUTCOME_HOLDOUT_MAX_CONTROL_SHARE_BP).toBe(5000);
    expect(checkExpression("outcome_ledger_experiments_holdout_share_ck")).toBe(`method <> 'holdout' OR control_share_bp <= ${OUTCOME_HOLDOUT_MAX_CONTROL_SHARE_BP}`);
    for (const [bp, ok] of [[1, true], [5000, true], [5001, false], [9999, false]] as const) expect(OutcomeExperimentInputSchema.safeParse(experimentInput({ method: "holdout", control_share_bp: bp })).success, `holdout ${bp}`).toBe(ok);
    for (const method of ["ab_test", "control_period"] as const) expect(OutcomeExperimentInputSchema.safeParse(experimentInput({ method, control_share_bp: 9999 })).success, method).toBe(true);
  });

  it("vindu høyst 366 døgn og bakdateringsgulv 4016 døgn (F-A4/F-A5): samme tall i SQL og kontrakten (4016 = høyeste oppbevaring 3650 + høyeste vindu 366)", () => {
    expect(OUTCOME_MAX_WINDOW_DAYS).toBe(366);
    expect(OUTCOME_BACKDATE_LIMIT_DAYS).toBe(4016);
    expect(checkExpression("outcome_ledger_experiments_window_span_ck")).toBe(`window_end - window_start <= interval '${OUTCOME_MAX_WINDOW_DAYS} days'`);
    expect(checkExpression("outcome_ledger_observations_window_span_ck")).toBe(`window_end - window_start <= interval '${OUTCOME_MAX_WINDOW_DAYS} days'`);
    expect(checkExpression("outcome_ledger_experiments_registered_floor_ck")).toBe(`recorded_at - registered_at <= interval '${OUTCOME_BACKDATE_LIMIT_DAYS} days'`);
    expect(checkExpression("outcome_ledger_decisions_decided_floor_ck")).toBe(`recorded_at - decided_at <= interval '${OUTCOME_BACKDATE_LIMIT_DAYS} days'`);
  });

  it("1..8 behandlingsarmer", () => {
    for (const [count, ok] of [[0, false], [1, true], [8, true], [9, false]] as const) {
      const arms = Array.from({ length: count }, (_, i) => `variant_${i + 1}`);
      expect(OutcomeExperimentInputSchema.safeParse(experimentInput({ treatment_arm_keys: arms })).success, String(count)).toBe(ok);
    }
  });

  it("forventet vindu 1..366 dager (beslutning)", () => {
    expect(checkExpression("outcome_ledger_decisions_window_ck")).toBe("expected_window_days BETWEEN 1 AND 366");
    for (const [days, ok] of [[0, false], [1, true], [366, true], [367, false]] as const) expect(OutcomeDecisionInputSchema.safeParse(decisionInput(undefined, undefined, { expected_window_days: days })).success, String(days)).toBe(ok);
  });

  it("høyst 8 forstyrrende faktorer (observasjon)", () => {
    expect(OUTCOME_MAX_CONFOUNDERS).toBe(8);
    const nine = [...OUTCOME_CONFOUNDERS];
    expect(nine).toHaveLength(9);
    expect(OutcomeObservationInputSchema.safeParse(observationInput("odc_" + "0".repeat(32), undefined, undefined, { confounders: nine.slice(0, 8) })).success).toBe(true);
    expect(OutcomeObservationInputSchema.safeParse(observationInput("odc_" + "0".repeat(32), undefined, undefined, { confounders: nine })).success).toBe(false);
  });

  it("vinduet må gå fremover (eksperiment og observasjon)", () => {
    expect(checkExpression("outcome_ledger_experiments_window_ck")).toBe("window_end > window_start");
    expect(checkExpression("outcome_ledger_observations_window_ck")).toBe("window_end > window_start");
    const at = "2026-03-02T00:00:00.000Z";
    expect(OutcomeExperimentInputSchema.safeParse(experimentInput({ window_start: at, window_end: at })).success).toBe(false);
    expect(OutcomeObservationInputSchema.safeParse(observationInput("odc_" + "0".repeat(32), undefined, undefined, { window_start: at, window_end: at })).success).toBe(false);
  });

  it("handlingens status og referanseslag: kontrakten avviser det SQL avviser", () => {
    const decisionId = "odc_" + "0".repeat(32);
    for (const status of OUTCOME_ACTION_STATUSES) expect(OutcomeActionInputSchema.safeParse(actionInput(decisionId, { status })).success, status).toBe(true);
    expect(OutcomeActionInputSchema.safeParse(actionInput(decisionId, { status: "deleted" as never })).success).toBe(false);
    for (const kind of EVENT_REF_KINDS) expect(OutcomeActionInputSchema.safeParse(actionInput(decisionId, { action_ref: { kind, id: "ref-1" } })).success, kind).toBe(true);
    expect(OutcomeActionInputSchema.safeParse(actionInput(decisionId, { action_ref: { kind: "file" as never, id: "ref-1" } })).success).toBe(false);
  });
});

describe("tabeller og kolonner: kontraktens radtyper er nøyaktig kolonnene i migrasjonen", () => {
  /** Kolonnenavnene i `CREATE TABLE <name> ( ... )`: linjer før den første `CONSTRAINT`, uten kommentarer. */
  function columnsOf(table: string): string[] {
    const start = SQL.indexOf(`CREATE TABLE ${table} (`);
    if (start < 0) throw new Error(`fant ikke ${table}`);
    const body = SQL.slice(SQL.indexOf("\n", start) + 1);
    const out: string[] = [];
    for (const raw of body.split("\n")) {
      const line = raw.trim();
      if (line === "" || line.startsWith("--")) continue;
      if (line.startsWith("CONSTRAINT")) break;
      const name = /^([a-z_]+)\s/.exec(line);
      if (name === null) throw new Error(`uventet linje i ${table}: ${line}`);
      out.push(name[1] ?? "");
    }
    return out;
  }

  /** Feltnavnene i et zod-objekt (også bak `superRefine`). */
  function keysOf(schema: ZodTypeAny): string[] {
    let current: ZodTypeAny = schema;
    for (let i = 0; i < 5 && typeof (current as { innerType?: unknown }).innerType === "function"; i += 1) current = (current as unknown as { innerType: () => ZodTypeAny }).innerType();
    return Object.keys((current as unknown as { shape: Record<string, unknown> }).shape);
  }

  it("de fire tabellene er nøyaktig `OUTCOME_LEDGER_TABLES`, hver klassifisert ORG_OWNED", () => {
    const created = [...SQL.matchAll(/CREATE TABLE (outcome_ledger_[a-z_]+) \(/g)].map((m) => m[1] ?? "");
    expect(sorted(created)).toEqual(sorted(OUTCOME_LEDGER_TABLES));
    for (const t of OUTCOME_LEDGER_TABLES) expect(SQL, t).toContain(`-- jarvis-class: ${t} ORG_OWNED`);
    // barn først: kontraktens rekkefølge er sletterekkefølgen
    expect([...OUTCOME_LEDGER_TABLES]).toEqual(["outcome_ledger_actions", "outcome_ledger_observations", "outcome_ledger_decisions", "outcome_ledger_experiments"]);
  });

  it("eksperimenter: kolonnene er postens felt", () => {
    expect(sorted(columnsOf("outcome_ledger_experiments"))).toEqual(sorted(keysOf(OutcomeExperimentRecordSchema)));
  });

  it("beslutninger: kolonnene er postens felt", () => {
    expect(sorted(columnsOf("outcome_ledger_decisions"))).toEqual(sorted(keysOf(OutcomeDecisionRecordSchema)));
  });

  it("handlinger: kolonnene er postens felt (`action_ref` er to kolonner)", () => {
    const expected = keysOf(OutcomeActionRecordSchema).flatMap((k) => (k === "action_ref" ? ["action_ref_kind", "action_ref_id"] : [k]));
    expect(sorted(columnsOf("outcome_ledger_actions"))).toEqual(sorted(expected));
  });

  it("observasjoner: kolonnene er postens felt (`treatment`/`control` er tre kolonner hver; armen heter `arm_key`)", () => {
    const expected = keysOf(OutcomeObservationRecordSchema).flatMap((k) => (k === "treatment" || k === "control" ? [`${k}_n`, `${k}_value`, `${k}_spread`] : [k]));
    expect(sorted(columnsOf("outcome_ledger_observations"))).toEqual(sorted(expected));
  });

  it("inndata-skjemaene har ingen felt som ikke finnes i posten (en produsent kan ikke sende det skriveren utleder)", () => {
    for (const [input, record] of [
      [OutcomeExperimentInputSchema, OutcomeExperimentRecordSchema],
      [OutcomeDecisionInputSchema, OutcomeDecisionRecordSchema],
      [OutcomeActionInputSchema, OutcomeActionRecordSchema],
      [OutcomeObservationInputSchema, OutcomeObservationRecordSchema]
    ] as const) {
      const recordKeys = new Set(keysOf(record));
      for (const key of keysOf(input)) expect(recordKeys.has(key), key).toBe(true);
    }
    // det skriveren utleder (id, tidsstempel, tillit) er IKKE i inndata
    const observationKeys = keysOf(OutcomeObservationInputSchema);
    for (const derived of ["id", "recorded_at", "causal_confidence", "tenant_id", "memory_space_id", "actor_person_id", "source", "task_id", "session_id", "content_digest"]) expect(observationKeys, derived).not.toContain(derived);
  });
});
