import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { OutcomeDecisionRecord, OutcomeExperimentRecord, OutcomeLedgerCounts, OutcomeObservationInput, OutcomeObservationRecord, OutcomeReadScope, OutcomeWriteContext, OutcomeWriteResult } from "@jarvis/contracts";
import { OutcomeLedgerError, OBSERVATION_SCAN_CAP, PgOutcomeLedgerReader, STRATEGY_DECISION_CAP } from "../src/index.ts";
import { OutcomeRecorder } from "../src/writer.ts";
import { adminCount, seedTenants, startLedgerDb, type LedgerDb } from "./support/db.ts";
import { PERSON_A, PERSON_B, TENANT_A, TENANT_B, TIMES, actionInput, ctx, decisionInput, experimentInput, observationInput } from "./support/fixtures.ts";

/**
 * WP-EV11 punkt 3 og 5 (leseporten og erfaringsmotoren) mot ekte Postgres: beslutningstre, markørlesing (monoton, uten dobbelt- og tapte rader), strategihistorikk, tellinger, påstanden utledet ved lesing (aldri lagret),
 * ETT (tenant, rom) per kall, og at en annen tenant eller et annet rom aldri ser radene.
 */

let db: LedgerDb;
let recorder: OutcomeRecorder;
let reader: PgOutcomeLedgerReader;
let n = 0;
const k = (prefix: string): string => `${prefix}-${(n += 1)}`;

const must = <T>(result: OutcomeWriteResult<T>): T => {
  if (!result.ok) throw new Error(`forventet ok, fikk ${result.reason}`);
  return result.record;
};

const scopeA = (space: OutcomeReadScope["memory_space_id"] = "business"): OutcomeReadScope => ({ tenant_id: TENANT_A, memory_space_id: space });
const scopeB = (space: OutcomeReadScope["memory_space_id"] = "business"): OutcomeReadScope => ({ tenant_id: TENANT_B, memory_space_id: space });

interface ChainOptions {
  readonly strategy?: string;
  readonly treatment?: { n: number; value: number };
  readonly control?: { n: number; value: number };
  readonly experimentStatus?: "registered" | "running" | "closed" | "aborted";
  readonly outcome_state?: OutcomeObservationInput["outcome_state"];
  readonly source_trust?: OutcomeObservationInput["source_trust"];
  readonly confounders?: OutcomeObservationInput["confounders"];
  readonly context?: OutcomeWriteContext;
  readonly decisionOver?: Parameters<typeof decisionInput>[2];
}

/** Eksperiment + beslutning + observasjon (standard: 120/1000 mot 90/1000, lukket, forhåndsregistrert = improved). */
async function chain(o: ChainOptions = {}): Promise<{ experiment: OutcomeExperimentRecord; decision: OutcomeDecisionRecord; observation: OutcomeObservationRecord; c: OutcomeWriteContext }> {
  const c = o.context ?? ctx();
  const experiment = must(await recorder.registerExperiment(c, experimentInput({ idempotency_key: k("exp"), registered_at: TIMES.registered, status: o.experimentStatus ?? "closed" })));
  const decision = must(await recorder.recordDecision(c, decisionInput(experiment.id, "variant_b", { idempotency_key: k("dec"), strategy_key: o.strategy ?? "creative", ...(o.decisionOver ?? {}) })));
  const observation = must(
    await recorder.recordObservation(c, observationInput(decision.id, experiment.id, "variant_b", {
      idempotency_key: k("obs"),
      treatment: o.treatment ?? { n: 1000, value: 120 },
      control: o.control ?? { n: 1000, value: 90 },
      ...(o.outcome_state !== undefined ? { outcome_state: o.outcome_state } : {}),
      ...(o.source_trust !== undefined ? { source_trust: o.source_trust, verifier_kind: o.source_trust === "owner_confirmed" ? "owner" : "rule" } : {}),
      ...(o.confounders !== undefined ? { confounders: o.confounders } : {})
    }))
  );
  return { experiment, decision, observation, c };
}

const WORSE = { treatment: { n: 1000, value: 60 }, control: { n: 1000, value: 90 } } as const;

beforeAll(async () => {
  db = await startLedgerDb("ev11-reader");
  await seedTenants(db.adminPool, [{ tenant_id: TENANT_A, person_id: PERSON_A }, { tenant_id: TENANT_B, person_id: PERSON_B }]);
  recorder = new OutcomeRecorder(db.appPool, { source: "growth_experiment_projector" });
  reader = new PgOutcomeLedgerReader(db.appPool);
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

describe("beslutningstreet", () => {
  it("gir beslutning, eksperiment, handlinger og observasjoner med utledet påstand", async () => {
    const { c, experiment, decision, observation } = await chain();
    const action = must(await recorder.recordAction(c, actionInput(decision.id, { idempotency_key: k("act") })));
    const tree = await reader.decisionTree(scopeA(), decision.id);
    expect(tree).not.toBeNull();
    expect(tree?.decision).toEqual(decision);
    expect(tree?.experiment).toEqual(experiment);
    expect(tree?.actions).toEqual([action]);
    expect(tree?.observations).toHaveLength(1);
    const first = tree?.observations[0];
    expect(first?.record).toEqual(observation);
    expect(first?.assessment).toMatchObject({ claim: "improved", reason: "controlled_effect", causal_confidence: "high", controlled: true });
    expect(first?.assessment.effect?.diff).toBeCloseTo(0.03, 12);
    expect(first?.assessment.effect?.level).toBe(0.95);
  });

  it("påstanden lagres ALDRI, og «lukket» avgjøres ved SKRIVING (F-A4): en observasjon skrevet mens eksperimentet kjørte blir ikke en påstand ved senere lukking, men en ny observasjon etter lukkingen (som erstatter den) blir det", async () => {
    const { c, experiment, decision, observation } = await chain({ experimentStatus: "running" });
    expect(observation.causal_confidence).toBe("medium");
    const before = await reader.decisionTree(scopeA(), decision.id);
    expect(before?.observations[0]?.assessment).toMatchObject({ claim: "insufficient_evidence", reason: "experiment_not_closed", controlled: true });
    const closed = must(await recorder.advanceExperimentStatus(c, { experiment_id: experiment.id, status: "closed" }));
    expect(closed.status_changed_at).not.toBeNull();
    // fortsatt IKKE en påstand: observasjonen ble skrevet FØR lukkingen (et blikk på et løpende eksperiment blir aldri en påstand ved at eksperimentet lukkes etterpå)
    const after = await reader.decisionTree(scopeA(), decision.id);
    expect(after?.observations[0]?.assessment).toMatchObject({ claim: "insufficient_evidence", reason: "experiment_not_closed", causal_confidence: "medium" });
    expect(after?.observations[0]?.record.causal_confidence).toBe("medium");
    // en NY observasjon skrevet etter lukkingen, som erstatter den første, er en påstand
    const fresh = must(await recorder.recordObservation(c, observationInput(decision.id, experiment.id, "variant_b", { idempotency_key: k("obs"), supersedes: observation.id })));
    expect(fresh.causal_confidence).toBe("high");
    const last = await reader.decisionTree(scopeA(), decision.id);
    const byId = new Map(last?.observations.map((o) => [o.record.id, o.assessment]));
    expect(byId.get(observation.id)).toMatchObject({ claim: "insufficient_evidence", reason: "superseded" });
    expect(byId.get(fresh.id)).toMatchObject({ claim: "improved", causal_confidence: "high" });
    // ingen kolonne i databasen bærer påstanden
    const columns = await db.adminPool.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_name LIKE 'outcome_ledger_%'");
    expect(columns.rows.map((r) => r.column_name).filter((name) => /claim|improved|worsened|verdict/.test(name))).toEqual([]);
  });

  it("peeking uten start (F-A4): en observasjon skrevet mens eksperimentet bare er registrert blir heller aldri en påstand ved lukking; et eksperiment satt inn som lukket teller fra sin egen skrivetid", async () => {
    const { c, experiment, decision, observation } = await chain({ experimentStatus: "registered" });
    must(await recorder.advanceExperimentStatus(c, { experiment_id: experiment.id, status: "running" }));
    must(await recorder.advanceExperimentStatus(c, { experiment_id: experiment.id, status: "closed" }));
    const tree = await reader.decisionTree(scopeA(), decision.id);
    expect(tree?.observations[0]?.record.id).toBe(observation.id);
    expect(tree?.observations[0]?.assessment).toMatchObject({ claim: "insufficient_evidence", reason: "experiment_not_closed" });
    // satt inn som lukket (ingen statusendring): lukketidspunktet er eksperimentets egen skrivetid, og observasjonen kom etter
    const direct = await chain({ experimentStatus: "closed" });
    expect(direct.experiment.status_changed_at).toBeNull();
    expect(Date.parse(direct.observation.recorded_at)).toBeGreaterThan(Date.parse(direct.experiment.recorded_at));
    expect((await reader.decisionTree(scopeA(), direct.decision.id))?.observations[0]?.assessment).toMatchObject({ claim: "improved", causal_confidence: "high" });
  });

  it("en erstattet observasjon gir aldri en påstand, og den nye gjelder", async () => {
    const { c, decision, experiment, observation } = await chain();
    const corrected = must(await recorder.recordObservation(c, observationInput(decision.id, experiment.id, "variant_b", { idempotency_key: k("obs"), supersedes: observation.id, treatment: { n: 1000, value: 60 } })));
    const tree = await reader.decisionTree(scopeA(), decision.id);
    const byId = new Map(tree?.observations.map((o) => [o.record.id, o.assessment]));
    expect(byId.get(observation.id)).toMatchObject({ claim: "insufficient_evidence", reason: "superseded" });
    expect(byId.get(corrected.id)).toMatchObject({ claim: "worsened" });
  });

  it("eierens inngang gir aldri en påstand (F-A5, probe T3d/P12): et utslag som ser sterkt ut vurderes som observed_after fordi kilden ikke er deterministisk, og eieren kan ikke skrive maskinavgjort tillit", async () => {
    const owner = new OutcomeRecorder(db.appPool, { source: "owner_confirmed_entry" });
    const c = ctx({ source: "owner_confirmed_entry" });
    const experiment = must(await owner.registerExperiment(c, experimentInput({ idempotency_key: k("exp"), min_sample_per_arm: 30 })));
    must(await owner.advanceExperimentStatus(c, { experiment_id: experiment.id, status: "running" }));
    must(await owner.advanceExperimentStatus(c, { experiment_id: experiment.id, status: "closed" }));
    const decision = must(await owner.recordDecision(c, decisionInput(experiment.id, "variant_b", { idempotency_key: k("dec") })));
    const strong = { treatment: { n: 1000, value: 600 }, control: { n: 1000, value: 100 } } as const;
    expect(await owner.recordObservation(c, observationInput(decision.id, experiment.id, "variant_b", { idempotency_key: k("obs"), ...strong }))).toEqual({ ok: false, reason: "source_not_allowed" });
    const written = must(await owner.recordObservation(c, observationInput(decision.id, experiment.id, "variant_b", { idempotency_key: k("obs"), ...strong, source_trust: "owner_confirmed", verifier_kind: "owner" })));
    expect(written.causal_confidence).toBe("low");
    const tree = await reader.decisionTree(scopeA(), decision.id);
    expect(tree?.observations).toHaveLength(1);
    expect(tree?.observations[0]?.assessment).toMatchObject({ claim: "observed_after", reason: "source_not_deterministic", causal_confidence: "low" });
  });

  it("ukjent id gir null, og en annen tenant eller et annet rom finner den ikke (kryss-tenant- og kryss-rom-probe)", async () => {
    const { decision } = await chain();
    expect(await reader.decisionTree(scopeA(), "odc_00000000000000000000000000000000")).toBeNull();
    expect(await reader.decisionTree(scopeB(), decision.id)).toBeNull();
    expect(await reader.decisionTree(scopeA("project"), decision.id)).toBeNull();
    expect(await reader.decisionTree(scopeA("business"), decision.id)).not.toBeNull();
  });
});

describe("markørlesing", () => {
  it("sidene er monotone, uten dobbeltlesing og uten tapte rader, over alle fire tabeller", async () => {
    const scope = scopeA("home");
    const c = ctx({ memory_space_id: "home" });
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const e = must(await recorder.registerExperiment(c, experimentInput({ idempotency_key: k("cur-exp"), registered_at: TIMES.registered, status: "closed" })));
      const d = must(await recorder.recordDecision(c, decisionInput(e.id, "variant_b", { idempotency_key: k("cur-dec") })));
      const a = must(await recorder.recordAction(c, actionInput(d.id, { idempotency_key: k("cur-act") })));
      const o = must(await recorder.recordObservation(c, observationInput(d.id, e.id, "variant_b", { idempotency_key: k("cur-obs") })));
      ids.push(e.id, d.id, a.id, o.id);
    }
    const seen: string[] = [];
    let cursor: { recorded_at: string; id: string } | null = null;
    let previous = "";
    for (let page = 0; page < 20; page += 1) {
      const result = await reader.listByCursor(scope, cursor, 5);
      expect(result.rows.length).toBeLessThanOrEqual(5);
      for (const row of result.rows) {
        const key = `${row.record.recorded_at}|${row.record.id}`;
        expect(key > previous, `monoton: ${key} etter ${previous}`).toBe(true);
        previous = key;
        seen.push(row.record.id);
        if (row.table === "outcome_ledger_observations") expect(row.assessment.claim).toBe("improved");
      }
      if (result.rows.length === 0) {
        expect(result.next).toBeNull();
        break;
      }
      cursor = result.next;
      expect(cursor).not.toBeNull();
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect([...seen].sort()).toEqual([...ids].sort());
  });

  it("rader i ulike tabeller kommer i innsettingsrekkefølge, og et tomt rom gir tom side uten neste", async () => {
    const page = await reader.listByCursor(scopeA("shared"), null, 10);
    expect(page.rows).toEqual([]);
    expect(page.next).toBeNull();
    const c = ctx({ memory_space_id: "shared" });
    const e = must(await recorder.registerExperiment(c, experimentInput({ idempotency_key: k("ord-exp"), status: "closed", registered_at: TIMES.registered })));
    const d = must(await recorder.recordDecision(c, decisionInput(e.id, "variant_b", { idempotency_key: k("ord-dec") })));
    const a = must(await recorder.recordAction(c, actionInput(d.id, { idempotency_key: k("ord-act") })));
    const result = await reader.listByCursor(scopeA("shared"), null, 10);
    expect(result.rows.map((r) => r.table)).toEqual(["outcome_ledger_experiments", "outcome_ledger_decisions", "outcome_ledger_actions"]);
    expect(result.rows.map((r) => r.record.id)).toEqual([e.id, d.id, a.id]);
  });

  it("en annen tenant eller et annet rom ser ingenting; ugyldig grense og ugyldig markør avvises", async () => {
    await chain();
    expect((await reader.listByCursor(scopeB(), null, 50)).rows).toEqual([]);
    expect((await reader.listByCursor(scopeB("project"), null, 50)).rows).toEqual([]);
    for (const limit of [0, -1, 501, 1.5, Number.NaN]) {
      await expect(reader.listByCursor(scopeA(), null, limit)).rejects.toMatchObject({ reason: "invalid_input" });
    }
    await expect(reader.listByCursor(scopeA(), { recorded_at: "ikke en tid", id: "x" }, 10)).rejects.toMatchObject({ reason: "invalid_input" });
    await expect(reader.listByCursor(scopeA(), { recorded_at: "2026-03-01T00:00:00.000Z", id: "x", extra: 1 } as never, 10)).rejects.toMatchObject({ reason: "invalid_input" });
  });
});

describe("ETT (tenant, rom) per kall", () => {
  it("health og guest gir space_not_learnable; en liste av rom, ukjente felt og ugyldig tenant gir invalid_input", async () => {
    for (const space of ["health", "guest"]) {
      const bad = { tenant_id: TENANT_A, memory_space_id: space } as never;
      await expect(reader.decisionTree(bad, "odc_00000000000000000000000000000000")).rejects.toMatchObject({ reason: "space_not_learnable" });
      await expect(reader.listByCursor(bad, null, 10)).rejects.toMatchObject({ reason: "space_not_learnable" });
      await expect(reader.counts(bad)).rejects.toMatchObject({ reason: "space_not_learnable" });
      await expect(reader.trackRecord(bad, { domain: "ads", decision_kind: "ad_variant_test", strategy_key: "creative" })).rejects.toMatchObject({ reason: "space_not_learnable" });
    }
    for (const bad of [{ tenant_id: TENANT_A, memory_space_id: ["business", "project"] }, { tenant_id: TENANT_A, memory_space_id: "business", extra: true }, { tenant_id: "a b", memory_space_id: "business" }, null, "business"]) {
      await expect(reader.counts(bad as never)).rejects.toBeInstanceOf(OutcomeLedgerError);
      await expect(reader.counts(bad as never)).rejects.toMatchObject({ reason: "invalid_input" });
    }
  });
});

describe("strategihistorikk og erfaringsmotor (rådgivende)", () => {
  const key = (strategy: string) => ({ domain: "ads" as const, decision_kind: "ad_variant_test", strategy_key: strategy });

  it("tre kontrollerte improved gir review_candidate; to gir hold; et enkelt dårligere utfall gir lower, aldri høyere", async () => {
    for (let i = 0; i < 3; i += 1) await chain({ strategy: "hist_good" });
    for (let i = 0; i < 2; i += 1) await chain({ strategy: "hist_two" });
    for (let i = 0; i < 4; i += 1) await chain({ strategy: "hist_bad" });
    await chain({ strategy: "hist_bad", ...WORSE });
    const good = await reader.trackRecord(scopeA(), key("hist_good"));
    expect(good).toMatchObject({ observations: 3, controlled_improved: 3, negative_observed: 0, trust_signal: "review_candidate" });
    expect(good.claims).toEqual({ improved: 3, worsened: 0, no_detectable_change: 0, observed_after: 0, insufficient_evidence: 0 });
    expect((await reader.trackRecord(scopeA(), key("hist_two"))).trust_signal).toBe("hold");
    const bad = await reader.trackRecord(scopeA(), key("hist_bad"));
    expect(bad).toMatchObject({ observations: 5, controlled_improved: 4, negative_observed: 1, trust_signal: "lower" });
    expect(Object.keys(bad).sort()).toEqual(["claims", "controlled_improved", "key", "negative_observed", "observations", "truncated", "trust_signal"]);
    expect(good.truncated).toBe(false);
  });

  it("uavhengighet (F-A6): tre armer i ÉTT eksperiment og tre duplikater på én arm er ÉN evidens (hold); tre distinkte eksperimenter er review_candidate", async () => {
    // (a) ett eksperiment, tre behandlingsarmer, én beslutning og én kontrollert improved per arm
    const c = ctx();
    const arms = ["variant_b", "variant_c", "variant_d"];
    const multi = must(await recorder.registerExperiment(c, experimentInput({ idempotency_key: k("exp"), treatment_arm_keys: arms, control_share_bp: 2500, registered_at: TIMES.registered, status: "closed" })));
    for (const arm of arms) {
      const d = must(await recorder.recordDecision(c, decisionInput(multi.id, arm, { idempotency_key: k("dec"), strategy_key: "indep_arms" })));
      must(await recorder.recordObservation(c, observationInput(d.id, multi.id, arm, { idempotency_key: k("obs") })));
    }
    const threeArms = await reader.trackRecord(scopeA(), key("indep_arms"));
    expect(threeArms).toMatchObject({ observations: 3, controlled_improved: 1, negative_observed: 0, trust_signal: "hold" });
    expect(threeArms.claims.improved).toBe(3);
    // (b) én beslutning og to duplikater (egne idempotensnøkler, ingen `supersedes`) på samme arm og metrikk
    const dup = await chain({ strategy: "indep_dups" });
    for (let i = 0; i < 2; i += 1) must(await recorder.recordObservation(dup.c, observationInput(dup.decision.id, dup.experiment.id, "variant_b", { idempotency_key: k("obs") })));
    const duplicates = await reader.trackRecord(scopeA(), key("indep_dups"));
    expect(duplicates).toMatchObject({ observations: 3, controlled_improved: 1, negative_observed: 0, trust_signal: "hold" });
    expect(duplicates.claims.improved).toBe(3);
    // (c) tre DISTINKTE eksperimenter (hvert med et duplikat) er tre uavhengige evidenser
    for (let i = 0; i < 3; i += 1) {
      const e = await chain({ strategy: "indep_three" });
      must(await recorder.recordObservation(e.c, observationInput(e.decision.id, e.experiment.id, "variant_b", { idempotency_key: k("obs") })));
    }
    expect(await reader.trackRecord(scopeA(), key("indep_three"))).toMatchObject({ observations: 6, controlled_improved: 3, negative_observed: 0, trust_signal: "review_candidate" });
  });

  it("en negativ observasjon kan ikke skjules av en annen skriver, målekilde-type eller et annet vindu (F-A7/L2, probe P15/T7): lower består; en NY måling fra samme skriver erstatter den fortsatt", async () => {
    const worse = await chain({ strategy: "hist_hidden", ...WORSE });
    expect(await reader.trackRecord(scopeA(), key("hist_hidden"))).toMatchObject({ observations: 1, negative_observed: 1, trust_signal: "lower" });
    await seedTenants(db.adminPool, [{ tenant_id: TENANT_A, person_id: "ev11-person-a2" }]);
    const neutral = { treatment: { n: 1000, value: 100 }, control: { n: 1000, value: 100 } };
    // en annen person, en annen målekilde-type og et annet vindu forsøker å erstatte forverringen med en nøytral måling
    for (const [label, who, over] of [
      ["annen skriver", ctx({ person_id: "ev11-person-a2" }), {}],
      ["annen målekilde-type", worse.c, { measurement_source_kind: "other_system" }],
      ["annet vindu", worse.c, { window_start: "2026-03-03T00:00:00.000Z" }]
    ] as const) {
      const result = await recorder.recordObservation(who, observationInput(worse.decision.id, worse.experiment.id, "variant_b", { idempotency_key: k("obs"), supersedes: worse.observation.id, ...neutral, ...over }));
      expect(result.ok, label).toBe(false);
    }
    expect(await reader.trackRecord(scopeA(), key("hist_hidden"))).toMatchObject({ observations: 1, negative_observed: 1, trust_signal: "lower" });
    // den samme skriveren kan fortsatt rette sin egen måling (en ny måling av det samme)
    must(await recorder.recordObservation(worse.c, observationInput(worse.decision.id, worse.experiment.id, "variant_b", { idempotency_key: k("obs"), supersedes: worse.observation.id, ...neutral })));
    expect(await reader.trackRecord(scopeA(), key("hist_hidden"))).toMatchObject({ observations: 1, negative_observed: 0, trust_signal: "hold" });
  });

  it("uten kontrollert evidens kan historikken aldri bli review_candidate (eierbekreftet, ikke forhåndsregistrert, kontrollperiode)", async () => {
    for (let i = 0; i < 5; i += 1) await chain({ strategy: "hist_owner", source_trust: "owner_confirmed" });
    const owner = await reader.trackRecord(scopeA(), key("hist_owner"));
    expect(owner).toMatchObject({ observations: 5, controlled_improved: 0, negative_observed: 0, trust_signal: "hold" });
    expect(owner.claims.observed_after).toBe(5);
    const c = ctx();
    for (let i = 0; i < 4; i += 1) {
      const d = must(await recorder.recordDecision(c, decisionInput(undefined, undefined, { idempotency_key: k("cp-dec"), strategy_key: "hist_before_after" })));
      must(await recorder.recordObservation(c, observationInput(d.id, undefined, undefined, { idempotency_key: k("cp-obs"), method: "control_period" })));
    }
    const beforeAfter = await reader.trackRecord(scopeA(), key("hist_before_after"));
    expect(beforeAfter).toMatchObject({ observations: 4, controlled_improved: 0, trust_signal: "hold" });
    expect(beforeAfter.claims.observed_after).toBe(4);
    for (let i = 0; i < 4; i += 1) {
      const d = must(await recorder.recordDecision(c, decisionInput(undefined, undefined, { idempotency_key: k("none-dec"), strategy_key: "hist_none" })));
      must(await recorder.recordObservation(c, observationInput(d.id, undefined, undefined, { idempotency_key: k("none-obs"), method: "none" })));
    }
    expect((await reader.trackRecord(scopeA(), key("hist_none"))).trust_signal).toBe("hold");
  });

  it("verifikatoren sa FAILED: lower, selv om tallene ser bra ut; en erstattet forverring teller ikke lenger", async () => {
    await chain({ strategy: "hist_failed", outcome_state: "FAILED" });
    expect(await reader.trackRecord(scopeA(), key("hist_failed"))).toMatchObject({ negative_observed: 1, trust_signal: "lower" });
    const worse = await chain({ strategy: "hist_fixed", ...WORSE });
    expect((await reader.trackRecord(scopeA(), key("hist_fixed"))).trust_signal).toBe("lower");
    must(await recorder.recordObservation(worse.c, observationInput(worse.decision.id, worse.experiment.id, "variant_b", { idempotency_key: k("obs"), supersedes: worse.observation.id })));
    const after = await reader.trackRecord(scopeA(), key("hist_fixed"));
    expect(after).toMatchObject({ observations: 1, negative_observed: 0, controlled_improved: 1, trust_signal: "hold" });
  });

  it("historikken er per (tenant, rom): en annen tenant eller et annet rom har en tom historikk", async () => {
    await chain({ strategy: "hist_scoped" });
    expect((await reader.trackRecord(scopeA(), key("hist_scoped"))).observations).toBe(1);
    expect((await reader.trackRecord(scopeB(), key("hist_scoped"))).observations).toBe(0);
    expect((await reader.trackRecord(scopeA("project"), key("hist_scoped"))).observations).toBe(0);
    expect((await reader.trackRecord(scopeA(), key("hist_unknown_strategy"))).trust_signal).toBe("hold");
    await expect(reader.trackRecord(scopeA(), { domain: "ads", decision_kind: "Bad Kind", strategy_key: "x" } as never)).rejects.toMatchObject({ reason: "invalid_input" });
  });

  it("taket på 1000 beslutninger (L-1): nøyaktig 1000 gir truncated false og den eldste forverringen teller; 1001 gir truncated true (aldri en stille avkorting), og den eldste leses da ikke", async () => {
    expect(STRATEGY_DECISION_CAP).toBe(1000);
    const c = ctx({ tenant_id: TENANT_B, person_id: PERSON_B, memory_space_id: "home" });
    const scope = scopeB("home");
    const strategy = key("hist_cap");
    // den ELDSTE beslutningen har en negativ observasjon (verifikatoren sa FAILED, uten eksperiment); alle de andre har ingen observasjoner
    const oldest = must(await recorder.recordDecision(c, decisionInput(undefined, undefined, { idempotency_key: k("cap-dec"), strategy_key: strategy.strategy_key })));
    must(await recorder.recordObservation(c, observationInput(oldest.id, undefined, undefined, { idempotency_key: k("cap-obs"), method: "none", outcome_state: "FAILED" })));
    const addNewer = async (from: number, to: number): Promise<void> => {
      await db.adminPool.query(
        `INSERT INTO outcome_ledger_decisions (id, tenant_id, memory_space_id, actor_person_id, source, task_id, session_id, idempotency_key, content_digest, domain, decision_kind, strategy_key, subject_kind, subject_id, risk_class,
            expected_metric_key, expected_direction, expected_window_days, decided_at)
         SELECT 'odc_' || lpad(to_hex(g + 700000), 32, '0'), $1, 'home', $2, 'growth_experiment_projector', 'task-bulk', 'session-bulk', 'cap-' || g, repeat('c', 64), 'ads', 'ad_variant_test', $3, 'campaign', 'campaign-' || g, 'B',
            'ctr', 'increase', 7, '2026-03-02T01:00:00Z'
           FROM generate_series($4::int, $5::int) AS g`,
        [TENANT_B, PERSON_B, strategy.strategy_key, from, to]
      );
    };
    // 1 + 999 = nøyaktig taket: alt leses, ingenting er avkortet, og den eldste forverringen er med
    await addNewer(1, 999);
    expect(await adminCount(db.adminPool, "outcome_ledger_decisions", "tenant_id = $1 AND memory_space_id = 'home' AND strategy_key = $2", [TENANT_B, strategy.strategy_key])).toBe(STRATEGY_DECISION_CAP);
    expect(await reader.trackRecord(scope, strategy)).toMatchObject({ observations: 1, negative_observed: 1, trust_signal: "lower", truncated: false });
    // 1 + 1000 = ÉN over taket: de 1000 nyeste leses, den eldste faller ut av tellingen (og dermed av signalet), og flagget sier det
    await addNewer(1000, 1000);
    const cut = await reader.trackRecord(scope, strategy);
    expect(cut).toMatchObject({ observations: 0, negative_observed: 0, controlled_improved: 0, trust_signal: "hold", truncated: true });
    // et annet rom og en annen strategi i samme tenant er upåvirket
    expect(await reader.trackRecord(scopeB("personal"), strategy)).toMatchObject({ observations: 0, truncated: false });
    expect(await reader.trackRecord(scope, key("hist_cap_other"))).toMatchObject({ observations: 0, truncated: false });
  });
});

describe("tellinger til rapporten (kun tall)", () => {
  it("gir antall per status, per domene og metode med påstander, og siste registrering; et tomt rom gir nuller og null", async () => {
    const empty = await reader.counts(scopeB("personal"));
    expect(empty).toEqual({ experiments_by_status: { registered: 0, running: 0, closed: 0, aborted: 0 }, decisions: 0, actions: 0, observations: 0, claims_by_domain_method: [], last_registered_at: null, truncated: false });
    const c = ctx({ tenant_id: TENANT_B, person_id: PERSON_B, memory_space_id: "personal" });
    await chain({ context: c });
    await chain({ context: c, ...WORSE });
    await chain({ context: c, experimentStatus: "running" });
    const e = must(await recorder.registerExperiment(c, experimentInput({ idempotency_key: k("cnt-reg"), status: "registered" })));
    must(await recorder.advanceExperimentStatus(c, { experiment_id: e.id, status: "aborted" }));
    const counts = await reader.counts(scopeB("personal"));
    expect(counts.experiments_by_status).toEqual({ registered: 0, running: 1, closed: 2, aborted: 1 });
    expect(counts.decisions).toBe(3);
    expect(counts.observations).toBe(3);
    expect(counts.claims_by_domain_method).toEqual([{ domain: "ads", method: "ab_test", claims: { improved: 1, worsened: 1, no_detectable_change: 0, observed_after: 0, insufficient_evidence: 1 } }]);
    expect(counts.last_registered_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(counts.truncated).toBe(false);
    // tenant A sine tall har ikke lekket inn, og kun tall (ingen rader) er returnert
    expect(JSON.stringify(counts)).not.toMatch(/odc_|oex_|oob_|campaign/);
  });

  it("påstandstellingen avkortes ved taket med truncated: true (aldri en stille avkorting)", async () => {
    const c = ctx({ tenant_id: TENANT_B, person_id: PERSON_B, memory_space_id: "project" });
    const { decision, experiment } = await chain({ context: c });
    const extra = OBSERVATION_SCAN_CAP + 5;
    await db.adminPool.query(
      `INSERT INTO outcome_ledger_observations (id, tenant_id, memory_space_id, actor_person_id, source, task_id, session_id, idempotency_key, content_digest, decision_id, experiment_id, arm_key, metric_key, metric_kind,
          treatment_n, treatment_value, control_n, control_value, window_start, window_end, measurement_source_kind, measurement_source_id, source_trust, verifier_kind, outcome_state, data_quality, confounders, method, causal_confidence)
       SELECT 'oob_' || lpad(to_hex(g + 900000), 32, '0'), $1, 'project', $2, 'growth_experiment_projector', 'task-bulk', 'session-bulk', 'bulk-' || g, repeat('b', 64), $3, $4, 'variant_b', 'ctr', 'proportion',
          1000, 120, 1000, 90, '2026-03-02T00:00:00Z', '2026-03-09T00:00:00Z', 'growth_experiment_outcome', 'bulk-' || g, 'deterministic', 'rule', 'SUCCESS', 'ok', '{}', 'ab_test', 'high'
         FROM generate_series(1, $5) AS g`,
      [TENANT_B, PERSON_B, decision.id, experiment.id, extra]
    );
    expect(await adminCount(db.adminPool, "outcome_ledger_observations", "tenant_id = $1 AND memory_space_id = 'project'", [TENANT_B])).toBe(extra + 1);
    const counts = await reader.counts(scopeB("project"));
    expect(counts.truncated).toBe(true);
    expect(counts.observations).toBe(extra + 1);
    const total = counts.claims_by_domain_method.reduce((sum, g) => sum + Object.values(g.claims).reduce((a, b) => a + b, 0), 0);
    expect(total).toBe(OBSERVATION_SCAN_CAP);
  });

  // L04 (testhull, koden var riktig): `truncated` betyr «det finnes FLERE enn taket», ikke «taket er nådd». Testen over (taket + 6) ligger langt over grensen og kan ikke skille `>` fra `>=`; denne står på selve grensen, på begge sider av den.
  it("taket på observasjoner er en eksakt grense (L04): NØYAKTIG OBSERVATION_SCAN_CAP gir truncated false og alle påstandene telles; ÉN til gir truncated true og påstandene er fortsatt bare taket", async () => {
    expect(OBSERVATION_SCAN_CAP).toBe(5000);
    const c = ctx({ tenant_id: TENANT_B, person_id: PERSON_B, memory_space_id: "shared" });
    const scope = scopeB("shared");
    const claimTotal = (counts: OutcomeLedgerCounts): number => counts.claims_by_domain_method.reduce((sum, g) => sum + Object.values(g.claims).reduce((a, b) => a + b, 0), 0);
    // (tenant B, rommet shared) er ikke brukt av noen annen test i filen: telleren starter på null
    expect(await reader.counts(scope)).toMatchObject({ observations: 0, truncated: false });
    // én ekte kjede (én observasjon) og så massesatte observasjoner på samme beslutning, med egne id-er og nøkler (andre enn testen over)
    const { decision, experiment } = await chain({ context: c });
    const addBulk = async (from: number, to: number): Promise<void> => {
      await db.adminPool.query(
        `INSERT INTO outcome_ledger_observations (id, tenant_id, memory_space_id, actor_person_id, source, task_id, session_id, idempotency_key, content_digest, decision_id, experiment_id, arm_key, metric_key, metric_kind,
            treatment_n, treatment_value, control_n, control_value, window_start, window_end, measurement_source_kind, measurement_source_id, source_trust, verifier_kind, outcome_state, data_quality, confounders, method, causal_confidence)
         SELECT 'oob_' || lpad(to_hex(g + 1900000), 32, '0'), $1, 'shared', $2, 'growth_experiment_projector', 'task-bulk', 'session-bulk', 'scan-' || g, repeat('d', 64), $3, $4, 'variant_b', 'ctr', 'proportion',
            1000, 120, 1000, 90, '2026-03-02T00:00:00Z', '2026-03-09T00:00:00Z', 'growth_experiment_outcome', 'scan-' || g, 'deterministic', 'rule', 'SUCCESS', 'ok', '{}', 'ab_test', 'high'
           FROM generate_series($5::int, $6::int) AS g`,
        [TENANT_B, PERSON_B, decision.id, experiment.id, from, to]
      );
    };
    const stored = (): Promise<number> => adminCount(db.adminPool, "outcome_ledger_observations", "tenant_id = $1 AND memory_space_id = 'shared'", [TENANT_B]);
    // 1 + (taket - 1) = NØYAKTIG taket: ingenting er avkortet, og HVER av dem er en påstand i tellingen
    await addBulk(1, OBSERVATION_SCAN_CAP - 1);
    expect(await stored()).toBe(OBSERVATION_SCAN_CAP);
    const atCap = await reader.counts(scope);
    expect(atCap.truncated).toBe(false);
    expect(atCap.observations).toBe(OBSERVATION_SCAN_CAP);
    expect(claimTotal(atCap)).toBe(OBSERVATION_SCAN_CAP);
    expect(atCap.claims_by_domain_method).toHaveLength(1);
    expect(atCap.claims_by_domain_method[0]?.claims.improved).toBe(OBSERVATION_SCAN_CAP);
    // taket + 1 = ÉN over: de 5000 nyeste telles, den eldste faller ut av påstandstellingen, og flagget sier det (observasjonene i totalen er alle)
    await addBulk(OBSERVATION_SCAN_CAP, OBSERVATION_SCAN_CAP);
    expect(await stored()).toBe(OBSERVATION_SCAN_CAP + 1);
    const over = await reader.counts(scope);
    expect(over.truncated).toBe(true);
    expect(over.observations).toBe(OBSERVATION_SCAN_CAP + 1);
    expect(claimTotal(over)).toBe(OBSERVATION_SCAN_CAP);
  });
});
