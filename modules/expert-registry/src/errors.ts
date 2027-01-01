/**
 * WP-EX0b: LUKKEDE feilkoder for registeret. En feil bærer kun en kode fra denne listen og et kort, lukket `detail`-token (aldri pakketekst, aldri databasens melding, aldri en verdi fra kallerens input): pakketekst er ubetrodd DATA
 * og skal ikke kunne havne i en logg, en revisjon, en feilmelding eller en prompt via en feil.
 */
export const REGISTRY_ERROR_CODES = [
  // bruk og konfigurasjon
  "expertise_disabled",
  "flag_invalid",
  "invalid_input",
  // innsending
  "pack_too_large",
  "secret_in_pack",
  "compile_rejected",
  "scope_unresolvable",
  "expert_identity_mismatch",
  "previous_required",
  "previous_not_found",
  "idempotency_conflict",
  // eval-evidens og suite-kjede (del b)
  "dossier_invalid",
  "dossier_version_mismatch",
  "task_content_mismatch",
  "ref_unresolvable",
  "model_unregistered",
  "suite_chain_dropped",
  "suite_chain_mismatch",
  "suite_chain_missing",
  "suite_version_regressed",
  "suite_content_changed",
  // publisering (del b)
  "constitution_not_verified",
  "target_scope_mismatch",
  "publication_rejected",
  "eval_gate_failed",
  "domain_unclassified",
  "professional_review_required",
  "approval_nonce_unsupported",
  "authority_denied",
  // verifikasjon av kilder, rettigheter og injeksjon (WP-EX4, bak JARVIS_EXPERT_VERIFY)
  "verification_rejected",
  "verification_unavailable",
  "injection_review_rejected",
  "injection_review_unavailable",
  // revisjonsankeret kunne ikke leses tilbake slik det ble skrevet (publisering og `verified` rulles tilbake)
  "anchor_unverified",
  // lesing og integritet
  "version_unknown",
  "version_recalled",
  "expert_unknown",
  "integrity_failed",
  "tenant_mismatch",
  "chain_broken",
  // databasevernene (trigger- og CHECK-årsaker)
  "append_only",
  "delete_forbidden",
  "pack_not_json",
  "pack_shape",
  "content_binding_mismatch",
  "expert_without_version",
  "version_without_registration",
  "projection_incomplete",
  "space_mismatch",
  "already_registered",
  "not_registered",
  "recalled_is_final",
  "already_published",
  "dossier_missing",
  "approval_missing",
  "approval_replayed",
  "recall_event_missing",
  "tenant_context_mismatch",
  "expert_not_visible",
  "version_exists",
  "concurrent_write",
  "database_constraint",
  "store_error"
] as const;

export type RegistryErrorCode = (typeof REGISTRY_ERROR_CODES)[number];

/** Et lukket detail-token (`a-z0-9_:.-`, høyst 60 tegn): alt annet erstattes av `invalid`, så en feil aldri kan bære fritekst. */
const DETAIL_PATTERN = /^[a-z0-9][a-z0-9_.:-]{0,59}$/;

export class RegistryError extends Error {
  readonly code: RegistryErrorCode;
  readonly detail: string | null;

  constructor(code: RegistryErrorCode, detail?: string) {
    const safe = detail === undefined ? null : DETAIL_PATTERN.test(detail) ? detail : "invalid";
    super(safe === null ? code : `${code}:${safe}`);
    this.name = "RegistryError";
    this.code = code;
    this.detail = safe;
  }
}

export const isRegistryError = (error: unknown): error is RegistryError => error instanceof RegistryError;

const TRIGGER_PREFIX = "expert_registry:";
const KNOWN_TRIGGER_REASONS: ReadonlySet<string> = new Set<RegistryErrorCode>([
  "append_only", "delete_forbidden", "pack_not_json", "pack_shape", "content_binding_mismatch", "expert_identity_mismatch", "expert_unknown", "expert_without_version", "version_without_registration",
  "projection_incomplete", "version_unknown", "space_mismatch", "already_registered", "not_registered", "recalled_is_final", "already_published", "dossier_missing", "approval_missing",
  "recall_event_missing", "tenant_context_mismatch", "expert_not_visible"
]);

/** Årsaken fra en databasevakt (`expert_registry:<årsak> ...`), eller null. Databasens øvrige tekst gjengis aldri. */
export function reasonFromDatabaseError(error: unknown): RegistryErrorCode | null {
  const message = (error as { message?: unknown } | null)?.message;
  if (typeof message !== "string") return null;
  const at = message.indexOf(TRIGGER_PREFIX);
  if (at < 0) return null;
  const token = /^[a-z_]+/.exec(message.slice(at + TRIGGER_PREFIX.length))?.[0];
  return token !== undefined && KNOWN_TRIGGER_REASONS.has(token) ? (token as RegistryErrorCode) : null;
}

const SQLSTATE_FORMAT = /^[0-9A-Z]{5}$/;
const IDEMPOTENCY_CONSTRAINTS = new Set(["expert_version_transitions_idempotency_key", "expert_evals_idempotency_key", "expert_recall_events_idempotency_key"]);

/**
 * Oversetter en databasefeil til en lukket registerfeil: trigger-årsak, en kjent begrensning, eller `store_error:<SQLSTATE>` for alt annet. Databasens melding, `detail`, tilkoblingsstreng og verdier gjengis ALDRI (de kan bære kallerens verdier eller infrastruktur):
 * kun den lukkede årsaken og de fem tegnene i SQLSTATE.
 */
export function mapDatabaseError(error: unknown): unknown {
  if (error instanceof RegistryError) return error;
  const reason = reasonFromDatabaseError(error);
  if (reason !== null) return new RegistryError(reason);
  const e = error as { code?: unknown; constraint?: unknown; message?: unknown } | null;
  const constraint = typeof e?.constraint === "string" ? e.constraint : "";
  if (e?.code === "23505") {
    if (constraint === "expert_version_transitions_approval_once") return new RegistryError("approval_replayed");
    if (IDEMPOTENCY_CONSTRAINTS.has(constraint)) return new RegistryError("idempotency_conflict");
    if (constraint === "expert_versions_pkey") return new RegistryError("version_exists");
    // samme ekspert-id finnes allerede i det ANDRE minnerommet (den smale skrivetransaksjonen ser kun pakkens eget rom): primærnøkkelen på `experts` er siste skanse etter oppslaget i `service.ts`, og gir samme lukkede kode som det
    if (constraint === "experts_pkey") return new RegistryError("expert_identity_mismatch", "space");
    return new RegistryError("concurrent_write");
  }
  if (e?.code === "23514") return new RegistryError("database_constraint");
  if (e?.code === "42501" && typeof e.message === "string" && /row-level security/.test(e.message)) return new RegistryError("tenant_mismatch");
  return new RegistryError("store_error", typeof e?.code === "string" && SQLSTATE_FORMAT.test(e.code) ? e.code.toLowerCase() : "unknown");
}

/** Node-koder for en forbindelse som ikke kan brukes (nettverk og oppslag). En FROSSEN liste og `includes` i stedet for et register på modulnivå: listen er lukket, og en kode utenfor den er en programmeringsfeil. */
const NODE_CONNECTION_CODES: readonly string[] = Object.freeze(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ECONNABORTED"]);

/**
 * En databasefeil: `code` er en SQLSTATE fra serveren (fem tegn, store bokstaver og siffer) eller en av de lukkede Node-kodene for en forbindelse som ikke kan brukes (`ECONNREFUSED` o.l.). En `code`-streng i en annen form er IKKE en databasefeil: bibliotekfeil
 * som bærer en kode av egen art (f.eks. `CanonicalizationError`: `lone_surrogate`) og programmeringsfeil (`TypeError`, ...) skal komme høylytt frem eller avvises der de oppstår, ikke maskeres som `store_error`.
 */
export const isDriverError = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null) return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && (SQLSTATE_FORMAT.test(code) || NODE_CONNECTION_CODES.includes(code));
};
