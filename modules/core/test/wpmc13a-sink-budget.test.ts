import { describe, expect, it, vi } from "vitest";
import type { SecurityRisk } from "@jarvis/contracts";
import {
  EnvAlertChannelConfigSource, IndependentChannelAlertSink, ProviderIndependentAlertChannel, type IndependentChannelAlertSinkOptions, type SecurityAlertNotification
} from "@jarvis/core";
import { FakeTransport, smsEnv } from "./support/mc13a-fixtures.ts";

/**
 * WP-MC13a fiks-runde 1 (review B HIGH-1, A-F1) og fiks-runde 2 (NF-2, NF-8): ALVORSBEVISST, RETTFERDIG TIMEBUDSJETT i `IndependentChannelAlertSink` (rene tester, virtuell klokke, ingen nettverk).
 *  - tredelte tak: middels/lav bruker grunnbudsjettet (30/t), høy kan i tillegg bruke høy-reserven (+10), kritisk kan i tillegg bruke kritisk-reserven (+10): lavalvor kan ALDRI bruke reservene;
 *  - delbudsjett per tenant og klasse (lav 10, høy 15, kritisk 20 per time): ingen tenant tømmer det globale, og to tenants kan ikke tømme et tak alene;
 *  - NF-2: første-varsel-reserve (5 høye og 10 kritiske plasser per time, høyst 2 per tenant og klasse) som kun tenants som ikke er støyende kan bruke: et tenants første varsel kommer frem selv når taket er fullt av andres støy;
 *  - glidende vindu på nøyaktig én time, en mislykket sending frigir plassen (et ukjent utfall beholder den, høyst én plass per varsel), og alle tall er konfigurerbare med validerte grenser.
 */
const T0 = Date.parse("2026-12-03T12:00:00.000Z");
const HOUR = 3_600_000;
const MIN = 60_000;

function notification(severity: SecurityRisk, tenant: string, i: number): SecurityAlertNotification {
  return {
    alert_id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    scope: { kind: "org", tenant_id: tenant },
    rule_id: severity === "critical" ? "recovery_or_passkey" : severity === "high" ? "tenant_escape_attempt" : "device_change",
    severity,
    intents: ["notify_owner"],
    correlation_id: `c-${i}`,
    occurred_at: "2026-12-03T12:00:00.000Z"
  };
}

function rig(options: Partial<IndependentChannelAlertSinkOptions> = {}) {
  const clock = { ms: T0 };
  const transport = new FakeTransport();
  const channel = new ProviderIndependentAlertChannel({ source: new EnvAlertChannelConfigSource(smsEnv()), transports: { sms: transport }, now: () => clock.ms });
  const sink = new IndependentChannelAlertSink({ channel, now: () => clock.ms, ...options });
  let n = 0;
  /** Et NYTT varsel (egen id) for tenanten. */
  const send = async (severity: SecurityRisk, tenant: string) => {
    n += 1;
    return sink.deliver(notification(severity, tenant, n));
  };
  /** Det SAMME varselet på nytt (samme id): et nytt forsøk på et varsel som ikke ble levert. */
  const sendAgain = async (severity: SecurityRisk, tenant: string, id: number) => sink.deliver(notification(severity, tenant, id));
  return { clock, transport, sink, send, sendAgain, next: () => n + 1 };
}
const LIMITED = { ok: false, code: "delivery_rate_limited" } as const;
const OK = { ok: true } as const;

describe("A: tredelte tak (standard 30/40/50 per time)", () => {
  it("middels/lav stopper på grunnbudsjettet (30), høy på 40 og kritisk på 50: reservene kan aldri brukes av lavalvor", async () => {
    const { send, transport } = rig();
    // 30 middels fra tre tenants (10 hver: innenfor delbudsjettet)
    for (let i = 0; i < 30; i += 1) expect(await send("medium", `t-low-${i % 3}`), `lav ${i}`).toEqual(OK);
    expect(await send("medium", "t-low-3")).toEqual(LIMITED);
    expect(await send("low", "t-low-4")).toEqual(LIMITED);
    // høy kan bruke høy-reserven (10 til), fra to tenants som blir støyende (fem varsler hver)
    for (let i = 0; i < 10; i += 1) expect(await send("high", `t-high-${i % 2}`), `høy ${i}`).toEqual(OK);
    expect(await send("high", "t-high-0")).toEqual(LIMITED); // støyende tenant: ingen første-varsel-reserve (NF-2), taket 40 stopper den
    // kritisk kan bruke kritisk-reserven (10 til)
    for (let i = 0; i < 10; i += 1) expect(await send("critical", `t-crit-${i % 2}`), `kritisk ${i}`).toEqual(OK);
    expect(await send("critical", "t-crit-0")).toEqual(LIMITED); // støyende tenant: taket 50 stopper den
    expect(transport.sent).toHaveLength(50);
  });

  it("en lavalvor-flom kan ikke ta plassen til et kritisk varsel i en ANNEN tenant (B HIGH-1: 30 middels fra én tenant, så kritisk i en annen)", async () => {
    const { send, transport } = rig();
    const results: unknown[] = [];
    for (let i = 0; i < 30; i += 1) results.push(await send("medium", "t-noisy"));
    expect(results.filter((r) => (r as { ok: boolean }).ok)).toHaveLength(10); // delbudsjettet per tenant (lav 10/t)
    expect(await send("critical", "t-victim")).toEqual(OK);
    expect(transport.sent).toHaveLength(11);
    expect(transport.sent[10]?.text).toContain("KRITISK");
  });

  it("en høy-alvor-storm fra én tenant tar høyst sitt delbudsjett (15/t) og etterlater plass til kritisk i en annen tenant", async () => {
    const { send } = rig();
    const ok = [];
    for (let i = 0; i < 40; i += 1) ok.push((await send("high", "t-noisy")).ok);
    expect(ok.filter(Boolean)).toHaveLength(15);
    expect(await send("critical", "t-victim")).toEqual(OK);
  });

  it("alle tre klasser fra SAMME tenant: delbudsjettene gjelder per klasse (10 lav + 15 høy + 20 kritisk = 45), og en tenant kan aldri tømme det globale taket (50) alene", async () => {
    const { send, transport } = rig();
    let sent = 0;
    for (let i = 0; i < 15; i += 1) if ((await send("medium", "t-x")).ok) sent += 1;
    expect(sent).toBe(10);
    for (let i = 0; i < 25; i += 1) if ((await send("high", "t-x")).ok) sent += 1;
    expect(sent).toBe(25);
    for (let i = 0; i < 30; i += 1) if ((await send("critical", "t-x")).ok) sent += 1;
    expect(sent).toBe(45); // delbudsjettene binder (10 + 15 + 20), ikke det globale taket: de fem siste plassene er andre tenants'
    expect(transport.sent).toHaveLength(45);
    for (let i = 0; i < 5; i += 1) expect(await send("critical", `t-y-${i}`), `en annen tenant ${i}`).toEqual(OK);
    expect(transport.sent).toHaveLength(50);
  });

  it("plattform-scope er sin egen tenantnøkkel (ikke en org-tenant)", async () => {
    const { sink, transport } = rig({ perTenantLowPerHour: 1 });
    const platform = { ...notification("medium", "t-ignored", 900), scope: { kind: "platform" as const } };
    expect(await sink.deliver(platform)).toEqual(OK);
    expect(await sink.deliver({ ...platform, alert_id: "00000000-0000-4000-8000-000000000901" })).toEqual(LIMITED);
    expect(await sink.deliver(notification("medium", "t-ignored", 902))).toEqual(OK); // org-tenant har eget delbudsjett
    expect(transport.sent).toHaveLength(2);
  });

  it("en avvisning (rate limited) når aldri kanalen og bruker ingen plass", async () => {
    const { send, transport } = rig({ maxPerHour: 1, perTenantLowPerHour: 1 });
    expect(await send("medium", "t-a")).toEqual(OK);
    for (let i = 0; i < 5; i += 1) expect(await send("medium", "t-a")).toEqual(LIMITED);
    expect(transport.sent).toHaveLength(1);
  });
});

describe("B: glidende vindu, plassfrigjøring og samtidighet", () => {
  it("vinduet er nøyaktig én time: ved +1 t - 1 ms er platsen fortsatt tatt, ved +1 t er den fri (alder lik vinduet er utløpt)", async () => {
    const { send, clock } = rig({ maxPerHour: 2, highReservePerHour: 0, criticalReservePerHour: 0, perTenantLowPerHour: 5 });
    expect((await send("medium", "t-a")).ok).toBe(true);
    expect((await send("medium", "t-a")).ok).toBe(true);
    expect(await send("medium", "t-a")).toEqual(LIMITED);
    clock.ms = T0 + HOUR - 1;
    expect(await send("medium", "t-a")).toEqual(LIMITED);
    clock.ms = T0 + HOUR;
    expect((await send("medium", "t-a")).ok).toBe(true);
  });

  it("en mislykket sending (avvist av leverandøren) frigir plassen; et UKJENT utfall beholder den (meldingen kan ha gått ut)", async () => {
    const { send, transport } = rig({ maxPerHour: 2, highReservePerHour: 0, criticalReservePerHour: 0 });
    transport.next = [{ ok: false, code: "transport_rejected" }, { ok: false, code: "transport_outcome_unknown" }, { ok: false, code: "transport_outcome_unknown" }];
    expect(await send("medium", "t-a")).toEqual({ ok: false, code: "transport_rejected" }); // frigitt
    expect(await send("medium", "t-b")).toEqual({ ok: false, code: "transport_outcome_unknown" }); // beholdt (1/2)
    expect(await send("medium", "t-c")).toEqual({ ok: false, code: "transport_outcome_unknown" }); // beholdt (2/2)
    expect(await send("medium", "t-d")).toEqual(LIMITED);
  });

  it("100 parallelle leveranser fra 20 tenants (delbudsjett 10) holder seg innenfor taket (30 for middels)", async () => {
    const { sink, transport } = rig();
    const results = await Promise.all(Array.from({ length: 100 }, (_, i) => sink.deliver(notification("medium", `t-${i % 20}`, i + 1))));
    expect(results.filter((r) => r.ok)).toHaveLength(30);
    expect(transport.sent).toHaveLength(30);
  });

  it("et allerede avbrutt signal sender ingenting og bruker ingen plass; signalet gis videre til kanalen og transporten", async () => {
    const { sink, transport } = rig({ maxPerHour: 1, highReservePerHour: 0, criticalReservePerHour: 0 });
    const aborted = AbortSignal.abort(new Error("delivery_timeout"));
    expect(await sink.deliver(notification("medium", "t-a", 1), { signal: aborted })).toEqual({ ok: false, code: "delivery_timeout" });
    expect(transport.sent).toHaveLength(0);
    const live = new AbortController();
    expect(await sink.deliver(notification("medium", "t-a", 2), { signal: live.signal })).toEqual(OK);
    expect(transport.signals[0]).toBe(live.signal);
    expect(await sink.deliver(notification("medium", "t-a", 3))).toEqual(LIMITED); // plassen fra det første forsøket ble ikke brukt, den andre tok den
  });
});

describe("C: konfigurasjon med validerte grenser og dokumenterte standarder", () => {
  const channel = new ProviderIndependentAlertChannel({ source: new EnvAlertChannelConfigSource(smsEnv()), transports: {} });
  const KEYS = [
    "maxPerHour", "highReservePerHour", "criticalReservePerHour", "perTenantLowPerHour", "perTenantHighPerHour", "perTenantCriticalPerHour", "firstAlertReserveCriticalPerHour", "firstAlertReserveHighPerHour", "firstAlertsPerTenantPerHour"
  ] as const;
  it("ugyldige tall avvises (kode, ikke verdi): negativt, ikke-heltall, NaN, for stort, feil type; 0 avvises der minimum er 1", () => {
    for (const key of KEYS) {
      for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 10_001, "30" as unknown as number]) {
        expect(() => new IndependentChannelAlertSink({ channel, [key]: bad }), `${key}=${String(bad)}`).toThrow(RangeError);
      }
    }
    for (const key of ["maxPerHour", "perTenantLowPerHour", "perTenantHighPerHour", "perTenantCriticalPerHour", "firstAlertsPerTenantPerHour"] as const) expect(() => new IndependentChannelAlertSink({ channel, [key]: 0 }), key).toThrow(RangeError);
    expect(() => new IndependentChannelAlertSink({ channel, highReservePerHour: 0, criticalReservePerHour: 0, firstAlertReserveCriticalPerHour: 0, firstAlertReserveHighPerHour: 0 })).not.toThrow();
    for (const key of KEYS) expect(() => new IndependentChannelAlertSink({ channel, [key]: 10_000 }), `${key}=10000`).not.toThrow();
  });

  it("standardene er 30/10/10 globalt (tak 30/40/50), 10/15/20 per tenant og første-varsel-reserve 5 høye og 10 kritiske (høyst 2 per tenant)", async () => {
    // takene (uten første-varsel-reserven, så de stå rent): lav 30, høy 40, kritisk 50
    const bare = rig({ firstAlertReserveCriticalPerHour: 0, firstAlertReserveHighPerHour: 0 });
    let low = 0;
    for (let i = 0; i < 60; i += 1) if ((await bare.send("medium", `t-${i % 6}`)).ok) low += 1;
    expect(low).toBe(30);
    let high = 0;
    for (let i = 0; i < 60; i += 1) if ((await bare.send("high", `h-${i % 6}`)).ok) high += 1;
    expect(high).toBe(10);
    let critical = 0;
    for (let i = 0; i < 60; i += 1) if ((await bare.send("critical", `c-${i % 6}`)).ok) critical += 1;
    expect(critical).toBe(10);
    // per tenant: én tenant alene tar 10 lav, 15 høy og 20 kritisk (de globale takene er ikke nådd)
    const solo = rig();
    for (const [severity, expected] of [["medium", 10], ["high", 15], ["critical", 20]] as const) {
      let ok = 0;
      for (let i = 0; i < 40; i += 1) if ((await solo.send(severity, "t-solo")).ok) ok += 1;
      expect(ok, severity).toBe(expected);
    }
    // første-varsel-reserven: med taket fullt (tre støyende tenants à 20 + 20 + 10 kritiske) slipper 10 nye tenants gjennom, den ellevte ikke; for høye 5
    const full = rig();
    for (const [tenant, n] of [["n-0", 20], ["n-1", 20], ["n-2", 10]] as const) for (let i = 0; i < n; i += 1) await full.send("critical", tenant);
    let fresh = 0;
    for (let i = 0; i < 20; i += 1) if ((await full.send("critical", `new-${i}`)).ok) fresh += 1;
    expect(fresh).toBe(10);
    const highFull = rig();
    for (let i = 0; i < 30; i += 1) await highFull.send("medium", `l-${i % 3}`);
    for (let i = 0; i < 10; i += 1) await highFull.send("high", `hn-${i % 2}`);
    let freshHigh = 0;
    for (let i = 0; i < 20; i += 1) if ((await highFull.send("high", `hnew-${i}`)).ok) freshHigh += 1;
    expect(freshHigh).toBe(5);
  });
});

describe("D (NF-2): første-varsel-reserven: et tenants første varsler kommer frem selv når taket er fullt av andre tenants' støy", () => {
  /** Fyller det kritiske taket (50) med tre støyende tenants (20 + 20 + 10 forskjellige varsler: alle har lagt frem langt flere enn to). */
  async function fillCriticalCeiling(r: ReturnType<typeof rig>): Promise<void> {
    for (const [tenant, n] of [["t-noisy-0", 20], ["t-noisy-1", 20], ["t-noisy-2", 10]] as const) for (let i = 0; i < n; i += 1) expect(await r.send("critical", tenant), `${tenant} ${i}`).toEqual(OK);
    expect(r.transport.sent).toHaveLength(50);
  }

  it("kritisk: taket er fullt av støyende tenants; ti nye tenants får hver sitt første kritiske varsel gjennom, den ellevte venter, og en støyende tenant kommer ikke inn", async () => {
    const r = rig();
    await fillCriticalCeiling(r);
    expect(await r.send("critical", "t-noisy-2"), "støyende (ti forskjellige varsler), men delbudsjettet (20) er ikke brukt opp: avvist fordi tenanten ikke er ny").toEqual(LIMITED);
    for (let i = 0; i < 10; i += 1) expect(await r.send("critical", `t-new-${i}`), `ny tenant ${i}`).toEqual(OK);
    expect(r.transport.sent).toHaveLength(60); // 50 + 10: det absolutte tallet ved siden av første-varsel-reserven
    expect(await r.send("critical", "t-new-10"), "reserven (10) er brukt opp: ventende, ikke tapt").toEqual(LIMITED);
    expect(r.transport.sent).toHaveLength(60);
  });

  it("høy: samme regel med EGEN pulje (5): kritisk og høy tar aldri hverandres første-varsel-plasser", async () => {
    const r = rig();
    for (let i = 0; i < 30; i += 1) await r.send("medium", `t-low-${i % 3}`);
    for (let i = 0; i < 10; i += 1) await r.send("high", `t-high-${i % 2}`); // høy-taket (40) er fullt av to støyende tenants
    expect(await r.send("high", "t-high-0")).toEqual(LIMITED);
    for (let i = 0; i < 5; i += 1) expect(await r.send("high", `t-hnew-${i}`), `ny høy ${i}`).toEqual(OK);
    expect(await r.send("high", "t-hnew-5"), "høy-puljen (5) er brukt opp").toEqual(LIMITED);
    // kritisk er en annen klasse med et høyere tak (50): totalen er 45, så vanlig kritisk går rett gjennom; fyll resten og bruk den kritiske puljen
    for (let i = 0; i < 5; i += 1) expect(await r.send("critical", "t-cnoisy"), `kritisk fyll ${i}`).toEqual(OK);
    expect(r.transport.sent).toHaveLength(50);
    for (let i = 0; i < 10; i += 1) expect(await r.send("critical", `t-cnew-${i}`), `ny kritisk ${i}`).toEqual(OK);
    expect(await r.send("critical", "t-cnew-10")).toEqual(LIMITED);
    expect(await r.send("high", "t-hnew-6"), "høy-puljen er fortsatt tom selv om kritisk brukte sin").toEqual(LIMITED);
  });

  it("lavalvor bruker aldri første-varsel-reserven (en stille tenant med et første middels varsel stoppes av taket)", async () => {
    const r = rig({ maxPerHour: 2 });
    expect(await r.send("medium", "t-a")).toEqual(OK);
    expect(await r.send("medium", "t-b")).toEqual(OK);
    expect(await r.send("medium", "t-fresh")).toEqual(LIMITED);
    expect(await r.send("low", "t-fresh-2")).toEqual(LIMITED);
  });

  it("høyst to første-varsel-plasser per tenant og klasse: det TREDJE forskjellige varselet gjør tenanten støyende (også for de to første, som ikke sendes)", async () => {
    const r = rig({ maxPerHour: 1, highReservePerHour: 0, criticalReservePerHour: 0 });
    expect(await r.send("critical", "t-a")).toEqual(OK); // taket (1) er fullt
    const id1 = r.next();
    expect(await r.send("critical", "t-b")).toEqual(OK); // første-varsel 1
    expect(await r.send("critical", "t-b")).toEqual(OK); // første-varsel 2 (to forskjellige varsler: fortsatt ny)
    expect(await r.send("critical", "t-b")).toEqual(LIMITED); // tre forskjellige: støyende
    expect(await r.sendAgain("critical", "t-b", id1), "det første varselet på nytt: tenanten er støyende nå").toEqual(LIMITED);
    expect(await r.send("critical", "t-c"), "en annen tenant er fortsatt ny").toEqual(OK);
  });

  it("samme varsel på nytt telles ikke dobbelt: fem mislykkede forsøk på ETT varsel gjør ikke tenanten støyende, og det kommer gjennom når leverandøren svarer", async () => {
    const r = rig({ maxPerHour: 1, highReservePerHour: 0, criticalReservePerHour: 0 });
    expect(await r.send("critical", "t-a")).toEqual(OK);
    r.transport.next = Array.from({ length: 5 }, () => ({ ok: false as const, code: "transport_rejected" as const }));
    const id = r.next();
    for (let k = 0; k < 5; k += 1) expect(await r.sendAgain("critical", "t-b", id), `forsøk ${k}`).toEqual({ ok: false, code: "transport_rejected" });
    expect(await r.sendAgain("critical", "t-b", id)).toEqual(OK);
  });

  it("regnskapet over «ny» utløper etter nøyaktig én time uten fremlegg (alder lik vinduet er utløpt), uavhengig av når plassene utløper", async () => {
    /** Tenant Y legger frem tre varsler kl. +30 min mens taket og første-varsel-puljen (1) er opptatt; deretter fyller W taket på nytt, og Y prøver et nytt varsel ved `probeAt`. */
    async function probe(probeAtMs: number): Promise<unknown> {
      const r = rig({ maxPerHour: 1, highReservePerHour: 0, criticalReservePerHour: 0, firstAlertReserveCriticalPerHour: 1, perTenantCriticalPerHour: 5 });
      expect(await r.send("critical", "t-x")).toEqual(OK); // T0: taket (1) fullt
      r.clock.ms = T0 + 1_000;
      expect(await r.send("critical", "t-z"), "z bruker første-varsel-puljen (1)").toEqual(OK);
      r.clock.ms = T0 + 30 * MIN;
      for (let i = 0; i < 3; i += 1) expect(await r.send("critical", "t-y"), `y ${i}`).toEqual(LIMITED); // taket er fullt og puljen tom; y blir støyende
      r.clock.ms = T0 + HOUR + 2_000; // x og z er utløpt
      expect(await r.send("critical", "t-w"), "w tar den ene vanlige plassen").toEqual(OK);
      r.clock.ms = probeAtMs;
      return r.send("critical", "t-y");
    }
    expect(await probe(T0 + HOUR + 3_000), "y er fortsatt støyende (regnskapet fra +30 min lever til +90 min), selv om puljen er ledig").toEqual(LIMITED);
    expect(await probe(T0 + 90 * MIN - 1), "ett millisekund før utløp").toEqual(LIMITED);
    expect(await probe(T0 + 90 * MIN), "alder lik vinduet er utløpt: y er ny igjen og slipper gjennom på første-varsel-reserven").toEqual(OK);
  });

  it("en mislykket første-varsel-sending frigir plassen i puljen; en vellykket tar den", async () => {
    const r = rig({ maxPerHour: 1, highReservePerHour: 0, criticalReservePerHour: 0, firstAlertReserveCriticalPerHour: 1 });
    expect(await r.send("critical", "t-x")).toEqual(OK);
    r.transport.next = [{ ok: false, code: "transport_rejected" }];
    expect(await r.send("critical", "t-a")).toEqual({ ok: false, code: "transport_rejected" }); // frigitt
    expect(await r.send("critical", "t-b")).toEqual(OK); // puljen var ledig igjen
    expect(await r.send("critical", "t-c")).toEqual(LIMITED); // nå er den tatt
  });

  it("delbudsjettet per tenant gjelder også første-varsel: en ny tenant med delbudsjett 1 får sitt andre varsel avvist selv om puljen har plass", async () => {
    const r = rig({ maxPerHour: 1, highReservePerHour: 0, criticalReservePerHour: 0, perTenantCriticalPerHour: 1 });
    expect(await r.send("critical", "t-x")).toEqual(OK);
    expect(await r.send("critical", "t-a")).toEqual(OK); // første-varsel (delbudsjett 1 av 1)
    expect(await r.send("critical", "t-a"), "delbudsjettet er brukt opp").toEqual(LIMITED);
  });

  it("høyst `firstAlertsPerTenantPerHour` plasser per tenant også for ett varsel som prøves på nytt etter et ukjent utfall (tak 1: kun den første plassen)", async () => {
    const r = rig({ maxPerHour: 1, highReservePerHour: 0, criticalReservePerHour: 0, firstAlertsPerTenantPerHour: 1 });
    expect(await r.send("critical", "t-x")).toEqual(OK);
    r.transport.next = [{ ok: false, code: "transport_outcome_unknown" }];
    const id = r.next();
    expect(await r.sendAgain("critical", "t-a", id)).toEqual({ ok: false, code: "transport_outcome_unknown" }); // plassen holdes (første-varsel 1 av 1)
    expect(await r.sendAgain("critical", "t-a", id), "samme tenant har brukt sin ene plass").toEqual(LIMITED);
    expect(await r.send("critical", "t-b"), "en annen tenant er ny").toEqual(OK);
  });

  it("første-varsel-reserven kan slås av (0): da stopper taket alle, også nye tenants", async () => {
    const r = rig({ maxPerHour: 1, highReservePerHour: 0, criticalReservePerHour: 0, firstAlertReserveCriticalPerHour: 0, firstAlertReserveHighPerHour: 0 });
    expect(await r.send("critical", "t-a")).toEqual(OK);
    expect(await r.send("critical", "t-new")).toEqual(LIMITED);
    expect(await r.send("high", "t-new-h")).toEqual(LIMITED);
  });

  it("regnskapet husker de NYESTE varslene: en tenant som la frem tre nye varsler for 30 minutter siden er fortsatt støyende når de første tre har utløpt", async () => {
    const r = rig({ maxPerHour: 1, highReservePerHour: 0, criticalReservePerHour: 0, firstAlertReserveCriticalPerHour: 1, perTenantCriticalPerHour: 50 });
    expect(await r.send("critical", "t-x")).toEqual(OK); // T0: taket (1) fullt
    r.clock.ms = T0 + 1_000;
    expect(await r.send("critical", "t-z"), "z bruker første-varsel-puljen").toEqual(OK);
    r.clock.ms = T0 + 2_000;
    for (let i = 0; i < 3; i += 1) expect(await r.send("critical", "t-y"), `y ${i}`).toEqual(LIMITED); // y1-y3 (sett kl. +2 s)
    r.clock.ms = T0 + 30 * MIN;
    for (let i = 0; i < 3; i += 1) expect(await r.send("critical", "t-y"), `y ${i + 3}`).toEqual(LIMITED); // y4-y6 (sett kl. +30 min): y1-y3 fortrenges, ikke y4-y6
    r.clock.ms = T0 + HOUR + 2_000; // x og z er utløpt (y1-y3 utløp kl. +1 t + 2 s)
    expect(await r.send("critical", "t-w"), "w tar den ene vanlige plassen").toEqual(OK);
    r.clock.ms = T0 + HOUR + 3_000;
    expect(await r.send("critical", "t-y"), "y4-y6 lever til +90 min: y er fortsatt støyende (første-varsel-puljen er ledig)").toEqual(LIMITED);
  });

  it("varsler som legges frem på nytt (sveipet prøver de samme hvert minutt) fornyer regnskapet: tre varsler som står fast holder tenanten støyende så lenge de legges frem", async () => {
    const r = rig({ maxPerHour: 1, highReservePerHour: 0, criticalReservePerHour: 0, firstAlertReserveCriticalPerHour: 1, perTenantCriticalPerHour: 50 });
    expect(await r.send("critical", "t-x")).toEqual(OK); // T0: taket (1) fullt
    r.clock.ms = T0 + 1_000;
    expect(await r.send("critical", "t-z"), "z bruker første-varsel-puljen").toEqual(OK);
    r.clock.ms = T0 + 2_000;
    const first = r.next();
    for (let i = 0; i < 3; i += 1) expect(await r.send("critical", "t-y"), `y ${i}`).toEqual(LIMITED); // y1-y3 legges frem første gang
    r.clock.ms = T0 + 50 * MIN;
    for (let i = 0; i < 3; i += 1) expect(await r.sendAgain("critical", "t-y", first + i), `y ${i} på nytt`).toEqual(LIMITED); // de samme varslene på nytt (fornyer regnskapet)
    r.clock.ms = T0 + HOUR + 2_000; // x og z er utløpt
    expect(await r.send("critical", "t-w"), "w tar den ene vanlige plassen").toEqual(OK);
    r.clock.ms = T0 + 70 * MIN;
    expect(await r.send("critical", "t-y"), "y1-y3 ble sist lagt frem kl. +50 min (ikke +2 s): y er fortsatt støyende, selv om puljen er ledig").toEqual(LIMITED);
  });

  it("klassene har hvert sitt regnskap: to høye varsler gjør ikke tenanten støyende for kritiske, og omvendt", async () => {
    const r = rig({ maxPerHour: 1, highReservePerHour: 0, criticalReservePerHour: 0 });
    expect(await r.send("critical", "t-x")).toEqual(OK); // taket (1) er fullt for alle klasser
    expect(await r.send("high", "t-y")).toEqual(OK); // første-varsel høy 1
    expect(await r.send("high", "t-y")).toEqual(OK); // første-varsel høy 2
    expect(await r.send("critical", "t-y"), "kritisk har eget regnskap og egen pulje: tenantens første kritiske").toEqual(OK);
    expect(await r.send("critical", "t-y"), "andre kritiske").toEqual(OK);
    expect(await r.send("high", "t-y"), "tredje høye: støyende i høy").toEqual(LIMITED);
    expect(await r.send("critical", "t-y"), "tredje kritiske: støyende i kritisk").toEqual(LIMITED);
  });

  it("minnet er begrenset: regnskapet over «ny» rydder utløpte nøkler når det vokser over grensen (5000 tenants i første time, 5000 nye to timer senere: de gamle er borte), og høyst tre oppføringer per nøkkel", async () => {
    const r = rig({ maxPerHour: 1, highReservePerHour: 0, criticalReservePerHour: 0 });
    const state = (r.sink as unknown as { presented: Map<string, Array<{ id: string; seen: number }>> }).presented;
    await r.send("medium", "t-low");
    expect([...state.keys()].filter((k) => k.startsWith("low|")), "lavalvor føres ikke i regnskapet (den bruker aldri reserven)").toEqual([]);
    for (let i = 0; i < 5_000; i += 1) await r.send("critical", `t-many-${i}`);
    expect(state.has("critical|org:t-many-0")).toBe(true);
    expect(state.size).toBe(5_000);
    r.clock.ms = T0 + 2 * HOUR;
    for (let i = 0; i < 5_000; i += 1) await r.send("critical", `t-more-${i}`);
    expect(state.has("critical|org:t-many-0"), "utløpte nøkler er ryddet").toBe(false);
    expect(state.has("critical|org:t-more-4999")).toBe(true);
    expect(state.size).toBeLessThanOrEqual(8_200); // høyst to ganger grensen (4096) mellom ryddingene: aldri ubegrenset
    // en tenant som legger frem mange forskjellige varsler holder høyst tre oppføringer (to + én for å vite at den er støyende)
    for (let i = 0; i < 50; i += 1) await r.send("critical", "t-chatty");
    expect(state.get("critical|org:t-chatty")).toHaveLength(3);
    r.clock.ms = T0 + 4 * HOUR;
    expect(await r.send("critical", "t-many-0")).toEqual(OK);
  });
});

describe("E (NF-2): steady-state-simulering mot den EKTE sinken (virtuell klokke, sveip hvert minutt, verst mulig rekkefølge: eldste varsel først, det nye sist)", () => {
  interface Simulated {
    bDeliveredAtMinute: number | null;
    maxInWindow: number;
    deliveredTotal: number;
    backlog: number;
  }
  /** `noisy` tenants lager hver 25 varsler per time (jevnt spredt); sveipet legger frem opptil 20 uleverte per tenant, eldste først, og det nye varselet til B kommer sist i rekkefølgen. */
  async function simulate(noisy: number, bMinute: number, severity: "critical" | "high", sinkOptions: Partial<IndependentChannelAlertSinkOptions> = {}): Promise<Simulated> {
    const clock = { ms: T0 };
    const transport = new FakeTransport();
    const channel = new ProviderIndependentAlertChannel({ source: new EnvAlertChannelConfigSource(smsEnv()), transports: { sms: transport }, now: () => clock.ms });
    const sink = new IndependentChannelAlertSink({ channel, now: () => clock.ms, ...sinkOptions });
    interface Pending { id: number; tenant: string }
    const pending = new Map<string, Pending[]>();
    const sentAt: number[] = [];
    let nextId = 1;
    let bId = 0;
    let bDelivered: number | null = null;
    let deliveredTotal = 0;
    let maxInWindow = 0;
    for (let minute = 0; minute <= bMinute + 2; minute += 1) {
      clock.ms = T0 + minute * MIN;
      for (let t = 0; t < noisy; t += 1) {
        const phase = (t * 0.37) % 1;
        const created = Math.floor(((minute + 1) * 25) / 60 + phase) - Math.floor((minute * 25) / 60 + phase);
        for (let k = 0; k < created; k += 1) {
          const list = pending.get(`n-${t}`) ?? [];
          list.push({ id: nextId, tenant: `n-${t}` });
          pending.set(`n-${t}`, list);
          nextId += 1;
        }
      }
      if (minute === bMinute) {
        bId = nextId;
        pending.set("t-b", [{ id: nextId, tenant: "t-b" }]);
        nextId += 1;
      }
      const candidates: Pending[] = [];
      for (const list of pending.values()) candidates.push(...list.slice(0, 20));
      candidates.sort((a, b) => a.id - b.id);
      for (const c of candidates) {
        const result = await sink.deliver(notification(severity, c.tenant, c.id));
        if (!result.ok) continue;
        sentAt.push(clock.ms);
        deliveredTotal += 1;
        const list = pending.get(c.tenant) ?? [];
        list.splice(list.findIndex((p) => p.id === c.id), 1);
        if (c.id === bId) bDelivered = minute;
      }
      maxInWindow = Math.max(maxInWindow, sentAt.filter((at) => clock.ms - at < HOUR).length);
      if (bDelivered !== null && minute >= bMinute) break;
    }
    return { bDeliveredAtMinute: bDelivered, maxInWindow, deliveredTotal, backlog: [...pending.values()].reduce((n, l) => n + l.length, 0) };
  }

  for (const noisy of [1, 2, 3, 10, 100]) {
    it(`${noisy} støyende tenants (25 kritiske/t hver, steady state: støy i to timer): tenantens FØRSTE kritiske varsel leveres i det første sveipet etter opprettelse`, async () => {
      const res = await simulate(noisy, 130, "critical");
      expect(res.bDeliveredAtMinute, JSON.stringify(res)).toBe(130);
      expect(res.maxInWindow, "aldri mer enn tak + første-varsel-reservene (50 + 10 + 5)").toBeLessThanOrEqual(65);
    }, 120_000);
  }

  for (const noisy of [2, 3, 10]) {
    it(`${noisy} støyende tenants, KALD start (varselet kommer etter 50 minutter, mens støyen fra de første minuttene fortsatt teller i vinduet)`, async () => {
      const res = await simulate(noisy, 50, "critical");
      expect(res.bDeliveredAtMinute, JSON.stringify(res)).toBe(50);
      expect(res.maxInWindow).toBeLessThanOrEqual(65);
    }, 120_000);
  }

  it("1000 støyende tenants (tenantkatalogens tak), steady state etter to timer: det første kritiske varselet i en annen tenant leveres likevel i første sveip", async () => {
    const res = await simulate(1_000, 125, "critical");
    expect(res.bDeliveredAtMinute, JSON.stringify(res)).toBe(125);
    expect(res.maxInWindow).toBeLessThanOrEqual(65);
    expect(res.deliveredTotal).toBeGreaterThan(50); // støyen leveres også (taket fylles hver time): ingenting stoppes bare fordi B finnes
  }, 600_000);

  for (const noisy of [2, 3, 10, 100]) {
    it(`høy alvor: ${noisy} støyende tenants (25 høye/t hver), steady state: tenantens første høye varsel leveres i første sveip (mot sitt eget tak 40)`, async () => {
      const res = await simulate(noisy, 130, "high");
      expect(res.bDeliveredAtMinute, JSON.stringify(res)).toBe(130);
      expect(res.maxInWindow).toBeLessThanOrEqual(45); // 40 + 5
    }, 120_000);
  }

  for (const severity of ["critical", "high"] as const) {
    it(`kontroll (${severity}, uten første-varsel-reserve): sulter tre støyende tenants det nye varselet (NF-2): simuleringen er ikke triviell, og reserven er det som lukker det`, async () => {
      const without = await simulate(3, 130, severity, { firstAlertReserveCriticalPerHour: 0, firstAlertReserveHighPerHour: 0 });
      expect(without.bDeliveredAtMinute, JSON.stringify(without)).toBeNull();
      expect(without.backlog).toBeGreaterThan(10);
      const withReserve = await simulate(3, 130, severity);
      expect(withReserve.bDeliveredAtMinute, JSON.stringify(withReserve)).toBe(130);
    }, 120_000);
  }
});

describe("F (NF-8): et ukjent utfall holder høyst ÉN plass per varsel per vindu", () => {
  it("samme varsel med ukjent utfall tre ganger holder én plass (ikke tre): to andre varsler kommer fortsatt gjennom i et tak på 3", async () => {
    const r = rig({ maxPerHour: 3, highReservePerHour: 0, criticalReservePerHour: 0, perTenantLowPerHour: 10 });
    r.transport.next = [1, 2, 3].map(() => ({ ok: false as const, code: "transport_outcome_unknown" as const }));
    const id = r.next();
    for (let k = 0; k < 3; k += 1) expect(await r.sendAgain("medium", "t-a", id), `forsøk ${k}`).toEqual({ ok: false, code: "transport_outcome_unknown" });
    expect(await r.send("medium", "t-b")).toEqual(OK);
    expect(await r.send("medium", "t-c")).toEqual(OK);
    expect(await r.send("medium", "t-d")).toEqual(LIMITED); // 3 plasser: A (ukjent), B og C
  });

  it("forskjellige varsler med ukjent utfall holder hver sin plass (meldingene kan ha gått ut)", async () => {
    const r = rig({ maxPerHour: 3, highReservePerHour: 0, criticalReservePerHour: 0 });
    r.transport.next = [1, 2, 3].map(() => ({ ok: false as const, code: "transport_outcome_unknown" as const }));
    for (let k = 0; k < 3; k += 1) expect(await r.send("medium", `t-${k}`)).toEqual({ ok: false, code: "transport_outcome_unknown" });
    expect(await r.send("medium", "t-x")).toEqual(LIMITED);
  });

  it("den holdte plassen utløper etter en time, og da holdes en ny (ett ukjent utfall per varsel PER VINDU)", async () => {
    const r = rig({ maxPerHour: 2, highReservePerHour: 0, criticalReservePerHour: 0 });
    r.transport.next = [1, 2].map(() => ({ ok: false as const, code: "transport_outcome_unknown" as const }));
    const id = r.next();
    expect(await r.sendAgain("medium", "t-a", id)).toEqual({ ok: false, code: "transport_outcome_unknown" });
    r.clock.ms = T0 + HOUR;
    expect(await r.sendAgain("medium", "t-a", id)).toEqual({ ok: false, code: "transport_outcome_unknown" }); // ny plass (den gamle er utløpt)
    expect(await r.send("medium", "t-b")).toEqual(OK);
    expect(await r.send("medium", "t-c")).toEqual(LIMITED); // A (ny plass) og B
  });

  it("en vanlig feil (ikke ukjent utfall) frigir plassen også etter et tidligere ukjent utfall på samme varsel; et vellykket forsøk tar en plass som vanlig", async () => {
    const r = rig({ maxPerHour: 2, highReservePerHour: 0, criticalReservePerHour: 0 });
    r.transport.next = [{ ok: false, code: "transport_outcome_unknown" }, { ok: false, code: "transport_rejected" }];
    const id = r.next();
    expect(await r.sendAgain("medium", "t-a", id)).toEqual({ ok: false, code: "transport_outcome_unknown" });
    expect(await r.sendAgain("medium", "t-a", id)).toEqual({ ok: false, code: "transport_rejected" });
    expect(await r.sendAgain("medium", "t-a", id)).toEqual(OK); // nå to plasser i bruk (A holdt + A levert)
    expect(await r.send("medium", "t-b")).toEqual(LIMITED);
  });

  it("NF-14 (S20): forskjellige varsler med ukjent utfall i SAMME tenant holder hvert sin plass (regelen er per VARSEL, ikke per tenant): tre ukjente varsler fra én tenant fyller et tak på 3", async () => {
    const r = rig({ maxPerHour: 3, highReservePerHour: 0, criticalReservePerHour: 0, perTenantLowPerHour: 10 });
    r.transport.next = [1, 2, 3].map(() => ({ ok: false as const, code: "transport_outcome_unknown" as const }));
    for (let k = 0; k < 3; k += 1) expect(await r.send("medium", "t-a"), `varsel ${k}`).toEqual({ ok: false, code: "transport_outcome_unknown" });
    expect(await r.send("medium", "t-b")).toEqual(LIMITED); // tre holdte plasser (A1, A2, A3) fyller taket: en regel per tenant ville frigitt to av dem
  });

  it("NF-12 (DOKUMENTERT oppførsel): regnskapet teller PLASSER, ikke kanalkall: ett varsel med ukjent utfall forsøkt fem ganger (recorderens pausetidspunkter 0, 2, 6, 14 og 30 min) gir fem kanalkall, men holder bare én plass", async () => {
    const r = rig({ maxPerHour: 5, highReservePerHour: 0, criticalReservePerHour: 0, perTenantLowPerHour: 10 });
    r.transport.next = [1, 2, 3, 4, 5].map(() => ({ ok: false as const, code: "transport_outcome_unknown" as const }));
    const id = r.next();
    for (const minutes of [0, 2, 6, 14, 30]) {
      r.clock.ms = T0 + minutes * MIN;
      expect(await r.sendAgain("medium", "t-a", id), `etter ${minutes} min`).toEqual({ ok: false, code: "transport_outcome_unknown" });
    }
    expect(r.transport.sent, "fem kanalkall for ETT varsel").toHaveLength(5);
    for (let k = 0; k < 4; k += 1) expect(await r.send("medium", `t-${k}`), `annet varsel ${k}`).toEqual(OK); // plassene: A (én) og fire andre = taket 5
    expect(await r.send("medium", "t-x")).toEqual(LIMITED);
    expect(r.transport.sent, "ni kanalkall mot et tak på fem plasser: «maks per time» gjelder regnskapsførte plasser, ikke kanalkall").toHaveLength(9);
  });
});

describe("G (NF-8): standardklokken er monoton, ikke veggklokken", () => {
  it("et hopp i veggklokken (+2 timer, så -2 timer) hverken frigir eller holder plasser lenger når sinken bruker standardklokken", async () => {
    const transport = new FakeTransport();
    const channel = new ProviderIndependentAlertChannel({ source: new EnvAlertChannelConfigSource(smsEnv()), transports: { sms: transport } });
    const sink = new IndependentChannelAlertSink({ channel, maxPerHour: 1, highReservePerHour: 0, criticalReservePerHour: 0 });
    expect(await sink.deliver(notification("medium", "t-a", 1))).toEqual(OK);
    expect(await sink.deliver(notification("medium", "t-b", 2))).toEqual(LIMITED);
    const real = Date.now();
    const spy = vi.spyOn(Date, "now");
    try {
      spy.mockReturnValue(real + 2 * HOUR);
      expect(await sink.deliver(notification("medium", "t-b", 3)), "veggklokken hoppet frem to timer: plassen er IKKE utløpt").toEqual(LIMITED);
      spy.mockReturnValue(real - 2 * HOUR);
      expect(await sink.deliver(notification("medium", "t-b", 4)), "veggklokken hoppet bakover: plassen holdes ikke lenger enn en time").toEqual(LIMITED);
    } finally {
      spy.mockRestore();
    }
    expect(transport.sent).toHaveLength(1);
  });
});

/**
 * NF-11 (delta-review 2): KARAKTERISERING av en DOKUMENTERT PARTIAL (runbook §6 og §15), ikke et krav. Første-varsel-garantien dekker de to første kritiske (og høye) varslene per tenant og time. Et tredje og senere varsel i samme tenant bruker taket som alle andre og kan under vedvarende
 * støy fra flere tenants vente på at en plass frigjøres; hvem som får den frigjorte plassen avgjøres av rekkefølgen forsøkene kommer i (sveipet går i rettferdig rekkefølge, `record()`-stiens bakgrunnslevering gjør det ikke). Reviewerens målinger (3 støytenants, ekte Postgres, seedet tilfeldig rekkefølge: varsel 3 til 6 leveres først etter 44 til 47 min, 45 til 160 min
 * ved høyere støyrate) er IKKE bundet her (de er ikke deterministiske); testene under binder mekanismen med virtuell klokke. Bygges herdingen (forkjørsrett for sveipet til de siste plassene, eller fair-share per tenant; utsatt til MC13b) skal testene og runbooken oppdateres bevisst sammen.
 */
describe("H (NF-11, DOKUMENTERT PARTIAL): første-varsel-garantien dekker de to første kritiske varslene per tenant og time; senere varsler bruker taket", () => {
  /** Støy ved T0: tre tenants fyller kritisk-taket (20 + 20 + 10 = 50). */
  async function fillCeilingWithNoise(r: ReturnType<typeof rig>): Promise<void> {
    for (const [tenant, count] of [["n-1", 20], ["n-2", 20], ["n-3", 10]] as const) {
      for (let k = 0; k < count; k += 1) expect(await r.send("critical", tenant), `${tenant} ${k}`).toEqual(OK);
    }
    expect(r.transport.sent).toHaveLength(50);
  }
  /** Offerets seks kritiske varsler et minutt senere: de to første går gjennom reserven, de fire neste avvises selv om reserven har ledige plasser (id-ene returneres så de kan prøves på nytt). */
  async function victimSixAlerts(r: ReturnType<typeof rig>): Promise<number[]> {
    r.clock.ms = T0 + MIN;
    const later: number[] = [];
    for (let k = 1; k <= 6; k += 1) {
      const id = r.next();
      const result = await r.send("critical", "victim");
      if (k <= 2) expect(result, `varsel ${k}: første-varsel-reserven`).toEqual(OK);
      else {
        expect(result, `varsel ${k}: ingen reserve (NF-11)`).toEqual(LIMITED);
        later.push(id);
      }
    }
    return later;
  }

  it("når støy fyller kritisk-taket får offerets to første varsler plass fra reserven, men det tredje til sjette får IKKE reserve (selv om den har ledige plasser); en annen tenants første varsel kommer fortsatt frem", async () => {
    const r = rig();
    await fillCeilingWithNoise(r);
    expect(await r.send("critical", "n-1"), "støyen selv kommer ikke inn").toEqual(LIMITED);
    await victimSixAlerts(r);
    expect(await r.send("critical", "other-tenant"), "reserven har fortsatt plass til en annen tenants første varsel (8 av 10 igjen)").toEqual(OK);
  });

  it("verst mulig rekkefølge: når støyens plasser utløper en time senere og støyen forsøker FØRST, tar den hver frigjorte plass, og offerets tredje til sjette varsel avvises igjen", async () => {
    const r = rig();
    await fillCeilingWithNoise(r);
    const later = await victimSixAlerts(r);
    r.clock.ms = T0 + HOUR; // støyens 50 plasser utløper; offerets to reserveplasser (T0 + 1 min) lever ennå
    for (const [tenant, count] of [["n-1", 20], ["n-2", 20], ["n-3", 8]] as const) {
      for (let k = 0; k < count; k += 1) expect(await r.send("critical", tenant), `${tenant} ${k} på nytt`).toEqual(OK);
    }
    for (const id of later) expect(await r.sendAgain("critical", "victim", id), `offerets varsel ${id} etter støyen`).toEqual(LIMITED);
  });

  it("rekkefølgen avgjør: forsøker offeret FØRST når støyens plasser utløper, kommer alle de fire gjenværende varslene gjennom (sveipets rettferdige rekkefølge gir offeret forkjørsrett; `record()`-stiens bakgrunnslevering gjør det ikke)", async () => {
    const r = rig();
    await fillCeilingWithNoise(r);
    const later = await victimSixAlerts(r);
    r.clock.ms = T0 + HOUR;
    for (const id of later) expect(await r.sendAgain("critical", "victim", id), `offerets varsel ${id} før støyen`).toEqual(OK);
  });
});
