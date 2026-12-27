import { createHmac, randomBytes, randomInt } from "node:crypto";
import { afterAll, beforeAll, describe, expect } from "vitest";
import {
  OwnerDevice, System, defineFlow, settleDailySchedulers,
  type ApiHandle, type HttpResult, type Row, type TenantSeed
} from "../../../src/index.ts";

/**
 * FI-01: en pengehandling gjennom en ekte api-prosess: klasse D med step-up, leverandør (Stripe-faken), tilbakelesing, journal og varsel, og at en gjentakelse aldri
 * betaler to ganger. Beviset går på det leverandøren faktisk mottok (`POST /v1/payment_intents` og `POST /v1/refunds`) og på radene, aldri bare på statuskoder.
 *
 * IKKE bevist her, og derfor står raden som `planned` (delbevis): INGEN produksjonsvei oppretter en betalingsintensjon (`finance.create_payment_intent` finnes kun som
 * verktøy uten rute, modellflate eller jobb som kaller det), så intensjonen såes her med den samme INSERT-en `createPaymentIntent` gjør. Kun Stripe-veien er dekket
 * (Vipps-, Neonomics- og Wallester-innsendingen er ikke bevist).
 */
const flow = defineFlow("FI-01");

const SUBMIT = "finance.submit_payment_intent";
const SUBMIT_REFUND = "finance_stripe.submit_refund";

describe(`${flow.id} pengehandling: klasse D med step-up, leverandør, tilbakelesing, journal, varsel og idempotent gjentakelse`, () => {
  let system: System;
  let api: ApiHandle;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  let web: OwnerDevice;
  /** Samme enhet med en økt i business-rommet: finanstabellene ligger der, og chattens verktøy bindes til øktens rom. */
  let webBusiness: OwnerDevice;
  let telegramBridge: OwnerDevice;
  let voiceGateway: OwnerDevice;
  let bWeb: OwnerDevice;
  let webhookSecret: string;
  let chatId: string;
  /** Betalingen de positive stegene bygger videre på: innsendt, oppgjort og delvis refundert. */
  let paid: { readonly intentId: string; readonly confirmationId: string };

  const seedIntent = async (label: string, amountOre: number, tenant: TenantSeed = owner): Promise<string> => {
    const id = `fin-pi-sys-fi01-${label}`;
    await system.db.adminPool.query(
      `INSERT INTO payment_intents (payment_intent_id, tenant_id, idempotency_key, purpose, amount_ore, currency, vendor_name, account_code, provider, owner_person_id)
       VALUES ($1, $2, $3, 'sys-fi01', $4, 'NOK', 'Syntetisk mottaker', '6540', 'stripe', $5)`,
      [id, tenant.tenantId, `idem-${id}`, amountOre, tenant.personId]
    );
    return id;
  };
  const rowsBy = (table: string, column: string, value: string, tenant: TenantSeed = owner): Promise<Row[]> => system.rows.of(table, tenant.tenantId, { column, value });
  const intent = async (id: string): Promise<Row> => (await rowsBy("payment_intents", "payment_intent_id", id))[0] as Row;
  const eventTypes = async (id: string): Promise<string[]> =>
    (await rowsBy("payment_intent_events", "payment_intent_id", id)).map((r) => String(r["event_type"])).sort();
  const audit = async (tool: string, action: string): Promise<Row[]> =>
    (await system.rows.audit(owner.tenantId)).filter((r) => r["tool_id"] === tool && r["action"] === action);
  const ledger = async (tool: string, action: string): Promise<Row[]> =>
    (await system.rows.of("tool_executions", owner.tenantId)).filter((r) => r["tool_id"] === tool && r["action"] === action);

  const money = (device: OwnerDevice, action: "preview" | "request", parameters: Record<string, string>): Promise<HttpResult> =>
    device.post("/finance/actions", { grant_token: device.grantToken, action, parameters });
  const requestMoney = async (parameters: Record<string, string>): Promise<string> => {
    const res = await money(web, "request", parameters);
    expect(res.status, res.text).toBe(200);
    return (res.body as { data: { confirmation_id: string } }).data.confirmation_id;
  };
  const decide = (device: OwnerDevice, confirmationId: string, decision: "approve" | "reject" = "approve"): Promise<HttpResult> =>
    device.post("/confirmations", { grant_token: device.grantToken, action: "decide", parameters: { confirmation_id: confirmationId, decision } });
  const pendingIds = async (device: OwnerDevice): Promise<string[]> => {
    const res = await device.post("/confirmations", { grant_token: device.grantToken, action: "list" });
    expect(res.status, res.text).toBe(200);
    return (res.body as { data: Array<{ confirmation_id: string }> }).data.map((c) => c.confirmation_id);
  };
  /** En webhook signert slik Stripe gjør det (`t=<unix>,v1=<HMAC-SHA256>` over `t.kropp`). */
  const stripeWebhook = async (event: Record<string, unknown>): Promise<{ status: number; body: unknown }> => {
    const body = JSON.stringify(event);
    const at = Math.floor(Date.now() / 1000);
    const signature = createHmac("sha256", webhookSecret).update(`${at}.${body}`).digest("hex");
    const res = await fetch(`${api.baseUrl}/webhooks/stripe`, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": `t=${at},v1=${signature}` }, body });
    return { status: res.status, body: (await res.json()) as unknown };
  };
  /** Rader runtime-rollen (RLS) ser i en finanstabell når konteksten er tenanten OG business-rommet: finanstabellene er styrt av begge. */
  const seenByRuntime = (tenant: TenantSeed, table: string): Promise<Row[]> =>
    system.db.asTenant(tenant.tenantId, async (client) => {
      await client.query("SELECT set_config('jarvis.memory_spaces', 'business', true)");
      return (await client.query(`SELECT * FROM ${table}`)).rows as Row[];
    });
  /** Ingen penger har beveget seg: hverken betaling eller refusjon er sendt til leverandøren. */
  const wire = (): { intents: number; refunds: number } => ({ intents: system.vendors.stripe.intentPosts.length, refunds: system.vendors.stripe.posts.length });

  beforeAll(async () => {
    system = await System.create({ label: "fi01" });
    owner = system.db.owner;
    tenantB = await system.db.addTenant("b");
    const stripeKey = `sys-stripe-${randomBytes(16).toString("hex")}`;
    const telegramToken = `sys-tg-${randomBytes(16).toString("hex")}`;
    webhookSecret = `sys-whsig-${randomBytes(16).toString("hex")}`;
    chatId = String(900_000_000 + randomInt(1_000_000));
    system.scanner.addCanary("stripe_secret", stripeKey);
    system.scanner.addCanary("stripe_webhook_secret", webhookSecret);
    system.scanner.addCanary("telegram_token", telegramToken);
    await settleDailySchedulers(system.db.adminPool);
    api = await system.startApi({
      flags: {
        JARVIS_STEPUP_CHANNEL_BINDING: "enforce",
        JARVIS_STRIPE_SECRET_KEY: stripeKey,
        JARVIS_STRIPE_TENANT_ID: owner.tenantId,
        JARVIS_STRIPE_WEBHOOK_SECRET: webhookSecret,
        JARVIS_TELEGRAM_TOKEN: telegramToken,
        JARVIS_TELEGRAM_CHAT_ID: chatId,
        JARVIS_GEMMA_LOCAL_URL: `${system.world.url}/model/gemma-local`,
        JARVIS_BACKGROUND_YIELD_MAX_MS: "0",
        JARVIS_TOOL_TURN_MODEL: "off"
      }
    });
    web = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-fi01-web", kind: "web_browser" });
    telegramBridge = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-fi01-tg", kind: "telegram_gateway" });
    voiceGateway = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-fi01-voice", kind: "voice_gateway" });
    bWeb = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: tenantB, deviceId: "dev-fi01-b-web", kind: "web_browser" });
    await web.authorize({ channel: "web" });
    // Seeden oppretter bare `personal`-rommet; en business-økt krever raden (samme forutsetning som i CO-05).
    await system.db.adminPool.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('business', $1, 'business') ON CONFLICT DO NOTHING", [owner.tenantId]);
    webBusiness = web.via(api.baseUrl);
    await webBusiness.authorize({ channel: "web", memorySpace: "business" });
    await telegramBridge.authorize({ channel: "telegram" });
    await voiceGateway.authorize({ channel: "voice" });
    await bWeb.authorize({ channel: "web" });
  });

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("eieren forhåndsviser, ber om og godkjenner innsendingen med step-up: nøyaktig én PaymentIntent hos leverandøren med idempotensnøkkel og beløp, og rad, hendelser, journal og Telegram-varsel", async () => {
    const id = await seedIntent("pay", 45_000);
    const preview = await money(web, "preview", { tool: SUBMIT, payment_intent_id: id });
    expect(preview.status, preview.text).toBe(200);
    expect(preview.body).toMatchObject({ ok: true, data: { tool: SUBMIT, target_id: id, allowed: true, binding: { expected_amount_ore: 45_000, expected_currency: "NOK" } } });
    const confirmationId = await requestMoney({ tool: SUBMIT, payment_intent_id: id });
    expect(wire(), "forhåndsvisning og forespørsel sender ingenting").toEqual({ intents: 0, refunds: 0 });
    expect(await intent(id)).toMatchObject({ state: "draft", provider_ref: null });
    const telegramBefore = system.vendors.telegram.sent.length;

    const res = await decide(web, confirmationId);
    expect(res.status, res.text).toBe(200);
    expect(res.body).toMatchObject({ ok: true, data: { confirmation_id: confirmationId, decision: "approve", executed: true, tool: SUBMIT, result: { ok: true } } });

    const posts = system.vendors.stripe.intentPosts;
    expect(posts.map((p) => p.idempotencyKey)).toEqual([`stripe-submit:${id}`]);
    expect(Object.fromEntries(new URLSearchParams(posts[0]?.body))).toEqual({
      amount: "45000", currency: "nok", "automatic_payment_methods[enabled]": "true", "automatic_payment_methods[allow_redirects]": "never",
      "metadata[jarvis_payment_intent_id]": id, "metadata[jarvis_tenant_id]": owner.tenantId
    });
    const row = await intent(id);
    expect(row).toMatchObject({ state: "provider_acknowledged", provider_ref: "pi_sys_1", provider_status: "requires_payment_method", provider_reported_currency: "NOK" });
    expect(String(row["provider_reported_amount_ore"])).toBe("45000");
    expect(await eventTypes(id)).toEqual(expect.arrayContaining(["provider_acknowledged", "submitted"]));
    const entries = await ledger("finance", "submit_payment_intent");
    expect(entries.map((r) => [r["idempotency_key"], r["status"]])).toEqual([[`confirmation:${confirmationId}`, "succeeded"]]);
    expect((await audit("finance", "submit_payment_intent")).map((r) => r["type"])).toContain("tool.executed");

    const notices = system.vendors.telegram.sent.slice(telegramBefore);
    expect(notices.map((n) => n.chatId)).toEqual([chatId]);
    expect(notices[0]?.text).toContain("Klasse D-handling utført");
    expect(notices[0]?.text).toContain(`Verktøy: ${SUBMIT}`);
    expect(notices[0]?.text).toContain("450,00 NOK");
    expect(notices[0]?.text).toContain(`Referanse: confirmation:${confirmationId}`);
    paid = { intentId: id, confirmationId };
  });

  flow.step("gjentakelse er idempotent: samme bekreftelse på nytt finnes ikke, en ny forespørsel er ikke innsendbar, og leverandøren har fortsatt nøyaktig én PaymentIntent", async () => {
    const again = await decide(web, paid.confirmationId);
    expect(again.status, again.text).toBe(404);
    expect(again.body).toMatchObject({ error: "not_pending" });
    const request = await money(web, "request", { tool: SUBMIT, payment_intent_id: paid.intentId });
    expect(request.status, request.text).toBe(409);
    expect(request.body).toMatchObject({ error: "not_submittable" });
    const preview = await money(web, "preview", { tool: SUBMIT, payment_intent_id: paid.intentId });
    expect(preview.body).toMatchObject({ ok: true, data: { allowed: false } });
    expect(wire()).toEqual({ intents: 1, refunds: 0 });
    expect(system.vendors.stripe.intents).toHaveLength(1);
  });

  flow.step("tilbakelesing fra leverandøren: en signert `payment_intent.succeeded` gjør raden oppgjort, og samme levering igjen telles som duplikat uten ny endring", async () => {
    const event = {
      id: "evt_sys_fi01_succeeded", type: "payment_intent.succeeded", api_version: "2024-06-20", created: Math.floor(Date.now() / 1000),
      data: { object: { id: "pi_sys_1", object: "payment_intent", amount: 45_000, currency: "nok", status: "succeeded" } }
    };
    const first = await stripeWebhook(event);
    expect(first, JSON.stringify(first.body)).toMatchObject({ status: 200, body: { received: true, status: "processed", event_id: event.id } });
    const settled = await intent(paid.intentId);
    expect(settled).toMatchObject({ state: "settled", provider_status: "succeeded" });
    const events = await eventTypes(paid.intentId);
    const second = await stripeWebhook(event);
    expect(second).toMatchObject({ status: 200, body: { status: "duplicate" } });
    expect(await eventTypes(paid.intentId)).toEqual(events);
    expect(await rowsBy("stripe_webhook_events", "stripe_event_id", event.id)).toHaveLength(1);
  });

  flow.step("refusjon av samme betaling går hele kjeden: chat i business-rommet (modellverktøy) gir en bekreftelse, eieren godkjenner utkastet, ber om innsending og godkjenner klasse D: én refusjon hos leverandøren og ett varsel", async () => {
    system.vendors.model.script(
      { kind: "tool_calls", calls: [{ name: "finance_stripe__request_refund", arguments: { idempotency_key: `refusjon-${paid.intentId}`, payment_intent_id: paid.intentId, amount_ore: 10_000, reason: "requested_by_customer" } }] },
      { kind: "reply", text: "Jeg har lagt refusjonen til bekreftelse (sys-fake)." }
    );
    const before = system.vendors.model.chatCalls.length;
    const chat = await webBusiness.chat("Lag en refusjon på 100 kroner av den siste stripe-betalingen.");
    expect(chat.status, chat.text).toBe(200);
    const turn = system.vendors.model.chatCalls.slice(before);
    expect(turn[0]?.identity).toBe("gemma-local");
    expect(turn[0]?.tools).toContain("finance_stripe__request_refund");
    const card = (chat.body as { confirmations?: Array<{ confirmation_id: string; tool: string }> }).confirmations ?? [];
    expect(card.map((c) => c.tool)).toEqual(["finance_stripe.request_refund"]);
    expect(await rowsBy("stripe_refunds", "payment_intent_id", paid.intentId), "chatten alene lager ingen refusjon").toEqual([]);
    const draft = await decide(web, card[0]?.confirmation_id as string);
    expect(draft.status, draft.text).toBe(200);
    expect(draft.body).toMatchObject({ ok: true, data: { executed: true, result: { ok: true } } });
    const [refund] = await rowsBy("stripe_refunds", "payment_intent_id", paid.intentId);
    expect(refund).toMatchObject({ state: "draft", provider_ref: null });
    expect(wire()).toEqual({ intents: 1, refunds: 0 });

    const refundId = String(refund?.["refund_id"]);
    const confirmationId = await requestMoney({ tool: SUBMIT_REFUND, refund_id: refundId });
    expect(wire()).toEqual({ intents: 1, refunds: 0 });
    const telegramBefore = system.vendors.telegram.sent.length;
    const res = await decide(web, confirmationId);
    expect(res.status, res.text).toBe(200);
    expect(res.body).toMatchObject({ ok: true, data: { executed: true, result: { ok: true } } });
    expect(system.vendors.stripe.posts.map((p) => p.idempotencyKey)).toEqual([`stripe-refund:${refundId}`]);
    expect(Object.fromEntries(new URLSearchParams(system.vendors.stripe.posts[0]?.body))).toEqual({ payment_intent: "pi_sys_1", amount: "10000", reason: "requested_by_customer" });
    expect((await rowsBy("stripe_refunds", "refund_id", refundId))[0]).toMatchObject({ state: "settled", provider_ref: "re_sys_1" });
    expect((await ledger("finance_stripe", "submit_refund")).map((r) => [r["idempotency_key"], r["status"]])).toEqual([[`confirmation:${confirmationId}`, "succeeded"]]);
    const notices = system.vendors.telegram.sent.slice(telegramBefore);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.text).toContain(`Verktøy: ${SUBMIT_REFUND}`);
    expect(notices[0]?.text).toContain("100,00 NOK");

    const replay = await decide(web, confirmationId);
    expect(replay.status).toBe(404);
    expect(wire()).toEqual({ intents: 1, refunds: 1 });
  });

  flow.negative("uten step-up sendes ingenting: Telegram- og talekanalen får verken be om eller godkjenne, og en talegateway kan ikke påstå å være web (kanalbinding håndhevet)", async () => {
    const id = await seedIntent("no-stepup", 12_300);
    const before = wire();
    for (const [device, channel] of [[telegramBridge, "telegram"], [voiceGateway, "voice"]] as const) {
      for (const action of ["preview", "request"] as const) {
        const res = await money(device, action, { tool: SUBMIT, payment_intent_id: id });
        expect([res.status, res.body], `${channel} ${action}`).toEqual([403, expect.objectContaining({ error: "step_up_required", reason: `step_up_required:channel_${channel}_not_allowed` })]);
      }
    }
    const spoofed = await voiceGateway.tryAuthorize({ channel: "web" });
    expect(spoofed.ok).toBe(false);
    if (!spoofed.ok) {
      expect(spoofed.status, spoofed.text).toBe(403);
      expect(JSON.parse(spoofed.text)).toEqual({ ok: false, reason: "channel_not_allowed_for_device_kind" });
    }

    const confirmationId = await requestMoney({ tool: SUBMIT, payment_intent_id: id });
    for (const device of [telegramBridge, voiceGateway]) {
      const res = await decide(device, confirmationId);
      expect(res.status, res.text).toBe(403);
      expect(res.body).toMatchObject({ error: "step_up_required" });
    }
    expect(await pendingIds(web), "et avslag forbruker ikke bekreftelsen").toContain(confirmationId);
    expect(wire()).toEqual(before);
    expect(await intent(id)).toMatchObject({ state: "draft", provider_ref: null });
    expect(await eventTypes(id)).toEqual([]);
    expect((await decide(web, confirmationId, "reject")).status).toBe(200);
  });

  flow.negative("eieren avslår: ingenting sendes, raden står som utkast, og en senere godkjenning av den avslåtte bekreftelsen finnes ikke", async () => {
    const id = await seedIntent("rejected", 22_200);
    const before = wire();
    const telegramBefore = system.vendors.telegram.sent.length;
    const confirmationId = await requestMoney({ tool: SUBMIT, payment_intent_id: id });
    const rejected = await decide(web, confirmationId, "reject");
    expect(rejected.status, rejected.text).toBe(200);
    expect(rejected.body).toMatchObject({ ok: true, data: { confirmation_id: confirmationId, decision: "reject" } });
    const late = await decide(web, confirmationId);
    expect(late.status, late.text).toBe(404);
    expect(wire()).toEqual(before);
    expect(await intent(id)).toMatchObject({ state: "draft", provider_ref: null });
    expect(system.vendors.telegram.sent.length).toBe(telegramBefore);
  });

  flow.tenantProbe("tenant b kan ikke se eller utløse eierens pengehandling: avvist som ikke-eier, ukjent bekreftelse, ingen rader hos b og ingenting til leverandøren", async () => {
    const id = await seedIntent("tenant", 33_300);
    const bOwn = await seedIntent("b-own", 1_000, tenantB);
    const confirmationId = await requestMoney({ tool: SUBMIT, payment_intent_id: id });
    const before = wire();
    for (const action of ["preview", "request"] as const) {
      const res = await money(bWeb, action, { tool: SUBMIT, payment_intent_id: id });
      expect(res.status, res.text).toBe(403);
      expect(res.body).toMatchObject({ error: "owner_only", reason: "finance_actions_require_owner" });
    }
    expect(await pendingIds(bWeb)).toEqual([]);
    const takeover = await decide(bWeb, confirmationId);
    expect(takeover.status, takeover.text).toBe(404);
    expect(wire()).toEqual(before);
    expect(await intent(id)).toMatchObject({ state: "draft" });
    expect((await seenByRuntime(tenantB, "payment_intents")).map((r) => r["payment_intent_id"])).toEqual([bOwn]);
    expect((await seenByRuntime(owner, "payment_intents")).map((r) => r["payment_intent_id"])).toEqual(expect.arrayContaining([id, paid.intentId]));
    for (const table of ["payment_intent_events", "stripe_refunds", "stripe_webhook_events", "tool_executions"]) {
      expect((await seenByRuntime(owner, table)).length, `eieren ser ${table}`).toBeGreaterThan(0);
      expect(await seenByRuntime(tenantB, table), table).toEqual([]);
    }
    const report = await system.rows.isolationReport([owner.tenantId, tenantB.tenantId]);
    expect(report.violations).toEqual([]);
    for (const table of ["payment_intents", "payment_intent_events", "stripe_refunds", "tool_executions", "audit_events"]) expect(report.populated, table).toContain(table);

    // Samme bekreftelse virker for eieren: b ble nektet fordi den er b, ikke fordi bekreftelsen var ubrukelig.
    const res = await decide(web, confirmationId);
    expect(res.status, res.text).toBe(200);
    expect(wire()).toEqual({ intents: before.intents + 1, refunds: before.refunds });
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
  });
});
