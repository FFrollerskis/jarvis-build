import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { OUTCOME_REJECT_REASONS, OUTCOME_WRITE_SOURCES, type OutcomeObservationInput, type OutcomeRejectReason, type OutcomeWriteResult } from "@jarvis/contracts";
import { validateDesign } from "../src/causality.ts";
import * as store from "../src/store.ts";
import { OutcomeRecorder } from "../src/writer.ts";
import { adminCount, seedTenants, startLedgerDb, type LedgerDb } from "./support/db.ts";
import { PERSON_A, PERSON_B, TENANT_A, TENANT_B, TIMES, actionInput, ctx, decisionInput, experimentInput, observationInput } from "./support/fixtures.ts";
import { experimentRow, mustInsert, newId } from "./support/raw.ts";

/**
 * WP-EV11 punkt 3 (skriveporten) mot ekte Postgres: positiv kontroll, idempotens (gjentakelse, konflikt, løp), avvisning av hemmeligheter, tillatte kilder, ikke-lærbare rom, forelder-/designsjekk, utledet kausal tillit,
 * revisjon i samme transaksjon og at avslag aldri skriver noe.
 */

// Designvakten pakkes inn (delegerer til den ekte funksjonen, så alle andre tester kjører uendret) slik at én test kan bevise at skrivestien KALLER den og at en avvisning stopper skrivingen.
vi.mock("../src/causality.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/causality.ts")>();
  return { ...actual, validateDesign: vi.fn(actual.validateDesign) };
});

// Skrivefunksjonen for observasjoner pakkes inn på samme måte (delegerer til den ekte): R07-testene beviser at KODENS egen sjekk avviser FØR noe forsøkes skrevet, og ikke først når databasens tvilling (trigger OL003 eller fremmednøkkelen) gjør det.
vi.mock("../src/store.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/store.ts")>();
  return { ...actual, insertObservation: vi.fn(actual.insertObservation) };
});

let db: LedgerDb;
/** Skriveren bundet til vekst-projektoren (standardkonteksten `ctx()`), og skriveren bundet til eierens inngang (F-A5): kilden er instansens, aldri kallerens påstand. */
let recorder: OutcomeRecorder;
let ownerRecorder: OutcomeRecorder;
let n = 0;
const k = (prefix: string): string => `${prefix}-${(n += 1)}`;

const must = <T>(result: OutcomeWriteResult<T>): { replayed: boolean; record: T } => {
  if (!result.ok) throw new Error(`forventet ok, fikk ${result.reason}`);
  return result;
};
const reason = <T>(result: OutcomeWriteResult<T>): OutcomeRejectReason => {
  if (result.ok) throw new Error("forventet avslag, fikk ok");
  return result.reason;
};

/** Et token-formet testverdi, satt sammen ved kjøring (aldri en bokstavelig i kildefilen). */
const tokenLike = (): string => ["gh", "p", "_"].join("") + "Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0Uv1Wx".slice(0, 36);

const total = async (): Promise<number> => (await adminCount(db.adminPool, "outcome_ledger_experiments")) + (await adminCount(db.adminPool, "outcome_ledger_decisions")) + (await adminCount(db.adminPool, "outcome_ledger_actions")) + (await adminCount(db.adminPool, "outcome_ledger_observations"));

async function auditRows(type: string, tenant = TENANT_A): Promise<Array<{ decision: string | null; reason: string | null; action: string | null; task_id: string | null; person_id: string; payload: Record<string, unknown>; capability_class: string | null }>> {
  const r = await db.adminPool.query("SELECT decision, reason, action, task_id, person_id, payload, capability_class FROM audit_events WHERE tenant_id = $1 AND type = $2 ORDER BY audit_id", [tenant, type]);
  return r.rows;
}

/** Venter til en annen tilkobling står blokkert på en lås (en innsetting som venter på en ikke-committet like rad). Kaster hvis det aldri skjer. */
async function waitForLockWait(): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    const waiting = await db.adminPool.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()");
    if ((waiting.rowCount ?? 0) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("innsettingen ble aldri blokkert av den ikke-committede raden");
}

/** Eksperiment (lukket, forhåndsregistrert av projektoren) + beslutning for behandlingsarmen. */
async function closedChain(space: "business" | "project" = "business", tenant = TENANT_A) {
  const c = ctx({ memory_space_id: space, tenant_id: tenant, person_id: tenant === TENANT_A ? PERSON_A : PERSON_B });
  const experiment = must(await recorder.registerExperiment(c, experimentInput({ idempotency_key: k("exp"), registered_at: TIMES.registered, status: "closed" }))).record;
  const decision = must(await recorder.recordDecision(c, decisionInput(experiment.id, "variant_b", { idempotency_key: k("dec") }))).record;
  return { c, experiment, decision };
}

/** Eierens inngang (F-A5): eksperiment og beslutning skrevet av den eierbundne skriveren; eieren kan ikke føre et eksperiment som lukket ved registrering. */
async function ownerChain(tenant = TENANT_A) {
  const c = ctx({ source: "owner_confirmed_entry", tenant_id: tenant, person_id: tenant === TENANT_A ? PERSON_A : PERSON_B });
  const experiment = must(await ownerRecorder.registerExperiment(c, experimentInput({ idempotency_key: k("exp") }))).record;
  const decision = must(await ownerRecorder.recordDecision(c, decisionInput(experiment.id, "variant_b", { idempotency_key: k("dec") }))).record;
  return { c, experiment, decision };
}

beforeAll(async () => {
  db = await startLedgerDb("ev11-recorder");
  await seedTenants(db.adminPool, [{ tenant_id: TENANT_A, person_id: PERSON_A }, { tenant_id: TENANT_B, person_id: PERSON_B }]);
  recorder = new OutcomeRecorder(db.appPool, { source: "growth_experiment_projector" });
  ownerRecorder = new OutcomeRecorder(db.appPool, { source: "owner_confirmed_entry" });
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

describe("positiv kontroll: beslutning -> handling -> observasjon", () => {
  it("skriver hele kjeden med merking, DB-stemplet recorded_at, deterministiske id-er og utledet tillit", async () => {
    const { c, experiment, decision } = await closedChain();
    expect(experiment.id).toMatch(/^oex_[0-9a-f]{32}$/);
    expect(decision.id).toMatch(/^odc_[0-9a-f]{32}$/);
    expect(experiment).toMatchObject({ tenant_id: TENANT_A, memory_space_id: "business", actor_person_id: PERSON_A, source: "growth_experiment_projector", task_id: "task-ev11-1", session_id: "session-ev11-1", status: "closed", registered_at: "2026-03-01T12:00:00.000000Z" });
    expect(Date.parse(experiment.recorded_at)).toBeGreaterThan(Date.parse("2026-12-01T00:00:00.000Z"));
    const action = must(await recorder.recordAction(c, actionInput(decision.id, { idempotency_key: k("act") }))).record;
    expect(action).toMatchObject({ decision_id: decision.id, action_ref: { kind: "tool_execution", id: "exec-1" }, status: "executed" });
    const observation = must(await recorder.recordObservation(c, observationInput(decision.id, experiment.id, "variant_b", { idempotency_key: k("obs") }))).record;
    expect(observation.id).toMatch(/^oob_[0-9a-f]{32}$/);
    expect(observation.causal_confidence).toBe("high");
    expect(observation.treatment).toEqual({ n: 1000, value: 120 });
    expect(observation.control).toEqual({ n: 1000, value: 90 });
    expect(observation).toMatchObject({ method: "ab_test", source_trust: "deterministic", experiment_id: experiment.id, arm_key: "variant_b", actor_person_id: PERSON_A });
  });

  it("ID-ene er en ren funksjon av (tenant, rom, nøkkel): samme nøkkel i et annet rom gir en annen id og kolliderer ikke", async () => {
    const key = k("same-key");
    const a = must(await recorder.registerExperiment(ctx({ memory_space_id: "business" }), experimentInput({ idempotency_key: key }))).record;
    const b = must(await recorder.registerExperiment(ctx({ memory_space_id: "project" }), experimentInput({ idempotency_key: key }))).record;
    expect(a.id).not.toBe(b.id);
    expect(a.memory_space_id).toBe("business");
    expect(b.memory_space_id).toBe("project");
    const again = must(await recorder.registerExperiment(ctx({ memory_space_id: "business" }), experimentInput({ idempotency_key: key })));
    expect(again.replayed).toBe(true);
    expect(again.record.id).toBe(a.id);
  });

  it("revisjonen skrives i SAMME transaksjon: type, capability_class A, task_id, kun faste felt", async () => {
    const before = (await auditRows("outcome_ledger.recorded")).length;
    const { decision } = await closedChain();
    const rows = await auditRows("outcome_ledger.recorded");
    expect(rows.length).toBe(before + 2);
    const last = rows[rows.length - 1];
    expect(last).toMatchObject({ decision: "allowed", action: "record_decision", capability_class: "A", task_id: "task-ev11-1", person_id: PERSON_A });
    expect(last?.payload).toMatchObject({ kind: "decision", id: decision.id, memory_space_id: "business", source: "growth_experiment_projector" });
    expect(JSON.stringify(last?.payload)).not.toMatch(/campaign-1/);
  });
});

describe("idempotens", () => {
  it("gjentakelse (samme nøkkel og samme innhold) gir raden og ingen ny rad eller revisjon, for alle fire slag", async () => {
    const { c, experiment, decision } = await closedChain();
    const actionKey = k("act");
    const obsKey = k("obs");
    const firstAction = must(await recorder.recordAction(c, actionInput(decision.id, { idempotency_key: actionKey })));
    const firstObs = must(await recorder.recordObservation(c, observationInput(decision.id, experiment.id, "variant_b", { idempotency_key: obsKey })));
    const rowsBefore = await total();
    const auditBefore = (await auditRows("outcome_ledger.recorded")).length;
    expect(must(await recorder.registerExperiment(c, experimentInput({ idempotency_key: experiment.idempotency_key, registered_at: TIMES.registered, status: "closed" }))).replayed).toBe(true);
    expect(must(await recorder.recordDecision(c, decisionInput(experiment.id, "variant_b", { idempotency_key: decision.idempotency_key }))).record.id).toBe(decision.id);
    const replayAction = must(await recorder.recordAction(c, actionInput(decision.id, { idempotency_key: actionKey })));
    const replayObs = must(await recorder.recordObservation(c, observationInput(decision.id, experiment.id, "variant_b", { idempotency_key: obsKey })));
    expect(replayAction.replayed).toBe(true);
    expect(replayObs.replayed).toBe(true);
    expect(replayAction.record).toEqual(firstAction.record);
    expect(replayObs.record).toEqual(firstObs.record);
    expect(await total()).toBe(rowsBefore);
    expect((await auditRows("outcome_ledger.recorded")).length).toBe(auditBefore);
  });

  it("samme nøkkel med annet innhold gir idempotency_conflict (aldri en stille overskriving) for alle fire slag", async () => {
    const { c, experiment, decision } = await closedChain();
    const actionKey = k("act");
    const obsKey = k("obs");
    must(await recorder.recordAction(c, actionInput(decision.id, { idempotency_key: actionKey })));
    must(await recorder.recordObservation(c, observationInput(decision.id, experiment.id, "variant_b", { idempotency_key: obsKey })));
    expect(reason(await recorder.registerExperiment(c, experimentInput({ idempotency_key: experiment.idempotency_key, registered_at: TIMES.registered, status: "closed", min_sample_per_arm: 37 })))).toBe("idempotency_conflict");
    expect(reason(await recorder.recordDecision(c, decisionInput(experiment.id, "variant_b", { idempotency_key: decision.idempotency_key, expected_window_days: 9 })))).toBe("idempotency_conflict");
    expect(reason(await recorder.recordAction(c, actionInput(decision.id, { idempotency_key: actionKey, status: "failed" })))).toBe("idempotency_conflict");
    expect(reason(await recorder.recordObservation(c, observationInput(decision.id, experiment.id, "variant_b", { idempotency_key: obsKey, treatment: { n: 1000, value: 121 } })))).toBe("idempotency_conflict");
  });

  it("samtidige like skrivinger gir nøyaktig én rad og alle får ok (ett løp mellom to like er en gjentakelse)", async () => {
    const key = k("race-same");
    const input = experimentInput({ idempotency_key: key });
    const results = await Promise.all(Array.from({ length: 8 }, () => recorder.registerExperiment(ctx(), input)));
    expect(results.every((r) => r.ok)).toBe(true);
    expect(results.filter((r) => r.ok && !r.replayed).length).toBe(1);
    expect(await adminCount(db.adminPool, "outcome_ledger_experiments", "idempotency_key = $1", [key])).toBe(1);
    expect(new Set(results.map((r) => (r.ok ? r.record.id : "x"))).size).toBe(1);
  });

  it("samtidige ULIKE skrivinger med samme nøkkel: én vinner, resten får idempotency_conflict, én rad", async () => {
    const key = k("race-diff");
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => recorder.registerExperiment(ctx(), experimentInput({ idempotency_key: key, min_sample_per_arm: 100 + i }))));
    expect(results.filter((r) => r.ok).length).toBe(1);
    expect(results.filter((r) => !r.ok && r.reason === "idempotency_conflict").length).toBe(5);
    expect(await adminCount(db.adminPool, "outcome_ledger_experiments", "idempotency_key = $1", [key])).toBe(1);
  });

  it("løp mot en IKKE-committet like rad (deterministisk): taperen får 23505, leser på nytt ÉN gang og får en gjentakelse; en annen digest gir idempotency_conflict", async () => {
    for (const [label, sameDigest] of [["lik digest", true], ["annen digest", false]] as const) {
      const key = k("race-hold");
      const input = experimentInput({ idempotency_key: key });
      // Digesten er uavhengig av tenant og rom: les den fra en identisk registrering i den andre tenanten.
      const digest = must(await recorder.registerExperiment(ctx({ tenant_id: TENANT_B, person_id: PERSON_B }), input)).record.content_digest;
      const holder = await db.connect("admin");
      try {
        await holder.query("BEGIN");
        await mustInsert(holder, "outcome_ledger_experiments", experimentRow({ idempotency_key: key, content_digest: sameDigest ? digest : "b".repeat(64) }));
        const pending = recorder.registerExperiment(ctx(), input);
        await waitForLockWait();
        await holder.query("COMMIT");
        const result = await pending;
        if (sameDigest) {
          expect({ label, ok: result.ok, replayed: result.ok ? result.replayed : null }).toEqual({ label, ok: true, replayed: true });
          expect(result.ok ? result.record.content_digest : null).toBe(digest);
        } else {
          expect({ label, reason: reason(result) }).toEqual({ label, reason: "idempotency_conflict" });
        }
        expect(await adminCount(db.adminPool, "outcome_ledger_experiments", "tenant_id = $1 AND idempotency_key = $2", [TENANT_A, key])).toBe(1);
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        await holder.end();
      }
    }
  });

  it("samtidige skrivinger fra en varm pool (åtte ledige tilkoblinger starter i takt): nøyaktig én ny rad og ingen avslag", async () => {
    const key = k("race-warm");
    const input = experimentInput({ idempotency_key: key });
    const clients = await Promise.all(Array.from({ length: 8 }, () => db.appPool.connect()));
    for (const client of clients) client.release();
    const results = await Promise.all(Array.from({ length: 8 }, () => recorder.registerExperiment(ctx(), input)));
    expect(results.map((r) => (r.ok ? "ok" : r.reason))).toEqual(Array.from({ length: 8 }, () => "ok"));
    expect(results.filter((r) => r.ok && !r.replayed).length).toBe(1);
    expect(await adminCount(db.adminPool, "outcome_ledger_experiments", "idempotency_key = $1", [key])).toBe(1);
  });
});

describe("hemmeligheter avvises, aldri redigeres", () => {
  it("et token-formet felt i hver kallerbestemt tekst gir secret_detected og ingen rad", async () => {
    const token = tokenLike();
    const { c, experiment, decision } = await closedChain();
    const before = await total();
    const attempts: Array<[string, Promise<OutcomeWriteResult<unknown>>]> = [
      ["subject_id", recorder.recordDecision(c, decisionInput(undefined, undefined, { idempotency_key: k("dec"), subject_id: token }))],
      ["action_ref.id", recorder.recordAction(c, actionInput(decision.id, { idempotency_key: k("act"), action_ref: { kind: "tool_execution", id: token } }))],
      ["measurement_source_id", recorder.recordObservation(c, observationInput(decision.id, experiment.id, "variant_b", { idempotency_key: k("obs"), measurement_source_id: token }))],
      ["verifier_ref", recorder.recordObservation(c, observationInput(decision.id, experiment.id, "variant_b", { idempotency_key: k("obs"), verifier_ref: token }))],
      ["idempotency_key", recorder.registerExperiment(c, experimentInput({ idempotency_key: token }))],
      ["context.task_id", recorder.registerExperiment(ctx({ task_id: token }), experimentInput({ idempotency_key: k("exp") }))],
      ["context.person_id", recorder.registerExperiment(ctx({ person_id: token }), experimentInput({ idempotency_key: k("exp") }))]
    ];
    for (const [label, attempt] of attempts) expect({ label, reason: reason(await attempt) }).toEqual({ label, reason: "secret_detected" });
    expect(await total()).toBe(before);
  });

  it("skanningen går FØR idempotenssjekken: et token mot en eksisterende nøkkel gir secret_detected (aldri en gjentakelse eller idempotency_conflict som avslører at nøkkelen finnes)", async () => {
    const token = tokenLike();
    const { c } = await closedChain();
    const key = k("dec");
    must(await recorder.recordDecision(c, decisionInput(undefined, undefined, { idempotency_key: key })));
    const before = await total();
    // annet innhold med token (ville gitt idempotency_conflict uten skanning) og samme innhold med token i konteksten (ville gitt en gjentakelse)
    expect(reason(await recorder.recordDecision(c, decisionInput(undefined, undefined, { idempotency_key: key, subject_id: token })))).toBe("secret_detected");
    expect(reason(await recorder.recordDecision(ctx({ task_id: token }), decisionInput(undefined, undefined, { idempotency_key: key })))).toBe("secret_detected");
    expect(await total()).toBe(before);
  });

  it("SQL-laget skanner også selv (siste skanse hvis en kaller omgår skriveren): hver innsetting og statusflytting avviser et token, og ingenting skrives", async () => {
    const token = tokenLike();
    const scope = { tenant_id: TENANT_A, memory_space_id: "business" as const };
    const tag = (prefix: string, key: string = k("raw")): store.Tagged => ({
      id: newId(prefix), tenant_id: TENANT_A, memory_space_id: "business", actor_person_id: PERSON_A, source: "growth_experiment_projector", task_id: "task-ev11-1", session_id: "session-ev11-1", idempotency_key: key, content_digest: "a".repeat(64)
    });
    const experiment = (key?: string): store.ExperimentInsert => ({
      ...tag("oex", key), domain: "ads", method: "ab_test", control_arm_key: "control", treatment_arm_keys: ["variant_b"], control_share_bp: 5000, min_sample_per_arm: 100, primary_metric_key: "ctr", primary_metric_kind: "proportion",
      expected_direction: "increase", window_start: TIMES.windowStart, window_end: TIMES.windowEnd, registered_at: null, status: "registered"
    });
    const decision = (key?: string): store.DecisionInsert => ({
      ...tag("odc", key), domain: "ads", decision_kind: "ad_variant_test", strategy_key: "creative", subject_kind: "campaign", subject_id: "campaign-1", risk_class: "B", expected_metric_key: "ctr", expected_direction: "increase",
      expected_window_days: 7, experiment_id: null, arm: null, decided_at: TIMES.decided
    });
    const action = (decisionId: string, key?: string): store.ActionInsert => ({ ...tag("oac", key), decision_id: decisionId, action_ref_kind: "tool_execution", action_ref_id: "exec-1", status: "executed", acted_at: TIMES.acted });
    const observation = (decisionId: string, key?: string): store.ObservationInsert => ({
      ...tag("oob", key), decision_id: decisionId, experiment_id: null, arm_key: null, metric_key: "ctr", metric_kind: "proportion", treatment: { n: 1000, value: 120 }, control: null, window_start: TIMES.windowStart, window_end: TIMES.windowEnd,
      measurement_source_kind: "growth_experiment_outcome", measurement_source_id: "outcome-1", source_trust: "deterministic", verifier_kind: "rule", verifier_ref: null, outcome_state: "SUCCESS", data_quality: "ok", confounders: [], method: "none",
      causal_confidence: "none", supersedes: null
    });
    const before = await total();
    // positiv kontroll: samme kall uten token lykkes (så avslagene under skyldes skanningen)
    const okDecision = await store.inScope(db.appPool, scope, (client) => store.insertDecision(client, decision()));
    await store.inScope(db.appPool, scope, (client) => store.insertAction(client, action(okDecision.id)));
    await store.inScope(db.appPool, scope, (client) => store.insertObservation(client, observation(okDecision.id)));
    await store.inScope(db.appPool, scope, (client) => store.insertExperiment(client, experiment()));
    expect(await total()).toBe(before + 4);
    const attempts: Array<[string, () => Promise<unknown>]> = [
      ["insertExperiment", () => store.inScope(db.appPool, scope, (client) => store.insertExperiment(client, experiment(token)))],
      ["insertDecision", () => store.inScope(db.appPool, scope, (client) => store.insertDecision(client, decision(token)))],
      ["insertAction", () => store.inScope(db.appPool, scope, (client) => store.insertAction(client, action(okDecision.id, token)))],
      ["insertObservation", () => store.inScope(db.appPool, scope, (client) => store.insertObservation(client, observation(okDecision.id, token)))],
      ["updateExperimentStatus", () => store.inScope(db.appPool, scope, (client) => store.updateExperimentStatus(client, scope, token, "closed"))]
    ];
    for (const [label, attempt] of attempts) {
      const outcome = await attempt().then(() => "ok", (error: unknown) => (error instanceof Error && "reason" in error ? String((error as { reason: unknown }).reason) : "annen feil"));
      expect({ label, outcome }).toEqual({ label, outcome: "secret_detected" });
    }
    expect(await total()).toBe(before + 4);
  });

  it("avslaget revideres uten verdien: person/task med token-form erstattes av en fast kode, aldri lagret", async () => {
    const token = tokenLike();
    const before = (await auditRows("outcome_ledger.write_denied")).length;
    await recorder.registerExperiment(ctx({ person_id: token, task_id: token, session_id: token }), experimentInput({ idempotency_key: k("exp") }));
    const rows = await auditRows("outcome_ledger.write_denied");
    expect(rows.length).toBe(before + 1);
    const last = rows[rows.length - 1];
    expect(last).toMatchObject({ decision: "denied", reason: "secret_detected", person_id: "redacted", task_id: "redacted" });
    expect(JSON.stringify(rows)).not.toContain(token);
  });

  // L4 (RB-REC06, testhull: koden var riktig): tenant_id selv kan være token-formet. Da revideres avslaget ikke i det hele tatt (ingen rad får verdien som tenant), mens det samme avslaget under en vanlig tenant revideres.
  it("avslag under en token-formet tenant_id revideres ikke i det hele tatt (L4): ingen revisjonsrad får verdien som tenant, og avslaget består", async () => {
    const token = tokenLike();
    expect(await adminCount(db.adminPool, "audit_events", "tenant_id = $1", [token])).toBe(0);
    const before = await total();
    expect(reason(await recorder.registerExperiment(ctx({ tenant_id: token }), experimentInput({ idempotency_key: k("exp") })))).toBe("secret_detected");
    expect(reason(await recorder.registerExperiment(ctx({ tenant_id: token, memory_space_id: "health" }), experimentInput({ idempotency_key: k("exp") })))).toBe("space_not_learnable");
    expect(reason(await ownerRecorder.registerExperiment(ctx({ tenant_id: token }), experimentInput({ idempotency_key: k("exp") })))).toBe("source_not_allowed");
    expect(await adminCount(db.adminPool, "audit_events", "tenant_id = $1", [token])).toBe(0);
    expect(await total()).toBe(before);
    // kontroll: det samme avslaget under en vanlig tenant revideres, så testen ikke består bare fordi revisjonen er av
    const denied = (await auditRows("outcome_ledger.write_denied")).length;
    expect(reason(await recorder.registerExperiment(ctx({ memory_space_id: "health" }), experimentInput({ idempotency_key: k("exp") })))).toBe("space_not_learnable");
    expect((await auditRows("outcome_ledger.write_denied")).length).toBe(denied + 1);
  });
});

describe("kilder, rom og form", () => {
  it("en ukjent kilde og en ukjent målekilde (source_trust) gir source_not_allowed; eierbekreftet er tillatt", async () => {
    const before = await total();
    expect(reason(await recorder.registerExperiment(ctx({ source: "model_gateway" as never }), experimentInput({ idempotency_key: k("exp") })))).toBe("source_not_allowed");
    expect(reason(await recorder.registerExperiment(ctx({ source: "growth-experiment-projector" as never }), experimentInput({ idempotency_key: k("exp") })))).toBe("source_not_allowed");
    const { c, experiment, decision } = await closedChain();
    expect(reason(await recorder.recordObservation(c, observationInput(decision.id, experiment.id, "variant_b", { idempotency_key: k("obs"), source_trust: "model_verified" as never })))).toBe("source_not_allowed");
    expect(reason(await recorder.recordObservation(c, observationInput(decision.id, experiment.id, "variant_b", { idempotency_key: k("obs"), source_trust: "llm_judged" as never })))).toBe("source_not_allowed");
    expect(await total()).toBe(before + 2);
    const owner = must(await ownerRecorder.registerExperiment(ctx({ source: "owner_confirmed_entry" }), experimentInput({ idempotency_key: k("exp") }))).record;
    expect(owner.source).toBe("owner_confirmed_entry");
  });

  it("health og guest er aldri lærbare: space_not_learnable, ingen rad, avslaget revideres", async () => {
    const before = await total();
    const denied = (await auditRows("outcome_ledger.write_denied")).length;
    for (const space of ["health", "guest"] as const) {
      expect(reason(await recorder.registerExperiment(ctx({ memory_space_id: space }), experimentInput({ idempotency_key: k("exp") })))).toBe("space_not_learnable");
      expect(reason(await recorder.recordDecision(ctx({ memory_space_id: space }), decisionInput(undefined, undefined, { idempotency_key: k("dec") })))).toBe("space_not_learnable");
    }
    expect(await total()).toBe(before);
    const rows = await auditRows("outcome_ledger.write_denied");
    expect(rows.length).toBe(denied + 4);
    expect(rows[rows.length - 1]?.payload).toMatchObject({ memory_space_id: "not_learnable", error_code: "space_not_learnable" });
  });

  it("alle fem lærbare rom kan skrives", async () => {
    for (const space of ["personal", "business", "project", "home", "shared"] as const) {
      const r = must(await recorder.registerExperiment(ctx({ memory_space_id: space }), experimentInput({ idempotency_key: k("exp") })));
      expect(r.record.memory_space_id).toBe(space);
    }
  });

  it("ukjente felt, fritekst, manglende felt og et forsøk på å oppgi kausal tillit gir invalid_input", async () => {
    const { c, experiment, decision } = await closedChain();
    const before = await total();
    expect(reason(await recorder.registerExperiment(c, { ...experimentInput({ idempotency_key: k("exp") }), notes: "fritekst" } as never))).toBe("invalid_input");
    expect(reason(await recorder.recordDecision(c, { ...decisionInput(undefined, undefined, { idempotency_key: k("dec") }), reasoning: "fordi" } as never))).toBe("invalid_input");
    expect(reason(await recorder.recordDecision(c, decisionInput(undefined, undefined, { idempotency_key: k("dec"), strategy_key: "Fri tekst med mellomrom" })))).toBe("invalid_input");
    expect(reason(await recorder.recordObservation(c, { ...observationInput(decision.id, experiment.id, "variant_b", { idempotency_key: k("obs") }), causal_confidence: "high" } as never))).toBe("invalid_input");
    expect(reason(await recorder.recordObservation(c, observationInput(decision.id, experiment.id, "variant_b", { idempotency_key: k("obs"), treatment: { n: 10, value: 11 } })))).toBe("invalid_input");
    expect(reason(await recorder.recordObservation(c, observationInput(decision.id, experiment.id, "variant_b", { idempotency_key: k("obs"), treatment: { n: 10, value: Number.NaN } })))).toBe("invalid_input");
    expect(reason(await recorder.recordObservation(c, observationInput(decision.id, undefined, undefined, { idempotency_key: k("obs"), method: "ab_test" })))).toBe("invalid_input");
    expect(reason(await recorder.registerExperiment(c, null as never))).toBe("invalid_input");
    expect(await total()).toBe(before);
  });

  it("en uttrygg kontekst (ugyldig tenant/person eller ukjent felt) gir invalid_input uten revisjon", async () => {
    const before = (await auditRows("outcome_ledger.write_denied")).length;
    expect(reason(await recorder.registerExperiment({ ...ctx(), extra: "x" } as never, experimentInput({ idempotency_key: k("exp") })))).toBe("invalid_input");
    expect(reason(await recorder.registerExperiment(ctx({ tenant_id: "a b" }), experimentInput({ idempotency_key: k("exp") })))).toBe("invalid_input");
    expect(reason(await recorder.registerExperiment(ctx({ person_id: "" }), experimentInput({ idempotency_key: k("exp") })))).toBe("invalid_input");
    expect(reason(await recorder.registerExperiment(undefined as never, experimentInput({ idempotency_key: k("exp") })))).toBe("invalid_input");
    expect((await auditRows("outcome_ledger.write_denied")).length).toBe(before);
  });

  it("avslagene er alltid en lukket årsak og bærer aldri databasetekst", async () => {
    const results = [
      await recorder.registerExperiment(ctx({ memory_space_id: "health" }), experimentInput({ idempotency_key: k("exp") })),
      await recorder.recordAction(ctx(), actionInput("odc_00000000000000000000000000000000", { idempotency_key: k("act") })),
      await recorder.advanceExperimentStatus(ctx(), { experiment_id: "oex_00000000000000000000000000000000", status: "running" })
    ];
    for (const r of results) {
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect((OUTCOME_REJECT_REASONS as readonly string[]).includes(r.reason)).toBe(true);
        expect(Object.keys(r).sort()).toEqual(["ok", "reason"]);
      }
    }
  });
});

describe("forelder- og designsjekk", () => {
  it("ukjent forelder gir parent_not_found, og en forelder i en annen tenant eller et annet rom finnes ikke", async () => {
    const { c, experiment, decision } = await closedChain();
    expect(reason(await recorder.recordDecision(c, decisionInput("oex_00000000000000000000000000000000", "variant_b", { idempotency_key: k("dec") })))).toBe("parent_not_found");
    expect(reason(await recorder.recordAction(c, actionInput("odc_00000000000000000000000000000000", { idempotency_key: k("act") })))).toBe("parent_not_found");
    expect(reason(await recorder.recordObservation(c, observationInput("odc_00000000000000000000000000000000", experiment.id, "variant_b", { idempotency_key: k("obs") })))).toBe("parent_not_found");
    // annen tenant: forelderen ligger i A, skrivingen kommer fra B
    const other = ctx({ tenant_id: TENANT_B, person_id: PERSON_B });
    expect(reason(await recorder.recordAction(other, actionInput(decision.id, { idempotency_key: k("act") })))).toBe("parent_not_found");
    expect(reason(await recorder.recordDecision(other, decisionInput(experiment.id, "variant_b", { idempotency_key: k("dec") })))).toBe("parent_not_found");
    // annet rom i samme tenant
    const project = ctx({ memory_space_id: "project" });
    expect(reason(await recorder.recordAction(project, actionInput(decision.id, { idempotency_key: k("act") })))).toBe("parent_not_found");
    expect(reason(await recorder.recordObservation(project, observationInput(decision.id, experiment.id, "variant_b", { idempotency_key: k("obs") })))).toBe("parent_not_found");
  });

  it("beslutningens arm må finnes i eksperimentet; observasjonen må bære beslutningens eksperiment og arm og en BEHANDLINGSarm", async () => {
    const { c, experiment, decision } = await closedChain();
    expect(reason(await recorder.recordDecision(c, decisionInput(experiment.id, "ukjent_arm", { idempotency_key: k("dec") })))).toBe("design_invalid");
    // observasjon uten eksperiment mot en beslutning som har et
    expect(reason(await recorder.recordObservation(c, observationInput(decision.id, undefined, undefined, { idempotency_key: k("obs"), method: "none" })))).toBe("design_invalid");
    // annen arm enn beslutningens
    const two = must(await recorder.registerExperiment(c, experimentInput({ idempotency_key: k("exp"), treatment_arm_keys: ["variant_b", "variant_c"], registered_at: TIMES.registered, status: "closed" }))).record;
    const dec2 = must(await recorder.recordDecision(c, decisionInput(two.id, "variant_b", { idempotency_key: k("dec") }))).record;
    expect(reason(await recorder.recordObservation(c, observationInput(dec2.id, two.id, "variant_c", { idempotency_key: k("obs") })))).toBe("design_invalid");
    // en observasjon av KONTROLLARMEN er ikke en behandlingsobservasjon
    const decControl = must(await recorder.recordDecision(c, decisionInput(two.id, "control", { idempotency_key: k("dec") }))).record;
    expect(reason(await recorder.recordObservation(c, observationInput(decControl.id, two.id, "control", { idempotency_key: k("obs") })))).toBe("design_invalid");
    // metoden må være eksperimentets
    expect(reason(await recorder.recordObservation(c, observationInput(dec2.id, two.id, "variant_b", { idempotency_key: k("obs"), method: "holdout" })))).toBe("design_invalid");
  });

  // R07 (testhull, koden var riktig): skrivestien avviser en observasjon når `decision.experiment_id !== i.experiment_id || decision.arm !== i.arm_key`. Databasen binder det samme (armen i triggeren OL003, eksperimentet i fremmednøkkelen), og et avvik i BARE ÉTT av de to felt var ikke testet:
  // da kunne `||` bli `&&` (eller en av sidene falle bort) uten at noe feilet, fordi databasen tok det. Koden skal avvise FØR en skriving forsøkes, med koden `design_invalid`. Armavviket gir den samme koden fra databasen (OL003), så der er det skriveforsøket som skiller; eksperimentavviket gir `parent_not_found` fra fremmednøkkelen.
  it("R07: riktig eksperiment men FEIL arm gir design_invalid fra koden: ingen rad, ingen skriveforsøk, revidert avslag", async () => {
    const c = ctx();
    const experiment = must(await recorder.registerExperiment(c, experimentInput({ idempotency_key: k("exp"), treatment_arm_keys: ["variant_b", "variant_c"], registered_at: TIMES.registered, status: "closed" }))).record;
    const onB = must(await recorder.recordDecision(c, decisionInput(experiment.id, "variant_b", { idempotency_key: k("dec") }))).record;
    const onControl = must(await recorder.recordDecision(c, decisionInput(experiment.id, "control", { idempotency_key: k("dec") }))).record;
    const insert = vi.mocked(store.insertObservation);
    // positiv kontroll: den riktige observasjonen når skrivestien (spionen er levende og fixturen er gyldig), så avslagene under skyldes armen
    insert.mockClear();
    must(await recorder.recordObservation(c, observationInput(onB.id, experiment.id, "variant_b", { idempotency_key: k("obs") })));
    expect(insert).toHaveBeenCalledTimes(1);
    insert.mockClear();
    const rowsBefore = await total();
    const deniedBefore = (await auditRows("outcome_ledger.write_denied")).length;
    // samme eksperiment i begge tilfeller; observasjonens arm er en ANNEN gyldig behandlingsarm enn beslutningens (b mot c), og en behandlingsarm mot en beslutning på kontrollarmen
    expect(reason(await recorder.recordObservation(c, observationInput(onB.id, experiment.id, "variant_c", { idempotency_key: k("obs") })))).toBe("design_invalid");
    expect(reason(await recorder.recordObservation(c, observationInput(onControl.id, experiment.id, "variant_b", { idempotency_key: k("obs") })))).toBe("design_invalid");
    expect(insert, "koden skal avvise før noe forsøkes skrevet").not.toHaveBeenCalled();
    expect(await total()).toBe(rowsBefore);
    const denied = (await auditRows("outcome_ledger.write_denied")).slice(deniedBefore);
    expect(denied.map((r) => [r.action, r.reason])).toEqual([["record_observation", "design_invalid"], ["record_observation", "design_invalid"]]);
  });

  it("R07: riktig arm men FEIL eksperiment-id gir design_invalid fra koden (ikke parent_not_found fra fremmednøkkelen): ingen rad, ingen skriveforsøk; arm uten eksperiment-id (og omvendt) stoppes allerede av zod som invalid_input", async () => {
    const c = ctx();
    // to like eksperimenter (samme arm, metode, primærmetrikk og vindu, hver sin id): ingen annen sjekk i skrivestien kan avvise observasjonen, bare likheten mellom beslutningens og observasjonens eksperiment
    const first = must(await recorder.registerExperiment(c, experimentInput({ idempotency_key: k("exp"), registered_at: TIMES.registered, status: "closed" }))).record;
    const second = must(await recorder.registerExperiment(c, experimentInput({ idempotency_key: k("exp"), registered_at: TIMES.registered, status: "closed" }))).record;
    expect(second.id).not.toBe(first.id);
    const decision = must(await recorder.recordDecision(c, decisionInput(first.id, "variant_b", { idempotency_key: k("dec") }))).record;
    const insert = vi.mocked(store.insertObservation);
    // positiv kontroll: den samme observasjonen mot beslutningens eget eksperiment lykkes
    insert.mockClear();
    must(await recorder.recordObservation(c, observationInput(decision.id, first.id, "variant_b", { idempotency_key: k("obs") })));
    expect(insert).toHaveBeenCalledTimes(1);
    insert.mockClear();
    const rowsBefore = await total();
    const deniedBefore = (await auditRows("outcome_ledger.write_denied")).length;
    // riktig arm, men det ANDRE eksperimentet (som også har armen): koden avviser med design_invalid
    expect(reason(await recorder.recordObservation(c, observationInput(decision.id, second.id, "variant_b", { idempotency_key: k("obs") })))).toBe("design_invalid");
    expect(insert, "koden skal avvise før noe forsøkes skrevet").not.toHaveBeenCalled();
    expect(await total()).toBe(rowsBefore);
    const denied = (await auditRows("outcome_ledger.write_denied")).slice(deniedBefore);
    expect(denied.map((r) => [r.action, r.reason])).toEqual([["record_observation", "design_invalid"]]);
    // «manglende» eksperiment-id med riktig arm (og eksperiment-id uten arm) er ingen form skrivestien ser: zod krever begge eller ingen, og avviser det før kodens vakt
    const armOnly = { ...observationInput(decision.id, undefined, undefined, { idempotency_key: k("obs"), method: "none" }), arm_key: "variant_b" };
    const experimentOnly = { ...observationInput(decision.id, undefined, undefined, { idempotency_key: k("obs"), method: "none" }), experiment_id: first.id };
    expect(reason(await recorder.recordObservation(c, armOnly))).toBe("invalid_input");
    expect(reason(await recorder.recordObservation(c, experimentOnly))).toBe("invalid_input");
    expect(insert).not.toHaveBeenCalled();
    expect(await total()).toBe(rowsBefore);
  });

  it("supersedes må peke på en observasjon i SAMME beslutning", async () => {
    const { c, experiment, decision } = await closedChain();
    const first = must(await recorder.recordObservation(c, observationInput(decision.id, experiment.id, "variant_b", { idempotency_key: k("obs") }))).record;
    const second = must(await recorder.recordObservation(c, observationInput(decision.id, experiment.id, "variant_b", { idempotency_key: k("obs"), supersedes: first.id, treatment: { n: 1000, value: 121 } }))).record;
    expect(second.supersedes).toBe(first.id);
    // en annen beslutning kan ikke erstatte denne observasjonen
    const other = await closedChain();
    expect(reason(await recorder.recordObservation(other.c, observationInput(other.decision.id, other.experiment.id, "variant_b", { idempotency_key: k("obs"), supersedes: first.id })))).toBe("parent_not_found");
    expect(reason(await recorder.recordObservation(c, observationInput(decision.id, experiment.id, "variant_b", { idempotency_key: k("obs"), supersedes: "oob_00000000000000000000000000000000" })))).toBe("parent_not_found");
  });

  it("supersedes er en NY MÅLING av det samme (F-A7/L2, probe T7/P15): annen metrikk, annet målevindu (start), annen målekilde-type eller annen skriver gir design_invalid og skriver ingenting; tall, vindusslutt, kilde-id og utfallstilstand kan endres", async () => {
    await seedTenants(db.adminPool, [{ tenant_id: TENANT_A, person_id: "ev11-person-a2" }]);
    // uten eksperiment (kontrollperiode) er metrikken fri, så det er denne regelen (og bare den) som holder en erstatning til samme måling
    const c = ctx();
    const decision = must(await recorder.recordDecision(c, decisionInput(undefined, undefined, { idempotency_key: k("dec") }))).record;
    const measure = (over: Partial<OutcomeObservationInput> = {}): OutcomeObservationInput =>
      observationInput(decision.id, undefined, undefined, { idempotency_key: k("obs"), method: "control_period", metric_key: "sales", outcome_state: "FAILED", ...over });
    const first = must(await recorder.recordObservation(c, measure())).record;
    const before = await total();
    expect(reason(await recorder.recordObservation(c, measure({ supersedes: first.id, metric_key: "visits" })))).toBe("design_invalid");
    expect(reason(await recorder.recordObservation(c, measure({ supersedes: first.id, metric_kind: "mean", treatment: { n: 1000, value: 5, spread: 2 }, control: { n: 1000, value: 4, spread: 2 } })))).toBe("design_invalid");
    expect(reason(await recorder.recordObservation(c, measure({ supersedes: first.id, window_start: "2026-03-03T00:00:00.000Z" })))).toBe("design_invalid");
    expect(reason(await recorder.recordObservation(c, measure({ supersedes: first.id, measurement_source_kind: "other_system" })))).toBe("design_invalid");
    expect(reason(await recorder.recordObservation(ctx({ person_id: "ev11-person-a2" }), measure({ supersedes: first.id })))).toBe("design_invalid");
    expect(await total()).toBe(before);
    // en NY måling av det samme (andre tall, kortere vindusslutt, ny kilde-id, annen utfallstilstand) er en gyldig erstatning
    const fresh = must(await recorder.recordObservation(c, measure({ supersedes: first.id, treatment: { n: 1000, value: 130 }, window_end: "2026-03-08T00:00:00.000Z", measurement_source_id: "outcome-2", outcome_state: "SUCCESS" }))).record;
    expect(fresh.supersedes).toBe(first.id);
    expect(await total()).toBe(before + 1);
  });

  it("registered_at kan bare oppgis av vekst-projektoren, og aldri i fremtiden", async () => {
    const owner = ctx({ source: "owner_confirmed_entry" });
    expect(reason(await ownerRecorder.registerExperiment(owner, experimentInput({ idempotency_key: k("exp"), registered_at: TIMES.registered })))).toBe("invalid_input");
    const projector = must(await recorder.registerExperiment(ctx(), experimentInput({ idempotency_key: k("exp"), registered_at: TIMES.registered }))).record;
    expect(projector.registered_at).toBe("2026-03-01T12:00:00.000000Z");
    expect(reason(await recorder.registerExperiment(ctx(), experimentInput({ idempotency_key: k("exp"), registered_at: "2999-01-01T00:00:00.000Z" })))).toBe("design_invalid");
    const dbClock = must(await ownerRecorder.registerExperiment(owner, experimentInput({ idempotency_key: k("exp") }))).record;
    expect(Date.parse(dbClock.registered_at)).toBeLessThanOrEqual(Date.parse(dbClock.recorded_at));
    expect(Date.parse(dbClock.registered_at)).toBeGreaterThan(Date.parse("2026-12-01T00:00:00.000Z"));
  });

  it("registered_at og decided_at har et gulv også på skrivestien (F-A5, probe P13): år 2000 gir invalid_input (zod-gulvet), 4017 døgn bakover gir design_invalid (databasens gulv), 4015 døgn bakover lagres", async () => {
    const ago = (days: number): string => new Date(Date.now() - days * 86_400_000).toISOString();
    const before = await total();
    for (const [label, value, expected] of [["år 2000", "2000-01-01T00:00:00.000Z", "invalid_input"], ["ett millisekund før zod-gulvet", "2014-12-31T23:59:59.999Z", "invalid_input"], ["4017 døgn bakover", ago(4017), "design_invalid"]] as const) {
      expect(reason(await recorder.registerExperiment(ctx(), experimentInput({ idempotency_key: k("exp"), registered_at: value, status: "closed" }))), `registered_at ${label}`).toBe(expected);
      expect(reason(await recorder.recordDecision(ctx(), decisionInput(undefined, undefined, { idempotency_key: k("dec"), decided_at: value }))), `decided_at ${label}`).toBe(expected);
    }
    expect(await total()).toBe(before);
    const old = must(await recorder.registerExperiment(ctx(), experimentInput({ idempotency_key: k("exp"), registered_at: ago(4015), status: "closed" }))).record;
    expect(Date.parse(old.registered_at)).toBeLessThan(Date.parse(ago(4000)));
    must(await recorder.recordDecision(ctx(), decisionInput(undefined, undefined, { idempotency_key: k("dec"), decided_at: ago(4015) })));
  });

  it("holdout holder tilbake et mindretall på skrivestien (F-A5, probe P16): kontrollandel over 5000 gir invalid_input og ingen rad; 5000 og lavere registreres; ab_test og control_period er uberørt", async () => {
    const before = await total();
    for (const share of [5001, 9999]) expect(reason(await recorder.registerExperiment(ctx(), experimentInput({ idempotency_key: k("exp"), method: "holdout", control_share_bp: share }))), `holdout ${share}`).toBe("invalid_input");
    expect(await total()).toBe(before);
    for (const share of [1, 2500, 5000]) expect(must(await recorder.registerExperiment(ctx(), experimentInput({ idempotency_key: k("exp"), method: "holdout", control_share_bp: share }))).record.control_share_bp, `holdout ${share}`).toBe(share);
    for (const [method, share] of [["ab_test", 1], ["ab_test", 9999], ["control_period", 9999]] as const) expect(must(await recorder.registerExperiment(ctx(), experimentInput({ idempotency_key: k("exp"), method, control_share_bp: share }))).record.control_share_bp, `${method} ${share}`).toBe(share);
  });

  it("en beslutning kan ikke være datert mer enn fem minutter frem i tid", async () => {
    expect(reason(await recorder.recordDecision(ctx(), decisionInput(undefined, undefined, { idempotency_key: k("dec"), decided_at: "2999-01-01T00:00:00.000Z" })))).toBe("design_invalid");
    must(await recorder.recordDecision(ctx(), decisionInput(undefined, undefined, { idempotency_key: k("dec") })));
  });

  it("beslutning og observasjon bindes til eksperimentets forhåndsregistrerte primærmetrikk (F-A3): en annen nøkkel eller et annet slag gir design_invalid og ingen rad; primærmetrikken og en ukontrollert observasjon uten eksperiment er uendret", async () => {
    const { c, experiment, decision } = await closedChain();
    const before = await total();
    const other: ReadonlyArray<readonly [string, Parameters<typeof observationInput>[3]]> = [
      ["annen nøkkel og annet slag", { metric_key: "revenue_per_visit", metric_kind: "mean", treatment: { n: 1000, value: 10, spread: 1 }, control: { n: 1000, value: 5, spread: 1 } }],
      ["samme nøkkel, annet slag", { metric_kind: "mean", treatment: { n: 1000, value: 10, spread: 1 }, control: { n: 1000, value: 5, spread: 1 } }],
      ["annen nøkkel, samme slag", { metric_key: "bounce_rate" }],
      ["ukjent nøkkel", { metric_key: "something_else_entirely" }]
    ];
    for (const [label, over] of other) expect(reason(await recorder.recordObservation(c, observationInput(decision.id, experiment.id, "variant_b", { idempotency_key: k("obs"), ...over }))), label).toBe("design_invalid");
    expect(reason(await recorder.recordDecision(c, decisionInput(experiment.id, "control", { idempotency_key: k("dec"), expected_metric_key: "something_else_entirely" })))).toBe("design_invalid");
    expect(await total()).toBe(before);
    must(await recorder.recordDecision(c, decisionInput(experiment.id, "control", { idempotency_key: k("dec"), expected_metric_key: "ctr" })));
    must(await recorder.recordObservation(c, observationInput(decision.id, experiment.id, "variant_b", { idempotency_key: k("obs") })));
    // uten eksperiment finnes ingen forhåndsregistrert metrikk å binde til
    const plain = must(await recorder.recordDecision(c, decisionInput(undefined, undefined, { idempotency_key: k("dec"), expected_metric_key: "revenue_per_visit" }))).record;
    must(await recorder.recordObservation(c, observationInput(plain.id, undefined, undefined, { idempotency_key: k("obs"), method: "none", metric_key: "revenue_per_visit", metric_kind: "mean", treatment: { n: 50, value: 3, spread: 1 }, control: undefined })));
  });

  it("utvalgsgulvet (30 per arm) gjelder på skrivestien: 1, 2, 3 og 29 gir invalid_input og ingen rad; 30 og et høyere krav registreres (F-A1)", async () => {
    const before = await total();
    for (const bad of [1, 2, 3, 29]) expect(reason(await recorder.registerExperiment(ctx(), experimentInput({ idempotency_key: k("exp"), min_sample_per_arm: bad }))), String(bad)).toBe("invalid_input");
    expect(await total()).toBe(before);
    for (const ok of [30, 31, 5000]) expect(must(await recorder.registerExperiment(ctx(), experimentInput({ idempotency_key: k("exp"), min_sample_per_arm: ok }))).record.min_sample_per_arm, String(ok)).toBe(ok);
  });

  it("designvakten (validateDesign) er en ekte port på skrivestien: kalt én gang per NY registrering med eksperimentets id og designet, aldri for en gjentakelse; en avvisning gir design_invalid og ingen rad (F-A1)", async () => {
    const c = ctx();
    const guard = vi.mocked(validateDesign);
    guard.mockClear();
    const input = experimentInput({ idempotency_key: k("exp") });
    const first = must(await recorder.registerExperiment(c, input)).record;
    expect(guard).toHaveBeenCalledTimes(1);
    expect(guard.mock.calls[0]?.[0]).toMatchObject({
      experiment_id: first.id,
      method: input.method,
      control_arm_key: input.control_arm_key,
      treatment_arm_keys: input.treatment_arm_keys,
      control_share_bp: input.control_share_bp,
      min_sample_per_arm: input.min_sample_per_arm,
      window_start: input.window_start,
      window_end: input.window_end
    });
    expect(typeof guard.mock.calls[0]?.[0]?.registered_at).toBe("string");
    expect(must(await recorder.registerExperiment(c, input)).replayed).toBe(true);
    expect(guard).toHaveBeenCalledTimes(1);
    const before = await total();
    guard.mockReturnValueOnce({ ok: false, problems: ["no_treatment_arm"], preregistered: false });
    expect(reason(await recorder.registerExperiment(c, experimentInput({ idempotency_key: k("exp") })))).toBe("design_invalid");
    expect(await total()).toBe(before);
  });
});

describe("kausal tillit utledes av skriveren", () => {
  const confidenceOf = async (over: Parameters<typeof observationInput>[3]): Promise<string> => {
    const { c, experiment, decision } = await closedChain();
    return must(await recorder.recordObservation(c, observationInput(decision.id, experiment.id, "variant_b", { idempotency_key: k("obs"), ...over }))).record.causal_confidence;
  };

  it("deterministisk, lukket, forhåndsregistrert, nok utvalg = high; konfundere = medium; eierbekreftet/degradert/lite utvalg = low", async () => {
    expect(await confidenceOf({})).toBe("high");
    expect(await confidenceOf({ confounders: ["seasonality"] })).toBe("medium");
    expect(await confidenceOf({ source_trust: "owner_confirmed", verifier_kind: "owner" })).toBe("low");
    expect(await confidenceOf({ data_quality: "degraded" })).toBe("low");
    expect(await confidenceOf({ treatment: { n: 50, value: 10 }, control: { n: 50, value: 5 } })).toBe("low");
  });

  it("uten kontrollert metode er tilliten aldri over low (none uten eksperiment; control_period)", async () => {
    const { c } = await closedChain();
    const dec = must(await recorder.recordDecision(c, decisionInput(undefined, undefined, { idempotency_key: k("dec") }))).record;
    const none = must(await recorder.recordObservation(c, observationInput(dec.id, undefined, undefined, { idempotency_key: k("obs"), method: "none" }))).record;
    expect(none.causal_confidence).toBe("none");
    const cp = must(await recorder.recordObservation(c, observationInput(dec.id, undefined, undefined, { idempotency_key: k("obs"), method: "control_period" }))).record;
    expect(cp.causal_confidence).toBe("low");
  });

  it("et ikke-forhåndsregistrert eksperiment (registrert etter vindusstart) gir low", async () => {
    const c = ctx();
    const late = must(await recorder.registerExperiment(c, experimentInput({ idempotency_key: k("exp"), window_start: "2026-03-02T00:00:00.000Z", window_end: "2026-03-09T00:00:00.000Z", registered_at: "2026-03-03T00:00:00.000Z", status: "closed" }))).record;
    const dec = must(await recorder.recordDecision(c, decisionInput(late.id, "variant_b", { idempotency_key: k("dec") }))).record;
    const obs = must(await recorder.recordObservation(c, observationInput(dec.id, late.id, "variant_b", { idempotency_key: k("obs") }))).record;
    expect(obs.causal_confidence).toBe("low");
  });

  it("tilliten er et skrivetids-øyeblikksbilde av «lukket» (F-A4): skrevet mot et løpende eksperiment er den medium, og etter lukkingen er den high", async () => {
    const c = ctx();
    const e = must(await recorder.registerExperiment(c, experimentInput({ idempotency_key: k("exp"), registered_at: TIMES.registered, status: "running" }))).record;
    const dec = must(await recorder.recordDecision(c, decisionInput(e.id, "variant_b", { idempotency_key: k("dec") }))).record;
    expect(must(await recorder.recordObservation(c, observationInput(dec.id, e.id, "variant_b", { idempotency_key: k("obs") }))).record.causal_confidence).toBe("medium");
    must(await recorder.advanceExperimentStatus(c, { experiment_id: e.id, status: "closed" }));
    expect(must(await recorder.recordObservation(c, observationInput(dec.id, e.id, "variant_b", { idempotency_key: k("obs") }))).record.causal_confidence).toBe("high");
  });

  it("status closed ved registrering kan bare gis av vekst-projektoren (F-A4): en annen kilde registrerer som registered og går via statusmaskinen; alle andre statuser er uendret", async () => {
    const owner = ctx({ source: "owner_confirmed_entry" });
    const before = await total();
    expect(reason(await ownerRecorder.registerExperiment(owner, experimentInput({ idempotency_key: k("exp"), status: "closed" })))).toBe("source_not_allowed");
    expect(await total()).toBe(before);
    expect((await auditRows("outcome_ledger.write_denied")).some((r) => r.reason === "source_not_allowed" && r.action === "register_experiment")).toBe(true);
    for (const status of ["registered", "running", "aborted"] as const) expect(must(await ownerRecorder.registerExperiment(owner, experimentInput({ idempotency_key: k("exp"), status }))).record.status, status).toBe(status);
    // eierens vei til closed er statusmaskinen: registered -> running -> closed
    const viaMachine = must(await ownerRecorder.registerExperiment(owner, experimentInput({ idempotency_key: k("exp") }))).record;
    must(await ownerRecorder.advanceExperimentStatus(owner, { experiment_id: viaMachine.id, status: "running" }));
    expect(must(await ownerRecorder.advanceExperimentStatus(owner, { experiment_id: viaMachine.id, status: "closed" })).record.status).toBe("closed");
    // projektoren kan fortsatt føre et allerede avsluttet eksperiment som lukket
    expect(must(await recorder.registerExperiment(ctx(), experimentInput({ idempotency_key: k("exp"), status: "closed", registered_at: TIMES.registered }))).record.status).toBe("closed");
  });
});

describe("kilden er bundet til skriveren, og maskinavgjort tillit er bare vekst-projektorens (F-A5)", () => {
  it("kallerens ctx.source må være instansens: den projektorbundne skriveren avviser eierkilden og omvendt, for alle fem operasjoner, uten rader og med revidert avslag", async () => {
    const { experiment, decision } = await closedChain();
    const owned = await ownerChain();
    const before = await total();
    const denied = (await auditRows("outcome_ledger.write_denied")).length;
    const asOwner = ctx({ source: "owner_confirmed_entry" });
    const asProjector = ctx();
    const attempts: ReadonlyArray<readonly [string, () => Promise<OutcomeWriteResult<unknown>>]> = [
      ["register: projektorskriver, eierkilde", () => recorder.registerExperiment(asOwner, experimentInput({ idempotency_key: k("exp") }))],
      ["advance: projektorskriver, eierkilde", () => recorder.advanceExperimentStatus(asOwner, { experiment_id: experiment.id, status: "running" })],
      ["decision: projektorskriver, eierkilde", () => recorder.recordDecision(asOwner, decisionInput(undefined, undefined, { idempotency_key: k("dec") }))],
      ["action: projektorskriver, eierkilde", () => recorder.recordAction(asOwner, actionInput(decision.id, { idempotency_key: k("act") }))],
      ["observation: projektorskriver, eierkilde", () => recorder.recordObservation(asOwner, observationInput(decision.id, experiment.id, "variant_b", { idempotency_key: k("obs") }))],
      ["register med registered_at: eierskriver, projektorkilde", () => ownerRecorder.registerExperiment(asProjector, experimentInput({ idempotency_key: k("exp"), registered_at: TIMES.registered }))],
      ["register closed: eierskriver, projektorkilde", () => ownerRecorder.registerExperiment(asProjector, experimentInput({ idempotency_key: k("exp"), registered_at: TIMES.registered, status: "closed" }))],
      ["advance: eierskriver, projektorkilde", () => ownerRecorder.advanceExperimentStatus(asProjector, { experiment_id: owned.experiment.id, status: "running" })],
      ["decision: eierskriver, projektorkilde", () => ownerRecorder.recordDecision(asProjector, decisionInput(undefined, undefined, { idempotency_key: k("dec") }))],
      ["action: eierskriver, projektorkilde", () => ownerRecorder.recordAction(asProjector, actionInput(owned.decision.id, { idempotency_key: k("act") }))],
      ["observation (maskinavgjort): eierskriver, projektorkilde", () => ownerRecorder.recordObservation(asProjector, observationInput(owned.decision.id, owned.experiment.id, "variant_b", { idempotency_key: k("obs") }))]
    ];
    for (const [label, attempt] of attempts) expect(reason(await attempt()), label).toBe("source_not_allowed");
    expect(await total()).toBe(before);
    const rows = await auditRows("outcome_ledger.write_denied");
    expect(rows.length).toBe(denied + attempts.length);
    expect(rows.slice(denied).every((r) => r.reason === "source_not_allowed")).toBe(true);
  });

  it("konstruktøren krever en kjent kilde: ingen, tomt objekt, ukjent kilde, tom streng og feil type stopper ved oppstart (aldri en skriver som godtar alt)", () => {
    const bad: ReadonlyArray<readonly [string, unknown]> = [
      ["ingen valg", undefined],
      ["tomt objekt", {}],
      ["ukjent kilde", { source: "model_gateway" }],
      ["tom streng", { source: "" }],
      ["feil type", { source: 5 }],
      ["null", { source: null }],
      ["nesten riktig", { source: "growth-experiment-projector" }]
    ];
    for (const [label, options] of bad) expect(() => new OutcomeRecorder(db.appPool, options as never), label).toThrow(RangeError);
    expect(() => new OutcomeRecorder(db.appPool, undefined as never)).toThrow("outcome_recorder_source_invalid");
    for (const source of OUTCOME_WRITE_SOURCES) expect(() => new OutcomeRecorder(db.appPool, { source }), source).not.toThrow();
  });

  it("eierens inngang skriver bare eierbekreftet tillit med eier som verifikator: deterministic/rule, deterministic/owner og owner_confirmed/rule gir source_not_allowed uten rad; owner_confirmed/owner lagres med tillit low", async () => {
    const { c, experiment, decision } = await ownerChain();
    const before = await total();
    const combos = [["deterministic", "rule"], ["deterministic", "owner"], ["owner_confirmed", "rule"]] as const;
    for (const [trust, verifier] of combos) {
      expect(reason(await ownerRecorder.recordObservation(c, observationInput(decision.id, experiment.id, "variant_b", { idempotency_key: k("obs"), source_trust: trust, verifier_kind: verifier }))), `${trust}/${verifier}`).toBe("source_not_allowed");
    }
    expect(await total()).toBe(before);
    expect((await auditRows("outcome_ledger.write_denied")).some((r) => r.reason === "source_not_allowed" && r.action === "record_observation" && r.person_id === PERSON_A)).toBe(true);
    const stored = must(await ownerRecorder.recordObservation(c, observationInput(decision.id, experiment.id, "variant_b", { idempotency_key: k("obs"), source_trust: "owner_confirmed", verifier_kind: "owner" }))).record;
    expect(stored).toMatchObject({ source: "owner_confirmed_entry", source_trust: "owner_confirmed", verifier_kind: "owner", causal_confidence: "low" });
    // uten eksperiment (ukontrollert) gjelder samme binding
    const plain = must(await ownerRecorder.recordDecision(c, decisionInput(undefined, undefined, { idempotency_key: k("dec") }))).record;
    expect(reason(await ownerRecorder.recordObservation(c, observationInput(plain.id, undefined, undefined, { idempotency_key: k("obs"), method: "none" })))).toBe("source_not_allowed");
    expect(must(await ownerRecorder.recordObservation(c, observationInput(plain.id, undefined, undefined, { idempotency_key: k("obs"), method: "none", source_trust: "owner_confirmed", verifier_kind: "owner" }))).record.causal_confidence).toBe("none");
  });

  it("vekst-projektorens skriver kan fortsatt skrive maskinavgjort og eierbekreftet tillit (uendret kapabilitet): deterministic/rule gir high; owner_confirmed gir low uansett verifikator", async () => {
    const { c, experiment, decision } = await closedChain();
    const write = async (over: Parameters<typeof observationInput>[3]) => must(await recorder.recordObservation(c, observationInput(decision.id, experiment.id, "variant_b", { idempotency_key: k("obs"), ...over }))).record;
    expect(await write({})).toMatchObject({ source_trust: "deterministic", verifier_kind: "rule", causal_confidence: "high" });
    expect(await write({ source_trust: "owner_confirmed", verifier_kind: "owner" })).toMatchObject({ source_trust: "owner_confirmed", verifier_kind: "owner", causal_confidence: "low" });
    expect(await write({ source_trust: "owner_confirmed", verifier_kind: "rule" })).toMatchObject({ source_trust: "owner_confirmed", verifier_kind: "rule", causal_confidence: "low" });
  });
});

describe("eksperimentets status går bare fremover", () => {
  it("registered -> running -> closed; tilbake, til samme, og closed -> aborted avvises; gjentakelse er ok", async () => {
    const c = ctx();
    const e = must(await recorder.registerExperiment(c, experimentInput({ idempotency_key: k("exp") }))).record;
    expect(e.status_changed_at).toBeNull();
    const running = must(await recorder.advanceExperimentStatus(c, { experiment_id: e.id, status: "running" }));
    expect(running).toMatchObject({ replayed: false });
    expect(running.record.status).toBe("running");
    expect(running.record.status_changed_at).not.toBeNull();
    expect(must(await recorder.advanceExperimentStatus(c, { experiment_id: e.id, status: "running" })).replayed).toBe(true);
    expect(reason(await recorder.advanceExperimentStatus(c, { experiment_id: e.id, status: "registered" }))).toBe("status_transition_invalid");
    expect(must(await recorder.advanceExperimentStatus(c, { experiment_id: e.id, status: "closed" })).record.status).toBe("closed");
    expect(reason(await recorder.advanceExperimentStatus(c, { experiment_id: e.id, status: "aborted" }))).toBe("status_transition_invalid");
    expect(reason(await recorder.advanceExperimentStatus(c, { experiment_id: e.id, status: "running" }))).toBe("status_transition_invalid");
  });

  it("registered -> aborted er tillatt; en ukjent eller fremmed eksperiment-id gir parent_not_found", async () => {
    const c = ctx();
    const e = must(await recorder.registerExperiment(c, experimentInput({ idempotency_key: k("exp") }))).record;
    expect(must(await recorder.advanceExperimentStatus(c, { experiment_id: e.id, status: "aborted" })).record.status).toBe("aborted");
    expect(reason(await recorder.advanceExperimentStatus(ctx({ tenant_id: TENANT_B, person_id: PERSON_B }), { experiment_id: e.id, status: "running" }))).toBe("parent_not_found");
    expect(reason(await recorder.advanceExperimentStatus(ctx({ memory_space_id: "project" }), { experiment_id: e.id, status: "running" }))).toBe("parent_not_found");
  });

  it("revisjonen bærer fra- og til-status og ingenting annet", async () => {
    const c = ctx();
    const e = must(await recorder.registerExperiment(c, experimentInput({ idempotency_key: k("exp") }))).record;
    await recorder.advanceExperimentStatus(c, { experiment_id: e.id, status: "running" });
    const rows = await auditRows("outcome_ledger.recorded");
    const last = rows[rows.length - 1];
    expect(last?.action).toBe("advance_experiment_status");
    expect(last?.payload).toMatchObject({ kind: "experiment", id: e.id, from_status: "registered", status: "running" });
  });
});
