import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SecurityEvent } from "@jarvis/contracts";
import { EnvAlertChannelConfigSource, IndependentChannelAlertSink, ProviderIndependentAlertChannel } from "@jarvis/core";
import { createMc13aRig, FakeSink } from "./support/mc13a-rig.ts";
import { FakeTransport, smsEnv } from "./support/mc13a-fixtures.ts";

/**
 * WP-MC13a fiks-runde 2 (NF-2 a og c): sveipets RETTFERDIGE REKKEFØLGE og at INGEN ENKELT TENANT kan tømme taket alene, mot ekte Postgres 16 og den ekte recorderen. (Steady-state-beviset for at et tenants første varsel kommer frem ligger i
 * `wpmc13a-fairness`; her er rekkefølgen og delbudsjettene, i en egen fil så de kan mutantsjekkes raskt.)
 *  - alvorsrang går ALLTID først (kritisk, høy, så resten);
 *  - innen samme rang går tenanten med FÆRREST levert siste time (per rang, lest fra databasen) først, så eldste varsel, så tenant-id og varsel-id (deterministisk);
 *  - én tenant med alle tre klasser tar høyst 10 + 15 + 20 = 45 av taket 50: den kan ikke tømme det alene.
 */
const rig = createMc13aRig("mc13a-ford", "a710");
beforeAll(async () => {
  await rig.start();
}, 240_000);
afterAll(async () => {
  await rig.stop();
}, 120_000);

const NO_FLOOD = { per_action_cap: 5_000, tenant_cap: 20_000, high_reserve: 0, critical_reserve: 0 };
const critical = (t: string): SecurityEvent => rig.evt(t, { action: "recovery.request", reason: "recovery_requested", source: "identity_provider", risk: "critical" });
const high = (t: string): SecurityEvent => rig.evt(t, { action: "tenant.escape_attempt", reason: "cross_tenant", source: "org_session", risk: "high" });
const medium = (t: string): SecurityEvent => rig.evt(t, { action: "device.revoke", reason: "device_revoked_by_owner", source: "device_authority" });

describe("(a) rettferdig sveiprekkefølge: alvorsrang først, så færrest leverte siste time, så eldste", () => {
  const orderOf = (sink: FakeSink): string[] => sink.calls.map((c) => `${c.scope.kind === "org" ? c.scope.tenant_id : "platform"}:${c.severity}`);
  async function pending(t: string, ...events: SecurityEvent[]): Promise<void> {
    const none = rig.make(null);
    for (const e of events) await none.record(e);
    await rig.makeDue(t);
  }
  async function delivered(t: string, n: number, make: (t: string) => SecurityEvent): Promise<void> {
    const ok = rig.make(new FakeSink());
    for (let i = 0; i < n; i += 1) await ok.record(make(t));
  }
  /** Kun test: gir ALLE ventende varsler i de oppgitte tenantene nøyaktig samme `created_at` (ett statement, samme `now()`; tidspunktet er uforanderlig for runtime-rollen, så det settes som administrator), så rekkefølgen faller helt ned til tenant-id og varsel-id. */
  async function sameCreatedAt(...tenants: string[]): Promise<void> {
    await rig.db.adminPool.query("ALTER TABLE security_alerts DISABLE TRIGGER security_alerts_guard_trg");
    try {
      await rig.db.adminPool.query("UPDATE security_alerts SET created_at = date_trunc('second', now()) - interval '10 minutes' WHERE tenant_id = ANY($1::text[]) AND notified_at IS NULL", [tenants]);
    } finally {
      await rig.db.adminPool.query("ALTER TABLE security_alerts ENABLE ALWAYS TRIGGER security_alerts_guard_trg");
    }
  }
  /** Kun test: bakdaterer `notified_at` på tenantens LEVERTE varsler (tidspunktet er uforanderlig for runtime-rollen, så det settes som administrator). Rettferdighetstelleren bruker databasens `now()`, ikke en virtuell klokke: vinduet testes derfor med bakdatering. */
  async function backdateNotified(t: string, interval: string): Promise<void> {
    await rig.db.adminPool.query("ALTER TABLE security_alerts DISABLE TRIGGER security_alerts_guard_trg");
    try {
      await rig.db.adminPool.query("UPDATE security_alerts SET notified_at = now() - $2::interval WHERE tenant_id = $1 AND notified_at IS NOT NULL", [t, interval]);
    } finally {
      await rig.db.adminPool.query("ALTER TABLE security_alerts ENABLE ALWAYS TRIGGER security_alerts_guard_trg");
    }
  }

  it("innen samme rang går tenanten med færrest leverte siste time først, selv om dens varsel er NYERE (ren eldste-først ga hver frigjorte plass til tenanten med det eldste backloggen)", async () => {
    const [busy, quiet] = [await rig.freshTenant(), await rig.freshTenant()];
    await delivered(busy, 2, critical); // busy har fått to kritiske levert siste time
    await pending(busy, critical(busy)); // busys ventende varsel er det ELDSTE
    await pending(quiet, critical(quiet)); // quiets er nyere, men quiet har fått ingenting levert
    const sink = new FakeSink();
    await rig.make(sink).dispatchPending({ tenantIds: [busy, quiet] });
    expect(orderOf(sink)).toEqual([`${quiet}:critical`, `${busy}:critical`]);
  }, 120_000);

  it("ved lik leveringstelling avgjør eldste varsel, så tenant-id: rekkefølgen er deterministisk", async () => {
    const [a, b, c] = [await rig.freshTenant(), await rig.freshTenant(), await rig.freshTenant()];
    await pending(b, critical(b)); // eldst
    await pending(c, critical(c));
    await pending(a, critical(a)); // nyest
    const sink = new FakeSink();
    await rig.make(sink).dispatchPending({ tenantIds: [a, b, c] });
    expect(orderOf(sink)).toEqual([`${b}:critical`, `${c}:critical`, `${a}:critical`]);
  }, 120_000);

  it("leveringstellingen er et ANTALL, ikke ja/nei: en tenant med to leverte kritiske går ETTER en tenant med ett levert kritisk, selv om dens ventende varsel er eldst (en ja/nei-telling gir likt og lar eldste varsel avgjøre)", async () => {
    const [two, one] = [await rig.freshTenant(), await rig.freshTenant()];
    await delivered(two, 2, critical);
    await delivered(one, 1, critical);
    await pending(two, critical(two)); // eldst
    await pending(one, critical(one)); // nyere
    const sink = new FakeSink();
    await rig.make(sink).dispatchPending({ tenantIds: [two, one] });
    expect(orderOf(sink)).toEqual([`${one}:critical`, `${two}:critical`]);
  }, 120_000);

  it("ved lik rang, lik telling OG likt opprettelsestidspunkt avgjør tenant-id (lavest først), uansett i hvilken rekkefølge varslene ble laget og tenantene oppgis", async () => {
    const sorted = [await rig.freshTenant(), await rig.freshTenant(), await rig.freshTenant()].sort();
    const [lo, mid, hi] = [sorted[0] as string, sorted[1] as string, sorted[2] as string];
    for (const t of [hi, lo, mid]) await pending(t, critical(t)); // laget i «feil» rekkefølge
    await sameCreatedAt(lo, mid, hi);
    const sink = new FakeSink();
    await rig.make(sink).dispatchPending({ tenantIds: [mid, hi, lo] });
    expect(orderOf(sink)).toEqual([`${lo}:critical`, `${mid}:critical`, `${hi}:critical`]);
  }, 120_000);

  it("ved full likhet i samme tenant (rang, telling og opprettelsestidspunkt) avgjør varsel-id (lavest først): rekkefølgen er helt deterministisk", async () => {
    const t = await rig.freshTenant();
    await pending(t, critical(t), critical(t)); // to hendelser: to enkeltvarsler (tre ville i tillegg krysset en terskelregel)
    await sameCreatedAt(t);
    // (uten kanal lager recorderen i tillegg et kanalfeil-varsel som ikke skal meldes; kun de to kritiske er kandidater)
    const ids = (await rig.rows("SELECT alert_id FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'recovery_or_passkey' AND notified_at IS NULL", [t])).map((r) => String(r["alert_id"])).sort();
    expect(ids).toHaveLength(2);
    const sink = new FakeSink();
    await rig.make(sink).dispatchPending({ tenantIds: [t] });
    expect(sink.calls.map((c) => c.alert_id)).toEqual(ids);
  }, 120_000);

  it("alvorsrang går ALLTID først: et kritisk varsel i en tenant som har fått mye levert går foran et middels varsel i en tenant som ikke har fått noe", async () => {
    const [busy, quiet] = [await rig.freshTenant(), await rig.freshTenant()];
    await delivered(busy, 4, critical);
    await pending(quiet, medium(quiet));
    await pending(busy, critical(busy));
    const sink = new FakeSink();
    await rig.make(sink).dispatchPending({ tenantIds: [quiet, busy] });
    expect(orderOf(sink)).toEqual([`${busy}:critical`, `${quiet}:medium`]);
  }, 120_000);

  it("leveringstellingen er per alvorsrang: en tenant med tre leverte KRITISKE og et ventende høyt varsel går foran en tenant med ett levert HØYT varsel (telling over alle ranger ville snudd rekkefølgen)", async () => {
    const [x, y] = [await rig.freshTenant(), await rig.freshTenant()];
    await delivered(x, 3, critical);
    await delivered(y, 1, high);
    await pending(y, high(y)); // y: 1 høy levert, og dens ventende varsel er det ELDSTE (eldste-først ville gitt y først)
    await pending(x, high(x)); // x: 0 høye levert (men 3 kritiske)
    const sink = new FakeSink();
    await rig.make(sink).dispatchPending({ tenantIds: [y, x] });
    expect(orderOf(sink)).toEqual([`${x}:high`, `${y}:high`]);
  }, 120_000);

  it("kun varsler levert i den siste timen teller (et varsel levert for mer enn en time siden gir ingen fordel eller ulempe)", async () => {
    const [old, fresh] = [await rig.freshTenant(), await rig.freshTenant()];
    await delivered(old, 3, critical);
    await backdateNotified(old, "2 hours");
    await delivered(fresh, 1, critical);
    await pending(fresh, critical(fresh)); // fresh: 1 levert siste time, eldst
    await pending(old, critical(old)); // old: 0 siste time (3 for to timer siden), nyere
    const sink = new FakeSink();
    await rig.make(sink).dispatchPending({ tenantIds: [fresh, old] });
    expect(orderOf(sink)).toEqual([`${old}:critical`, `${fresh}:critical`]);
  }, 120_000);

  it("NF-14 (R03): vinduet er nøyaktig én time: et varsel levert for 59 minutter siden teller, et levert for 61 minutter siden gjør det ikke (et vindu på 30 minutter eller på 90 minutter feller testen)", async () => {
    const [inside, outside] = [await rig.freshTenant(), await rig.freshTenant()];
    await delivered(inside, 1, critical);
    await backdateNotified(inside, "59 minutes");
    await delivered(outside, 2, critical);
    await backdateNotified(outside, "61 minutes");
    await pending(inside, critical(inside)); // inside: 1 levert siste time (59 min siden), og dens ventende varsel er det ELDSTE
    await pending(outside, critical(outside)); // outside: 0 siste time (to levert for 61 min siden), nyere
    const sink = new FakeSink();
    await rig.make(sink).dispatchPending({ tenantIds: [inside, outside] });
    expect(orderOf(sink)).toEqual([`${outside}:critical`, `${inside}:critical`]);
  }, 120_000);

  it("NF-14 (A04): leveringstellingen gjelder også rang 2 (middels og lav): tenanten med færrest leverte middels varsler siste time går først, selv om dens varsel er NYERE", async () => {
    const [busy, quiet] = [await rig.freshTenant(), await rig.freshTenant()];
    await delivered(busy, 2, medium); // busy har fått to middels varsler levert siste time
    await pending(busy, medium(busy)); // busys ventende varsel er det ELDSTE
    await pending(quiet, medium(quiet)); // quiets er nyere, men quiet har fått ingenting levert
    const sink = new FakeSink();
    await rig.make(sink).dispatchPending({ tenantIds: [busy, quiet] });
    expect(orderOf(sink)).toEqual([`${quiet}:medium`, `${busy}:medium`]);
  }, 120_000);

  it("en tenant uten kandidater koster ingen ekstra leveringstelling, og en tenant uten leverte varsler regnes som 0 (ingen feil, ingen NaN i rekkefølgen)", async () => {
    const [idle, waiting] = [await rig.freshTenant(), await rig.freshTenant()];
    await pending(waiting, critical(waiting));
    const sink = new FakeSink();
    const summary = await rig.make(sink).dispatchPending({ tenantIds: [idle, waiting] });
    expect(orderOf(sink)).toEqual([`${waiting}:critical`]);
    expect(summary).toMatchObject({ attempted: 1, delivered: 1, failed: 0 });
  }, 120_000);
});

describe("(c) ingen enkelt tenant kan tømme taket alene", () => {
  it("én tenant med alle tre klasser (10 middels + 15 høye + 20 kritiske = 45 mot taket 50) lar B sitt kritiske varsel gå rett gjennom: ingen utsettelse, ingen brente forsøk", async () => {
    const clock = { ms: Date.now() };
    const transport = new FakeTransport();
    const channel = new ProviderIndependentAlertChannel({ source: new EnvAlertChannelConfigSource(smsEnv()), transports: { sms: transport }, now: () => clock.ms });
    const sink = new IndependentChannelAlertSink({ channel, now: () => clock.ms });
    const [a, b] = [await rig.freshTenant(), await rig.freshTenant()];
    const rec = rig.make(sink, { flood: NO_FLOOD });
    for (let i = 0; i < 12; i += 1) await rec.record(medium(a));
    for (let i = 0; i < 20; i += 1) await rec.record(high(a));
    for (let i = 0; i < 25; i += 1) await rec.record(critical(a));
    expect(transport.sent.length).toBe(45); // 10 + 15 + 20: delbudsjettene binder, ikke det globale taket
    const res = rig.recorded(await rec.record(critical(b)));
    expect(res.delivery).toMatchObject({ attempted: 1, delivered: 1, deferred: 0 });
    const [row] = await rig.rows("SELECT notified_at, notify_attempts, notify_deferred_count FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'recovery_or_passkey'", [b]);
    expect(row).toMatchObject({ notify_attempts: 1, notify_deferred_count: 0 });
    expect(row!["notified_at"]).not.toBeNull();
  }, 120_000);
});
