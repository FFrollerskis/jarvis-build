import { sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  APPROVAL_V2_CONTRACT_VERSION,
  APPROVAL_V2_MAX_TTL_MS,
  OWNER_DEFAULT_POLICY,
  approvalV2SigningBytes,
  hashApprovalParameters,
  requestDigest,
  type ApprovalRequestV2,
  type ApprovalV2Payload,
  type AuthorityPolicy,
  type JsonValue,
  type SignedApprovalV2,
  type ToolCall
} from "@jarvis/contracts";
import { type AuthorizationRequest, type AuthorizationResult, type PolicyGateway } from "../src/index.ts";
import { ACTORS, NOW, PAYMENT, POLICY_B, POLICY_B_NEXT, RECIPIENT, TENANT_A, TENANT_B, derivePolicy, makeWorld, paymentParams, policyRecord, type Actor, type World } from "./support/mc7-harness.ts";

/**
 * WP-MC7b: når (og kun når) en v2-godkjenning mangler i `enforce`, får kalleren tilbake DET SOM SKAL SIGNERES (`approval_request`), beregnet av serveren. Signatøren trenger ingenting annet enn denne gjenstanden (ikke parametrene) og sin egen enhet.
 * `off`/`observe`, et ugyldig godkjenningsforsøk og ethvert annet avslag gir ingen `approval_request`.
 */

const tc = (tool_id: string, action: string, capability_class: "A" | "B" | "C" | "D", parameters: Record<string, JsonValue> = {}): ToolCall => ({ tool_id, action, capability_class, parameters });
const PAY = tc("finance", PAYMENT.action, "D", paymentParams());
const TRANSFER_TO_B = tc("finance", "transfer_between_entities", "D", { target_tenant_id: TENANT_B, memo: "x" });

const req = (world: World, actor: Actor, toolCall: ToolCall, extra: Partial<AuthorizationRequest> = {}): AuthorizationRequest => ({ identity: world.identity(actor), toolCall, ...extra });

/** Klient-siden: bygger v2-nyttelasten KUN av `approval_request` (+ egen enhet, nonce og tid) og signerer med enhetens nøkkel. */
function signFromRequest(world: World, approver: Actor, request: ApprovalRequestV2, nonce: string, ttlMs = 60_000): SignedApprovalV2 {
  const payload: ApprovalV2Payload = {
    contract_version: APPROVAL_V2_CONTRACT_VERSION,
    tool_id: request.tool_id,
    action: request.action,
    parameters_hash: request.parameters_hash,
    request_digest: request.request_digest,
    tenant_id: request.tenant_id,
    person_id: request.person_id,
    approver_person_id: approver.person,
    approving_device_id: approver.device,
    policy_version: request.policy_version,
    amount: request.amount,
    currency: request.currency,
    target: request.target,
    second_device_evidence: null,
    issued_at: NOW.toISOString(),
    expires_at: new Date(NOW.getTime() + ttlMs).toISOString(),
    nonce
  };
  return { ...payload, signature: sign(null, approvalV2SigningBytes(payload), world.keyFor(approver).privateKey).toString("base64") };
}

async function missing(gateway: PolicyGateway, request: AuthorizationRequest): Promise<AuthorizationResult> {
  const result = await gateway.authorize(request);
  expect(result).toMatchObject({ decision: "DENY", reason: "approval_required" });
  return result;
}

describe("approval_request når en v2-godkjenning mangler (enforce)", () => {
  it("klasse D pengehandling: nøyaktig de serverberegnede feltene, og ingen roller eller grenser", async () => {
    const world = makeWorld();
    const result = await missing(world.policyGateway("enforce"), req(world, ACTORS.bOwner, PAY));
    expect(result.approval_request).toEqual({
      contract_version: 2,
      tool_id: "finance",
      action: PAYMENT.action,
      parameters_hash: hashApprovalParameters(paymentParams()),
      request_digest: requestDigest({ tool_id: "finance", action: PAYMENT.action, parameters: paymentParams(), tenant_id: TENANT_B, person_id: ACTORS.bOwner.person }),
      tenant_id: TENANT_B,
      person_id: ACTORS.bOwner.person,
      policy_version: 1,
      amount: 12_500,
      currency: "NOK",
      target: RECIPIENT,
      distinct_device_required: false,
      max_ttl_ms: APPROVAL_V2_MAX_TTL_MS,
      reason: "approval_required"
    });
  });

  it("klasse D uten beløp eller mål: bindingen er null (aldri tom streng eller 0), og en godkjenning signert KUN av `approval_request` tillates", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce");
    const door = tc("home-assistant", "unlock_front_door", "D", { door: "front" });
    const request = (await missing(gateway, req(world, ACTORS.bOwner, door))).approval_request as ApprovalRequestV2;
    expect([request.amount, request.currency, request.target]).toEqual([null, null, null]);
    const approval = signFromRequest(world, ACTORS.bOwner, request, "nonce-mc7b-0000000000002");
    expect(await gateway.authorize(req(world, ACTORS.bOwner, door, { approval }))).toMatchObject({ decision: "ALLOW" });
  });

  it("`distinct_device_required` er det verifikatoren krever: alltid-regelen, en truffet beløpsterskel eller PC-1 (ellers false)", async () => {
    const need = async (actor: Actor, call: ToolCall, patchB: (draft: AuthorityPolicy) => void, patchA?: (draft: AuthorityPolicy) => void): Promise<boolean | undefined> => {
      const world = makeWorld({ policyB: derivePolicy(POLICY_B, patchB) });
      if (patchA !== undefined) world.facts.setPolicy(policyRecord(derivePolicy(OWNER_DEFAULT_POLICY, patchA), 1, TENANT_A));
      return (await missing(world.policyGateway("enforce"), req(world, actor, call))).approval_request?.distinct_device_required;
    };
    const threshold = (at: number) => (draft: AuthorityPolicy): void => {
      draft.thresholds = [{ currency: "NOK", at_least_minor: at, approver_roles: ["owner", "finance"], require_distinct_device: true }];
    };
    const crossEntity = (draft: AuthorityPolicy): void => { draft.cross_entity.require_distinct_device = true; };
    expect(await need(ACTORS.bOwner, PAY, () => undefined)).toBe(false);
    expect(await need(ACTORS.bOwner, PAY, (draft) => { draft.approval.distinct_device_always = true; })).toBe(true);
    expect(await need(ACTORS.bOwner, PAY, threshold(12_500))).toBe(true);
    expect(await need(ACTORS.bOwner, PAY, threshold(12_501))).toBe(false);
    expect(await need(ACTORS.bOwner, PAY, crossEntity)).toBe(false);
    expect(await need(ACTORS.aOwner, TRANSFER_TO_B, () => undefined, crossEntity)).toBe(true);
  });

  it("`max_ttl_ms` er det verifikatoren håndhever: en signatur med akkurat den levetiden tillates, 1 ms mer nektes", async () => {
    const world = makeWorld({ policyB: POLICY_B_NEXT });
    const gateway = world.policyGateway("enforce");
    const request = (await missing(gateway, req(world, ACTORS.bOwner, PAY))).approval_request as ApprovalRequestV2;
    expect(request.max_ttl_ms).toBe(120_000);
    const tooLong = signFromRequest(world, ACTORS.bFin, request, "nonce-mc7b-0000000000003", request.max_ttl_ms + 1);
    expect(await gateway.authorize(req(world, ACTORS.bOwner, PAY, { approval: tooLong }))).toMatchObject({ decision: "DENY", reason: "approval_invalid" });
    const exact = signFromRequest(world, ACTORS.bFin, request, "nonce-mc7b-0000000000004", request.max_ttl_ms);
    expect(await gateway.authorize(req(world, ACTORS.bOwner, PAY, { approval: exact }))).toMatchObject({ decision: "ALLOW" });
  });

  it("signatøren kan signere av `approval_request` ALENE, og den signerte godkjenningen tillates én gang", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce");
    const request = (await missing(gateway, req(world, ACTORS.bOwner, PAY))).approval_request as ApprovalRequestV2;
    // Den eksterne tenantens policy krever en beløpsgrense: økonomi-personen (grense 200 NOK) signerer eierens forespørsel.
    const approval = signFromRequest(world, ACTORS.bFin, request, "nonce-mc7b-0000000000001");
    expect(await gateway.authorize(req(world, ACTORS.bOwner, PAY, { approval }))).toMatchObject({ decision: "ALLOW" });
    const replay = await gateway.authorize(req(world, ACTORS.bOwner, PAY, { approval }));
    expect(replay).toMatchObject({ decision: "DENY" });
    expect(replay.approval_request).toBeUndefined();
  });

  it("`digestExcludeParameters` bindes i `request_digest` som i ledgeren", async () => {
    const world = makeWorld();
    const result = await missing(world.policyGateway("enforce"), req(world, ACTORS.bOwner, PAY, { digestExcludeParameters: ["payment_intent_id"] }));
    expect(result.approval_request?.request_digest).toBe(
      requestDigest({ tool_id: "finance", action: PAYMENT.action, parameters: paymentParams(), tenant_id: TENANT_B, person_id: ACTORS.bOwner.person, exclude_parameters: ["payment_intent_id"] })
    );
    // parametershashen dekker alle parametre (det samme som verifikatoren sjekker)
    expect(result.approval_request?.parameters_hash).toBe(hashApprovalParameters(paymentParams()));
  });

  it("PC-1: kryss-enhet-handlingen får mål-tenanten som `target` (uten beløp/valuta)", async () => {
    const world = makeWorld();
    const result = await missing(world.policyGateway("enforce"), req(world, ACTORS.aOwner, TRANSFER_TO_B));
    expect(result.approval_request).toMatchObject({ target: TENANT_B, amount: null, currency: null, policy_version: 0, tool_id: "finance", action: "transfer_between_entities" });
  });

  it("parametre uten en digest (ensomt surrogat) gir `approval_required`, men ingen gjenstand å signere", async () => {
    const world = makeWorld();
    const broken = tc("home-assistant", "unlock_front_door", "D", { door: `front${String.fromCharCode(0xd800)}` });
    const result = await missing(world.policyGateway("enforce"), req(world, ACTORS.bOwner, broken));
    expect(result.approval_request).toBeUndefined();
  });
});

describe("ingen approval_request ellers", () => {
  it("`off` og `observe` svarer som før (ingen ny nøkkel)", async () => {
    const world = makeWorld();
    for (const mode of ["off", "observe"] as const) {
      for (const call of [PAY, TRANSFER_TO_B]) {
        const result = await world.policyGateway(mode).authorize(req(world, ACTORS.bOwner, call));
        expect(Object.keys(result).sort(), `${mode} ${call.action}`).toEqual(["decision", "decision_id", "reason"]);
      }
    }
  });

  it("et ugyldig godkjenningsforsøk får avslaget uten `approval_request`", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce");
    const wrong = world.sign(ACTORS.bFin, { tool_id: "finance", action: PAYMENT.action, parameters: paymentParams(999), requester: ACTORS.bOwner, policy_version: 1, amount: 999, currency: "NOK", target: RECIPIENT });
    const result = await gateway.authorize(req(world, ACTORS.bOwner, PAY, { approval: wrong }));
    expect(result).toMatchObject({ decision: "DENY", reason: "approval_invalid" });
    expect(result.approval_request).toBeUndefined();
  });

  it("den suverene eieren uten godkjenningskrav utfører som før", async () => {
    const world = makeWorld();
    const result = await world.policyGateway("enforce").authorize(req(world, ACTORS.aOwner, PAY));
    expect(result).toMatchObject({ decision: "ALLOW", reason: "class_d_sovereign_authority" });
    expect(result.approval_request).toBeUndefined();
  });
});
