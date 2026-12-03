import { describe, expect, it } from "vitest";
import type { SecurityRisk } from "@jarvis/contracts";
import {
  EnvAlertChannelConfigSource, IndependentChannelAlertSink, ProviderIndependentAlertChannel, type IndependentChannelAlertSinkOptions, type SecurityAlertNotification
} from "@jarvis/core";
import { FakeTransport, smsEnv } from "./support/mc13a-fixtures.ts";

/**
 * WP-MC13a fiks-runde 1 (review B HIGH-1, A-F1): ALVORSBEVISST, RETTFERDIG TIMEBUDSJETT i `IndependentChannelAlertSink` (rene tester, virtuell klokke, ingen nettverk).
 *  - tredelte tak: middels/lav bruker grunnbudsjettet (30/t), høy kan i tillegg bruke høy-reserven (+10), kritisk kan i tillegg bruke kritisk-reserven (+10): lavalvor kan ALDRI bruke reservene;
 *  - delbudsjett per tenant og klasse (lav 10, høy 20, kritisk 25 per time): ingen tenant tømmer det globale;
 *  - glidende vindu på nøyaktig én time, en mislykket sending frigir plassen (et ukjent utfall beholder den), og alle tall er konfigurerbare med validerte grenser.
 */
const T0 = Date.parse("2026-12-03T12:00:00.000Z");
const HOUR = 3_600_000;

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
  const send = async (severity: SecurityRisk, tenant: string) => {
    n += 1;
    return sink.deliver(notification(severity, tenant, n));
  };
  return { clock, transport, sink, send };
}
const LIMITED = { ok: false, code: "delivery_rate_limited" } as const;

describe("A: tredelte tak (standard 30/40/50 per time)", () => {
  it("middels/lav stopper på grunnbudsjettet (30), høy på 40 og kritisk på 50: reservene kan aldri brukes av lavalvor", async () => {
    const { send, transport } = rig();
    // 30 middels fra tre tenants (10 hver: innenfor delbudsjettet)
    for (let i = 0; i < 30; i += 1) expect(await send("medium", `t-low-${i % 3}`), `lav ${i}`).toEqual({ ok: true });
    expect(await send("medium", "t-low-3")).toEqual(LIMITED);
    expect(await send("low", "t-low-4")).toEqual(LIMITED);
    // høy kan bruke høy-reserven (10 til), fra to tenants
    for (let i = 0; i < 10; i += 1) expect(await send("high", `t-high-${i % 2}`), `høy ${i}`).toEqual({ ok: true });
    expect(await send("high", "t-high-2")).toEqual(LIMITED);
    // kritisk kan bruke kritisk-reserven (10 til)
    for (let i = 0; i < 10; i += 1) expect(await send("critical", `t-crit-${i % 2}`), `kritisk ${i}`).toEqual({ ok: true });
    expect(await send("critical", "t-crit-2")).toEqual(LIMITED);
    expect(transport.sent).toHaveLength(50);
  });

  it("en lavalvor-flom kan ikke ta plassen til et kritisk varsel i en ANNEN tenant (B HIGH-1: 30 middels fra én tenant, så kritisk i en annen)", async () => {
    const { send, transport } = rig();
    const results: unknown[] = [];
    for (let i = 0; i < 30; i += 1) results.push(await send("medium", "t-noisy"));
    expect(results.filter((r) => (r as { ok: boolean }).ok)).toHaveLength(10); // delbudsjettet per tenant (lav 10/t)
    expect(await send("critical", "t-victim")).toEqual({ ok: true });
    expect(transport.sent).toHaveLength(11);
    expect(transport.sent[10]?.text).toContain("KRITISK");
  });

  it("en høy-alvor-storm fra én tenant tar høyst sitt delbudsjett (20/t) og etterlater plass til kritisk i en annen tenant", async () => {
    const { send } = rig();
    const ok = [];
    for (let i = 0; i < 40; i += 1) ok.push((await send("high", "t-noisy")).ok);
    expect(ok.filter(Boolean)).toHaveLength(20);
    expect(await send("critical", "t-victim")).toEqual({ ok: true });
  });

  it("alle tre klasser fra SAMME tenant: delbudsjettene gjelder per klasse (10 lav + 20 høy + 25 kritisk), og det globale taket (50) binder til slutt", async () => {
    const { send, transport } = rig();
    let sent = 0;
    for (let i = 0; i < 15; i += 1) if ((await send("medium", "t-x")).ok) sent += 1;
    expect(sent).toBe(10);
    for (let i = 0; i < 25; i += 1) if ((await send("high", "t-x")).ok) sent += 1;
    expect(sent).toBe(30);
    for (let i = 0; i < 30; i += 1) if ((await send("critical", "t-x")).ok) sent += 1;
    // totalt 50 globalt tak: 10 + 20 + 20 kritisk (kritisk-tak 25 per tenant, men globale 50 binder)
    expect(sent).toBe(50);
    expect(transport.sent).toHaveLength(50);
  });

  it("plattform-scope er sin egen tenantnøkkel (ikke en org-tenant)", async () => {
    const { sink, transport } = rig({ perTenantLowPerHour: 1 });
    const platform = { ...notification("medium", "t-ignored", 900), scope: { kind: "platform" as const } };
    expect(await sink.deliver(platform)).toEqual({ ok: true });
    expect(await sink.deliver({ ...platform, alert_id: "00000000-0000-4000-8000-000000000901" })).toEqual(LIMITED);
    expect(await sink.deliver(notification("medium", "t-ignored", 902))).toEqual({ ok: true }); // org-tenant har eget delbudsjett
    expect(transport.sent).toHaveLength(2);
  });

  it("en avvisning (rate limited) når aldri kanalen og bruker ingen plass", async () => {
    const { send, transport } = rig({ maxPerHour: 1, perTenantLowPerHour: 1 });
    expect(await send("medium", "t-a")).toEqual({ ok: true });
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
    expect(await sink.deliver(notification("medium", "t-a", 2), { signal: live.signal })).toEqual({ ok: true });
    expect(transport.signals[0]).toBe(live.signal);
    expect(await sink.deliver(notification("medium", "t-a", 3))).toEqual(LIMITED); // plassen fra det første forsøket ble ikke brukt, den andre tok den
  });
});

describe("C: konfigurasjon med validerte grenser og dokumenterte standarder", () => {
  const channel = new ProviderIndependentAlertChannel({ source: new EnvAlertChannelConfigSource(smsEnv()), transports: {} });
  it("ugyldige tall avvises (kode, ikke verdi): 0, negativt, ikke-heltall, NaN, for stort, feil type", () => {
    const keys = ["maxPerHour", "highReservePerHour", "criticalReservePerHour", "perTenantLowPerHour", "perTenantHighPerHour", "perTenantCriticalPerHour"] as const;
    for (const key of keys) {
      for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 10_001, "30" as unknown as number]) {
        expect(() => new IndependentChannelAlertSink({ channel, [key]: bad }), `${key}=${String(bad)}`).toThrow(RangeError);
      }
    }
    for (const key of ["maxPerHour", "perTenantLowPerHour", "perTenantHighPerHour", "perTenantCriticalPerHour"] as const) expect(() => new IndependentChannelAlertSink({ channel, [key]: 0 }), key).toThrow(RangeError);
    expect(() => new IndependentChannelAlertSink({ channel, highReservePerHour: 0, criticalReservePerHour: 0 })).not.toThrow();
  });

  it("standardene er 30/10/10 globalt og 10/20/25 per tenant (dokumentert i runbooken)", async () => {
    const { send } = rig();
    let low = 0;
    for (let i = 0; i < 60; i += 1) if ((await send("medium", `t-${i % 6}`)).ok) low += 1;
    expect(low).toBe(30);
    let high = 0;
    for (let i = 0; i < 60; i += 1) if ((await send("high", `h-${i % 6}`)).ok) high += 1;
    expect(high).toBe(10);
    let critical = 0;
    for (let i = 0; i < 60; i += 1) if ((await send("critical", `c-${i % 6}`)).ok) critical += 1;
    expect(critical).toBe(10);
  });
});
