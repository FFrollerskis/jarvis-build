import type pg from "pg";
import {
  OutcomeActionRecordSchema,
  OutcomeDecisionRecordSchema,
  OutcomeExperimentRecordSchema,
  OutcomeObservationRecordSchema,
  type OutcomeActionRecord,
  type OutcomeArmSummary,
  type OutcomeCursor,
  type OutcomeDecisionRecord,
  type OutcomeExperimentRecord,
  type OutcomeExperimentStatus,
  type OutcomeLearnableSpace,
  type OutcomeObservationRecord
} from "@jarvis/contracts";
import { scanStructuredForSecrets, withTenantTransaction } from "@jarvis/core";
import { isDriverError, mapDatabaseError, OutcomeLedgerError } from "./errors.ts";
import { assertLearnableSpace } from "./privacy.ts";

/**
 * WP-EV11: SQL-laget (intern; eksporteres ikke fra pakkens inngang). ALL tilgang til de fire tabellene går gjennom denne filen (unntatt SLETTING, som bare finnes i `retention.ts` og `modules/erasure/src/plan.ts`), så det finnes ETT sted som skriver og
 * ett sted som skanner etter hemmeligheter. Alt kjører i ÉN transaksjonsgrense (`inScope`): tenant-konteksten (`jarvis.tenant_id`) OG nøyaktig ETT rom (`jarvis.memory_spaces`) er satt, og RLS FORCE gjelder. Hvert tidsstempel leses som tekst med
 * mikrosekunder (`TS`), så en markør `(recorded_at, id)` aldri avrundes og leser en rad på nytt i det uendelige.
 * Hemmelighetsskanneren (`scanStructuredForSecrets`, SEC2: den ENE kilden) kjøres over HVER rad før den lagres: et funn AVVISER innsettingen (aldri redigering).
 */

export interface LedgerScope {
  readonly tenant_id: string;
  readonly memory_space_id: OutcomeLearnableSpace;
}

/**
 * Kjører `fn` i en tenant-transaksjon med NØYAKTIG ett rom satt, og fører ENHVER databasefeil gjennom `mapDatabaseError` (lukket årsak, aldri databasens tekst). `health` og `guest` avvises før databasen. En `OutcomeLedgerError` fra `fn` passerer uendret
 * (transaksjonen rulles tilbake); en programmeringsfeil (`TypeError` o.l.) kommer høylytt frem.
 */
export async function inScope<T>(pool: pg.Pool, scope: LedgerScope, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  assertLearnableSpace(scope.memory_space_id);
  try {
    return await withTenantTransaction(pool, scope.tenant_id, async (client) => {
      await client.query("SELECT set_config('jarvis.memory_spaces', $1, true)", [scope.memory_space_id]);
      return fn(client);
    });
  } catch (error) {
    throw isDriverError(error) ? mapDatabaseError(error) : error;
  }
}

/** Alle tidsstempel som tekst i UTC med mikrosekunder. */
const TS = (column: string): string => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const TAG_COLUMNS = `id, tenant_id, memory_space_id, actor_person_id, source, task_id, session_id, idempotency_key, content_digest`;

const EXPERIMENT_COLUMNS = `${TAG_COLUMNS}, domain, method, control_arm_key, treatment_arm_keys, control_share_bp, min_sample_per_arm, primary_metric_key, primary_metric_kind, expected_direction,
  ${TS("window_start")} AS window_start, ${TS("window_end")} AS window_end, ${TS("registered_at")} AS registered_at, status, ${TS("status_changed_at")} AS status_changed_at, ${TS("recorded_at")} AS recorded_at`;

const DECISION_COLUMNS = `${TAG_COLUMNS}, domain, decision_kind, strategy_key, subject_kind, subject_id, risk_class, expected_metric_key, expected_direction, expected_window_days, experiment_id, arm,
  ${TS("decided_at")} AS decided_at, ${TS("recorded_at")} AS recorded_at`;

const ACTION_COLUMNS = `${TAG_COLUMNS}, decision_id, action_ref_kind, action_ref_id, status, ${TS("acted_at")} AS acted_at, ${TS("recorded_at")} AS recorded_at`;

const OBSERVATION_COLUMNS = `${TAG_COLUMNS}, decision_id, experiment_id, arm_key, metric_key, metric_kind, treatment_n::text AS treatment_n, treatment_value, treatment_spread, control_n::text AS control_n, control_value, control_spread,
  ${TS("window_start")} AS window_start, ${TS("window_end")} AS window_end, measurement_source_kind, measurement_source_id, source_trust, verifier_kind, verifier_ref, outcome_state, data_quality, confounders, method,
  causal_confidence, supersedes, ${TS("recorded_at")} AS recorded_at`;

type Row = Record<string, unknown>;

const optional = <T>(value: T | null | undefined): T | undefined => (value === null || value === undefined ? undefined : value);

function arm(n: unknown, value: unknown, spread: unknown): OutcomeArmSummary | undefined {
  if (n === null || n === undefined) return undefined;
  return { n: Number(n), value: value as number, ...(spread === null || spread === undefined ? {} : { spread: spread as number }) };
}

function experimentFrom(row: Row): OutcomeExperimentRecord {
  return OutcomeExperimentRecordSchema.parse(row);
}

function decisionFrom(row: Row): OutcomeDecisionRecord {
  return OutcomeDecisionRecordSchema.parse({ ...row, experiment_id: optional(row["experiment_id"]), arm: optional(row["arm"]) });
}

function actionFrom(row: Row): OutcomeActionRecord {
  const { action_ref_kind: kind, action_ref_id: id, ...rest } = row;
  return OutcomeActionRecordSchema.parse({ ...rest, action_ref: { kind, id } });
}

function observationFrom(row: Row): OutcomeObservationRecord {
  const { treatment_n, treatment_value, treatment_spread, control_n, control_value, control_spread, ...rest } = row;
  return OutcomeObservationRecordSchema.parse({
    ...rest,
    experiment_id: optional(row["experiment_id"]),
    arm_key: optional(row["arm_key"]),
    verifier_ref: optional(row["verifier_ref"]),
    supersedes: optional(row["supersedes"]),
    treatment: arm(treatment_n, treatment_value, treatment_spread),
    control: arm(control_n, control_value, control_spread)
  });
}

const seen = async (client: pg.PoolClient, sql: string, params: unknown[]): Promise<Row[]> => (await client.query<Row>(sql, params)).rows;

/** Hemmelighetsvakten for ALT en kaller bestemmer: en opak referanse kan ha et gyldig format og likevel være et token. Et funn avviser innsettingen (aldri redigering). */
function assertNoSecrets(value: unknown): void {
  if (scanStructuredForSecrets(value).findings.length > 0) throw new OutcomeLedgerError("secret_detected");
}

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Oppslag (idempotens og forelder)
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export async function findExperimentByKey(client: pg.PoolClient, scope: LedgerScope, key: string): Promise<OutcomeExperimentRecord | null> {
  const rows = await seen(client, `SELECT ${EXPERIMENT_COLUMNS} FROM outcome_ledger_experiments WHERE tenant_id = $1 AND memory_space_id = $2 AND idempotency_key = $3`, [scope.tenant_id, scope.memory_space_id, key]);
  return rows[0] === undefined ? null : experimentFrom(rows[0]);
}

export async function findExperiment(client: pg.PoolClient, scope: LedgerScope, id: string, lock = false): Promise<OutcomeExperimentRecord | null> {
  const rows = await seen(client, `SELECT ${EXPERIMENT_COLUMNS} FROM outcome_ledger_experiments WHERE tenant_id = $1 AND memory_space_id = $2 AND id = $3${lock ? " FOR UPDATE" : ""}`, [scope.tenant_id, scope.memory_space_id, id]);
  return rows[0] === undefined ? null : experimentFrom(rows[0]);
}

export async function findDecisionByKey(client: pg.PoolClient, scope: LedgerScope, key: string): Promise<OutcomeDecisionRecord | null> {
  const rows = await seen(client, `SELECT ${DECISION_COLUMNS} FROM outcome_ledger_decisions WHERE tenant_id = $1 AND memory_space_id = $2 AND idempotency_key = $3`, [scope.tenant_id, scope.memory_space_id, key]);
  return rows[0] === undefined ? null : decisionFrom(rows[0]);
}

export async function findDecision(client: pg.PoolClient, scope: LedgerScope, id: string): Promise<OutcomeDecisionRecord | null> {
  const rows = await seen(client, `SELECT ${DECISION_COLUMNS} FROM outcome_ledger_decisions WHERE tenant_id = $1 AND memory_space_id = $2 AND id = $3`, [scope.tenant_id, scope.memory_space_id, id]);
  return rows[0] === undefined ? null : decisionFrom(rows[0]);
}

export async function findActionByKey(client: pg.PoolClient, scope: LedgerScope, key: string): Promise<OutcomeActionRecord | null> {
  const rows = await seen(client, `SELECT ${ACTION_COLUMNS} FROM outcome_ledger_actions WHERE tenant_id = $1 AND memory_space_id = $2 AND idempotency_key = $3`, [scope.tenant_id, scope.memory_space_id, key]);
  return rows[0] === undefined ? null : actionFrom(rows[0]);
}

export async function findObservationByKey(client: pg.PoolClient, scope: LedgerScope, key: string): Promise<OutcomeObservationRecord | null> {
  const rows = await seen(client, `SELECT ${OBSERVATION_COLUMNS} FROM outcome_ledger_observations WHERE tenant_id = $1 AND memory_space_id = $2 AND idempotency_key = $3`, [scope.tenant_id, scope.memory_space_id, key]);
  return rows[0] === undefined ? null : observationFrom(rows[0]);
}

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Innsetting (den ENE skrivestien; hver rad hemmelighetsskannes først)
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface Tagged {
  readonly id: string;
  readonly tenant_id: string;
  readonly memory_space_id: OutcomeLearnableSpace;
  readonly actor_person_id: string;
  readonly source: string;
  readonly task_id: string;
  readonly session_id: string;
  readonly idempotency_key: string;
  readonly content_digest: string;
}

export interface ExperimentInsert extends Tagged {
  readonly domain: string;
  readonly method: string;
  readonly control_arm_key: string;
  readonly treatment_arm_keys: readonly string[];
  readonly control_share_bp: number;
  readonly min_sample_per_arm: number;
  readonly primary_metric_key: string;
  readonly primary_metric_kind: string;
  readonly expected_direction: string;
  readonly window_start: string;
  readonly window_end: string;
  /** `null` = DB-klokka. */
  readonly registered_at: string | null;
  readonly status: OutcomeExperimentStatus;
}

export async function insertExperiment(client: pg.PoolClient, row: ExperimentInsert): Promise<OutcomeExperimentRecord> {
  assertNoSecrets(row);
  const rows = await seen(
    client,
    `INSERT INTO outcome_ledger_experiments (id, tenant_id, memory_space_id, actor_person_id, source, task_id, session_id, idempotency_key, content_digest, domain, method, control_arm_key, treatment_arm_keys,
        control_share_bp, min_sample_per_arm, primary_metric_key, primary_metric_kind, expected_direction, window_start, window_end, registered_at, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, COALESCE($21::timestamptz, clock_timestamp()), $22)
     RETURNING ${EXPERIMENT_COLUMNS}`,
    [row.id, row.tenant_id, row.memory_space_id, row.actor_person_id, row.source, row.task_id, row.session_id, row.idempotency_key, row.content_digest, row.domain, row.method, row.control_arm_key, [...row.treatment_arm_keys],
      row.control_share_bp, row.min_sample_per_arm, row.primary_metric_key, row.primary_metric_kind, row.expected_direction, row.window_start, row.window_end, row.registered_at, row.status]
  );
  return experimentFrom(rows[0] as Row);
}

/** Statusen FREMOVER (triggeren avviser alt annet og setter `status_changed_at` fra DB-klokka). */
export async function updateExperimentStatus(client: pg.PoolClient, scope: LedgerScope, id: string, status: OutcomeExperimentStatus): Promise<OutcomeExperimentRecord> {
  assertNoSecrets({ id, status });
  const rows = await seen(client, `UPDATE outcome_ledger_experiments SET status = $4 WHERE tenant_id = $1 AND memory_space_id = $2 AND id = $3 RETURNING ${EXPERIMENT_COLUMNS}`, [scope.tenant_id, scope.memory_space_id, id, status]);
  if (rows[0] === undefined) throw new OutcomeLedgerError("parent_not_found");
  return experimentFrom(rows[0]);
}

export interface DecisionInsert extends Tagged {
  readonly domain: string;
  readonly decision_kind: string;
  readonly strategy_key: string;
  readonly subject_kind: string;
  readonly subject_id: string;
  readonly risk_class: string;
  readonly expected_metric_key: string;
  readonly expected_direction: string;
  readonly expected_window_days: number;
  readonly experiment_id: string | null;
  readonly arm: string | null;
  readonly decided_at: string;
}

export async function insertDecision(client: pg.PoolClient, row: DecisionInsert): Promise<OutcomeDecisionRecord> {
  assertNoSecrets(row);
  const rows = await seen(
    client,
    `INSERT INTO outcome_ledger_decisions (id, tenant_id, memory_space_id, actor_person_id, source, task_id, session_id, idempotency_key, content_digest, domain, decision_kind, strategy_key, subject_kind, subject_id,
        risk_class, expected_metric_key, expected_direction, expected_window_days, experiment_id, arm, decided_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
     RETURNING ${DECISION_COLUMNS}`,
    [row.id, row.tenant_id, row.memory_space_id, row.actor_person_id, row.source, row.task_id, row.session_id, row.idempotency_key, row.content_digest, row.domain, row.decision_kind, row.strategy_key, row.subject_kind, row.subject_id,
      row.risk_class, row.expected_metric_key, row.expected_direction, row.expected_window_days, row.experiment_id, row.arm, row.decided_at]
  );
  return decisionFrom(rows[0] as Row);
}

export interface ActionInsert extends Tagged {
  readonly decision_id: string;
  readonly action_ref_kind: string;
  readonly action_ref_id: string;
  readonly status: string;
  readonly acted_at: string;
}

export async function insertAction(client: pg.PoolClient, row: ActionInsert): Promise<OutcomeActionRecord> {
  assertNoSecrets(row);
  const rows = await seen(
    client,
    `INSERT INTO outcome_ledger_actions (id, tenant_id, memory_space_id, actor_person_id, source, task_id, session_id, idempotency_key, content_digest, decision_id, action_ref_kind, action_ref_id, status, acted_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     RETURNING ${ACTION_COLUMNS}`,
    [row.id, row.tenant_id, row.memory_space_id, row.actor_person_id, row.source, row.task_id, row.session_id, row.idempotency_key, row.content_digest, row.decision_id, row.action_ref_kind, row.action_ref_id, row.status, row.acted_at]
  );
  return actionFrom(rows[0] as Row);
}

export interface ObservationInsert extends Tagged {
  readonly decision_id: string;
  readonly experiment_id: string | null;
  readonly arm_key: string | null;
  readonly metric_key: string;
  readonly metric_kind: string;
  readonly treatment: OutcomeArmSummary;
  readonly control: OutcomeArmSummary | null;
  readonly window_start: string;
  readonly window_end: string;
  readonly measurement_source_kind: string;
  readonly measurement_source_id: string;
  readonly source_trust: string;
  readonly verifier_kind: string;
  readonly verifier_ref: string | null;
  readonly outcome_state: string;
  readonly data_quality: string;
  readonly confounders: readonly string[];
  readonly method: string;
  readonly causal_confidence: string;
  readonly supersedes: string | null;
}

export async function insertObservation(client: pg.PoolClient, row: ObservationInsert): Promise<OutcomeObservationRecord> {
  assertNoSecrets(row);
  const rows = await seen(
    client,
    `INSERT INTO outcome_ledger_observations (id, tenant_id, memory_space_id, actor_person_id, source, task_id, session_id, idempotency_key, content_digest, decision_id, experiment_id, arm_key, metric_key, metric_kind,
        treatment_n, treatment_value, treatment_spread, control_n, control_value, control_spread, window_start, window_end, measurement_source_kind, measurement_source_id, source_trust, verifier_kind, verifier_ref,
        outcome_state, data_quality, confounders, method, causal_confidence, supersedes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33)
     RETURNING ${OBSERVATION_COLUMNS}`,
    [row.id, row.tenant_id, row.memory_space_id, row.actor_person_id, row.source, row.task_id, row.session_id, row.idempotency_key, row.content_digest, row.decision_id, row.experiment_id, row.arm_key, row.metric_key, row.metric_kind,
      row.treatment.n, row.treatment.value, row.treatment.spread ?? null, row.control?.n ?? null, row.control?.value ?? null, row.control?.spread ?? null, row.window_start, row.window_end, row.measurement_source_kind,
      row.measurement_source_id, row.source_trust, row.verifier_kind, row.verifier_ref, row.outcome_state, row.data_quality, [...row.confounders], row.method, row.causal_confidence, row.supersedes]
  );
  return observationFrom(rows[0] as Row);
}

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Lesing (alltid ETT (tenant, rom))
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export async function actionsOfDecision(client: pg.PoolClient, scope: LedgerScope, decisionId: string): Promise<OutcomeActionRecord[]> {
  const rows = await seen(client, `SELECT ${ACTION_COLUMNS} FROM outcome_ledger_actions WHERE tenant_id = $1 AND memory_space_id = $2 AND decision_id = $3 ORDER BY recorded_at, id`, [scope.tenant_id, scope.memory_space_id, decisionId]);
  return rows.map(actionFrom);
}

export async function observationsOfDecisions(client: pg.PoolClient, scope: LedgerScope, decisionIds: readonly string[]): Promise<OutcomeObservationRecord[]> {
  if (decisionIds.length === 0) return [];
  const rows = await seen(client, `SELECT ${OBSERVATION_COLUMNS} FROM outcome_ledger_observations WHERE tenant_id = $1 AND memory_space_id = $2 AND decision_id = ANY($3::text[]) ORDER BY recorded_at, id`, [scope.tenant_id, scope.memory_space_id, [...decisionIds]]);
  return rows.map(observationFrom);
}

export async function decisionsByIds(client: pg.PoolClient, scope: LedgerScope, ids: readonly string[]): Promise<OutcomeDecisionRecord[]> {
  if (ids.length === 0) return [];
  const rows = await seen(client, `SELECT ${DECISION_COLUMNS} FROM outcome_ledger_decisions WHERE tenant_id = $1 AND memory_space_id = $2 AND id = ANY($3::text[])`, [scope.tenant_id, scope.memory_space_id, [...ids]]);
  return rows.map(decisionFrom);
}

export async function experimentsByIds(client: pg.PoolClient, scope: LedgerScope, ids: readonly string[]): Promise<OutcomeExperimentRecord[]> {
  if (ids.length === 0) return [];
  const rows = await seen(client, `SELECT ${EXPERIMENT_COLUMNS} FROM outcome_ledger_experiments WHERE tenant_id = $1 AND memory_space_id = $2 AND id = ANY($3::text[])`, [scope.tenant_id, scope.memory_space_id, [...ids]]);
  return rows.map(experimentFrom);
}

/** Observasjoner som er erstattet av en nyere (id-ene som en annen rad peker på med `supersedes`), blant de oppgitte beslutningenes observasjoner. */
export async function supersededIds(client: pg.PoolClient, scope: LedgerScope, decisionIds: readonly string[]): Promise<Set<string>> {
  if (decisionIds.length === 0) return new Set();
  const rows = await seen(client, `SELECT DISTINCT supersedes FROM outcome_ledger_observations WHERE tenant_id = $1 AND memory_space_id = $2 AND decision_id = ANY($3::text[]) AND supersedes IS NOT NULL`, [scope.tenant_id, scope.memory_space_id, [...decisionIds]]);
  return new Set(rows.map((r) => r["supersedes"] as string));
}

export async function decisionsOfStrategy(client: pg.PoolClient, scope: LedgerScope, key: { domain: string; decision_kind: string; strategy_key: string }, limit: number): Promise<OutcomeDecisionRecord[]> {
  const rows = await seen(
    client,
    `SELECT ${DECISION_COLUMNS} FROM outcome_ledger_decisions WHERE tenant_id = $1 AND memory_space_id = $2 AND domain = $3 AND decision_kind = $4 AND strategy_key = $5 ORDER BY recorded_at DESC, id DESC LIMIT $6`,
    [scope.tenant_id, scope.memory_space_id, key.domain, key.decision_kind, key.strategy_key, limit]
  );
  return rows.map(decisionFrom);
}

export type CursorTable = "experiments" | "decisions" | "actions" | "observations";

/** Neste rader i en tabell etter markøren (`(recorded_at, id)` strengt større), i markørens rekkefølge. */
export async function pageAfter(client: pg.PoolClient, scope: LedgerScope, table: CursorTable, cursor: OutcomeCursor | null, limit: number): Promise<Row[]> {
  const cols = table === "experiments" ? EXPERIMENT_COLUMNS : table === "decisions" ? DECISION_COLUMNS : table === "actions" ? ACTION_COLUMNS : OBSERVATION_COLUMNS;
  const name = `outcome_ledger_${table}`;
  const params: unknown[] = [scope.tenant_id, scope.memory_space_id];
  let after = "";
  if (cursor !== null) {
    params.push(cursor.recorded_at, cursor.id);
    after = " AND (recorded_at, id) > ($3::timestamptz, $4::text)";
  }
  params.push(limit);
  return seen(client, `SELECT ${cols} FROM ${name} WHERE tenant_id = $1 AND memory_space_id = $2${after} ORDER BY recorded_at, id LIMIT $${params.length}`, params);
}

export const rowMappers = { experiment: experimentFrom, decision: decisionFrom, action: actionFrom, observation: observationFrom } as const;

/** Tellinger og siste registrering for rapporten (kun tall). */
export async function countRows(client: pg.PoolClient, scope: LedgerScope): Promise<{ statuses: Record<OutcomeExperimentStatus, number>; decisions: number; actions: number; observations: number; last_registered_at: string | null }> {
  const params = [scope.tenant_id, scope.memory_space_id];
  const statusRows = await seen(client, "SELECT status, count(*)::text AS n FROM outcome_ledger_experiments WHERE tenant_id = $1 AND memory_space_id = $2 GROUP BY status", params);
  const statuses: Record<OutcomeExperimentStatus, number> = { registered: 0, running: 0, closed: 0, aborted: 0 };
  for (const r of statusRows) statuses[r["status"] as OutcomeExperimentStatus] = Number(r["n"]);
  const [decisions, actions, observations, last] = await Promise.all([
    seen(client, "SELECT count(*)::text AS n FROM outcome_ledger_decisions WHERE tenant_id = $1 AND memory_space_id = $2", params),
    seen(client, "SELECT count(*)::text AS n FROM outcome_ledger_actions WHERE tenant_id = $1 AND memory_space_id = $2", params),
    seen(client, "SELECT count(*)::text AS n FROM outcome_ledger_observations WHERE tenant_id = $1 AND memory_space_id = $2", params),
    seen(client, `SELECT ${TS("max(recorded_at)")} AS at FROM outcome_ledger_experiments WHERE tenant_id = $1 AND memory_space_id = $2`, params)
  ]);
  return { statuses, decisions: Number(decisions[0]?.["n"] ?? 0), actions: Number(actions[0]?.["n"] ?? 0), observations: Number(observations[0]?.["n"] ?? 0), last_registered_at: (last[0]?.["at"] as string | null | undefined) ?? null };
}

/** De nyeste observasjonene (til påstandstellingen); en ekstra rad avslører at utvalget er avkortet. */
export async function latestObservations(client: pg.PoolClient, scope: LedgerScope, limit: number): Promise<OutcomeObservationRecord[]> {
  const rows = await seen(client, `SELECT ${OBSERVATION_COLUMNS} FROM outcome_ledger_observations WHERE tenant_id = $1 AND memory_space_id = $2 ORDER BY recorded_at DESC, id DESC LIMIT $3`, [scope.tenant_id, scope.memory_space_id, limit]);
  return rows.map(observationFrom);
}

/** WP-EV2: task-id-en til hver gjeldende (ikke erstattet) SUCCESS-observasjon registrert i `[from, to)`: én oppføring per utfall (samme task-id kan gå igjen). Kun task-id-er. */
export async function successOutcomeTaskIds(client: pg.PoolClient, scope: LedgerScope, from: Date, to: Date, limit: number): Promise<string[]> {
  const rows = await seen(
    client,
    `SELECT o.task_id FROM outcome_ledger_observations o
      WHERE o.tenant_id = $1 AND o.memory_space_id = $2 AND o.outcome_state = 'SUCCESS' AND o.recorded_at >= $3 AND o.recorded_at < $4
        AND NOT EXISTS (SELECT 1 FROM outcome_ledger_observations s WHERE s.tenant_id = o.tenant_id AND s.memory_space_id = o.memory_space_id AND s.supersedes = o.id)
      ORDER BY o.task_id, o.id LIMIT $5`,
    [scope.tenant_id, scope.memory_space_id, from, to, limit]
  );
  return rows.map((r) => r["task_id"] as string);
}

/** DB-klokka som tekst (mikrosekunder, UTC). */
export async function dbNow(client: pg.PoolClient): Promise<string> {
  const rows = await seen(client, `SELECT ${TS("clock_timestamp()")} AS at`, []);
  return (rows[0] as Row)["at"] as string;
}

/** Alle rader i en tabell for eksport (eldste først), avkortet ved `limit`. */
export async function allRows(client: pg.PoolClient, scope: LedgerScope, table: CursorTable, limit: number): Promise<Row[]> {
  return pageAfter(client, scope, table, null, limit);
}
