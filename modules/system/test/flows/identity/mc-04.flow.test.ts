import { generateKeyPairSync, randomBytes, randomInt, sign, type KeyObject } from "node:crypto";
import { afterAll, beforeAll, describe, expect } from "vitest";
import {
  APPROVAL_V2_CONTRACT_VERSION, OWNER_DEFAULT_POLICY, approvalV2SigningBytes, hashApprovalParameters, requestDigest,
  type ApprovalRequestV2, type ApprovalV2Payload, type AuthorityPolicy, type SignedApprovalV2
} from "@jarvis/contracts";
import { AuthorityPolicyService } from "@jarvis/core";
import {
  OwnerDevice, System, defineFlow, settleDailySchedulers, unsettledSchedulerRows,
  type ApiHandle, type HttpResult, type Row, type TenantSeed
} from "../../../src/index.ts";

/**
 * MC-04: authority v2 i ekte api-prosesser (`observe` mot `enforce`, samme database). Eierens policy sier at klasse D krever en signert v2-godkjenning (`approval_only`),
 * og den ene veien gjennom er eierens signatur på pengehandlingen `finance_stripe.submit_refund` (`/finance/actions` -> `/confirmations`). Harnessen er signeringsklienten:
 * en egen innrullert enhet (iPhone) signerer KUN av `approval_request` fra serveren, med sin ekte enhetsnøkkel. Beviset går på Stripe-fakens `POST /v1/refunds`,
 * `stripe_refunds`-tilstanden og `audit_events`, aldri bare på statuskoder.
 *
 * PC-1 (kryss juridisk enhet) er bevist KUN som avslag (en handling policyen lister, uten mål-tenant, nektes også med signatur). Ingen registrert handling bærer en
 * mål-tenant (verktøyskjemaene er `.strict()`), så den signerte PC-1-tillatelsen kan ikke nås gjennom en ekte prosess i dag; den er bare enhetstestet.
 */
const flow = defineFlow("MC-04");

type Mode = "observe" | "enforce";
const MODES: readonly Mode[] = ["observe", "enforce"];
const TOOL = "finance_stripe.submit_refund";
const LISTED = { tool_id: "executive", action: "resolve_situation" };

interface SignOptions {
  /** Enheten som utgir seg for å godkjenne (standard: eierens iPhone). Godkjennerens person og enhets-id kommer herfra. */
  readonly device?: OwnerDevice;
  /** Signaturnøkkel når den ikke er enhetens egen (etterligner). */
  readonly key?: KeyObject;
  /** Hvor gammel godkjenningen er når den utstedes (levetid 60 s). */
  readonly ageMs?: number;
  /** Endringer i nyttelasten FØR signering (signaturen er gyldig for den endrede nyttelasten). */
  readonly change?: Partial<ApprovalV2Payload>;
}

describe(`${flow.id} authority v2: signert godkjenning gjennom ekte api-prosess, observe mot enforce, og PC-1`, () => {
  let system: System;
  let apis: Record<Mode, ApiHandle>;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  const web = {} as Record<Mode, OwnerDevice>;
  let phone: OwnerDevice;
  let bWeb: OwnerDevice;
  let signatures = 0;
  const policy: AuthorityPolicy = {
    ...structuredClone(OWNER_DEFAULT_POLICY),
    classes: { ...structuredClone(OWNER_DEFAULT_POLICY.classes), D: { authority: "approval_only", min_auth_strength: "passive" } }
  };

  const publish = (next: AuthorityPolicy) =>
    new AuthorityPolicyService(system.db.adminPool).publish({ tenant_id: owner.tenantId, policy: next, reason: "sys-mc04 klasse D krever signatur", actor_person_id: owner.personId });

  /** En oppgjort Stripe-betaling og en refusjon i `draft` (syntetiske data), slik eieren ville hatt dem før innsending. */
  const seed = async (label: string, amountOre: number): Promise<string> => {
    const paymentIntentId = `fin-pi-sys-mc04-${label}`;
    const refundId = `fin-rf-sys-mc04-${label}`;
    await system.db.adminPool.query(
      `INSERT INTO payment_intents (payment_intent_id, tenant_id, idempotency_key, state, purpose, amount_ore, currency, vendor_name, vendor_provider_ref, account_code, provider, provider_ref, owner_person_id, submitted_at, settled_at)
       VALUES ($1, $2, $3, 'settled', 'sys-mc04', $4, 'NOK', 'Syntetisk mottaker', $5, '6540', 'stripe', $6, $7, now(), now())`,
      [paymentIntentId, owner.tenantId, `idem-${paymentIntentId}`, amountOre, `sys-mc04-vendor-${label}`, `pi_sys_mc04_${label}`, owner.personId]
    );
    await system.db.adminPool.query(
      `INSERT INTO stripe_refunds (refund_id, tenant_id, payment_intent_id, idempotency_key, amount_ore, currency, owner_person_id) VALUES ($1, $2, $3, $4, $5, 'NOK', $6)`,
      [refundId, owner.tenantId, paymentIntentId, `idem-${refundId}`, amountOre, owner.personId]
    );
    return refundId;
  };
  const refund = async (refundId: string): Promise<Row> => (await system.rows.of("stripe_refunds", owner.tenantId, { column: "refund_id", value: refundId }))[0] as Row;
  const posts = (): number => system.vendors.stripe.posts.length;

  const actions = (mode: Mode, action: "preview" | "request", refundId: string, device: OwnerDevice = web[mode]): Promise<HttpResult> =>
    device.post("/finance/actions", { grant_token: device.grantToken, action, parameters: { tool: TOOL, refund_id: refundId } });
  const requestRefund = async (mode: Mode, refundId: string): Promise<string> => {
    const res = await actions(mode, "request", refundId);
    expect(res.status, res.text).toBe(200);
    return (res.body as { data: { confirmation_id: string } }).data.confirmation_id;
  };
  const decide = (device: OwnerDevice, confirmationId: string, extra: Record<string, unknown> = {}, decision = "approve"): Promise<HttpResult> =>
    device.post("/confirmations", { grant_token: device.grantToken, action: "decide", parameters: { confirmation_id: confirmationId, decision }, ...extra });
  const approve = (mode: Mode, confirmationId: string, approval?: unknown): Promise<HttpResult> =>
    decide(web[mode], confirmationId, approval === undefined ? {} : { approval });
  const pendingIds = async (device: OwnerDevice): Promise<string[]> => {
    const res = await device.post("/confirmations", { grant_token: device.grantToken, action: "list" });
    expect(res.status, res.text).toBe(200);
    return (res.body as { data: Array<{ confirmation_id: string }> }).data.map((c) => c.confirmation_id);
  };
  /** Godkjenn uten signatur i enforce: ingenting utført, bekreftelsen står, og serveren sier hva som skal signeres. */
  const toSign = async (confirmationId: string): Promise<ApprovalRequestV2> => {
    const res = await approve("enforce", confirmationId);
    expect(res.status, res.text).toBe(409);
    expect(res.body).toMatchObject({ ok: false, data: { confirmation_id: confirmationId, decision: "approve", executed: false, tool: TOOL, result: { ok: false, reason: "approval_required" } } });
    return (res.body as { approval_request: ApprovalRequestV2 }).approval_request;
  };
  /** Signeringsklienten: nyttelasten bygges KUN av `approval_request` pluss egen enhet, nonce og tid. */
  const signApproval = (request: ApprovalRequestV2, options: SignOptions = {}): SignedApprovalV2 => {
    const device = options.device ?? phone;
    const issued = Date.now() - (options.ageMs ?? 0);
    const payload: ApprovalV2Payload = {
      contract_version: APPROVAL_V2_CONTRACT_VERSION,
      tool_id: request.tool_id,
      action: request.action,
      parameters_hash: request.parameters_hash,
      request_digest: request.request_digest,
      tenant_id: request.tenant_id,
      person_id: request.person_id,
      approver_person_id: device.tenant.personId,
      approving_device_id: device.deviceId,
      policy_version: request.policy_version,
      amount: request.amount,
      currency: request.currency,
      target: request.target,
      second_device_evidence: null,
      issued_at: new Date(issued).toISOString(),
      expires_at: new Date(issued + 60_000).toISOString(),
      nonce: `sys-mc04-${randomBytes(16).toString("hex")}`,
      ...options.change
    };
    const signature = sign(null, approvalV2SigningBytes(payload), options.key ?? device.key.privateKey).toString("base64");
    system.scanner.addCanary(`approval_signature:${(signatures += 1)}`, signature);
    return { ...payload, signature };
  };
  const audit = async (type: string): Promise<Row[]> => (await system.rows.audit(owner.tenantId)).filter((r) => r["type"] === type);
  /** Et avslått signaturforsøk: bekreftelsen er brukt (som før), ingenting sendt, journalen har den interne koden og klienten kun en grov. */
  const refused = async (label: string, refundId: string, approval: unknown, client: string, stored: string): Promise<void> => {
    const before = posts();
    const confirmationId = await requestRefund("enforce", refundId);
    const res = await approve("enforce", confirmationId, approval);
    expect(res.status, `${label}: ${res.text}`).toBe(409);
    expect(res.body, label).toMatchObject({ ok: false, data: { confirmation_id: confirmationId, executed: true, result: { ok: false, reason: client } } });
    expect(res.body, label).not.toHaveProperty("approval_request");
    expect((await audit("authority.denied")).at(-1)?.["reason"], label).toBe(stored);
    expect(posts(), `${label}: ingen leverandørkall`).toBe(before);
    expect(await refund(refundId), label).toMatchObject({ state: "draft", provider_ref: null });
    expect(await pendingIds(web.enforce), label).not.toContain(confirmationId);
  };

  beforeAll(async () => {
    system = await System.create({ label: "mc04" });
    const stripeKey = `sys-stripe-${randomBytes(16).toString("hex")}`;
    const telegramToken = `sys-tg-${randomBytes(16).toString("hex")}`;
    const chatId = String(900_000_000 + randomInt(1_000_000));
    system.scanner.addCanary("stripe_secret", stripeKey);
    system.scanner.addCanary("telegram_token", telegramToken);
    const connectors = { JARVIS_STRIPE_SECRET_KEY: stripeKey, JARVIS_TELEGRAM_TOKEN: telegramToken, JARVIS_TELEGRAM_CHAT_ID: chatId };
    await settleDailySchedulers(system.db.adminPool);
    const observe = await system.startApi({ name: "api-observe", flags: { JARVIS_MC_AUTHORITY_V2: "observe", ...connectors } });
    const enforce = await system.startApi({ name: "api-enforce", flags: { JARVIS_MC_AUTHORITY_V2: "enforce", ...connectors } });
    apis = { observe, enforce };
    owner = system.db.owner;
    tenantB = await system.db.addTenant("b");
    await system.db.allowPayouts(owner.tenantId); // WP-SECFIX28: refusjonene er utbetalinger og krever eierens dagsgrense

    const first = await OwnerDevice.enroll({ baseUrl: apis.observe.baseUrl, db: system.db, tenant: owner, deviceId: "dev-mc04-web", kind: "web_browser" });
    web.observe = first;
    web.enforce = first.via(apis.enforce.baseUrl);
    phone = await OwnerDevice.enroll({ baseUrl: apis.enforce.baseUrl, db: system.db, tenant: owner, deviceId: "dev-mc04-iphone", kind: "iphone" });
    bWeb = await OwnerDevice.enroll({ baseUrl: apis.enforce.baseUrl, db: system.db, tenant: tenantB, deviceId: "dev-mc04-b-web", kind: "web_browser" });
    for (const mode of MODES) await web[mode].authorize({ channel: "web" });
    await bWeb.authorize({ channel: "web" });
    expect(await publish(policy)).toMatchObject({ ok: true, version: 1 });
  });

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("observe: uten signatur utfører eierens godkjenning som før (kun «ville krevd» i journalen), og `approval` er et ukjent felt", async () => {
    const refundId = await seed("observe", 1_000);
    const preview = await actions("observe", "preview", refundId);
    expect(preview.status, preview.text).toBe(200);
    expect(preview.body).toMatchObject({ ok: true, data: { allowed: true, binding: { expected_amount_ore: 1_000, expected_currency: "NOK" } } });
    const confirmationId = await requestRefund("observe", refundId);
    const withApproval = await approve("observe", confirmationId, { contract_version: 2 });
    expect(withApproval.status).toBe(400);
    expect(withApproval.body).toMatchObject({ error: "malformed_request", reason: "unknown_field" });
    expect(await pendingIds(web.observe), "et avvist felt rører ikke bekreftelsen").toContain(confirmationId);
    const res = await approve("observe", confirmationId);
    expect(res.status, res.text).toBe(200);
    expect(res.body).toMatchObject({ ok: true, data: { executed: true, result: { ok: true } } });
    expect(posts()).toBe(1);
    expect(await refund(refundId)).toMatchObject({ state: "settled" });
    expect((await audit("authority.would_require_approval")).map((r) => [r["tool_id"], r["action"], r["reason"]])).toContainEqual(["finance_stripe", "submit_refund", "authority_v2_policy_approval_only"]);
    expect(await audit("authority.denied")).toEqual([]);
  });

  flow.step("enforce: uten signatur er ingenting utført og bekreftelsen står; signert av eierens iPhone utføres den nøyaktig én gang", async () => {
    const refundId = await seed("ok", 12_500);
    const preview = await actions("enforce", "preview", refundId);
    const binding = (preview.body as { data: { binding: { expected_recipient: string } } }).data.binding;
    const confirmationId = await requestRefund("enforce", refundId);
    const request = await toSign(confirmationId);
    expect(request).toEqual({
      contract_version: 2,
      tool_id: "finance_stripe",
      action: "submit_refund",
      parameters_hash: expect.stringMatching(/^[0-9a-f]{64}$/),
      request_digest: expect.any(String),
      tenant_id: owner.tenantId,
      person_id: owner.personId,
      policy_version: 1,
      amount: 12_500,
      currency: "NOK",
      target: binding.expected_recipient,
      distinct_device_required: false,
      max_ttl_ms: 300_000,
      reason: "approval_required"
    });
    expect(posts()).toBe(1);
    expect(await refund(refundId)).toMatchObject({ state: "draft", provider_ref: null });
    expect(await pendingIds(web.enforce)).toContain(confirmationId);
    const approval = signApproval(request);
    const res = await approve("enforce", confirmationId, approval);
    expect(res.status, res.text).toBe(200);
    expect(res.body).toMatchObject({ ok: true, data: { executed: true, result: { ok: true } } });
    expect(posts()).toBe(2);
    const post = system.vendors.stripe.posts.at(-1);
    expect(post?.idempotencyKey).toBe(`stripe-refund:${refundId}`);
    expect(Object.fromEntries(new URLSearchParams(post?.body))).toEqual({ payment_intent: "pi_sys_mc04_ok", amount: "12500" });
    expect(await refund(refundId)).toMatchObject({ state: "settled", provider_ref: "re_sys_2" });
    const again = await approve("enforce", confirmationId, approval);
    expect(again.status, "samme bekreftelse på nytt").toBe(404);
    expect(posts()).toBe(2);
  });

  flow.negative("enforce: endret parameter, endret beløp eller mottaker, feil person, falsk nøkkel og utløpt signatur nektes; ingenting sendes", async () => {
    const refundId = await seed("neg", 2_000);
    const other = await seed("neg-other", 3_000);
    const request = await toSign(await requestRefund("enforce", refundId));
    await refused("godkjenning for en annen refusjon (endrede parametre)", other, signApproval(request), "approval_invalid", "class_d_v2_parameters_mismatch");
    await refused("endret beløp", refundId, signApproval(request, { change: { amount: 1 } }), "approval_invalid", "class_d_v2_amount_mismatch");
    await refused("endret mottaker", refundId, signApproval(request, { change: { target: "0".repeat(64) } }), "approval_invalid", "class_d_v2_target_mismatch");
    await refused("godkjent for en annen person", refundId, signApproval(request, { change: { person_id: tenantB.personId } }), "approval_invalid", "class_d_v2_person_mismatch");
    // Enhetsoppslaget er avgrenset til forespørselens tenant, så en annen tenants enhet er ukjent (aldri «en annen tenant»: ingen orakel).
    await refused("signert av en person i en annen tenant", refundId, signApproval(request, { device: bWeb }), "approval_not_authorized", "class_d_v2_unknown_device");
    await refused("signert med en annen nøkkel", refundId, signApproval(request, { key: generateKeyPairSync("ed25519").privateKey }), "approval_invalid", "class_d_v2_invalid_signature");
    await refused("utløpt", refundId, signApproval(request, { ageMs: 200_000 }), "approval_invalid", "class_d_v2_expired");

    // Et felt som ikke er en godkjenning, eller en godkjenning på en avvisning, avvises før noe forbrukes.
    const confirmationId = await requestRefund("enforce", refundId);
    const notObject = await approve("enforce", confirmationId, "signatur");
    expect([notObject.status, (notObject.body as { reason?: unknown }).reason]).toEqual([400, "approval_malformed"]);
    const onReject = await decide(web.enforce, confirmationId, { approval: signApproval(request) }, "reject");
    expect([onReject.status, (onReject.body as { reason?: unknown }).reason]).toEqual([400, "approval_not_applicable"]);
    expect(await pendingIds(web.enforce)).toContain(confirmationId);
    expect(posts()).toBe(2);
    expect(await refund(refundId)).toMatchObject({ state: "draft" });
  });

  flow.negative("replay: en brukt engangs-nonce godtas ikke på en ny bekreftelse for samme refusjon; en fersk signatur godtas", async () => {
    const refundId = await seed("replay", 4_000);
    const first = await requestRefund("enforce", refundId);
    const approval = signApproval(await toSign(first));
    // Leverandøren avslår (400 = ikke utført): godkjenningen er brukt, men ingenting ble refundert og refusjonen er `draft` igjen.
    system.vendors.stripe.failNext(400);
    const failed = await approve("enforce", first, approval);
    expect(failed.status, failed.text).toBe(409);
    expect(failed.body).toMatchObject({ ok: false, data: { executed: true, result: { ok: false } } });
    expect(posts()).toBe(3);
    expect(system.vendors.stripe.refunds).toHaveLength(2);
    expect(await refund(refundId)).toMatchObject({ state: "draft", provider_ref: null });
    await refused("samme godkjenning på nytt (replay)", refundId, approval, "approval_invalid", "class_d_v2_nonce_already_used");
    expect(posts()).toBe(3);
    const fresh = await requestRefund("enforce", refundId);
    const res = await approve("enforce", fresh, signApproval(await toSign(fresh)));
    expect(res.status, res.text).toBe(200);
    expect(posts()).toBe(4);
    expect(await refund(refundId)).toMatchObject({ state: "settled" });
  });

  flow.step("to samtidige, hver sin gyldige signatur, på samme bekreftelse: nøyaktig én utførelse", async () => {
    const refundId = await seed("race", 5_000);
    const confirmationId = await requestRefund("enforce", refundId);
    const request = await toSign(confirmationId);
    const before = posts();
    const results = await Promise.all([approve("enforce", confirmationId, signApproval(request)), approve("enforce", confirmationId, signApproval(request))]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 404]);
    expect(posts()).toBe(before + 1);
    expect(system.vendors.stripe.refunds.filter((r) => r.paymentIntent === "pi_sys_mc04_race")).toHaveLength(1);
    expect(await refund(refundId)).toMatchObject({ state: "settled" });
  });

  flow.tenantProbe("tenant b ser ikke eierens bekreftelser, kan ikke be om eierens pengepost og kan ikke bruke en gyldig signatur på eierens bekreftelse", async () => {
    const refundId = await seed("tenant", 6_000);
    const confirmationId = await requestRefund("enforce", refundId);
    const approval = signApproval(await toSign(confirmationId));
    const before = posts();
    expect(await pendingIds(bWeb)).toEqual([]);
    const request = await actions("enforce", "request", refundId, bWeb);
    expect(request.status).toBe(403);
    expect(request.body).toMatchObject({ error: "owner_only" });
    const takeover = await decide(bWeb, confirmationId, { approval });
    expect(takeover.status).toBe(404);
    expect(takeover.body).not.toHaveProperty("approval_request");
    expect(posts()).toBe(before);
    expect(await pendingIds(web.enforce)).toContain(confirmationId);
    // Samme signatur virker for eieren: b ble nektet fordi den er b, ikke fordi signaturen var ugyldig.
    const res = await approve("enforce", confirmationId, approval);
    expect(res.status, res.text).toBe(200);
    expect(posts()).toBe(before + 1);
  });

  flow.negative("PC-1: en handling policyen lister som kryss-enhet, uten mål-tenant, nektes i enforce (også med signatur); i observe bare «ville nektet»", async () => {
    const spendListed = await publish({ ...policy, cross_entity: { extra_actions: [{ tool_id: "finance_stripe", action: "submit_refund" }], require_distinct_device: false } });
    expect(spendListed, "en pengehandling kan ikke listes som kryss-enhet").toMatchObject({ ok: false });
    expect(await publish({ ...policy, cross_entity: { extra_actions: [LISTED], require_distinct_device: false } })).toMatchObject({ ok: true, version: 2 });
    const parameters = { situation_id: "sys-mc04-situasjon" };
    const call = (mode: Mode, extra: Record<string, unknown> = {}): Promise<HttpResult> =>
      web[mode].post("/executive/mutate", { grant_token: web[mode].grantToken, action: LISTED.action, parameters, ...extra });
    const towardsB = signApproval({
      contract_version: 2, ...LISTED, parameters_hash: hashApprovalParameters(parameters),
      request_digest: requestDigest({ ...LISTED, parameters, tenant_id: owner.tenantId, person_id: owner.personId }),
      tenant_id: owner.tenantId, person_id: owner.personId, policy_version: 2, amount: null, currency: null, target: tenantB.tenantId, distinct_device_required: false, max_ttl_ms: 300_000, reason: "approval_required"
    });
    for (const extra of [{}, { approval: towardsB }]) {
      const res = await call("enforce", extra);
      expect(res.status, res.text).toBe(403);
      expect(res.body).toEqual({ error: "tool_denied", reason: "action_not_permitted" });
      expect((await audit("authority.denied")).at(-1)).toMatchObject({ tool_id: LISTED.tool_id, action: LISTED.action, reason: "authority_v2_cross_entity_target_missing" });
    }
    const observed = await call("observe");
    expect(observed.text).not.toContain("action_not_permitted");
    expect((await audit("authority.would_deny")).map((r) => [r["tool_id"], r["action"], r["reason"]])).toContainEqual([LISTED.tool_id, LISTED.action, "authority_v2_cross_entity_target_missing"]);
  });

  flow.step("slutt: ingen uventet utgående trafikk, ingen hemmeligheter eller signaturer i loggene", async () => {
    expect(await unsettledSchedulerRows(system.db.adminPool)).toEqual([]);
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
  });
});
