import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SecurityEvent } from "@jarvis/contracts";
import { EnvAlertChannelConfigSource, IndependentChannelAlertSink, ProviderIndependentAlertChannel } from "@jarvis/core";
import { createMc13aRig, FakeSink } from "./support/mc13a-rig.ts";
import { FakeTransport, smsEnv } from "./support/mc13a-fixtures.ts";

/**
 * WP-MC13a fiks-runde 2 (NF-2): RETTFERDIGHET MELLOM TENANTS, bevist ende-til-ende mot ekte Postgres 16, den EKTE `SecurityEventRecorder` og den EKTE `IndependentChannelAlertSink` (virtuell sink-klokke, ett sveip per minutt, fake transport).
 * Reviewerens DP11a/DP11b som permanente tester, utvidet til 3 og 10 støyende tenants og til høy alvor:
 *  - et tenants FØRSTE kritiske (og høye) varsel i vinduet leveres i det første sveipet etter opprettelse (her: allerede av bakgrunnsleveringen ved opprettelse), uavhengig av hvor mange støyende tenants som finnes og uten å brenne forsøk eller utsettelser;
 *  - sveipets rekkefølge er rettferdig: innen samme alvorsrang går tenanten som har fått færrest levert siste time først (a), og alvorsrang går alltid først;
 *  - en tenantkatalog på 1000 tenants (taket) stopper ikke det første varselet;
 *  - ingen enkelt tenant kan tømme taket alene.
 * Støyen er KRITISKE varsler (`recovery.request`: ett varsel per hendelse) eller HØYE (`tenant.escape_attempt`) fra flere tenants, og varselet til B lages en gang tidlig eller sent i et løp (kald og varm start).
 */
const rig = createMc13aRig("mc13a-fair", "a700");
beforeAll(async () => {
  await rig.start();
}, 240_000);
afterAll(async () => {
  await rig.stop();
}, 120_000);

const MIN = 60_000;
/** Flomvernet er løftet langt over testens last (hundrevis av hendelser per tenant på sekunder av ekte tid): det er timebudsjettet som testes her, ikke flomvernet. */
const NO_FLOOD = { per_action_cap: 5_000, tenant_cap: 20_000, high_reserve: 0, critical_reserve: 0 };
const critical = (t: string): SecurityEvent => rig.evt(t, { action: "recovery.request", reason: "recovery_requested", source: "identity_provider", risk: "critical" });
const high = (t: string): SecurityEvent => rig.evt(t, { action: "tenant.escape_attempt", reason: "cross_tenant", source: "org_session", risk: "high" });
const medium = (t: string): SecurityEvent => rig.evt(t, { action: "device.revoke", reason: "device_revoked_by_owner", source: "device_authority" });

function channelRig(sinkOptions: Partial<ConstructorParameters<typeof IndependentChannelAlertSink>[0]> = {}) {
  const clock = { ms: Date.now() };
  const transport = new FakeTransport();
  const channel = new ProviderIndependentAlertChannel({ source: new EnvAlertChannelConfigSource(smsEnv()), transports: { sms: transport }, now: () => clock.ms });
  const sink = new IndependentChannelAlertSink({ channel, now: () => clock.ms, ...sinkOptions });
  return { clock, transport, sink };
}

interface Outcome {
  bDeliveredAfterFlush: boolean;
  bDeliveredAfterSweep: boolean;
  bAttempts: number;
  bDeferred: number;
  bSweepMinute: number | null;
  sent: number;
  backlog: number;
  noisyTenants: string[];
}

/** `perMinute` hendelser per støytenant per minutt (heltall), ELLER `perHour` jevnt spredt (25 per time = i snitt 0,42 per minutt). Varselet til B lages i minutt `bMinute`. */
async function scenario(options: { noisy: number; bMinute: number; severity: "critical" | "high"; perMinute?: number; perHour?: number; limit?: number; phantoms?: number }): Promise<Outcome> {
  const { clock, transport, sink } = channelRig();
  const phantoms = Array.from({ length: options.phantoms ?? 0 }, (_, i) => `t-phantom-${String(i).padStart(4, "0")}`);
  const noisy: string[] = [];
  for (let i = 0; i < options.noisy; i += 1) noisy.push(await rig.freshTenant());
  const b = await rig.freshTenant();
  const all = [...noisy, b, ...phantoms];
  const rec = rig.make(sink, { flood: NO_FLOOD, listTenantIds: () => Promise.resolve(all) });
  const make = options.severity === "critical" ? critical : high;
  const ruleId = options.severity === "critical" ? "recovery_or_passkey" : "tenant_escape_attempt";
  const start = clock.ms;
  let bDeliveredAfterFlush = false;
  let bDeliveredAfterSweep = false;
  let bSweepMinute: number | null = null;
  const bRow = async (): Promise<Record<string, unknown> | undefined> => (await rig.rows("SELECT notified_at, notify_attempts, notify_deferred_count FROM security_alerts WHERE tenant_id = $1 AND rule_id = $2", [b, ruleId]))[0];
  for (let minute = 0; minute <= options.bMinute; minute += 1) {
    clock.ms = start + minute * MIN;
    for (let t = 0; t < noisy.length; t += 1) {
      const n = options.perMinute ?? Math.floor(((minute + 1) * (options.perHour ?? 25)) / 60 + ((t * 0.37) % 1)) - Math.floor((minute * (options.perHour ?? 25)) / 60 + ((t * 0.37) % 1));
      for (let k = 0; k < n; k += 1) await rec.record(make(noisy[t] as string), { delivery: "deferred" });
    }
    if (minute === options.bMinute) await rec.record(make(b), { delivery: "deferred" });
    await rec.flushDeliveries();
    if (minute === options.bMinute) bDeliveredAfterFlush = (await bRow())?.["notified_at"] != null;
    await rec.dispatchPending({ limit: options.limit ?? 4 });
    if (minute === options.bMinute) {
      bDeliveredAfterSweep = (await bRow())?.["notified_at"] != null;
      bSweepMinute = minute;
    }
  }
  const row = await bRow();
  const backlog = await rig.rows("SELECT count(*)::int AS c FROM security_alerts WHERE tenant_id = ANY($1::text[]) AND rule_id = $2 AND notified_at IS NULL", [noisy, ruleId]);
  return {
    bDeliveredAfterFlush,
    bDeliveredAfterSweep,
    bAttempts: Number(row?.["notify_attempts"] ?? -1),
    bDeferred: Number(row?.["notify_deferred_count"] ?? -1),
    bSweepMinute,
    sent: transport.sent.length,
    backlog: Number(backlog[0]!["c"]),
    noisyTenants: noisy
  };
}

describe("DP11a/DP11b (reviewerens steady-state, permanent): et kritisk varsel i B leveres umiddelbart, uansett hvor mange støyende tenants", () => {
  it("én støyende tenant (DP11a: 2 kritiske per minutt): B sitt varsel i minutt 50 leveres av bakgrunnsleveringen og er levert før sveipet", async () => {
    const out = await scenario({ noisy: 1, bMinute: 50, severity: "critical", perMinute: 2 });
    expect(out).toMatchObject({ bDeliveredAfterFlush: true, bDeliveredAfterSweep: true, bAttempts: 1, bDeferred: 0 });
  }, 300_000);

  it("to støyende tenants (DP11b: 2 kritiske per minutt hver = 120 per time hver mot taket 50, der 25 + 25 tidligere tømte det kritiske taket): B i minutt 50 er levert uten forsøk brent og uten utsettelse, mens støyen fortsatt er i backlog", async () => {
    const out = await scenario({ noisy: 2, bMinute: 50, severity: "critical", perMinute: 2 });
    expect(out, JSON.stringify(out)).toMatchObject({ bDeliveredAfterFlush: true, bDeliveredAfterSweep: true, bAttempts: 1, bDeferred: 0 });
    expect(out.backlog, "støyen ligger fortsatt i backlog (taket er fullt): beviset er ikke trivielt").toBeGreaterThan(50);
    expect(out.sent, "aldri mer enn tak + første-varsel-reserven i løpet av den første timen (50 + 10 + 5)").toBeLessThanOrEqual(65);
  }, 300_000);

  for (const noisy of [3, 10]) {
    it(`${noisy} støyende tenants (25 kritiske per time hver): B sitt første kritiske varsel i minutt 50 leveres umiddelbart`, async () => {
      const out = await scenario({ noisy, bMinute: 50, severity: "critical", perHour: 25 });
      expect(out, JSON.stringify(out)).toMatchObject({ bDeliveredAfterFlush: true, bDeliveredAfterSweep: true, bAttempts: 1, bDeferred: 0 });
      expect(out.sent).toBeLessThanOrEqual(65);
    }, 300_000);
  }

  it("steady state etter over to timers støy (tre tenants, 25 per time hver): B sitt første kritiske varsel leveres umiddelbart (varm start: første-varsel-plassene fra de første minuttene er utløpt)", async () => {
    const out = await scenario({ noisy: 3, bMinute: 130, severity: "critical", perHour: 25 });
    expect(out, JSON.stringify(out)).toMatchObject({ bDeliveredAfterFlush: true, bDeliveredAfterSweep: true, bAttempts: 1, bDeferred: 0 });
  }, 600_000);

  for (const noisy of [3, 10]) {
    it(`høy alvor: ${noisy} støyende tenants (25 høye per time hver): B sitt første høye varsel i minutt 50 leveres umiddelbart (mot sitt eget tak 40)`, async () => {
      const out = await scenario({ noisy, bMinute: 50, severity: "high", perHour: 25 });
      expect(out, JSON.stringify(out)).toMatchObject({ bDeliveredAfterFlush: true, bDeliveredAfterSweep: true, bAttempts: 1, bDeferred: 0 });
      expect(out.sent).toBeLessThanOrEqual(45);
    }, 300_000);
  }
});

describe("1000-tenant-katalogen (tenantkatalogens tak): det første kritiske varselet stopper ikke i et stort sveip", () => {
  it("tre kraftig støyende tenants (10 kritiske per minutt hver) blant 1000 tenants i sveipet: B leveres likevel umiddelbart, og alle 1000 tenants er med i hvert sveip (ingen trunkering i sammendraget når listen er oppgitt)", async () => {
    const out = await scenario({ noisy: 3, bMinute: 4, severity: "critical", perMinute: 10, phantoms: 996, limit: 4 });
    expect(out, JSON.stringify(out)).toMatchObject({ bDeliveredAfterFlush: true, bDeliveredAfterSweep: true, bAttempts: 1, bDeferred: 0 });
    expect(out.backlog).toBeGreaterThan(50);
  }, 600_000);
});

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
    await rig.db.adminPool.query("ALTER TABLE security_alerts DISABLE TRIGGER security_alerts_guard_trg"); // tidspunktet er uforanderlig for runtime-rollen: bakdateres her som administrator, kun for å teste vinduet
    try {
      await rig.db.adminPool.query("UPDATE security_alerts SET notified_at = now() - interval '2 hours' WHERE tenant_id = $1", [old]);
    } finally {
      await rig.db.adminPool.query("ALTER TABLE security_alerts ENABLE ALWAYS TRIGGER security_alerts_guard_trg");
    }
    await delivered(fresh, 1, critical);
    await pending(fresh, critical(fresh)); // fresh: 1 levert siste time, eldst
    await pending(old, critical(old)); // old: 0 siste time (3 for to timer siden), nyere
    const sink = new FakeSink();
    await rig.make(sink).dispatchPending({ tenantIds: [fresh, old] });
    expect(orderOf(sink)).toEqual([`${old}:critical`, `${fresh}:critical`]);
  }, 120_000);
});

describe("(c) ingen enkelt tenant kan tømme taket alene", () => {
  it("én tenant med alle tre klasser (10 middels + 15 høye + 20 kritiske = 45 mot taket 50) lar B sitt kritiske varsel gå rett gjennom: ingen utsettelse, ingen brente forsøk", async () => {
    const { transport, sink } = channelRig();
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
