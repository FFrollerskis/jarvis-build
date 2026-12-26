import { createHmac, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { afterAll, beforeAll, describe, expect } from "vitest";
import {
  OwnerDevice, System, defineFlow, settleDailySchedulers, until,
  type ApiHandle, type HttpResult, type Row, type TenantSeed
} from "../../../src/index.ts";

/**
 * CO-05: signerte innkommende webhooks (Slack, Meta, Twilio, Telnyx) mot den ekte api-prosessen og ekte Postgres (RLS), og varselkjeden videre til eieren.
 * Kjeden: signatur over de rå bytene -> autorisert konto -> `comms_inbound_events` (ubetrodd data, idempotent) -> svarsveipet (`JARVIS_COMMS_REPLY_SWEEP`) -> åpen
 * oppfølging -> oppfølgingsvarselet (`JARVIS_V2_PUSH_ENABLED`) -> Telegram (FakeWorld). Feil, gammel eller manglende signatur gir 401 uten rader.
 *
 * Testen signerer selv, etter de samme oppskriftene verifiseringen dokumenterer (leverandørenes virkelige oppførsel er ikke bevist). Det finnes ikke noe umiddelbart varsel
 * ved mottak: varselet går via sveipet (30 min) og pushen (15 min), som fyres med harnessens `fireIntervals`. For at meldingene skal være gamle nok flyttes
 * `received_at` bakover i databasen. Nøkler og hemmeligheter er komponert i kjøretid; numre, id-er og verter er syntetiske.
 */
const flow = defineFlow("CO-05");

const hex = (bytes: number): string => randomBytes(bytes).toString("hex");
const SLACK_SECRET = `sys-sls-${hex(16)}`;
const TWILIO_TOKEN = `sys-tw-${hex(16)}`;
const META_SECRET = `sys-meta-${hex(16)}`;
const META_VERIFY = `sys-verify-${hex(8)}`;
const SLACK_BOT_TOKEN = `sys-sl-${hex(12)}`;
const PEPPER = `sys-pepper-${hex(24)}`;
const TELEGRAM_TOKEN = `sys-tg-${hex(10)}`;
const TELEGRAM_CHAT_ID = String(45_000_000 + (randomBytes(2).readUInt16BE(0) % 9_000));
const telnyx = generateKeyPairSync("ed25519");
const TELNYX_PUBLIC = telnyx.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64");

const BASE = "https://hooks.sys.invalid";
const TEAM = "T0SYSFAKE01";
const OTHER_TEAM = "T0SYSFAKE02";
const SMS_ACCOUNT = "+4700000000";
const TELNYX_ACCOUNT = "+4700000003";
const WA_ACCOUNT = "100000000000001";
const INBOUND_MARK = `sys-co05-innhold-${hex(4)}`;
const SWEEP_MS = 30 * 60_000;
const PUSH_MS = 15 * 60_000;

const nowSeconds = (): number => Math.floor(Date.now() / 1000);
const slackEvent = (eventId: string, team = TEAM) => JSON.stringify({
  type: "event_callback", event_id: eventId, team_id: team,
  event: { type: "message", user: "U0SYSUSER1", channel: "C0SYSFAKE01", ts: `${nowSeconds()}.000100`, text: `Hei fra Slack ${INBOUND_MARK}` }
});
const twilioForm = (): string => new URLSearchParams({ MessageSid: `SM${hex(16)}`, From: "+4700000011", To: SMS_ACCOUNT, Body: `Hei fra SMS ${INBOUND_MARK}` }).toString();
const telnyxEvent = () => JSON.stringify({
  data: {
    event_type: "message.received", id: `evt-sys-${hex(6)}`, occurred_at: new Date().toISOString(),
    payload: { direction: "inbound", from: { phone_number: "+4700000012" }, to: [{ phone_number: TELNYX_ACCOUNT }], text: `Hei fra Telnyx ${INBOUND_MARK}` }
  }
});
const metaEvent = () => JSON.stringify({
  object: "whatsapp_business_account",
  entry: [{ changes: [{ value: { metadata: { phone_number_id: WA_ACCOUNT }, messages: [{ id: `wamid.sys${hex(8)}`, from: "4700000013", timestamp: String(nowSeconds()), type: "text", text: { body: `Hei fra WhatsApp ${INBOUND_MARK}` } }] } }] }]
});

const slackHeaders = (body: string, secret = SLACK_SECRET, ts = nowSeconds()): Record<string, string> => ({
  "content-type": "application/json", "x-slack-request-timestamp": String(ts), "x-slack-signature": `v0=${createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex")}`
});
const metaHeaders = (body: string): Record<string, string> => ({ "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", META_SECRET).update(body).digest("hex")}` });
const twilioHeaders = (body: string, url = `${BASE}/webhooks/comms/twilio`): Record<string, string> => {
  const params = [...new URLSearchParams(body).entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const base = params.reduce((acc, [k, v]) => acc + k + v, url);
  return { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": createHmac("sha1", TWILIO_TOKEN).update(base).digest("base64") };
};
const telnyxHeaders = (body: string, key = telnyx.privateKey, ts = nowSeconds()): Record<string, string> => ({
  "content-type": "application/json", "telnyx-timestamp": String(ts), "telnyx-signature-ed25519": sign(null, Buffer.from(`${ts}|${body}`), key).toString("base64")
});

interface Actor {
  readonly tenant: TenantSeed;
  readonly device: OwnerDevice;
  readonly grant: string;
}

describe(`${flow.id} signerte innkommende meldinger: innboks, idempotens, 401 ved feil signatur, og oppfølgingsvarsel til eieren`, () => {
  let system: System;
  let api: ApiHandle;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  let ownerActor: Actor;
  let bActor: Actor;

  const post = async (provider: string, body: string, headers: Record<string, string>): Promise<{ status: number; text: string }> => {
    const res = await fetch(`${api.baseUrl}/webhooks/comms/${provider}`, { method: "POST", headers, body });
    return { status: res.status, text: await res.text() };
  };
  const inbound = (): Promise<Row[]> => system.rows.of("comms_inbound_events", owner.tenantId);
  const followups = (tenant: TenantSeed): Promise<Row[]> => system.rows.of("business_followups", tenant.tenantId);
  const pushes = () => system.vendors.telegram.sent.filter((s) => s.text.includes("Svar på melding"));
  const act = (actor: Actor, action: string, parameters: Record<string, unknown>): Promise<HttpResult> => actor.device.post("/comms/action", { grant_token: actor.grant, action, parameters });
  const runtimeRows = (tenant: TenantSeed, table: string): Promise<Row[]> =>
    system.db.asTenant(tenant.tenantId, async (client) => {
      await client.query("SELECT set_config('jarvis.memory_spaces', 'personal,business,project,shared', true)");
      return (await client.query(`SELECT * FROM ${table}`)).rows as Row[];
    });

  async function actorFor(tenant: TenantSeed, deviceId: string): Promise<Actor> {
    const device = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant, deviceId, kind: "web_browser" });
    return { tenant, device, grant: await device.authorize({ channel: "web", memorySpace: "business" }) };
  }

  beforeAll(async () => {
    system = await System.create({ label: "co05" });
    for (const [name, value] of [["slack_signing", SLACK_SECRET], ["twilio_token", TWILIO_TOKEN], ["meta_secret", META_SECRET], ["meta_verify", META_VERIFY], ["slack_bot", SLACK_BOT_TOKEN], ["comms_pepper", PEPPER], ["telegram_token", TELEGRAM_TOKEN]] as const) {
      system.scanner.addCanary(name, value);
    }
    owner = system.db.owner;
    await settleDailySchedulers(system.db.adminPool);
    // Stilletidsvinduet settes til én time langt fra nå, uansett når flyten kjører.
    const osloHour = Number(new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Oslo", hour12: false, hour: "2-digit" }).format(new Date())) % 24;
    api = await system.startApi({
      flags: {
        JARVIS_COMMS_WEBHOOKS: "slack,meta,twilio,telnyx",
        JARVIS_COMMS_TENANT_ID: owner.tenantId,
        JARVIS_COMMS_PUBLIC_BASE_URL: BASE,
        JARVIS_SLACK_SIGNING_SECRET: SLACK_SECRET,
        JARVIS_TWILIO_AUTH_TOKEN: TWILIO_TOKEN,
        JARVIS_META_APP_SECRET: META_SECRET,
        JARVIS_META_WEBHOOK_VERIFY_TOKEN: META_VERIFY,
        JARVIS_TELNYX_WEBHOOK_PUBLIC_KEY: TELNYX_PUBLIC,
        JARVIS_COMMS_OUTBOUND: "on",
        JARVIS_COMMS_CHANNELS: "slack,sms,whatsapp",
        JARVIS_SLACK_BOT_TOKEN: SLACK_BOT_TOKEN,
        JARVIS_COMMS_CONTENT_PEPPER: PEPPER,
        JARVIS_STEPUP_CHANNEL_BINDING: "enforce",
        JARVIS_COMMS_REPLY_SWEEP: "on",
        JARVIS_COMMS_REPLY_AFTER_HOURS: "1",
        JARVIS_V2_PUSH_ENABLED: "true",
        JARVIS_V2_PUSH_QUIET_START: String((osloHour + 10) % 24),
        JARVIS_V2_PUSH_QUIET_END: String((osloHour + 11) % 24),
        JARVIS_TELEGRAM_TOKEN: TELEGRAM_TOKEN,
        JARVIS_TELEGRAM_CHAT_ID: TELEGRAM_CHAT_ID,
        JARVIS_POLICY_AUDIT_SINK: "db"
      }
    });
    tenantB = await system.db.addTenant("b");
    // Harnessen oppretter bare det personlige rommet; innkommende meldinger lagres i `business` (standard).
    for (const [index, tenant] of [owner, tenantB].entries()) {
      await system.db.adminPool.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'business') ON CONFLICT DO NOTHING", [`business-sys-co05-${index}`, tenant.tenantId]);
    }
    ownerActor = await actorFor(owner, "dev-co05-owner");
    bActor = await actorFor(tenantB, "dev-co05-b");
  }, 90_000);

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("eieren autoriserer kontoene; Metas håndtrykk ekkoer challenge kun med riktig token", async () => {
    for (const [channel, accountRef, provider] of [["slack", TEAM, "slack"], ["sms", SMS_ACCOUNT, "twilio"], ["sms", TELNYX_ACCOUNT, "telnyx"], ["whatsapp", WA_ACCOUNT, "meta_whatsapp"]] as const) {
      const res = await act(ownerActor, "authorize_account", { channel, account_ref: accountRef, provider });
      expect(res.status, `${provider} ${res.text}`).toBe(200);
    }
    const handshake = (token: string) => fetch(`${api.baseUrl}/webhooks/comms/meta?hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=sys123`);
    const ok = await handshake(META_VERIFY);
    expect([ok.status, await ok.text()]).toEqual([200, "sys123"]);
    expect((await handshake("sys-feil-token")).status).toBe(403);
    expect(await inbound()).toEqual([]);
  }, 60_000);

  flow.negative("feil, gammel eller manglende signatur gir 401 for alle fire leverandører, og ingenting lagres", async () => {
    const slack = slackEvent("Ev0SYSBAD1");
    const form = twilioForm();
    const tel = telnyxEvent();
    const meta = metaEvent();
    const stranger = generateKeyPairSync("ed25519");
    const attempts: [string, string, Record<string, string>][] = [
      ["slack", slack, slackHeaders(slack, `${SLACK_SECRET}x`)],
      ["slack", slack, slackHeaders(slack, SLACK_SECRET, nowSeconds() - 600)],
      ["slack", slack, { "content-type": "application/json" }],
      ["slack", slackEvent("Ev0SYSBAD2"), slackHeaders(slack)],
      ["twilio", form, twilioHeaders(form, `${BASE}/webhooks/comms/twilio?annen=1`)],
      ["twilio", twilioForm(), twilioHeaders(form)],
      ["telnyx", tel, telnyxHeaders(tel, stranger.privateKey)],
      ["telnyx", tel, telnyxHeaders(tel, telnyx.privateKey, nowSeconds() - 600)],
      ["meta", `${meta} `, metaHeaders(meta)]
    ];
    for (const [provider, body, headers] of attempts) {
      const res = await post(provider, body, headers);
      expect([res.status, res.text], provider).toEqual([401, JSON.stringify({ error: "invalid_signature" })]);
    }
    expect(await inbound()).toEqual([]);
    expect(await followups(owner)).toEqual([]);
    system.allowStderr({ msg: "comms_webhook_rejected", reason: "de ni forsøkene over har feil eller manglende signatur og avvises med en fast årsakskode" });
  }, 60_000);

  flow.step("gyldig signatur: én rad per melding i eierens tenant (ubetrodd, verifisert, avsender pseudonymisert), gjentatt levering er idempotent, ukjent konto ignoreres", async () => {
    const slack = slackEvent("Ev0SYSOK1");
    const form = twilioForm();
    const tel = telnyxEvent();
    const meta = metaEvent();
    for (const [provider, body, headers] of [["slack", slack, slackHeaders(slack)], ["twilio", form, twilioHeaders(form)], ["telnyx", tel, telnyxHeaders(tel)], ["meta", meta, metaHeaders(meta)]] as const) {
      const res = await post(provider, body, headers);
      expect(res.status, `${provider} ${res.text}`).toBe(200);
    }
    const again = await post("slack", slack, slackHeaders(slack));
    expect(again.status).toBe(200);
    expect(JSON.parse(again.text)).toMatchObject({ events: { inserted: 0, duplicates: 1 } });
    const foreign = slackEvent("Ev0SYSOTHER", OTHER_TEAM);
    const ignored = await post("slack", foreign, slackHeaders(foreign));
    expect(JSON.parse(ignored.text)).toMatchObject({ events: { inserted: 0, ignored: 1 } });

    const rows = await inbound();
    expect(rows.map((r) => [r["provider"], r["channel"], r["account_ref"]]).sort()).toEqual([["meta", "whatsapp", WA_ACCOUNT], ["slack", "slack", TEAM], ["telnyx", "sms", TELNYX_ACCOUNT], ["twilio", "sms", SMS_ACCOUNT]]);
    for (const row of rows) {
      expect(row).toMatchObject({ kind: "message", trust_level: "untrusted", signature_verified: true, memory_space_id: "business", tenant_id: owner.tenantId });
      expect(String(row["content_excerpt"])).toContain(INBOUND_MARK);
      expect(String(row["sender_hash"])).toMatch(/^[0-9a-f]{64}$/);
      expect(String(row["sender_hint"])).not.toContain("4700000012");
      expect(String(row["source"])).toBe(`webhook:${String(row["provider"])}`);
    }
    const list = await act(ownerActor, "list_inbound", {});
    expect(list.status, list.text).toBe(200);
    expect(JSON.stringify(list.body)).toContain(INBOUND_MARK);
  }, 60_000);

  flow.step("ubesvart etter fristen: sveipet lager oppfølginger og varselet går til eierens Telegram, uten meldingsinnholdet", async () => {
    // Før fristen (1 t) lager sveipet ingenting.
    expect((await api.proc.fireIntervals(SWEEP_MS)).errors).toBe(0);
    await system.db.adminPool.query("SELECT pg_sleep(1.5)");
    expect(await followups(owner)).toEqual([]);
    await system.db.adminPool.query("UPDATE comms_inbound_events SET received_at = now() - interval '2 hours'");
    expect((await api.proc.fireIntervals(SWEEP_MS)).errors).toBe(0);
    const created = await until("fire oppfølginger", async () => {
      const found = await followups(owner);
      return found.length >= 4 ? found : undefined;
    }, 30_000, 200);
    expect(created).toHaveLength(4);
    const ids = (await inbound()).map((r) => `reply-pending:${String(r["event_id"])}`).sort();
    expect(created.map((r) => r["idempotency_key"]).sort()).toEqual(ids);
    expect((await api.proc.fireIntervals(PUSH_MS)).errors).toBe(0);
    const sent = await until("push til Telegram", async () => (pushes().length > 0 ? pushes() : undefined), 30_000, 200);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.chatId).toBe(TELEGRAM_CHAT_ID);
    expect(sent[0]?.text).not.toContain(INBOUND_MARK);
    // Sveipet en gang til lager ingen nye oppfølginger.
    await api.proc.fireIntervals(SWEEP_MS);
    await system.db.adminPool.query("SELECT pg_sleep(1)");
    expect(await followups(owner)).toHaveLength(4);
    expect(pushes()).toHaveLength(1);
  }, 90_000);

  flow.tenantProbe("tenant B får ikke lese eierens innboks og ingen rader, oppfølginger eller varsler hører til B", async () => {
    const res = await act(bActor, "list_inbound", {});
    expect([res.status, res.body], res.text).toEqual([403, expect.objectContaining({ error: "owner_required" })]);
    for (const table of ["comms_inbound_events", "business_followups", "comms_authorized_accounts"]) {
      expect(await system.rows.of(table, tenantB.tenantId), table).toEqual([]);
      expect(await runtimeRows(tenantB, table), table).toEqual([]);
      expect((await runtimeRows(owner, table)).length, table).toBeGreaterThan(0);
    }
    const report = await system.rows.isolationReport([owner.tenantId, tenantB.tenantId]);
    expect(report.violations).toEqual([]);
    for (const table of ["audit_events", "sessions"]) expect(report.proven, table).toContain(table);

    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
  }, 60_000);
});
