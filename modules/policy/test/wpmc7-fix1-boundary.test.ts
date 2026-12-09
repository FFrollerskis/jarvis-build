import { describe, expect, it } from "vitest";
import {
  APPROVAL_V2_DENIAL_CODES,
  AUTHORITY_APPROVAL_REASONS,
  AUTHORITY_CLIENT_REASONS,
  AUTHORITY_DENY_REASONS,
  OWNER_DEFAULT_POLICY,
  approvalV2StoredReason,
  authorityResolveStoredReason,
  clientSafeAuthorityReason,
  type ApprovalV2DenialCode,
  type AuthorityReason,
  type IdentityContext,
  type JsonValue,
  type ToolCall
} from "@jarvis/contracts";
import {
  InMemoryDeviceRegistry,
  InMemoryNonceStore,
  KillSwitch,
  PolicyGateway,
  type ApprovalV2Check,
  type ApprovalV2Context,
  type AuthorityV2Gate,
  type AuthorityV2Verdict,
  type AuthorizationRequest
} from "../src/index.ts";
import { ACTORS, PAYMENT, RECIPIENT, TENANT_B, internalReason, makeWorld, paymentParams, type Actor, type World } from "./support/mc7-harness.ts";

/**
 * WP-MC7 fiks-runde 1 (B-M1): GRENSEN der en authority v2-avgjørelse forlater policy-laget. Journalen (`PolicyAuditEvent.reason`) og `authority.*`-revisjonen har den FULLE interne koden, mens `AuthorizationResult.reason` (som når Tool Gateway, API-svar og modellen) er en av de
 * fem grove, klientsikre kodene for ALLE avslag som oppsto i authority v2. Blokkene: (1) HVER intern kode (17 resolver-årsaker, 3 krav, 41 godkjenningskoder) gjennom et ekte `PolicyGateway` med en skriptet gate, (2) den ekte gaten med flytene reviewer B målte, (3) ALLOW-årsaker og legacy-avslag er
 * uendret, (4) `off`/`observe` produserer aldri et v2-avslag.
 */

const FIVE: readonly string[] = AUTHORITY_CLIENT_REASONS;
const STORED_PREFIX = /^(authority_v2_|class_d_v2_)/;

/** Håndskrevne forventninger (uavhengig av `clientSafeAuthorityReason`): ingen orakel mellom medlemskap, rolle, grense, enhet og policy. */
const HANDWRITTEN: Record<string, string> = {
  unknown_device: "approval_not_authorized",
  approver_device_limited: "approval_not_authorized",
  approver_limit_exceeded: "approval_not_authorized",
  approver_role_not_permitted: "approval_not_authorized",
  invalid_signature: "approval_invalid",
  amount_mismatch: "approval_invalid",
  expired: "approval_invalid",
  nonce_already_used: "approval_invalid",
  policy_version_mismatch: "reauthorization_required",
  approver_epoch_changed: "reauthorization_required",
  second_device_required: "approval_required",
  policy_approval_only: "approval_required",
  pc1_cross_entity: "approval_required",
  policy_requires_contract_v2: "approval_required",
  auth_strength_insufficient: "reauthorization_required",
  approval_downgrade: "approval_invalid",
  class_denied_by_policy: "action_not_permitted",
  no_policy_external_tenant: "action_not_permitted",
  policy_unreadable: "action_not_permitted",
  role_not_permitted: "action_not_permitted",
  viewer_auditor_read_only: "action_not_permitted",
  cross_entity_not_listed: "action_not_permitted"
};

const identity = (over: Partial<IdentityContext> = {}): IdentityContext =>
  ({ person_id: "p-owner", tenant_id: "tenant-a", memory_space_id: "home", session_id: "sess-1", device_id: "dev-1", channel: "web", auth_strength: "active", ...over }) as IdentityContext;
const call = (cls: "A" | "B" | "C" | "D", tool = "tasks", action = "create_note", parameters: Record<string, JsonValue> = {}): ToolCall => ({ tool_id: tool, action, capability_class: cls, parameters });

/** Konteksten en `approval_v2`-dom bærer (kun det PolicyGateway leser: `decision.grants_class_c`; resten er det en ekte gate gir). */
function context(requireReason: AuthorityReason | null): ApprovalV2Context {
  return {
    decision: { decision: "require_approval_v2", reasons: requireReason === null ? ["policy_approval_only"] : [requireReason], policy_version: 1, policy: OWNER_DEFAULT_POLICY, grants_class_c: false, pc1: false, cross_entity_target: null, binding: null, binding_required: false },
    policy: OWNER_DEFAULT_POLICY, policy_version: 1, require_reason: requireReason
  };
}

interface Script {
  verdict?: AuthorityV2Verdict;
  approvalRequired?: string;
  verify?: ApprovalV2Check;
  consume?: { ok: true } | { ok: false; code: ApprovalV2DenialCode };
}
/** En skriptet gate: PolicyGateway kaller KUN disse fire metodene. Alt annet (resolver, verifikator, forbruk) er dekket av de egne testene; her er det GRENSEN som testes. */
function scripted(script: Script): AuthorityV2Gate {
  return {
    mode: "enforce",
    evaluate: async () => script.verdict as AuthorityV2Verdict,
    approvalRequired: async () => script.approvalRequired as string,
    verifyApproval: async () => script.verify as ApprovalV2Check,
    consumeApproval: async () => script.consume as { ok: true } | { ok: false; code: ApprovalV2DenialCode }
  } as unknown as AuthorityV2Gate;
}
const gatewayWith = (gate: AuthorityV2Gate | undefined): PolicyGateway =>
  new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), authority: { owner_person_id: "p-owner", owner_tenants: ["tenant-a"] }, ...(gate !== undefined ? { authorityV2: gate } : {}) });

const journal = (gateway: PolicyGateway, decisionId: string | undefined) => gateway.auditLog.find((event) => event.decision_id === decisionId);

describe("1. HVER intern kode leveres utad som en av de fem grove kodene; journalen har den fulle", () => {
  it("de 12 resolver-avslagene (forespørrer-siden) gir den grove koden fra den håndskrevne tabellen/kontrakten, og journalen den fulle `authority_v2_<kode>`", async () => {
    expect(AUTHORITY_DENY_REASONS.length).toBe(12);
    for (const reason of AUTHORITY_DENY_REASONS) {
      const gateway = gatewayWith(scripted({ verdict: { kind: "deny", reason: authorityResolveStoredReason(reason) } }));
      const result = await gateway.authorize({ identity: identity(), toolCall: call("B") });
      expect(result.decision, reason).toBe("DENY");
      expect(FIVE, reason).toContain(result.reason);
      expect(result.reason, reason).toBe(HANDWRITTEN[reason] ?? clientSafeAuthorityReason(reason));
      expect(result.reason, reason).not.toMatch(STORED_PREFIX);
      expect(journal(gateway, result.decision_id)?.reason, reason).toBe(`authority_v2_${reason}`);
    }
  });

  it("de tre kravene om godkjenning (`pc1_cross_entity`, `policy_approval_only`, `policy_requires_contract_v2`) er `approval_required` utad; journalen har den fulle koden", async () => {
    for (const reason of AUTHORITY_APPROVAL_REASONS) {
      const gateway = gatewayWith(scripted({ verdict: { kind: "approval_v2", context: context(reason) }, approvalRequired: authorityResolveStoredReason(reason) }));
      const result = await gateway.authorize({ identity: identity(), toolCall: call("D") });
      expect(result, reason).toMatchObject({ decision: "DENY", reason: "approval_required" });
      expect(HANDWRITTEN[reason], reason).toBe("approval_required");
      expect(journal(gateway, result.decision_id)?.reason, reason).toBe(`authority_v2_${reason}`);
    }
  });

  it("hver av de 41 godkjenningskodene gir den grove koden utad fra VERIFIKASJONEN (journal: `class_d_v2_<kode>`)", async () => {
    expect(APPROVAL_V2_DENIAL_CODES.length).toBe(41);
    const seen = new Set<string>();
    for (const code of APPROVAL_V2_DENIAL_CODES) {
      const gateway = gatewayWith(scripted({ verdict: { kind: "approval_v2", context: context(null) }, verify: { valid: false, code } }));
      const result = await gateway.authorize({ identity: identity(), toolCall: call("D"), approval: { any: "thing" } });
      expect(result.decision, code).toBe("DENY");
      expect(FIVE, code).toContain(result.reason);
      expect(result.reason, code).toBe(HANDWRITTEN[code] ?? clientSafeAuthorityReason(code));
      expect(journal(gateway, result.decision_id)?.reason, code).toBe(approvalV2StoredReason(code));
      seen.add(result.reason);
    }
    // godkjenningskodene bruker fire av de fem (`action_not_permitted` er resolverens strengeste svar og ukjente koder); ingen kode er uten et ekte utfall
    expect([...seen].sort()).toEqual(["approval_invalid", "approval_not_authorized", "approval_required", "reauthorization_required"]);
  });

  it("hver av de 41 kodene gir den grove koden også fra FORBRUKET (uten utsatt forbruk), og fra `commit()` (med utsatt forbruk) - journalen har den fulle i begge tilfeller", async () => {
    const approval = { any: "thing" };
    const verified = { valid: true, approval: {}, approver_epoch: 1, approver_key_fingerprint: "f".repeat(64) } as unknown as ApprovalV2Check;
    for (const code of APPROVAL_V2_DENIAL_CODES) {
      const expected = HANDWRITTEN[code] ?? clientSafeAuthorityReason(code);
      const plain = gatewayWith(scripted({ verdict: { kind: "approval_v2", context: context(null) }, verify: verified, consume: { ok: false, code } }));
      const direct = await plain.authorize({ identity: identity(), toolCall: call("D"), approval });
      expect(direct, code).toMatchObject({ decision: "DENY", reason: expected });
      expect(journal(plain, direct.decision_id)?.reason, code).toBe(approvalV2StoredReason(code));

      const deferred = gatewayWith(scripted({ verdict: { kind: "approval_v2", context: context(null) }, verify: verified, consume: { ok: false, code } }));
      const pending = await deferred.authorize({ identity: identity(), toolCall: call("D"), approval, deferNonceConsumption: true });
      expect(pending, code).toMatchObject({ decision: "ALLOW", reason: "class_d_v2_valid_signed_approval_pending_commit" });
      expect(await pending.commit?.(), code).toEqual({ ok: false, reason: expected });
      expect(journal(deferred, pending.commit_decision_id)?.reason, code).toBe(approvalV2StoredReason(code));
      expect(journal(deferred, pending.commit_decision_id)?.decision, code).toBe("DENY");
    }
  });

  it("en ukjent intern kode (aldri sett) leveres som den strengeste (`action_not_permitted`), og aldri som seg selv", async () => {
    for (const stored of ["authority_v2_unheard_of", "class_d_v2_unheard_of", "authority_v2_", "class_d_v2_", "authority_v2_constructor", "class_d_v2___proto__"]) {
      const gateway = gatewayWith(scripted({ verdict: { kind: "deny", reason: stored } }));
      const result = await gateway.authorize({ identity: identity(), toolCall: call("B") });
      expect(result, stored).toMatchObject({ decision: "DENY", reason: "action_not_permitted" });
      expect(journal(gateway, result.decision_id)?.reason, stored).toBe(stored);
    }
  });

  it("det som når utsiden er ALDRI en intern v2-kode (ingen `authority_v2_`/`class_d_v2_` i noe avslag), og alle fem grove koder er faktisk i bruk", async () => {
    const outward = new Set<string>();
    for (const reason of AUTHORITY_DENY_REASONS) outward.add((await gatewayWith(scripted({ verdict: { kind: "deny", reason: authorityResolveStoredReason(reason) } })).authorize({ identity: identity(), toolCall: call("C") })).reason);
    for (const code of APPROVAL_V2_DENIAL_CODES) outward.add((await gatewayWith(scripted({ verdict: { kind: "approval_v2", context: context(null) }, verify: { valid: false, code } })).authorize({ identity: identity(), toolCall: call("D"), approval: {} })).reason);
    for (const reason of outward) {
      expect(reason).not.toMatch(STORED_PREFIX);
      expect(FIVE).toContain(reason);
    }
    expect([...outward].sort()).toEqual([...FIVE].sort());
  });
});

describe("2. den EKTE gaten: flytene reviewer B målte gir de grove kodene utad (journal: hele koden)", () => {
  const pay = (amount: number) => ({ tool_id: "finance", action: PAYMENT.action, capability_class: "D" as const, parameters: paymentParams(amount) });

  async function flow(world: World, gateway: PolicyGateway, actor: Actor, toolCall: ToolCall, approval?: unknown): Promise<{ outward: string; internal: string }> {
    const request: AuthorizationRequest = { identity: world.identity(actor), toolCall, ...(approval !== undefined ? { approval } : {}) };
    const result = await gateway.authorize(request);
    expect(result.decision).toBe("DENY");
    return { outward: result.reason, internal: internalReason(gateway, result) };
  }

  it("godkjenning kreves / enhet limited / grense overskredet / ingen policy / engangs-ID brukt: fem ulike interne koder, fem sikre koder utad uten å røpe hvilken regel som slo til", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce");
    const sign = (approver: Actor, amount: number) =>
      world.sign(approver, { tool_id: "finance", action: PAYMENT.action, parameters: paymentParams(amount), requester: ACTORS.bOwner, policy_version: 1, amount, currency: "NOK", target: RECIPIENT });
    // 1) manglende godkjenning
    const missing = await flow(world, gateway, ACTORS.bOwner, pay(12_500));
    // 2) godkjennerens enhet er limited (tillit; økonomi-godkjenneren har en grense, eieren i testverdenen har ingen)
    world.registry.setTrust(TENANT_B, ACTORS.bFin.device, { state: "limited", device_kind_source: "enrollment_ticket", evidence: [] });
    const limited = await flow(world, gateway, ACTORS.bOwner, pay(12_500), sign(ACTORS.bFin, 12_500));
    world.registry.setTrust(TENANT_B, ACTORS.bFin.device, { state: "trusted", device_kind_source: "enrollment_ticket", evidence: [] });
    // 3) beløpet er over godkjennerens grense (økonomi: 20 000)
    const exceeded = await flow(world, gateway, ACTORS.bOwner, pay(25_000), sign(ACTORS.bFin, 25_000));
    // 4) ekstern tenant uten policy
    const bare = makeWorld({ policyB: null });
    const noPolicy = await flow(bare, bare.policyGateway("enforce"), ACTORS.bOwner, call("B"));
    // 5) engangs-ID allerede brukt
    const approval = sign(ACTORS.bFin, 12_500);
    expect((await gateway.authorize({ identity: world.identity(ACTORS.bOwner), toolCall: pay(12_500), approval })).decision).toBe("ALLOW");
    const replay = await flow(world, gateway, ACTORS.bOwner, pay(12_500), approval);

    expect([missing.internal, limited.internal, exceeded.internal, noPolicy.internal, replay.internal]).toEqual([
      "authority_v2_policy_approval_only", "class_d_v2_approver_device_limited", "class_d_v2_approver_limit_exceeded", "authority_v2_no_policy_external_tenant", "class_d_v2_nonce_already_used"
    ]);
    expect([missing.outward, limited.outward, exceeded.outward, noPolicy.outward, replay.outward]).toEqual([
      "approval_required", "approval_not_authorized", "approval_not_authorized", "action_not_permitted", "approval_invalid"
    ]);
    // enhet limited og grense overskredet er INDISTINGUERBARE utad (ingen orakel)
    expect(limited.outward).toBe(exceeded.outward);
  });

  it("resolver-avslag (rolle, kun-lese, styrke, PC-1) gir sine grove koder utad; styrke er `reauthorization_required`", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce");
    const weakB = { ...world.identity(ACTORS.bOwner), auth_strength: "passive" as const };
    const strength = await gateway.authorize({ identity: weakB, toolCall: call("B") });
    expect(strength).toMatchObject({ decision: "DENY", reason: "reauthorization_required" });
    expect((await flow(world, gateway, ACTORS.bAud, call("B"))).outward).toBe("action_not_permitted");
    expect((await flow(world, gateway, ACTORS.bFin, call("B"))).outward).toBe("action_not_permitted");
    expect((await flow(world, gateway, ACTORS.aOwner, call("D", "finance", "transfer_between_entities", { target_tenant_id: TENANT_B }))).outward).toBe("approval_required");
    expect((await flow(world, gateway, ACTORS.aOwner, call("B", "notes", "share", { target_tenant_id: TENANT_B }))).outward).toBe("action_not_permitted");
  });
});

describe("3. ALLOW-årsaker og legacy-avslag er UENDRET (kun avslag som oppsto i authority v2 grovkornes)", () => {
  it("ALLOW-årsakene (også `class_d_v2_valid_signed_approval[_pending_commit]` og `class_c_policy_role`) leveres som de er", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: new Set() });
    const pending = await gateway.authorize({
      identity: world.identity(ACTORS.bOwner),
      toolCall: { tool_id: "finance", action: PAYMENT.action, capability_class: "D", parameters: paymentParams(12_500) },
      approval: world.sign(ACTORS.bFin, { tool_id: "finance", action: PAYMENT.action, parameters: paymentParams(12_500), requester: ACTORS.bOwner, policy_version: 1, amount: 12_500, currency: "NOK", target: RECIPIENT }),
      deferNonceConsumption: true
    });
    expect(pending).toMatchObject({ decision: "ALLOW", reason: "class_d_v2_valid_signed_approval_pending_commit" });
    expect(await pending.commit?.()).toEqual({ ok: true });
    expect((await gateway.authorize({ identity: world.identity(ACTORS.bOwner), toolCall: call("C", "gmail", "send_email") })).reason).toBe("class_c_policy_role");
  });

  it("legacy-avslag (v1-koder og klassereglene) leveres UENDRET med full kode: `class_d_missing_approval`, `class_d_malformed_approval`, `class_b_requires_active_auth`, `class_c_no_mandate`, `invalid_identity_context`, `invalid_tool_call`, `kill_switch_active`", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("off");
    const request = (over: Partial<AuthorizationRequest>): AuthorizationRequest => ({ identity: world.identity(ACTORS.aFin), toolCall: call("B"), ...over });
    expect((await gateway.authorize(request({ toolCall: call("D", "home-assistant", "unlock_front_door") }))).reason).toBe("class_d_missing_approval");
    expect((await gateway.authorize(request({ toolCall: call("D", "home-assistant", "unlock_front_door"), approval: { nonsense: true } }))).reason).toBe("class_d_malformed_approval");
    expect((await gateway.authorize(request({ identity: world.identity(ACTORS.aFin, { auth_strength: "passive" }) }))).reason).toBe("class_b_requires_active_auth");
    expect((await gateway.authorize(request({ toolCall: call("C", "gmail", "send_email") }))).reason).toBe("class_c_no_mandate");
    expect((await gateway.authorize({ identity: { person_id: "" } as unknown as IdentityContext, toolCall: call("B") })).reason).toBe("invalid_identity_context");
    expect((await gateway.authorize(request({ toolCall: { tool_id: "" } as unknown as ToolCall }))).reason).toBe("invalid_tool_call");
    world.killSwitch.activate("test");
    expect((await gateway.authorize(request({}))).reason).toBe("kill_switch_active");
    // samme legacy-avslag gjennom en enforce-gate: også UENDRET (v2 la ingenting til)
    const enforced = world.policyGateway("enforce");
    expect((await enforced.authorize(request({}))).reason).toBe("kill_switch_active");
  });

  it("flagget AV og observe leverer aldri et v2-avslag (hverken grovt eller fullt): hele matrisen av identiteter og kall er IDENTISK mellom off og observe, uten de fem grove kodene", async () => {
    const world = makeWorld();
    const off = world.policyGateway("off");
    const observe = world.policyGateway("observe");
    const calls: ToolCall[] = [call("A", "calendar", "read_events"), call("B"), call("C", "gmail", "send_email"), call("D", "home-assistant", "unlock_front_door"), call("D", "finance", "transfer_between_entities", { target_tenant_id: TENANT_B })];
    for (const actor of [ACTORS.aOwner, ACTORS.aOps, ACTORS.aAud, ACTORS.bOwner, ACTORS.bFin, ACTORS.bAud]) {
      for (const toolCall of calls) {
        const a = await off.authorize({ identity: world.identity(actor), toolCall });
        const b = await observe.authorize({ identity: world.identity(actor), toolCall });
        expect(`${a.decision} ${a.reason}`, `${actor.key} ${toolCall.tool_id}.${toolCall.action}`).toBe(`${b.decision} ${b.reason}`);
        expect(FIVE, `${actor.key} ${toolCall.action}`).not.toContain(a.reason);
        expect(a.reason).not.toMatch(STORED_PREFIX);
      }
    }
  });
});
