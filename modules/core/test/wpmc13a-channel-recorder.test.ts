import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SecurityEvent } from "@jarvis/contracts";
import {
  EnvAlertChannelConfigSource, IndependentChannelAlertSink, ProviderIndependentAlertChannel, SECURITY_ALERT_CHANNEL_ENV, SecurityEventRecorder, renderIndependentAlertText, type AlertTransport, type AlertTransportRequest, type ChannelFailureCode,
  type SecurityRecordResult
} from "@jarvis/core";
import { seedDx1Tenants, startDx1Db, type Dx1Db } from "./support/dx1-db.ts";

/**
 * WP-MC13a K5 + K6 sammen (mot ekte Postgres 16, runtime-rollen): recorderen med den UAVHENGIGE kanalen som sink og en fake transport (ingen ekte leverandør, ingen nettverk). Bevist her: varselet leveres ETTER commit som den faste malen og
 * ingenting annet (ingen tenant, aktør, enhet, hendelses- eller varsel-id i teksten), en feilende kanal er ALLTID synlig (kode i resultatet, `health_alert`, `channel_failure`-varsel, utboks-spor) og leveres senere av `dispatchPending`, en ikke
 * konfigurert kanal er synlig og tar i bruk konfigurasjonen når den kommer (lest på nytt uten omstart), timebudsjettet gir synlig `delivery_rate_limited` og ukjent utfall gir en synlig feil med levering minst én gang.
 */
const NAMES = SECURITY_ALERT_CHANNEL_ENV;
const RECIPIENT = "+447700900123"; // reservert fiktivt nummer (britisk drama-område)
const SENDER = "+447700900456";
const ACCOUNT = ["AC", "0123456789abcdef0123456789abcdef"].join("");
const CREDENTIAL = ["fixture", "-credential-", "9a8b7c6d"].join("");
const smsEnv = (): Record<string, string | undefined> => ({ [NAMES.kind]: "sms", [NAMES.recipient]: RECIPIENT, [NAMES.sender]: SENDER, [NAMES.account]: ACCOUNT, [NAMES.credential]: CREDENTIAL });

let db: Dx1Db;
let tenantSeq = 0;
let seq = 0;
const uuid = (): string => {
  seq += 1;
  return `00000000-0000-4000-a000-${String(seq).padStart(12, "0")}`;
};

class FakeTransport implements AlertTransport {
  sent: AlertTransportRequest[] = [];
  next: Array<{ ok: true } | { ok: false; code: ChannelFailureCode }> = [];
  async send(request: AlertTransportRequest): Promise<{ ok: true } | { ok: false; code: ChannelFailureCode }> {
    this.sent.push(request);
    return this.next.shift() ?? { ok: true };
  }
}

beforeAll(async () => {
  db = await startDx1Db("mc13a-channel");
}, 240_000);
afterAll(async () => {
  await db?.stop();
}, 120_000);

async function freshTenant(): Promise<string> {
  tenantSeq += 1;
  const id = `t-chn-f${tenantSeq}`;
  await seedDx1Tenants(db.adminPool, [{ tenant_id: id, person_id: `p-${id}` }]);
  return id;
}
interface Rig { rec: SecurityEventRecorder; transport: FakeTransport; env: Record<string, string | undefined>; clock: { ms: number } }
function rig(opts: { env?: Record<string, string | undefined>; maxPerHour?: number } = {}): Rig {
  const transport = new FakeTransport();
  const env = opts.env ?? smsEnv();
  const clock = { ms: Date.now() };
  const channel = new ProviderIndependentAlertChannel({ source: new EnvAlertChannelConfigSource(env), transports: { sms: transport }, now: () => clock.ms });
  const sink = new IndependentChannelAlertSink({ channel, now: () => clock.ms, ...(opts.maxPerHour === undefined ? {} : { maxPerHour: opts.maxPerHour }) });
  const rec = new SecurityEventRecorder({ pool: db.appPool, sink, platformTenantId: "t-chn-sys", log: () => undefined });
  return { rec, transport, env, clock };
}
function recovery(tenant: string, over: Partial<SecurityEvent> = {}): SecurityEvent {
  const id = uuid();
  return {
    schema_version: 1,
    event_id: id,
    scope: { kind: "org", tenant_id: tenant },
    actor: { kind: "person", ref: "p-actor-secret-ref" },
    device_ref: "d-device-secret-ref",
    action: "recovery.request",
    risk: "high",
    reason: "recovery_requested",
    source: "identity_provider",
    occurred_at: new Date(Date.now() - 1_000).toISOString(),
    correlation_id: `corr-${seq}`,
    ...over
  };
}
const rows = async (text: string, params: unknown[] = []): Promise<Record<string, unknown>[]> => (await db.adminPool.query(text, params)).rows as Record<string, unknown>[];
const recorded = (r: SecurityRecordResult): Extract<SecurityRecordResult, { event_id: string }> => {
  if (r.status === "disabled") throw new Error("disabled");
  return r;
};
const backdateAttempt = async (tenant: string): Promise<void> => {
  await db.adminPool.query("UPDATE security_alerts SET notify_last_attempt_at = now() - interval '10 minutes' WHERE tenant_id = $1", [tenant]);
};

describe("A: varselet leveres som den faste malen og ingenting annet", () => {
  it("kritisk varsel -> én melding med alvor, type, tid og korrelasjons-id; ingen tenant, aktør, enhet eller id-er; varselet er markert levert", async () => {
    const t = await freshTenant();
    const { rec, transport } = rig();
    const event = recovery(t);
    const res = recorded(await rec.record(event));
    expect(res.delivery).toEqual({ attempted: 1, delivered: 1, failed: 0, codes: [] });
    expect(transport.sent).toHaveLength(1);
    const sent = transport.sent[0]!;
    expect(sent.recipient).toBe(RECIPIENT);
    expect(sent.sender).toBe(SENDER);
    expect(sent.account).toBe(ACCOUNT);
    const alert = res.alerts[0]!;
    expect(sent.text).toMatch(/^JARVIS SIKKERHETSVARSEL; alvor: KRITISK; type: recovery_or_passkey; tid: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z; ref: corr-\d+$/);
    expect(sent.text.endsWith(`; ref: ${event.correlation_id}`)).toBe(true);
    for (const secret of [t, "p-actor-secret-ref", "d-device-secret-ref", event.event_id, alert.alert_id, "recovery.request", "high"]) expect(sent.text, secret).not.toContain(secret);
    const [row] = await rows("SELECT notified_at IS NOT NULL AS notified, notify_attempts, notify_last_error FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'recovery_or_passkey'", [t]);
    expect(row).toEqual({ notified: true, notify_attempts: 1, notify_last_error: null });
  });

  it("teksten er nøyaktig malen for varselets alvor, regel, vindusslutt og korrelasjon", async () => {
    const t = await freshTenant();
    const { rec, transport } = rig();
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
    const { rec, transport } = rig();
    transport.next = [{ ok: false, code: "transport_unreachable" }];
    const res = recorded(await rec.record(recovery(t)));
    expect(res.status).toBe("recorded");
    expect(res.delivery).toEqual({ attempted: 1, delivered: 0, failed: 1, codes: ["transport_unreachable"] });
    expect(res.intents).toContain("health_alert");
    const [pending] = await rows("SELECT notified_at, notify_attempts, notify_last_error FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'recovery_or_passkey'", [t]);
    expect(pending).toEqual({ notified_at: null, notify_attempts: 1, notify_last_error: "transport_unreachable" });
    const [failure] = await rows("SELECT state, severity, minimum_response FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'channel_failure'", [t]);
    expect(failure).toEqual({ state: "open", severity: "medium", minimum_response: ["health_alert"] });
    await backdateAttempt(t);
    const summary = await rec.dispatchPending({ tenantIds: [t] });
    expect(summary).toEqual({ attempted: 1, delivered: 1, failed: 0, codes: [] });
    expect(transport.sent).toHaveLength(2);
    const [done] = await rows("SELECT notified_at IS NOT NULL AS notified, notify_attempts, notify_last_error FROM security_alerts WHERE tenant_id = $1 AND rule_id = 'recovery_or_passkey'", [t]);
    expect(done).toEqual({ notified: true, notify_attempts: 2, notify_last_error: null });
    expect((await rec.dispatchPending({ tenantIds: [t] })).attempted).toBe(0);
  });

  it("leverandøren avviser (ugyldig nøkkel): koden `transport_rejected` står i utboksen, aldri leverandørtekst", async () => {
    const t = await freshTenant();
    const { rec, transport } = rig();
    transport.next = [{ ok: false, code: "transport_rejected" }];
    const res = recorded(await rec.record(recovery(t)));
    expect(res.delivery.codes).toEqual(["transport_rejected"]);
    const stored = JSON.stringify(await rows("SELECT notify_last_error FROM security_alerts WHERE tenant_id = $1", [t]));
    for (const value of [RECIPIENT, SENDER, ACCOUNT, CREDENTIAL]) expect(stored).not.toContain(value);
  });

  it("ukjent utfall: feilen er synlig og varselet blir liggende; neste forsøk leverer (minst én gang: meldingen kan komme to ganger, aldri null)", async () => {
    const t = await freshTenant();
    const { rec, transport } = rig();
    transport.next = [{ ok: false, code: "transport_outcome_unknown" }];
    const res = recorded(await rec.record(recovery(t)));
    expect(res.delivery.codes).toEqual(["transport_outcome_unknown"]);
    expect(res.intents).toContain("health_alert");
    await backdateAttempt(t);
    expect((await rec.dispatchPending({ tenantIds: [t] })).delivered).toBe(1);
    expect(transport.sent).toHaveLength(2);
    expect(transport.sent[1]?.text).toBe(transport.sent[0]?.text);
  });
});

describe("C: kanalen er ikke konfigurert eller konfigurasjonen er ugyldig - synlig, og tas i bruk uten omstart", () => {
  it("ikke konfigurert: hendelsen og varselet lagres, feilen er synlig (`channel_not_configured`); når miljøet får verdier leverer dispatchPending (konfigurasjonen leses på nytt)", async () => {
    const t = await freshTenant();
    const { rec, transport, env } = rig({ env: {} });
    const res = recorded(await rec.record(recovery(t)));
    expect(res.status).toBe("recorded");
    expect(res.alerts).toHaveLength(1);
    expect(res.delivery).toEqual({ attempted: 1, delivered: 0, failed: 1, codes: ["channel_not_configured"] });
    expect(res.intents).toContain("health_alert");
    expect(transport.sent).toHaveLength(0);
    Object.assign(env, smsEnv());
    await backdateAttempt(t);
    expect((await rec.dispatchPending({ tenantIds: [t] })).delivered).toBe(1);
    expect(transport.sent).toHaveLength(1);
  });

  it("ugyldig konfigurasjon (nøkkel for kort): `channel_config_invalid`, ingenting sendes, og verdien står ingen steder", async () => {
    const t = await freshTenant();
    const { rec, transport } = rig({ env: { ...smsEnv(), [NAMES.credential]: "kort" } });
    const res = recorded(await rec.record(recovery(t)));
    expect(res.delivery.codes).toEqual(["channel_config_invalid"]);
    expect(transport.sent).toHaveLength(0);
    expect(JSON.stringify(await rows("SELECT notify_last_error FROM security_alerts WHERE tenant_id = $1", [t]))).not.toContain("kort");
  });
});

describe("D: timebudsjettet (30 per time som standard) er synlig, ikke et stille tap", () => {
  it("et varsel utover budsjettet feiler synlig med `delivery_rate_limited` og leveres av dispatchPending når timen er gått", async () => {
    const [a, b] = [await freshTenant(), await freshTenant()];
    const { rec, transport, clock } = rig({ maxPerHour: 1 });
    expect(recorded(await rec.record(recovery(a))).delivery.delivered).toBe(1);
    const second = recorded(await rec.record(recovery(b)));
    expect(second.delivery).toEqual({ attempted: 1, delivered: 0, failed: 1, codes: ["delivery_rate_limited"] });
    expect(second.intents).toContain("health_alert");
    expect(transport.sent).toHaveLength(1);
    await backdateAttempt(b);
    expect((await rec.dispatchPending({ tenantIds: [b] })).failed).toBe(1); // fortsatt innenfor timen
    await backdateAttempt(b);
    clock.ms += 3_600_000;
    expect((await rec.dispatchPending({ tenantIds: [b] })).delivered).toBe(1);
    expect(transport.sent).toHaveLength(2);
  });
});
