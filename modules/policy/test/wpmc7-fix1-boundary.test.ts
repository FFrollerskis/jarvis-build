import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  APPROVAL_V2_DENIAL_CODES,
  APPROVAL_V2_REASON_PREFIX,
  AUTHORITY_APPROVAL_REASONS,
  AUTHORITY_CLIENT_REASONS,
  AUTHORITY_DENY_REASONS,
  AUTHORITY_REASONS,
  AUTHORITY_RESOLVE_REASON_PREFIX,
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
  clientSafeStoredReason,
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
 * uendret, (4) `off`/`observe` produserer aldri et v2-avslag. Fiks-runde 2 (dB-L4, dB-I2): HELE kodetabellen (58 koder) er pinnet håndskrevet i `FULL_TABLE` (ingen sammenligning av tabellen med seg selv), «ingen orakel» for alle `approver_*`-koder, og (5) en prefiks-tripwire.
 */

const FIVE: readonly string[] = AUTHORITY_CLIENT_REASONS;
const STORED_PREFIX = /^(authority_v2_|class_d_v2_)/;

/**
 * HELE kodetabellen (fiks-runde 2, dB-L4/CT5): ALLE 58 interne koder (17 resolver-årsaker i `AUTHORITY_REASONS` + 41 godkjenningskoder i `APPROVAL_V2_DENIAL_CODES`) med den forventede klientkoden HÅNDSKREVET, aldri utledet av `clientSafeAuthorityReason` (en tabell som sammenlignes med seg selv
 * fanger ingen endring). Ingen orakel mellom medlemskap, rolle, grense, enhet og policy: hver `approver_*`-kode gir `approval_not_authorized` (unntatt de to som betyr at tilstanden endret seg).
 */
const FULL_TABLE: Readonly<Record<string, string>> = Object.freeze({
  // resolver: allow-årsaker (brukes aldri utad; strengeste svar for sikkerhets skyld)
  legacy_default: "action_not_permitted",
  policy_role_grant: "action_not_permitted",
  // resolver: krav om godkjenning
  pc1_cross_entity: "approval_required",
  policy_approval_only: "approval_required",
  policy_requires_contract_v2: "approval_required",
  // resolver: avslag
  invalid_input: "action_not_permitted",
  policy_unreadable: "action_not_permitted",
  no_policy_external_tenant: "action_not_permitted",
  class_denied_by_policy: "action_not_permitted",
  viewer_auditor_read_only: "action_not_permitted",
  role_not_permitted: "action_not_permitted",
  auth_strength_insufficient: "reauthorization_required",
  cross_entity_target_missing: "action_not_permitted",
  cross_entity_target_invalid: "action_not_permitted",
  cross_entity_not_listed: "action_not_permitted",
  approval_downgrade: "approval_invalid",
  binding_unavailable: "action_not_permitted",
  // verifikator og forbruk
  malformed_approval_v2: "approval_invalid",
  unknown_device: "approval_not_authorized",
  device_tenant_mismatch: "approval_not_authorized",
  approver_mismatch: "approval_not_authorized",
  approver_device_limited: "approval_not_authorized",
  approver_device_revoked: "approval_not_authorized",
  approver_device_posture_missing: "approval_not_authorized",
  approver_device_posture_stale: "approval_not_authorized",
  approver_membership_missing: "approval_not_authorized",
  approver_membership_not_active: "approval_not_authorized",
  approver_membership_not_started: "approval_not_authorized",
  approver_membership_expired: "approval_not_authorized",
  approver_org_not_active: "approval_not_authorized",
  approver_role_not_permitted: "approval_not_authorized",
  approver_limit_missing: "approval_not_authorized",
  approver_limit_currency_mismatch: "approval_not_authorized",
  approver_limit_exceeded: "approval_not_authorized",
  invalid_signature: "approval_invalid",
  tenant_mismatch: "approval_invalid",
  person_mismatch: "approval_invalid",
  tool_mismatch: "approval_invalid",
  action_mismatch: "approval_invalid",
  parameters_mismatch: "approval_invalid",
  request_digest_mismatch: "approval_invalid",
  policy_version_mismatch: "reauthorization_required",
  amount_mismatch: "approval_invalid",
  currency_mismatch: "approval_invalid",
  target_mismatch: "approval_invalid",
  binding_missing: "approval_invalid",
  binding_not_applicable: "approval_invalid",
  issued_in_future: "approval_invalid",
  ttl_exceeded: "approval_invalid",
  expired: "approval_invalid",
  second_device_required: "approval_required",
  second_device_unavailable: "approval_not_authorized",
  second_device_invalid: "approval_not_authorized",
  nonce_already_used: "approval_invalid",
  nonce_store_error: "approval_invalid",
  approver_epoch_changed: "reauthorization_required",
  approver_device_changed: "reauthorization_required",
  policy_version_changed: "reauthorization_required"
});
/** De to `approver_*`-kodene som betyr «tilstanden endret seg mellom beslutning og forbruk» og derfor ber om ny autorisasjon (ikke et medlemskaps-/rolle-/grenseorakel). */
const APPROVER_REAUTH = ["approver_epoch_changed", "approver_device_changed"];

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
      expect(result.reason, reason).toBe(FULL_TABLE[reason]);
      expect(result.reason, reason).not.toMatch(STORED_PREFIX);
      expect(journal(gateway, result.decision_id)?.reason, reason).toBe(`authority_v2_${reason}`);
    }
  });

  it("de tre kravene om godkjenning (`pc1_cross_entity`, `policy_approval_only`, `policy_requires_contract_v2`) er `approval_required` utad; journalen har den fulle koden", async () => {
    for (const reason of AUTHORITY_APPROVAL_REASONS) {
      const gateway = gatewayWith(scripted({ verdict: { kind: "approval_v2", context: context(reason) }, approvalRequired: authorityResolveStoredReason(reason) }));
      const result = await gateway.authorize({ identity: identity(), toolCall: call("D") });
      expect(result, reason).toMatchObject({ decision: "DENY", reason: "approval_required" });
      expect(FULL_TABLE[reason], reason).toBe("approval_required");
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
      expect(result.reason, code).toBe(FULL_TABLE[code]);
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
      const expected = FULL_TABLE[code];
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

  it("HELE kodetabellen er pinnet (fiks-runde 2, dB-L4): 58 koder = 17 + 41 uten overlapp, og `clientSafeAuthorityReason` og `clientSafeStoredReason` gir den HÅNDSKREVNE verdien for HVER kode; alle fem grove koder er i bruk", () => {
    const all = [...AUTHORITY_REASONS, ...APPROVAL_V2_DENIAL_CODES];
    expect(AUTHORITY_REASONS).toHaveLength(17);
    expect(APPROVAL_V2_DENIAL_CODES).toHaveLength(41);
    expect(new Set(all).size).toBe(58);
    expect(Object.keys(FULL_TABLE).sort()).toEqual([...all].sort());
    for (const code of AUTHORITY_REASONS) {
      expect(clientSafeAuthorityReason(code), code).toBe(FULL_TABLE[code]);
      expect(clientSafeStoredReason(authorityResolveStoredReason(code)), code).toBe(FULL_TABLE[code]);
    }
    for (const code of APPROVAL_V2_DENIAL_CODES) {
      expect(clientSafeAuthorityReason(code), code).toBe(FULL_TABLE[code]);
      expect(clientSafeStoredReason(approvalV2StoredReason(code)), code).toBe(FULL_TABLE[code]);
    }
    for (const value of Object.values(FULL_TABLE)) expect(FIVE).toContain(value);
    expect(new Set(Object.values(FULL_TABLE))).toEqual(new Set(FIVE));
  });

  it("INGEN ORAKEL (CT5): hver `approver_*`-kode (unntatt de to som betyr at tilstanden endret seg) gir `approval_not_authorized` utad fra verifikasjon, forbruk OG commit(); de to gir `reauthorization_required`; medlemskap, rolle, grense, enhet og policy er ikke til å skille", async () => {
    const approverCodes = APPROVAL_V2_DENIAL_CODES.filter((code) => code.startsWith("approver_"));
    expect(approverCodes).toHaveLength(16);
    const verified = { valid: true, approval: {}, approver_epoch: 1, approver_key_fingerprint: "f".repeat(64) } as unknown as ApprovalV2Check;
    const approval = { any: "thing" };
    const outwardAt = async (code: ApprovalV2DenialCode): Promise<string[]> => {
      const fromVerify = await gatewayWith(scripted({ verdict: { kind: "approval_v2", context: context(null) }, verify: { valid: false, code } })).authorize({ identity: identity(), toolCall: call("D"), approval });
      const fromConsume = await gatewayWith(scripted({ verdict: { kind: "approval_v2", context: context(null) }, verify: verified, consume: { ok: false, code } })).authorize({ identity: identity(), toolCall: call("D"), approval });
      const pending = await gatewayWith(scripted({ verdict: { kind: "approval_v2", context: context(null) }, verify: verified, consume: { ok: false, code } })).authorize({ identity: identity(), toolCall: call("D"), approval, deferNonceConsumption: true });
      const fromCommit = await pending.commit?.();
      return [fromVerify.reason, fromConsume.reason, fromCommit !== undefined && !fromCommit.ok ? fromCommit.reason : "commit_ok"];
    };
    for (const code of approverCodes) {
      const expected = APPROVER_REAUTH.includes(code) ? "reauthorization_required" : "approval_not_authorized";
      expect(FULL_TABLE[code], code).toBe(expected);
      expect(await outwardAt(code), code).toEqual([expected, expected, expected]);
    }
    expect(approverCodes.filter((code) => !APPROVER_REAUTH.includes(code))).toHaveLength(14);
    // enhets- og andre-enhets-kodene som ellers kunne røpe HVILKEN sjekk som sviktet gir samme svar som medlemskap/rolle/grense
    for (const code of ["unknown_device", "device_tenant_mismatch", "second_device_unavailable", "second_device_invalid"] as const) expect(await outwardAt(code), code).toEqual(["approval_not_authorized", "approval_not_authorized", "approval_not_authorized"]);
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

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// 5. dB-I2: grensen er prefiks-gatet (fiks-runde 2: tripwire)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * `outwardReason` (policy-gateway.ts) grovkorner KUN strenger som starter med `authority_v2_` eller `class_d_v2_`. En fremtidig v2-årsak med et TREDJE prefiks ville gå rå ut av grensen. Tripwiren låser at (a) hver intern kode lagres med nøyaktig ett av de to prefiksene via de to lagringsfunksjonene,
 * og (b) ingen kilde i policy-laget, Tool Gateway eller kontraktene lager en `<noe>_v2_<noe>`-kode utenom de to prefiksene (en ny familie må da enten få et av prefiksene eller bevisst utvide grensen og denne testen).
 */
describe("5. dB-I2: hver lagret kode har ett av de to prefiksene, og ingen kilde lager et tredje", () => {
  it("(a) alle 58 interne koder lagres som `authority_v2_<kode>` (resolver, 17) eller `class_d_v2_<kode>` (godkjenning, 41), og prefiksene er nøyaktig de to kontraktskonstantene", () => {
    expect(AUTHORITY_RESOLVE_REASON_PREFIX).toBe("authority_v2_");
    expect(APPROVAL_V2_REASON_PREFIX).toBe("class_d_v2_");
    for (const code of AUTHORITY_REASONS) expect(authorityResolveStoredReason(code), code).toBe(`authority_v2_${code}`);
    for (const code of APPROVAL_V2_DENIAL_CODES) expect(approvalV2StoredReason(code), code).toBe(`class_d_v2_${code}`);
    const stored = [...AUTHORITY_REASONS.map((code) => authorityResolveStoredReason(code)), ...APPROVAL_V2_DENIAL_CODES.map((code) => approvalV2StoredReason(code))];
    expect(stored).toHaveLength(58);
    for (const value of stored) expect(value, value).toMatch(STORED_PREFIX);
  });

  it("(b) kildevakt: hver `<noe>_v2_<noe>`-kode i `modules/policy/src`, `modules/tool-gateway/src` og `packages/contracts/src` starter med `authority_v2_` eller `class_d_v2_`", () => {
    const root = fileURLToPath(new URL("../../..", import.meta.url));
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) walk(join(dir, entry.name));
        else if (entry.isFile() && entry.name.endsWith(".ts")) files.push(join(dir, entry.name));
      }
    };
    for (const dir of ["modules/policy/src", "modules/tool-gateway/src", "packages/contracts/src"]) walk(join(root, dir));
    expect(files.length).toBeGreaterThan(40);
    const tokens = new Map<string, number>();
    const offenders: string[] = [];
    for (const file of files) {
      for (const match of readFileSync(file, "utf8").matchAll(/[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*_v2_[A-Za-z0-9_]*/g)) {
        const token = match[0];
        tokens.set(token, (tokens.get(token) ?? 0) + 1);
        if (!STORED_PREFIX.test(token)) offenders.push(`${file.slice(root.length)}: ${token}`);
      }
    }
    expect(offenders).toEqual([]);
    // vakten ser faktisk de to prefiksene (en tom skanning ville vært grønn): begge finnes i kildene
    expect([...tokens.keys()].some((token) => token.startsWith("authority_v2_"))).toBe(true);
    expect([...tokens.keys()].some((token) => token.startsWith("class_d_v2_"))).toBe(true);
  });

  it("detektoren selv: en `device_trust_v2_`-, `approval_v2_`- eller `mc_authority_v2_`-kode i en kilde ville blitt funnet (ikke prefiksene), mens de to prefiksene ikke ville", () => {
    const pattern = /[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*_v2_[A-Za-z0-9_]*/g;
    const sample = 'a "device_trust_v2_unknown" b `approval_v2_x` c mc_authority_v2_enabled d "authority_v2_ok" e `class_d_v2_ok` f class_d_v2_valid_signed_approval';
    const found = [...sample.matchAll(pattern)].map((match) => match[0]);
    expect(found.filter((token) => !STORED_PREFIX.test(token))).toEqual(["device_trust_v2_unknown", "approval_v2_x", "mc_authority_v2_enabled"]);
  });
});
