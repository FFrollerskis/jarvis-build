import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SecurityEvent } from "@jarvis/contracts";
import {
  EnvAlertChannelConfigSource, IndependentChannelAlertSink, ProviderIndependentAlertChannel, SECURITY_ALERT_CHANNEL_ENV, independentAlertRef, renderIndependentAlertText, type IndependentChannelAlertSinkOptions
} from "@jarvis/core";
import { FakeTransport, smsEnv, syntheticAccount, syntheticCredential, syntheticRecipient, syntheticSender } from "./support/mc13a-fixtures.ts";
import { createMc13aRig, summary } from "./support/mc13a-rig.ts";

/**
 * WP-MC13a K5 + K6 sammen (mot ekte Postgres 16, runtime-rollen): recorderen med den UAVHENGIGE kanalen som sink og en fake transport (ingen ekte leverandør, ingen nettverk). Bevist her: varselet leveres ETTER commit som den faste malen og
 * ingenting annet (ingen tenant, aktør, enhet, hendelses- eller varsel-id i teksten; `ref` er en hash, aldri produsentens tekst), en feilende kanal er ALLTID synlig (kode i resultatet, `health_alert`, `channel_failure`-varsel, utboks-spor) og
 * leveres senere av `dispatchPending`, en ikke konfigurert kanal er synlig og tar i bruk konfigurasjonen når den kommer (lest på nytt uten omstart), timebudsjettet gir en synlig UTSETTELSE (`delivery_rate_limited` er ikke et forsøk) og ukjent
 * utfall gir en synlig feil med levering minst én gang.
 */
const NAMES = SECURITY_ALERT_CHANNEL_ENV;
const rig = createMc13aRig("mc13a-chn", "a000");
beforeAll(async () => {
  await rig.start();
}, 240_000);
afterAll(async () => {
  await rig.stop();
}, 120_000);

const { freshTenant, rows, recorded } = rig;
interface Rig { rec: ReturnType<typeof rig.make>; transport: FakeTransport; env: Record<string, string | undefined>; clock: { ms: number } }
function channelRig(opts: { env?: Record<string, string | undefined>; sink?: Partial<IndependentChannelAlertSinkOptions> } = {}): Rig {
  const transport = new FakeTransport();
  const env = opts.env ?? smsEnv();
  const clock = { ms: Date.now() };
  const channel = new ProviderIndependentAlertChannel({ source: new EnvAlertChannelConfigSource(env), transports: { sms: transport }, now: () => clock.ms });
  const sink = new IndependentChannelAlertSink({ channel, now: () => clock.ms, ...(opts.sink ?? {}) });
  return { rec: rig.make(sink), transport, env, clock };
}
function recovery(tenant: string, over: Partial<SecurityEvent> = {}): SecurityEvent {
  return rig.evt(tenant, { actor: { kind: "person", ref: "p-actor-secret-ref" }, device_ref: "d-device-secret-ref", action: "recovery.request", risk: "high", reason: "recovery_requested", source: "identity_provider", ...over });
}

describe("A: varselet leveres som den faste malen og ingenting annet", () => {
  it("kritisk varsel -> én melding med alvor, type, tid og en HASHET sporingsreferanse; ingen tenant, aktør, enhet eller id-er; varselet er markert levert", async () => {
    const t = await freshTenant();
    const { rec, transport } = channelRig();
    const event = recovery(t);
    const res = recorded(await rec.record(event));
    expect(res.delivery).toEqual(summary({ attempted: 1, delivered: 1 }));
    expect(transport.sent).toHaveLength(1);
    const sent = transport.sent[0]!;
    expect(sent.recipient).toBe(syntheticRecipient());
    expect(sent.sender).toBe(syntheticSender());
    expect(sent.account).toBe(syntheticAccount());
    const alert = res.alerts[0]!;
    expect(sent.text).toMatch(/^JARVIS SIKKERHETSVARSEL; alvor: KRITISK; type: recovery_or_passkey; tid: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z; ref: [0-9a-f]{12}$/);
    expect(sent.text.endsWith(`; ref: ${independentAlertRef(event.correlation_id)}`)).toBe(true);
    for (const secret of [t, "p-actor-secret-ref", "d-device-secret-ref", event.event_id, alert.alert_id, event.correlation_id, "recovery.request", "high"]) expect(sent.text, secret).not.toContain(secret);
    const [row] = await rows("SELECT notified_at IS NOT NULL AS notified, notify_attempts, notify_last_error FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'recovery_or_passkey'", [t]);
    expect(row).toEqual({ notified: true, notify_attempts: 1, notify_last_error: null });
  });

  it("en domenelignende korrelasjons-id fra en produsent når aldri eierens telefon (B LOW 3): ref er en hash", async () => {
    const t = await freshTenant();
    const { rec, transport } = channelRig();
    recorded(await rec.record(recovery(t, { correlation_id: "login.evil-bank.example.com" })));
    expect(transport.sent[0]?.text).not.toContain("evil-bank");
    expect(transport.sent[0]?.text).toMatch(/; ref: [0-9a-f]{12}$/);
  });

  it("teksten er nøyaktig malen for varselets alvor, regel, vindusslutt og korrelasjon", async () => {
    const t = await freshTenant();
    const { rec, transport } = channelRig();
    const event = recovery(t);
    recorded(await rec.record(event));
    const [alert] = await rows("SELECT severity, rule_id, window_end FROM security_alerts WHERE tenant_id = $1", [t]);
    const windowEnd = (alert!["window_end"] as Date).toISOString();
    expect(transport.sent[0]?.text).toBe(renderIndependentAlertText({ kind: "alert", severity: "critical", type: "recovery_or_passkey", occurred_at: windowEnd, correlation_id: event.correlation_id }));
  });
});

describe("B: en feilende kanal er alltid synlig, og dispatchPending leverer senere", () => {
  it("transport nede: kode i resultatet, health_alert, channel_failure-varsel, utboks-spor; når transporten er tilbake leverer dispatchPending (ÉN melding til)", async () => {
    const t = await freshTenant();
    const { rec, transport } = channelRig();
    transport.next = [{ ok: false, code: "transport_unreachable" }];
    const res = recorded(await rec.record(recovery(t)));
    expect(res.status).toBe("recorded");
    expect(res.delivery).toEqual(summary({ attempted: 1, failed: 1, codes: ["transport_unreachable"], intents: ["health_alert"] }));
    expect(res.intents).toContain("health_alert");
    const [pending] = await rows("SELECT notified_at, notify_attempts, notify_last_error FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'recovery_or_passkey'", [t]);
    expect(pending).toEqual({ notified_at: null, notify_attempts: 1, notify_last_error: "transport_unreachable" });
    const [failure] = await rows("SELECT state, severity, minimum_response FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'channel_failure'", [t]);
    expect(failure).toEqual({ state: "open", severity: "medium", minimum_response: ["health_alert"] });
    await rig.makeDue(t);
    const result = await rec.dispatchPending({ tenantIds: [t] });
    expect(result).toEqual(summary({ attempted: 1, delivered: 1 }));
    expect(transport.sent).toHaveLength(2);
    const [done] = await rows("SELECT notified_at IS NOT NULL AS notified, notify_attempts, notify_last_error FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'recovery_or_passkey'", [t]);
    expect(done).toEqual({ notified: true, notify_attempts: 2, notify_last_error: null });
    expect((await rec.dispatchPending({ tenantIds: [t] })).attempted).toBe(0);
  });

  it("leverandøren avviser (ugyldig nøkkel): koden `transport_rejected` står i utboksen, aldri leverandørtekst", async () => {
    const t = await freshTenant();
    const { rec, transport } = channelRig();
    transport.next = [{ ok: false, code: "transport_rejected" }];
    const res = recorded(await rec.record(recovery(t)));
    expect(res.delivery.codes).toEqual(["transport_rejected"]);
    const stored = JSON.stringify(await rows("SELECT notify_last_error FROM security_alerts WHERE tenant_id = $1", [t]));
    for (const value of [syntheticRecipient(), syntheticSender(), syntheticAccount(), syntheticCredential()]) expect(stored).not.toContain(value);
  });

  it("ukjent utfall: feilen er synlig og varselet blir liggende; neste forsøk leverer (minst én gang: meldingen kan komme to ganger, aldri null)", async () => {
    const t = await freshTenant();
    const { rec, transport } = channelRig();
    transport.next = [{ ok: false, code: "transport_outcome_unknown" }];
    const res = recorded(await rec.record(recovery(t)));
    expect(res.delivery.codes).toEqual(["transport_outcome_unknown"]);
    expect(res.intents).toContain("health_alert");
    await rig.makeDue(t);
    expect((await rec.dispatchPending({ tenantIds: [t] })).delivered).toBe(1);
    expect(transport.sent).toHaveLength(2);
    expect(transport.sent[1]?.text).toBe(transport.sent[0]?.text);
  });

  it("tidsgrensen avbryter sendingen: transporten får signalet, og en treg leverandør kan ikke fullføre etter at kallet har gitt opp (ukjent utfall, aldri en stille fullføring)", async () => {
    const t = await freshTenant();
    const { rec, transport } = channelRig();
    transport.send = async (request, _credential, options) => {
      transport.sent.push(request);
      transport.signals.push(options?.signal);
      await new Promise<void>((resolve) => options?.signal?.addEventListener("abort", () => resolve(), { once: true }));
      return { ok: false, code: "transport_outcome_unknown" };
    };
    const res = recorded(await rec.record(recovery(t), { deliveryTimeoutMs: 150 }));
    expect(res.delivery.codes).toEqual(["delivery_timeout"]);
    expect(transport.signals[0]?.aborted).toBe(true);
  });
});

describe("C: kanalen er ikke konfigurert eller konfigurasjonen er ugyldig - synlig, og tas i bruk uten omstart", () => {
  it("ikke konfigurert: hendelsen og varselet lagres, feilen er synlig (`channel_not_configured`); når miljøet får verdier leverer dispatchPending (konfigurasjonen leses på nytt)", async () => {
    const t = await freshTenant();
    const { rec, transport, env } = channelRig({ env: {} });
    const res = recorded(await rec.record(recovery(t)));
    expect(res.status).toBe("recorded");
    expect(res.alerts).toHaveLength(1);
    expect(res.delivery).toEqual(summary({ attempted: 1, failed: 1, codes: ["channel_not_configured"], intents: ["health_alert"] }));
    expect(res.intents).toContain("health_alert");
    expect(transport.sent).toHaveLength(0);
    Object.assign(env, smsEnv());
    await rig.makeDue(t);
    expect((await rec.dispatchPending({ tenantIds: [t] })).delivered).toBe(1);
    expect(transport.sent).toHaveLength(1);
  });

  it("ugyldig konfigurasjon (nøkkel i feil form): `channel_config_invalid`, ingenting sendes, og verdien står ingen steder", async () => {
    const t = await freshTenant();
    const { rec, transport } = channelRig({ env: smsEnv({ [NAMES.credential]: "kort" }) });
    const res = recorded(await rec.record(recovery(t)));
    expect(res.delivery.codes).toEqual(["channel_config_invalid"]);
    expect(transport.sent).toHaveLength(0);
    expect(JSON.stringify(await rows("SELECT notify_last_error FROM security_alerts WHERE tenant_id = $1", [t]))).not.toContain("kort");
  });
});

describe("D: timebudsjettet (30 per time som standard) er en synlig UTSETTELSE, ikke et forsøk og ikke et stille tap", () => {
  it("et varsel utover budsjettet utsettes med `delivery_rate_limited` (ikke et forsøk, ingen health_alert) og leveres av dispatchPending når timen er gått", async () => {
    const [a, b] = [await freshTenant(), await freshTenant()];
    // første-varsel-reserven (NF-2) er av her: testen gjelder utsettelsens bokføring, ikke hvem som slipper forbi taket (se wpmc13a-fairness)
    const { rec, transport, clock } = channelRig({ sink: { maxPerHour: 1, highReservePerHour: 0, criticalReservePerHour: 0, firstAlertReserveCriticalPerHour: 0, firstAlertReserveHighPerHour: 0 } });
    expect(recorded(await rec.record(recovery(a))).delivery.delivered).toBe(1);
    const second = recorded(await rec.record(recovery(b)));
    expect(second.delivery).toEqual(summary({ deferred: 1, codes: ["delivery_rate_limited"] }));
    expect(second.intents).not.toContain("health_alert");
    expect(transport.sent).toHaveLength(1);
    expect((await rec.dispatchPending({ tenantIds: [b] })).deferred).toBe(1); // fortsatt innenfor timen: utsatt igjen, uten forsøk og uten pause
    const [row] = await rows("SELECT notify_attempts, notify_deferred_count, notified_at FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'recovery_or_passkey'", [b]);
    expect(row).toMatchObject({ notify_attempts: 0, notify_deferred_count: 2, notified_at: null });
    clock.ms += 3_600_000;
    expect((await rec.dispatchPending({ tenantIds: [b] })).delivered).toBe(1);
    expect(transport.sent).toHaveLength(2);
  });
});
