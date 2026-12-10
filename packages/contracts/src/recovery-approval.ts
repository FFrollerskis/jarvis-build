/**
 * WP-MC4b (HF3 MC-4 del b, DV6/LG7, K5 v, K7): den SIGNERTE godkjenningen av en recovery (`RecoveryApproval`). REN logikk (ingen I/O, ingen klokke): nyttelasten, de domeneseparerte signeringsbytene, signeringen og den tabelltestede vurderingen
 * `evaluateRecoveryApproval`. Godkjenneren (en org-eier for en vanlig recovery; en custodian for succession) signerer med en registrert, tillitsfull enhetsnøkkel (Ed25519), og ops-CLI-en (admin-banen) verifiserer og skriver raden i `recovery_approvals`: runtime-rollen kan
 * aldri skrive en godkjenning (kun SELECT). Beviset er bundet til (tenant, recovery-id, subjekt, kind, godkjenner, enhet, beslutning) og har kort levetid; replay mot en annen recovery er umulig (id-en er bundet) og mot samme recovery stoppes av den unike indeksen (én godkjenning
 * per person og per nøkkel). EKSISTERENDE signeringsbyter (v1, v2, andre-enhet) er uberørt: dette er et NYTT domene.
 */
import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { z } from "zod";
import { canonicalStringify } from "./canonical.ts";
import { DEFAULT_DEVICE_TRUST_POLICY, evaluateGrantTrust, type DeviceTrustFacts, type DeviceTrustPolicy } from "./device-trust.ts";
import { ENROLLABLE_DEVICE_KINDS, type EnrollableDeviceKind } from "./device-kind.ts";
import { secondDeviceKindAllowed } from "./second-device.ts";
import { RECOVERY_KINDS, type RecoveryKind, type RecoveryState } from "./recovery.ts";

export const RECOVERY_APPROVAL_DOMAIN = "jarvis.recovery-approval.v1";
export const RECOVERY_APPROVAL_CONTRACT_VERSION = 1 as const;
/** Levetiden til en signert godkjenning er kort (15 min): den signeres rett før ops-CLI-en leser den. */
export const RECOVERY_APPROVAL_MAX_TTL_MS = 15 * 60_000;
export const RECOVERY_APPROVAL_MAX_CLOCK_SKEW_MS = 30_000;

export const RECOVERY_APPROVAL_DECISIONS = ["approve", "deny"] as const;
export type RecoveryApprovalDecision = (typeof RECOVERY_APPROVAL_DECISIONS)[number];
/** Hvem som godkjenner: en org-eier (vanlig recovery) eller en custodian (succession). `operator` (NAS-CLI) signerer ikke: den er plattformeierens egen admin-handling. */
export const RECOVERY_APPROVER_KINDS = ["org_owner", "custodian"] as const;
export type RecoveryApproverKind = (typeof RECOVERY_APPROVER_KINDS)[number];

const ID = z.string().min(1).max(256);
const INSTANT = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/);

export const RecoveryApprovalPayloadSchema = z
  .object({
    contract_version: z.literal(RECOVERY_APPROVAL_CONTRACT_VERSION),
    tenant_id: ID,
    recovery_id: z.string().regex(/^rec-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
    subject_person_id: ID,
    kind: z.enum(RECOVERY_KINDS),
    approver_person_id: ID,
    approver_kind: z.enum(RECOVERY_APPROVER_KINDS),
    approving_device_id: ID,
    decision: z.enum(RECOVERY_APPROVAL_DECISIONS),
    nonce: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
    issued_at: INSTANT,
    expires_at: INSTANT
  })
  .strict();
export type RecoveryApprovalPayload = z.infer<typeof RecoveryApprovalPayloadSchema>;

export const SignedRecoveryApprovalSchema = RecoveryApprovalPayloadSchema.extend({ signature: z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/).min(80).max(100) }).strict();
export type SignedRecoveryApproval = z.infer<typeof SignedRecoveryApprovalSchema>;

/** Bytene som signeres: domenet, linjeskift og den kanoniske nyttelasten (feltrekkefølgen er irrelevant). */
export function recoveryApprovalSigningBytes(payload: RecoveryApprovalPayload): Buffer {
  return Buffer.from(`${RECOVERY_APPROVAL_DOMAIN}\n${canonicalStringify(payload as unknown as Parameters<typeof canonicalStringify>[0])}`, "utf8");
}

export function recoveryApprovalPayloadOf(approval: SignedRecoveryApproval): RecoveryApprovalPayload {
  return Object.fromEntries(Object.entries(approval).filter(([key]) => key !== "signature")) as RecoveryApprovalPayload;
}

/** Signerer (testhjelper og klientreferanse: den ekte signeringen skjer på godkjennerens enhet). */
export function signRecoveryApproval(privateKey: KeyObject | string, payload: RecoveryApprovalPayload): SignedRecoveryApproval {
  const key = typeof privateKey === "string" ? createPrivateKey(privateKey) : privateKey;
  return { ...payload, signature: sign(null, recoveryApprovalSigningBytes(payload), key).toString("base64") };
}

export const RECOVERY_APPROVAL_DENIAL_CODES = [
  "input_invalid", "payload_invalid", "request_mismatch", "recovery_not_awaiting", "approver_is_subject", "approver_role_invalid", "device_not_registered", "device_tenant_mismatch", "device_not_owned_by_approver",
  "device_revoked", "device_not_trusted", "device_kind_not_allowed", "bad_signature", "issued_at_invalid", "issued_in_future", "approval_expired", "ttl_too_long"
] as const;
export type RecoveryApprovalDenialCode = (typeof RECOVERY_APPROVAL_DENIAL_CODES)[number];

/** Recoveryen slik databasen sier det (ÉN lesing). */
export interface RecoveryApprovalTarget {
  readonly tenant_id: string;
  readonly recovery_id: string;
  readonly subject_person_id: string;
  readonly kind: RecoveryKind;
  readonly state: RecoveryState;
}

/** Godkjennerens enhet og rolle slik databasen sa det (ÉN lesing). `role` = det godkjenneren FAKTISK er i tenanten (org-eier eller aktiv custodian), `null` = ingen. */
export interface RecoveryApproverFacts {
  readonly role: RecoveryApproverKind | null;
  readonly device: {
    readonly tenant_id: string;
    readonly person_id: string;
    readonly device_id: string;
    readonly device_kind: unknown;
    readonly revoked: boolean;
    readonly key_fingerprint: string | null;
    readonly trust: DeviceTrustFacts | null;
    /** Er signaturen over `recoveryApprovalSigningBytes` gyldig Ed25519 med enhetens nøkkel? Regnet av kalleren. */
    readonly signature_ok: boolean;
  } | null;
}

export type RecoveryApprovalVerdict = { readonly ok: true; readonly approver_kind: RecoveryApproverKind; readonly decision: RecoveryApprovalDecision } | { readonly ok: false; readonly code: RecoveryApprovalDenialCode };
const fail = (code: RecoveryApprovalDenialCode): RecoveryApprovalVerdict => ({ ok: false, code });

/**
 * Vurderingen (REN, kaster aldri). Fast rekkefølge, første brudd vinner: input -> nyttelasten -> bundet til recoveryen -> recoveryen venter på godkjenning -> godkjenneren er ikke subjektet -> godkjenneren har den RIKTIGE rollen (succession = custodian, ellers org-eier,
 * og rollen i beviset stemmer med den faktiske) -> enheten finnes, hører til tenanten og godkjenneren -> ikke tilbakekalt og tillitsfull (klasse D) -> enhetstypen er en ekte brukerenhet (samme lukkede tabell som andre-enhet) -> signaturen -> tid.
 */
export function evaluateRecoveryApproval(args: { readonly approval: unknown; readonly target: RecoveryApprovalTarget; readonly facts: RecoveryApproverFacts; readonly now_ms: number; readonly trustPolicy?: DeviceTrustPolicy | undefined }): RecoveryApprovalVerdict {
  if (!Number.isFinite(args.now_ms)) return fail("input_invalid");
  const parsed = SignedRecoveryApprovalSchema.safeParse(args.approval);
  if (!parsed.success) return fail("payload_invalid");
  const approval = parsed.data;
  const { target, facts } = args;
  if (approval.tenant_id !== target.tenant_id || approval.recovery_id !== target.recovery_id || approval.subject_person_id !== target.subject_person_id || approval.kind !== target.kind) return fail("request_mismatch");
  if (target.state !== "awaiting_approval") return fail("recovery_not_awaiting");
  if (approval.approver_person_id === target.subject_person_id) return fail("approver_is_subject");
  const expectedRole: RecoveryApproverKind = target.kind === "succession" ? "custodian" : "org_owner";
  if (facts.role !== expectedRole || approval.approver_kind !== expectedRole) return fail("approver_role_invalid");
  const device = facts.device;
  if (device === null || device.device_id !== approval.approving_device_id) return fail("device_not_registered");
  if (device.tenant_id !== target.tenant_id) return fail("device_tenant_mismatch");
  if (device.person_id !== approval.approver_person_id) return fail("device_not_owned_by_approver");
  if (device.revoked || device.key_fingerprint === null) return fail("device_revoked");
  const trust = evaluateGrantTrust(device.trust ?? { state: "revoked", device_kind_source: null, evidence: [] }, "signed", args.now_ms, args.trustPolicy ?? DEFAULT_DEVICE_TRUST_POLICY);
  if (!trust.allowed) return fail("device_not_trusted");
  if (!secondDeviceKindAllowed(device.device_kind)) return fail("device_kind_not_allowed");
  if (!device.signature_ok) return fail("bad_signature");
  const issued = Date.parse(approval.issued_at);
  const expires = Date.parse(approval.expires_at);
  if (!Number.isFinite(issued) || !Number.isFinite(expires) || expires <= issued) return fail("issued_at_invalid");
  if (expires - issued > RECOVERY_APPROVAL_MAX_TTL_MS) return fail("ttl_too_long");
  if (issued > args.now_ms + RECOVERY_APPROVAL_MAX_CLOCK_SKEW_MS) return fail("issued_in_future");
  if (args.now_ms >= expires) return fail("approval_expired");
  return { ok: true, approver_kind: expectedRole, decision: approval.decision };
}

/**
 * FIKS-RUNDE 1 (A-M3/B-L2): en godkjenning er registrert UNDER en bestemt rolle og tillit, og fullføringen kan komme opptil 7 døgn senere. Her revurderes godkjenneren PÅ FULLFØRINGSTIDSPUNKTET (REN, kaster aldri): har personen FORTSATT rollen (org-eier for en vanlig recovery,
 * aktiv custodian for succession), finnes enheten fortsatt med SAMME nøkkel som signerte, er den ikke tilbakekalt, er den fortsatt tillitsfull for en signert klasse D-handling og er typen fortsatt en ekte brukerenhet? Fast rekkefølge, første brudd vinner. Operatørens egen godkjenning har ingen rolle eller
 * enhet og revurderes ikke her (den teller alltid). Samme tabell for tillit og enhetstype som ved selve godkjenningen (`evaluateRecoveryApproval`); signaturen og tiden er avgjort da og revurderes ikke.
 */
export const RECOVERY_APPROVER_RECHECK_CODES = ["approver_role_lost", "approver_device_missing", "approver_device_revoked", "approver_device_not_trusted", "approver_device_kind_not_allowed"] as const;
export type RecoveryApproverRecheckCode = (typeof RECOVERY_APPROVER_RECHECK_CODES)[number];
export type RecoveryApproverRecheckVerdict = { readonly ok: true } | { readonly ok: false; readonly code: RecoveryApproverRecheckCode };

export function recheckRecoveryApprover(args: {
  readonly kind: RecoveryKind;
  readonly approver_person_id: string;
  /** Enheten og nøkkelavtrykket godkjenningen ble registrert med (fra `recovery_approvals`). */
  readonly approving_device_id: string;
  readonly approver_key_fingerprint: string | null;
  readonly facts: RecoveryApproverFacts;
  readonly now_ms: number;
  readonly trustPolicy?: DeviceTrustPolicy | undefined;
}): RecoveryApproverRecheckVerdict {
  const expectedRole: RecoveryApproverKind = args.kind === "succession" ? "custodian" : "org_owner";
  if (args.facts.role !== expectedRole) return { ok: false, code: "approver_role_lost" };
  const device = args.facts.device;
  if (device === null || device.device_id !== args.approving_device_id || device.person_id !== args.approver_person_id) return { ok: false, code: "approver_device_missing" };
  if (device.revoked) return { ok: false, code: "approver_device_revoked" };
  // Nøkkelen som signerte er ikke lenger enhetens nøkkel: enheten som godkjente finnes ikke lenger (aldri en annen nøkkel i samme enhets-id).
  if (device.key_fingerprint === null || (args.approver_key_fingerprint !== null && device.key_fingerprint !== args.approver_key_fingerprint)) return { ok: false, code: "approver_device_missing" };
  const trust = evaluateGrantTrust(device.trust ?? { state: "revoked", device_kind_source: null, evidence: [] }, "signed", args.now_ms, args.trustPolicy ?? DEFAULT_DEVICE_TRUST_POLICY);
  if (!trust.allowed) return { ok: false, code: "approver_device_not_trusted" };
  if (!secondDeviceKindAllowed(device.device_kind)) return { ok: false, code: "approver_device_kind_not_allowed" };
  return { ok: true };
}

/**
 * Enhetstypene en recovery-innrullingsbillett kan bære: KUN ekte brukerenheter (samme lukkede tabell som andre-enhet: `iphone`, `watch`, `mac`, `windows`, `web_browser`). En tjeneste-, port- eller skriptklient (`service`, `api_client`, `voice_gateway`, `telegram_gateway`)
 * kan aldri bli den enheten en gjenopprettet person får tilbake (fiks-runde 1, B-L2/F-E). Aldri `legacy_unknown`: en recovery krever en eksplisitt type.
 */
export const RECOVERY_TICKET_DEVICE_KINDS: readonly EnrollableDeviceKind[] = Object.freeze(ENROLLABLE_DEVICE_KINDS.filter((kind) => secondDeviceKindAllowed(kind)));
export function recoveryTicketDeviceKindAllowed(kind: unknown): kind is EnrollableDeviceKind {
  return typeof kind === "string" && (RECOVERY_TICKET_DEVICE_KINDS as readonly string[]).includes(kind);
}
