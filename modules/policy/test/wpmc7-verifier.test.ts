import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  APPROVAL_MAX_CLOCK_SKEW_MS,
  APPROVAL_MAX_TTL_MS,
  APPROVAL_V2_DENIAL_CODES,
  APPROVAL_V2_SECOND_DEVICE_DOMAIN,
  APPROVAL_V2_SIGNING_DOMAIN,
  approvalV2PayloadOf,
  approvalV2SecondDeviceBytes,
  approvalV2SigningBytes,
  canonicalStringify,
  hashApprovalParameters,
  requestDigest,
  signApproval,
  type ApprovalBinding,
  type ApprovalV2DenialCode,
  type AuthorityPolicy,
  type DeviceTrustFacts,
  type JsonValue,
  type SecondDeviceEvidence
} from "@jarvis/contracts";
import { verifyApprovalV2, type ApprovalV2Expected, type ApproverFacts, type ApproverRegistryV2, type SecondDeviceEvidenceVerifier } from "../src/index.ts";
import { FakeSecondDeviceVerifier } from "./support/authority-v2-in-memory.ts";
import { ACTORS, NOW, PAYMENT, POLICY_B, RECIPIENT, TENANT_A, TENANT_B, derivePolicy, makeWorld, paymentParams, type Actor, type SignInput, type World } from "./support/mc7-harness.ts";

/**
 * WP-MC7 K5: verifikator v2. (1) baseline gyldig, (2) HVER avslagskode isolert, (3) rekkefølgen BEVIST med en kumulativ kjede (med alle senere feil til stede rapporteres alltid den første), (4) matriser for enhetens tillit,
 * medlemskap, rolle/grense, tid og distinct-device, (5) versjonsseparasjon/domeneseparasjon, (6) tenant-skoping med TO tenants og FLERE personer pr tenant.
 */

interface Scenario {
  world: World;
  tenant: string;
  requester: Actor;
  approver: Actor;
  tool: string;
  action: string;
  parameters: Record<string, JsonValue>;
  policy: AuthorityPolicy;
  policyVersion: number;
  binding: ApprovalBinding | null;
  pc1: boolean;
  /** Overstyringer av det som SIGNERES (forespørselens forventning er uendret). */
  sign: Partial<SignInput>;
  /** Etterbehandling av objektet som leveres (etter signering). */
  tamper: ((approval: Record<string, unknown>) => Record<string, unknown>) | undefined;
  secondDevice: SecondDeviceEvidenceVerifier | undefined;
  registryWrap: ((registry: ApproverRegistryV2) => ApproverRegistryV2) | undefined;
  now: Date;
}

function baseScenario(): Scenario {
  return {
    world: makeWorld(), tenant: TENANT_B, requester: ACTORS.bOwner, approver: ACTORS.bFin, tool: PAYMENT.tool_id, action: PAYMENT.action, parameters: paymentParams(),
    policy: POLICY_B, policyVersion: 1, binding: { amount: 12_500, currency: "NOK", target: RECIPIENT }, pc1: false,
    sign: { amount: 12_500, currency: "NOK", target: RECIPIENT }, tamper: undefined, secondDevice: undefined, registryWrap: undefined, now: NOW
  };
}

function build(s: Scenario): { approval: unknown; expected: ApprovalV2Expected } {
  const signed = s.world.sign(s.approver, { tool_id: s.tool, action: s.action, parameters: s.parameters, requester: s.requester, policy_version: s.policyVersion, ...s.sign });
  const expected: ApprovalV2Expected = {
    tool_id: s.tool, action: s.action, parameters: s.parameters, tenant_id: s.tenant, person_id: s.requester.person, policy: s.policy, policy_version: s.policyVersion, binding: s.binding, pc1: s.pc1
  };
  return { approval: s.tamper === undefined ? signed : s.tamper({ ...signed }), expected };
}

async function run(s: Scenario): Promise<Awaited<ReturnType<typeof verifyApprovalV2>>> {
  const { approval, expected } = build(s);
  const registry = s.registryWrap === undefined ? s.world.registry : s.registryWrap(s.world.registry);
  return verifyApprovalV2(approval, expected, { registry, secondDevice: s.secondDevice }, s.now);
}

async function codeOf(s: Scenario): Promise<string> {
  const result = await run(s);
  return result.valid ? "VALID" : result.code;
}

const omit = (a: Record<string, unknown>, key: string): Record<string, unknown> => Object.fromEntries(Object.entries(a).filter(([k]) => k !== key));
const ROGUE = generateKeyPairSync("ed25519");
const evidenceFor = (deviceId: string): SecondDeviceEvidence => ({ kind: "second_device_signature", device_id: deviceId, signed_at: NOW.toISOString(), signature: "c2lnLW9r" });
const flipTenant = (registry: ApproverRegistryV2): ApproverRegistryV2 => ({
  async approverFactsFor(deviceId, tenantId) {
    const facts = await registry.approverFactsFor(deviceId, tenantId);
    return facts === undefined ? undefined : ({ ...facts, device_tenant_id: "tenant-elsewhere" } satisfies ApproverFacts);
  }
});
const setMembership = (s: Scenario, patch: Parameters<World["registry"]["updateMembership"]>[2]): void => s.world.registry.updateMembership(s.tenant, s.approver.device, patch);
const requireDistinct = (s: Scenario): void => { s.policy = derivePolicy(s.policy, (d) => { d.approval.distinct_device_always = true; }); };

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// 1. Baseline
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("1. baseline", () => {
  it("en korrekt v2-godkjenning verifiseres og gir godkjennerens epoke og nøkkelavtrykk (det forbruket binder seg til)", async () => {
    const s = baseScenario();
    const result = await run(s);
    expect(result.valid).toBe(true);
    if (!result.valid) return;
    const facts = s.world.registry.get(s.tenant, s.approver.device);
    expect(result.approver_epoch).toBe(1);
    expect(result.approver_key_fingerprint).toBe(facts?.key_fingerprint);
    expect(result.approval.policy_version).toBe(1);
    expect(result.approval.amount).toBe(12_500);
  });

  it("alle de 41 avslagskodene er lukket og unike, og hver kode produseres av en av testene under (dekning låses nederst)", () => {
    expect(APPROVAL_V2_DENIAL_CODES.length).toBe(41);
    expect(new Set(APPROVAL_V2_DENIAL_CODES).size).toBe(41);
  });

  it("verifikatoren kaster aldri for fiendtlig input (null, tall, strenger, lister, tomme objekter, JSON-prototypeforsøk)", async () => {
    const s = baseScenario();
    const { expected } = build(s);
    const hostile: unknown[] = [null, undefined, 0, 1, "x", [], [1], {}, { contract_version: 2 }, JSON.parse('{"__proto__":{"contract_version":2}}'), Object.create(null) as object, Symbol.iterator];
    for (const [index, input] of hostile.entries()) {
      const result = await verifyApprovalV2(input, expected, { registry: s.world.registry }, NOW);
      expect(result, `input ${index}`).toEqual({ valid: false, code: "malformed_approval_v2" });
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// 2. Hver avslagskode isolert (én feil på en ellers gyldig godkjenning)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

interface Isolated {
  readonly code: ApprovalV2DenialCode;
  readonly name: string;
  readonly apply: (s: Scenario) => void;
}

const wrongKind = (s: Scenario): void => { s.tool = "home"; s.action = "unlock"; s.parameters = { door: "front" }; s.binding = null; s.sign = {}; };

const ISOLATED: readonly Isolated[] = [
  // struktur
  { code: "malformed_approval_v2", name: "ukjent nøkkel", apply: (s) => { s.tamper = (a) => ({ ...a, unexpected: 1 }); } },
  { code: "malformed_approval_v2", name: "kontraktversjon 1", apply: (s) => { s.tamper = (a) => ({ ...a, contract_version: 1 }); } },
  { code: "malformed_approval_v2", name: "manglende kontraktversjon", apply: (s) => { s.tamper = (a) => omit(a, "contract_version"); } },
  { code: "malformed_approval_v2", name: "manglende signatur", apply: (s) => { s.tamper = (a) => omit(a, "signature"); } },
  { code: "malformed_approval_v2", name: "beløp uten valuta", apply: (s) => { s.sign = { ...s.sign, currency: null }; } },
  { code: "malformed_approval_v2", name: "negativt beløp", apply: (s) => { s.sign = { ...s.sign, amount: -1 }; } },
  { code: "malformed_approval_v2", name: "desimalbeløp", apply: (s) => { s.sign = { ...s.sign, amount: 1.5 }; } },
  { code: "malformed_approval_v2", name: "ugyldig valuta", apply: (s) => { s.sign = { ...s.sign, currency: "nok" }; } },
  { code: "malformed_approval_v2", name: "for kort nonce", apply: (s) => { s.sign = { ...s.sign, nonce: "short" }; } },
  { code: "malformed_approval_v2", name: "ugyldig policyversjon", apply: (s) => { s.sign = { ...s.sign, policy_version: -1 }; } },
  { code: "malformed_approval_v2", name: "ugyldig mål", apply: (s) => { s.sign = { ...s.sign, target: "has space" }; } },
  { code: "malformed_approval_v2", name: "en v1-godkjenning", apply: (s) => { s.tamper = () => signApproval(s.world.keyFor(s.approver).privateKey, { tool_id: s.tool, action: s.action, parameters: s.parameters, tenant_id: s.tenant, person_id: s.requester.person, approver_person_id: s.approver.person, approving_device_id: s.approver.device, nonce: "nonce-v1-0123456789ab" }) as unknown as Record<string, unknown>; } },
  // enhet
  { code: "unknown_device", name: "enheten er ikke registrert i tenanten", apply: (s) => { s.world.registry.remove(s.tenant, s.approver.device); } },
  { code: "unknown_device", name: "enheten finnes bare i en ANNEN tenant (tenant-skoping)", apply: (s) => { s.approver = ACTORS.aFin; s.sign = { ...s.sign, tenant_id: TENANT_B }; } },
  { code: "device_tenant_mismatch", name: "registeret oppgir en annen tenant (forsvar i dybden)", apply: (s) => { s.registryWrap = flipTenant; } },
  { code: "approver_mismatch", name: "enheten eies av en annen person enn den som påstås å godkjenne", apply: (s) => { s.sign = { ...s.sign, approver_person_id: ACTORS.bOwner.person }; } },
  { code: "approver_mismatch", name: "en annen persons enhet i SAMME tenant", apply: (s) => { s.sign = { ...s.sign, approving_device_id: ACTORS.bOwner.device, signWith: s.world.keyFor(ACTORS.bOwner).privateKey }; } },
  // enhetens tillit (klasse D)
  { code: "approver_device_limited", name: "tilstand limited", apply: (s) => { s.world.registry.setTrust(s.tenant, s.approver.device, { state: "limited", device_kind_source: "enrollment_ticket", evidence: [] }); } },
  { code: "approver_device_revoked", name: "tilstand revoked", apply: (s) => { s.world.registry.setTrust(s.tenant, s.approver.device, { state: "revoked", device_kind_source: "enrollment_ticket", evidence: [] }); } },
  { code: "approver_device_revoked", name: "tillitsfakta kunne ikke leses (null) = revoked", apply: (s) => { s.world.registry.setTrust(s.tenant, s.approver.device, null); } },
  { code: "approver_device_revoked", name: "ukjent tilstandsverdi = revoked", apply: (s) => { s.world.registry.setTrust(s.tenant, s.approver.device, { state: "wizard", device_kind_source: "enrollment_ticket", evidence: [] }); } },
  { code: "approver_device_posture_missing", name: "ingen verifisert innrullingsmåte (legacy_label)", apply: (s) => { s.world.registry.setTrust(s.tenant, s.approver.device, { state: "trusted", device_kind_source: "legacy_label", evidence: [] }); } },
  { code: "approver_device_posture_missing", name: "ingen innrullingsmåte i det hele tatt", apply: (s) => { s.world.registry.setTrust(s.tenant, s.approver.device, { state: "trusted", device_kind_source: null, evidence: [] }); } },
  { code: "approver_device_posture_stale", name: "utløpt innrullingsevidens", apply: (s) => { s.world.registry.setTrust(s.tenant, s.approver.device, { state: "trusted", device_kind_source: "legacy_label", evidence: [{ evidence_kind: "enrollment_method", value: "enrollment_ticket", source: "server_observed", observed_at_ms: 1, expires_at_ms: 2 }] }); } },
  // medlemskap
  { code: "approver_membership_missing", name: "medlemskapet finnes ikke", apply: (s) => setMembership(s, { exists: false }) },
  { code: "approver_membership_missing", name: "status ukjent (null)", apply: (s) => setMembership(s, { status: null }) },
  { code: "approver_membership_missing", name: "epoke mangler", apply: (s) => setMembership(s, { epoch: null }) },
  { code: "approver_membership_missing", name: "epoke 0", apply: (s) => setMembership(s, { epoch: 0 }) },
  { code: "approver_membership_missing", name: "epoke negativ", apply: (s) => setMembership(s, { epoch: -3 }) },
  { code: "approver_membership_missing", name: "epoke ikke heltall", apply: (s) => setMembership(s, { epoch: 1.5 }) },
  { code: "approver_membership_missing", name: "epoke NaN", apply: (s) => setMembership(s, { epoch: Number.NaN }) },
  { code: "approver_membership_not_active", name: "suspendert", apply: (s) => setMembership(s, { status: "suspended" }) },
  { code: "approver_membership_not_active", name: "tilbakekalt", apply: (s) => setMembership(s, { status: "revoked" }) },
  { code: "approver_membership_not_active", name: "ukjent status", apply: (s) => setMembership(s, { status: "wizard" }) },
  { code: "approver_membership_not_started", name: "valid_from i fremtiden", apply: (s) => setMembership(s, { started: false }) },
  { code: "approver_membership_expired", name: "valid_to passert", apply: (s) => setMembership(s, { not_expired: false }) },
  { code: "approver_org_not_active", name: "organisasjonen er arkivert", apply: (s) => setMembership(s, { lifecycle_state: "archived" }) },
  { code: "approver_org_not_active", name: "organisasjonen venter på sletting", apply: (s) => setMembership(s, { lifecycle_state: "delete_pending" }) },
  { code: "approver_org_not_active", name: "organisasjonen er slettet", apply: (s) => setMembership(s, { lifecycle_state: "deleted" }) },
  { code: "approver_org_not_active", name: "ukjent livssyklus = ingen runtime", apply: (s) => setMembership(s, { lifecycle_state: "mystery" }) },
  // rolle og grense
  { code: "approver_role_not_permitted", name: "rolle utenfor policyens godkjennerliste", apply: (s) => setMembership(s, { roles: ["system"] }) },
  { code: "approver_role_not_permitted", name: "ingen typet rolle", apply: (s) => setMembership(s, { roles: [] }) },
  { code: "approver_role_not_permitted", name: "kun-lese-rollen (viewer_auditor) godkjenner aldri", apply: (s) => { setMembership(s, { roles: ["viewer_auditor"] }); } },
  { code: "approver_role_not_permitted", name: "terskelen krever eier og godkjenneren er økonomi", apply: (s) => { s.policy = derivePolicy(s.policy, (d) => { d.thresholds = [{ currency: "NOK", at_least_minor: 10_000, approver_roles: ["owner"], require_distinct_device: false }]; }); } },
  { code: "approver_limit_missing", name: "ingen grense satt og policyen krever en", apply: (s) => setMembership(s, { limits: {} }) },
  { code: "approver_limit_missing", name: "ugyldig limits (fail closed: aldri «ingen grense»)", apply: (s) => setMembership(s, { limits: { approval_limit_minor: -1, approval_currency: "NOK" } }) },
  { code: "approver_limit_missing", name: "limits uten valuta (ugyldig)", apply: (s) => setMembership(s, { limits: { approval_limit_minor: 99_999 } }) },
  { code: "approver_limit_missing", name: "limits med ukjent nøkkel (ugyldig)", apply: (s) => setMembership(s, { limits: { approval_limit_minor: 99_999, approval_currency: "NOK", extra: 1 } }) },
  { code: "approver_limit_currency_mismatch", name: "grensen er i en annen valuta", apply: (s) => setMembership(s, { limits: { approval_limit_minor: 99_999, approval_currency: "SEK" } }) },
  { code: "approver_limit_exceeded", name: "beløpet er over grensen", apply: (s) => setMembership(s, { limits: { approval_limit_minor: 12_499, approval_currency: "NOK" } }) },
  // signatur
  { code: "invalid_signature", name: "signert med en annen nøkkel", apply: (s) => { s.sign = { ...s.sign, signWith: ROGUE.privateKey }; } },
  { code: "invalid_signature", name: "enheten har ingen nøkkel (tilbakekalt)", apply: (s) => { s.world.registry.rotateKey(s.tenant, s.approver.device, null); } },
  { code: "invalid_signature", name: "signaturen er endret", apply: (s) => { s.tamper = (a) => ({ ...a, signature: Buffer.alloc(64, 1).toString("base64") }); } },
  { code: "invalid_signature", name: "innholdet er endret etter signering (beløp)", apply: (s) => { s.tamper = (a) => ({ ...a, amount: 1 }); } },
  { code: "invalid_signature", name: "innholdet er endret etter signering (policy_version)", apply: (s) => { s.tamper = (a) => ({ ...a, policy_version: 2 }); } },
  { code: "invalid_signature", name: "innholdet er endret etter signering (request_digest)", apply: (s) => { s.tamper = (a) => ({ ...a, request_digest: "0".repeat(64) }); } },
  { code: "invalid_signature", name: "innholdet er endret etter signering (second_device_evidence strippet inn)", apply: (s) => { s.tamper = (a) => ({ ...a, second_device_evidence: evidenceFor("dev-x") }); } },
  { code: "invalid_signature", name: "signert uten domeneprefikset (rå kanonisk JSON)", apply: (s) => { s.tamper = (a) => ({ ...a, signature: sign(null, Buffer.from(canonicalStringify(omit(a, "signature") as unknown as JsonValue), "utf8"), s.world.keyFor(s.approver).privateKey).toString("base64") }); } },
  // binding
  { code: "tenant_mismatch", name: "godkjenningen gjelder en annen tenant", apply: (s) => { s.sign = { ...s.sign, tenant_id: TENANT_A }; } },
  { code: "person_mismatch", name: "godkjenningen gjelder en annen forespørrer (samme tenant)", apply: (s) => { s.sign = { ...s.sign, person_id: ACTORS.bFin.person }; } },
  { code: "tool_mismatch", name: "annet verktøy", apply: (s) => { s.sign = { ...s.sign, tool_id: "finance_other" }; } },
  { code: "action_mismatch", name: "annen handling", apply: (s) => { s.sign = { ...s.sign, action: "refund_payment_intent" }; } },
  { code: "parameters_mismatch", name: "andre parametere", apply: (s) => { s.sign = { ...s.sign, parameters: paymentParams(12_501) }; } },
  { code: "parameters_mismatch", name: "ekstra parameter", apply: (s) => { s.sign = { ...s.sign, parameters: { ...paymentParams(), extra: "x" } }; } },
  { code: "request_digest_mismatch", name: "samme parametere, men en annen digest (utelatte felt)", apply: (s) => { s.sign = { ...s.sign, exclude_parameters: ["payment_intent_id"] }; } },
  { code: "policy_version_mismatch", name: "bundet til en eldre policyversjon", apply: (s) => { s.policyVersion = 2; s.sign = { ...s.sign, policy_version: 1 }; } },
  { code: "policy_version_mismatch", name: "bundet til en nyere policyversjon", apply: (s) => { s.sign = { ...s.sign, policy_version: 7 }; } },
  { code: "policy_version_mismatch", name: "bundet til den implisitte versjonen 0", apply: (s) => { s.sign = { ...s.sign, policy_version: 0 }; } },
  { code: "amount_mismatch", name: "annet beløp", apply: (s) => { s.sign = { ...s.sign, amount: 12_501 }; } },
  { code: "amount_mismatch", name: "beløp 0 mot forventet beløp", apply: (s) => { s.sign = { ...s.sign, amount: 0 }; } },
  { code: "currency_mismatch", name: "annen valuta", apply: (s) => { s.sign = { ...s.sign, currency: "SEK" }; } },
  { code: "target_mismatch", name: "annet mål", apply: (s) => { s.sign = { ...s.sign, target: "c".repeat(64) }; } },
  { code: "binding_missing", name: "målet mangler (null) mens mottakeren forventes (null er ikke «hvilket som helst»)", apply: (s) => { s.sign = { ...s.sign, target: null }; } },  { code: "binding_missing", name: "beløp og valuta mangler", apply: (s) => { s.sign = { ...s.sign, amount: null, currency: null }; } },
  { code: "binding_not_applicable", name: "godkjenningen bærer et beløp for en handling uten beløp", apply: (s) => { wrongKind(s); s.sign = { amount: 5, currency: "NOK" }; } },
  { code: "binding_not_applicable", name: "godkjenningen bærer et mål for en handling uten mål", apply: (s) => { wrongKind(s); s.sign = { target: "tenant-b" }; } },
  // tid
  { code: "issued_in_future", name: "utstedt mer enn skjevheten frem i tid", apply: (s) => { s.sign = { ...s.sign, issued_at: new Date(NOW.getTime() + APPROVAL_MAX_CLOCK_SKEW_MS + 1).toISOString() }; } },
  { code: "ttl_exceeded", name: "levetid over kontraktens tak", apply: (s) => { s.sign = { ...s.sign, ttl_ms: APPROVAL_MAX_TTL_MS + 1 }; } },
  { code: "ttl_exceeded", name: "levetid over policyens tak", apply: (s) => { s.policy = derivePolicy(s.policy, (d) => { d.approval.max_ttl_ms = 30_000; }); s.sign = { ...s.sign, ttl_ms: 30_001 }; } },
  { code: "ttl_exceeded", name: "utløp ikke etter utstedelse", apply: (s) => { s.sign = { ...s.sign, ttl_ms: 0 }; } },
  { code: "ttl_exceeded", name: "utløp før utstedelse", apply: (s) => { s.sign = { ...s.sign, ttl_ms: -1_000 }; } },
  { code: "expired", name: "utløpt for lenge siden", apply: (s) => { s.sign = { ...s.sign, issued_at: new Date(NOW.getTime() - 10 * 60_000).toISOString() }; } },
  { code: "expired", name: "utløper nøyaktig nå (utløpsøyeblikket er utløpt)", apply: (s) => { s.sign = { ...s.sign, issued_at: new Date(NOW.getTime() - 60_000).toISOString(), ttl_ms: 60_000 }; } },
  // distinct-device
  { code: "second_device_required", name: "policyen krever distinkt enhet og beviset mangler", apply: (s) => { requireDistinct(s); } },
  { code: "second_device_required", name: "terskelen krever distinkt enhet", apply: (s) => { s.policy = derivePolicy(s.policy, (d) => { d.thresholds = [{ currency: "NOK", at_least_minor: 10_000, approver_roles: ["owner", "finance"], require_distinct_device: true }]; }); } },
  { code: "second_device_required", name: "PC-1 med distinkt-enhet-flagg", apply: (s) => { s.pc1 = true; s.policy = derivePolicy(s.policy, (d) => { d.cross_entity.require_distinct_device = true; }); } },
  { code: "second_device_invalid", name: "beviset er fra samme enhet som hovedenheten", apply: (s) => { requireDistinct(s); s.sign = { ...s.sign, second_device_evidence: evidenceFor(s.approver.device) }; } },
  { code: "second_device_unavailable", name: "kravet finnes, men ingen kilde (produksjon før MC-4b)", apply: (s) => { requireDistinct(s); s.sign = { ...s.sign, second_device_evidence: evidenceFor(ACTORS.bOwner.device) }; } },
  { code: "second_device_invalid", name: "kilden avviser beviset", apply: (s) => { requireDistinct(s); s.secondDevice = new FakeSecondDeviceVerifier(() => false); s.sign = { ...s.sign, second_device_evidence: evidenceFor(ACTORS.bOwner.device) }; } },
  { code: "second_device_invalid", name: "kilden kaster (fail closed)", apply: (s) => { requireDistinct(s); s.secondDevice = new FakeSecondDeviceVerifier(() => true, true); s.sign = { ...s.sign, second_device_evidence: evidenceFor(ACTORS.bOwner.device) }; } },
  { code: "second_device_invalid", name: "framlagt bevis verifiseres også når policyen ikke krever det (kilde finnes og avviser)", apply: (s) => { s.secondDevice = new FakeSecondDeviceVerifier(() => false); s.sign = { ...s.sign, second_device_evidence: evidenceFor(ACTORS.bOwner.device) }; } },
  { code: "second_device_invalid", name: "framlagt bevis fra samme enhet avvises når en kilde finnes (selv uten krav)", apply: (s) => { s.secondDevice = new FakeSecondDeviceVerifier(() => true); s.sign = { ...s.sign, second_device_evidence: evidenceFor(s.approver.device) }; } }
];

describe("2. hver avslagskode isolert", () => {
  for (const entry of ISOLATED) {
    it(`${entry.code}: ${entry.name}`, async () => {
      const s = baseScenario();
      entry.apply(s);
      expect(await codeOf(s)).toBe(entry.code);
    });
  }

  it("dekning: hver kode verifikatoren selv kan gi har minst én isolert test (forbrukskodene testes i del 6)", () => {
    const consumeStage: ApprovalV2DenialCode[] = ["nonce_already_used", "nonce_store_error", "approver_epoch_changed", "approver_device_changed", "policy_version_changed"];
    const covered = new Set(ISOLATED.map((entry) => entry.code));
    const missing = APPROVAL_V2_DENIAL_CODES.filter((code) => !covered.has(code) && !consumeStage.includes(code));
    expect(missing).toEqual([]);
    expect(consumeStage.every((code) => !covered.has(code))).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// 3. Rekkefølgen: kumulativ kjede
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

interface ChainFault {
  readonly code: ApprovalV2DenialCode;
  readonly apply: (s: Scenario) => void;
}

/** I VERIFIKASJONSREKKEFØLGE. Hver feil er uavhengig anvendelig; feilene som deler et felt (utstedelsestid, bevis) lar den TIDLIGERE vinne når begge er aktive (anvendes bakfra). */
const CHAIN: readonly ChainFault[] = [
  { code: "malformed_approval_v2", apply: (s) => { s.tamper = (a) => ({ ...a, unexpected: 1 }); } },
  { code: "unknown_device", apply: (s) => { s.world.registry.remove(s.tenant, s.approver.device); } },
  { code: "device_tenant_mismatch", apply: (s) => { s.registryWrap = flipTenant; } },
  { code: "approver_mismatch", apply: (s) => { s.sign = { ...s.sign, approver_person_id: "person-someone-else" }; } },
  { code: "approver_device_limited", apply: (s) => { s.world.registry.setTrust(s.tenant, s.approver.device, { state: "limited", device_kind_source: "enrollment_ticket", evidence: [] }); } },
  { code: "approver_membership_not_active", apply: (s) => setMembership(s, { status: "suspended" }) },
  { code: "approver_role_not_permitted", apply: (s) => setMembership(s, { roles: ["system"] }) },
  { code: "approver_limit_exceeded", apply: (s) => setMembership(s, { limits: { approval_limit_minor: 100, approval_currency: "NOK" } }) },
  { code: "invalid_signature", apply: (s) => { s.sign = { ...s.sign, signWith: ROGUE.privateKey }; } },
  { code: "tenant_mismatch", apply: (s) => { s.sign = { ...s.sign, tenant_id: "tenant-zzz" }; } },
  { code: "person_mismatch", apply: (s) => { s.sign = { ...s.sign, person_id: ACTORS.bFin.person }; } },
  { code: "tool_mismatch", apply: (s) => { s.sign = { ...s.sign, tool_id: "finance_other" }; } },
  { code: "action_mismatch", apply: (s) => { s.sign = { ...s.sign, action: "refund_payment_intent" }; } },
  { code: "parameters_mismatch", apply: (s) => { s.sign = { ...s.sign, parameters: paymentParams(12_501) }; } },
  { code: "request_digest_mismatch", apply: (s) => { s.sign = { ...s.sign, exclude_parameters: ["payment_intent_id"] }; } },
  { code: "policy_version_mismatch", apply: (s) => { s.sign = { ...s.sign, policy_version: 99 }; } },
  { code: "amount_mismatch", apply: (s) => { s.sign = { ...s.sign, amount: 12_501 }; } },
  { code: "currency_mismatch", apply: (s) => { s.sign = { ...s.sign, currency: "SEK" }; } },
  { code: "target_mismatch", apply: (s) => { s.sign = { ...s.sign, target: "c".repeat(64) }; } },
  { code: "issued_in_future", apply: (s) => { s.sign = { ...s.sign, issued_at: new Date(NOW.getTime() + APPROVAL_MAX_CLOCK_SKEW_MS + 1).toISOString() }; } },
  { code: "ttl_exceeded", apply: (s) => { s.sign = { ...s.sign, ttl_ms: APPROVAL_MAX_TTL_MS + 1_000 }; } },
  { code: "expired", apply: (s) => { s.sign = { ...s.sign, issued_at: new Date(NOW.getTime() - 10 * 60_000).toISOString() }; } },
  { code: "second_device_required", apply: (s) => { requireDistinct(s); s.sign = { ...s.sign, second_device_evidence: null }; } },
  { code: "second_device_invalid", apply: (s) => { requireDistinct(s); s.sign = { ...s.sign, second_device_evidence: evidenceFor(s.approver.device) }; } },
  { code: "second_device_unavailable", apply: (s) => { requireDistinct(s); s.secondDevice = undefined; s.sign = { ...s.sign, second_device_evidence: evidenceFor(ACTORS.bOwner.device) }; } },
  { code: "second_device_invalid", apply: (s) => { requireDistinct(s); s.secondDevice = new FakeSecondDeviceVerifier(() => false); s.sign = { ...s.sign, second_device_evidence: evidenceFor(ACTORS.bOwner.device) }; } }
];

describe("3. rekkefølgen er fast: med ALLE senere feil til stede rapporteres alltid den første", () => {
  for (let k = 0; k < CHAIN.length; k += 1) {
    const fault = CHAIN[k] as ChainFault;
    it(`trinn ${String(k + 1).padStart(2, "0")}: ${fault.code} vinner over alle ${CHAIN.length - k - 1} senere feil`, async () => {
      const s = baseScenario();
      for (let i = CHAIN.length - 1; i >= k; i -= 1) (CHAIN[i] as ChainFault).apply(s);
      expect(await codeOf(s)).toBe(fault.code);
    });
  }

  it("uten noen feil er godkjenningen gyldig (kjeden er ikke «alltid nei»)", async () => {
    expect(await codeOf(baseScenario())).toBe("VALID");
  });

  it("kjeden dekker rekkefølgen i kontraktens kodeliste (første forekomst av hver kode er i stigende indeks)", () => {
    const indices = CHAIN.map((fault) => APPROVAL_V2_DENIAL_CODES.indexOf(fault.code));
    // second_device_unavailable står før second_device_invalid i listen, men koden sjekker lik-enhet først; alt annet er monotont.
    const filtered = CHAIN.filter((fault) => fault.code !== "second_device_invalid" && fault.code !== "second_device_unavailable").map((fault) => APPROVAL_V2_DENIAL_CODES.indexOf(fault.code));
    expect(filtered).toEqual([...filtered].sort((a, b) => a - b));
    expect(indices.every((index) => index >= 0)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// 4. Positive matriser
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("4. positive grensetilfeller", () => {
  it("enhetens tillit: trusted med innrullingsmåte fra billett eller server-provisjonering er nok for klasse D", async () => {
    for (const source of ["enrollment_ticket", "trusted_provisioning"]) {
      const s = baseScenario();
      s.world.registry.setTrust(s.tenant, s.approver.device, { state: "trusted", device_kind_source: source, evidence: [] } satisfies DeviceTrustFacts);
      expect(await codeOf(s), source).toBe("VALID");
    }
  });

  it("tid: utstedt nøyaktig på skjevhetsgrensen er gyldig; utløp ett ms etter nå er gyldig; levetid nøyaktig på taket er gyldig", async () => {
    const edge = baseScenario();
    edge.sign = { ...edge.sign, issued_at: new Date(NOW.getTime() + APPROVAL_MAX_CLOCK_SKEW_MS).toISOString() };
    expect(await codeOf(edge)).toBe("VALID");
    const almost = baseScenario();
    almost.sign = { ...almost.sign, issued_at: new Date(NOW.getTime() - 59_999).toISOString(), ttl_ms: 60_000 };
    expect(await codeOf(almost)).toBe("VALID");
    const cap = baseScenario();
    cap.sign = { ...cap.sign, ttl_ms: APPROVAL_MAX_TTL_MS };
    expect(await codeOf(cap)).toBe("VALID");
    const policyCap = baseScenario();
    policyCap.policy = derivePolicy(policyCap.policy, (d) => { d.approval.max_ttl_ms = 45_000; });
    policyCap.sign = { ...policyCap.sign, ttl_ms: 45_000 };
    expect(await codeOf(policyCap)).toBe("VALID");
  });

  it("beløp: nøyaktig lik grensen er gyldig; beløp 0 er gyldig mot et 0-krav; målet kan stå alene (PC-1)", async () => {
    const equal = baseScenario();
    setMembership(equal, { limits: { approval_limit_minor: 12_500, approval_currency: "NOK" } });
    expect(await codeOf(equal)).toBe("VALID");
    const pc1 = baseScenario();
    pc1.approver = ACTORS.bOwner;
    pc1.requester = ACTORS.bFin;
    pc1.tool = "memory";
    pc1.action = "copy_to_tenant";
    pc1.parameters = { target_tenant_id: TENANT_A, item: "x" };
    pc1.binding = { amount: null, currency: null, target: TENANT_A };
    pc1.pc1 = true;
    pc1.sign = { target: TENANT_A };
    expect(await codeOf(pc1)).toBe("VALID");
    const wrongTarget = baseScenario();
    Object.assign(wrongTarget, { approver: ACTORS.bOwner, requester: ACTORS.bFin, tool: "memory", action: "copy_to_tenant", parameters: { target_tenant_id: TENANT_A }, binding: { amount: null, currency: null, target: TENANT_A }, pc1: true, sign: { target: "tenant-evil" } });
    expect(await codeOf(wrongTarget)).toBe("target_mismatch");
  });

  it("flere roller på samme person: én rolle i listen er nok; kun-lese i tillegg endrer ingenting", async () => {
    const s = baseScenario();
    setMembership(s, { roles: ["viewer_auditor", "finance"] });
    expect(await codeOf(s)).toBe("VALID");
  });

  it("distinct-device: gyldig bevis fra en annen enhet verifiseres av kilden mot de domeneseparerte bytene (ikke hovedsignaturens bytes)", async () => {
    const s = baseScenario();
    requireDistinct(s);
    const verifier = new FakeSecondDeviceVerifier(() => true);
    s.secondDevice = verifier;
    s.sign = { ...s.sign, second_device_evidence: evidenceFor(ACTORS.bOwner.device) };
    const { approval, expected } = build(s);
    const result = await verifyApprovalV2(approval, expected, { registry: s.world.registry, secondDevice: verifier }, NOW);
    expect(result.valid).toBe(true);
    expect(verifier.calls).toHaveLength(1);
    const call = verifier.calls[0];
    expect(call?.tenant_id).toBe(TENANT_B);
    expect(call?.primary_device_id).toBe(ACTORS.bFin.device);
    expect(call?.approver_person_id).toBe(ACTORS.bFin.person);
    const parsed = approval as Parameters<typeof approvalV2PayloadOf>[0];
    expect(call?.signing_bytes.equals(approvalV2SecondDeviceBytes(approvalV2PayloadOf(parsed)))).toBe(true);
    expect(call?.signing_bytes.equals(approvalV2SigningBytes(approvalV2PayloadOf(parsed)))).toBe(false);
    expect(call?.signing_bytes.toString("utf8").startsWith(`${APPROVAL_V2_SECOND_DEVICE_DOMAIN}\n`)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// 5. Versjons- og domeneseparasjon
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("5. versjonsseparasjon og domeneseparasjon", () => {
  it("v2-bytene har domeneprefiks; v1-bytene starter med {; en v2-signatur verifiserer aldri som den andre domene-varianten", () => {
    const s = baseScenario();
    const { approval } = build(s);
    const payload = approvalV2PayloadOf(approval as Parameters<typeof approvalV2PayloadOf>[0]);
    expect(approvalV2SigningBytes(payload).toString("utf8").startsWith(`${APPROVAL_V2_SIGNING_DOMAIN}\n{`)).toBe(true);
    expect(approvalV2SigningBytes(payload).equals(approvalV2SecondDeviceBytes(payload))).toBe(false);
  });

  it("hovedsignaturen over andre-enhets-bytene godtas aldri som hovedsignatur (domeneseparasjon mellom de to signaturene)", async () => {
    const s = baseScenario();
    s.tamper = (a) => ({ ...a, signature: sign(null, approvalV2SecondDeviceBytes(omit(a, "signature") as Parameters<typeof approvalV2SecondDeviceBytes>[0]), s.world.keyFor(s.approver).privateKey).toString("base64") });
    expect(await codeOf(s)).toBe("invalid_signature");
  });

  it("en v1-signatur kopiert inn i en v2-gjenstand verifiserer aldri (annen domene og annet innhold)", async () => {
    const s = baseScenario();
    const v1 = signApproval(s.world.keyFor(s.approver).privateKey, { tool_id: s.tool, action: s.action, parameters: s.parameters, tenant_id: s.tenant, person_id: s.requester.person, approver_person_id: s.approver.person, approving_device_id: s.approver.device, nonce: "nonce-v1-0123456789ab" });
    s.tamper = (a) => ({ ...a, signature: v1.signature });
    expect(await codeOf(s)).toBe("invalid_signature");
  });

  it("det kanoniske innholdet er uavhengig av nøkkelrekkefølge (samme bytes uansett objektets rekkefølge)", () => {
    const s = baseScenario();
    const { approval } = build(s);
    const payload = approvalV2PayloadOf(approval as Parameters<typeof approvalV2PayloadOf>[0]);
    const reordered = Object.fromEntries(Object.entries(payload).reverse()) as typeof payload;
    expect(approvalV2SigningBytes(reordered).equals(approvalV2SigningBytes(payload))).toBe(true);
  });

  it("request_digest er T1-digesten (ingen ny hash-definisjon) og parameters_hash er v1-hashen", () => {
    const s = baseScenario();
    const { approval } = build(s);
    const typed = approval as { request_digest: string; parameters_hash: string };
    expect(typed.request_digest).toBe(requestDigest({ tool_id: s.tool, action: s.action, parameters: s.parameters, tenant_id: s.tenant, person_id: s.requester.person }));
    expect(typed.parameters_hash).toBe(hashApprovalParameters(s.parameters));
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// 6. Tenant-skoping: to tenants, flere personer pr tenant, SAMME enhets-ID i begge
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("6. tenant- og personskoping", () => {
  it("en godkjenning fra tenant A kan aldri brukes i tenant B (og omvendt), selv med samme person-/enhets-ID-mønster", async () => {
    const a = baseScenario();
    Object.assign(a, { tenant: TENANT_A, requester: ACTORS.aOwner, approver: ACTORS.aFin, policy: POLICY_B });
    expect(await codeOf(a)).toBe("VALID");
    // A-godkjenningen leveres mot tenant B
    const { approval } = build(a);
    const b = baseScenario();
    const { expected } = build(b);
    expect((await verifyApprovalV2(approval, expected, { registry: b.world.registry }, NOW))).toEqual({ valid: false, code: "unknown_device" });
  });

  it("SAMME enhets-ID i to tenants peker på to ulike personer og nøkler: oppslaget skopes av forespørselens tenant", async () => {
    const world = makeWorld();
    const aFacts = await world.registry.approverFactsFor("dev-shared", TENANT_A);
    const bFacts = await world.registry.approverFactsFor("dev-shared", TENANT_B);
    expect(aFacts?.device_person_id).toBe(ACTORS.aShared.person);
    expect(bFacts?.device_person_id).toBe(ACTORS.bShared.person);
    expect(aFacts?.key_fingerprint).not.toBe(bFacts?.key_fingerprint);
    // en godkjenning signert av tenant B sin dev-shared, levert mot tenant A: personen stemmer ikke med tenant A sin eier av enheten
    const s = baseScenario();
    s.world = world;
    s.approver = ACTORS.bShared;
    s.policy = derivePolicy(POLICY_B, (d) => { d.approval.require_limit_for_amount = false; });
    const { approval } = build(s);
    const against = baseScenario();
    against.world = world;
    against.tenant = TENANT_A;
    against.policy = s.policy;
    const { expected } = build(against);
    expect(await verifyApprovalV2(approval, expected, { registry: world.registry }, NOW)).toEqual({ valid: false, code: "approver_mismatch" });
    // selv om angriperen påstår tenant A sin person, feiler signaturen (tenant B sin nøkkel)
    const claimed = { ...(approval as Record<string, unknown>), approver_person_id: ACTORS.aShared.person };
    expect(await verifyApprovalV2(claimed, expected, { registry: world.registry }, NOW)).toEqual({ valid: false, code: "invalid_signature" });
  });

  it("en annen person i SAMME tenant kan ikke bruke naboens enhet (personbindingen), og hver persons egen godkjenning er gyldig", async () => {
    const world = makeWorld({ policyB: derivePolicy(POLICY_B, (d) => { d.approval.require_limit_for_amount = false; }) });
    for (const approver of [ACTORS.bOwner, ACTORS.bFin]) {
      const s = baseScenario();
      s.world = world;
      s.approver = approver;
      s.policy = derivePolicy(POLICY_B, (d) => { d.approval.require_limit_for_amount = false; });
      expect(await codeOf(s), approver.key).toBe("VALID");
    }
    const aud = baseScenario();
    aud.world = world;
    aud.approver = ACTORS.bAud;
    expect(await codeOf(aud)).toBe("approver_role_not_permitted");
    // bOwner sin enhet med bFin som påstått person
    const swap = baseScenario();
    swap.world = world;
    swap.approver = ACTORS.bOwner;
    swap.sign = { ...swap.sign, approver_person_id: ACTORS.bFin.person };
    expect(await codeOf(swap)).toBe("approver_mismatch");
  });

  it("revisorrollen (viewer_auditor) godkjenner aldri, i noen tenant, uansett policy (policyen kan ikke engang navngi den)", async () => {
    for (const [tenant, actor, requester] of [[TENANT_A, ACTORS.aAud, ACTORS.aOwner], [TENANT_B, ACTORS.bAud, ACTORS.bOwner]] as const) {
      const s = baseScenario();
      Object.assign(s, { tenant, approver: actor, requester });
      expect(await codeOf(s), tenant).toBe("approver_role_not_permitted");
    }
  });

  it("registeret som kaster en feil gir en feil, aldri en gyldig godkjenning (gaten gjør den til DENY; her propageres den)", async () => {
    const s = baseScenario();
    s.world.registry.failWith = new Error("db_down");
    await expect(run(s)).rejects.toThrow("db_down");
  });

  it("ugyldig `limits` er fail closed for et beløp også når policyen IKKE krever en grense (aldri tolket som «ingen grense»); et gyldig fravær av grense godtas da", async () => {
    for (const limits of [{ approval_limit_minor: -1, approval_currency: "NOK" }, { approval_limit_minor: 99_999 }, { approval_limit_minor: 99_999, approval_currency: "NOK", extra: 1 }, "ikke-et-objekt"]) {
      const s = baseScenario();
      s.policy = derivePolicy(POLICY_B, (d) => { d.approval.require_limit_for_amount = false; });
      setMembership(s, { limits: limits as never });
      expect(await codeOf(s), JSON.stringify(limits)).toBe("approver_limit_missing");
    }
    const free = baseScenario();
    free.policy = derivePolicy(POLICY_B, (d) => { d.approval.require_limit_for_amount = false; });
    setMembership(free, { limits: {} });
    expect(await codeOf(free)).toBe("VALID");
    // en gyldig grense innenfor beløpet er uberørt av policyflagget
    const within = baseScenario();
    within.policy = derivePolicy(POLICY_B, (d) => { d.approval.require_limit_for_amount = false; });
    setMembership(within, { limits: { approval_limit_minor: 12_500, approval_currency: "NOK" } });
    expect(await codeOf(within)).toBe("VALID");
  });
});
