import type pg from "pg";
import {
  type CapabilityActivationClass, type CapabilityActorKind, type CapabilityChainRow, type CapabilityEvidenceKind, type CapabilityOrigin, type CapabilityState, type CapabilityTransitionView
} from "@jarvis/contracts";
import { scanStructuredForSecrets, withTenantTransaction } from "@jarvis/core";
import { CapabilityRegistryError, reasonFromDatabaseError } from "./errors.ts";
import { canonicalJson } from "./json.ts";
import { canonicalSpecText, hashSpecText, type SkillSpec } from "./skill.ts";

/**
 * WP-EV18: SQL-laget (intern; eksporteres ikke fra pakkens inngang). ALL tilgang til de fire tabellene går gjennom denne filen, så det finnes ett sted som skriver (og ett sted som skanner etter hemmeligheter).
 * Alt kjører med en klient som allerede har tenant-konteksten satt (`withTenantTransaction`), og RLS FORCE gjelder. Hvert tidsstempel leses som `capability_registry_at_text` (nøyaktig teksten som er hashet).
 * Hemmelighetsskanneren (`scanStructuredForSecrets`, SEC2: den ENE kilden) kjøres over bevis og spesifikasjon FØR de lagres: et funn AVVISER innsettingen (aldri redigering: en kanonisk tekst som er hashet kan ikke endres).
 */
export interface SkillRow {
  readonly ev_capability_id: string;
  readonly slug: string;
  readonly origin: CapabilityOrigin;
  readonly created_at: string;
}

export interface VersionRow {
  readonly ev_capability_id: string;
  readonly version: string;
  readonly spec: string;
  readonly spec_hash: string;
  readonly activation_class: CapabilityActivationClass;
  readonly risk_class: "A" | "B" | "C" | "D";
  readonly eval_suite_id: string | null;
  readonly eval_suite_digest: string | null;
  readonly created_at: string;
}

export interface VersionHead extends VersionRow {
  readonly state: CapabilityState;
  readonly head_seq: string;
  readonly head_hash: string;
}

const AT = (column: string): string => `capability_registry_at_text(${column})`;

/**
 * Overgangen med tilstanden i skill- og versjonsraden som hashen binder (A-M1): ALLE lesinger av en overgang går gjennom denne projeksjonen, så visningen alltid bærer det en konsument trenger for å verifisere raden uten databasen.
 * Utlistinger bruker innerjoin (en visning skal alltid ha en skill og en versjon; en overgang uten dem forsvinner og gir et `seq`-hull som konsumentens verifisering avslører); eksporten til verifisering bruker venstrejoin (`exportChain`).
 */
const TRANSITION_COLUMNS = `t.seq::text AS seq, t.ev_capability_id, t.version, t.from_state, t.to_state, t.actor_kind, t.actor_ref, t.source, t.task_id, t.session_id, t.spec_hash, t.approval_ref,
  t.idempotency_key, t.evidence, ${AT("t.at")} AS at_text, t.prev_hash, t.entry_hash, t.tenant_id,
  s.slug AS skill_slug, s.origin AS skill_origin, ${AT("s.created_at")} AS skill_created_at, ${AT("v.created_at")} AS version_created_at, v.risk_class AS version_risk_class,
  v.activation_class AS version_activation_class, v.eval_suite_id AS version_eval_suite_id, v.eval_suite_digest AS version_eval_suite_digest, v.spec_hash AS version_spec_hash`;

const TRANSITION_JOINS = `JOIN capability_registry_versions v ON v.tenant_id = t.tenant_id AND v.ev_capability_id = t.ev_capability_id AND v.version = t.version
  JOIN capability_registry_skills s ON s.tenant_id = t.tenant_id AND s.ev_capability_id = t.ev_capability_id`;
/** Eksporten til verifisering: en overgang uten skill- eller versjonsrad beholdes (med tomme felt) og oppdages ved SIN seq, ikke ved neste. */
const TRANSITION_LEFT_JOINS = `LEFT JOIN capability_registry_versions v ON v.tenant_id = t.tenant_id AND v.ev_capability_id = t.ev_capability_id AND v.version = t.version
  LEFT JOIN capability_registry_skills s ON s.tenant_id = t.tenant_id AND s.ev_capability_id = t.ev_capability_id`;

interface TransitionDbRow {
  seq: string;
  ev_capability_id: string;
  version: string;
  from_state: CapabilityState | null;
  to_state: CapabilityState;
  actor_kind: CapabilityActorKind;
  actor_ref: string;
  source: string;
  task_id: string | null;
  session_id: string | null;
  spec_hash: string;
  approval_ref: string | null;
  idempotency_key: string;
  evidence: string;
  at_text: string;
  prev_hash: string;
  entry_hash: string;
  tenant_id: string;
  /** Skill- og versjonsfeltene er null bare i eksporten (venstrejoin) når raden mangler: tukling, som `boundOf` gjør til tomme felt og dermed en hash som ikke stemmer. */
  skill_slug: string | null;
  skill_origin: CapabilityOrigin | null;
  skill_created_at: string | null;
  version_created_at: string | null;
  version_risk_class: CapabilityTransitionView["bound"]["risk_class"] | null;
  version_activation_class: CapabilityActivationClass | null;
  version_eval_suite_id: string | null;
  version_eval_suite_digest: string | null;
  version_spec_hash: string | null;
}

/** En manglende skill- eller versjonsrad gir tomme felt (aldri et gyldig mønster): hashen stemmer da aldri med den lagrede, og raden oppdages ved sin egen `seq`. */
const boundOf = (row: TransitionDbRow): CapabilityTransitionView["bound"] => ({
  slug: row.skill_slug ?? "",
  origin: row.skill_origin ?? "manual",
  skill_created_at: row.skill_created_at ?? "",
  version_created_at: row.version_created_at ?? "",
  risk_class: row.version_risk_class ?? "A",
  activation_class: row.version_activation_class ?? "E1",
  eval_suite_id: row.version_eval_suite_id,
  eval_suite_digest: row.version_eval_suite_digest,
  version_spec_hash: row.version_spec_hash ?? ""
});

function parseEvidence(text: string): CapabilityTransitionView["evidence"] {
  try {
    const value = JSON.parse(text) as unknown;
    if (typeof value === "object" && value !== null && !Array.isArray(value) && typeof (value as { kind?: unknown }).kind === "string") return value as CapabilityTransitionView["evidence"];
  } catch {
    // faller ned til feilen under
  }
  throw new CapabilityRegistryError("chain_broken", "evidence_unreadable");
}

export function transitionView(row: TransitionDbRow): CapabilityTransitionView {
  return {
    seq: row.seq,
    ev_capability_id: row.ev_capability_id,
    version: row.version,
    from_state: row.from_state,
    to_state: row.to_state,
    actor_kind: row.actor_kind,
    actor_ref: row.actor_ref,
    source: row.source,
    task_id: row.task_id,
    session_id: row.session_id,
    spec_hash: row.spec_hash,
    approval_ref: row.approval_ref,
    idempotency_key: row.idempotency_key,
    evidence: parseEvidence(row.evidence),
    at: row.at_text,
    bound: boundOf(row),
    prev_hash: row.prev_hash,
    entry_hash: row.entry_hash
  };
}

/** Kjedens rad slik hash-funksjonen ser den (for TypeScript-verifisering av en eksport). */
export function chainRow(row: TransitionDbRow): CapabilityChainRow & { readonly entry_hash: string } {
  return {
    prev_hash: row.prev_hash, tenant_id: row.tenant_id, seq: row.seq, ev_capability_id: row.ev_capability_id, version: row.version, from_state: row.from_state, to_state: row.to_state, actor_kind: row.actor_kind,
    actor_ref: row.actor_ref, source: row.source, task_id: row.task_id, session_id: row.session_id, spec_hash: row.spec_hash, approval_ref: row.approval_ref, idempotency_key: row.idempotency_key, evidence: row.evidence,
    at_text: row.at_text, bound: boundOf(row), entry_hash: row.entry_hash
  };
}

/**
 * Oversetter en databasefeil til en lukket registerfeil: trigger-melding `capability_registry:<årsak>`, en kjent begrensning, eller (A-L6) `store_error:<SQLSTATE>` for alt annet. Databasens melding, `detail`, tilkoblingsstreng og
 * verdier gjengis ALDRI (de kan bære kallerens verdier eller infrastruktur): kun den lukkede årsaken og de fem tegnene i SQLSTATE.
 */
export function mapDatabaseError(error: unknown): unknown {
  if (error instanceof CapabilityRegistryError) return error;
  const reason = reasonFromDatabaseError(error);
  if (reason !== null) return new CapabilityRegistryError(reason);
  const e = error as { code?: unknown; constraint?: unknown; message?: unknown };
  const constraint = typeof e?.constraint === "string" ? e.constraint : "";
  if (e?.code === "23505") {
    if (constraint === "capability_registry_transitions_approval_once") return new CapabilityRegistryError("approval_replayed");
    if (constraint === "capability_registry_transitions_idempotency_key" || constraint === "capability_registry_review_requests_idempotency_key") return new CapabilityRegistryError("idempotency_conflict");
    if (constraint === "capability_registry_skills_slug_key" || constraint === "capability_registry_skills_pkey") return new CapabilityRegistryError("slug_taken");
    if (constraint === "capability_registry_versions_pkey") return new CapabilityRegistryError("version_exists");
    return new CapabilityRegistryError("concurrent_transition");
  }
  if (e?.code === "23514") return new CapabilityRegistryError("database_constraint");
  if (e?.code === "42501" && typeof e.message === "string" && /row-level security/.test(e.message)) return new CapabilityRegistryError("tenant_mismatch");
  return new CapabilityRegistryError("store_error", typeof e?.code === "string" && SQLSTATE_FORMAT.test(e.code) ? e.code : "unknown");
}

const SQLSTATE_FORMAT = /^[0-9A-Z]{5}$/;

async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw mapDatabaseError(error);
  }
}

/** En databasefeil (en SQLSTATE fra serveren eller en Node-kode som `ECONNREFUSED`) bærer alltid en `code`-streng; en programmeringsfeil (`TypeError`, ...) gjør ikke det og skal komme høylytt frem, ikke maskeres som `store_error`. */
const isDriverError = (error: unknown): boolean => typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string";

/**
 * Kjører `fn` i en tenant-transaksjon (RLS FORCE) og fører ENHVER databasefeil gjennom `mapDatabaseError` (A-L3): lesing, skriving, `BEGIN`/`COMMIT` og tilkobling. Tidligere dekket `guard()` kun de skrivende spørringene, så en
 * lesing som feilet (for eksempel `permission denied for table ...`) slapp ut med databasens egen tekst. Alle skrive- og lesestier (tjenesten og leseren) går hit; feilen blir en lukket `CapabilityRegistryError` (kun årsaken og de fem tegnene
 * i SQLSTATE), og en `CapabilityRegistryError` fra `fn` passerer uendret.
 */
export async function inTenant<T>(pool: pg.Pool, tenantId: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  try {
    return await withTenantTransaction(pool, tenantId, fn);
  } catch (error) {
    throw isDriverError(error) ? mapDatabaseError(error) : error;
  }
}

/** Tenant-låsen (samme nøkkel som triggeren): tas FØRST i hver skrivende transaksjon, så kontroll og innsetting er atomiske. */
export async function lockTenant(client: pg.PoolClient, tenantId: string): Promise<void> {
  await client.query("SELECT capability_registry_lock($1)", [tenantId]);
}

export async function findSkillById(client: pg.PoolClient, tenantId: string, id: string): Promise<SkillRow | null> {
  const r = await client.query<SkillRow>(`SELECT ev_capability_id, slug, origin, ${AT("created_at")} AS created_at FROM capability_registry_skills WHERE tenant_id = $1 AND ev_capability_id = $2`, [tenantId, id]);
  return r.rows[0] ?? null;
}

export async function findSkillBySlug(client: pg.PoolClient, tenantId: string, slug: string): Promise<SkillRow | null> {
  const r = await client.query<SkillRow>(`SELECT ev_capability_id, slug, origin, ${AT("created_at")} AS created_at FROM capability_registry_skills WHERE tenant_id = $1 AND slug = $2`, [tenantId, slug]);
  return r.rows[0] ?? null;
}

export async function listSkills(client: pg.PoolClient, tenantId: string): Promise<SkillRow[]> {
  const r = await client.query<SkillRow>(`SELECT ev_capability_id, slug, origin, ${AT("created_at")} AS created_at FROM capability_registry_skills WHERE tenant_id = $1 ORDER BY ev_capability_id`, [tenantId]);
  return r.rows;
}

export async function hasGrandfathered(client: pg.PoolClient, tenantId: string): Promise<boolean> {
  const r = await client.query("SELECT 1 FROM capability_registry_skills WHERE tenant_id = $1 AND origin = 'grandfathered' LIMIT 1", [tenantId]);
  return (r.rowCount ?? 0) > 0;
}

/** Alle versjoner (med tilstand og hode = siste overgang), for alle skills i tenanten eller for de oppgitte. */
export async function versionHeads(client: pg.PoolClient, tenantId: string, skillIds?: readonly string[]): Promise<VersionHead[]> {
  const filter = skillIds === undefined ? "" : "AND v.ev_capability_id = ANY($2::text[])";
  const r = await client.query<VersionHead>(
    `SELECT v.ev_capability_id, v.version, v.spec, v.spec_hash, v.activation_class, v.risk_class, v.eval_suite_id, v.eval_suite_digest, ${AT("v.created_at")} AS created_at,
            h.to_state AS state, h.seq::text AS head_seq, h.entry_hash AS head_hash
       FROM capability_registry_versions v
       JOIN LATERAL (SELECT t.to_state, t.seq, t.entry_hash FROM capability_registry_transitions t
                      WHERE t.tenant_id = v.tenant_id AND t.ev_capability_id = v.ev_capability_id AND t.version = v.version ORDER BY t.seq DESC LIMIT 1) h ON true
      WHERE v.tenant_id = $1 ${filter} ORDER BY v.ev_capability_id, v.version`,
    skillIds === undefined ? [tenantId] : [tenantId, [...skillIds]]
  );
  return r.rows;
}

export async function findVersionHead(client: pg.PoolClient, tenantId: string, id: string, version: string): Promise<VersionHead | null> {
  const all = await versionHeads(client, tenantId, [id]);
  return all.find((v) => v.version === version) ?? null;
}

export async function findTransitionByIdempotencyKey(client: pg.PoolClient, tenantId: string, key: string): Promise<CapabilityTransitionView | null> {
  const r = await client.query<TransitionDbRow>(`SELECT ${TRANSITION_COLUMNS} FROM capability_registry_transitions t ${TRANSITION_JOINS} WHERE t.tenant_id = $1 AND t.idempotency_key = $2`, [tenantId, key]);
  return r.rows[0] === undefined ? null : transitionView(r.rows[0]);
}

export async function findTransitionByApproval(client: pg.PoolClient, tenantId: string, approvalRef: string): Promise<CapabilityTransitionView | null> {
  const r = await client.query<TransitionDbRow>(`SELECT ${TRANSITION_COLUMNS} FROM capability_registry_transitions t ${TRANSITION_JOINS} WHERE t.tenant_id = $1 AND t.approval_ref = $2`, [tenantId, approvalRef]);
  return r.rows[0] === undefined ? null : transitionView(r.rows[0]);
}

/**
 * Hemmelighetsvakten for ALT en kaller bestemmer (ikke bare beviset): en opak referanse (task-id, nøkkel, kilde) kan ha et gyldig format og likevel være et token. Et funn avviser innsettingen (aldri redigering: en
 * kanonisk, hashet tekst kan ikke endres), og feilen bærer kun den lukkede årsaken.
 */
function assertNoSecrets(value: Record<string, unknown>, reason: "evidence_invalid" | "spec_invalid"): void {
  if (scanStructuredForSecrets(value).findings.length > 0) throw new CapabilityRegistryError(reason, "secret_shaped");
}

export async function insertSkill(client: pg.PoolClient, tenantId: string, input: { id: string; slug: string; origin: CapabilityOrigin }): Promise<void> {
  assertNoSecrets({ slug: input.slug }, "spec_invalid");
  await guard(() => client.query("INSERT INTO capability_registry_skills (tenant_id, ev_capability_id, slug, origin) VALUES ($1, $2, $3, $4)", [tenantId, input.id, input.slug, input.origin]));
}

export async function insertVersion(
  client: pg.PoolClient,
  tenantId: string,
  input: { id: string; version: string; spec: SkillSpec; activation_class: CapabilityActivationClass; risk_class: "A" | "B" | "C" | "D" }
): Promise<{ spec_hash: string }> {
  assertNoSecrets(input.spec as unknown as Record<string, unknown>, "spec_invalid");
  const text = canonicalSpecText(input.spec);
  const hash = hashSpecText(text);
  await guard(() =>
    client.query(
      `INSERT INTO capability_registry_versions (tenant_id, ev_capability_id, version, spec, spec_hash, activation_class, risk_class, eval_suite_id, eval_suite_digest)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [tenantId, input.id, input.version, text, hash, input.activation_class, input.risk_class, input.spec.eval_suite_ref?.suite_id ?? null, input.spec.eval_suite_ref?.digest ?? null]
    )
  );
  return { spec_hash: hash };
}

export interface TransitionInsert {
  readonly id: string;
  readonly version: string;
  readonly from: CapabilityState | null;
  readonly to: CapabilityState;
  readonly actor_kind: CapabilityActorKind;
  readonly actor_ref: string;
  readonly source: string;
  readonly task_id: string | null;
  readonly session_id: string | null;
  readonly approval_ref: string | null;
  readonly idempotency_key: string;
  readonly evidence: { readonly kind: CapabilityEvidenceKind } & Record<string, unknown>;
}

/** Setter inn én overgang. Databasen setter seq, prev_hash, spec_hash, tid og entry_hash (triggeren), og håndhever kantene som siste skanse. */
export async function insertTransition(client: pg.PoolClient, tenantId: string, input: TransitionInsert): Promise<CapabilityTransitionView> {
  assertNoSecrets(
    { evidence: input.evidence, actor_ref: input.actor_ref, source: input.source, task_id: input.task_id, session_id: input.session_id, approval_ref: input.approval_ref, idempotency_key: input.idempotency_key },
    "evidence_invalid"
  );
  // `WITH ins AS (INSERT ... RETURNING *)` så raden leses med den samme projeksjonen som alle andre lesinger (skill- og versjonsraden ligger fra før i transaksjonen).
  const r = await guard(() =>
    client.query<TransitionDbRow>(
      `WITH ins AS (
         INSERT INTO capability_registry_transitions
           (tenant_id, ev_capability_id, version, from_state, to_state, actor_kind, actor_ref, source, task_id, session_id, approval_ref, idempotency_key, evidence)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         RETURNING *
       )
       SELECT ${TRANSITION_COLUMNS} FROM ins t ${TRANSITION_JOINS}`,
      [
        tenantId, input.id, input.version, input.from, input.to, input.actor_kind, input.actor_ref, input.source, input.task_id, input.session_id, input.approval_ref, input.idempotency_key,
        canonicalJson(input.evidence)
      ]
    )
  );
  return transitionView(r.rows[0] as TransitionDbRow);
}

export async function readHead(client: pg.PoolClient, tenantId: string): Promise<{ seq: string; entry_hash: string } | null> {
  // `t.seq` (kvalifisert) i ORDER BY: et ukvalifisert `seq` ville pekt på UTDATA-kolonnen (`seq::text`) og sortert som tekst ("9" > "25").
  const r = await client.query<{ seq: string; entry_hash: string }>(
    "SELECT t.seq::text AS seq, t.entry_hash FROM capability_registry_transitions t WHERE t.tenant_id = $1 ORDER BY t.seq DESC LIMIT 1",
    [tenantId]
  );
  return r.rows[0] ?? null;
}

export async function readTransitionsSince(client: pg.PoolClient, tenantId: string, afterSeq: string, limit: number): Promise<CapabilityTransitionView[]> {
  const r = await client.query<TransitionDbRow>(`SELECT ${TRANSITION_COLUMNS} FROM capability_registry_transitions t ${TRANSITION_JOINS} WHERE t.tenant_id = $1 AND t.seq > $2::bigint ORDER BY t.seq LIMIT $3`, [tenantId, afterSeq, limit]);
  return r.rows.map(transitionView);
}

/** Hele kjeden til tenanten slik hash-funksjonen ser den (til TypeScript-verifisering). Venstrejoin: en overgang uten skill- eller versjonsrad beholdes og oppdages ved SIN seq (som i SQL-verify). */
export async function exportChain(client: pg.PoolClient, tenantId: string): Promise<Array<CapabilityChainRow & { readonly entry_hash: string }>> {
  const r = await client.query<TransitionDbRow>(`SELECT ${TRANSITION_COLUMNS} FROM capability_registry_transitions t ${TRANSITION_LEFT_JOINS} WHERE t.tenant_id = $1 ORDER BY t.seq`, [tenantId]);
  return r.rows.map(chainRow);
}

/** Databasens egen verifisering (`capability_registry_verify`): første ødelagte `seq`, ellers null. Krever riktig tenant-kontekst for en rolle under RLS. */
export async function verifyInDatabase(client: pg.PoolClient, tenantId: string): Promise<string | null> {
  const r = await guard(() => client.query<{ broken: string | null }>("SELECT capability_registry_verify($1)::text AS broken", [tenantId]));
  return r.rows[0]?.broken ?? null;
}

export interface ReviewInsert {
  readonly request_id: string;
  readonly ev_capability_id: string;
  readonly version: string | null;
  readonly requested_by_kind: string;
  readonly requested_by_ref: string;
  readonly reason_code: string;
  readonly evidence_ref: string | null;
  readonly source: string;
  readonly task_id: string | null;
  readonly session_id: string | null;
  readonly idempotency_key: string;
}

/**
 * Legger en gjennomgangsforespørsel (append-only; endrer aldri en tilstand). Samme idempotensnøkkel med NØYAKTIG samme forespørsel (skill, versjon, aktør, grunn og bevis-ref) gir ingen ny rad og den gamle `request_id`; samme nøkkel med en
 * ANNEN forespørsel er en konflikt (`idempotency_conflict`), aldri en stille svelging (A-L2/B-L7: en forhåndsbrukt nøkkel kunne ellers undertrykt et varsel).
 */
export async function insertReviewRequest(client: pg.PoolClient, tenantId: string, input: ReviewInsert): Promise<{ inserted: boolean; request_id: string }> {
  assertNoSecrets(
    { requested_by_ref: input.requested_by_ref, reason_code: input.reason_code, evidence_ref: input.evidence_ref, source: input.source, task_id: input.task_id, session_id: input.session_id, idempotency_key: input.idempotency_key },
    "spec_invalid"
  );
  const r = await guard(() =>
    client.query<{ request_id: string }>(
      `INSERT INTO capability_registry_review_requests
         (tenant_id, request_id, ev_capability_id, version, requested_by_kind, requested_by_ref, reason_code, evidence_ref, source, task_id, session_id, idempotency_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
       RETURNING request_id`,
      [tenantId, input.request_id, input.ev_capability_id, input.version, input.requested_by_kind, input.requested_by_ref, input.reason_code, input.evidence_ref, input.source, input.task_id, input.session_id, input.idempotency_key]
    )
  );
  if ((r.rowCount ?? 0) > 0) return { inserted: true, request_id: input.request_id };
  const existing = await client.query<{ request_id: string; ev_capability_id: string; version: string | null; requested_by_kind: string; requested_by_ref: string; reason_code: string; evidence_ref: string | null }>(
    "SELECT request_id, ev_capability_id, version, requested_by_kind, requested_by_ref, reason_code, evidence_ref FROM capability_registry_review_requests WHERE tenant_id = $1 AND idempotency_key = $2",
    [tenantId, input.idempotency_key]
  );
  const row = existing.rows[0];
  if (row === undefined) throw new CapabilityRegistryError("concurrent_transition");
  const same =
    row.ev_capability_id === input.ev_capability_id && row.version === input.version && row.requested_by_kind === input.requested_by_kind && row.requested_by_ref === input.requested_by_ref &&
    row.reason_code === input.reason_code && row.evidence_ref === input.evidence_ref;
  if (!same) throw new CapabilityRegistryError("idempotency_conflict");
  return { inserted: false, request_id: row.request_id };
}
