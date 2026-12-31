// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { containsSecret, enterErasureFence, withTenantTransaction, writeAudit } from "@jarvis/core";
import { DEFAULT_THRESHOLDS } from "./detector.ts";
import { DEFAULT_SIGNAL_LIMITS, readSourceConditions, unhealthyOf, type UnhealthySource } from "./signals.ts";
import { GAP_ID_FORMAT, GAP_SPACES, GAP_STATUSES, GapCandidateSchema, REF_FORMAT, type GapCandidate, type GapClient, type GapPool, type GapRecord, type GapStatus } from "./types.ts";

/**
 * WP-JX7a: LAGERET (tabellen `knowledge_gap_requests`, migrasjon 224). Alle setninger kjøres med eierens tenant-kontekst og minneområdene `GAP_SPACES` (RLS: tenant + restriktiv rompolicy), så helse og gjesterom
 * verken leses eller skrives. Tidene kommer alltid fra kalleren (injisert klokke), aldri fra databasens `now()`.
 */
export const DEFAULT_GAP_TTL_MS = 30 * 86_400_000;
/** Hvor lenge et avvist hull hindrer at SAMME hull gjenoppstår. */
export const DEFAULT_DISMISS_SUPPRESSION_MS = 30 * 86_400_000;
/**
 * Hvor lenge en avsluttet rad ligger etter utløpet før den slettes: lenger enn vinduene for hendelser og feil, så et gammelt signal ikke gjenskaper den. Kildesignaler har ikke vindu: en avsluttet kilderad blir derfor liggende så lenge
 * kilden ikke er frisk (den samme kildetilstanden gir da aldri et nytt hull).
 */
export const DEFAULT_PURGE_GRACE_MS = 30 * 86_400_000;
const SOURCE_KINDS_SQL = "('knowledge_source_invalidated', 'knowledge_source_stale')";
/** Er radens (rom, gjenstand) blant de usunne kildene (parameterne er to like lange lister)? */
const unhealthyMatch = (spaces: number, subjects: number): string => `EXISTS (SELECT 1 FROM unnest($${spaces}::text[], $${subjects}::text[]) AS u(space, subject) WHERE u.space = g.memory_space_id AND u.subject = g.subject_digest)`;
const columnsOf = (unhealthy: readonly UnhealthySource[]): [string[], string[]] => [unhealthy.map((u) => u.memory_space_id), unhealthy.map((u) => u.subject_digest)];

/** Kildehull lukkes (utløper) når kilden ikke lenger er usunn. Kalleren holder `lockKnowledgeGaps` og har et FULLSTENDIG sett av usunne kilder. */
export async function expireRecoveredSourceGaps(client: GapClient, tenantId: string, unhealthy: readonly UnhealthySource[], now_ms: number): Promise<number> {
  const res = await client.query(
    `UPDATE knowledge_gap_requests g SET status = 'expired', updated_at = $2
      WHERE g.tenant_id = $1 AND g.status IN ('open', 'routed') AND g.source_kind IN ${SOURCE_KINDS_SQL} AND NOT ${unhealthyMatch(3, 4)}`,
    [tenantId, new Date(now_ms), ...columnsOf(unhealthy)]
  );
  return res.rowCount ?? 0;
}
export const GAP_LIST_LIMIT_DEFAULT = 50;
export const GAP_LIST_LIMIT_MAX = 200;

/** Konteksten en transaksjon i lageret kjører i: erasure-vernet FØRST (delt lås mot en sletting som pågår), deretter minneområdene. */
export async function withGapTransaction<T>(pool: GapPool, tenantId: string, fn: (client: GapClient) => Promise<T>): Promise<T> {
  return withTenantTransaction(pool, tenantId, async (client) => {
    await enterErasureFence(client, tenantId);
    await client.query("SELECT set_config('jarvis.memory_spaces', $1, true)", [GAP_SPACES.join(",")]);
    return fn(client);
  });
}

/** Én skriver om gangen i kunnskapshullene for tenanten (to runder kan aldri begge skrive samme hull). Tas etter slettevernet. */
export async function lockKnowledgeGaps(client: GapClient, tenantId: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`jarvis_knowledge_gap:${tenantId}`]);
}

export type InsertOutcome = "inserted" | "duplicate";

/**
 * Setter inn en kandidat med mindre samme signal allerede er behandlet, et aktivt hull finnes, eller eieren har avvist det og perioden ikke er ute. Teksten skannes på nytt her (siste linje foran databasen).
 * Kalleren holder `lockKnowledgeGaps`.
 */
export async function insertGap(client: GapClient, tenantId: string, candidate: GapCandidate, opts: { readonly now_ms: number; readonly ttl_ms?: number }): Promise<InsertOutcome> {
  const row = GapCandidateSchema.parse(candidate);
  if (containsSecret(row.question ?? "") || containsSecret(row.question_ref ?? "")) throw new Error("knowledge_gap_secret_rejected");
  const now = new Date(opts.now_ms);
  const existing = await client.query(
    `SELECT 1 FROM knowledge_gap_requests
      WHERE tenant_id = $1 AND (source_digest = $2 OR (dedupe_key = $3 AND (status IN ('open', 'routed') OR (status = 'dismissed' AND expires_at > $4))))
      LIMIT 1`,
    [tenantId, row.source_digest, row.dedupe_key, now]
  );
  if ((existing.rowCount ?? 0) > 0) return "duplicate";
  const inserted = await client.query(
    `INSERT INTO knowledge_gap_requests (tenant_id, gap_id, memory_space_id, person_id, source_kind, source_digest, subject_digest, dedupe_key, task_id, session_id, question, question_ref, trigger_kind, impact, urgency, scope, sensitivity, status,
                                         signal_at, created_at, updated_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, 'open', $18, $19, $19, $20)
     ON CONFLICT DO NOTHING`,
    [tenantId, row.gap_id, row.memory_space_id, row.person_id, row.source_kind, row.source_digest, row.subject_digest, row.dedupe_key, row.task_id, row.session_id, row.question, row.question_ref,
      row.trigger_kind, row.impact, row.urgency, row.scope, row.sensitivity, new Date(row.signal_at_ms), now, new Date(opts.now_ms + (opts.ttl_ms ?? DEFAULT_GAP_TTL_MS))]
  );
  return (inserted.rowCount ?? 0) > 0 ? "inserted" : "duplicate";
}

const GAP_COLUMNS = "gap_id, memory_space_id, person_id, source_kind, trigger_kind, impact, urgency, scope, sensitivity, status, question, question_ref, ex_ref, task_id, session_id, signal_at, created_at, updated_at, expires_at";

type GapRow = Omit<GapRecord, "signal_at" | "created_at" | "updated_at" | "expires_at"> & { signal_at: Date; created_at: Date; updated_at: Date; expires_at: Date };

const toRecord = (row: GapRow): GapRecord => ({
  ...row,
  signal_at: row.signal_at.toISOString(),
  created_at: row.created_at.toISOString(),
  updated_at: row.updated_at.toISOString(),
  expires_at: row.expires_at.toISOString()
});

export interface GapListFilter {
  readonly status?: GapStatus;
  readonly limit: number;
}

export type GapListFilterResult = { readonly ok: true; readonly filter: GapListFilter } | { readonly ok: false; readonly field: "status" | "limit" };

/** Lukket filter fra en rute: ukjent status eller ugyldig grense avvises, aldri ignorert. */
export function parseGapListFilter(body: Readonly<Record<string, unknown>>): GapListFilterResult {
  const status = body["status"];
  if (status !== undefined && !(typeof status === "string" && (GAP_STATUSES as readonly string[]).includes(status))) return { ok: false, field: "status" };
  const limit = body["limit"] === undefined ? GAP_LIST_LIMIT_DEFAULT : body["limit"];
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > GAP_LIST_LIMIT_MAX) return { ok: false, field: "limit" };
  return { ok: true, filter: { ...(status === undefined ? {} : { status: status as GapStatus }), limit } };
}

/** Eierens liste: nyeste først. Digestene vises aldri. */
export async function listGaps(pool: GapPool, tenantId: string, filter: GapListFilter): Promise<GapRecord[]> {
  return withGapTransaction(pool, tenantId, async (client) => {
    const { rows } = await client.query<GapRow>(
      `SELECT ${GAP_COLUMNS} FROM knowledge_gap_requests WHERE tenant_id = $1 AND ($2::text IS NULL OR status = $2) ORDER BY created_at DESC, gap_id LIMIT $3`,
      [tenantId, filter.status ?? null, filter.limit]
    );
    return rows.map(toRecord);
  });
}

export const isGapId = (value: unknown): value is string => typeof value === "string" && GAP_ID_FORMAT.test(value);

export type DismissResult = { readonly dismissed: true } | { readonly dismissed: false; readonly reason: "not_found" | "already_closed" };

/** Aktøren bak en avvisning (eieren og økten som gjorde det): merkes i revisjonen. */
export interface DismissActor {
  readonly person_id: string;
  readonly session_id: string;
}

/** Eieren avviser et hull: det lukkes, og samme hull kan ikke gjenoppstå før perioden er ute. Aktøren revideres. */
export async function dismissGap(
  pool: GapPool,
  tenantId: string,
  gapId: string,
  actor: DismissActor,
  opts: { readonly now_ms: number; readonly suppression_ms?: number }
): Promise<DismissResult> {
  return withGapTransaction(pool, tenantId, async (client) => {
    await lockKnowledgeGaps(client, tenantId);
    const found = await client.query<{ status: GapStatus }>("SELECT status FROM knowledge_gap_requests WHERE tenant_id = $1 AND gap_id = $2 FOR UPDATE", [tenantId, gapId]);
    const status = found.rows[0]?.status;
    if (status === undefined) return { dismissed: false, reason: "not_found" };
    if (status !== "open" && status !== "routed") return { dismissed: false, reason: "already_closed" };
    await client.query("UPDATE knowledge_gap_requests SET status = 'dismissed', updated_at = $3, expires_at = $4 WHERE tenant_id = $1 AND gap_id = $2", [
      tenantId,
      gapId,
      new Date(opts.now_ms),
      new Date(opts.now_ms + (opts.suppression_ms ?? DEFAULT_DISMISS_SUPPRESSION_MS))
    ]);
    await writeAudit(client, { tenant_id: tenantId, person_id: actor.person_id, session_id: actor.session_id }, { type: "knowledge_gap.dismissed", payload: { gap_id: gapId } });
    return { dismissed: true };
  });
}

/**
 * Merker et hull som sendt videre KUN når Expert Router faktisk har godtatt det og gitt en gyldig referanse. Bare et `open` hull kan bli `routed`: et avvist eller utløpt hull gjenoppstår aldri.
 */
export async function markGapRouted(pool: GapPool, tenantId: string, gapId: string, exRef: string, opts: { readonly now_ms: number }): Promise<boolean> {
  if (!REF_FORMAT.test(exRef) || containsSecret(exRef)) return false;
  return withGapTransaction(pool, tenantId, async (client) => {
    const res = await client.query("UPDATE knowledge_gap_requests SET status = 'routed', ex_ref = $3, updated_at = $4 WHERE tenant_id = $1 AND gap_id = $2 AND status = 'open'", [tenantId, gapId, exRef, new Date(opts.now_ms)]);
    return (res.rowCount ?? 0) > 0;
  });
}

export interface GapSweepResult {
  readonly expired: number;
  readonly purged: number;
}

export interface GapSweepDeps {
  readonly pool: GapPool;
  readonly tenantId: string;
  readonly now: () => number;
  readonly purge_grace_ms?: number;
  readonly stale_after_ms?: number;
  /** Høyst så mange kilder leses; avkortet = ukjent, og ingen kilderad slettes. */
  readonly source_limit?: number;
}

/** Utløper åpne/sendte hull og sletter avsluttede rader etter karenstiden (kilderader kun når kilden er frisk). Snevrer kun inn (ingen ny rad, ingen ny tilstand utover avslutning). */
export async function sweepKnowledgeGaps(deps: GapSweepDeps): Promise<GapSweepResult> {
  const now = deps.now();
  return withGapTransaction(deps.pool, deps.tenantId, async (client) => {
    await lockKnowledgeGaps(client, deps.tenantId);
    const expired = await client.query("UPDATE knowledge_gap_requests SET status = 'expired', updated_at = $2 WHERE tenant_id = $1 AND status IN ('open', 'routed') AND expires_at <= $2", [deps.tenantId, new Date(now)]);
    const sources = await readSourceConditions(client, deps.tenantId, { now_ms: now, stale_after_ms: deps.stale_after_ms ?? DEFAULT_THRESHOLDS.stale_after_ms, limit: deps.source_limit ?? DEFAULT_SIGNAL_LIMITS.sources });
    const purged = await client.query(
      `DELETE FROM knowledge_gap_requests g WHERE g.tenant_id = $1 AND g.status IN ('dismissed', 'expired') AND g.expires_at <= $2
         AND NOT (g.source_kind IN ${SOURCE_KINDS_SQL} AND ($3::boolean OR ${unhealthyMatch(4, 5)}))`,
      [deps.tenantId, new Date(now - (deps.purge_grace_ms ?? DEFAULT_PURGE_GRACE_MS)), sources.truncated, ...columnsOf(unhealthyOf(sources.conditions))]
    );
    const result = { expired: expired.rowCount ?? 0, purged: purged.rowCount ?? 0 };
    if (result.expired + result.purged > 0) await writeAudit(client, { tenant_id: deps.tenantId, person_id: "system" }, { type: "knowledge_gap.swept", payload: { ...result } });
    return result;
  });
}
