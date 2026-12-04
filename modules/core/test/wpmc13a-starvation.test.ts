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

function channelRig(recorderOptions: Parameters<typeof rig.make>[1] = {}) {
  const clock = { ms: Date.now() };
  const transport = new FakeTransport();
  const channel = new ProviderIndependentAlertChannel({ source: new EnvAlertChannelConfigSource(smsEnv()), transports: { sms: transport }, now: () => clock.ms });
  const sink = new IndependentChannelAlertSink({ channel, now: () => clock.ms });
  const rec = rig.make(sink, recorderOptions);
  const critical = () => transport.sent.filter((s) => s.text.includes("KRITISK"));
  return { clock, transport, rec, critical };
}
/** NF-6: en frossen recorder-klokke to døgn tilbake, midt i en 10-minuttersbøtte (midten av bøtten, så et millisekund fra eller til aldri bytter bøtte). To døgn tilbake betyr at lagringstiden (DB-tiden nå) alltid ligger FORAN den og effektiv tid klemmes til den frosne klokken. */
const FROZEN_PAST = (): number => Math.floor((Date.now() - 2 * 86_400_000) / 600_000) * 600_000 + 300_000;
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
    // NF-6: DETERMINISTISK bøtte. Før ventet testen (`safeBucket(600_000, 150_000)`) til en trygg del av 10-minuttersbøtten på VEGGKLOKKEN og håpet at 150 hendelser en etter en ble ferdige før bøttegrensen: under last (hele wpmc13a-settet med to arbeidere)
    // tok det lengre, bøtten byttet midt i løpet, og testen fikk to storm-varsler (event_count 5 mot 25). Nå fryses RECORDERENS klokke (to døgn tilbake, midt i en bøtte), og hendelsene dateres relativt til den: effektiv tid klemmes til `now`, så ALLE hendelsene har
    // den samme effektive tiden uansett hvor lang tid kjøringen tar, og bøtten (`floor(effektiv tid / vindu)`) er konstant. Aktørene har nullstilte numre, så rekkefølgen ved likhet (nøkkelen) er rekkefølgen de lages i.
    const frozen = FROZEN_PAST();
    const [noisy, victim] = [await rig.freshTenant(), await rig.freshTenant()];
    const { rec, transport, critical } = channelRig({ clock: () => frozen });
    for (let actor = 0; actor < 30; actor += 1) {
      for (let k = 0; k < 5; k += 1) {
        await rec.record(rig.evt(noisy, { action: "auth.login_failed", reason: "credential_invalid", source: "identity_provider", actor: { kind: "person", ref: `victim-${String(actor).padStart(2, "0")}` }, occurred_at: new Date(frozen - 10_000 + actor * 100 + k).toISOString() }));
      }
    }
    const perActor = await rig.count("security_alerts", noisy, "rule_id = 'auth_failures'");
    expect(perActor).toBe(5);
    const [storm] = await rig.rows("SELECT event_count, severity, minimum_response, notify_required FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'alert_storm'", [noisy]);
    expect(storm).toMatchObject({ event_count: 25, severity: "high", notify_required: true });
    expect(await rig.count("security_alerts", noisy, "rule_id = 'alert_storm'")).toBe(1);
    expect(transport.sent.length).toBeLessThanOrEqual(6); // 5 per-aktør-varsler + ÉN storm-melding
    // også det kritiske varselet dateres relativt til den frosne klokken (en kjøring som tar lengre enn 5 minutter ville ellers gitt `occurred_at_out_of_range`)
    const crit = rig.recorded(await rec.record(rig.evt(victim, { action: "recovery.request", reason: "recovery_requested", source: "identity_provider", risk: "critical", occurred_at: new Date(frozen - 500).toISOString() })));
    expect(crit.delivery.delivered).toBe(1);
    expect(critical()).toHaveLength(1);
  }, 180_000);

  it("NF-6 (deterministisk): samme storm dateres midt i bøtten og resultatet er det samme om kjøringen tar millisekunder eller minutter: den frosne recorder-klokken er det som bestemmer bøtten, ikke veggklokken (nøkkelen inneholder bøtten)", async () => {
    const frozen = FROZEN_PAST();
    const noisy = await rig.freshTenant();
    const { rec } = channelRig({ clock: () => frozen });
    for (let actor = 0; actor < 7; actor += 1) {
      for (let k = 0; k < 5; k += 1) await rec.record(rig.evt(noisy, { action: "auth.login_failed", reason: "credential_invalid", source: "identity_provider", actor: { kind: "person", ref: `det-${actor}` }, occurred_at: new Date(frozen - 10_000 + actor * 100 + k).toISOString() }));
    }
    const keys = await rig.rows("SELECT dedupe_key, event_count FROM security_alerts WHERE tenant_id = $1 AND rule_id IN ('auth_failures', 'alert_storm') ORDER BY dedupe_key", [noisy]);
    const bucket = Math.floor(frozen / 600_000);
    expect(keys.filter((r) => String(r["dedupe_key"]).startsWith("alert_storm:"))).toEqual([{ dedupe_key: `alert_storm:auth_failures:org:${noisy}:${bucket}`, event_count: 2 }]);
    // de FEM som krysset terskelen først (aktørene lages i rekkefølge, tidene vokser) får hvert sitt varsel; de to siste (det-5, det-6) er det som oppsummeres: rekkefølgen er bestemt av tiden, ikke av veggklokken
    expect(keys.filter((r) => String(r["dedupe_key"]).startsWith("auth_failures:")).map((r) => String(r["dedupe_key"]))).toEqual([0, 1, 2, 3, 4].map((n) => `auth_failures:org:${noisy}:person:det-${n}:${bucket}`));
    expect(keys).toHaveLength(6); // 5 per-aktør-varsler + ÉN storm
  }, 120_000);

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
