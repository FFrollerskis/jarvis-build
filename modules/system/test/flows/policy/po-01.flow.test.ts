import { generateKeyPairSync, randomBytes, randomInt, sign, type KeyObject } from "node:crypto";
import { afterAll, beforeAll, describe, expect } from "vitest";
import {
  APPROVAL_V2_CONTRACT_VERSION, OWNER_DEFAULT_POLICY, approvalV2SigningBytes, signApproval,
  type ApprovalRequestV2, type ApprovalV2Payload, type AuthorityPolicy, type JsonValue, type SignedApproval, type SignedApprovalV2
} from "@jarvis/contracts";
import { AuthorityPolicyService } from "@jarvis/core";
import {
  OwnerDevice, System, defineFlow, settleDailySchedulers, unsettledSchedulerRows, until,
  type ApiHandle, type HttpResult, type Row, type TenantSeed
} from "../../../src/index.ts";

/**
 * PO-01: klasse D og signerte godkjenninger gjennom to ekte api-prosesser mot samme database. Pengehandlingen `finance_stripe.submit_refund`
 * (`/finance/actions` -> `/confirmations`) er den ene klasse D-veien med leverandørkall; beviset går på Stripe-fakens `POST /v1/refunds`, på
 * `approvals`-raden (engangs-ID), `stripe_refunds` og `policy_decisions`, aldri bare på statuskoder.
 *
 * Inngangen for signerte godkjenninger finnes KUN med `JARVIS_MC_AUTHORITY_V2=enforce` (`api-enforce`). Uten flagget (`api-base`) er `approval`
 * et ukjent felt: en ikke-suveren får klasse D nektet uten noen vei videre, og den suverene eieren utfører uten godkjenning (D-41, ingen kunstig
 * sperre). Påstandene «uten godkjenning nektet, signert tillatt, gjenbruk nektet, samtidighet gir ett kall» er derfor bevist i `api-enforce`: v2
 * under policyen `approval_only`, og v1 under standardpolicyen (der en vedlagt signatur alltid må holde).
 */
const flow = defineFlow("PO-01");

type Api = "base" | "enforce";
const TOOL = "finance_stripe.submit_refund";
const KILL = { tool_id: "executive", action: "activate_kill_switch" } as const;

describe(`${flow.id} klasse D: uten godkjenning nektet, signert tillatt, gjenbruk nektet, samtidighet gir ett kall`, () => {
  let system: System;
  let apis: Record<Api, ApiHandle>;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  const web = {} as Record<Api, OwnerDevice>;
  const bWeb = {} as Record<Api, OwnerDevice>;
  let phone: OwnerDevice;
  let signatures = 0;

  const approvalOnly: AuthorityPolicy = {
    ...structuredClone(OWNER_DEFAULT_POLICY),
    classes: { ...structuredClone(OWNER_DEFAULT_POLICY.classes), D: { authority: "approval_only", min_auth_strength: "passive" } }
  };
  const publish = (next: AuthorityPolicy) =>
    new AuthorityPolicyService(system.db.adminPool).publish({ tenant_id: owner.tenantId, policy: next, reason: "sys-po01", actor_person_id: owner.personId });

  /** En oppgjort Stripe-betaling og en refusjon i `draft` (syntetiske data). */
  const seed = async (label: string, amountOre: number): Promise<string> => {
    const paymentIntentId = `fin-pi-sys-po01-${label}`;
    const refundId = `fin-rf-sys-po01-${label}`;
    await system.db.adminPool.query(
      `INSERT INTO payment_intents (payment_intent_id, tenant_id, idempotency_key, state, purpose, amount_ore, currency, vendor_name, vendor_provider_ref, account_code, provider, provider_ref, owner_person_id, submitted_at, settled_at)
       VALUES ($1, $2, $3, 'settled', 'sys-po01', $4, 'NOK', 'Syntetisk mottaker', $5, '6540', 'stripe', $6, $7, now(), now())`,
      [paymentIntentId, owner.tenantId, `idem-${paymentIntentId}`, amountOre, `sys-po01-vendor-${label}`, `pi_sys_po01_${label}`, owner.personId]
    );
    await system.db.adminPool.query(
      `INSERT INTO stripe_refunds (refund_id, tenant_id, payment_intent_id, idempotency_key, amount_ore, currency, owner_person_id) VALUES ($1, $2, $3, $4, $5, 'NOK', $6)`,
      [refundId, owner.tenantId, paymentIntentId, `idem-${refundId}`, amountOre, owner.personId]
    );
    return refundId;
  };
  const refund = async (refundId: string): Promise<Row> => (await system.rows.of("stripe_refunds", owner.tenantId, { column: "refund_id", value: refundId }))[0] as Row;
  const posts = (): number => system.vendors.stripe.posts.length;
  const consumed = (nonce: string): Promise<Row[]> => system.rows.of("approvals", owner.tenantId, { column: "nonce", value: nonce });
  const audit = async (type: string): Promise<Row[]> => (await system.rows.audit(owner.tenantId)).filter((r) => r["type"] === type);
  /** `policy_decisions` skrives etter svaret: vent til avgjørelsen står der. */
  const decided = (tenant: TenantSeed, toolId: string, action: string, decision: string, reason: string): Promise<Row[]> =>
    until(`policy_decisions ${decision} ${reason}`, async () => {
      const rows = (await system.rows.policyDecisions(tenant.tenantId)).filter((r) => r["tool_id"] === toolId && r["action"] === action && r["decision"] === decision && r["reason"] === reason);
      return rows.length > 0 ? rows : undefined;
    }, 20_000, 200);

  const actions = (device: OwnerDevice, action: "preview" | "request", refundId: string): Promise<HttpResult> =>
    device.post("/finance/actions", { grant_token: device.grantToken, action, parameters: { tool: TOOL, refund_id: refundId } });
  const requestRefund = async (device: OwnerDevice, refundId: string): Promise<string> => {
    const res = await actions(device, "request", refundId);
    expect(res.status, res.text).toBe(200);
    return (res.body as { data: { confirmation_id: string } }).data.confirmation_id;
  };
  const approve = (device: OwnerDevice, confirmationId: string, approval?: unknown): Promise<HttpResult> =>
    device.post("/confirmations", {
      grant_token: device.grantToken, action: "decide", parameters: { confirmation_id: confirmationId, decision: "approve" },
      ...(approval === undefined ? {} : { approval })
    });
  const pendingIds = async (device: OwnerDevice): Promise<string[]> => {
    const res = await device.post("/confirmations", { grant_token: device.grantToken, action: "list" });
    expect(res.status, res.text).toBe(200);
    return (res.body as { data: Array<{ confirmation_id: string }> }).data.map((c) => c.confirmation_id);
  };
  /** Uten signatur i enforce: ingenting utført, og serveren sier hva som skal signeres. */
  const toSign = async (confirmationId: string): Promise<ApprovalRequestV2> => {
    const res = await approve(web.enforce, confirmationId);
    expect(res.status, res.text).toBe(409);
    expect(res.body).toMatchObject({ ok: false, data: { executed: false, result: { ok: false, reason: "approval_required" } } });
    return (res.body as { approval_request: ApprovalRequestV2 }).approval_request;
  };
  /** v2: nyttelasten bygges KUN av `approval_request` pluss egen enhet, nonce og tid. `key` er enhetens egen nøkkel, med mindre en test vil vise at en fremmed nøkkel nektes. */
  const signV2 = (request: ApprovalRequestV2, key: KeyObject = phone.key.privateKey): SignedApprovalV2 => {
    const issued = Date.now();
    const payload: ApprovalV2Payload = {
      contract_version: APPROVAL_V2_CONTRACT_VERSION,
      tool_id: request.tool_id,
      action: request.action,
      parameters_hash: request.parameters_hash,
      request_digest: request.request_digest,
      tenant_id: request.tenant_id,
      person_id: request.person_id,
      approver_person_id: phone.tenant.personId,
      approving_device_id: phone.deviceId,
      policy_version: request.policy_version,
      amount: request.amount,
      currency: request.currency,
      target: request.target,
      second_device_evidence: null,
      issued_at: new Date(issued).toISOString(),
      expires_at: new Date(issued + 60_000).toISOString(),
      nonce: `sys-po01-v2-${randomBytes(16).toString("hex")}`
    };
    const signature = sign(null, approvalV2SigningBytes(payload), key).toString("base64");
    system.scanner.addCanary(`approval_signature:${(signatures += 1)}`, signature);
    return { ...payload, signature };
  };
  /** v1-godkjenningen: signert av en enhet for dens egen tenant og person. */
  const signV1 = (parameters: Record<string, JsonValue>, options: { device?: OwnerDevice; key?: KeyObject; tool_id?: string; action?: string } = {}): SignedApproval => {
    const device = options.device ?? phone;
    const approval = signApproval(options.key ?? device.key.privateKey, {
      tool_id: options.tool_id ?? "finance_stripe", action: options.action ?? "submit_refund", parameters,
      tenant_id: device.tenant.tenantId, person_id: device.tenant.personId, approver_person_id: device.tenant.personId,
      approving_device_id: device.deviceId, nonce: `sys-po01-v1-${randomBytes(16).toString("hex")}`
    });
    system.scanner.addCanary(`approval_signature:${(signatures += 1)}`, approval.signature);
    return approval;
  };
  /** Parametrene i det bundne kallet, bygd av forhåndsvisningen slik en signeringsklient ser den (aldri av databasen). */
  const refundParameters = async (refundId: string): Promise<Record<string, JsonValue>> => {
    const preview = await actions(web.enforce, "preview", refundId);
    expect(preview.status, preview.text).toBe(200);
    const binding = (preview.body as { data: { binding: Record<string, JsonValue> } }).data.binding;
    return { tenant_id: owner.tenantId, refund_id: refundId, ...binding };
  };

  beforeAll(async () => {
    system = await System.create({ label: "po01" });
    const stripeKey = `sys-stripe-${randomBytes(16).toString("hex")}`;
    const telegramToken = `sys-tg-${randomBytes(16).toString("hex")}`;
    system.scanner.addCanary("stripe_secret", stripeKey);
    system.scanner.addCanary("telegram_token", telegramToken);
    const flags = {
      JARVIS_STRIPE_SECRET_KEY: stripeKey,
      JARVIS_TELEGRAM_TOKEN: telegramToken,
      JARVIS_TELEGRAM_CHAT_ID: String(900_000_000 + randomInt(1_000_000)),
      JARVIS_POLICY_AUDIT_SINK: "db"
    };
    await settleDailySchedulers(system.db.adminPool);
    const base = await system.startApi({ name: "api-base", flags });
    const enforce = await system.startApi({ name: "api-enforce", flags: { ...flags, JARVIS_MC_AUTHORITY_V2: "enforce" } });
    apis = { base, enforce };
    owner = system.db.owner;
    tenantB = await system.db.addTenant("b");
    await system.db.allowPayouts(owner.tenantId); // WP-SECFIX28: refusjonene er utbetalinger og krever eierens dagsgrense

    web.base = await OwnerDevice.enroll({ baseUrl: apis.base.baseUrl, db: system.db, tenant: owner, deviceId: "dev-po01-web", kind: "web_browser" });
    web.enforce = web.base.via(apis.enforce.baseUrl);
    bWeb.base = await OwnerDevice.enroll({ baseUrl: apis.base.baseUrl, db: system.db, tenant: tenantB, deviceId: "dev-po01-b-web", kind: "web_browser" });
    bWeb.enforce = bWeb.base.via(apis.enforce.baseUrl);
    phone = await OwnerDevice.enroll({ baseUrl: apis.enforce.baseUrl, db: system.db, tenant: owner, deviceId: "dev-po01-iphone", kind: "iphone" });
    for (const device of [web.base, web.enforce, bWeb.base, bWeb.enforce]) await device.authorize({ channel: "web" });
    expect(await publish(approvalOnly)).toMatchObject({ ok: true, version: 1 });
  });

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("uten flagg: en annen tenants signerte økt får klasse D nektet og har ingen signaturinngang; suveren eier utfører uten godkjenning, og to samtidige gir ett kall", async () => {
    const attempt = { grant_token: bWeb.base.grantToken, action: KILL.action, parameters: { reason: "sys-po01-b" } };
    const denied = await bWeb.base.post("/executive/mutate", attempt);
    expect([denied.status, denied.body]).toEqual([403, { error: "tool_denied", reason: "class_d_missing_approval" }]);
    const field = await bWeb.base.post("/executive/mutate", { ...attempt, approval: {} });
    expect(field.status).toBe(400);
    expect(field.body).toMatchObject({ error: "malformed_request", reason: "unknown_field" });
    expect(await system.rows.controlState("kill_switch")).toEqual([]);
    await decided(tenantB, KILL.tool_id, KILL.action, "DENY", "class_d_missing_approval");

    const refundId = await seed("base", 1_000);
    const confirmationId = await requestRefund(web.base, refundId);
    const results = await Promise.all([approve(web.base, confirmationId), approve(web.base, confirmationId)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 404]);
    expect(posts()).toBe(1);
    expect(await refund(refundId)).toMatchObject({ state: "settled" });
    await decided(owner, "finance_stripe", "submit_refund", "ALLOW", "class_d_sovereign_authority");
  });

  flow.negative("enforce med approval_only: uten gyldig signatur er ingenting utført; serveren sier hva som skal signeres, og en signatur med fremmed nøkkel nektes", async () => {
    const refundId = await seed("unsigned", 2_000);
    const confirmationId = await requestRefund(web.enforce, refundId);
    const before = posts();
    const request = await toSign(confirmationId);
    expect(request).toMatchObject({ contract_version: 2, tool_id: "finance_stripe", action: "submit_refund", policy_version: 1, amount: 2_000, reason: "approval_required" });
    expect(posts()).toBe(before);
    expect(await refund(refundId)).toMatchObject({ state: "draft", provider_ref: null });
    expect(await pendingIds(web.enforce)).toContain(confirmationId);
    await decided(owner, "finance_stripe", "submit_refund", "DENY", "authority_v2_policy_approval_only");

    // Riktig nyttelast fra riktig enhet, men signert med en FREMMED nøkkel: signaturen må holde mot enhetens registrerte nøkkel.
    const forged = signV2(request, generateKeyPairSync("ed25519").privateKey);
    const rejected = await approve(web.enforce, confirmationId, forged);
    expect(rejected.status, rejected.text).toBe(409);
    expect(rejected.body).toMatchObject({ ok: false, data: { result: { ok: false, reason: "approval_invalid" } } });
    expect((await audit("authority.denied")).at(-1)?.["reason"]).toBe("class_d_v2_invalid_signature");
    expect(posts()).toBe(before);
    expect(await refund(refundId)).toMatchObject({ state: "draft", provider_ref: null });
    expect(await consumed(forged.nonce)).toEqual([]);
  });

  flow.step("signert v2-godkjenning fra eierens iPhone gir ALLOW: ett leverandørkall, og engangs-ID-en står forbrukt i databasen", async () => {
    const refundId = await seed("signed", 3_000);
    const confirmationId = await requestRefund(web.enforce, refundId);
    const approval = signV2(await toSign(confirmationId));
    const before = posts();
    const res = await approve(web.enforce, confirmationId, approval);
    expect(res.status, res.text).toBe(200);
    expect(res.body).toMatchObject({ ok: true, data: { executed: true, result: { ok: true } } });
    expect(posts()).toBe(before + 1);
    expect(system.vendors.stripe.posts.at(-1)?.idempotencyKey).toBe(`stripe-refund:${refundId}`);
    expect(await refund(refundId)).toMatchObject({ state: "settled" });
    expect(await consumed(approval.nonce)).toMatchObject([{ contract_version: 2, tool_id: "finance_stripe", action: "submit_refund", approving_device_id: phone.deviceId }]);
    await decided(owner, "finance_stripe", "submit_refund", "ALLOW", "class_d_v2_valid_signed_approval_pending_commit");
  });

  flow.negative("replay: brukt godkjenning nektes, både på den forbrukte bekreftelsen og på en ny bekreftelse for samme refusjon", async () => {
    const refundId = await seed("replay", 4_000);
    const first = await requestRefund(web.enforce, refundId);
    const approval = signV2(await toSign(first));
    // Leverandøren avslår (400 = ikke utført): godkjenningen er brukt, refusjonen står igjen som `draft`.
    system.vendors.stripe.failNext(400);
    const failed = await approve(web.enforce, first, approval);
    expect(failed.status, failed.text).toBe(409);
    const before = posts();
    expect((await approve(web.enforce, first, approval)).status).toBe(404);
    const second = await requestRefund(web.enforce, refundId);
    const replay = await approve(web.enforce, second, approval);
    expect(replay.status, replay.text).toBe(409);
    expect(replay.body).toMatchObject({ ok: false, data: { result: { ok: false, reason: "approval_invalid" } } });
    expect((await audit("authority.denied")).at(-1)?.["reason"]).toBe("class_d_v2_nonce_already_used");
    expect(posts()).toBe(before);
    expect(await refund(refundId)).toMatchObject({ state: "draft", provider_ref: null });
    expect(await consumed(approval.nonce)).toHaveLength(1);
  });

  flow.step("to samtidige forsøk med samme signerte godkjenning gir nøyaktig ett leverandørkall og én forbrukt engangs-ID", async () => {
    const refundId = await seed("race", 5_000);
    const confirmationId = await requestRefund(web.enforce, refundId);
    const approval = signV2(await toSign(confirmationId));
    const before = posts();
    const results = await Promise.all([approve(web.enforce, confirmationId, approval), approve(web.enforce, confirmationId, approval)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 404]);
    expect(posts()).toBe(before + 1);
    expect(system.vendors.stripe.refunds.filter((r) => r.paymentIntent === "pi_sys_po01_race")).toHaveLength(1);
    expect(await consumed(approval.nonce)).toHaveLength(1);
    expect(await refund(refundId)).toMatchObject({ state: "settled" });
  });

  flow.negative("nedgradering: en gyldig v1-signatur nektes når policyen krever v2, og ingenting sendes", async () => {
    const refundId = await seed("downgrade", 6_000);
    const parameters = await refundParameters(refundId);
    const confirmationId = await requestRefund(web.enforce, refundId);
    const before = posts();
    const res = await approve(web.enforce, confirmationId, signV1(parameters));
    expect(res.status, res.text).toBe(409);
    expect(res.body).toMatchObject({ ok: false, data: { result: { ok: false, reason: "approval_invalid" } } });
    expect((await audit("authority.denied")).at(-1)?.["reason"]).toBe("authority_v2_approval_downgrade");
    expect(posts()).toBe(before);
    expect(await refund(refundId)).toMatchObject({ state: "draft" });
  });

  flow.step("v1 under standardpolicyen: vedlagt signatur må holde, gir ALLOW og ett kall; gjenbruk nektes; to samtidige gir ett kall", async () => {
    expect(await publish(OWNER_DEFAULT_POLICY)).toMatchObject({ ok: true, version: 2 });
    const refundId = await seed("v1", 7_000);
    const parameters = await refundParameters(refundId);
    const before = posts();
    // En signatur med feil nøkkel nektes, selv om eieren UTEN signatur ville fått ALLOW: en vedlagt godkjenning må alltid holde.
    const forged = await approve(web.enforce, await requestRefund(web.enforce, refundId), signV1(parameters, { key: generateKeyPairSync("ed25519").privateKey }));
    expect(forged.status, forged.text).toBe(409);
    expect(forged.body).toMatchObject({ data: { result: { ok: false, reason: "class_d_invalid_signature" } } });
    expect(posts()).toBe(before);

    const used = signV1(parameters);
    system.vendors.stripe.failNext(400);
    expect((await approve(web.enforce, await requestRefund(web.enforce, refundId), used)).status).toBe(409);
    expect(posts()).toBe(before + 1);
    const replay = await approve(web.enforce, await requestRefund(web.enforce, refundId), used);
    expect(replay.status, replay.text).toBe(409);
    expect(replay.body).toMatchObject({ data: { result: { ok: false, reason: "class_d_nonce_already_used" } } });
    expect(posts()).toBe(before + 1);

    const approval = signV1(parameters);
    const confirmationId = await requestRefund(web.enforce, refundId);
    const results = await Promise.all([approve(web.enforce, confirmationId, approval), approve(web.enforce, confirmationId, approval)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 404]);
    expect(posts()).toBe(before + 2);
    expect(await consumed(approval.nonce)).toMatchObject([{ contract_version: null, approving_device_id: phone.deviceId }]);
    await decided(owner, "finance_stripe", "submit_refund", "ALLOW", "class_d_valid_signed_approval_pending_commit");
  });

  flow.tenantProbe("tenant b: egen signert godkjenning slår aldri på den globale bryteren, eierens godkjenning virker ikke for b, og b ser ingen rad av eierens", async () => {
    const parameters = { reason: "sys-po01-b-signed" };
    const own = signV1(parameters, { device: bWeb.enforce, tool_id: KILL.tool_id, action: KILL.action });
    const res = await bWeb.enforce.post("/executive/mutate", { grant_token: bWeb.enforce.grantToken, action: KILL.action, parameters, approval: own });
    expect(res.status, res.text).toBe(403);
    // Signaturen er gyldig for b sin egen tenant, men det nøstede kallet mot den globale bryteren krever sin egen godkjenning: ingenting slås på.
    expect(res.body).toMatchObject({ error: "tool_denied", reason: "tool_failed:class_d_missing_approval" });
    expect(await system.rows.controlState("kill_switch")).toEqual([]);

    const refundId = await seed("tenant", 8_000);
    const confirmationId = await requestRefund(web.enforce, refundId);
    const approval = signV1(await refundParameters(refundId));
    const before = posts();
    expect((await approve(bWeb.enforce, confirmationId, approval)).status).toBe(404);
    expect(await pendingIds(bWeb.enforce)).toEqual([]);
    expect(posts()).toBe(before);
    expect(await pendingIds(web.enforce)).toContain(confirmationId);
    // Samme signatur virker for eieren: b ble nektet fordi den er b, ikke fordi signaturen var ugyldig.
    const ownerRes = await approve(web.enforce, confirmationId, approval);
    expect(ownerRes.status, ownerRes.text).toBe(200);
    expect(posts()).toBe(before + 1);

    const report = await system.rows.isolationReport([owner.tenantId, tenantB.tenantId]);
    expect(report.violations).toEqual([]);
    expect(report.proven).toEqual(expect.arrayContaining(["audit_events", "policy_decisions"]));
    expect(await unsettledSchedulerRows(system.db.adminPool)).toEqual([]);
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
  });
});
