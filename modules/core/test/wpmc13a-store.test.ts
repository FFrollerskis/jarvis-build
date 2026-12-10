import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { withTenantTransaction } from "@jarvis/core";
import {
  abandonStaleSecurityAlerts, acknowledgeSecurityAlert, claimSecurityAlertDelivery, deferSecurityAlertDelivery, findSecurityAlertsByDedupeKeys, getSecurityAlert, listDeliverableSecurityAlerts, listStalledSecurityAlerts,
  markSecurityAlertNotified, markSecurityAlertNotifyFailed, resolveSecurityAlert, upsertSecurityAlert, type StoredSecurityAlert
} from "../src/security-events/alerts.ts";
import type { SecurityAlertCandidate } from "../src/security-events/rules.ts";
import { SecurityEventRejectedError, assertNoSecretsInComposedKey, loadRecentSecurityEventActions, loadSecurityEventWindow } from "../src/security-events/store.ts";
import { createMc13aRig } from "./support/mc13a-rig.ts";

/**
 * WP-MC13a fiks-runde 1: lager-NIVÅET mot ekte Postgres og runtime-rollen (reviewernes drepetester R10c-e, R14a, R19, A05, A07, A08, A13 til A18, S05, S07, S09 som permanente tester). Funksjonene her er recorderens egne, kalt direkte (de rå
 * skrivefunksjonene eksporteres ikke fra pakkens barrel, så testen importerer filene). Bevist:
 *  A. `listDeliverableSecurityAlerts`: alvorsrang, alder og `limit`, og hvem som kan sendes nå (anerkjent, levert, løst, lease, pause, meldingskrav, lavalvor som er brukt opp, oppgitt eller foreldet).
 *  B. `claimSecurityAlertDelivery`, `markSecurityAlertNotified`, `markSecurityAlertNotifyFailed`, `deferSecurityAlertDelivery`: lease, merk-én-gang, trygg feilkode, utsettelse som ikke er et forsøk.
 *  C. `abandonStaleSecurityAlerts` og `listStalledSecurityAlerts`: kun lavalvor oppgis, høy alvor telles som fastlåst; et oppgradert varsel sendes igjen.
 *  D. `upsertSecurityAlert`: tolv samtidige oppdateringer gir nøyaktig riktig antall (FOR UPDATE, retry ved løp, ON CONFLICT), og et token i en sammensatt nøkkel avvises.
 *  E. `findSecurityAlertsByDedupeKeys`, `loadSecurityEventWindow` (effektiv tid, halvåpent vindu, nyeste først) og `loadRecentSecurityEventActions` (scope, reserverte handlinger, vindu).
 */
const rig = createMc13aRig("mc13a-store", "a400");
beforeAll(async () => {
  await rig.start();
}, 240_000);
afterAll(async () => {
  await rig.stop();
}, 120_000);

const { freshTenant, rows, uuid } = rig;
const tx = <T>(tenant: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> => withTenantTransaction(rig.db.appPool, tenant, fn);
const LIMITS = { max_attempts: 8, stale_after_ms: 24 * 3_600_000 };
const CLAIM = { lease_ms: 120_000, max_attempts: 8, stale_after_ms: 24 * 3_600_000 };
const PERSON = { kind: "person", ref: "p-1" } as const;

function candidate(t: string, over: Partial<SecurityAlertCandidate> = {}): SecurityAlertCandidate {
  const now = new Date().toISOString();
  return { rule_id: "tenant_escape_attempt", scope: { kind: "org", tenant_id: t }, dedupe_key: `tenant_escape_attempt:${uuid()}`, severity: "high", first_event_id: uuid(), count: 1, window: { start: now, end: now }, minimum_response: ["notify_owner"], event_ids: [], ...over };
}
const put = async (t: string, over: Partial<SecurityAlertCandidate> = {}): Promise<StoredSecurityAlert> => (await tx(t, (c) => upsertSecurityAlert(c, t, candidate(t, over), uuid))).alert;
const get = async (t: string, a: StoredSecurityAlert): Promise<StoredSecurityAlert> => (await tx(t, (c) => getSecurityAlert(c, t, a.alert_id)))!;
const ids = (list: readonly StoredSecurityAlert[]): string[] => list.map((a) => a.alert_id);
const listNow = (t: string, limits = LIMITS, limit = 50): Promise<StoredSecurityAlert[]> => tx(t, (c) => listDeliverableSecurityAlerts(c, t, limits, limit));

describe("A: listDeliverableSecurityAlerts - alvorsrang, alder, limit og hvem som kan sendes nå", () => {
  it("critical først, så high, så resten; eldste først innen rangen; limit tar de første i den rekkefølgen (R10c)", async () => {
    const t = await freshTenant();
    const m1 = await put(t, { severity: "medium" });
    const h1 = await put(t, { severity: "high" });
    const c1 = await put(t, { severity: "critical" });
    const h2 = await put(t, { severity: "high" });
    const l1 = await put(t, { severity: "low" });
    expect(ids(await listNow(t))).toEqual([c1, h1, h2, m1, l1].map((a) => a.alert_id));
    expect(ids(await listNow(t, LIMITS, 2))).toEqual([c1.alert_id, h1.alert_id]);
    expect(ids(await listNow(t, LIMITS, 1))).toEqual([c1.alert_id]);
  });

  it("levert, løst, gyldig lease, pause og manglende meldingskrav er ute; anerkjent middels er ute, anerkjent høyt er med (R10d, A13)", async () => {
    const t = await freshTenant();
    const open = await put(t, { severity: "medium" });
    const ackedMedium = await put(t, { severity: "medium" });
    const ackedHigh = await put(t, { severity: "high" });
    const delivered = await put(t, { severity: "high" });
    const resolved = await put(t, { severity: "high" });
    const leased = await put(t, { severity: "high" });
    const paused = await put(t, { severity: "high" });
    await put(t, { severity: "high", minimum_response: ["health_alert"] });
    await tx(t, (c) => acknowledgeSecurityAlert(c, t, ackedMedium.alert_id, PERSON, "reviewed_benign"));
    await tx(t, (c) => acknowledgeSecurityAlert(c, t, ackedHigh.alert_id, PERSON, "reviewed_benign"));
    await tx(t, (c) => markSecurityAlertNotified(c, t, delivered.alert_id));
    await tx(t, (c) => acknowledgeSecurityAlert(c, t, resolved.alert_id, PERSON, "mitigated"));
    await tx(t, (c) => resolveSecurityAlert(c, t, resolved.alert_id, PERSON, "mitigated"));
    await rows("UPDATE security_alerts SET notify_lease_until = now() + interval '5 minutes' WHERE alert_id = $1", [leased.alert_id]);
    await rows("UPDATE security_alerts SET notify_next_attempt_at = now() + interval '5 minutes' WHERE alert_id = $1", [paused.alert_id]);
    expect(ids(await listNow(t)).sort()).toEqual([open.alert_id, ackedHigh.alert_id].sort());
    // lease og pause som er utløpt slipper varselet inn igjen
    await rows("UPDATE security_alerts SET notify_lease_until = now() - interval '1 second' WHERE alert_id = $1", [leased.alert_id]);
    await rows("UPDATE security_alerts SET notify_next_attempt_at = now() - interval '1 second' WHERE alert_id = $1", [paused.alert_id]);
    expect(ids(await listNow(t)).sort()).toEqual([open.alert_id, ackedHigh.alert_id, leased.alert_id, paused.alert_id].sort());
  });

  it("lavalvor som har brukt opp forsøkene, er oppgitt eller foreldet er ute; høyt varsel er med uansett antall forsøk og alder (R10e, A14)", async () => {
    const t = await freshTenant();
    const lowSpent = await put(t, { severity: "medium" });
    const lowLast = await put(t, { severity: "medium" });
    const highSpent = await put(t, { severity: "high" });
    await rows("UPDATE security_alerts SET notify_attempts = 8 WHERE alert_id = $1", [lowSpent.alert_id]);
    await rows("UPDATE security_alerts SET notify_attempts = 7 WHERE alert_id = $1", [lowLast.alert_id]);
    await rows("UPDATE security_alerts SET notify_attempts = 50 WHERE alert_id = $1", [highSpent.alert_id]);
    expect(ids(await listNow(t))).toEqual([highSpent.alert_id, lowLast.alert_id]);
    // foreldet: en alder-grense på 1 ms feller alt lavalvor, men aldri det høye
    expect(ids(await listNow(t, { max_attempts: 8, stale_after_ms: 1 }))).toEqual([highSpent.alert_id]);
    // oppgitt: ute (kun lavalvor kan oppgis)
    await rows("UPDATE security_alerts SET notify_abandoned_at = now() WHERE alert_id = $1", [lowLast.alert_id]);
    expect(ids(await listNow(t))).toEqual([highSpent.alert_id]);
    // grensen er «mindre enn»: nøyaktig `max_attempts` forsøk er brukt opp (8 forsøk er ute ved taket 8, men inne ved taket 9)
    expect(ids(await listNow(t, { max_attempts: 9, stale_after_ms: LIMITS.stale_after_ms }))).toEqual([highSpent.alert_id, lowSpent.alert_id]);
    const fresh = await put(t, { severity: "low" });
    await rows("UPDATE security_alerts SET notify_attempts = 3 WHERE alert_id = $1", [fresh.alert_id]);
    expect(ids(await listNow(t, { max_attempts: 3, stale_after_ms: LIMITS.stale_after_ms }))).toEqual([highSpent.alert_id]);
    expect(ids(await listNow(t, { max_attempts: 4, stale_after_ms: LIMITS.stale_after_ms }))).toEqual([highSpent.alert_id, fresh.alert_id]);
  });
});

describe("B: lease, merk-én-gang, trygg feilkode og utsettelse", () => {
  it("første claim gir raden med lease om lag lease_ms frem, neste gir null; en utløpt lease kan tas på nytt; pause, levert, løst og ukjent id kan ikke tas", async () => {
    const t = await freshTenant();
    const a = await put(t, { severity: "high" });
    const first = await tx(t, (c) => claimSecurityAlertDelivery(c, t, a.alert_id, CLAIM));
    expect(first).not.toBeNull();
    const leaseMs = Date.parse(first!.notify_lease_until as string) - Date.now();
    expect(leaseMs).toBeGreaterThan(100_000);
    expect(leaseMs).toBeLessThanOrEqual(121_000);
    expect(await tx(t, (c) => claimSecurityAlertDelivery(c, t, a.alert_id, CLAIM))).toBeNull();
    await rows("UPDATE security_alerts SET notify_lease_until = now() - interval '1 second' WHERE alert_id = $1", [a.alert_id]);
    expect(await tx(t, (c) => claimSecurityAlertDelivery(c, t, a.alert_id, CLAIM))).not.toBeNull();
    const paused = await put(t, { severity: "high" });
    await rows("UPDATE security_alerts SET notify_next_attempt_at = now() + interval '10 minutes' WHERE alert_id = $1", [paused.alert_id]);
    expect(await tx(t, (c) => claimSecurityAlertDelivery(c, t, paused.alert_id, CLAIM))).toBeNull();
    const delivered = await put(t, { severity: "high" });
    await tx(t, (c) => markSecurityAlertNotified(c, t, delivered.alert_id));
    expect(await tx(t, (c) => claimSecurityAlertDelivery(c, t, delivered.alert_id, CLAIM))).toBeNull();
    const resolved = await put(t, { severity: "high" });
    await tx(t, (c) => acknowledgeSecurityAlert(c, t, resolved.alert_id, PERSON, "mitigated"));
    await tx(t, (c) => resolveSecurityAlert(c, t, resolved.alert_id, PERSON, "mitigated"));
    expect(await tx(t, (c) => claimSecurityAlertDelivery(c, t, resolved.alert_id, CLAIM))).toBeNull();
    expect(await tx(t, (c) => claimSecurityAlertDelivery(c, t, uuid(), CLAIM))).toBeNull();
  });

  it("et lavalvor-varsel som har brukt opp forsøkene kan ikke claimes; et høyt kan (samme predikat som listen)", async () => {
    const t = await freshTenant();
    const low = await put(t, { severity: "medium" });
    const high = await put(t, { severity: "high" });
    await rows("UPDATE security_alerts SET notify_attempts = 8 WHERE tenant_id = $1", [t]);
    expect(await tx(t, (c) => claimSecurityAlertDelivery(c, t, low.alert_id, CLAIM))).toBeNull();
    expect(await tx(t, (c) => claimSecurityAlertDelivery(c, t, high.alert_id, CLAIM))).not.toBeNull();
  });

  it("markSecurityAlertNotified: ÉN gang (true, så false), forsøk +1 bare første gang og tidspunktet endres ikke (A17)", async () => {
    const t = await freshTenant();
    const a = await put(t, { severity: "high" });
    expect(await tx(t, (c) => markSecurityAlertNotified(c, t, a.alert_id))).toBe(true);
    const first = await get(t, a);
    expect(first).toMatchObject({ notify_attempts: 1, notify_last_error: null, notify_lease_until: null, notify_next_attempt_at: null });
    expect(first.notified_at).not.toBeNull();
    expect(await tx(t, (c) => markSecurityAlertNotified(c, t, a.alert_id))).toBe(false);
    const second = await get(t, a);
    expect(second.notified_at).toBe(first.notified_at);
    expect(second.notify_attempts).toBe(1);
    expect(await tx(t, (c) => markSecurityAlertNotifyFailed(c, t, a.alert_id, "channel_send_failed", 60))).toBe(false); // levert: ingen feil å føre
    expect(await tx(t, (c) => markSecurityAlertNotified(c, t, uuid()))).toBe(false);
  });

  it("markSecurityAlertNotifyFailed: en trygg kode beholdes, en usikker erstattes av delivery_failed, forsøk teller, og pausen følger 2^n med tak (A18)", async () => {
    const t = await freshTenant();
    const a = await put(t, { severity: "high" });
    expect(await tx(t, (c) => markSecurityAlertNotifyFailed(c, t, a.alert_id, "channel_send_failed", 60))).toBe(true);
    const one = await get(t, a);
    expect(one).toMatchObject({ notify_attempts: 1, notify_last_error: "channel_send_failed", notify_lease_until: null });
    const pauseMinutes = (s: StoredSecurityAlert): number => (Date.parse(s.notify_next_attempt_at as string) - Date.parse(s.notify_last_attempt_at as string)) / 60_000;
    expect(Math.round(pauseMinutes(one))).toBe(2);
    expect(await tx(t, (c) => markSecurityAlertNotifyFailed(c, t, a.alert_id, "Kanalen sa: noe uleselig", 60))).toBe(true);
    const two = await get(t, a);
    expect(two).toMatchObject({ notify_attempts: 2, notify_last_error: "delivery_failed" });
    expect(Math.round(pauseMinutes(two))).toBe(4);
    expect(await tx(t, (c) => markSecurityAlertNotifyFailed(c, t, a.alert_id, "x", 3))).toBe(true); // koden er for kort: usikker
    const three = await get(t, a);
    expect(three.notify_last_error).toBe("delivery_failed");
    expect(Math.round(pauseMinutes(three))).toBe(3); // 2^3 = 8 minutter, men taket er 3
  });

  it("markSecurityAlertNotifyFailed rører ikke et løst varsel (false)", async () => {
    const t = await freshTenant();
    const a = await put(t, { severity: "high" });
    await tx(t, (c) => acknowledgeSecurityAlert(c, t, a.alert_id, PERSON, "mitigated"));
    await tx(t, (c) => resolveSecurityAlert(c, t, a.alert_id, PERSON, "mitigated"));
    expect(await tx(t, (c) => markSecurityAlertNotifyFailed(c, t, a.alert_id, "channel_send_failed", 60))).toBe(false);
    expect(await tx(t, (c) => markSecurityAlertNotified(c, t, a.alert_id))).toBe(false);
    expect(await tx(t, (c) => deferSecurityAlertDelivery(c, t, a.alert_id, "delivery_rate_limited"))).toBe(false);
  });

  it("deferSecurityAlertDelivery: utsettelsen teller, leasen fjernes, og verken forsøk, pause eller tak berøres; en usikker kode erstattes", async () => {
    const t = await freshTenant();
    const a = await put(t, { severity: "high" });
    expect(await tx(t, (c) => claimSecurityAlertDelivery(c, t, a.alert_id, CLAIM))).not.toBeNull();
    expect(await tx(t, (c) => deferSecurityAlertDelivery(c, t, a.alert_id, "delivery_rate_limited"))).toBe(true);
    expect(await get(t, a)).toMatchObject({ notify_attempts: 0, notify_deferred_count: 1, notify_lease_until: null, notify_next_attempt_at: null, notify_last_attempt_at: null, notify_last_error: "delivery_rate_limited", notified_at: null });
    expect(await tx(t, (c) => deferSecurityAlertDelivery(c, t, a.alert_id, "ENDELIG FEIL"))).toBe(true);
    expect(await get(t, a)).toMatchObject({ notify_attempts: 0, notify_deferred_count: 2, notify_last_error: "delivery_rate_limited" });
    expect(ids(await listNow(t))).toEqual([a.alert_id]); // utsettelsen sperrer ikke neste forsøk
    await tx(t, (c) => markSecurityAlertNotified(c, t, a.alert_id));
    expect(await tx(t, (c) => deferSecurityAlertDelivery(c, t, a.alert_id, "delivery_rate_limited"))).toBe(false);
  });
});

describe("C: oppgivelse (kun lavalvor, synlig) og fastlåste høye varsler", () => {
  it("abandonStaleSecurityAlerts: lavalvor med brukte forsøk eller for gammelt oppgis (id-ene returneres), aldri høy alvor, anerkjent, levert eller et varsel med gyldig lease; limit gjelder", async () => {
    const t = await freshTenant();
    const spent1 = await put(t, { severity: "medium" });
    const spent2 = await put(t, { severity: "low" });
    const fresh = await put(t, { severity: "medium" });
    const high = await put(t, { severity: "high" });
    const acked = await put(t, { severity: "medium" });
    const delivered = await put(t, { severity: "medium" });
    const leased = await put(t, { severity: "medium" });
    await rows("UPDATE security_alerts SET notify_attempts = 8 WHERE alert_id = ANY($1::text[])", [[spent1.alert_id, spent2.alert_id, high.alert_id, acked.alert_id, delivered.alert_id, leased.alert_id]]);
    await tx(t, (c) => acknowledgeSecurityAlert(c, t, acked.alert_id, PERSON, "reviewed_benign"));
    await tx(t, (c) => markSecurityAlertNotified(c, t, delivered.alert_id));
    await rows("UPDATE security_alerts SET notify_lease_until = now() + interval '5 minutes' WHERE alert_id = $1", [leased.alert_id]);
    const limited = await tx(t, (c) => abandonStaleSecurityAlerts(c, t, LIMITS, 1));
    expect(limited).toEqual([spent1.alert_id]); // eldste først, og limit 1
    const rest = await tx(t, (c) => abandonStaleSecurityAlerts(c, t, LIMITS, 50));
    expect(rest).toEqual([spent2.alert_id]);
    expect(await tx(t, (c) => abandonStaleSecurityAlerts(c, t, LIMITS, 50))).toEqual([]); // én gang
    for (const a of [spent1, spent2]) expect((await get(t, a)).notify_abandoned_at).not.toBeNull();
    for (const a of [fresh, high, acked, delivered, leased]) expect((await get(t, a)).notify_abandoned_at, a.severity).toBeNull();
    // foreldet: en alder-grense på 1 ms oppgir også det ferske (men aldri det høye)
    expect(await tx(t, (c) => abandonStaleSecurityAlerts(c, t, { max_attempts: 8, stale_after_ms: 1 }, 50))).toEqual([fresh.alert_id]);
  });

  it("et oppgitt lavalvor-varsel som oppgraderes til høy alvor sendes igjen (oppgivelsen er historikk, ikke en sperre)", async () => {
    const t = await freshTenant();
    const key = `device_change:${uuid()}`;
    const low = await put(t, { rule_id: "device_change", dedupe_key: key, severity: "medium" });
    await rows("UPDATE security_alerts SET notify_attempts = 8 WHERE alert_id = $1", [low.alert_id]);
    expect(await tx(t, (c) => abandonStaleSecurityAlerts(c, t, LIMITS, 50))).toEqual([low.alert_id]);
    expect(await listNow(t)).toEqual([]);
    const up = await tx(t, (c) => upsertSecurityAlert(c, t, candidate(t, { rule_id: "device_change", dedupe_key: key, severity: "high" }), uuid));
    expect(up).toMatchObject({ created: false, severity_raised: true });
    expect(ids(await listNow(t))).toEqual([low.alert_id]);
    expect((await get(t, low)).notify_abandoned_at).not.toBeNull();
  });

  it("listStalledSecurityAlerts: kun høye/kritiske uleverte varsler med nok forsøk eller høy alder, gruppert per scope med kritisk-flagg", async () => {
    const t = await freshTenant();
    const high = await put(t, { severity: "high" });
    const critical = await put(t, { severity: "critical" });
    await put(t, { severity: "high" }); // fersk, uten forsøk
    const low = await put(t, { severity: "medium" });
    const delivered = await put(t, { severity: "critical" });
    const platform = await put(t, { severity: "high", scope: { kind: "platform" } });
    await rows("UPDATE security_alerts SET notify_attempts = 5 WHERE alert_id = ANY($1::text[])", [[high.alert_id, critical.alert_id, low.alert_id, delivered.alert_id, platform.alert_id]]);
    await tx(t, (c) => markSecurityAlertNotified(c, t, delivered.alert_id));
    const stalled = await tx(t, (c) => listStalledSecurityAlerts(c, t, { stall_attempts: 5, stall_after_ms: 24 * 3_600_000 }));
    expect(stalled).toEqual([{ scope: "org", count: 2, critical: true }, { scope: "platform", count: 1, critical: false }]);
    // nøyaktig grensen: 6 forsøk kreves bare om grensen er 6
    expect(await tx(t, (c) => listStalledSecurityAlerts(c, t, { stall_attempts: 6, stall_after_ms: 24 * 3_600_000 }))).toEqual([]);
    // høy alder alene er nok (1 ms): også det ferske høye varselet teller, lavalvor og levert aldri
    const byAge = await tx(t, (c) => listStalledSecurityAlerts(c, t, { stall_attempts: 100, stall_after_ms: 1 }));
    expect(byAge).toEqual([{ scope: "org", count: 3, critical: true }, { scope: "platform", count: 1, critical: false }]);
  });
});

describe("D: upsertSecurityAlert er samtidighetssikker og skanner den sammensatte nøkkelen", () => {
  it("12 samtidige upsert med increment mot samme nøkkel gir ÉN rad med antall 12, og nøyaktig én oppretter (FOR UPDATE, retry ved løp, ON CONFLICT; A05, A07, A08, R19)", async () => {
    const t = await freshTenant();
    const key = `event_flood:org:${t}:1`;
    const run = () => tx(t, (c) => upsertSecurityAlert(c, t, candidate(t, { rule_id: "event_flood", dedupe_key: key, severity: "high", count: 1 }), uuid, { increment: true }));
    const outcomes = await Promise.all(Array.from({ length: 12 }, () => run()));
    expect(outcomes.filter((o) => o.created)).toHaveLength(1);
    expect(await rows("SELECT event_count FROM security_alerts WHERE tenant_id = $1 AND dedupe_key = $2", [t, key])).toEqual([{ event_count: 12 }]);
  });

  it("uten increment tas det største antallet, aldri summen, og et lavere antall, lavere alvor eller færre intensjoner senker ingenting", async () => {
    const t = await freshTenant();
    const key = `org_switch_burst:${uuid()}`;
    const base = candidate(t, { rule_id: "org_switch_burst", dedupe_key: key, severity: "high", count: 5, minimum_response: ["notify_owner", "elevate_risk"] });
    await tx(t, (c) => upsertSecurityAlert(c, t, base, uuid));
    const weaker = await tx(t, (c) => upsertSecurityAlert(c, t, { ...base, severity: "medium", count: 3, minimum_response: ["notify_owner"], window: { start: base.window.start, end: new Date(Date.parse(base.window.end) - 60_000).toISOString() } }, uuid));
    expect(weaker).toMatchObject({ created: false, severity_raised: false, intents_added: false });
    expect(weaker.alert).toMatchObject({ severity: "high", event_count: 5, minimum_response: ["notify_owner", "elevate_risk"], window_end: base.window.end });
    const stronger = await tx(t, (c) => upsertSecurityAlert(c, t, { ...base, severity: "critical", count: 9, minimum_response: ["notify_owner", "pause_class_d"] }, uuid));
    expect(stronger).toMatchObject({ created: false, severity_raised: true, intents_added: true });
    expect(stronger.alert).toMatchObject({ severity: "critical", event_count: 9 });
    expect(stronger.alert.minimum_response).toEqual(["notify_owner", "pause_class_d", "elevate_risk"]);
  });

  it("dedupe-nøkkelen skannes segment for segment: et token i en aktør- eller tenant-referanse avvises (secret_detected) og lagrer ingenting; vanlige nøkler passerer (S07)", async () => {
    const t = await freshTenant();
    const token = ["ghp", "_", "A1b2C3d4E5".repeat(4)].join("");
    for (const key of [`auth_failures:org:${t}:person:${token}:2900000`, `${token}:org:${t}`, `x:${token}`]) {
      await expect(tx(t, (c) => upsertSecurityAlert(c, t, candidate(t, { dedupe_key: key }), uuid)), key).rejects.toBeInstanceOf(SecurityEventRejectedError);
    }
    expect(await rows("SELECT count(*)::int AS n FROM security_alerts WHERE tenant_id = $1", [t])).toEqual([{ n: 0 }]);
    for (const ok of [`auth_failures:org:${t}:person:p-1:2900000`, `org_switch_burst:org:${t}:service:svc-1:2900001`, "event_flood:platform:481"]) expect(() => assertNoSecretsInComposedKey(ok), ok).not.toThrow();
    expect(() => assertNoSecretsInComposedKey(`a:${token}`)).toThrow(SecurityEventRejectedError);
  });
});

describe("E: oppslag - dedupe-nøkler, regelvinduet (effektiv tid) og flomvinduet", () => {
  it("findSecurityAlertsByDedupeKeys: det levende varselet foretrekkes, ellers det nyeste løste, ukjent nøkkel gir ingenting", async () => {
    const t = await freshTenant();
    const key = `tenant_escape_attempt:${uuid()}`;
    const first = await put(t, { dedupe_key: key });
    await tx(t, (c) => acknowledgeSecurityAlert(c, t, first.alert_id, PERSON, "mitigated"));
    await tx(t, (c) => resolveSecurityAlert(c, t, first.alert_id, PERSON, "mitigated"));
    const onlyResolved = await tx(t, (c) => findSecurityAlertsByDedupeKeys(c, t, [key, "ukjent:nokkel"]));
    expect(onlyResolved.map((a) => [a.alert_id, a.state])).toEqual([[first.alert_id, "resolved"]]);
    const second = await put(t, { dedupe_key: key });
    const both = await tx(t, (c) => findSecurityAlertsByDedupeKeys(c, t, [key]));
    expect(both.map((a) => [a.alert_id, a.state])).toEqual([[second.alert_id, "open"]]);
    await tx(t, (c) => acknowledgeSecurityAlert(c, t, second.alert_id, PERSON, "mitigated"));
    await tx(t, (c) => resolveSecurityAlert(c, t, second.alert_id, PERSON, "mitigated"));
    const newest = await tx(t, (c) => findSecurityAlertsByDedupeKeys(c, t, [key]));
    expect(newest.map((a) => a.alert_id)).toEqual([second.alert_id]); // to løste: det nyeste
    expect(await tx(t, (c) => findSecurityAlertsByDedupeKeys(c, t, []))).toEqual([]);
  });

  /** Setter inn en hendelse med EKSPLISITTE tidspunkt (stempel-triggeren er av og slås på igjen som ALWAYS): lagringstiden er ellers alltid nå. */
  async function insertRaw(t: string, row: { action?: string; scope?: "org" | "platform"; occurredMs: number; recordedMs: number }): Promise<string> {
    const id = uuid();
    const pool = rig.db.adminPool;
    await pool.query("ALTER TABLE security_events DISABLE TRIGGER security_events_stamp_trg");
    try {
      await pool.query(
        `INSERT INTO security_events (tenant_id, event_id, scope, action, risk, reason, source, actor_kind, actor_ref, correlation_id, occurred_at, recorded_at)
         VALUES ($1, $2, $3, $4, 'low', 'other', 'policy_gateway', 'person', 'p-1', $5, $6::timestamptz, $7::timestamptz)`,
        [t, id, row.scope ?? "org", row.action ?? "class_d.deny", `c-${id.slice(-8)}`, new Date(row.occurredMs).toISOString(), new Date(row.recordedMs).toISOString()]
      );
    } finally {
      await pool.query("ALTER TABLE security_events ENABLE ALWAYS TRIGGER security_events_stamp_trg");
    }
    return id;
  }

  it("loadSecurityEventWindow: effektiv tid (største av hendelsestid og lagringstid minus skjevhet), halvåpent vindu, nyeste først, limit og handlingsfilter (S05, S09, R19)", async () => {
    const t = await freshTenant();
    const T = Date.now();
    const min = 60_000;
    const A = await insertRaw(t, { occurredMs: T - 20 * min, recordedMs: T - 1 * min }); // bakdatert: effektiv T-6 min (skjevhet 5 min)
    const B = await insertRaw(t, { occurredMs: T - 3 * min, recordedMs: T - 3 * min });
    const C = await insertRaw(t, { occurredMs: T - 8 * min, recordedMs: T - 8 * min });
    const D = await insertRaw(t, { occurredMs: T - 10_000, recordedMs: T - 10_000 });
    const E = await insertRaw(t, { occurredMs: T - 10 * min, recordedMs: T - 10 * min }); // nøyaktig `since`: ute (halvåpent)
    const F = await insertRaw(t, { occurredMs: T + 60_000, recordedMs: T }); // nøyaktig `until`: inne
    const other = await insertRaw(t, { action: "org.switch", occurredMs: T - 1000, recordedMs: T - 1000 });
    const old = await insertRaw(t, { occurredMs: T - 30 * min, recordedMs: T - 30 * min });
    const load = async (limit: number, skewMs: number, actions: readonly ("class_d.deny" | "org.switch")[] = ["class_d.deny"]): Promise<string[]> =>
      (await tx(t, (c) => loadSecurityEventWindow(c, t, actions, T - 10 * min, T + 60_000, limit, skewMs))).map((e) => e.event["event_id"] as string);
    expect(await load(100, 5 * min)).toEqual([F, D, B, A, C]); // nyeste EFFEKTIVE tid først; E, old og other er ute
    expect(await load(3, 5 * min)).toEqual([F, D, B]);
    expect(await load(100, 0)).toEqual([F, D, A, B, C]); // uten skjevhet er A effektivt T-1 min
    expect(await load(100, 5 * min, ["org.switch"])).toEqual([other]);
    expect(await load(100, 5 * min, ["class_d.deny", "org.switch"])).toEqual([F, other, D, B, A, C]);
    expect(await load(100, 5 * min)).not.toContain(E);
    expect(await load(100, 5 * min)).not.toContain(old);
    // lagringstiden følger med: recorded_ms er databasens tidspunkt
    const loaded = await tx(t, (c) => loadSecurityEventWindow(c, t, ["class_d.deny"], T - 10 * min, T + 60_000, 100, 5 * min));
    expect(loaded.find((e) => e.event["event_id"] === A)?.recorded_ms).toBe(T - 1 * min);
  });

  it("loadRecentSecurityEventActions: kun egen scope, aldri planens egne hendelser, kun innen flomvinduet på lagringstid, nyeste først og høyst limit", async () => {
    const t = await freshTenant();
    const T = Date.now();
    await insertRaw(t, { action: "class_d.deny", occurredMs: T - 30_000, recordedMs: T - 30_000 });
    await insertRaw(t, { action: "org.switch", occurredMs: T - 20_000, recordedMs: T - 20_000 });
    await insertRaw(t, { action: "device.revoke", scope: "platform", occurredMs: T - 10_000, recordedMs: T - 10_000 });
    await insertRaw(t, { action: "plane.flood", occurredMs: T - 5_000, recordedMs: T - 5_000 });
    await insertRaw(t, { action: "plane.ack_undelivered", occurredMs: T - 4_000, recordedMs: T - 4_000 });
    await insertRaw(t, { action: "auth.login_failed", occurredMs: T - 7_200_000, recordedMs: T - 7_200_000 }); // utenfor flomvinduet (1 time)
    await insertRaw(t, { action: "finance.threshold", occurredMs: T - 3 * 24 * 3_600_000, recordedMs: T - 25_000 }); // gammel hendelsestid, men NY lagringstid: teller (flomvinduet er lagringstid)
    const recent = (scope: "org" | "platform", limit = 100): Promise<string[]> => tx(t, (c) => loadRecentSecurityEventActions(c, t, scope, 3_600_000, limit));
    expect(await recent("org")).toEqual(["org.switch", "finance.threshold", "class_d.deny"]);
    expect(await recent("org", 1)).toEqual(["org.switch"]);
    expect(await recent("platform")).toEqual(["device.revoke"]);
  });
});

describe("F: stempelet er det TREDJE forsvarslaget (D84): lagerfunksjonene avviser selv det recorderen og databasens CHECK ellers ville tatt", () => {
  it("acknowledgeSecurityAlert og resolveSecurityAlert avviser en tjeneste og et system (actor_not_person, ikke en CHECK-feil fra databasen), en ugyldig aktør, en token-lignende referanse og en ukjent årsak; ingenting skrives, og en person går gjennom", async () => {
    const t = await freshTenant();
    const alert = await put(t, { severity: "high" });
    const tokenLike = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const bad: Array<[string, unknown, unknown, string]> = [
      ["tjeneste", { kind: "service", ref: "svc-1" }, "mitigated", "actor_not_person"],
      ["system", { kind: "system", ref: "sys-1" }, "mitigated", "actor_not_person"],
      ["ukjent aktørtype", { kind: "robot", ref: "p-1" }, "mitigated", "invalid_actor"],
      ["ingen aktør", null, "mitigated", "invalid_actor"],
      ["token-lignende referanse", { kind: "person", ref: tokenLike }, "mitigated", "secret_detected"],
      ["ukjent årsak", PERSON, "fordi", "invalid_reason"]
    ];
    for (const [name, actor, reason, code] of bad) {
      // ÅPENT varsel: anerkjenn avvises av stempelet (ikke av tilstanden); resolve ville uansett være en ugyldig tilstand, så stempelfeilen må komme først
      await expect(tx(t, (c) => acknowledgeSecurityAlert(c, t, alert.alert_id, actor as never, reason as never)), `ack: ${name}`).rejects.toMatchObject({ name: "SecurityAlertTransitionError", code });
      await expect(tx(t, (c) => resolveSecurityAlert(c, t, alert.alert_id, actor as never, reason as never)), `resolve: ${name}`).rejects.toMatchObject({ name: "SecurityAlertTransitionError", code });
    }
    expect(await get(t, alert)).toMatchObject({ state: "open", acknowledged: null, resolved: null });
    const acked = await tx(t, (c) => acknowledgeSecurityAlert(c, t, alert.alert_id, PERSON, "mitigated"));
    expect(acked).toMatchObject({ state: "acknowledged" });
    expect(acked.acknowledged).toMatchObject({ by: { kind: "person", ref: "p-1" }, reason_code: "mitigated" });
  });
});
