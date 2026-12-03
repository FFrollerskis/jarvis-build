import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EnvAlertChannelConfigSource, IndependentChannelAlertSink, ProviderIndependentAlertChannel } from "@jarvis/core";
import { createMc13aRig, summary } from "./support/mc13a-rig.ts";
import { FakeTransport, smsEnv } from "./support/mc13a-fixtures.ts";

/**
 * WP-MC13a fiks-runde 1 (review B HIGH-1 og A R20/R9c, ende-til-ende mot ekte Postgres og den EKTE `IndependentChannelAlertSink`, fake transport, virtuell sink-klokke): ingen tenants storm kan hindre at et KRITISK varsel i en annen tenant
 * når eieren. Beviset er sultprobene til begge reviewerne gjort om til tester:
 *  - B: 30 lavalvor-varsler fra én tenant tømte timebudsjettet; et kritisk varsel i en annen tenant ble avvist, brente 8 forsøk og ble aldri levert;
 *  - A: 30 ofre x 5 innloggingsfeil (150 hendelser) holdt budsjettet fullt og kritisk varsel døde etter 8 forsøk.
 * Nå: delbudsjett per tenant og alvorsbevisst reserve gir levering umiddelbart, utsatte lavalvor-varsler er IKKE forsøk, og stormer av per-aktør-varsler oppsummeres i ETT `alert_storm`-varsel.
 */
const rig = createMc13aRig("mc13a-starve", "a200");
beforeAll(async () => {
  await rig.start();
}, 240_000);
afterAll(async () => {
  await rig.stop();
}, 120_000);

function channelRig() {
  const clock = { ms: Date.now() };
  const transport = new FakeTransport();
  const channel = new ProviderIndependentAlertChannel({ source: new EnvAlertChannelConfigSource(smsEnv()), transports: { sms: transport }, now: () => clock.ms });
  const sink = new IndependentChannelAlertSink({ channel, now: () => clock.ms });
  const rec = rig.make(sink);
  const critical = () => transport.sent.filter((s) => s.text.includes("KRITISK"));
  return { clock, transport, rec, critical };
}
const recovery = (t: string) => rig.evt(t, { action: "recovery.request", reason: "recovery_requested", source: "identity_provider", risk: "critical" });
const deviceRevoke = (t: string) => rig.evt(t, { action: "device.revoke", reason: "device_revoked_by_owner", source: "device_authority" });

describe("B HIGH-1: 30 lavalvor-varsler fra én tenant og et kritisk varsel i en annen", () => {
  it("det kritiske varselet leveres UMIDDELBART (ikke avvist, ingen brente forsøk); støyen er avgrenset til delbudsjettet; resten er utsatt, ikke tapt", async () => {
    const [noisy, victim] = [await rig.freshTenant(), await rig.freshTenant()];
    const { rec, transport, clock, critical } = channelRig();
    let delivered = 0;
    for (let i = 0; i < 30; i += 1) delivered += rig.recorded(await rec.record(deviceRevoke(noisy))).delivery.delivered;
    expect(delivered).toBe(10); // delbudsjettet for middels/lav per tenant
    expect(transport.sent).toHaveLength(10);
    const crit = rig.recorded(await rec.record(recovery(victim)));
    expect(crit.delivery).toEqual(summary({ attempted: 1, delivered: 1 }));
    expect(critical()).toHaveLength(1);
    const [row] = await rig.rows("SELECT notified_at, notify_attempts, notify_deferred_count FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'recovery_or_passkey'", [victim]);
    expect(row!["notified_at"]).not.toBeNull();
    expect(row!["notify_attempts"]).toBe(1);
    // de 20 utsatte er IKKE forsøk, ikke oppgitt, og leveres når budsjettet er fritt igjen (en time senere)
    const pending = await rig.rows("SELECT notify_attempts, notify_deferred_count, notify_abandoned_at FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'device_change' AND notified_at IS NULL", [noisy]);
    expect(pending).toHaveLength(20);
    for (const p of pending) expect(p).toMatchObject({ notify_attempts: 0, notify_abandoned_at: null });
    clock.ms += 3_600_000;
    const sweep = await rec.dispatchPending({ tenantIds: [noisy], limit: 50 });
    expect(sweep).toMatchObject({ attempted: 10, delivered: 10, failed: 0, deferred: 10, abandoned: 0 });
    expect(transport.sent).toHaveLength(21);
  }, 120_000);

  it("sveip under fullt budsjett brenner ingenting: 10 sveip i samme time gir 0 forsøk på de utsatte og det kritiske varselet i den andre tenanten er levert (8-forsøk-døden i sultprobene er borte)", async () => {
    const [noisy, victim] = [await rig.freshTenant(), await rig.freshTenant()];
    const { rec, transport } = channelRig();
    for (let i = 0; i < 30; i += 1) await rec.record(deviceRevoke(noisy));
    await rec.record(recovery(victim));
    for (let round = 0; round < 10; round += 1) await rec.dispatchPending({ tenantIds: [noisy, victim] });
    const stuck = await rig.rows("SELECT max(notify_attempts)::int AS attempts, count(*)::int AS n FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'device_change' AND notified_at IS NULL", [noisy]);
    expect(stuck[0]).toEqual({ attempts: 0, n: 20 });
    expect(transport.sent.filter((s) => s.text.includes("KRITISK"))).toHaveLength(1);
  }, 120_000);
});

describe("A R20/R7b: varselstorm - 30 ofre x 5 innloggingsfeil (150 hendelser) fra én tenant", () => {
  it("gir høyst 5 per-aktør-varsler og ETT oppsummerende alert_storm-varsel (ikke ett varsel og én sending per aktør), og et kritisk varsel i en annen tenant leveres", async () => {
    await rig.safeBucket(600_000, 150_000); // 150 hendelser en etter en kan ta minuttlengder på en travel maskin: god margin til bøttegrensen (ellers to storm-varsler, ett per bøtte)
    const [noisy, victim] = [await rig.freshTenant(), await rig.freshTenant()];
    const { rec, transport, critical } = channelRig();
    for (let actor = 0; actor < 30; actor += 1) {
      for (let k = 0; k < 5; k += 1) await rec.record(rig.evt(noisy, { action: "auth.login_failed", reason: "credential_invalid", source: "identity_provider", actor: { kind: "person", ref: `victim-${actor}` } }));
    }
    const perActor = await rig.count("security_alerts", noisy, "rule_id = 'auth_failures'");
    expect(perActor).toBe(5);
    const [storm] = await rig.rows("SELECT event_count, severity, minimum_response, notify_required FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'alert_storm'", [noisy]);
    expect(storm).toMatchObject({ event_count: 25, severity: "high", notify_required: true });
    expect(await rig.count("security_alerts", noisy, "rule_id = 'alert_storm'")).toBe(1);
    expect(transport.sent.length).toBeLessThanOrEqual(6); // 5 per-aktør-varsler + ÉN storm-melding
    const crit = rig.recorded(await rec.record(recovery(victim)));
    expect(crit.delivery.delivered).toBe(1);
    expect(critical()).toHaveLength(1);
  }, 180_000);

  it("A R20: 9 timer med storm (hver time en frisk støytenant) lar likevel det kritiske varselet gå ut ved første forsøk, uten å brenne forsøk", async () => {
    const victim = await rig.freshTenant();
    const { rec, clock, critical } = channelRig();
    const storm = async (hour: number): Promise<void> => {
      const noisy = await rig.freshTenant();
      for (let actor = 0; actor < 30; actor += 1) for (let k = 0; k < 5; k += 1) await rec.record(rig.evt(noisy, { action: "auth.login_failed", reason: "credential_invalid", source: "identity_provider", actor: { kind: "person", ref: `v${hour}-${actor}` } }));
    };
    await storm(0);
    const crit = rig.recorded(await rec.record(recovery(victim)));
    expect(crit.delivery.delivered).toBe(1);
    for (let hour = 1; hour <= 3; hour += 1) {
      clock.ms += 61 * 60_000;
      await storm(hour);
    }
    expect(critical()).toHaveLength(1);
    expect((await rig.rows("SELECT notify_attempts FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'recovery_or_passkey'", [victim]))[0]!["notify_attempts"]).toBe(1);
  }, 240_000);
});
