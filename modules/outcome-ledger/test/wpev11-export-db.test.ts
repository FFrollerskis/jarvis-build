import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OUTCOME_EXPORT_KIND, OUTCOME_EXPORT_MAX_ROWS, OutcomeLedgerExportSchema, type OutcomeReadScope, type OutcomeWriteResult } from "@jarvis/contracts";
import { exportOutcomeLedger } from "../src/index.ts";
import { OutcomeRecorder } from "../src/writer.ts";
import { adminCount, seedTenants, startLedgerDb, type LedgerDb } from "./support/db.ts";
import { PERSON_A, PERSON_B, TENANT_A, TENANT_B, TIMES, actionInput, ctx, decisionInput, experimentInput, observationInput } from "./support/fixtures.ts";

/**
 * WP-EV11 punkt 6 (b): eierens innsyn. Eksporten gir ALLE lagrede rader for ETT (tenant, rom), uten påstander, uten andres rader, med revisjon (kun tellinger), fail-closed mot hemmeligheter og med `truncated: true` ved taket.
 */

let db: LedgerDb;
let recorder: OutcomeRecorder;
let n = 0;
const k = (prefix: string): string => `${prefix}-${(n += 1)}`;
const must = <T>(result: OutcomeWriteResult<T>): T => {
  if (!result.ok) throw new Error(`forventet ok, fikk ${result.reason}`);
  return result.record;
};
const scope = (tenant: string, space: OutcomeReadScope["memory_space_id"]): OutcomeReadScope => ({ tenant_id: tenant, memory_space_id: space });

async function seedChain(tenant: string, person: string, space: OutcomeReadScope["memory_space_id"]): Promise<{ ids: string[] }> {
  const c = ctx({ tenant_id: tenant, person_id: person, memory_space_id: space });
  const e = must(await recorder.registerExperiment(c, experimentInput({ idempotency_key: k("x-exp"), registered_at: TIMES.registered, status: "closed" })));
  const d = must(await recorder.recordDecision(c, decisionInput(e.id, "variant_b", { idempotency_key: k("x-dec") })));
  const a = must(await recorder.recordAction(c, actionInput(d.id, { idempotency_key: k("x-act") })));
  const o = must(await recorder.recordObservation(c, observationInput(d.id, e.id, "variant_b", { idempotency_key: k("x-obs") })));
  return { ids: [e.id, d.id, a.id, o.id] };
}

beforeAll(async () => {
  db = await startLedgerDb("ev11-export");
  await seedTenants(db.adminPool, [{ tenant_id: TENANT_A, person_id: PERSON_A }, { tenant_id: TENANT_B, person_id: PERSON_B }]);
  recorder = new OutcomeRecorder(db.appPool, { source: "growth_experiment_projector" });
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

describe("eksport for eieren", () => {
  it("gir alle lagrede rader for ETT (tenant, rom) og ingen andres, uten påstander", async () => {
    const mine = await seedChain(TENANT_A, PERSON_A, "business");
    await seedChain(TENANT_A, PERSON_A, "business");
    const otherSpace = await seedChain(TENANT_A, PERSON_A, "project");
    const otherTenant = await seedChain(TENANT_B, PERSON_B, "business");
    const out = await exportOutcomeLedger(db.appPool, scope(TENANT_A, "business"), { person_id: PERSON_A, session_id: "session-export-1" });
    expect(OutcomeLedgerExportSchema.safeParse(out).success).toBe(true);
    expect(out).toMatchObject({ kind: OUTCOME_EXPORT_KIND, contract_version: 1, tenant_id: TENANT_A, memory_space_id: "business", truncated: false });
    expect(out.experiments).toHaveLength(2);
    expect(out.decisions).toHaveLength(2);
    expect(out.actions).toHaveLength(2);
    expect(out.observations).toHaveLength(2);
    const exported = new Set([...out.experiments, ...out.decisions, ...out.actions, ...out.observations].map((r) => r.id));
    for (const id of mine.ids) expect(exported.has(id)).toBe(true);
    for (const id of [...otherSpace.ids, ...otherTenant.ids]) expect(exported.has(id)).toBe(false);
    for (const row of [...out.experiments, ...out.decisions, ...out.actions, ...out.observations]) expect(row).toMatchObject({ tenant_id: TENANT_A, memory_space_id: "business" });
    // ingen påstand, ingen vurdering: påstanden er ikke lagret
    expect(JSON.stringify(out)).not.toMatch(/"claim"|"assessment"|improved|worsened|trust_signal/);
    // observasjonen bærer det som ble lagret, inkludert kausal tillit som øyeblikksbilde
    expect(out.observations[0]).toMatchObject({ causal_confidence: "high", source_trust: "deterministic", method: "ab_test" });
  });

  it("eksporten revideres med kun tellinger, person og økt", async () => {
    await exportOutcomeLedger(db.appPool, scope(TENANT_A, "project"), { person_id: PERSON_A, session_id: "session-export-2" });
    const r = await db.adminPool.query("SELECT decision, action, capability_class, person_id, session_id, payload FROM audit_events WHERE tenant_id = $1 AND type = 'outcome_ledger.exported' ORDER BY audit_id DESC LIMIT 1", [TENANT_A]);
    expect(r.rows[0]).toMatchObject({ decision: "allowed", action: "export", capability_class: "A", person_id: PERSON_A, session_id: "session-export-2" });
    expect(r.rows[0]?.payload).toEqual({ memory_space_id: "project", experiments: 1, decisions: 1, actions: 1, observations: 1, truncated: false });
  });

  it("et tomt rom gir en gyldig tom eksport; en annen tenant får aldri tenant A sine rader", async () => {
    const empty = await exportOutcomeLedger(db.appPool, scope(TENANT_A, "home"), { person_id: PERSON_A });
    expect(empty).toMatchObject({ experiments: [], decisions: [], actions: [], observations: [], truncated: false });
    const b = await exportOutcomeLedger(db.appPool, scope(TENANT_B, "business"), { person_id: PERSON_B });
    expect(b.experiments).toHaveLength(1);
    expect(b.experiments.every((e) => e.tenant_id === TENANT_B)).toBe(true);
  });

  it("health/guest gir space_not_learnable, ugyldig scope og ugyldig tak gir invalid_input, og ingenting revideres som eksportert", async () => {
    const before = await adminCount(db.adminPool, "audit_events", "type = 'outcome_ledger.exported'");
    for (const space of ["health", "guest"]) await expect(exportOutcomeLedger(db.appPool, { tenant_id: TENANT_A, memory_space_id: space } as never, { person_id: PERSON_A })).rejects.toMatchObject({ reason: "space_not_learnable" });
    for (const bad of [{ tenant_id: TENANT_A, memory_space_id: ["business"] }, { tenant_id: TENANT_A }, { tenant_id: TENANT_A, memory_space_id: "business", all: true }, null]) {
      await expect(exportOutcomeLedger(db.appPool, bad as never, { person_id: PERSON_A })).rejects.toMatchObject({ reason: "invalid_input" });
    }
    for (const max_rows of [0, -1, 1.5, OUTCOME_EXPORT_MAX_ROWS + 1, Number.NaN]) {
      await expect(exportOutcomeLedger(db.appPool, scope(TENANT_A, "business"), { person_id: PERSON_A }, { max_rows })).rejects.toMatchObject({ reason: "invalid_input" });
    }
    expect(await adminCount(db.adminPool, "audit_events", "type = 'outcome_ledger.exported'")).toBe(before);
  });

  it("taket gir truncated: true og nøyaktig taket antall rader (aldri en stille avkorting)", async () => {
    const c = ctx({ memory_space_id: "personal" });
    for (let i = 0; i < 5; i += 1) must(await recorder.registerExperiment(c, experimentInput({ idempotency_key: k("cap-exp") })));
    const capped = await exportOutcomeLedger(db.appPool, scope(TENANT_A, "personal"), { person_id: PERSON_A }, { max_rows: 3 });
    expect(capped.truncated).toBe(true);
    expect(capped.experiments).toHaveLength(3);
    const exact = await exportOutcomeLedger(db.appPool, scope(TENANT_A, "personal"), { person_id: PERSON_A }, { max_rows: 5 });
    expect(exact.truncated).toBe(false);
    expect(exact.experiments).toHaveLength(5);
    const audit = await db.adminPool.query("SELECT payload FROM audit_events WHERE tenant_id = $1 AND type = 'outcome_ledger.exported' ORDER BY audit_id DESC LIMIT 2", [TENANT_A]);
    expect(audit.rows.map((r) => (r.payload as { truncated: boolean }).truncated)).toEqual([false, true]);
  });

  it("en stor eksport avvises ikke bare fordi den er stor (skanningen går i biter under nodegrensen)", async () => {
    const total = 17_000;
    await db.adminPool.query(
      `INSERT INTO outcome_ledger_experiments (id, tenant_id, memory_space_id, actor_person_id, source, task_id, session_id, idempotency_key, content_digest, domain, method, control_arm_key, treatment_arm_keys,
          control_share_bp, min_sample_per_arm, primary_metric_key, primary_metric_kind, expected_direction, window_start, window_end, status)
       SELECT 'oex_' || lpad(to_hex(g + 700000), 32, '0'), $1, 'shared', $2, 'growth_experiment_projector', 'task-big', 'session-big', 'big-' || g, repeat('c', 64), 'ads', 'ab_test', 'control', ARRAY['variant_b'],
          5000, 100, 'ctr', 'proportion', 'increase', '2026-03-02T00:00:00Z', '2026-03-09T00:00:00Z', 'closed'
         FROM generate_series(1, $3) AS g`,
      [TENANT_A, PERSON_A, total]
    );
    const out = await exportOutcomeLedger(db.appPool, scope(TENANT_A, "shared"), { person_id: PERSON_A });
    expect(out.experiments).toHaveLength(total);
    expect(out.truncated).toBe(false);
  }, 120_000);

  it("fail-closed: en lagret rad med token-form (satt inn utenom modulen) avviser hele eksporten med secret_detected, uten revisjon", async () => {
    const token = ["gh", "p", "_"].join("") + "Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0Uv1Wx".slice(0, 36);
    await db.adminPool.query(
      `INSERT INTO outcome_ledger_experiments (id, tenant_id, memory_space_id, actor_person_id, source, task_id, session_id, idempotency_key, content_digest, domain, method, control_arm_key, treatment_arm_keys,
          control_share_bp, min_sample_per_arm, primary_metric_key, primary_metric_kind, expected_direction, window_start, window_end, status)
       VALUES ('oex_00000000000000000000000000abcdef', $1, 'home', $2, 'growth_experiment_projector', 'task-x', 'session-x', $3, repeat('d', 64), 'ads', 'ab_test', 'control', ARRAY['variant_b'], 5000, 100, 'ctr', 'proportion', 'increase',
          '2026-03-02T00:00:00Z', '2026-03-09T00:00:00Z', 'closed')`,
      [TENANT_A, PERSON_A, token]
    );
    const before = await adminCount(db.adminPool, "audit_events", "type = 'outcome_ledger.exported'");
    await expect(exportOutcomeLedger(db.appPool, scope(TENANT_A, "home"), { person_id: PERSON_A })).rejects.toMatchObject({ reason: "secret_detected" });
    expect(await adminCount(db.adminPool, "audit_events", "type = 'outcome_ledger.exported'")).toBe(before);
  });
});
