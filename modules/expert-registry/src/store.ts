import type pg from "pg";
import { serializeMemorySpaces } from "@jarvis/contracts";
import { containsSecret, scanStructuredForSecrets, withTenantTransaction } from "@jarvis/core";
import { expertRef, type AnchorRecord, type AnchorRow } from "./anchors.ts";
import type { FreshnessOutcome, StoredChainRow, TransitionKind } from "./chain.ts";
import { RegistryError, isDriverError, mapDatabaseError } from "./errors.ts";
import type { ClaimProjection, PackFacts, SourceProjection } from "./projections.ts";

/**
 * WP-EX0b: SQL-laget (internt; eksporteres ikke fra pakkens flater). ALL tilgang til de åtte tabellene går gjennom denne filen. HVER spørring har eksplisitt `tenant_id = $1` OG kjører i `withTenantTransaction` med `jarvis.memory_spaces` satt i SAMME
 * transaksjon: RLS er aldri eneste vern. Databasefeil oversettes til lukkede `RegistryError` (aldri databasens tekst); hemmelighetsskanneren (SEC2) kjøres over alle kallerbestemte metadata før de lagres.
 */
export type RegistrySpace = "personal" | "business";
export const spaceForScope = (scopeKind: string): RegistrySpace => (scopeKind === "private" ? "personal" : "business");

/**
 * Kjører `fn` i en tenant-transaksjon (RLS FORCE) med romkonteksten satt, og fører ENHVER databasefeil gjennom `mapDatabaseError` (lesing, skriving, BEGIN/COMMIT og tilkobling). En `RegistryError` fra `fn` passerer uendret; en programmeringsfeil
 * (uten `code`-streng) maskeres aldri.
 */
export async function inRegistryTx<T>(pool: pg.Pool, tenantId: string, spaces: readonly RegistrySpace[], fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  try {
    return await withTenantTransaction(pool, tenantId, async (client) => {
      await client.query("SELECT set_config('jarvis.memory_spaces', $1, true)", [serializeMemorySpaces(spaces)]);
      return fn(client);
    });
  } catch (error) {
    throw isDriverError(error) ? mapDatabaseError(error) : error;
  }
}

export interface ActorMeta {
  readonly actor_ref: string;
  readonly source: string;
  readonly task_id: string | null;
  readonly session_id: string | null;
}

/** Hemmelighetsvakten for alt en kaller bestemmer (referanser, kilde, oppgave, nøkkel): et funn avviser innsettingen og gjengir aldri funnet. */
export function assertNoSecretsInMeta(value: Record<string, unknown>): void {
  if (scanStructuredForSecrets(value).findings.length > 0) throw new RegistryError("invalid_input", "secret_shaped");
}

export async function lockExpert(client: pg.PoolClient, tenantId: string, expertId: string): Promise<void> {
  await client.query("SELECT expert_registry_lock($1, $2)", [tenantId, expertId]);
}

export interface ExpertRow {
  readonly expert_id: string;
  readonly memory_space_id: RegistrySpace;
  readonly domain: string;
  readonly jurisdictions: string[];
  readonly scope_kind: string;
  readonly scope_owner_ref: string | null;
  readonly scope_company_ref: string | null;
  readonly scope_access_ref: string | null;
  readonly owner_person_id: string | null;
  readonly acquisition_mode: string;
  readonly tenant_id: string;
}

const EXPERT_COLUMNS = "tenant_id, expert_id, memory_space_id, domain, jurisdictions, scope_kind, scope_owner_ref, scope_company_ref, scope_access_ref, owner_person_id, acquisition_mode";

export async function findExpert(client: pg.PoolClient, tenantId: string, expertId: string): Promise<ExpertRow | null> {
  const r = await client.query<ExpertRow>(`SELECT ${EXPERT_COLUMNS} FROM experts WHERE tenant_id = $1 AND expert_id = $2`, [tenantId, expertId]);
  return r.rows[0] ?? null;
}

const BOTH_SPACES: readonly RegistrySpace[] = ["personal", "business"];

/**
 * Minnerommet en ekspert ligger i (`null` = finnes ikke), slått opp i en EGEN, liten lesetransaksjon med BEGGE rom i konteksten. Skrivetransaksjonen er bevisst smal (kun pakkens eget rom: RLS er grensen) og kan derfor ikke se en ekspert med samme id i det
 * andre rommet; dette oppslaget lukker det hullet FØR skrivingen og FØR dry-run-grenen. Kun SELECT: skriver ingenting og tar ingen lås.
 */
export async function findExpertSpace(pool: pg.Pool, tenantId: string, expertId: string): Promise<RegistrySpace | null> {
  return inRegistryTx(pool, tenantId, BOTH_SPACES, async (client) => {
    const r = await client.query<{ memory_space_id: RegistrySpace }>("SELECT memory_space_id FROM experts WHERE tenant_id = $1 AND expert_id = $2", [tenantId, expertId]);
    return r.rows[0]?.memory_space_id ?? null;
  });
}

export async function listExpertRows(client: pg.PoolClient, tenantId: string): Promise<ExpertRow[]> {
  const r = await client.query<ExpertRow>(`SELECT ${EXPERT_COLUMNS} FROM experts WHERE tenant_id = $1 ORDER BY expert_id`, [tenantId]);
  return r.rows;
}

export async function insertExpert(client: pg.PoolClient, tenantId: string, facts: PackFacts, space: RegistrySpace, meta: ActorMeta): Promise<void> {
  assertNoSecretsInMeta({ ...meta });
  await client.query(
    `INSERT INTO experts (tenant_id, expert_id, memory_space_id, domain, jurisdictions, scope_kind, scope_owner_ref, scope_company_ref, scope_access_ref, owner_person_id, acquisition_mode, actor_ref, source, task_id, session_id)
     VALUES ($1, $2, $3, $4, $5::text[], $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
    [
      tenantId, facts.expert_id, space, facts.domain, [...facts.jurisdictions], facts.scope_kind, facts.scope_owner_ref, facts.scope_company_ref, facts.scope_access_ref, facts.owner_person_id, facts.acquisition_mode,
      meta.actor_ref, meta.source, meta.task_id, meta.session_id
    ]
  );
}

export interface VersionRow {
  readonly tenant_id: string;
  readonly version_id: string;
  readonly expert_id: string;
  readonly memory_space_id: RegistrySpace;
  readonly previous_version_id: string | null;
  readonly canonical_json: string;
  readonly pack_schema_version: string;
  readonly risk_class: string;
  readonly freshness_window_days: number;
  readonly claim_count: number;
  readonly source_count: number;
  readonly compile_report_digest: string;
  readonly actor_ref: string;
}

const VERSION_COLUMNS = "tenant_id, version_id, expert_id, memory_space_id, previous_version_id, canonical_json, pack_schema_version, risk_class, freshness_window_days, claim_count, source_count, compile_report_digest, actor_ref";

export async function findVersion(client: pg.PoolClient, tenantId: string, versionId: string): Promise<VersionRow | null> {
  const r = await client.query<VersionRow>(`SELECT ${VERSION_COLUMNS} FROM expert_versions WHERE tenant_id = $1 AND version_id = $2`, [tenantId, versionId]);
  return r.rows[0] ?? null;
}

export async function listVersionIds(client: pg.PoolClient, tenantId: string, expertId: string): Promise<string[]> {
  const r = await client.query<{ version_id: string }>("SELECT version_id FROM expert_versions WHERE tenant_id = $1 AND expert_id = $2 ORDER BY created_at, version_id", [tenantId, expertId]);
  return r.rows.map((row) => row.version_id);
}

export async function versionExistsForExpert(client: pg.PoolClient, tenantId: string, expertId: string, versionId: string): Promise<boolean> {
  const r = await client.query("SELECT 1 FROM expert_versions WHERE tenant_id = $1 AND expert_id = $2 AND version_id = $3", [tenantId, expertId, versionId]);
  return (r.rowCount ?? 0) > 0;
}

export async function insertVersion(client: pg.PoolClient, tenantId: string, input: { facts: PackFacts; version_id: string; canonical_json: string; space: RegistrySpace; compile_report_digest: string; meta: ActorMeta }): Promise<void> {
  assertNoSecretsInMeta({ ...input.meta });
  // `canonical_json` er den ENESTE fritekstkolonnen i registeret (SEC2/K7e). Hemmelighetsvakten har tre lag med ulik utgang: `service.ts` skanner utkastet før kompilering og den kanoniske teksten etter kompilering (begge gir `secret_in_pack` uten detalj, også i dry-run), og dette er lag 3: SQL-laget stoler ikke på tjenesten, så selve pakketeksten skannes her, rett før innsettingen (`secret_in_pack` med detalj `sink`). Funnet gjengis aldri.
  if (containsSecret(input.canonical_json)) throw new RegistryError("secret_in_pack", "sink");
  const f = input.facts;
  await client.query(
    `INSERT INTO expert_versions (tenant_id, version_id, expert_id, memory_space_id, previous_version_id, canonical_json, pack_schema_version, risk_class, freshness_window_days, claim_count, source_count, compile_report_digest,
                                  actor_ref, source, task_id, session_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
    [
      tenantId, input.version_id, f.expert_id, input.space, f.previous_version_id, input.canonical_json, f.pack_schema_version, f.risk_class, f.freshness_window_days, f.claim_count, f.source_count, input.compile_report_digest,
      input.meta.actor_ref, input.meta.source, input.meta.task_id, input.meta.session_id
    ]
  );
}

/** Alle claims i ÉN setning (parallelle arrays): ingen N+1, og én atomisk innsetting under samme transaksjon. */
export async function insertClaims(client: pg.PoolClient, tenantId: string, input: { version_id: string; expert_id: string; space: RegistrySpace; claims: readonly ClaimProjection[]; meta: ActorMeta }): Promise<void> {
  if (input.claims.length === 0) return;
  const c = input.claims;
  await client.query(
    `INSERT INTO expert_claims (tenant_id, version_id, claim_id, expert_id, memory_space_id, claim_kind, statement_sha256, as_of, evidence_scope, evidence_refs, derived_from, actor_ref, source, task_id, session_id)
     SELECT $1, $2, x.claim_id, $3, $4, x.claim_kind, x.statement_sha256, x.as_of, x.evidence_scope,
            coalesce(string_to_array(nullif(x.evidence_refs, ''), ','), '{}'::text[]), coalesce(string_to_array(nullif(x.derived_from, ''), ','), '{}'::text[]), $5, $6, $7, $8
       FROM unnest($9::text[], $10::text[], $11::text[], $12::text[], $13::text[], $14::text[], $15::text[]) AS x(claim_id, claim_kind, statement_sha256, as_of, evidence_scope, evidence_refs, derived_from)`,
    [
      tenantId, input.version_id, input.expert_id, input.space, input.meta.actor_ref, input.meta.source, input.meta.task_id, input.meta.session_id,
      c.map((x) => x.claim_id), c.map((x) => x.claim_kind), c.map((x) => x.statement_sha256), c.map((x) => x.as_of), c.map((x) => x.evidence_scope), c.map((x) => x.evidence_refs.join(",")), c.map((x) => x.derived_from.join(","))
    ]
  );
}

export async function insertSources(client: pg.PoolClient, tenantId: string, input: { version_id: string; expert_id: string; space: RegistrySpace; sources: readonly SourceProjection[]; meta: ActorMeta }): Promise<void> {
  if (input.sources.length === 0) return;
  const s = input.sources;
  await client.query(
    `INSERT INTO expert_sources (tenant_id, version_id, source_id, expert_id, memory_space_id, source_kind, primacy, evidence_class, checksum_sha256, quarantine_ref, rights_export, rights_redistribution, license_expires_at,
                                 review_due_at, actor_ref, source, task_id, session_id)
     SELECT $1, $2, x.source_id, $3, $4, x.source_kind, x.primacy, x.evidence_class, x.checksum_sha256, x.quarantine_ref, x.rights_export, x.rights_redistribution, x.license_expires_at, x.review_due_at, $5, $6, $7, $8
       FROM unnest($9::text[], $10::text[], $11::text[], $12::text[], $13::text[], $14::text[], $15::text[], $16::text[], $17::text[], $18::text[]) AS x(source_id, source_kind, primacy, evidence_class, checksum_sha256, quarantine_ref, rights_export, rights_redistribution, license_expires_at, review_due_at)`,
    [
      tenantId, input.version_id, input.expert_id, input.space, input.meta.actor_ref, input.meta.source, input.meta.task_id, input.meta.session_id,
      s.map((x) => x.source_id), s.map((x) => x.source_kind), s.map((x) => x.primacy), s.map((x) => x.evidence_class), s.map((x) => x.checksum_sha256), s.map((x) => x.quarantine_ref),
      s.map((x) => x.rights_export), s.map((x) => x.rights_redistribution), s.map((x) => x.license_expires_at), s.map((x) => x.review_due_at)
    ]
  );
}

export interface ClaimDbRow {
  readonly claim_id: string;
  readonly claim_kind: string;
  readonly statement_sha256: string;
  readonly as_of: string;
  readonly evidence_scope: string;
  readonly evidence_refs: string[];
  readonly derived_from: string[];
  readonly expert_id: string;
  readonly memory_space_id: string;
  readonly tenant_id: string;
}

export async function claimRows(client: pg.PoolClient, tenantId: string, versionId: string): Promise<ClaimDbRow[]> {
  const r = await client.query<ClaimDbRow>(
    "SELECT tenant_id, claim_id, claim_kind, statement_sha256, as_of, evidence_scope, evidence_refs, derived_from, expert_id, memory_space_id FROM expert_claims WHERE tenant_id = $1 AND version_id = $2 ORDER BY claim_id COLLATE \"C\"",
    [tenantId, versionId]
  );
  return r.rows;
}

export interface SourceDbRow {
  readonly source_id: string;
  readonly source_kind: string;
  readonly primacy: string;
  readonly evidence_class: string;
  readonly checksum_sha256: string;
  readonly quarantine_ref: string | null;
  readonly rights_export: string;
  readonly rights_redistribution: string;
  readonly license_expires_at: string | null;
  readonly review_due_at: string | null;
  readonly expert_id: string;
  readonly memory_space_id: string;
  readonly tenant_id: string;
}

export async function sourceRows(client: pg.PoolClient, tenantId: string, versionId: string): Promise<SourceDbRow[]> {
  const r = await client.query<SourceDbRow>(
    `SELECT tenant_id, source_id, source_kind, primacy, evidence_class, checksum_sha256, quarantine_ref, rights_export, rights_redistribution, license_expires_at, review_due_at, expert_id, memory_space_id
       FROM expert_sources WHERE tenant_id = $1 AND version_id = $2 ORDER BY source_id COLLATE "C"`,
    [tenantId, versionId]
  );
  return r.rows;
}

/** Overgangen slik den lagres (tiden som tekst fra databasens egen formatering, `seq` som tekst). */
export interface TransitionDbRow extends StoredChainRow {
  readonly kind: TransitionKind;
  readonly freshness_outcome: FreshnessOutcome | null;
}

const TRANSITION_COLUMNS = `t.prev_hash, t.tenant_id, t.expert_id, t.memory_space_id, t.seq::text AS seq, t.version_id, t.kind, t.freshness_outcome, t.recall_reason, t.recall_id, t.approval_nonce, t.request_digest, t.approver_device_id,
  t.policy_version, t.dossier_digest, t.constitution_version, t.constitution_digest, t.target_scope, t.actor_ref, t.source, t.task_id, t.session_id, t.idempotency_key, expert_registry_at_text(t.at) AS at_text, t.entry_hash`;

/** BEVISET på en `published`-rad (approvals ryddes av retensjonen, så raden bærer det selv). */
export interface TransitionProof {
  readonly approval_nonce: string;
  readonly request_digest: string;
  readonly approver_device_id: string;
  readonly policy_version: number;
  readonly dossier_digest: string;
  readonly constitution_version: number;
  readonly constitution_digest: string;
  readonly target_scope: string;
}

export interface TransitionInsert {
  readonly expert_id: string;
  readonly version_id: string;
  readonly space: RegistrySpace;
  readonly kind: TransitionKind;
  readonly idempotency_key: string;
  readonly meta: ActorMeta;
  /** Kun `published`. */
  readonly proof?: TransitionProof;
  /** Kun `recalled`. */
  readonly recall?: { readonly recall_id: string; readonly reason: string };
  /** Kun `freshness_checked`. */
  readonly freshness_outcome?: FreshnessOutcome;
}

/** Setter inn én overgang. Databasen setter `seq`, `prev_hash`, tid og `entry_hash` (triggeren) og håndhever lovlige overganger og publiseringssperren som siste skanse. */
export async function insertTransition(client: pg.PoolClient, tenantId: string, input: TransitionInsert): Promise<TransitionDbRow> {
  assertNoSecretsInMeta({ ...input.meta, idempotency_key: input.idempotency_key });
  const p = input.proof;
  const r = await client.query<TransitionDbRow>(
    `WITH ins AS (
       INSERT INTO expert_version_transitions (tenant_id, expert_id, version_id, memory_space_id, kind, actor_ref, source, task_id, session_id, idempotency_key,
                                               approval_nonce, request_digest, approver_device_id, policy_version, dossier_digest, constitution_version, constitution_digest, target_scope, recall_id, recall_reason, freshness_outcome)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
       RETURNING *
     )
     SELECT ${TRANSITION_COLUMNS} FROM ins t`,
    [
      tenantId, input.expert_id, input.version_id, input.space, input.kind, input.meta.actor_ref, input.meta.source, input.meta.task_id, input.meta.session_id, input.idempotency_key,
      p?.approval_nonce ?? null, p?.request_digest ?? null, p?.approver_device_id ?? null, p?.policy_version ?? null, p?.dossier_digest ?? null, p?.constitution_version ?? null, p?.constitution_digest ?? null, p?.target_scope ?? null,
      input.recall?.recall_id ?? null, input.recall?.reason ?? null, input.freshness_outcome ?? null
    ]
  );
  return r.rows[0] as TransitionDbRow;
}

export async function findTransitionByKey(client: pg.PoolClient, tenantId: string, key: string): Promise<{ version_id: string; kind: TransitionKind; freshness_outcome: FreshnessOutcome | null } | null> {
  const r = await client.query<{ version_id: string; kind: TransitionKind; freshness_outcome: FreshnessOutcome | null }>("SELECT version_id, kind, freshness_outcome FROM expert_version_transitions WHERE tenant_id = $1 AND idempotency_key = $2", [tenantId, key]);
  return r.rows[0] ?? null;
}

/** Revisjonsankrene (publisering, tilbakekalling, ferskhet) for tenanten eller én ekspert. LESES FØR kjeden (se `anchors.ts`). */
export async function anchorRows(client: pg.PoolClient, tenantId: string, types: readonly string[], expertId: string | null = null): Promise<AnchorRow[]> {
  const r = await client.query<AnchorRow>(
    `SELECT tenant_id, type, payload->'anchor' AS anchor
       FROM audit_events WHERE tenant_id = $1 AND type = ANY($2::text[])${expertId === null ? "" : " AND payload->'anchor'->'expert' = $3::jsonb"}`,
    expertId === null ? [tenantId, [...types]] : [tenantId, [...types], JSON.stringify(expertRef(expertId))]
  );
  return r.rows;
}

/** Antall revisjonsrader av typen som har NØYAKTIG dette ankeret (tilbakelesingen etter skriving; `jsonb`-likhet, så en endret verdi gir ingen treff). */
export async function anchorCount(client: pg.PoolClient, tenantId: string, type: string, anchor: AnchorRecord): Promise<number> {
  const r = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND type = $2 AND payload->'anchor' = $3::jsonb", [tenantId, type, JSON.stringify(anchor)]);
  return r.rows[0]?.n ?? 0;
}

export interface RecallEventInsert {
  readonly recall_id: string;
  readonly expert_id: string;
  readonly version_id: string;
  readonly space: RegistrySpace;
  readonly reason: string;
  readonly plan_digest: string;
  readonly impact_count: number;
  readonly idempotency_key: string;
  readonly meta: ActorMeta;
}

export async function insertRecallEvent(client: pg.PoolClient, tenantId: string, input: RecallEventInsert): Promise<void> {
  assertNoSecretsInMeta({ ...input.meta, idempotency_key: input.idempotency_key });
  await client.query(
    `INSERT INTO expert_recall_events (tenant_id, recall_id, expert_id, version_id, memory_space_id, reason, plan_digest, impact_count, actor_ref, source, task_id, session_id, idempotency_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [tenantId, input.recall_id, input.expert_id, input.version_id, input.space, input.reason, input.plan_digest, input.impact_count, input.meta.actor_ref, input.meta.source, input.meta.task_id, input.meta.session_id, input.idempotency_key]
  );
}

export interface UsageEventRow {
  readonly tenant_id: string;
  readonly event_id: string;
  readonly expert_id: string;
  readonly version_id: string;
  readonly kind: string;
  readonly action_class: string | null;
  readonly binding: boolean;
  readonly risk_class: string;
  readonly company_ref: string | null;
  readonly occurred_at: string;
  readonly audit_ref: string;
}

const USAGE_COLUMNS = "tenant_id, event_id, expert_id, version_id, kind, action_class, binding, risk_class, company_ref, occurred_at, audit_ref";

export async function findUsageEvent(client: pg.PoolClient, tenantId: string, eventId: string): Promise<UsageEventRow | null> {
  const r = await client.query<UsageEventRow>(`SELECT ${USAGE_COLUMNS} FROM expert_usage_events WHERE tenant_id = $1 AND event_id = $2`, [tenantId, eventId]);
  return r.rows[0] ?? null;
}

/** Alle brukshendelser for én versjon (konsekvensanalysen ved tilbakekalling). */
export async function usageEventsForVersion(client: pg.PoolClient, tenantId: string, versionId: string): Promise<UsageEventRow[]> {
  const r = await client.query<UsageEventRow>(`SELECT ${USAGE_COLUMNS} FROM expert_usage_events WHERE tenant_id = $1 AND version_id = $2 ORDER BY created_at, event_id COLLATE "C"`, [tenantId, versionId]);
  return r.rows;
}

export async function insertUsageEvent(client: pg.PoolClient, tenantId: string, space: RegistrySpace, event: Omit<UsageEventRow, "tenant_id">, meta: ActorMeta): Promise<void> {
  assertNoSecretsInMeta({ ...meta, event_id: event.event_id, company_ref: event.company_ref, audit_ref: event.audit_ref });
  await client.query(
    `INSERT INTO expert_usage_events (tenant_id, event_id, expert_id, version_id, memory_space_id, kind, action_class, binding, risk_class, company_ref, occurred_at, audit_ref, actor_ref, source, task_id, session_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
    [tenantId, event.event_id, event.expert_id, event.version_id, space, event.kind, event.action_class, event.binding, event.risk_class, event.company_ref, event.occurred_at, event.audit_ref, meta.actor_ref, meta.source, meta.task_id, meta.session_id]
  );
}

/** Hele kjeden til én ekspert slik hash-funksjonen ser den, i rekkefølge. */
export async function chainRows(client: pg.PoolClient, tenantId: string, expertId: string): Promise<TransitionDbRow[]> {
  const r = await client.query<TransitionDbRow>(`SELECT ${TRANSITION_COLUMNS} FROM expert_version_transitions t WHERE t.tenant_id = $1 AND t.expert_id = $2 ORDER BY t.seq`, [tenantId, expertId]);
  return r.rows;
}

/** Alle overganger i tenanten (kataloglesing): sortert per ekspert og `seq`. */
export async function allTransitions(client: pg.PoolClient, tenantId: string): Promise<TransitionDbRow[]> {
  const r = await client.query<TransitionDbRow>(`SELECT ${TRANSITION_COLUMNS} FROM expert_version_transitions t WHERE t.tenant_id = $1 ORDER BY t.expert_id COLLATE "C", t.seq`, [tenantId]);
  return r.rows;
}

/** Versjonsrader uten pakketeksten (liste og katalogvalg): tekst hentes først for versjonen som faktisk skal leses. */
export interface VersionSummaryRow {
  readonly tenant_id: string;
  readonly version_id: string;
  readonly expert_id: string;
  readonly memory_space_id: RegistrySpace;
  readonly previous_version_id: string | null;
  readonly risk_class: string;
  readonly freshness_window_days: number;
  readonly claim_count: number;
  readonly source_count: number;
  readonly compile_report_digest: string;
  readonly created_at_text: string;
}

export async function versionSummaryRows(client: pg.PoolClient, tenantId: string): Promise<VersionSummaryRow[]> {
  const r = await client.query<VersionSummaryRow>(
    `SELECT tenant_id, version_id, expert_id, memory_space_id, previous_version_id, risk_class, freshness_window_days, claim_count, source_count, compile_report_digest, expert_registry_at_text(created_at) AS created_at_text
       FROM expert_versions WHERE tenant_id = $1 ORDER BY expert_id COLLATE "C", created_at, version_id COLLATE "C"`,
    [tenantId]
  );
  return r.rows;
}

export interface RegistryCounts {
  readonly experts: number;
  readonly versions: number;
  readonly transitions: number;
}

export async function registryCounts(client: pg.PoolClient, tenantId: string): Promise<RegistryCounts> {
  const r = await client.query<{ experts: string; versions: string; transitions: string }>(
    `SELECT (SELECT count(*) FROM experts WHERE tenant_id = $1)::text AS experts,
            (SELECT count(*) FROM expert_versions WHERE tenant_id = $1)::text AS versions,
            (SELECT count(*) FROM expert_version_transitions WHERE tenant_id = $1)::text AS transitions`,
    [tenantId]
  );
  const row = r.rows[0];
  return { experts: Number(row?.experts ?? 0), versions: Number(row?.versions ?? 0), transitions: Number(row?.transitions ?? 0) };
}

/** Er migrasjon 190 kjørt (finnes tabellene)? Ingen tenantkontekst trengs: dette leser kun katalogen. */
export async function registryTablesPresent(pool: pg.Pool): Promise<boolean> {
  try {
    const r = await pool.query<{ present: boolean }>("SELECT to_regclass('public.expert_version_transitions') IS NOT NULL AS present");
    return r.rows[0]?.present === true;
  } catch (error) {
    throw isDriverError(error) ? mapDatabaseError(error) : error;
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Eval-evidens (del b): dossierkonvolutter og suite-kjeden
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface EvalRow {
  readonly tenant_id: string;
  readonly eval_id: string;
  readonly expert_id: string;
  readonly version_id: string;
  readonly row_kind: "dossier" | "suite_accepted";
  readonly envelope_json: string;
  readonly envelope_digest: string;
  readonly gate_ok: boolean | null;
  readonly gate_codes: string[];
}

const EVAL_COLUMNS = "tenant_id, eval_id, expert_id, version_id, row_kind, envelope_json, envelope_digest, gate_ok, gate_codes";

export async function findEvalByKeyOrId(client: pg.PoolClient, tenantId: string, key: string, evalId: string): Promise<EvalRow | null> {
  const r = await client.query<EvalRow>(`SELECT ${EVAL_COLUMNS} FROM expert_evals WHERE tenant_id = $1 AND (idempotency_key = $2 OR eval_id = $3) ORDER BY (idempotency_key = $2) DESC LIMIT 1`, [tenantId, key, evalId]);
  return r.rows[0] ?? null;
}

export interface DossierInsert {
  readonly eval_id: string;
  readonly expert_id: string;
  readonly version_id: string;
  readonly space: RegistrySpace;
  readonly envelope_json: string;
  readonly envelope_digest: string;
  readonly gate_ok: boolean;
  readonly gate_codes: readonly string[];
  readonly idempotency_key: string;
  readonly meta: ActorMeta;
}

export async function insertDossierEval(client: pg.PoolClient, tenantId: string, input: DossierInsert): Promise<void> {
  assertNoSecretsInMeta({ ...input.meta, idempotency_key: input.idempotency_key });
  // Konvolutten er en fritekstkolonne (SEC2): tjenesten skanner innsendingen, og SQL-laget skanner teksten på nytt rett før innsettingen.
  if (containsSecret(input.envelope_json)) throw new RegistryError("invalid_input", "secret_shaped");
  await client.query(
    `INSERT INTO expert_evals (tenant_id, eval_id, expert_id, version_id, memory_space_id, row_kind, envelope_json, envelope_digest, gate_ok, gate_codes, actor_ref, source, task_id, session_id, idempotency_key)
     VALUES ($1, $2, $3, $4, $5, 'dossier', $6, $7, $8, $9::text[], $10, $11, $12, $13, $14)`,
    [
      tenantId, input.eval_id, input.expert_id, input.version_id, input.space, input.envelope_json, input.envelope_digest, input.gate_ok, [...input.gate_codes],
      input.meta.actor_ref, input.meta.source, input.meta.task_id, input.meta.session_id, input.idempotency_key
    ]
  );
}

export interface AcceptedSuiteRow {
  readonly tenant_id: string;
  readonly suite_id: string;
  readonly suite_version: number;
  readonly suite_digest: string;
  readonly task_content_digest: string;
  readonly envelope_json: string;
  readonly envelope_digest: string;
}

/** Den NYESTE dossierraden for versjonen (det er den publiseringen bruker: en ny, feilende evaluering kan aldri dekkes av en eldre godkjent). */
export async function latestDossierRow(client: pg.PoolClient, tenantId: string, versionId: string): Promise<EvalRow | null> {
  const r = await client.query<EvalRow>(
    `SELECT ${EVAL_COLUMNS} FROM expert_evals WHERE tenant_id = $1 AND version_id = $2 AND row_kind = 'dossier' ORDER BY created_at DESC, eval_id COLLATE "C" DESC LIMIT 1`,
    [tenantId, versionId]
  );
  return r.rows[0] ?? null;
}

export interface AcceptedSuiteInsert {
  readonly eval_id: string;
  readonly expert_id: string;
  readonly version_id: string;
  readonly space: RegistrySpace;
  readonly envelope_json: string;
  readonly envelope_digest: string;
  readonly suite_id: string;
  readonly suite_version: number;
  readonly suite_digest: string;
  readonly task_content_digest: string;
  readonly idempotency_key: string;
  readonly meta: ActorMeta;
}

/** Ett ledd i suite-kjeden. Kalles KUN av publiseringstransaksjonen. */
export async function insertAcceptedSuite(client: pg.PoolClient, tenantId: string, input: AcceptedSuiteInsert): Promise<void> {
  assertNoSecretsInMeta({ ...input.meta, idempotency_key: input.idempotency_key });
  if (containsSecret(input.envelope_json)) throw new RegistryError("invalid_input", "secret_shaped");
  await client.query(
    `INSERT INTO expert_evals (tenant_id, eval_id, expert_id, version_id, memory_space_id, row_kind, envelope_json, envelope_digest, gate_codes, suite_id, suite_version, suite_digest, task_content_digest, actor_ref, source, task_id, session_id, idempotency_key)
     VALUES ($1, $2, $3, $4, $5, 'suite_accepted', $6, $7, '{}', $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
    [
      tenantId, input.eval_id, input.expert_id, input.version_id, input.space, input.envelope_json, input.envelope_digest, input.suite_id, input.suite_version, input.suite_digest, input.task_content_digest,
      input.meta.actor_ref, input.meta.source, input.meta.task_id, input.meta.session_id, input.idempotency_key
    ]
  );
}

/** Det NYESTE godkjente leddet per suite for eksperten (høyeste suite-versjon, deretter nyeste rad). */
export async function acceptedSuiteRows(client: pg.PoolClient, tenantId: string, expertId: string): Promise<AcceptedSuiteRow[]> {
  const r = await client.query<AcceptedSuiteRow>(
    `SELECT DISTINCT ON (suite_id COLLATE "C") tenant_id, suite_id, suite_version, suite_digest, task_content_digest, envelope_json, envelope_digest
       FROM expert_evals WHERE tenant_id = $1 AND expert_id = $2 AND row_kind = 'suite_accepted'
      ORDER BY suite_id COLLATE "C", suite_version DESC, created_at DESC, eval_id COLLATE "C" DESC`,
    [tenantId, expertId]
  );
  return r.rows;
}

/** Databasens egen verifisering (`expert_version_transitions_verify`): første ødelagte `seq`, ellers null. Krever riktig tenant- og romkontekst under RLS (ellers feil, aldri et tomt «intakt»). */
export async function verifyInDatabase(client: pg.PoolClient, tenantId: string, expertId: string): Promise<string | null> {
  const r = await client.query<{ broken: string | null }>("SELECT expert_version_transitions_verify($1, $2)::text AS broken", [tenantId, expertId]);
  return r.rows[0]?.broken ?? null;
}
