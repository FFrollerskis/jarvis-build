import type { ResolutionScope, SecretRefRow, VaultAuditType, VaultEnvironment, VaultJobClass, VaultLocatorParts } from "@jarvis/contracts";

/**
 * WP-MC5b (HF3 MC-5 del b): porter og resultattyper for vault v2. Kjernen kjenner ikke leverandørens API-form (regel 3): Infisical ligger bak `OrgVaultReader` og `MachineIdentityProvider` (modules/tool-gateway), og registeret bak `SecretRefReader`.
 * INGEN type her bærer en hemmelighetsverdi utenom `OrgCredentialOutcome` (`kind: "value"`, kun i minnet, kun til gatewayen) og `VaultReadResult` (`found`).
 */

/** Hva Tool Gateway ber resolveren om. `credentialRef` er det verktøyet ba om (en statisk `credential_ref` eller en `secret_ref_id`); identiteten og jobben kommer fra den AUTENTISERTE konteksten, aldri fra parametere. */
export interface OrgCredentialRequest {
  readonly credentialRef: string;
  readonly identity: { readonly tenant_id: string; readonly person_id: string; readonly session_id?: string; readonly device_id?: string };
  /** Satt når kallet kommer fra en delegert jobb (jobbkontrakten); gir jobbklasse `background_job` og jobb-id. Den eldre formen: `jobScope` (under) går foran når begge er satt. */
  readonly job?: { readonly task_id: string };
  /**
   * B-M1 (fiks-runde 1): den AMBIENTE jobbklassen for kjeden kallet inngår i (et planlagt sveip = `scheduled`; en jobb = `background_job`; også for NØSTEDE kall uten egen jobbkontrakt). Settes av gatewayen fra `currentJobScope()` (aldri fra parametere).
   * Går foran `job` og prosessens standardklasse; resolveren validerer hele scopet (en ugyldig id er `scope_unavailable`). Utelatt = ingen jobb/sveip i kjeden: `job`, ellers prosessens standard.
   */
  readonly jobScope?: { readonly job_class: VaultJobClass; readonly job_id?: string };
  readonly tool?: { readonly tool_id: string; readonly action: string };
  readonly correlation?: { readonly task_id?: string; readonly trace_id?: string; readonly policy_decision_id?: string };
}

/**
 * `legacy` = refet er ikke styrt (eller modusen er `observe`): gatewayen bruker den eldre stien UENDRET. `value` = styrt og tillatt, verdien kun i minnet. `denied` = styrt og nektet; den ENE klientsikre koden (ingen orakel for hvorfor; de interne kodene
 * står kun i revisjonen).
 */
export type OrgCredentialOutcome =
  | { readonly kind: "legacy" }
  | { readonly kind: "value"; readonly value: string }
  | { readonly kind: "denied"; readonly reason: "credential_unavailable" };

export interface OrgCredentialResolver {
  readonly mode: "observe" | "enforce";
  /** Kaster aldri (en intern feil er `denied` i `enforce` og `legacy` i `observe`). */
  resolve(request: OrgCredentialRequest): Promise<OrgCredentialOutcome>;
}

/** Leser registeret (runtime-rollen, tenant-kontekst, RLS). Alle spørringer er tenant-bundet; en annen tenants rad er aldri synlig. */
export interface SecretRefReader {
  findById(tenantId: string, secretRefId: string): Promise<SecretRefRow | null>;
  /** Raden som styrer en statisk `credential_ref` for tenanten i miljøet (kun ikke-avviklede rader). */
  findByCredentialRef(tenantId: string, environment: VaultEnvironment, credentialRef: string): Promise<SecretRefRow | null>;
  /** Grov bruksregistrering: skriver `last_used_at` høyst én gang per intervall og ref. `true` = skrivingen skjedde. */
  touchUse(tenantId: string, secretRefId: string, minIntervalMs: number): Promise<boolean>;
}

export interface VaultAuditSubject {
  readonly tenant_id: string;
  readonly person_id: string;
  readonly session_id?: string;
  readonly device_id?: string;
}

export interface VaultAuditEntry {
  readonly type: VaultAuditType;
  readonly decision?: "ALLOW" | "DENY";
  /** Kun en fast kode (aldri fritekst). */
  readonly reason?: string;
  /** Kun faste koder, id-er og en kort lokator-hash. Aldri verdi, lokator, leverandørtekst eller PII. */
  readonly payload: Record<string, unknown>;
  readonly task_id?: string;
  readonly trace_id?: string;
}

export interface VaultAuditSink {
  record(subject: VaultAuditSubject, entry: VaultAuditEntry): Promise<void>;
}

// ------------------------------------------------------------------------------------------------------------------------------------------------ job-scopet maskinidentitet (K5)

export type IdentityDenial = "identity_unavailable" | "identity_expired" | "identity_revoked" | "scope_invalid";

/** En kortlevd identitet for NØYAKTIG ett scope. Tokenet nås kun via `token()` (aldri serialisert, aldri logget); en grant kan ikke brukes for et annet scope. */
export interface IdentityGrant {
  readonly scope: ResolutionScope;
  readonly scope_key: string;
  readonly expires_at_ms: number;
  token(): string;
}

export type IdentityAcquireResult = { readonly status: "granted"; readonly grant: IdentityGrant } | { readonly status: "denied"; readonly code: IdentityDenial };

/**
 * Port: token pr scope (kort levetid, bufret pr scope-nøkkel, single-flight, aldri delt mellom scope, aldri skrevet til disk/logg). En utløpt/tilbakekalt identitet gir `denied` - ALDRI en fallback til en bredere identitet.
 * `invalidate` forkaster det bufrede tokenet for scopet (etter en 401 fra hvelvet).
 */
export interface MachineIdentityProvider {
  acquire(scope: ResolutionScope): Promise<IdentityAcquireResult>;
  invalidate(scope: ResolutionScope): void;
}

// ------------------------------------------------------------------------------------------------------------------------------------------------ hvelv-leser (K1/K4)

export type VaultReadFailure =
  | "environment_mismatch" | "scope_mismatch" | "invalid_locator" | "invalid_value" | "auth_failed" | "forbidden" | "unreachable" | "http_error" | "invalid_response";

export type VaultReadResult =
  | { readonly status: "found"; readonly value: string }
  | { readonly status: "absent" }
  | { readonly status: "unavailable"; readonly reason: VaultReadFailure };

/**
 * Port: leser ÉN verdi fra hvelvet med en grant for scopet. Leseren er bundet til ÉTT miljø og avviser en lokator for et annet miljø (og en grant for et annet scope enn lokatoren) FØR noe nettverkskall (forsvar i dybden, K4).
 * Hver feil er en av en lukket liste faste koder - aldri leverandørens tekst, en URL eller en verdi.
 */
export interface OrgVaultReader {
  readonly environment: VaultEnvironment;
  read(locator: VaultLocatorParts, grant: IdentityGrant): Promise<VaultReadResult>;
}

export type { VaultJobClass };
