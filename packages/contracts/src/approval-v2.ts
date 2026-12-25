import { sign, type KeyObject } from "node:crypto";
import { z } from "zod";
import { APPROVAL_MAX_TTL_MS, hashApprovalParameters } from "./approval.ts";
import { canonicalStringify } from "./canonical.ts";
import type { JsonValue } from "./capability.ts";
import { POLICY_VERSION_MAX } from "./identity.ts";
import { isValidTenantIdInput } from "./org-session.ts";
import { requestDigest } from "./request-digest.ts";

/**
 * WP-MC7 (HF3 MC-7, D-497): SIGNERT GODKJENNING v2 (klasse D). En NY kontraktsversjon ved siden av `SignedApprovalSchema` (v1): v1 og `approvalSigningBytes` er BYTE-LIKE som før (v1 verifiserer som den alltid har gjort), og en
 * v2-godkjenning er aldri en stille endring av v1. Alt her er REN logikk (ingen I/O, ingen leverandør, ingen SDK) og er DORMANT bak flagget `JARVIS_MC_AUTHORITY_V2` (se `authority-v2.ts`).
 *
 * v2 binder alt v1 binder (verktøy, handling, `parameters_hash`, tenant, forespørrende person, godkjennende person og enhet, utstedt/utløp, nonce) PLUSS:
 *   - `policy_version`: den eksakte authority-policyen som ga lov (0 = den implisitte kode-standarden for en eier-tenant uten policyrad; ellers 1..`POLICY_VERSION_MAX`),
 *   - `request_digest`: SAMME digest som WP-T1 (`requestDigest`, request-digest.ts): ÉN binding, ingen ny hash-definisjon,
 *   - `amount`/`currency`/`target`: heltall i minste enhet, ISO-valuta og normalisert mål, utledet av en LUKKET, kode-eid ekstraktor pr (verktøy, handling) - aldri fra en klientpåstand,
 *   - `second_device_evidence`: bevis fra en distinkt enhet (påkrevd når policyen sier distinct-device; produksjonen er MC-4b/DEFERRED: kun kontrakt, port og fake i test).
 * De fire siste feltene er ALLTID med i den signerte nyttelasten (`null` når de ikke gjelder), så et felt aldri kan strippes eller legges til uten at signaturen brytes.
 *
 * VERSJONSSEPARASJON (domeneseparasjon): v2-bytene begynner med `APPROVAL_V2_SIGNING_DOMAIN` + linjeskift, v1-bytene begynner med `{`. En v1-signatur kan derfor aldri verifisere som v2 (eller omvendt), og `contract_version: 2`
 * står i tillegg i den kanoniske nyttelasten. v1-skjemaet er `.strict()` og avviser en v2-gjenstand (ukjent nøkkel); v2-skjemaet krever literalen 2 og avviser en v1-gjenstand.
 */

export const APPROVAL_V2_CONTRACT_VERSION = 2 as const;

/** Domeneprefikset i de signerte v2-bytene. Endres aldri (en endring er en ny kontraktsversjon). */
export const APPROVAL_V2_SIGNING_DOMAIN = "jarvis.signed-approval.v2";
/** Domeneprefikset for den andre enhetens signatur (distinct-device; MC-4b). Ulikt hovedsignaturens domene, så den ene aldri kan gjenbrukes som den andre. */
export const APPROVAL_V2_SECOND_DEVICE_DOMAIN = "jarvis.signed-approval.v2.second-device";

/** Største beløp en godkjenning kan bære (trygt heltall). Finans-handlingene har et lavere, eget tak (`APPROVAL_FINANCE_MAX_AMOUNT`). */
export const APPROVAL_AMOUNT_MAX = Number.MAX_SAFE_INTEGER;
/** Speilet av `MAX_AMOUNT_MINOR_UNITS` (tool-gateway/finance-class-d.ts): 10 mrd. i hovedenhet. En test låser likheten. */
export const APPROVAL_FINANCE_MAX_AMOUNT = 1_000_000_000_000;
export const APPROVAL_CURRENCY_RE = /^[A-Z]{3}$/;
/** Normalisert mål: tenant-id, hex-digest eller en kort, trygg referanse (aldri fritekst). */
export const APPROVAL_TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9:_./+=@-]{0,254}$/;
export const APPROVAL_NONCE_RE = /^[A-Za-z0-9_.:-]{16,128}$/;

const ID = z.string().min(1).max(256);
const HEX64 = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * Bevis fra en distinkt enhet (MC-4b leverer produksjonen; her er KUN kontrakten). Den andre enheten signerer `approvalV2SecondDeviceBytes` (samme nyttelast, men `second_device_evidence: null` og eget domene); hovedsignaturen
 * dekker deretter hele nyttelasten INKLUDERT beviset, så beviset ikke kan strippes eller byttes.
 */
export const SecondDeviceEvidenceSchema = z
  .object({
    kind: z.literal("second_device_signature"),
    device_id: ID,
    signed_at: z.string().datetime(),
    signature: z.string().min(1).max(256)
  })
  .strict();
export type SecondDeviceEvidence = z.infer<typeof SecondDeviceEvidenceSchema>;

const approvalV2Fields = {
  contract_version: z.literal(APPROVAL_V2_CONTRACT_VERSION),
  tool_id: ID,
  action: ID,
  parameters_hash: HEX64,
  request_digest: HEX64,
  tenant_id: ID,
  person_id: ID,
  approver_person_id: ID,
  approving_device_id: ID,
  policy_version: z.number().int().min(0).max(POLICY_VERSION_MAX),
  amount: z.number().int().min(0).max(APPROVAL_AMOUNT_MAX).nullable(),
  currency: z.string().regex(APPROVAL_CURRENCY_RE).nullable(),
  target: z.string().regex(APPROVAL_TARGET_RE).nullable(),
  second_device_evidence: SecondDeviceEvidenceSchema.nullable(),
  issued_at: z.string().datetime(),
  expires_at: z.string().datetime(),
  nonce: z.string().regex(APPROVAL_NONCE_RE)
};

/** Beløp og valuta kommer alltid sammen (et beløp uten valuta er meningsløst); målet kan stå alene (kryss-enhet-flytting av data). */
const amountCurrencyTogether = (v: { amount: number | null; currency: string | null }): boolean => (v.amount === null) === (v.currency === null);

export const ApprovalV2PayloadSchema = z.object(approvalV2Fields).strict().refine(amountCurrencyTogether, { message: "amount og currency kommer sammen" });
export type ApprovalV2Payload = z.infer<typeof ApprovalV2PayloadSchema>;

export const SignedApprovalV2Schema = z
  .object({ ...approvalV2Fields, signature: z.string().min(1).max(256) })
  .strict()
  .refine(amountCurrencyTogether, { message: "amount og currency kommer sammen" });
export type SignedApprovalV2 = z.infer<typeof SignedApprovalV2Schema>;

/** Er dette en v2-gjenstand (kontraktversjonen er satt til 2)? Brukes KUN til å velge verifikator; gyldigheten avgjøres av skjemaet. */
export function approvalContractVersion(input: unknown): 1 | 2 | "unknown" {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return "unknown";
  if (!Object.hasOwn(input, "contract_version")) return 1;
  return (input as Record<string, unknown>)["contract_version"] === APPROVAL_V2_CONTRACT_VERSION ? 2 : "unknown";
}

function canonicalPayload(payload: ApprovalV2Payload, evidence: SecondDeviceEvidence | null): JsonValue {
  return {
    action: payload.action,
    amount: payload.amount,
    approver_person_id: payload.approver_person_id,
    approving_device_id: payload.approving_device_id,
    contract_version: APPROVAL_V2_CONTRACT_VERSION,
    currency: payload.currency,
    expires_at: payload.expires_at,
    issued_at: payload.issued_at,
    nonce: payload.nonce,
    parameters_hash: payload.parameters_hash,
    person_id: payload.person_id,
    policy_version: payload.policy_version,
    request_digest: payload.request_digest,
    second_device_evidence: evidence === null ? null : { device_id: evidence.device_id, kind: evidence.kind, signature: evidence.signature, signed_at: evidence.signed_at },
    target: payload.target,
    tenant_id: payload.tenant_id,
    tool_id: payload.tool_id
  };
}

/** De kanoniske bytene hovedenheten signerer: domeneprefiks + linjeskift + kanonisk JSON (`canonicalStringify`, sorterte nøkler). Alle v2-felt er med; `null` er en verdi. */
export function approvalV2SigningBytes(payload: ApprovalV2Payload): Buffer {
  return Buffer.from(`${APPROVAL_V2_SIGNING_DOMAIN}\n${canonicalStringify(canonicalPayload(payload, payload.second_device_evidence))}`, "utf8");
}

/** Bytene den andre enheten signerer: samme nyttelast uten selve beviset (`second_device_evidence: null`) og med det egne domenet. */
export function approvalV2SecondDeviceBytes(payload: ApprovalV2Payload): Buffer {
  return Buffer.from(`${APPROVAL_V2_SECOND_DEVICE_DOMAIN}\n${canonicalStringify(canonicalPayload(payload, null))}`, "utf8");
}

/** Nyttelasten uten signaturen. */
export function approvalV2PayloadOf(approval: SignedApprovalV2): ApprovalV2Payload {
  return Object.fromEntries(Object.entries(approval).filter(([key]) => key !== "signature")) as ApprovalV2Payload;
}

export interface ApprovalV2SignInput {
  tool_id: string;
  action: string;
  /** Forespørselens parametre: `parameters_hash` og `request_digest` beregnes herfra (samme funksjoner som verifikatoren bruker). */
  parameters: Record<string, JsonValue>;
  /** Per-definisjon-utelatte toppnivåfelt i `request_digest` (som ToolGateway: `digest_exclude_parameters`). */
  exclude_parameters?: readonly string[];
  tenant_id: string;
  person_id: string;
  approver_person_id: string;
  approving_device_id: string;
  policy_version: number;
  amount?: number | null;
  currency?: string | null;
  target?: string | null;
  second_device_evidence?: SecondDeviceEvidence | null;
  nonce: string;
  issued_at?: string;
  expires_at?: string;
  /** Brukes bare når `expires_at` ikke er oppgitt. Standard `APPROVAL_V2_DEFAULT_TTL_MS` (60 s). */
  ttl_ms?: number;
}

/**
 * Standard levetid for en signert v2-godkjenning når signeringen ikke oppgir `expires_at` eller `ttl_ms` (60 s). Kontrakten har ingen minimumslevetid utover policyens eget gulv (1000 ms); policy-CLI-en bruker denne som orakel for å advare når en policys `max_ttl_ms` er kortere enn
 * det en standardsignert godkjenning trenger (fiks-runde 2, L-1): en slik godkjenning avvises som `ttl_exceeded`.
 */
export const APPROVAL_V2_DEFAULT_TTL_MS = 60_000;

/**
 * Signerer en v2-godkjenning med en Ed25519-privatnøkkel (tester og server-side verktøy; enheten signerer på samme kanoniske bytes). Den ER IKKE en autorisasjon: verifikasjonen skjer alltid i Policy Gateway. Funksjonen validerer ikke
 * (en test skal kunne lage ugyldige objekter); skjemaet og verifikatoren avviser dem.
 */
export function signApprovalV2(privateKey: KeyObject, input: ApprovalV2SignInput): SignedApprovalV2 {
  const issuedAt = input.issued_at ?? new Date().toISOString();
  const payload: ApprovalV2Payload = {
    contract_version: APPROVAL_V2_CONTRACT_VERSION,
    tool_id: input.tool_id,
    action: input.action,
    parameters_hash: hashApprovalParameters(input.parameters),
    request_digest: requestDigest({
      tool_id: input.tool_id, action: input.action, parameters: input.parameters, tenant_id: input.tenant_id, person_id: input.person_id,
      ...(input.exclude_parameters !== undefined ? { exclude_parameters: input.exclude_parameters } : {})
    }),
    tenant_id: input.tenant_id,
    person_id: input.person_id,
    approver_person_id: input.approver_person_id,
    approving_device_id: input.approving_device_id,
    policy_version: input.policy_version,
    amount: input.amount ?? null,
    currency: input.currency ?? null,
    target: input.target ?? null,
    second_device_evidence: input.second_device_evidence ?? null,
    issued_at: issuedAt,
    expires_at: input.expires_at ?? new Date(new Date(issuedAt).getTime() + (input.ttl_ms ?? APPROVAL_V2_DEFAULT_TTL_MS)).toISOString(),
    nonce: input.nonce
  };
  return { ...payload, signature: sign(null, approvalV2SigningBytes(payload), privateKey).toString("base64") };
}

/** Lengste levetid en v2-godkjenning kan ha uansett policy (samme tak som v1). En policy kan kun stramme inn. */
export const APPROVAL_V2_MAX_TTL_MS = APPROVAL_MAX_TTL_MS;

/**
 * WP-MC7b: det som skal signeres når en handling krever en v2-godkjenning og ingen fulgte med (`enforce`). Beregnet av serveren (hashene og bindingen kommer fra den LUKKEDE ekstraktoren, aldri fra en klientpåstand), gis KUN til den innloggede kalleren som eier
 * forespørselen. Den bærer ingen roller, grenser eller policyinnhold utover de to kravene signatøren må oppfylle (`distinct_device_required`, `max_ttl_ms`). Signatøren legger til egen person og enhet, utstedt/utløp og nonce og signerer `approvalV2SigningBytes`.
 * Dette er ikke en godkjenning og gir ingen rettighet.
 */
export interface ApprovalRequestV2 {
  readonly contract_version: typeof APPROVAL_V2_CONTRACT_VERSION;
  readonly tool_id: string;
  readonly action: string;
  readonly parameters_hash: string;
  readonly request_digest: string;
  readonly tenant_id: string;
  /** Den forespørrende personen (godkjenningens `person_id`). */
  readonly person_id: string;
  readonly policy_version: number;
  readonly amount: number | null;
  readonly currency: string | null;
  readonly target: string | null;
  /** Godkjenningen må bære bevis fra en andre enhet, en ANNEN enn den GODKJENNENDE (verifikatorens krav; med MC-4b-kilden heller ikke enheten som startet forespørselen). Uten en andre-enhetskilde avslås den. */
  readonly distinct_device_required: boolean;
  /** Lengste levetid (utløpt minus utstedt, ms) verifikatoren godtar. */
  readonly max_ttl_ms: number;
  /** Den klientsikre årsaken (samme som avslagets `reason`). */
  readonly reason: string;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Beløp/valuta/mål: LUKKET, kode-eid ekstraktor pr (verktøy, handling)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface ApprovalBinding {
  readonly amount: number | null;
  readonly currency: string | null;
  readonly target: string | null;
}

export const NO_APPROVAL_BINDING: ApprovalBinding = Object.freeze({ amount: null, currency: null, target: null });

/** `spend` = penger (beløp + valuta + mottaker kreves); `cross_entity` = kryss-enhet-flytting (mål-tenant kreves, beløp valgfritt). */
export type ApprovalBindingKind = "spend" | "cross_entity";

/**
 * Utleder bindingen FRA PARAMETRENE (aldri fra klientens påstand om hva godkjenningen dekker). `null` = parametrene bærer ikke en gyldig binding (fail closed: en handling som krever binding uten at den kan utledes, nektes).
 * Parametrene til finans-handlingene er de samme som `boundExpectationReason` (tool-gateway/finance-class-d.ts) leser: eierens bundne bekreftelse setter dem, og preflight sammenligner dem med den ferske tilstanden, så et
 * signert beløp/en signert mottaker ER det som faktisk utføres.
 */
export interface ApprovalBindingRule {
  readonly kind: ApprovalBindingKind;
  extract(parameters: Readonly<Record<string, JsonValue>>): ApprovalBinding | null;
}

function financeSpendBinding(parameters: Readonly<Record<string, JsonValue>>): ApprovalBinding | null {
  const amount = Object.hasOwn(parameters, "expected_amount_ore") ? parameters["expected_amount_ore"] : undefined;
  const currency = Object.hasOwn(parameters, "expected_currency") ? parameters["expected_currency"] : undefined;
  const recipient = Object.hasOwn(parameters, "expected_recipient") ? parameters["expected_recipient"] : undefined;
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount <= 0 || amount > APPROVAL_FINANCE_MAX_AMOUNT) return null;
  if (typeof currency !== "string" || !APPROVAL_CURRENCY_RE.test(currency)) return null;
  if (typeof recipient !== "string" || !/^[0-9a-f]{64}$/.test(recipient)) return null;
  return { amount, currency, target: recipient };
}

/** Mål-tenant-nøklene (lukket liste): en parameter med ett av disse navnene er en erklæring om at handlingen peker på en annen tenant. */
export const PC1_TARGET_TENANT_KEYS: readonly string[] = Object.freeze(["target_tenant_id", "destination_tenant_id", "counterparty_tenant_id", "to_tenant_id", "recipient_tenant_id"]);

/**
 * PC-1 (D-497 lead-beslutning 3): den LUKKEDE koden-listen over handlinger som er kryss-enhet-overføringer (penger eller data mellom to juridiske enheter = to tenants). Navnene er RESERVERT her så en fremtidig handling med dette navnet blir
 * styrt fra første dag (ingen av dem finnes som verktøy i dag). En policy kan UTVIDE listen per tenant (`cross_entity.extra_actions`), aldri innskrenke den.
 */
export const PC1_CROSS_ENTITY_ACTIONS: readonly string[] = Object.freeze([
  "finance.transfer_between_entities",
  "finance.submit_intercompany_payment",
  "memory.copy_to_tenant",
  "memory.move_to_tenant",
  "data.export_to_tenant",
  "data.share_with_tenant"
]);

function crossEntityBinding(parameters: Readonly<Record<string, JsonValue>>): ApprovalBinding | null {
  let target: string | null = null;
  for (const key of PC1_TARGET_TENANT_KEYS) {
    if (!Object.hasOwn(parameters, key)) continue;
    const value = parameters[key];
    if (!isValidTenantIdInput(value)) return null;
    if (target !== null && target !== value) return null;
    target = value;
  }
  if (target === null) return null;
  const hasAmount = Object.hasOwn(parameters, "amount_minor");
  const hasCurrency = Object.hasOwn(parameters, "currency");
  if (hasAmount !== hasCurrency) return null;
  if (!hasAmount) return { amount: null, currency: null, target };
  const amount = parameters["amount_minor"];
  const currency = parameters["currency"];
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount <= 0 || amount > APPROVAL_FINANCE_MAX_AMOUNT) return null;
  if (typeof currency !== "string" || !APPROVAL_CURRENCY_RE.test(currency)) return null;
  return { amount, currency, target };
}

const SPEND: ApprovalBindingRule = Object.freeze({ kind: "spend", extract: financeSpendBinding });
const CROSS: ApprovalBindingRule = Object.freeze({ kind: "cross_entity", extract: crossEntityBinding });

/** De fire pengehandlingene i klasse D (WP-F1/D-462) + de reserverte kryss-enhet-handlingene. Nøkkel = `<tool_id>.<action>`. */
export const APPROVAL_BINDING_RULES: Readonly<Record<string, ApprovalBindingRule>> = Object.freeze({
  "finance.submit_payment_intent": SPEND,
  "finance_stripe.submit_refund": SPEND,
  "finance_vipps.submit_capture": SPEND,
  "finance_vipps.submit_refund": SPEND,
  ...Object.fromEntries(PC1_CROSS_ENTITY_ACTIONS.map((key) => [key, CROSS]))
});

export function approvalBindingRule(toolId: string, action: string): ApprovalBindingRule | undefined {
  const key = `${toolId}.${action}`;
  return Object.hasOwn(APPROVAL_BINDING_RULES, key) ? APPROVAL_BINDING_RULES[key] : undefined;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// PC-1: juridisk-enhet-grensen (deterministisk, aldri LLM)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface CrossEntityActionRef {
  readonly tool_id: string;
  readonly action: string;
}

export const CrossEntityActionRefSchema = z.object({ tool_id: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), action: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/) }).strict();

export type CrossEntityDenialCode = "cross_entity_target_missing" | "cross_entity_target_invalid" | "cross_entity_not_listed";

export type CrossEntityAssessment =
  | { readonly kind: "none" }
  | { readonly kind: "cross_entity"; readonly target_tenant_id: string; readonly binding: ApprovalBinding }
  | { readonly kind: "deny"; readonly code: CrossEntityDenialCode };

/**
 * «Krysser handlingen en juridisk enhet?» (PC-1). Regler (fail closed):
 *  1. En mål-tenant-nøkkel (`PC1_TARGET_TENANT_KEYS`) med en verdi som ikke er en gyldig tenant-id, eller to nøkler som peker på ulike tenants, er `cross_entity_target_invalid` (for ALLE handlinger).
 *  2. En handling i den lukkede listen (eller tenantens utvidelse) er kryss-enhet uansett hvilken klasse den er registrert som. Den MÅ bære en mål-tenant som er en ANNEN enn identitetens (`cross_entity_target_missing` ellers,
 *     `cross_entity_target_invalid` hvis målet er identitetens egen tenant).
 *  3. En handling som IKKE er listet men peker på en annen tenant er `cross_entity_not_listed` (DENY): en ikke-listet handling kan aldri flytte noe mellom tenants.
 *  4. Ellers `none`.
 */
export function assessCrossEntity(input: {
  readonly tool_id: string;
  readonly action: string;
  readonly parameters: Readonly<Record<string, JsonValue>>;
  readonly identity_tenant_id: string;
  readonly extra_actions?: readonly CrossEntityActionRef[];
}): CrossEntityAssessment {
  const key = `${input.tool_id}.${input.action}`;
  const listed = PC1_CROSS_ENTITY_ACTIONS.includes(key) || (input.extra_actions ?? []).some((ref) => ref.tool_id === input.tool_id && ref.action === input.action);
  let ambiguous = false;
  let target: string | null = null;
  for (const name of PC1_TARGET_TENANT_KEYS) {
    if (!Object.hasOwn(input.parameters, name)) continue;
    const value = input.parameters[name];
    if (!isValidTenantIdInput(value)) return { kind: "deny", code: "cross_entity_target_invalid" };
    if (target !== null && target !== value) ambiguous = true;
    target = value;
  }
  if (ambiguous) return { kind: "deny", code: "cross_entity_target_invalid" };
  if (!listed) {
    if (target !== null && target !== input.identity_tenant_id) return { kind: "deny", code: "cross_entity_not_listed" };
    return { kind: "none" };
  }
  if (target === null) return { kind: "deny", code: "cross_entity_target_missing" };
  if (target === input.identity_tenant_id) return { kind: "deny", code: "cross_entity_target_invalid" };
  // Kryss-enhet-bindingen er ALLTID mål-tenanten (+ valgfritt beløp): en listet handling kan ikke også ha en pengebinding (policyen avviser en slik utvidelse).
  const binding = crossEntityBinding(input.parameters);
  if (binding === null) return { kind: "deny", code: "cross_entity_target_invalid" };
  return { kind: "cross_entity", target_tenant_id: target, binding };
}
