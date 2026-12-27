/**
 * WP-MC6b (HF3 §7): databaselaget for AI-grensen. Lesingen (runtime, `jarvis_app`) går i én tenant-transaksjon, så RLS skiller organisasjonene. Skriving av registeret og underdatabehandlerne er KUN for admin (CLI via `migrate`); runtime-rollen har ingen
 * rettighet til det, og kan i `org_model_policies` bare legge til `deny` (databasen håndhever det, migrasjon 182). En rad som ikke lar seg tolke kaster - porten gjør det til NEKT (fail closed), aldri til en stille tillatelse.
 */
import type pg from "pg";
import {
  AI_DATA_CLASSES,
  AI_ENDPOINT_HOST_RE,
  AI_EGRESS_SERVICES,
  AI_ORG_POLICY_DECISIONS,
  AI_ORG_POLICY_MAX_CLASSES,
  AI_ORG_POLICY_WILDCARD,
  AI_REGISTRY_VERIFICATION_STATUSES,
  AiOrgPolicyRowSchema,
  AiProviderRegistryRowSchema,
  AiSubprocessorRowSchema,
  PROVIDER_EVIDENCE_REF_RE,
  PROVIDER_SLUG_RE,
  aiProviderParent,
  type AiDataClass,
  type AiEgressFacts,
  type AiEgressService,
  type AiOrgPolicyDecision,
  type AiOrgPolicyRow,
  type AiProviderRegistryRow,
  type AiRegistryVerificationStatus,
  type AiSubprocessorRow
} from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { PROVIDER_VERIFICATION_COLUMNS, parseProviderRowsForEvaluation } from "../connections/store.ts";
import { orgFactsDbLimits, timeboxedPool } from "../org-runtime/timebox.ts";
import { AI_EGRESS_GATE_TIMEOUT_MS } from "./gate.ts";
import { containsSecret } from "../services/secret-scan.ts";
import { writeAudit } from "../services/audit-writer.ts";

export class AiEgressStoreError extends Error {
  constructor(readonly code: "invalid_row" | "invalid_input" | "unknown_entry" | "unknown_provider" | "version_conflict" | "open_requires_admin", readonly problems: readonly string[] = []) {
    super(`ai_egress_store:${code}${problems.length > 0 ? `:${problems.join(",")}` : ""}`);
    this.name = "AiEgressStoreError";
  }
}

const iso = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : "1970-01-01T00:00:00.000Z"; // en frist som ikke lar seg tolke er utløpt
};

const REGISTRY_COLUMNS =
  "provider_id, service, registry_version, locality, display_name, legal_entity, regions, dpa_status, transfer_basis, training_use, retention_terms, zero_retention, max_data_class, verification_status, verified_at, verification_expires_at, verification_owner, evidence_ref, enabled, endpoint_hosts, changed_by, change_reason, created_at";
const SUBPROCESSOR_COLUMNS =
  "subprocessor_id, version, provider_id, display_name, role, processing_location, transfer_review, verification_status, verified_at, verification_expires_at, verification_owner, evidence_ref, changed_by, change_reason, created_at";
const POLICY_COLUMNS = "tenant_id, policy_version, provider_id, decision, max_data_class, reason_code, changed_by, source, session_id, task_id, created_at";

export interface AiProviderRegistryRecord extends AiProviderRegistryRow {
  readonly display_name: string;
  readonly legal_entity: string | null;
  readonly regions: readonly string[];
  readonly dpa_status: string;
  readonly transfer_basis: string;
  readonly training_use: string;
  readonly retention_terms: string;
  readonly zero_retention: string;
  readonly verified_at: string | null;
  readonly verification_owner: string | null;
  readonly evidence_ref: string | null;
  readonly changed_by: string;
  readonly change_reason: string;
  readonly created_at: string;
}

export interface SubprocessorRecord extends AiSubprocessorRow {
  readonly version: number;
  readonly display_name: string;
  readonly role: string;
  readonly processing_location: string;
  readonly transfer_review: string;
  readonly verified_at: string | null;
  readonly verification_owner: string | null;
  readonly evidence_ref: string | null;
  readonly changed_by: string;
  readonly change_reason: string;
}

export interface OrgModelPolicyRecord extends AiOrgPolicyRow {
  readonly tenant_id: string;
  readonly reason_code: string;
  readonly changed_by: string;
  readonly source: string;
  readonly session_id: string | null;
  readonly task_id: string | null;
  readonly created_at: string;
}

function toRegistryRecord(raw: Record<string, unknown>): AiProviderRegistryRecord {
  const parsed = AiProviderRegistryRowSchema.safeParse({ ...raw, verification_expires_at: iso(raw["verification_expires_at"]) });
  if (!parsed.success) throw new AiEgressStoreError("invalid_row");
  return {
    ...parsed.data,
    display_name: String(raw["display_name"]),
    legal_entity: (raw["legal_entity"] as string | null) ?? null,
    regions: (raw["regions"] as string[] | null) ?? [],
    dpa_status: String(raw["dpa_status"]),
    transfer_basis: String(raw["transfer_basis"]),
    training_use: String(raw["training_use"]),
    retention_terms: String(raw["retention_terms"]),
    zero_retention: String(raw["zero_retention"]),
    verified_at: iso(raw["verified_at"]),
    verification_owner: (raw["verification_owner"] as string | null) ?? null,
    evidence_ref: (raw["evidence_ref"] as string | null) ?? null,
    changed_by: String(raw["changed_by"]),
    change_reason: String(raw["change_reason"]),
    created_at: iso(raw["created_at"]) ?? ""
  };
}

function toSubprocessorRecord(raw: Record<string, unknown>): SubprocessorRecord {
  const parsed = AiSubprocessorRowSchema.safeParse({ subprocessor_id: raw["subprocessor_id"], provider_id: raw["provider_id"] ?? null, verification_status: raw["verification_status"], verification_expires_at: iso(raw["verification_expires_at"]) });
  if (!parsed.success) throw new AiEgressStoreError("invalid_row");
  return {
    ...parsed.data,
    version: Number(raw["version"]),
    display_name: String(raw["display_name"]),
    role: String(raw["role"]),
    processing_location: String(raw["processing_location"]),
    transfer_review: String(raw["transfer_review"]),
    verified_at: iso(raw["verified_at"]),
    verification_owner: (raw["verification_owner"] as string | null) ?? null,
    evidence_ref: (raw["evidence_ref"] as string | null) ?? null,
    changed_by: String(raw["changed_by"]),
    change_reason: String(raw["change_reason"])
  };
}

function toPolicyRecord(raw: Record<string, unknown>): OrgModelPolicyRecord {
  const parsed = AiOrgPolicyRowSchema.safeParse({ policy_version: raw["policy_version"], provider_id: raw["provider_id"], decision: raw["decision"], max_data_class: raw["max_data_class"] ?? null });
  if (!parsed.success) throw new AiEgressStoreError("invalid_row");
  return {
    ...parsed.data,
    tenant_id: String(raw["tenant_id"]),
    reason_code: String(raw["reason_code"]),
    changed_by: String(raw["changed_by"]),
    source: String(raw["source"]),
    session_id: (raw["session_id"] as string | null) ?? null,
    task_id: (raw["task_id"] as string | null) ?? null,
    created_at: iso(raw["created_at"]) ?? ""
  };
}

/** Fakta porten avgjør på, lest i KALLERENS tenant-transaksjon (RLS gjør en annen tenants policy- og verifiseringsrader usynlige). */
export async function readAiEgressFacts(client: pg.PoolClient, query: { readonly tenant_id: string; readonly provider_id: string; readonly service: AiEgressService }): Promise<AiEgressFacts> {
  const registry = await client.query(`SELECT ${REGISTRY_COLUMNS} FROM model_provider_registry WHERE provider_id = $1 AND service = $2 ORDER BY registry_version DESC LIMIT 1`, [query.provider_id, query.service]);
  // Nyeste versjon per underdatabehandler FØRST, deretter leverandørfilteret: en rad som er flyttet til en annen leverandør teller ikke lenger her.
  const subprocessors = await client.query(
    `SELECT * FROM (SELECT DISTINCT ON (subprocessor_id) ${SUBPROCESSOR_COLUMNS} FROM subprocessors ORDER BY subprocessor_id, version DESC) latest WHERE latest.provider_id = $1`, [query.provider_id]
  );
  const parent = aiProviderParent(query.provider_id);
  const policy = await client.query(
    `SELECT DISTINCT ON (provider_id) ${POLICY_COLUMNS} FROM org_model_policies WHERE tenant_id = $1 AND provider_id = ANY($2::text[]) ORDER BY provider_id, policy_version DESC`,
    [query.tenant_id, [query.provider_id, AI_ORG_POLICY_WILDCARD, ...(parent === null ? [] : [parent])]]
  );
  const verifications = await client.query(`SELECT ${PROVIDER_VERIFICATION_COLUMNS} FROM provider_verifications WHERE tenant_id = $1 AND provider = $2 ORDER BY verification_id`, [query.tenant_id, query.provider_id]);
  const row = registry.rows[0] as Record<string, unknown> | undefined;
  return {
    registry: row === undefined ? null : toRegistryRecord(row),
    subprocessors: (subprocessors.rows as Record<string, unknown>[]).map(toSubprocessorRecord),
    org_policy: (policy.rows as Record<string, unknown>[]).map(toPolicyRecord),
    // En verifiseringsrad som ikke lar seg tolke blir en sperre (samme regel som tilkoblingsporten).
    verification_rows: parseProviderRowsForEvaluation(query.tenant_id, verifications.rows as Record<string, unknown>[], [query.provider_id]).rows
  };
}

/**
 * Portens lesing. Serveren avbryter låsventing og lange setninger (`lock_timeout`/`statement_timeout`, samme innpakning som `org-runtime`), så en tabellås aldri holder tilkoblinger etter at porten har gitt opp.
 */
export class PgAiEgressReader {
  private readonly pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.pool = timeboxedPool(pool, orgFactsDbLimits(AI_EGRESS_GATE_TIMEOUT_MS));
  }

  async facts(query: { readonly tenant_id: string; readonly provider_id: string; readonly service: AiEgressService }): Promise<AiEgressFacts> {
    return withTenantTransaction(this.pool, query.tenant_id, (client) => readAiEgressFacts(client, query));
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Visning (leserettigheten er nok)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Oppstartskontroll (flagget PÅ): tabellene porten leser finnes (migrasjon 176, 181, 182). En manglende migrasjon gir en tydelig oppstartsfeil i stedet for at porten senere nekter alt. Ingen rader leses. */
export async function assertAiEgressSchema(pool: pg.Pool): Promise<void> {
  await pool.query(`SELECT ${REGISTRY_COLUMNS} FROM model_provider_registry LIMIT 0`);
  await pool.query(`SELECT ${SUBPROCESSOR_COLUMNS} FROM subprocessors LIMIT 0`);
  await pool.query(`SELECT ${POLICY_COLUMNS} FROM org_model_policies LIMIT 0`);
  await pool.query(`SELECT ${PROVIDER_VERIFICATION_COLUMNS} FROM provider_verifications LIMIT 0`);
}

export async function listAiProviderRegistry(pool: pg.Pool): Promise<AiProviderRegistryRecord[]> {
  const { rows } = await pool.query(`SELECT DISTINCT ON (provider_id, service) ${REGISTRY_COLUMNS} FROM model_provider_registry ORDER BY provider_id, service, registry_version DESC`);
  return (rows as Record<string, unknown>[]).map(toRegistryRecord);
}

export async function listSubprocessors(pool: pg.Pool): Promise<SubprocessorRecord[]> {
  const { rows } = await pool.query(`SELECT DISTINCT ON (subprocessor_id) ${SUBPROCESSOR_COLUMNS} FROM subprocessors ORDER BY subprocessor_id, version DESC`);
  return (rows as Record<string, unknown>[]).map(toSubprocessorRecord);
}

/** Organisasjonens policyhistorikk, nyeste først (høyst 500 rader). */
export async function listOrgModelPolicies(pool: pg.Pool, tenantId: string): Promise<OrgModelPolicyRecord[]> {
  return withTenantTransaction(pool, tenantId, async (client) => {
    const { rows } = await client.query(`SELECT ${POLICY_COLUMNS} FROM org_model_policies WHERE tenant_id = $1 ORDER BY policy_version DESC LIMIT 500`, [tenantId]);
    return (rows as Record<string, unknown>[]).map(toPolicyRecord);
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Skriving
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Kastes inne i en transaksjon for å rulle en tørrkjøring tilbake (databasevaktene har da kjørt). */
class DryRunRollback<T> extends Error {
  constructor(readonly result: T) {
    super("ai_egress_dry_run");
  }
}

async function inTransaction<T>(pool: pg.Pool, tenantId: string, dryRun: boolean, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  try {
    return await withTenantTransaction(pool, tenantId, async (client) => {
      const result = await fn(client);
      if (dryRun) throw new DryRunRollback(result);
      return result;
    });
  } catch (err) {
    if (err instanceof DryRunRollback) return err.result as T;
    const code = (err as { code?: unknown }).code;
    if (code === "23505" || (code === "23514" && /version_not_next/.test(String((err as Error).message)))) throw new AiEgressStoreError("version_conflict");
    if (code === "42501" && /org_model_policy_open_requires_admin/.test(String((err as Error).message))) throw new AiEgressStoreError("open_requires_admin");
    if (code === "23514") throw new AiEgressStoreError("invalid_input", ["constraint_violation"]);
    throw err;
  }
}

const LONG_RUN = /[A-Za-z0-9]{32,}/;
/** Lager ikke noe som ser ut som en hemmelighet (samme regel som evidensreferansen i WP-MC6a). Verdien gjengis aldri. */
const valueLike = (text: string): boolean => containsSecret(text) || LONG_RUN.test(text);

const REASON_RE = /^[a-z][a-z_]{1,39}$/;
const OWNER_REF_RE = /^[a-z][a-z0-9_]{1,39}$/;

export interface VerificationChange {
  readonly status: AiRegistryVerificationStatus;
  readonly evidence_ref?: string | undefined;
  readonly verification_owner?: string | undefined;
  /** ISO-tidspunkt; `null` = ingen utløpsfrist. */
  readonly expires_at?: string | null | undefined;
}

function verificationFields(change: VerificationChange | undefined, previous: { verification_status: string; verified_at: string | null; verification_expires_at: string | null; verification_owner: string | null; evidence_ref: string | null }, now: Date): {
  verification_status: string; verified_at: string | null; verification_expires_at: string | null; verification_owner: string | null; evidence_ref: string | null;
} {
  if (change === undefined) return previous;
  if (!(AI_REGISTRY_VERIFICATION_STATUSES as readonly string[]).includes(change.status)) throw new AiEgressStoreError("invalid_input", ["verification_status_invalid"]);
  if (change.status !== "VERIFIED") {
    // Alt annet enn VERIFIED nullstiller godkjenningen (en gammel evidens skal aldri se ut som en gjeldende godkjenning).
    return { verification_status: change.status, verified_at: null, verification_expires_at: null, verification_owner: null, evidence_ref: null };
  }
  const evidence = change.evidence_ref;
  if (evidence === undefined || !PROVIDER_EVIDENCE_REF_RE.test(evidence) || valueLike(evidence)) throw new AiEgressStoreError("invalid_input", ["evidence_ref_invalid"]);
  if (change.verification_owner === undefined || !OWNER_REF_RE.test(change.verification_owner)) throw new AiEgressStoreError("invalid_input", ["verification_owner_invalid"]);
  const expires = change.expires_at ?? null;
  if (expires !== null && !(Number.isFinite(Date.parse(expires)) && Date.parse(expires) > now.getTime())) throw new AiEgressStoreError("invalid_input", ["expires_invalid"]);
  return { verification_status: "VERIFIED", verified_at: now.toISOString(), verification_expires_at: expires, verification_owner: change.verification_owner, evidence_ref: evidence };
}

export interface RegistryChange {
  readonly provider_id: string;
  readonly service: AiEgressService;
  readonly verification?: VerificationChange | undefined;
  readonly dpa_status?: string | undefined;
  readonly transfer_basis?: string | undefined;
  readonly training_use?: string | undefined;
  readonly retention_terms?: string | undefined;
  readonly zero_retention?: string | undefined;
  readonly regions?: readonly string[] | undefined;
  readonly legal_entity?: string | null | undefined;
  readonly max_data_class?: AiDataClass | undefined;
  readonly enabled?: boolean | undefined;
  readonly endpoint_hosts?: readonly string[] | undefined;
}

export interface AdminWriteContext {
  readonly actor_person_id: string;
  /** Tenanten revisjonen hører til (plattformeierens organisasjon). */
  readonly audit_tenant_id: string;
  readonly change_reason: string;
  readonly dry_run: boolean;
  readonly now?: Date | undefined;
}

/** Lister sammenlignes uten hensyn til rekkefølge: kun en EKTE endring teller. */
const sameValues = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

const scalarChanged = (pairs: ReadonlyArray<readonly [string | null | undefined, string | null]>): boolean => pairs.some(([next, before]) => next !== undefined && next !== before);

/** En godkjenning som ikke lenger gjelder: ingen gammel evidens skal se ut som en gjeldende. */
const RESET_VERIFICATION = { verification_status: "NOT_VERIFIED", verified_at: null, verification_expires_at: null, verification_owner: null, evidence_ref: null } as const;

/**
 * Vilkårene en godkjenning gjelder for. Endres ett av dem (eller økes taket) i en versjon UTEN ny verifisering, gjelder den gamle evidensen ikke lenger: raden blir NOT_VERIFIED (kun strammere). Aktivering, deaktivering og lavere tak rører ikke godkjenningen.
 */
function registryTermsChanged(change: RegistryChange, previous: AiProviderRegistryRecord): boolean {
  return scalarChanged([
    [change.legal_entity, previous.legal_entity], [change.dpa_status, previous.dpa_status], [change.transfer_basis, previous.transfer_basis], [change.training_use, previous.training_use],
    [change.retention_terms, previous.retention_terms], [change.zero_retention, previous.zero_retention]
  ])
    || (change.regions !== undefined && !sameValues(change.regions, previous.regions))
    || (change.endpoint_hosts !== undefined && !sameValues(change.endpoint_hosts, previous.endpoint_hosts))
    || (change.max_data_class !== undefined && AI_DATA_CLASSES.indexOf(change.max_data_class) > AI_DATA_CLASSES.indexOf(previous.max_data_class));
}

/** ADMIN: ny versjon av en registerrad (aldri UPDATE). Kun leverandører/tjenester som allerede finnes; en ny leverandør kommer med kode og migrasjon (D-64). */
export async function publishRegistryVersion(pool: pg.Pool, change: RegistryChange, context: AdminWriteContext): Promise<{ readonly version: number; readonly record: AiProviderRegistryRecord; readonly verification_reset: boolean }> {
  if (!PROVIDER_SLUG_RE.test(change.provider_id) || !(AI_EGRESS_SERVICES as readonly string[]).includes(change.service)) throw new AiEgressStoreError("invalid_input", ["provider_or_service_invalid"]);
  if (!REASON_RE.test(context.change_reason)) throw new AiEgressStoreError("invalid_input", ["change_reason_invalid"]);
  for (const host of change.endpoint_hosts ?? []) if (!AI_ENDPOINT_HOST_RE.test(host)) throw new AiEgressStoreError("invalid_input", ["endpoint_host_invalid"]);
  if (change.legal_entity !== undefined && change.legal_entity !== null && valueLike(change.legal_entity)) throw new AiEgressStoreError("invalid_input", ["legal_entity_invalid"]);
  if ((change.regions ?? []).some((region) => valueLike(region))) throw new AiEgressStoreError("invalid_input", ["regions_invalid"]);
  if (change.retention_terms !== undefined && valueLike(change.retention_terms)) throw new AiEgressStoreError("invalid_input", ["retention_invalid"]);
  const now = context.now ?? new Date();
  return inTransaction(pool, context.audit_tenant_id, context.dry_run, async (client) => {
    const latest = await client.query(`SELECT ${REGISTRY_COLUMNS} FROM model_provider_registry WHERE provider_id = $1 AND service = $2 ORDER BY registry_version DESC LIMIT 1`, [change.provider_id, change.service]);
    const raw = latest.rows[0] as Record<string, unknown> | undefined;
    if (raw === undefined) throw new AiEgressStoreError("unknown_entry");
    const previous = toRegistryRecord(raw);
    const reset = change.verification === undefined && previous.verification_status === "VERIFIED" && registryTermsChanged(change, previous);
    const v = reset ? RESET_VERIFICATION : verificationFields(change.verification, previous, now);
    const version = previous.registry_version + 1;
    const inserted = await client.query(
      `INSERT INTO model_provider_registry (${REGISTRY_COLUMNS.replace(", created_at", "")})
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)
       RETURNING ${REGISTRY_COLUMNS}`,
      [
        previous.provider_id, previous.service, version, previous.locality, previous.display_name,
        change.legal_entity === undefined ? previous.legal_entity : change.legal_entity,
        [...(change.regions ?? previous.regions)],
        change.dpa_status ?? previous.dpa_status, change.transfer_basis ?? previous.transfer_basis, change.training_use ?? previous.training_use,
        change.retention_terms ?? previous.retention_terms, change.zero_retention ?? previous.zero_retention, change.max_data_class ?? previous.max_data_class,
        v.verification_status, v.verified_at, v.verification_expires_at, v.verification_owner, v.evidence_ref,
        change.enabled ?? previous.enabled, [...(change.endpoint_hosts ?? previous.endpoint_hosts)],
        `person:${context.actor_person_id}`, context.change_reason
      ]
    );
    const record = toRegistryRecord(inserted.rows[0] as Record<string, unknown>);
    await writeAudit(client, { tenant_id: context.audit_tenant_id, person_id: context.actor_person_id }, {
      type: "ai_egress.registry_changed", tool_id: "ai_egress", action: "registry_publish", reason: context.change_reason,
      payload: { provider_id: record.provider_id, service: record.service, version, verification_status: record.verification_status, max_data_class: record.max_data_class, enabled: record.enabled, ...(reset ? { verification_reset: true } : {}) }
    });
    return { version, record, verification_reset: reset };
  });
}

export interface SubprocessorChange {
  readonly subprocessor_id: string;
  readonly provider_id?: string | null | undefined;
  readonly display_name?: string | undefined;
  readonly role?: string | undefined;
  readonly processing_location?: string | undefined;
  readonly transfer_review?: string | undefined;
  readonly verification?: VerificationChange | undefined;
}

/** ADMIN: ny versjon av en underdatabehandler (eller en ny; da kreves navn og rolle). Leverandøren må finnes i registeret. Endres leverandør, rolle, sted eller overføringsvurdering uten ny verifisering, blir en `VERIFIED` rad `NOT_VERIFIED`. */
export async function publishSubprocessorVersion(pool: pg.Pool, change: SubprocessorChange, context: AdminWriteContext): Promise<{ readonly version: number; readonly record: SubprocessorRecord; readonly verification_reset: boolean }> {
  if (!PROVIDER_SLUG_RE.test(change.subprocessor_id)) throw new AiEgressStoreError("invalid_input", ["subprocessor_id_invalid"]);
  if (change.provider_id !== undefined && change.provider_id !== null && !PROVIDER_SLUG_RE.test(change.provider_id)) throw new AiEgressStoreError("invalid_input", ["provider_invalid"]);
  if (!REASON_RE.test(context.change_reason)) throw new AiEgressStoreError("invalid_input", ["change_reason_invalid"]);
  if (change.display_name !== undefined && valueLike(change.display_name)) throw new AiEgressStoreError("invalid_input", ["display_name_invalid"]);
  if (change.processing_location !== undefined && valueLike(change.processing_location)) throw new AiEgressStoreError("invalid_input", ["location_invalid"]);
  const now = context.now ?? new Date();
  return inTransaction(pool, context.audit_tenant_id, context.dry_run, async (client) => {
    // Raden stopper S2 bare for leverandøren den peker på: en ukjent (feilskrevet) leverandør ville stille løsnet blokkeringen. Kun leverandører i registeret.
    if (change.provider_id !== undefined && change.provider_id !== null) {
      const known = await client.query("SELECT 1 FROM model_provider_registry WHERE provider_id = $1 LIMIT 1", [change.provider_id]);
      if (known.rows.length === 0) throw new AiEgressStoreError("unknown_provider");
    }
    const latest = await client.query(`SELECT ${SUBPROCESSOR_COLUMNS} FROM subprocessors WHERE subprocessor_id = $1 ORDER BY version DESC LIMIT 1`, [change.subprocessor_id]);
    const raw = latest.rows[0] as Record<string, unknown> | undefined;
    const previous = raw === undefined ? null : toSubprocessorRecord(raw);
    if (previous === null && (change.display_name === undefined || change.role === undefined)) throw new AiEgressStoreError("invalid_input", ["new_subprocessor_needs_name_and_role"]);
    const base = previous ?? RESET_VERIFICATION;
    const reset = change.verification === undefined && previous !== null && previous.verification_status === "VERIFIED"
      && scalarChanged([[change.provider_id, previous.provider_id], [change.role, previous.role], [change.processing_location, previous.processing_location], [change.transfer_review, previous.transfer_review]]);
    const v = reset ? RESET_VERIFICATION : verificationFields(change.verification, base, now);
    const version = (previous?.version ?? 0) + 1;
    const inserted = await client.query(
      `INSERT INTO subprocessors (${SUBPROCESSOR_COLUMNS.replace(", created_at", "")})
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       RETURNING ${SUBPROCESSOR_COLUMNS}`,
      [
        change.subprocessor_id, version,
        change.provider_id === undefined ? previous?.provider_id ?? null : change.provider_id,
        change.display_name ?? previous?.display_name, change.role ?? previous?.role,
        change.processing_location ?? previous?.processing_location ?? "NOT_VERIFIED",
        change.transfer_review ?? previous?.transfer_review ?? "NOT_VERIFIED",
        v.verification_status, v.verified_at, v.verification_expires_at, v.verification_owner, v.evidence_ref,
        `person:${context.actor_person_id}`, context.change_reason
      ]
    );
    const record = toSubprocessorRecord(inserted.rows[0] as Record<string, unknown>);
    await writeAudit(client, { tenant_id: context.audit_tenant_id, person_id: context.actor_person_id }, {
      type: "ai_egress.subprocessor_changed", tool_id: "ai_egress", action: "subprocessor_publish", reason: context.change_reason,
      payload: { subprocessor_id: record.subprocessor_id, provider_id: record.provider_id, version, verification_status: record.verification_status, ...(reset ? { verification_reset: true } : {}) }
    });
    return { version, record, verification_reset: reset };
  });
}

export const AI_ORG_POLICY_REASON_CODES = ["owner_decision", "provider_changed", "terms_changed", "data_class_changed", "incident"] as const;
export type AiOrgPolicyReasonCode = (typeof AI_ORG_POLICY_REASON_CODES)[number];

export interface OrgPolicyAppend {
  readonly tenant_id: string;
  /** Leverandør-id eller `*`. */
  readonly provider_id: string;
  readonly decision: AiOrgPolicyDecision;
  /** Kun for `allow`. */
  readonly max_data_class?: (typeof AI_ORG_POLICY_MAX_CLASSES)[number] | null | undefined;
  readonly reason_code: AiOrgPolicyReasonCode;
  readonly actor_person_id: string;
  readonly source: "owner_route" | "owner_cli";
  readonly session_id?: string | undefined;
  readonly task_id?: string | undefined;
  readonly dry_run?: boolean | undefined;
}

/**
 * Ny policyrad med neste `policy_version` (serialisert per tenant med en rådgivende lås, så to samtidige endringer aldri gir samme versjon). Kjøres som `jarvis_app` (eierruten) eller admin (CLI); en ikke-admin kan kun legge til `deny`
 * (håndheves av databasen, ikke bare her). Revisjon skrives i SAMME transaksjon. Leverandøren må være `*` eller finnes i registeret (alle tjenester teller): en skrivefeil skal aldri se ut som en virksom nekt mens den ekte leverandøren fortsatt er tillatt.
 */
export async function appendOrgModelPolicy(pool: pg.Pool, input: OrgPolicyAppend): Promise<OrgModelPolicyRecord> {
  if (input.provider_id !== AI_ORG_POLICY_WILDCARD && !PROVIDER_SLUG_RE.test(input.provider_id)) throw new AiEgressStoreError("invalid_input", ["provider_invalid"]);
  if (!(AI_ORG_POLICY_DECISIONS as readonly string[]).includes(input.decision)) throw new AiEgressStoreError("invalid_input", ["decision_invalid"]);
  const maxClass = input.max_data_class ?? null;
  if (maxClass !== null && (input.decision !== "allow" || !(AI_ORG_POLICY_MAX_CLASSES as readonly string[]).includes(maxClass))) throw new AiEgressStoreError("invalid_input", ["max_data_class_invalid"]);
  if (!(AI_ORG_POLICY_REASON_CODES as readonly string[]).includes(input.reason_code)) throw new AiEgressStoreError("invalid_input", ["reason_code_invalid"]);
  return inTransaction(pool, input.tenant_id, input.dry_run === true, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`jarvis.org_model_policies:${input.tenant_id}`]);
    if (input.provider_id !== AI_ORG_POLICY_WILDCARD) {
      const known = await client.query("SELECT 1 FROM model_provider_registry WHERE provider_id = $1 LIMIT 1", [input.provider_id]);
      if (known.rows.length === 0) throw new AiEgressStoreError("unknown_provider");
    }
    const latest = await client.query("SELECT COALESCE(max(policy_version), 0) AS v FROM org_model_policies WHERE tenant_id = $1", [input.tenant_id]);
    const version = Number((latest.rows[0] as { v: number | string }).v) + 1;
    const inserted = await client.query(
      `INSERT INTO org_model_policies (tenant_id, policy_version, provider_id, decision, max_data_class, reason_code, changed_by, source, session_id, task_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING ${POLICY_COLUMNS}`,
      [input.tenant_id, version, input.provider_id, input.decision, maxClass, input.reason_code, `person:${input.actor_person_id}`, input.source, input.session_id ?? null, input.task_id ?? null]
    );
    const record = toPolicyRecord(inserted.rows[0] as Record<string, unknown>);
    await writeAudit(client, { tenant_id: input.tenant_id, person_id: input.actor_person_id, ...(input.session_id !== undefined ? { session_id: input.session_id } : {}) }, {
      type: "ai_egress.policy_changed", tool_id: "ai_egress", action: input.source, reason: input.reason_code,
      ...(input.task_id !== undefined ? { task_id: input.task_id } : {}),
      payload: { policy_version: record.policy_version, provider_id: record.provider_id, decision: record.decision, max_data_class: record.max_data_class }
    });
    return record;
  });
}
