import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import type { SecurityEvent } from "@jarvis/contracts";
import { withTenantTransaction } from "@jarvis/core";
import { loadSecurityEventWindow } from "../src/security-events/store.ts";
import { FakeSink, createMc13aRig } from "./support/mc13a-rig.ts";

/**
 * WP-MC13a fiks-runde 1: HULL som mutantkjøringen avdekket i de øvrige testene (en mutant som overlevde ble til en test her). Hver test navngir mutanten den dreper.
 */
const rig = createMc13aRig("mc13a-gaps", "a600");
beforeAll(async () => {
  await rig.start();
}, 240_000);
afterAll(async () => {
  await rig.stop();
}, 120_000);

const { freshTenant, evt, make, rows, recorded, uuid } = rig;
const tx = <T>(tenant: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> => withTenantTransaction(rig.db.appPool, tenant, fn);
/** Setter inn en hendelse med EKSPLISITTE tidspunkt (stempel-triggeren er av og slås på igjen som ALWAYS). */
async function insertRaw(t: string, row: { occurredMs: number; recordedMs: number }): Promise<string> {
  const id = uuid();
  const pool = rig.db.adminPool;
  await pool.query("ALTER TABLE security_events DISABLE TRIGGER security_events_stamp_trg");
  try {
    await pool.query(
      `INSERT INTO security_events (tenant_id, event_id, scope, action, risk, reason, source, actor_kind, actor_ref, correlation_id, occurred_at, recorded_at)
       VALUES ($1, $2, 'org', 'class_d.deny', 'low', 'other', 'policy_gateway', 'person', 'p-1', $3, $4::timestamptz, $5::timestamptz)`,
      [t, id, `c-${id.slice(-8)}`, new Date(row.occurredMs).toISOString(), new Date(row.recordedMs).toISOString()]
    );
  } finally {
    await pool.query("ALTER TABLE security_events ENABLE ALWAYS TRIGGER security_events_stamp_trg");
  }
  return id;
}
const deviceRevoke =(t: string): SecurityEvent => evt(t, { action: "device.revoke", reason: "device_revoked_by_owner", source: "device_authority" });
const recovery = (t: string): SecurityEvent => evt(t, { action: "recovery.request", reason: "recovery_requested", source: "identity_provider", risk: "high" });

describe("sammendraget og intensjonene i sveipet", () => {
  it("et sveip der KUN en oppgivelse skjer gir health_alert (intensjonen følger `abandoned`, ikke bare feil): dreper «oppgitt lavalvor gir ikke health_alert»", async () => {
    const t = await freshTenant();
    const id = recorded(await make(null).record(deviceRevoke(t))).alerts[0]!.alert_id; // middels, ingen sink: ett mislykket forsøk
    await rows("UPDATE security_alerts SET notify_attempts = 8 WHERE alert_id = $1", [id]);
    const summary = await make(new FakeSink()).dispatchPending({ tenantIds: [t] });
    expect(summary).toMatchObject({ attempted: 0, delivered: 0, failed: 0, deferred: 0, abandoned: 1, stalled: 0 });
    expect(summary.intents).toEqual(["health_alert"]);
    expect((await rows("SELECT notify_abandoned_at IS NOT NULL AS abandoned FROM security_alerts WHERE alert_id = $1", [id]))[0]).toEqual({ abandoned: true });
    // et sveip uten noe å melde gir ingen intensjoner
    expect(await make(new FakeSink()).dispatchPending({ tenantIds: [t] })).toMatchObject({ abandoned: 0, intents: [] });
  });
});

describe("loadSecurityEventWindow: forhåndsfilteret er like strengt som den effektive tiden", () => {
  it("en rad med gammel hendelsestid og en lagringstid mellom `since` og `since + skjevhet` har effektiv tid FØR vinduet og hentes ikke; uten skjevhet er den innenfor og hentes (dreper «bakdaterte rader hentes ikke»-varianten av filteret)", async () => {
    const t = await freshTenant();
    const T = Date.now();
    const min = 60_000;
    const G = await insertRaw(t, { occurredMs: T - 20 * min, recordedMs: T - 9 * min });
    const load = async (skewMs: number): Promise<unknown[]> => (await tx(t, (c) => loadSecurityEventWindow(c, t, ["class_d.deny"], T - 10 * min, T + 60_000, 100, skewMs))).map((e) => e.event["event_id"]);
    expect(await load(5 * min)).toEqual([]); // effektiv tid T-14 min: utenfor vinduet
    expect(await load(0)).toEqual([G]); // uten skjevhet er den effektive tiden T-9 min: innenfor
    expect(await load(1 * min)).toEqual([]); // effektiv tid T-10 min er nøyaktig `since`: halvåpent, utenfor
    expect(await load(30_000)).toEqual([G]); // effektiv tid T-9,5 min: akkurat innenfor
  });
});

describe("flomvern: en undertrykt hendelse beholder intensjonene fra sin egen enkeltregel (A-F3)", () => {
  it("etter det HARDE taket gir en hemmelighetsanomali og et tenant-escape-forsøk likevel deny_scope_mismatch, elevate_risk og session_review (i tillegg til flom-intensjonene): dreper «undertrykt hendelse gir ikke sine egne intensjoner»", async () => {
    const t = await freshTenant();
    const FLOOD = { per_action_cap: 10, tenant_cap: 20, critical_reserve: 5 };
    const rec = make(new FakeSink(), { flood: FLOOD });
    for (let i = 0; i < 10; i += 1) expect(recorded(await rec.record(evt(t, { action: "class_d.deny" }))).status).toBe("recorded");
    for (let i = 0; i < 10; i += 1) expect(recorded(await rec.record(evt(t, { action: "org.switch", reason: "unusual_frequency", source: "org_session", actor: { kind: "person", ref: `p-gap${i}` } }))).status).toBe("recorded");
    for (let i = 0; i < 5; i += 1) expect(recorded(await rec.record(recovery(t))).status, `reserve ${i}`).toBe("recorded"); // kritisk bruker reserven (20 + 5 = det harde taket)
    const anomaly = recorded(await rec.record(evt(t, { action: "secret.resolution_anomaly", reason: "secret_unavailable", source: "secret_resolver", risk: "high" })));
    expect(anomaly).toMatchObject({ status: "flooded", suppressed: "hard_cap" });
    expect(anomaly.intents).toEqual(expect.arrayContaining(["deny_scope_mismatch", "notify_owner", "notify_security_channel", "preserve_evidence"]));
    const escape = recorded(await rec.record(evt(t, { action: "tenant.escape_attempt", reason: "cross_tenant", source: "org_session", risk: "high" })));
    expect(escape).toMatchObject({ status: "flooded", suppressed: "hard_cap" });
    expect(escape.intents).toEqual(expect.arrayContaining(["elevate_risk", "session_review", "notify_owner", "notify_security_channel", "preserve_evidence"]));
    // et hendelse uten egen enkeltregel (klasse D) gir kun flom-intensjonene
    const plain = recorded(await rec.record(evt(t, { action: "class_d.deny" })));
    expect(plain.status).toBe("flooded");
    expect(plain.intents).not.toContain("deny_scope_mismatch");
    expect(plain.intents).not.toContain("elevate_risk");
  });
});
