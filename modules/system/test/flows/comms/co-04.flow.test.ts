import { createHmac, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect } from "vitest";
import {
  OwnerDevice, System, defineFlow, settleDailySchedulers, sleep, until,
  type ApiHandle, type HttpResult, type Row, type TenantSeed
} from "../../../src/index.ts";

/**
 * CO-04: utgående kommunikasjon gjennom eierens ruter `/comms/preview` og `/comms/action` i den ekte api-prosessen, mot ekte Postgres (RLS), med Slack, Twilio og Telegram i FakeWorld.
 * Kjeden som bevises: forhåndsvisning (regelutfall uten kall) -> signert enhetsøkt fra en eierkanal (step-up) -> `gateway.execute()` (policy, ledger) -> felles utgående policy -> journal
 * -> adapter -> leverandør -> revisjon og umiddelbart eiervarsel (klasse D). Sletting av egen melding går i tillegg gjennom fersk lesing før og etter. Uten step-up (klokke- eller
 * talekanal) nektes alt som skriver, og ingenting når leverandøren. STOPP fra operatøren (Twilio 21610) blir en avmelding som stopper neste forsøk før noe kall. Alle tokens, SID-en og
 * pepperen er komponert i kjøretid og ikke leverandørformet; numre og id-er er syntetiske.
 *
 * Telegram er satt opp fordi klasse D krever en klar eiervarsler; daglige jobber markeres kjørt i dag (`settleDailySchedulers`, se runbook).
 */
const flow = defineFlow("CO-04");

const hex = (bytes: number): string => randomBytes(bytes).toString("hex");
const SLACK_TOKEN = `sys-sl-${hex(12)}`;
const TWILIO_SID = `SysFakeSid${hex(8)}`;
const TWILIO_TOKEN = `sys-tw-${hex(12)}`;
const PEPPER = `sys-pepper-${hex(24)}`;
const TELEGRAM_TOKEN = `sys-tg-${hex(10)}`;
const TELEGRAM_CHAT_ID = String(43_000_000 + (randomBytes(2).readUInt16BE(0) % 9_000));

const SLACK_TEAM = "T0SYSFAKE01";
const SLACK_CHANNEL = "C0SYSFAKE01";
const SMS_SENDER = "+4700000000";
const SMS_RECIPIENT = "+4700000001";
const SMS_STOPPED = "+4700000002";
const BASIS = "existing_customer_relationship";
const DISCLOSURE = "Sendt av Jarvis (AI-assistent).";
const SLACK_TEXT = `Møtet er flyttet til torsdag. sys-co04-slack-${hex(4)}`;
const SMS_TEXT = `Pakken din er klar for henting. sys-co04-sms-${hex(4)}`;
const key = (name: string): string => `sys-co04-${name}-${hex(6)}`;

const slackMessage = (text: string) => ({ channel: "slack", account_ref: SLACK_TEAM, recipient: SLACK_CHANNEL, purpose: "transactional", purpose_basis: BASIS, text });
const smsMessage = (recipient: string, text: string) => ({ channel: "sms", account_ref: SMS_SENDER, recipient, purpose: "transactional", purpose_basis: BASIS, text });

interface Actor {
  readonly tenant: TenantSeed;
  readonly device: OwnerDevice;
  readonly grant: string;
}

interface Summary {
  readonly allowed: boolean;
  readonly denial_codes: readonly string[];
  readonly content: { readonly sha256: string | null; readonly ai_disclosure_applied: boolean };
}

interface Sent {
  readonly ok: boolean;
  readonly external_id: string;
  readonly deduplicated: boolean;
  readonly data: { readonly log_id: string; readonly status: string; readonly content_sha256: string };
}

describe(`${flow.id} utgående melding: forhåndsvisning, step-up, felles policy, leverandør, revisjon; uten step-up nektet`, () => {
  let system: System;
  let api: ApiHandle;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  let web: Actor;
  let watch: Actor;
  let bWeb: Actor;
  let voiceGrant = "";
  const slackKey = key("slack");
  let slackSent: Sent | undefined;

  const preview = (actor: Actor, parameters: Record<string, unknown>): Promise<HttpResult> => actor.device.post("/comms/preview", { grant_token: actor.grant, parameters });
  const act = (actor: Actor, action: string, parameters: Record<string, unknown>, idempotencyKey?: string): Promise<HttpResult> =>
    actor.device.post("/comms/action", { grant_token: actor.grant, action, parameters, ...(idempotencyKey === undefined ? {} : { idempotency_key: idempotencyKey }) });
  /** Som runtime-rollen (RLS) med tenantens kontekst og ALLE minnerom (comms-tabellene har i tillegg en RESTRICTIVE minnerom-policy). */
  const runtimeRows = (tenant: TenantSeed, table: string): Promise<Row[]> =>
    system.db.asTenant(tenant.tenantId, async (client) => {
      await client.query("SELECT set_config('jarvis.memory_spaces', 'personal,business,project,shared', true)");
      return (await client.query(`SELECT * FROM ${table}`)).rows as Row[];
    });
  const summaryOf = (res: HttpResult): Summary => (res.body as { data: Summary }).data;
  const sentOf = (res: HttpResult): Sent => res.body as Sent;
  const journal = (tenant: TenantSeed): Promise<Row[]> => system.rows.of("comms_outbound_log", tenant.tenantId);
  const ledger = (tenant: TenantSeed): Promise<Row[]> => system.rows.of("tool_executions", tenant.tenantId);
  const policyFor = async (tenant: TenantSeed, action: string): Promise<Row[]> => (await system.rows.policyDecisions(tenant.tenantId)).filter((r) => r["tool_id"] === "comms" && r["action"] === action);
  const executed = async (tenant: TenantSeed, action: string): Promise<Row[]> => (await system.rows.audit(tenant.tenantId)).filter((r) => r["type"] === "tool.executed" && r["tool_id"] === "comms" && r["action"] === action);
  const notices = (): string[] => system.vendors.telegram.sent.map((s) => s.text).filter((t) => t.startsWith("Klasse D-handling"));
  const providerCalls = (): number => system.vendors.slack.methods.length + system.vendors.twilio.requests;
  /** Policy-, revisjons- og varselrader skrives etter svaret: vent til minst `min` finnes. */
  const atLeast = <T>(name: string, read: () => Promise<T[]> | T[], min: number): Promise<T[]> =>
    until(name, async () => {
      const rows = await read();
      return rows.length >= min ? rows : undefined;
    }, 20_000, 200);
  /** HMAC-en journalen skal bære: nøkkel utledet av pepperen for formål `content` og tenanten. */
  const contentHmac = (tenantId: string, text: string): string =>
    createHmac("sha256", createHmac("sha256", PEPPER).update(JSON.stringify(["jarvis-comms-pepper-v2", "content", tenantId])).digest()).update(text).digest("hex");

  async function actorFor(tenant: TenantSeed, deviceId: string, kind: "web_browser" | "watch", channel: string): Promise<Actor> {
    const device = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant, deviceId, kind });
    return { tenant, device, grant: await device.authorize({ channel }) };
  }

  beforeAll(async () => {
    system = await System.create({ label: "co04" });
    for (const [name, value] of [["slack_token", SLACK_TOKEN], ["twilio_token", TWILIO_TOKEN], ["comms_pepper", PEPPER], ["telegram_token", TELEGRAM_TOKEN]] as const) system.scanner.addCanary(name, value);
    await settleDailySchedulers(system.db.adminPool);
    api = await system.startApi({
      flags: {
        JARVIS_COMMS_OUTBOUND: "on",
        JARVIS_COMMS_CHANNELS: "slack,sms",
        JARVIS_STEPUP_CHANNEL_BINDING: "enforce",
        JARVIS_COMMS_QUIET_HOURS: "off",
        JARVIS_COMMS_CONTENT_PEPPER: PEPPER,
        JARVIS_SLACK_BOT_TOKEN: SLACK_TOKEN,
        JARVIS_TWILIO_ACCOUNT_SID: TWILIO_SID,
        JARVIS_TWILIO_AUTH_TOKEN: TWILIO_TOKEN,
        JARVIS_TELEGRAM_TOKEN: TELEGRAM_TOKEN,
        JARVIS_TELEGRAM_CHAT_ID: TELEGRAM_CHAT_ID,
        JARVIS_POLICY_AUDIT_SINK: "db"
      }
    });
    owner = system.db.owner;
    tenantB = await system.db.addTenant("b");
    web = await actorFor(owner, "dev-co04-web", "web_browser", "web");
    watch = await actorFor(owner, "dev-co04-watch", "watch", "watch");
    bWeb = await actorFor(tenantB, "dev-co04-b-web", "web_browser", "web");
    const voice = await web.device.tryAuthorize({ channel: "voice" });
    if (!voice.ok) throw new Error(`voice_grant_refused:${voice.status}`);
    voiceGrant = voice.grant;
  });

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("uten autorisert konto avslår forhåndsvisningen; etter autorisering (step-up) er den tillatt, uten noe kall eller journalrad", async () => {
    const before = summaryOf(await preview(web, slackMessage(SLACK_TEXT)));
    expect(before.allowed).toBe(false);
    expect(before.denial_codes).toContain("account_not_authorized");
    for (const [channel, accountRef, provider] of [["slack", SLACK_TEAM, "slack"], ["sms", SMS_SENDER, "twilio"]] as const) {
      const res = await act(web, "authorize_account", { channel, account_ref: accountRef, provider });
      expect(res.status, res.text).toBe(200);
    }
    const accounts = await system.rows.of("comms_authorized_accounts", owner.tenantId);
    expect(accounts.map((a) => [a["channel"], a["provider"], a["account_ref"]]).sort()).toEqual([["slack", "slack", SLACK_TEAM], ["sms", "twilio", SMS_SENDER]]);
    const after = await preview(web, slackMessage(SLACK_TEXT));
    expect(after.status).toBe(200);
    expect(summaryOf(after).allowed, after.text).toBe(true);
    expect(summaryOf(after).content.ai_disclosure_applied).toBe(true);
    expect(summaryOf(after).content.sha256).toBe(contentHmac(owner.tenantId, `${SLACK_TEXT}\n\n${DISCLOSURE}`));
    expect(await journal(owner)).toEqual([]);
    expect(providerCalls()).toBe(0);
  }, 60_000);

  flow.negative("klasse D uten step-up (klokke- og talekanal) nektes: ingen kall, ingen journal-, ledger- eller policyrad", async () => {
    const before = { ledger: (await ledger(owner)).length, journal: (await journal(owner)).length, policy: (await policyFor(owner, "send")).length, notices: notices().length };
    for (const [actor, channel] of [[watch, "watch"], [{ ...web, grant: voiceGrant }, "voice"]] as const) {
      for (const [action, parameters, idempotencyKey] of [
        ["send", slackMessage(SLACK_TEXT), key(`nostepup-${channel}`)],
        ["delete_message", { channel: "slack", account_ref: SLACK_TEAM, recipient: SLACK_CHANNEL, target_message_id: "1700000001.000001" }, key(`nostepup-del-${channel}`)],
        ["authorize_account", { channel: "slack", account_ref: "T0SYSFAKE99", provider: "slack" }, undefined]
      ] as const) {
        const res = await act(actor, action, parameters, idempotencyKey);
        expect([res.status, res.body], `${channel} ${action}`).toEqual([403, expect.objectContaining({ error: "step_up_required", reason: `step_up_required:channel_${channel}_not_allowed` })]);
      }
    }
    await sleep(1_000);
    expect({ ledger: (await ledger(owner)).length, journal: (await journal(owner)).length, policy: (await policyFor(owner, "send")).length, notices: notices().length }).toEqual(before);
    expect((await system.rows.of("comms_authorized_accounts", owner.tenantId)).map((a) => a["account_ref"])).not.toContain("T0SYSFAKE99");
    expect(providerCalls()).toBe(0);
  }, 60_000);

  flow.step("send med signert eierøkt: leverandøren får meldingen én gang med AI-opplysning, journal, ledger, policy, revisjon og eiervarsel", async () => {
    const res = await act(web, "send", slackMessage(SLACK_TEXT), slackKey);
    expect(res.status, res.text).toBe(200);
    slackSent = sentOf(res);
    expect(slackSent.deduplicated).toBe(false);
    expect(system.vendors.slack.posted.map((m) => [m.channel, m.text])).toEqual([[SLACK_CHANNEL, `${SLACK_TEXT}\n\n${DISCLOSURE}`]]);
    expect(slackSent.external_id).toBe(system.vendors.slack.posted[0]?.ts);

    const rows = await journal(owner);
    expect(rows).toHaveLength(1);
    const row = rows[0] as Row;
    expect(row).toMatchObject({
      kind: "message", channel: "slack", provider: "slack", account_ref: SLACK_TEAM, status: "sent", source: "tool", person_id: owner.personId,
      provider_message_id: slackSent.external_id, ai_disclosure_applied: true, purpose: "transactional", log_id: slackSent.data.log_id, content_hash_version: 2
    });
    expect(row["content_sha256"]).toBe(contentHmac(owner.tenantId, `${SLACK_TEXT}\n\n${DISCLOSURE}`));
    expect(row["request_id"]).toContain(slackKey);
    expect(String(row["recipient_hint"])).not.toContain(SLACK_CHANNEL);
    // Journalen bærer aldri meldingsteksten eller hele mottakeren.
    expect(JSON.stringify(row)).not.toContain(SLACK_TEXT);
    expect(JSON.stringify(row)).not.toContain(SLACK_CHANNEL);

    const entry = (await ledger(owner)).filter((l) => l["action"] === "send");
    expect(entry.map((l) => [l["tool_id"], l["status"], l["external_id"], l["idempotency_key"]])).toEqual([["comms", "succeeded", slackSent.external_id, row["request_id"]]]);
    const policy = await atLeast("policy comms.send", () => policyFor(owner, "send"), 1);
    expect(policy.map((p) => [p["decision"], p["capability_class"], p["person_id"], p["process"]])).toEqual([["ALLOW", "D", owner.personId, "api"]]);
    const audit = await atLeast("audit comms.send", () => executed(owner, "send"), 1);
    expect(audit.map((a) => [a["capability_class"], a["person_id"]])).toEqual([["D", owner.personId]]);
    const notice = await atLeast("eiervarsel", notices, 1);
    expect(notice).toHaveLength(1);
    expect(notice[0]).toContain("Verktøy: comms.send");
    expect(notice[0]).toContain(slackSent.external_id);
    expect(notice[0]).not.toContain(SLACK_TEXT);
    expect(system.vendors.telegram.sent.filter((s) => s.text.startsWith("Klasse D-handling")).map((s) => s.chatId)).toEqual([TELEGRAM_CHAT_ID]);
  }, 60_000);

  flow.step("samme nøkkel gir dedup uten nytt kall; en ny nøkkel til samme kalde mottaker samme døgn nektes av rate-taket og journalføres", async () => {
    const replay = await act(web, "send", slackMessage(SLACK_TEXT), slackKey);
    expect(replay.status, replay.text).toBe(200);
    expect(sentOf(replay)).toMatchObject({ external_id: slackSent?.external_id, deduplicated: true });
    const second = await act(web, "send", slackMessage(`Og en ting til. sys-co04-second-${hex(4)}`), key("second"));
    expect(second.status, second.text).toBe(403);
    expect(second.body).toMatchObject({ error: "comms_policy_denied", denial_codes: ["rate_limit_cold_recipient_day"] });
    expect(system.vendors.slack.posted).toHaveLength(1);
    const rows = await journal(owner);
    expect(rows.map((r) => r["status"]).sort()).toEqual(["denied", "sent"]);
    expect(rows.find((r) => r["status"] === "denied")).toMatchObject({ log_id: (second.body as { journal_id: string }).journal_id, denial_codes: ["rate_limit_cold_recipient_day"] });
    expect(notices()).toHaveLength(1);
  }, 60_000);

  flow.step("sletting av egen melding (klasse D): fersk lesing før og etter, borte hos leverandøren, koblet journalrad og varsel", async () => {
    const target = String(slackSent?.external_id);
    const res = await act(web, "delete_message", { channel: "slack", account_ref: SLACK_TEAM, recipient: SLACK_CHANNEL, target_message_id: target }, key("delete"));
    expect(res.status, res.text).toBe(200);
    expect(system.vendors.slack.messages()).toEqual([]);
    expect(system.vendors.slack.methods.filter((m) => m === "chat.delete")).toHaveLength(1);
    // Lesing før (preflight) og etter (etterbetingelsen «borte»), ikke bare slettekallet.
    const order = system.vendors.slack.methods.slice(system.vendors.slack.methods.indexOf("chat.postMessage") + 1);
    const deleteAt = order.indexOf("chat.delete");
    expect(order.slice(0, deleteAt)).toContain("conversations.history");
    expect(order.slice(deleteAt + 1)).toContain("conversations.history");
    const rows = await journal(owner);
    const deleted = rows.filter((r) => r["kind"] === "delete");
    expect(deleted.map((r) => [r["status"], r["target_log_id"], r["provider_message_id"]])).toEqual([["sent", slackSent?.data.log_id, target]]);
    const entry = (await ledger(owner)).filter((l) => l["action"] === "delete_message");
    expect(entry.map((l) => l["status"])).toEqual(["succeeded"]);
    const policy = await atLeast("policy comms.delete_message", () => policyFor(owner, "delete_message"), 1);
    expect(policy.map((p) => [p["decision"], p["capability_class"]])).toEqual([["ALLOW", "D"]]);
    expect((await atLeast("eiervarsel sletting", notices, 2))[1]).toContain("Verktøy: comms.delete_message");
  }, 60_000);

  flow.step("SMS via Twilio går samme vei; STOPP fra operatøren blir en avmelding som stopper neste forsøk uten kall", async () => {
    const sms = await act(web, "send", smsMessage(SMS_RECIPIENT, SMS_TEXT), key("sms"));
    expect(sms.status, sms.text).toBe(200);
    expect(system.vendors.twilio.messages.map((m) => [m.accountSid, m.from, m.to, m.body])).toEqual([[TWILIO_SID, SMS_SENDER, SMS_RECIPIENT, `${SMS_TEXT}\n\n${DISCLOSURE}`]]);
    expect(sentOf(sms).external_id).toBe(system.vendors.twilio.messages[0]?.sid);

    system.vendors.twilio.rejectNext(21610);
    const stopped = await act(web, "send", smsMessage(SMS_STOPPED, SMS_TEXT), key("stop-first"));
    expect(stopped.status, stopped.text).toBe(403);
    expect(stopped.body).toMatchObject({ error: "tool_denied" });
    expect(system.vendors.twilio.requests).toBe(2);
    const failed = (await journal(owner)).filter((r) => r["status"] === "failed");
    expect(failed.map((r) => [r["channel"], r["kind"], (r["after_state"] as { error?: string }).error])).toEqual([["sms", "message", "comms_provider_rejected:twilio:21610"]]);
    const optOuts = await system.rows.of("comms_recipient_opt_outs", owner.tenantId);
    expect(optOuts.map((o) => [o["channel"], o["source"], o["evidence_ref"]])).toEqual([["sms", "provider_error", "twilio:21610"]]);

    const again = await act(web, "send", smsMessage(SMS_STOPPED, SMS_TEXT), key("stop-again"));
    expect(again.status, again.text).toBe(403);
    expect(again.body).toMatchObject({ error: "comms_policy_denied", denial_codes: expect.arrayContaining(["recipient_opted_out"]) });
    expect(system.vendors.twilio.requests).toBe(2);
    expect(system.vendors.twilio.messages).toHaveLength(1);
  }, 60_000);

  flow.tenantProbe("tenant B (egen web-økt med step-up) får ikke bruke eierens kanaler og ser ingen av eierens rader", async () => {
    const before = providerCalls();
    for (const res of [
      await preview(bWeb, slackMessage(SLACK_TEXT)),
      await act(bWeb, "send", slackMessage(SLACK_TEXT), key("tenant-b")),
      await act(bWeb, "list_outbound", {}),
      await act(bWeb, "authorize_account", { channel: "slack", account_ref: SLACK_TEAM, provider: "slack" })
    ]) {
      expect([res.status, res.body], res.text).toEqual([403, expect.objectContaining({ error: "owner_required" })]);
    }
    expect(providerCalls()).toBe(before);
    for (const table of ["comms_outbound_log", "comms_authorized_accounts", "comms_recipient_opt_outs"]) {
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
