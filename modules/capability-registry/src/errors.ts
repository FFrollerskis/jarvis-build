import type { ErrorCode } from "@jarvis/contracts";

/**
 * WP-EV18: feil fra registeret. Hver feil har en LUKKET `reason` (aldri fritekst fra en kaller) og en stabil DX0-kode (`packages/contracts/src/error-codes.ts`). Kodene er gjenbrukt fra de eksisterende navnerommene
 * (AUTH_TENANT, LEARNING_EVAL, SECURITY, DB_DATA, og WORKER_INFRA for en katalogport som ikke svarer): ingen ny DX0-kode er innført (en ny kode krever en snapshot-oppdatering hos DX0). Tabellen er TOTAL over `REGISTRY_REASONS` (typesystemet og en test).
 *
 * Databasen (migrasjon 284) bruker SAMME `reason`-ord i meldingen `capability_registry:<reason>`, så en trigger-avvisning kan føres tilbake til samme årsak (`reasonFromDatabaseError`).
 */
export const REGISTRY_REASONS = [
  // registrering
  "spec_invalid", "slug_taken", "slug_reserved", "key_reserved", "skill_unknown", "version_unknown", "version_exists", "version_not_increasing", "tool_ref_unknown", "class_understated", "e3_rejected", "e3_frozen",
  "eval_suite_required", "catalog_invalid", "catalog_empty", "catalog_unavailable", "tenant_invalid",
  // overgang
  "edge_illegal", "from_state_mismatch", "actor_not_allowed", "learning_cannot_transition", "seed_not_allowed", "e2_requires_owner", "second_active_version",
  // bevis
  "evidence_missing", "evidence_invalid", "evidence_kind_mismatch", "sandbox_credential_scope", "eval_digest_mismatch", "eval_failed", "canary_failed",
  // godkjenning
  "approval_missing", "approval_rejected", "approval_malformed", "approval_expired", "approval_not_yet_valid", "approval_binding_mismatch", "approval_replayed", "approval_not_applicable",
  "approver_not_owner", "approver_actor_mismatch", "tenant_mismatch",
  // samtidighet og integritet
  "concurrent_transition", "idempotency_conflict", "chain_broken", "spec_hash_mismatch", "database_constraint", "tenant_context_mismatch", "store_error",
  // gjennomgangsforespørsler
  "review_actor_not_allowed", "review_target_unknown"
] as const;
export type RegistryReason = (typeof REGISTRY_REASONS)[number];

export const REGISTRY_ERROR_CODES: Readonly<Record<RegistryReason, ErrorCode>> = Object.freeze({
  spec_invalid: "DB_DATA.CONSTRAINT_VIOLATION",
  slug_taken: "DB_DATA.DUPLICATE_DATA",
  slug_reserved: "DB_DATA.CONSTRAINT_VIOLATION",
  key_reserved: "DB_DATA.CONSTRAINT_VIOLATION",
  skill_unknown: "DB_DATA.STALE_DATA",
  version_unknown: "DB_DATA.STALE_DATA",
  version_exists: "DB_DATA.DUPLICATE_DATA",
  version_not_increasing: "DB_DATA.CONSTRAINT_VIOLATION",
  tool_ref_unknown: "DB_DATA.STALE_DATA",
  class_understated: "AUTH_TENANT.POLICY_DENY",
  e3_rejected: "AUTH_TENANT.POLICY_DENY",
  e3_frozen: "AUTH_TENANT.POLICY_DENY",
  eval_suite_required: "LEARNING_EVAL.BAD_CANDIDATE",
  catalog_invalid: "DB_DATA.CONSTRAINT_VIOLATION",
  catalog_empty: "DB_DATA.CONSTRAINT_VIOLATION",
  // Katalogporten (en annen komponent) kastet eller svarte ikke lesbart: ukjent er aldri OK (samme kode som `appendEventV2` bruker for en vakt som ikke lar seg vurdere), og et nytt forsøk senere er riktig.
  catalog_unavailable: "WORKER_INFRA.STATE_UNKNOWN",
  tenant_invalid: "DB_DATA.CONSTRAINT_VIOLATION",
  edge_illegal: "AUTH_TENANT.POLICY_DENY",
  from_state_mismatch: "DB_DATA.DEADLOCK",
  actor_not_allowed: "AUTH_TENANT.APPROVER_NOT_AUTHORIZED",
  learning_cannot_transition: "AUTH_TENANT.APPROVER_NOT_AUTHORIZED",
  seed_not_allowed: "AUTH_TENANT.APPROVER_NOT_AUTHORIZED",
  e2_requires_owner: "AUTH_TENANT.APPROVER_NOT_AUTHORIZED",
  second_active_version: "AUTH_TENANT.POLICY_DENY",
  evidence_missing: "LEARNING_EVAL.BAD_CANDIDATE",
  evidence_invalid: "LEARNING_EVAL.BAD_CANDIDATE",
  evidence_kind_mismatch: "LEARNING_EVAL.BAD_CANDIDATE",
  sandbox_credential_scope: "AUTH_TENANT.POLICY_DENY",
  eval_digest_mismatch: "LEARNING_EVAL.SKILL_DRIFT",
  eval_failed: "LEARNING_EVAL.BAD_CANDIDATE",
  canary_failed: "LEARNING_EVAL.BAD_CANDIDATE",
  approval_missing: "AUTH_TENANT.APPROVAL_MISSING",
  approval_rejected: "AUTH_TENANT.APPROVAL_MALFORMED",
  approval_malformed: "AUTH_TENANT.APPROVAL_MALFORMED",
  approval_expired: "AUTH_TENANT.APPROVAL_EXPIRED",
  approval_not_yet_valid: "AUTH_TENANT.APPROVAL_NOT_YET_VALID",
  approval_binding_mismatch: "AUTH_TENANT.APPROVAL_BINDING_MISMATCH",
  approval_replayed: "AUTH_TENANT.APPROVAL_REPLAYED",
  approval_not_applicable: "AUTH_TENANT.APPROVAL_BINDING_MISMATCH",
  approver_not_owner: "AUTH_TENANT.APPROVER_NOT_AUTHORIZED",
  approver_actor_mismatch: "AUTH_TENANT.APPROVER_NOT_AUTHORIZED",
  tenant_mismatch: "AUTH_TENANT.WRONG_ORG",
  concurrent_transition: "DB_DATA.DEADLOCK",
  idempotency_conflict: "DB_DATA.DUPLICATE_DATA",
  chain_broken: "SECURITY.TAMPER_DETECTED",
  spec_hash_mismatch: "SECURITY.TAMPER_DETECTED",
  database_constraint: "DB_DATA.CONSTRAINT_VIOLATION",
  tenant_context_mismatch: "DB_DATA.RLS_DENY",
  store_error: "DB_DATA.CONSTRAINT_VIOLATION",
  review_actor_not_allowed: "AUTH_TENANT.APPROVER_NOT_AUTHORIZED",
  review_target_unknown: "DB_DATA.STALE_DATA"
});

const REASON_SET: ReadonlySet<string> = new Set(REGISTRY_REASONS);
export const isRegistryReason = (value: unknown): value is RegistryReason => typeof value === "string" && REASON_SET.has(value);

/** Kun korte, trygge tokens kan stå i en feilmelding (aldri en rå verdi fra en kaller). */
const SAFE_DETAIL = /^[A-Za-z0-9_.:>|-]{1,80}$/;

export class CapabilityRegistryError extends Error {
  readonly reason: RegistryReason;
  readonly detail: string | null;

  constructor(reason: RegistryReason, detail?: string) {
    const safe = detail !== undefined && SAFE_DETAIL.test(detail) ? detail : null;
    super(`capability_registry:${reason}${safe !== null ? `:${safe}` : ""}`);
    this.name = "CapabilityRegistryError";
    this.reason = reason;
    this.detail = safe;
  }

  /** Stabil DX0-kode for årsaken. */
  get code(): ErrorCode {
    return REGISTRY_ERROR_CODES[this.reason];
  }
}

const DB_MESSAGE = /^capability_registry:([a-z0-9_]{1,60})/;

/** Ordet databasen la i en trigger-melding (`capability_registry:<reason>`), eller null når meldingen ikke er vår. */
export function reasonFromDatabaseError(error: unknown): RegistryReason | null {
  const message = typeof error === "object" && error !== null && "message" in error ? (error as { message: unknown }).message : null;
  if (typeof message !== "string") return null;
  const word = DB_MESSAGE.exec(message)?.[1];
  return word !== undefined && isRegistryReason(word) ? word : null;
}
