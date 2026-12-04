import { verify } from "node:crypto";
import {
  APPROVAL_MAX_CLOCK_SKEW_MS,
  APPROVAL_MAX_TTL_MS,
  DEFAULT_DEVICE_TRUST_POLICY,
  SignedApprovalV2Schema,
  approvalV2PayloadOf,
  approvalV2SecondDeviceBytes,
  approvalV2SigningBytes,
  evaluateGrantTrust,
  hashApprovalParameters,
  isDeviceTrustDenialReason,
  membershipUsabilityFromWindow,
  orgLifecycleCapabilities,
  parseMembershipLimits,
  requestDigest,
  type ApprovalBinding,
  type ApprovalV2DenialCode,
  type AuthorityPolicy,
  type DeviceTrustPolicy,
  type JsonValue,
  type MembershipLimits,
  type SignedApprovalV2
} from "@jarvis/contracts";
import type { ApproverFacts, ApproverRegistryV2, SecondDeviceEvidenceVerifier } from "./ports.ts";
import { resolveApprover } from "./resolver.ts";

/**
 * WP-MC7 (HF3 MC-7, D-497) K5: VERIFIKATOR v2 for signerte klasse D-godkjenninger (kontraktsversjon 2). `verifyApproval` (v1) er uendret; denne er en egen funksjon. Rekkefølgen er FAST og hvert avslag er en egen, lukket kode:
 *   struktur/versjon -> enhet (registrert i tenanten, riktig person) -> enhetens trust-state (MC-4a-tabellen: `limited` signerer aldri D, `revoked` aldri) -> godkjennerens medlemskap (aktivt, vindu, organisasjon) ->
 *   rolle og beløpsgrense (policyen) -> signatur -> binding (tenant, person, verktøy, handling, parametere, request_digest, policy_version, beløp/valuta/mål) -> tid (utstedt, TTL-tak, utløp) -> distinct-device.
 * Engangs-forbruket skjer SEPARAT (`ApprovalConsumerV2`): en godkjenning som feiler en annen port brenner ikke noncen. Medlemskap/rolle/grense/enhet/policyversjon bindes til forbruket (epoke, nøkkelavtrykk, versjon) og kontrolleres på nytt
 * i SAMME setning som engangs-ID-en lagres (TOCTOU). Ingen LLM, ingen skjønn.
 */

export interface ApprovalV2Expected {
  readonly tool_id: string;
  readonly action: string;
  readonly parameters: Readonly<Record<string, JsonValue>>;
  readonly tenant_id: string;
  readonly person_id: string;
  /** Per-definisjon-utelatte toppnivåfelt i `request_digest` (som `ToolDefinition.digest_exclude_parameters`). */
  readonly exclude_parameters?: readonly string[];
  /** Policyen og versjonen resolveren brukte (samme øyeblikksbilde): godkjenningen MÅ være bundet til NØYAKTIG denne versjonen. */
  readonly policy: AuthorityPolicy;
  readonly policy_version: number;
  /** Forventet binding utledet av parametrene (aldri fra godkjenningen). `null` = handlingen har ingen binding. */
  readonly binding: ApprovalBinding | null;
  readonly pc1: boolean;
}

export interface ApprovalV2VerifyDeps {
  readonly registry: ApproverRegistryV2;
  readonly secondDevice?: SecondDeviceEvidenceVerifier | undefined;
  /** Enhetens tillitspolicy (standard: `DEFAULT_DEVICE_TRUST_POLICY`). */
  readonly trustPolicy?: DeviceTrustPolicy | undefined;
}

export interface ApprovalV2Verified {
  readonly valid: true;
  readonly approval: SignedApprovalV2;
  /** Det forbruket binder seg til (godkjennerens epoke og nøkkelavtrykk slik verifikatoren leste dem). */
  readonly approver_epoch: number;
  readonly approver_key_fingerprint: string | null;
}

export type ApprovalV2Check = ApprovalV2Verified | { readonly valid: false; readonly code: ApprovalV2DenialCode };

const fail = (code: ApprovalV2DenialCode): ApprovalV2Check => ({ valid: false, code });

const TRUST_DENIAL: Readonly<Record<string, ApprovalV2DenialCode>> = Object.freeze({
  device_trust_limited: "approver_device_limited",
  device_trust_revoked: "approver_device_revoked",
  device_posture_missing: "approver_device_posture_missing",
  device_posture_stale: "approver_device_posture_stale"
});

function membershipDenial(facts: ApproverFacts["membership"]): ApprovalV2DenialCode | null {
  if (!facts.exists || facts.status === null) return "approver_membership_missing";
  const usability = membershipUsabilityFromWindow(facts.status, facts.started === true, facts.not_expired === true);
  if (!usability.usable) {
    if (usability.detail === "membership_not_started") return "approver_membership_not_started";
    if (usability.detail === "membership_expired") return "approver_membership_expired";
    return "approver_membership_not_active";
  }
  if (facts.lifecycle_state !== null && !orgLifecycleCapabilities(facts.lifecycle_state).sessions_allowed) return "approver_org_not_active";
  if (facts.epoch === null || !Number.isSafeInteger(facts.epoch) || facts.epoch < 1) return "approver_membership_missing";
  return null;
}

/** `request_digest` for forespørselen (T1-digesten). En forespørsel som ikke er ren JSON har ingen digest: godkjenningen kan aldri matche den. */
function expectedDigest(expected: ApprovalV2Expected): string | null {
  try {
    return requestDigest({
      tool_id: expected.tool_id, action: expected.action, parameters: expected.parameters, tenant_id: expected.tenant_id, person_id: expected.person_id,
      ...(expected.exclude_parameters !== undefined ? { exclude_parameters: expected.exclude_parameters } : {})
    });
  } catch {
    return null;
  }
}

/** Én av de tre bindingsverdiene: forventet (fra parametrene) mot påstått (signert). */
function bindingDenial<T>(expected: T | null, claimed: T | null, mismatch: ApprovalV2DenialCode): ApprovalV2DenialCode | null {
  if (expected !== null && claimed === null) return "binding_missing";
  if (expected === null && claimed !== null) return "binding_not_applicable";
  if (expected !== null && claimed !== null && expected !== claimed) return mismatch;
  return null;
}

export async function verifyApprovalV2(approvalInput: unknown, expected: ApprovalV2Expected, deps: ApprovalV2VerifyDeps, now: Date): Promise<ApprovalV2Check> {
  // 1. Struktur og versjon.
  const parsed = SignedApprovalV2Schema.safeParse(approvalInput);
  if (!parsed.success) return fail("malformed_approval_v2");
  const approval = parsed.data;
  const nowMs = now.getTime();

  // 2. Enhet: registrert I FORESPØRSELENS tenant og eid av godkjenneren.
  const facts = await deps.registry.approverFactsFor(approval.approving_device_id, expected.tenant_id);
  if (facts === undefined) return fail("unknown_device");
  if (facts.device_tenant_id !== expected.tenant_id) return fail("device_tenant_mismatch");
  if (facts.device_person_id !== approval.approver_person_id) return fail("approver_mismatch");

  // 3. Enhetens trust-state mot klasse D (MC-4a-tabellen): signering er en `signed` handling = klasse D. Manglende fakta er `revoked`.
  const trust = evaluateGrantTrust(facts.trust ?? { state: "revoked", device_kind_source: null, evidence: [] }, "signed", nowMs, deps.trustPolicy ?? DEFAULT_DEVICE_TRUST_POLICY);
  if (!trust.allowed) {
    const reason = trust.evaluation.reason;
    return fail((isDeviceTrustDenialReason(reason) ? TRUST_DENIAL[reason] : undefined) ?? "approver_device_revoked");
  }

  // 4. Medlemskap i tenanten (status, vindu, organisasjon, epoke).
  const memberDenied = membershipDenial(facts.membership);
  if (memberDenied !== null) return fail(memberDenied);
  const epoch = facts.membership.epoch as number;

  // 5. Rolle og beløpsgrense mot policyen (beløpet kommer fra den FORVENTEDE bindingen).
  let limits: MembershipLimits | null = null;
  let limitsInvalid = false;
  const rawLimits = facts.membership.limits;
  if (rawLimits !== null && rawLimits !== undefined) {
    const parsedLimits = parseMembershipLimits(rawLimits);
    if (parsedLimits.ok) limits = parsedLimits.limits.approval_limit_minor === undefined ? null : parsedLimits.limits;
    else limitsInvalid = true;
  }
  const authority = resolveApprover({ policy: expected.policy, roles: facts.membership.roles, limits, binding: expected.binding, pc1: expected.pc1 });
  if (!authority.ok) return fail(authority.code);
  // En ugyldig `limits` er fail closed for beløp (aldri «ingen grense»).
  if (limitsInvalid && expected.binding !== null && expected.binding.amount !== null) return fail("approver_limit_missing");

  // 6. Signatur (Ed25519 over de domeneseparerte v2-bytene).
  let signatureOk = false;
  if (facts.key !== null) {
    try {
      signatureOk = verify(null, approvalV2SigningBytes(approvalV2PayloadOf(approval)), facts.key, Buffer.from(approval.signature, "base64"));
    } catch {
      signatureOk = false;
    }
  }
  if (!signatureOk) return fail("invalid_signature");

  // 7. Binding: godkjenningen gjelder EKSAKT denne handlingen under DENNE policyen.
  if (approval.tenant_id !== expected.tenant_id) return fail("tenant_mismatch");
  if (approval.person_id !== expected.person_id) return fail("person_mismatch");
  if (approval.tool_id !== expected.tool_id) return fail("tool_mismatch");
  if (approval.action !== expected.action) return fail("action_mismatch");
  let parametersHash: string;
  try {
    parametersHash = hashApprovalParameters(expected.parameters as Record<string, JsonValue>);
  } catch {
    return fail("parameters_mismatch");
  }
  if (approval.parameters_hash !== parametersHash) return fail("parameters_mismatch");
  const digest = expectedDigest(expected);
  if (digest === null || approval.request_digest !== digest) return fail("request_digest_mismatch");
  if (approval.policy_version !== expected.policy_version) return fail("policy_version_mismatch");
  const amountDenied = bindingDenial(expected.binding?.amount ?? null, approval.amount, "amount_mismatch");
  if (amountDenied !== null) return fail(amountDenied);
  const currencyDenied = bindingDenial(expected.binding?.currency ?? null, approval.currency, "currency_mismatch");
  if (currencyDenied !== null) return fail(currencyDenied);
  const targetDenied = bindingDenial(expected.binding?.target ?? null, approval.target, "target_mismatch");
  if (targetDenied !== null) return fail(targetDenied);

  // 8. Tid: utstedt (ikke i fremtiden), levetidstak (policyens og kontraktens) og utløp.
  const issuedAt = new Date(approval.issued_at).getTime();
  const expiresAt = new Date(approval.expires_at).getTime();
  if (issuedAt > nowMs + APPROVAL_MAX_CLOCK_SKEW_MS) return fail("issued_in_future");
  const ttlCap = Math.min(APPROVAL_MAX_TTL_MS, authority.max_ttl_ms);
  if (expiresAt - issuedAt > ttlCap || expiresAt <= issuedAt) return fail("ttl_exceeded");
  if (expiresAt <= nowMs) return fail("expired");

  // 9. Distinct-device: påkrevd av policyen (beløp/PC-1/alltid), og et framlagt bevis MÅ verifiseres når en kilde finnes.
  const evidence = approval.second_device_evidence;
  if (authority.distinct_device_required) {
    if (evidence === null) return fail("second_device_required");
    if (evidence.device_id === approval.approving_device_id) return fail("second_device_invalid");
    if (deps.secondDevice === undefined) return fail("second_device_unavailable");
  }
  if (evidence !== null && deps.secondDevice !== undefined) {
    if (evidence.device_id === approval.approving_device_id) return fail("second_device_invalid");
    let verdict: Awaited<ReturnType<SecondDeviceEvidenceVerifier["verify"]>>;
    try {
      verdict = await deps.secondDevice.verify({
        tenant_id: expected.tenant_id, primary_device_id: approval.approving_device_id, approver_person_id: approval.approver_person_id, evidence,
        signing_bytes: approvalV2SecondDeviceBytes(approvalV2PayloadOf(approval))
      });
    } catch {
      return fail("second_device_invalid");
    }
    if (!verdict.ok) return fail("second_device_invalid");
  }

  return { valid: true, approval, approver_epoch: epoch, approver_key_fingerprint: facts.key_fingerprint };
}
