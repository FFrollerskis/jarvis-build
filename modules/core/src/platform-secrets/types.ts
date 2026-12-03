/**
 * WP-MC5a (HF3 MC-5 del a, D-MC-33/D-MC-36): typer og LUKKEDE vokabularer for Platform Secret Registry. KUN metadata: ingen type her kan baere en hemmelighetsverdi.
 * Vokabularene speiles av CHECK-constraints i migrasjon 172/173 (en test sammenligner dem mot katalogen, saa kode og skjema ikke driver fra hverandre).
 * Plattformplanet har ingen tenant (HF3 ss 1.3): ingen tenant_id og ingen RLS; isolasjonen er en egen DB-rolle (`jarvis_platform`).
 */
export const PLATFORM_ENVIRONMENTS = ["dev", "staging", "prod", "recovery"] as const;
export type PlatformEnvironment = (typeof PLATFORM_ENVIRONMENTS)[number];

/** HF3 ss 5.3 `category`. */
export const PLATFORM_CATEGORIES = ["identity", "db", "deploy", "host", "dns", "backup", "monitoring"] as const;
export type PlatformCategory = (typeof PLATFORM_CATEGORIES)[number];

/** HF3 ss 5.3 `owner_role`: hvem som kan administrere livssyklusen. */
export const PLATFORM_OWNER_ROLES = ["platform_owner", "platform_operator", "recovery_custodian"] as const;
export type PlatformOwnerRole = (typeof PLATFORM_OWNER_ROLES)[number];

/** Hvor VERDIEN bor: i platform-vault (peker i registeret), eller som en rot-hemmelighet som ikke kan ligge i vaulten den beskytter. */
export const PLATFORM_STORAGES = ["platform_vault", "host_env", "offline_escrow"] as const;
export type PlatformStorage = (typeof PLATFORM_STORAGES)[number];

/** HF3 ss 5.3/5.4: A/B/C/D eller `special` (root/master/recovery: ingen blind kalenderrotasjon). */
export const PLATFORM_RISK_CLASSES = ["A", "B", "C", "D", "special"] as const;
export type PlatformRiskClass = (typeof PLATFORM_RISK_CLASSES)[number];
export type CalendarRiskClass = Exclude<PlatformRiskClass, "special">;

/** HF3 ss 5.3 `rotation_policy`: maks alder / event-driven / provider-spesifikk (+ `runbook_only` for special). */
export const PLATFORM_ROTATION_POLICIES = ["max_age", "event_driven", "provider_specific", "runbook_only"] as const;
export type PlatformRotationPolicy = (typeof PLATFORM_ROTATION_POLICIES)[number];

/** HF3 ss 5.3 `break_glass_policy`: hvilken prosedyre som gjelder for noedtilgang, slik at ingen konto har varige superrettigheter. */
export const PLATFORM_BREAK_GLASS_POLICIES = ["none", "two_person", "offline_escrow", "runbook"] as const;
export type PlatformBreakGlassPolicy = (typeof PLATFORM_BREAK_GLASS_POLICIES)[number];

export const PLATFORM_STATUSES = ["active", "not_migrated", "rotation_due", "retired"] as const;
export type PlatformStatus = (typeof PLATFORM_STATUSES)[number];

/** Aarsaker til at rotasjon kreves: `max_age` er kalenderen (settes av svepet), resten er hendelser (D-MC-36). */
export const PLATFORM_ROTATION_REASONS = ["max_age", "leak_suspected", "owner_change", "offboarding", "permission_change", "incident", "compromise_suspected", "provider_notice", "manual"] as const;
export type PlatformRotationReason = (typeof PLATFORM_ROTATION_REASONS)[number];

export const PLATFORM_AUDIT_EVENTS = [
  "registered", "updated", "rotation_required", "rotation_event_noted", "rotated", "migrated", "legacy_removed", "retired", "used", "use_denied", "rotation_policy_changed"
] as const;
export type PlatformAuditEvent = (typeof PLATFORM_AUDIT_EVENTS)[number];

/** Feltnavn som kan staa i `changed_fields` (kun NAVN). `max_age_days` gjelder policytabellen. */
export const PLATFORM_AUDIT_FIELDS = [
  "category", "display_name", "purpose", "owner_role", "storage", "vault_path", "vault_key", "legacy_ref", "legacy_removed_at", "allowed_services", "risk_class", "rotation_policy",
  "max_age_days_override", "break_glass_policy", "status", "rotation_due_reason", "last_rotated_at", "last_used_at", "last_used_by_service", "retired_at", "max_age_days"
] as const;
export type PlatformAuditField = (typeof PLATFORM_AUDIT_FIELDS)[number];

/**
 * LUKKET tjenestevokabular (fiks-runde 1, A-F2): `allowed_services` og `last_used_by_service` kan KUN inneholde disse navnene. Speiles ordrett av CHECK `platform_secret_registry_services_ck` og
 * `platform_secret_registry_last_used_by_ck` (en test sammenligner mot katalogen). Et nytt navn krever en ny migrasjon (bevisst: en tjeneste faar ikke tilgang til plattformhemmeligheter ved en skrivefeil).
 * Ingen tenant-runtime-tjeneste er med (D-MC-33: plattformens hemmeligheter er aldri naabare for normal tenant agent runtime).
 */
export const PLATFORM_SERVICES = ["platform-plane", "migrate", "deploy-pipeline", "infisical", "postgres", "langfuse"] as const;
export type PlatformService = (typeof PLATFORM_SERVICES)[number];

/** Tenant-runtime-tjenester: gir en egen, tydelig feilkode (`tenant_runtime_service`) i stedet for den generelle `unknown_service` (de er allerede utelukket av det lukkede vokabularet over). */
export const TENANT_RUNTIME_SERVICES = [
  "api", "worker", "voice", "voice-gateway", "browser", "browser-gateway", "tenant-worker", "tenant-runtime", "jarvis-app", "jarvis-api", "jarvis-worker", "jarvis-runtime"
] as const;

/** En rad i `platform_secret_registry`. Ingen verdi, aldri. */
export interface PlatformSecretEntry {
  platform_secret_id: string;
  environment: PlatformEnvironment;
  category: PlatformCategory;
  display_name: string;
  purpose: string;
  owner_role: PlatformOwnerRole;
  storage: PlatformStorage;
  vault_path: string | null;
  vault_key: string | null;
  legacy_ref: string | null;
  legacy_removed_at: Date | null;
  allowed_services: string[];
  risk_class: PlatformRiskClass;
  rotation_policy: PlatformRotationPolicy;
  max_age_days_override: number | null;
  break_glass_policy: PlatformBreakGlassPolicy;
  status: PlatformStatus;
  rotation_due_reason: PlatformRotationReason | null;
  last_rotated_at: Date | null;
  last_used_at: Date | null;
  last_used_by_service: string | null;
  retired_at: Date | null;
  version: number;
  created_at: Date;
  updated_at: Date;
  created_by: string;
  updated_by: string;
}

/** Hvem som gjorde noe (regel 4: alt merket med aktoer, kilde og task_id/session_id). Plattform-planet er ikke en tenant, saa det finnes ingen tenant-dimensjon. */
export interface PlatformActor {
  kind: "person" | "system" | "service";
  id: string;
  source: string;
  task_id: string | null;
  session_id: string | null;
  /** `kind:id` - lagres som created_by/updated_by. */
  label: string;
}
