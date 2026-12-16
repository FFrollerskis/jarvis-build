/**
 * WP-MC4b (HF3 MC-4 del b, LG7, §4.2, K7): SUCCESSION (nødarv). REN logikk: de lukkede listene (trigger, bevis, capabilities), startkontrollen, kvorumet og en `simulateSuccession` (tørrkjøring med injisert klokke) som er grunnlaget for den årlige driften (EXTERNAL; sjekkliste i runbooken). Succession er SAMME tilstandsmaskin som en
 * vanlig recovery (`kind = succession`), men strengere: en dokumentert trigger fra en LUKKET liste og et bevis (kun en kort referanse, aldri innholdet), minst TO godkjenninger fra distinkte custodians (distinkte personer OG distinkte enheter/nøkler), en lengre nedkjøling (gulv 24 t, standard 72 t),
 * varsel til ALLE org-eiere (subjektet er en eier og får koden for å avbryte), og en LUKKET mengde capabilities som ALLTID utløper (`capability_expires_at`, høyst 30 døgn): custodianen får aldri en varig owner-rolle. Ingen rute: kun tjenesten og ops-CLI. Krever `JARVIS_MC_RECOVERY=on` OG en eksplisitt aktivering per tenant.
 */
import { coolingOffSeconds, recoveryLifetimeSeconds } from "./recovery.ts";

export const SUCCESSION_TRIGGERS = ["owner_deceased", "owner_incapacitated", "owner_unreachable", "legal_ownership_transfer", "continuity_drill"] as const;
export type SuccessionTrigger = (typeof SUCCESSION_TRIGGERS)[number];

/** Hvilket slags bevis som ligger bak (KUN en kort referanse lagres i `proof_ref`, aldri dokumentet eller navnet). */
export const SUCCESSION_PROOF_KINDS = ["custodian_attestation", "legal_document_reference", "independent_contact_confirmation"] as const;
export type SuccessionProofKind = (typeof SUCCESSION_PROOF_KINDS)[number];

/**
 * Det LUKKEDE minimumssettet (HF3 §4.2: kun det som trengs for gjenoppretting/overføring). Ingen rolle og ingen «alt»: hver capability er en avgrenset handling. Settet er bevisst UTEN `owner`, `admin`, `manage_*` og lignende, og HVER tildeling utløper.
 */
export const SUCCESSION_CAPABILITIES = ["tenant_data_export", "backup_verify", "backup_restore", "credential_rotation", "audit_read", "device_enrollment"] as const;
export type SuccessionCapability = (typeof SUCCESSION_CAPABILITIES)[number];

export const SUCCESSION_MIN_CUSTODIANS = 2;
export const SUCCESSION_CAPABILITY_MAX_DAYS = 30;
export const SUCCESSION_CAPABILITY_DEFAULT_DAYS = 14;
export const SUCCESSION_PROOF_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export const SUCCESSION_AUDIT_TYPES = Object.freeze({
  tenant_enabled: "succession.tenant_enabled",
  tenant_disabled: "succession.tenant_disabled",
  custodian_added: "succession.custodian_added",
  custodian_removed: "succession.custodian_removed",
  started: "succession.started",
  completed: "succession.completed",
  capabilities_revoked: "succession.capabilities_revoked",
  simulated: "succession.simulated"
});

export function isSuccessionTrigger(value: unknown): value is SuccessionTrigger {
  return typeof value === "string" && (SUCCESSION_TRIGGERS as readonly string[]).includes(value);
}
export function isSuccessionProofKind(value: unknown): value is SuccessionProofKind {
  return typeof value === "string" && (SUCCESSION_PROOF_KINDS as readonly string[]).includes(value);
}
export function isSuccessionCapability(value: unknown): value is SuccessionCapability {
  return typeof value === "string" && (SUCCESSION_CAPABILITIES as readonly string[]).includes(value);
}

/** `proof_ref`: en kort referanse (mønsteret er det samme som CHECK i databasen: ingen lange alfanumeriske strenger som kan være en hemmelighet). */
export function isSuccessionProofRef(value: unknown): value is string {
  return typeof value === "string" && SUCCESSION_PROOF_REF_RE.test(value) && !/[A-Za-z0-9]{25,}/.test(value);
}

export type SuccessionStartCode =
  | "recovery_flag_off" | "tenant_not_enabled" | "trigger_invalid" | "proof_kind_invalid" | "proof_ref_invalid" | "subject_not_owner" | "custodians_insufficient" | "owner_not_notifiable" | "cooling_off_invalid";

export interface SuccessionStartFacts {
  /** `JARVIS_MC_RECOVERY=on` (kun tjenesten som komponerer flagget kan vite det). */
  readonly recovery_enabled: boolean;
  /** Tenantens eksplisitte aktivering (`succession_tenants.enabled`). */
  readonly tenant_enabled: boolean;
  readonly trigger: unknown;
  readonly proof_kind: unknown;
  readonly proof_ref: unknown;
  /** Er subjektet (personen det arves etter) en org-eier i tenanten? */
  readonly subject_is_owner: boolean;
  /** Antall AKTIVE custodians (distinkte personer) som ikke er subjektet. */
  readonly custodians_active: number;
  /** ALLE org-eiere i tenanten (også subjektet) og hvor mange av dem som har en brukbar kontakt: en succession startes aldri uten at HVER eier kan varsles (en eier uten kontakt kan ikke avbryte). */
  readonly owners_total: number;
  readonly owners_notifiable: number;
  readonly cooling_off_s: number | null;
}

/** Startkontrollen (REN; første brudd vinner): flagget, aktiveringen, triggeren, beviset, at subjektet er en eier, at det finnes nok custodians og at ALLE eiere kan varsles FØR noe opprettes. */
export function evaluateSuccessionStart(facts: SuccessionStartFacts): { readonly ok: true; readonly cooling_off_s: number } | { readonly ok: false; readonly code: SuccessionStartCode } {
  if (!facts.recovery_enabled) return { ok: false, code: "recovery_flag_off" };
  if (!facts.tenant_enabled) return { ok: false, code: "tenant_not_enabled" };
  if (!isSuccessionTrigger(facts.trigger)) return { ok: false, code: "trigger_invalid" };
  if (!isSuccessionProofKind(facts.proof_kind)) return { ok: false, code: "proof_kind_invalid" };
  if (!isSuccessionProofRef(facts.proof_ref)) return { ok: false, code: "proof_ref_invalid" };
  if (!facts.subject_is_owner) return { ok: false, code: "subject_not_owner" };
  if (!Number.isSafeInteger(facts.custodians_active) || facts.custodians_active < SUCCESSION_MIN_CUSTODIANS) return { ok: false, code: "custodians_insufficient" };
  if (!Number.isSafeInteger(facts.owners_total) || !Number.isSafeInteger(facts.owners_notifiable) || facts.owners_total < 1 || facts.owners_notifiable !== facts.owners_total) return { ok: false, code: "owner_not_notifiable" };
  const cooling = coolingOffSeconds("succession", facts.cooling_off_s);
  if (!cooling.ok) return { ok: false, code: "cooling_off_invalid" };
  return { ok: true, cooling_off_s: cooling.seconds };
}

export type SuccessionCapabilityCode = "capabilities_empty" | "capability_unknown" | "capability_duplicate" | "days_invalid" | "days_above_max";

/** Vurderer en capability-tildeling: en NÆRMEST tom og lukket liste (ingen duplikater, alle fra det lukkede settet) og en levetid fra 1 til 30 døgn. Aldri varig. */
export function evaluateSuccessionCapabilities(capabilities: unknown, days: unknown): { readonly ok: true; readonly capabilities: readonly SuccessionCapability[]; readonly days: number } | { readonly ok: false; readonly code: SuccessionCapabilityCode } {
  if (!Array.isArray(capabilities) || capabilities.length === 0) return { ok: false, code: "capabilities_empty" };
  const seen = new Set<string>();
  for (const capability of capabilities) {
    if (!isSuccessionCapability(capability)) return { ok: false, code: "capability_unknown" };
    if (seen.has(capability)) return { ok: false, code: "capability_duplicate" };
    seen.add(capability);
  }
  if (typeof days !== "number" || !Number.isSafeInteger(days) || days < 1) return { ok: false, code: "days_invalid" };
  if (days > SUCCESSION_CAPABILITY_MAX_DAYS) return { ok: false, code: "days_above_max" };
  return { ok: true, capabilities: capabilities as readonly SuccessionCapability[], days };
}

/** Er en tildeling gyldig NÅ (ikke tilbakekalt og ikke utløpt; utløpet er EKSKLUSIVT)? Ren; databasen har `capability_expires_at` NOT NULL og høyst 30 døgn. */
export function successionCapabilityActive(grant: { readonly revoked_at_ms: number | null; readonly expires_at_ms: number }, nowMs: number): boolean {
  return Number.isFinite(nowMs) && Number.isFinite(grant.expires_at_ms) && grant.revoked_at_ms === null && nowMs < grant.expires_at_ms;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// simulate (tørrkjøring med injisert klokke)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const SUCCESSION_CHECK_CODES = [
  "recovery_flag_on", "tenant_enabled", "trigger_valid", "proof_valid", "subject_is_owner", "custodians_min_two", "custodian_keys_distinct", "platform_channel_ready", "all_owners_notifiable", "cooling_off_valid", "capabilities_valid", "completion_feasible"
] as const;
export type SuccessionCheckCode = (typeof SUCCESSION_CHECK_CODES)[number];

export interface SuccessionSimulationInput {
  readonly now_ms: number;
  readonly recovery_enabled: boolean;
  readonly tenant_enabled: boolean;
  readonly trigger: unknown;
  readonly proof_kind: unknown;
  readonly proof_ref: unknown;
  readonly subject_is_owner: boolean;
  readonly custodians_active: number;
  /** Antall distinkte nøkkelavtrykk blant custodianenes betrodde enheter (kvorumet krever distinkte enheter). */
  readonly custodian_keys_distinct: number;
  readonly owners_total: number;
  readonly owners_notifiable: number;
  readonly platform_channel_ready: boolean;
  readonly cooling_off_s: number | null;
  /** Sekunder fra nedkjølingens slutt til custodianene har godkjent (standard 3600). */
  readonly approvals_after_cooling_s?: number;
  readonly capabilities?: readonly unknown[];
  readonly capability_days?: number;
}

/** Hver kontroll er BLOKKERENDE: svikter én, kan ikke en ekte succession startes (eller fullføres som planlagt). Det finnes ingen «advarsel»: en drift som ikke er klar skal rettes FØR behovet oppstår. */
export interface SuccessionCheck {
  readonly code: SuccessionCheckCode;
  readonly ok: boolean;
}

export interface SuccessionTimelineEntry {
  readonly state: "requested" | "notifying" | "cooling_off" | "awaiting_approval" | "approved" | "completed" | "expired";
  readonly at_ms: number;
}

export interface SuccessionSimulation {
  readonly ready: boolean;
  readonly checks: readonly SuccessionCheck[];
  /** Tidslinjen en vellykket succession ville fått, regnet fra `now_ms` (tom når noe blokkerer). */
  readonly timeline: readonly SuccessionTimelineEntry[];
  readonly earliest_completion_ms: number | null;
  readonly capabilities_expire_at_ms: number | null;
  /** Når en ubesvart recovery utløper (nedkjøling + godkjenningsvindu). */
  readonly expires_at_ms: number | null;
}

/**
 * Tørrkjøringen: samme regler som ekte start, uten at noe skrives eller sendes. Hver kontroll er en kode; `ready` = ALLE kontroller består. Tidslinjen er deterministisk fra den injiserte klokken (`now_ms`), nedkjølingen
 * (standard 72 t) og godkjenningstiden. En egen kontroll teller at ALLE org-eiere kan varsles (en eier uten kontakt får ikke koden for å avbryte, så en succession starter aldri uten).
 */
export function simulateSuccession(input: SuccessionSimulationInput): SuccessionSimulation {
  const start = evaluateSuccessionStart({
    recovery_enabled: input.recovery_enabled, tenant_enabled: input.tenant_enabled, trigger: input.trigger, proof_kind: input.proof_kind, proof_ref: input.proof_ref,
    subject_is_owner: input.subject_is_owner, custodians_active: input.custodians_active, owners_total: input.owners_total, owners_notifiable: input.owners_notifiable, cooling_off_s: input.cooling_off_s
  });
  const cooling = coolingOffSeconds("succession", input.cooling_off_s);
  const checks: SuccessionCheck[] = [
    { code: "recovery_flag_on", ok: input.recovery_enabled },
    { code: "tenant_enabled", ok: input.tenant_enabled },
    { code: "trigger_valid", ok: isSuccessionTrigger(input.trigger) },
    { code: "proof_valid", ok: isSuccessionProofKind(input.proof_kind) && isSuccessionProofRef(input.proof_ref) },
    { code: "subject_is_owner", ok: input.subject_is_owner },
    { code: "custodians_min_two", ok: Number.isSafeInteger(input.custodians_active) && input.custodians_active >= SUCCESSION_MIN_CUSTODIANS },
    { code: "custodian_keys_distinct", ok: Number.isSafeInteger(input.custodian_keys_distinct) && input.custodian_keys_distinct >= SUCCESSION_MIN_CUSTODIANS },
    { code: "platform_channel_ready", ok: input.platform_channel_ready },
    { code: "all_owners_notifiable", ok: Number.isSafeInteger(input.owners_total) && Number.isSafeInteger(input.owners_notifiable) && input.owners_total >= 1 && input.owners_notifiable === input.owners_total },
    { code: "cooling_off_valid", ok: cooling.ok }
  ];
  const grant = input.capabilities === undefined ? null : evaluateSuccessionCapabilities(input.capabilities, input.capability_days ?? SUCCESSION_CAPABILITY_DEFAULT_DAYS);
  if (grant !== null) checks.push({ code: "capabilities_valid", ok: grant.ok });
  const clockOk = Number.isFinite(input.now_ms);
  const blocked = !checks.every((check) => check.ok) || !start.ok || !cooling.ok || !clockOk;
  if (blocked) return { ready: false, checks, timeline: [], earliest_completion_ms: null, capabilities_expire_at_ms: null, expires_at_ms: null };
  const approvalsAfter = Number.isFinite(input.approvals_after_cooling_s) && (input.approvals_after_cooling_s as number) >= 0 ? (input.approvals_after_cooling_s as number) : 3_600;
  const coolingEnd = input.now_ms + cooling.seconds * 1000;
  const approved = coolingEnd + approvalsAfter * 1000;
  const lifetimeMs = recoveryLifetimeSeconds("succession", cooling.seconds) * 1000;
  // En godkjenningstid som ligger ved eller etter levetiden betyr at recoveryen utløper først: da er den ikke gjennomførbar slik den er planlagt.
  const feasible = approved < input.now_ms + lifetimeMs;
  const timeline: SuccessionTimelineEntry[] = feasible
    ? [
        { state: "requested", at_ms: input.now_ms }, { state: "notifying", at_ms: input.now_ms }, { state: "cooling_off", at_ms: input.now_ms },
        { state: "awaiting_approval", at_ms: coolingEnd }, { state: "approved", at_ms: approved }, { state: "completed", at_ms: approved }
      ]
    : [{ state: "requested", at_ms: input.now_ms }, { state: "notifying", at_ms: input.now_ms }, { state: "cooling_off", at_ms: input.now_ms }, { state: "awaiting_approval", at_ms: coolingEnd }, { state: "expired", at_ms: input.now_ms + lifetimeMs }];
  checks.push({ code: "completion_feasible", ok: feasible });
  return {
    ready: feasible,
    checks,
    timeline,
    earliest_completion_ms: feasible ? approved : null,
    capabilities_expire_at_ms: feasible && grant !== null && grant.ok ? approved + grant.days * 86_400_000 : null,
    expires_at_ms: input.now_ms + lifetimeMs
  };
}
