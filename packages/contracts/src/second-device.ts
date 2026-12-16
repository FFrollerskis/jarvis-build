/**
 * WP-MC4b (HF3 MC-4 del b, DV2, D-MC-29, §3.3): DISTINCT-DEVICE (andre enhet). REN avgjørelseslogikk (ingen I/O, ingen leverandør): hvilke enhetstyper som kan være en andre signerende enhet (en LUKKET tabell med begrunnelse per rad), og
 * `evaluateSecondDeviceEvidence`, som avgjør om et bevis er gyldig ut fra faktaene en implementasjon har lest ÉN gang fra databasen. MC-7 eier kontrakten (`SecondDeviceEvidenceSchema`), signeringsbytene (`approvalV2SecondDeviceBytes`, eget domene)
 * og porten (`SecondDeviceEvidenceVerifier`); MC-4b leverer kilden (`PgSecondDeviceEvidenceVerifier` i `@jarvis/core`). Ingen signeringsbyte for eksisterende nyttelaster er endret (v1 og v2 er byte-like som før).
 *
 * `ok` KUN når ALLE holder, hver med sin egen interne kode (porten svarer utad kun `second_device_invalid`; fail closed når noe kaster):
 *  (a) enheten er registrert i FORESPØRSELENS tenant og eid av GODKJENNEREN;
 *  (b) den er forskjellig fra hovedenheten på NØKKELNIVÅ (ikke bare `device_id`: samme nøkkel kan stå som egne rader);
 *  (c) ikke tilbakekalt, `trusted` og nødvendig posture fersk (samme tabell som hovedenhetens: klasse D = `signed`);
 *  (d) enhetstypen er tillatt som andre enhet (tabellen under);
 *  (e) signaturen er gyldig Ed25519 over `signing_bytes` med enhetens registrerte nøkkel;
 *  (f) `signed_at` er innenfor klokkeavviksgrensen og ikke etter godkjenningens utløp;
 *  (g) beviset er bundet til nyttelasten: signeringsbytene bærer godkjenningens nonce og `request_digest`, så et bevis kan aldri flyttes til en annen godkjenning (og bytene må stemme med forespørselen).
 */
import { z } from "zod";
import { APPROVAL_V2_SECOND_DEVICE_DOMAIN, type SecondDeviceEvidence } from "./approval-v2.ts";
import { DEFAULT_DEVICE_TRUST_POLICY, evaluateGrantTrust, type DeviceTrustFacts, type DeviceTrustPolicy } from "./device-trust.ts";
import { DEVICE_KINDS, type DeviceKind } from "./device-kind.ts";

/**
 * Største avvik mellom den andre enhetens klokke og serverens (ms). Samme verdi som godkjenningens egen grense (`APPROVAL_MAX_CLOCK_SKEW_MS`: 30 s): to klokker med ulik toleranse ville gitt et bevis som er gyldig for den ene og ikke for den andre.
 * Beviset signeres FØR hovedenheten signerer (hovedsignaturen dekker beviset), så `signed_at` kan ligge litt før `issued_at`.
 */
export const SECOND_DEVICE_MAX_CLOCK_SKEW_MS = 30_000;

export interface SecondDeviceKindRule {
  readonly allowed: boolean;
  /** `true` = midlertidig tillatelse (web/desktop): den varer til en egen signerende enhet (telefon/klokke) er utrullet; flagges i tabellen og runbooken. */
  readonly interim: boolean;
  readonly rationale: string;
}

/**
 * LUKKET tabell over `device_kind` (WP-S1). Hver rad er begrunnet. Interim-radene (`mac`, `windows`, `web_browser`) er den eneste veien til en andre enhet før en iPhone/Watch er rullet ut (Q-74/APPLE_PHASE8); de bærer nøkkelen i en
 * nettleser- eller skrivebordsprofil og er svakere enn en maskinvarebundet mobilnøkkel. Alle kinds som er tjenester, porter eller ukjente kan ALDRI være en andre enhet.
 */
export const SECOND_DEVICE_KIND_TABLE: Readonly<Record<DeviceKind, SecondDeviceKindRule>> = Object.freeze({
  iphone: Object.freeze({ allowed: true, interim: false, rationale: "Telefonen er den primære andre enheten (HF3 §3.3: godkjenning på telefon mens handlingen initieres på PC); maskinvarebundet nøkkel, step-up-kanal `mobile`." }),
  watch: Object.freeze({ allowed: true, interim: false, rationale: "HF3 §3.3 nevner klokken eksplisitt som andre enhet; nøkkelen er innrullert av eieren (billett). Klientvisningen av sammendraget (organisasjon, handling, mål, beløp) er MC-11 (PARTIAL)." }),
  mac: Object.freeze({ allowed: true, interim: true, rationale: "INTERIM: en skrivebordsagent kan signere som andre enhet til en telefon er rullet ut; nøkkelen ligger i en brukerprofil (svakere enn en maskinvarebundet nøkkel)." }),
  windows: Object.freeze({ allowed: true, interim: true, rationale: "INTERIM: som `mac` (skrivebordsagent; nøkkelen ligger i en brukerprofil, svakere enn en maskinvarebundet nøkkel)." }),
  web_browser: Object.freeze({ allowed: true, interim: true, rationale: "INTERIM: en nettleser (WebCrypto-nøkkel) kan signere som andre enhet til en telefon er rullet ut; svakest av de tillatte (nøkkelen ligger i nettleserlagring)." }),
  voice_gateway: Object.freeze({ allowed: false, interim: false, rationale: "Tjeneste-/portrolle: en talegateway er ingen menneskelig bekreftelse og har ikke en step-up-kanal." }),
  telegram_gateway: Object.freeze({ allowed: false, interim: false, rationale: "Tjeneste-/portrolle: en Telegram-bro er en transport, ikke en person som ser sammendraget." }),
  api_client: Object.freeze({ allowed: false, interim: false, rationale: "Skript-/CLI-klient: kan signere uten en menneskelig bekreftelse, så den kan aldri være den uavhengige andre enheten." }),
  service: Object.freeze({ allowed: false, interim: false, rationale: "Jobb-/tjenesteidentitet (`system`): ingen person bak signaturen." }),
  legacy_unknown: Object.freeze({ allowed: false, interim: false, rationale: "Uklassifisert enhet (etikett fra før WP-S1): typen er ikke bekreftet av en eier-handling." })
});

/** Er typen tillatt som andre enhet? Fail closed: en verdi utenfor den lukkede listen er aldri tillatt. */
export function secondDeviceKindAllowed(kind: unknown): boolean {
  return typeof kind === "string" && (DEVICE_KINDS as readonly string[]).includes(kind) && SECOND_DEVICE_KIND_TABLE[kind as DeviceKind].allowed;
}

/** Interne kodene (revisjon/logg/test); porten svarer utad kun `second_device_invalid`. Aldri tokens, nøkler eller verdier. */
export const SECOND_DEVICE_DENIAL_CODES = [
  "input_invalid", "binding_mismatch", "same_device_as_primary", "not_registered", "tenant_mismatch", "not_owned_by_approver", "primary_unavailable", "no_key", "same_key_as_primary",
  "revoked", "not_trusted", "kind_not_allowed", "bad_signature", "signed_at_invalid", "signed_in_future", "signed_before_issue", "signed_after_expiry", "approval_expired", "initiator_not_distinct", "lookup_failed"
] as const;
export type SecondDeviceDenialCode = (typeof SECOND_DEVICE_DENIAL_CODES)[number];

/** Det de signerte bytene bærer (parset FRA bytene beviset ble signert over, aldri fra en påstand ved siden av). */
export interface SecondDeviceBinding {
  readonly tenant_id: string;
  readonly approving_device_id: string;
  readonly approver_person_id: string;
  readonly nonce: string;
  readonly request_digest: string;
  readonly issued_at_ms: number;
  readonly expires_at_ms: number;
}

const BindingSchema = z
  .object({
    tenant_id: z.string().min(1).max(256),
    approving_device_id: z.string().min(1).max(256),
    approver_person_id: z.string().min(1).max(256),
    nonce: z.string().min(16).max(128),
    request_digest: z.string().regex(/^[0-9a-f]{64}$/),
    issued_at: z.string().datetime(),
    expires_at: z.string().datetime(),
    second_device_evidence: z.null()
  })
  .passthrough();

/**
 * Parser `approvalV2SecondDeviceBytes`: domeneprefikset + linjeskift + kanonisk JSON. Returnerer bindingen, eller `null` når bytene ikke er i denne formen (feil domene, ugyldig JSON, mangler et felt, eller bærer et bevis: den andre enheten signerer
 * ALDRI en nyttelast med beviset i). Hovedsignaturen dekker selve beviset; den andre enhetens signatur dekker alt UNNTATT beviset.
 */
export function parseSecondDeviceSigningBytes(bytes: Buffer): SecondDeviceBinding | null {
  try {
    const text = bytes.toString("utf8");
    const prefix = `${APPROVAL_V2_SECOND_DEVICE_DOMAIN}\n`;
    if (!text.startsWith(prefix)) return null;
    const parsed = BindingSchema.safeParse(JSON.parse(text.slice(prefix.length)));
    if (!parsed.success) return null;
    const v = parsed.data;
    return { tenant_id: v.tenant_id, approving_device_id: v.approving_device_id, approver_person_id: v.approver_person_id, nonce: v.nonce, request_digest: v.request_digest, issued_at_ms: new Date(v.issued_at).getTime(), expires_at_ms: new Date(v.expires_at).getTime() };
  } catch {
    return null;
  }
}

/** Raden for den andre enheten slik databasen sa det (ÉN lesing). */
export interface SecondDeviceCandidate {
  readonly tenant_id: string;
  readonly person_id: string;
  readonly device_id: string;
  readonly device_kind: unknown;
  readonly revoked: boolean;
  /** SHA-256 (hex) av nøkkelens PEM; `null` = ingen (gyldig) nøkkel. */
  readonly key_fingerprint: string | null;
  /** Enhetens tillit (MC-4a); `null` = kunne ikke leses (behandles som `revoked`). */
  readonly trust: DeviceTrustFacts | null;
  /** Er signaturen over `signing_bytes` gyldig Ed25519 med enhetens nøkkel? Regnet av kalleren (kryptografi bor i implementasjonen). */
  readonly signature_ok: boolean;
}

export interface SecondDevicePrimary {
  readonly device_id: string;
  readonly key_fingerprint: string | null;
}

export interface SecondDeviceRequest {
  readonly tenant_id: string;
  readonly primary_device_id: string;
  readonly approver_person_id: string;
  readonly evidence: SecondDeviceEvidence;
}

export type SecondDeviceVerdictInternal = { readonly ok: true } | { readonly ok: false; readonly code: SecondDeviceDenialCode };

const fail = (code: SecondDeviceDenialCode): SecondDeviceVerdictInternal => ({ ok: false, code });

/**
 * Avgjørelsen over faktaene (REN, kaster aldri). Fast rekkefølge (første brudd vinner): input/binding -> (a) registrert og eid av godkjenneren -> (b) forskjellig nøkkel -> (c) tilbakekalt/tillit/posture -> (d) type -> (e) signatur -> (f) tid.
 * `candidate = null` er en enhet som ikke finnes i tenanten. `primary = null` eller en hovedenhet uten nøkkel er `primary_unavailable` (nøkkelnivå-sammenligningen kan ikke gjøres: fail closed).
 */
export function evaluateSecondDeviceEvidence(args: {
  readonly request: SecondDeviceRequest;
  readonly binding: SecondDeviceBinding | null;
  readonly candidate: SecondDeviceCandidate | null;
  readonly primary: SecondDevicePrimary | null;
  readonly now_ms: number;
  readonly trustPolicy?: DeviceTrustPolicy | undefined;
}): SecondDeviceVerdictInternal {
  const { request, binding, candidate, primary } = args;
  if (!Number.isFinite(args.now_ms)) return fail("input_invalid");
  // (g) Beviset er bundet til nyttelasten: bytene det er signert over MÅ stemme med forespørselen (tenant, hovedenhet, godkjenner), og beviset kan ikke være hovedenheten selv.
  if (binding === null) return fail("binding_mismatch");
  if (binding.tenant_id !== request.tenant_id || binding.approving_device_id !== request.primary_device_id || binding.approver_person_id !== request.approver_person_id) return fail("binding_mismatch");
  if (!Number.isFinite(binding.issued_at_ms) || !Number.isFinite(binding.expires_at_ms)) return fail("binding_mismatch");
  if (request.evidence.device_id === request.primary_device_id) return fail("same_device_as_primary");
  // (a) registrert i forespørselens tenant og eid av godkjenneren.
  if (candidate === null) return fail("not_registered");
  if (candidate.device_id !== request.evidence.device_id) return fail("not_registered");
  if (candidate.tenant_id !== request.tenant_id) return fail("tenant_mismatch");
  if (candidate.person_id !== request.approver_person_id) return fail("not_owned_by_approver");
  // (b) forskjellig fra hovedenheten på nøkkelnivå.
  if (primary === null || primary.key_fingerprint === null || primary.device_id !== request.primary_device_id) return fail("primary_unavailable");
  if (candidate.key_fingerprint === null) return fail("no_key");
  if (candidate.device_id === primary.device_id || candidate.key_fingerprint === primary.key_fingerprint) return fail("same_key_as_primary");
  // (c) ikke tilbakekalt, `trusted`, posture fersk (klasse D = `signed`, samme tabell som hovedenheten).
  if (candidate.revoked) return fail("revoked");
  const trust = evaluateGrantTrust(candidate.trust ?? { state: "revoked", device_kind_source: null, evidence: [] }, "signed", args.now_ms, args.trustPolicy ?? DEFAULT_DEVICE_TRUST_POLICY);
  if (!trust.allowed) return fail("not_trusted");
  // (d) enhetstypen er tillatt som andre enhet.
  if (!secondDeviceKindAllowed(candidate.device_kind)) return fail("kind_not_allowed");
  // (e) signaturen.
  if (!candidate.signature_ok) return fail("bad_signature");
  // (f) tid: `signed_at` parses strengt, ikke i fremtiden (utover avviket), ikke før nyttelasten fantes (utover avviket) og ikke etter godkjenningens utløp.
  const signedAt = Date.parse(request.evidence.signed_at);
  if (!Number.isFinite(signedAt)) return fail("signed_at_invalid");
  if (args.now_ms >= binding.expires_at_ms) return fail("approval_expired");
  if (signedAt > args.now_ms + SECOND_DEVICE_MAX_CLOCK_SKEW_MS) return fail("signed_in_future");
  if (signedAt < binding.issued_at_ms - SECOND_DEVICE_MAX_CLOCK_SKEW_MS) return fail("signed_before_issue");
  if (signedAt > binding.expires_at_ms) return fail("signed_after_expiry");
  return { ok: true };
}
