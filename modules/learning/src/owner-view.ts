// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { withTenantTransaction } from "@jarvis/core";
import { lockExperienceLedger, setLearningSpaces } from "./db.ts";
import { CORRECTION_EVENT_TYPE, correctionRefsOf, deltaAppliesTo, isExperienceId, keyDigest, outcomeVersion, ownerCorrectionKey, OUTCOME_OBSERVED_SQL, OWNER_CORRECTION_SOURCE } from "./ids.ts";
import { isLearningSpace } from "./classify.ts";
import { erasedSince, readErasureCutoffs } from "./erasure-cutoffs.ts";
import type { ExperiencePorts, LearningClient, LearningPool, LearningSpace, OutcomeStatus } from "./types.ts";

/**
 * Eierens innsyn: se hva som er fanget, og «glem dette / ikke lær av det». Alt som returneres er referanser og lukkede felt (det finnes ikke noe annet). Glemming er sletting PLUSS et varig merke, så
 * prosjektoren aldri fanger samme kilderad igjen. Tenanten kommer alltid fra kalleren (aldri fra forespørselen); RLS binder i tillegg.
 */
export const LIST_LIMIT_DEFAULT = 25;
export const LIST_LIMIT_MAX = 100;
const FAMILY = /^(UNKNOWN|[a-z]+([.][a-z_]+)+)$/;
const OUTCOMES: readonly string[] = Object.freeze(["SUCCESS", "FAILED", "UNKNOWN"]);

export { isExperienceId };

export interface ListFilter {
  memory_space?: LearningSpace;
  task_family?: string;
  outcome?: OutcomeStatus;
  limit?: number;
  /** Id-en til siste rad på forrige side. */
  before?: string;
}

export type FilterError = "memory_space" | "task_family" | "outcome" | "limit" | "before";

/** Lukket validering av filteret slik det kommer fra en forespørsel. */
export function parseListFilter(input: Readonly<Record<string, unknown>>): { ok: true; filter: ListFilter } | { ok: false; field: FilterError } {
  const filter: ListFilter = {};
  const { memory_space, task_family, outcome, limit, before } = input;
  if (memory_space !== undefined) {
    if (!isLearningSpace(memory_space)) return { ok: false, field: "memory_space" };
    filter.memory_space = memory_space;
  }
  if (task_family !== undefined) {
    if (typeof task_family !== "string" || task_family.length > 60 || !FAMILY.test(task_family)) return { ok: false, field: "task_family" };
    filter.task_family = task_family;
  }
  if (outcome !== undefined) {
    if (typeof outcome !== "string" || !OUTCOMES.includes(outcome)) return { ok: false, field: "outcome" };
    filter.outcome = outcome as OutcomeStatus;
  }
  if (limit !== undefined) {
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > LIST_LIMIT_MAX) return { ok: false, field: "limit" };
    filter.limit = limit;
  }
  if (before !== undefined) {
    if (!isExperienceId(before)) return { ok: false, field: "before" };
    filter.before = before;
  }
  return { ok: true, filter };
}

const SUMMARY_COLUMNS = `experience_id, memory_space_id, source_id, experience_type, task_family, family_reason, risk_ceiling, data_sensitivity, learning_eligible, learning_blocks, missing_facts, features,
  outcome_status, outcome_basis, outcome_observed_at, occurred_at, observed_at, captured_at, retain_until`;
const DETAIL_COLUMNS = `${SUMMARY_COLUMNS}, person_id, task_id, session_id, source_ref, situation_digest, trace_ref`;

export type ExperienceRecord = Record<string, unknown>;

async function read<T>(pool: LearningPool, tenantId: string, fn: (client: LearningClient) => Promise<T>): Promise<T> {
  return withTenantTransaction(pool, tenantId, async (client) => {
    await setLearningSpaces(client);
    return fn(client);
  });
}

export async function listExperiences(pool: LearningPool, tenantId: string, filter: ListFilter): Promise<ExperienceRecord[]> {
  const conditions = ["tenant_id = $1"];
  const values: unknown[] = [tenantId];
  const add = (sql: (n: number) => string, value: unknown): void => {
    values.push(value);
    conditions.push(sql(values.length));
  };
  if (filter.memory_space !== undefined) add((n) => `memory_space_id = $${n}`, filter.memory_space);
  if (filter.task_family !== undefined) add((n) => `task_family = $${n}`, filter.task_family);
  if (filter.outcome !== undefined) add((n) => `outcome_status = $${n}`, filter.outcome);
  if (filter.before !== undefined) add((n) => `(occurred_at, experience_id) < (SELECT b.occurred_at, b.experience_id FROM ci_experiences b WHERE b.tenant_id = $1 AND b.experience_id = $${n})`, filter.before);
  values.push(Math.min(filter.limit ?? LIST_LIMIT_DEFAULT, LIST_LIMIT_MAX));
  const sql = `SELECT ${SUMMARY_COLUMNS}, source_digest, ${OUTCOME_KEY_COLUMNS} FROM ci_experiences WHERE ${conditions.join(" AND ")} ORDER BY occurred_at DESC, experience_id DESC LIMIT $${values.length}`;
  return read(pool, tenantId, async (client) => markCorrected(client, tenantId, (await client.query(sql, values)).rows as ExperienceRecord[]));
}

/** Utfallets versjon og tid slik erfaringen står nå (kun til oppslaget; aldri i svaret). */
const OUTCOME_KEY_COLUMNS = `${OUTCOME_OBSERVED_SQL} AS outcome_epoch, (extract(epoch FROM outcome_observed_at) * 1000)::float8 AS outcome_ms`;
const currentOutcome = (row: ExperienceRecord): { version: string; observedMs: number } => ({
  version: outcomeVersion(String(row["outcome_status"]), String(row["outcome_basis"]), String(row["outcome_epoch"])),
  observedMs: Number(row["outcome_ms"])
});

/**
 * `corrected: true` når utfallet SLIK DET STÅR NÅ er rettet og bekreftet: eierens egen hendelse teller med en gang (før prosjektoren har lest den, også under nødbremsen), og et bekreftet delta teller når det
 * gjelder det samme utfallet (`deltaAppliesTo`). En hendelse fra en person (eller i et rom) som er slettet etterpå teller ikke. `source_digest` og utfallsfeltene brukes kun til oppslaget.
 */
async function markCorrected(client: LearningClient, tenantId: string, rows: ExperienceRecord[]): Promise<ExperienceRecord[]> {
  if (rows.length === 0) return rows;
  const marked = rows.map((row) => {
    const id = String(row["experience_id"]);
    const current = currentOutcome(row);
    return { refs: correctionRefsOf(id, String(row["source_id"]), String(row["source_digest"])), current, key: ownerCorrectionKey(id, current.version) };
  });
  const events = await client.query<{ idempotency_key: string; person_id: string | null; memory_space_id: string | null; recorded_ms: number }>(
    `SELECT idempotency_key, person_id, memory_space_id, (extract(epoch FROM recorded_at) * 1000)::float8 AS recorded_ms FROM events
      WHERE tenant_id = $1 AND idempotency_key = ANY($2::text[]) AND source = $3 AND type = $4 AND envelope_version = 2 AND trust_level IN ('trusted', 'internal') AND payload ->> 'confirmation' = 'confirmed'`,
    [tenantId, marked.map((m) => m.key), OWNER_CORRECTION_SOURCE, CORRECTION_EVENT_TYPE]
  );
  const cutoffs = await readErasureCutoffs(client, tenantId);
  const fresh = new Set(events.rows.filter((e) => !erasedSince(cutoffs, e.recorded_ms, [e.person_id], e.memory_space_id)).map((e) => e.idempotency_key));
  const deltas = await client.query<{ prior_ref: string; target_ref: string | null; corrected_ms: number }>(
    `SELECT prior_ref, target_ref, (extract(epoch FROM corrected_at) * 1000)::float8 AS corrected_ms FROM ci_session_deltas
      WHERE tenant_id = $1 AND confirmation = 'confirmed' AND (prior_ref = ANY($2::text[]) OR target_ref = ANY($2::text[]))`,
    [tenantId, marked.flatMap((m) => m.refs)]
  );
  return rows.map((row, index) => {
    const { refs, current, key } = marked[index]!;
    const byDelta = deltas.rows.some((d) => (refs.includes(d.prior_ref) || (d.target_ref !== null && refs.includes(d.target_ref))) && deltaAppliesTo(d, current));
    const summary: ExperienceRecord = { ...row, corrected: fresh.has(key) || byDelta };
    for (const internal of ["source_digest", "outcome_epoch", "outcome_ms"]) delete summary[internal];
    return summary;
  });
}

export interface ExperienceDetail {
  experience: ExperienceRecord;
  missed_opportunities: ExperienceRecord[];
  corrections: ExperienceRecord[];
}

export async function getExperience(pool: LearningPool, tenantId: string, experienceId: string): Promise<ExperienceDetail | undefined> {
  return read(pool, tenantId, async (client) => {
    const found = (await client.query(`SELECT ${DETAIL_COLUMNS}, source_digest, ${OUTCOME_KEY_COLUMNS} FROM ci_experiences WHERE tenant_id = $1 AND experience_id = $2`, [tenantId, experienceId])).rows[0] as ExperienceRecord | undefined;
    if (found === undefined) return undefined;
    const current = currentOutcome(found);
    const { source_digest: sourceDigest, ...experience } = found;
    for (const internal of ["outcome_epoch", "outcome_ms"]) delete experience[internal];
    const missed = await client.query(
      `SELECT opportunity_id, hindsight_boundary, decision_stage, decision_priority, decision_notified, why_no_action, later_stage, later_priority, later_observed_at, severity, review_state
         FROM ci_missed_opportunities WHERE tenant_id = $1 AND experience_id = $2 ORDER BY later_observed_at`,
      [tenantId, experienceId]
    );
    const corrections = await client.query<ExperienceRecord & { target_ref: string | null; corrected_ms: number }>(
      `SELECT delta_id, correction_type, correction_scope, confirmation, corrected_at, prior_ref, target_ref, (extract(epoch FROM corrected_at) * 1000)::float8 AS corrected_ms FROM ci_session_deltas
        WHERE tenant_id = $1 AND (prior_ref = ANY($2::text[]) OR target_ref = ANY($2::text[])) ORDER BY corrected_at, delta_id`,
      [tenantId, correctionRefsOf(experienceId, String(experience["source_id"]), String(sourceDigest))]
    );
    // Historikken beholdes; hver rettelse merkes med om den gjelder utfallet slik det står nå (den interne utfallsreferansen vises ikke).
    const history = corrections.rows.map(({ corrected_ms: correctedMs, ...delta }) => ({
      ...delta,
      target_ref: delta.target_ref?.startsWith("ci_outcome:") === true ? null : delta.target_ref,
      current_outcome: deltaAppliesTo({ target_ref: delta.target_ref, corrected_ms: correctedMs }, current)
    }));
    return { experience, missed_opportunities: missed.rows as ExperienceRecord[], corrections: history };
  });
}

export interface ExperienceStats {
  experiences: Array<{ source_id: string; outcome_status: string; learning_eligible: boolean; n: number }>;
  marks: Array<{ source_id: string; disposition: string; n: number }>;
  missed_opportunities: number;
  corrections: number;
}

export async function experienceStats(pool: LearningPool, tenantId: string): Promise<ExperienceStats> {
  return read(pool, tenantId, async (client) => {
    const experiences = await client.query(
      "SELECT source_id, outcome_status, learning_eligible, count(*)::int AS n FROM ci_experiences WHERE tenant_id = $1 GROUP BY 1, 2, 3 ORDER BY 1, 2, 3",
      [tenantId]
    );
    const marks = await client.query("SELECT source_id, disposition, count(*)::int AS n FROM ci_capture_marks WHERE tenant_id = $1 GROUP BY 1, 2 ORDER BY 1, 2", [tenantId]);
    const missed = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM ci_missed_opportunities WHERE tenant_id = $1", [tenantId]);
    const corrections = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM ci_session_deltas WHERE tenant_id = $1", [tenantId]);
    return {
      experiences: experiences.rows as ExperienceStats["experiences"],
      marks: marks.rows as ExperienceStats["marks"],
      missed_opportunities: missed.rows[0]?.n ?? 0,
      corrections: corrections.rows[0]?.n ?? 0
    };
  });
}

export interface ForgetDeps {
  pool: LearningPool;
  tenantId: string;
  ports: Pick<ExperiencePorts, "fence" | "audit">;
}

export interface ForgetResult {
  forgotten: boolean;
  missed_removed: number;
  corrections_removed: number;
}

/**
 * Glem én erfaring: slett den (med unnlatelser og korreksjoner som peker på den på noen av sidene, og unnlatelser den var senere bevis for), merk kilderaden som `suppressed` og legg en gravstein for
 * erfaringsreferansen, så den aldri fanges igjen, heller ikke gjennom korreksjoner som peker på den. Kilderaden i den autoritative kilden røres ikke (den eies av sin egen modul).
 */
export async function forgetExperience(deps: ForgetDeps, experienceId: string, actorPersonId: string): Promise<ForgetResult> {
  return withTenantTransaction(deps.pool, deps.tenantId, async (client) => {
    await deps.ports.fence(client, deps.tenantId);
    await setLearningSpaces(client);
    await lockExperienceLedger(client, deps.tenantId);
    const found = await client.query<{ source_id: string; source_digest: string; anchor_at: string }>(
      "SELECT source_id, source_digest, observed_at::text AS anchor_at FROM ci_experiences WHERE tenant_id = $1 AND experience_id = $2 FOR UPDATE",
      [deps.tenantId, experienceId]
    );
    const target = found.rows[0];
    if (target === undefined) return { forgotten: false, missed_removed: 0, corrections_removed: 0 };
    await client.query(
      `INSERT INTO ci_capture_marks AS m (tenant_id, source_id, source_digest, disposition, source_state, anchor_at)
       VALUES ($1, $2, $3, 'suppressed', 'forgotten', $4::timestamptz)
       ON CONFLICT (tenant_id, source_id, source_digest) DO UPDATE SET disposition = 'suppressed', marked_at = now()`,
      [deps.tenantId, target.source_id, target.source_digest, target.anchor_at]
    );
    // Gravstein for selve referansen: en korreksjon som peker på det glemte (skrevet før eller etter glemmingen) leser dette merket i produsenten og fanges ikke.
    await client.query(
      `INSERT INTO ci_capture_marks AS m (tenant_id, source_id, source_digest, disposition, source_state, anchor_at)
       VALUES ($1, 'events', $2, 'suppressed', 'forgotten', $3::timestamptz)
       ON CONFLICT (tenant_id, source_id, source_digest) DO UPDATE SET disposition = 'suppressed', marked_at = now()`,
      [deps.tenantId, keyDigest(`experience:${experienceId}`), target.anchor_at]
    );
    const missed =
      (await client.query("DELETE FROM ci_missed_opportunities WHERE tenant_id = $1 AND (experience_id = $2 OR later_signal_digest = $3)", [deps.tenantId, experienceId, target.source_digest])).rowCount ?? 0;
    const corrections =
      (await client.query("DELETE FROM ci_session_deltas WHERE tenant_id = $1 AND (prior_ref = ANY($2::text[]) OR target_ref = ANY($2::text[]))", [deps.tenantId, correctionRefsOf(experienceId, target.source_id, target.source_digest)]))
        .rowCount ?? 0;
    await client.query("DELETE FROM ci_experiences WHERE tenant_id = $1 AND experience_id = $2", [deps.tenantId, experienceId]);
    await deps.ports.audit(client, deps.tenantId, {
      type: "ci.experience_forgotten",
      counts: { experiences: 1, missed: missed, corrections },
      experience_id: experienceId,
      actor_person_id: actorPersonId
    });
    return { forgotten: true, missed_removed: missed, corrections_removed: corrections };
  });
}
