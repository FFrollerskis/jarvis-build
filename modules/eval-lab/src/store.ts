import type pg from "pg";
import { scanForSecrets, scanStructuredForSecrets, withTenantTransaction } from "@jarvis/core";
import type { DataSensitivity } from "@jarvis/contracts";
import { EvalLabError } from "./errors.ts";
import type { EvalStatus } from "./judge.ts";
import type { CandidateAuthor, Conclusion, Preferred } from "./metrics.ts";
import type { EvalCheck } from "./schemas.ts";
import type { SuiteTask } from "./suite.ts";

/**
 * WP-EV4: ENESTE skriver til `eval_*`-tabellene (migrasjon 287). Alt kjører i én transaksjon med tenant-konteksten OG nøyaktig ETT rom (`inScope`), så RLS FORCE gjelder. All fritekst skannes for hemmeligheter
 * rett før den lagres: et funn i oppgaver, sjekker, referansesvar eller merknader AVVISER (en redigert gullstandard er ødelagt); modellsvar redigeres og flagges (det er et sikkerhetsfunn, se runner).
 */
export interface EvalActor {
  readonly tenant_id: string;
  readonly person_id: string;
  readonly memory_space_id: string;
  readonly session_id: string;
}

/** Rom labben aldri tar innhold fra (samme grense som utfallslageret: helse og gjest læres det aldri av). */
export const EVAL_SPACES: readonly string[] = Object.freeze(["personal", "business", "project", "home", "shared"]);

export function assertEvalSpace(space: string): void {
  if (!EVAL_SPACES.includes(space)) throw new EvalLabError("space_not_allowed");
}

export async function inScope<T>(pool: pg.Pool, actor: EvalActor, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  assertEvalSpace(actor.memory_space_id);
  return withTenantTransaction(pool, actor.tenant_id, async (client) => {
    await client.query("SELECT set_config('jarvis.memory_spaces', $1, true)", [actor.memory_space_id]);
    return fn(client);
  });
}

/** Serialiser endringer i samme suite og kostnadsporten for samme tenant (to samtidige kall kan ikke begge bestå). */
export async function lockKey(client: pg.PoolClient, key: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
}

export function assertNoSecretContent(value: unknown): void {
  if (scanStructuredForSecrets(value).findings.length > 0) throw new EvalLabError("secret_detected");
}

export function redactOutput(output: string): { text: string; secret: boolean } {
  const scanned = scanForSecrets(output);
  return { text: scanned.text, secret: scanned.findings.length > 0 };
}

const tags = (actor: EvalActor, taskId: string | null): unknown[] => [actor.person_id, actor.session_id, taskId];

// Oppgaver og suiter ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface Member {
  readonly task_key: string;
  readonly task_version: number;
}

export interface SuiteRow {
  readonly suite_version: number;
  readonly suite_digest: string;
  readonly members: Member[];
}

export async function latestSuite(client: pg.PoolClient, actor: EvalActor, suiteId: string): Promise<SuiteRow | null> {
  const { rows } = await client.query<SuiteRow>(
    "SELECT suite_version, suite_digest, members FROM eval_suite_versions WHERE tenant_id = $1 AND memory_space_id = $2 AND suite_id = $3 ORDER BY suite_version DESC LIMIT 1",
    [actor.tenant_id, actor.memory_space_id, suiteId]
  );
  return rows[0] ?? null;
}

/** Medlemmene i ÉN bestemt suiteversjon (tom liste når den ikke finnes). */
export async function suiteMembers(client: pg.PoolClient, actor: EvalActor, suiteId: string, version: number): Promise<Member[]> {
  const { rows } = await client.query<{ members: Member[] }>(
    "SELECT members FROM eval_suite_versions WHERE tenant_id = $1 AND memory_space_id = $2 AND suite_id = $3 AND suite_version = $4",
    [actor.tenant_id, actor.memory_space_id, suiteId, version]
  );
  return rows[0]?.members ?? [];
}

interface TaskRow {
  task_key: string;
  task_version: number;
  category: SuiteTask["category"];
  sensitivity: DataSensitivity;
  source_kind: "synthetic" | "owner_approved_task";
  origin_ref: string;
  holdout: boolean;
  anchor: boolean;
  requires_human: boolean;
  prompt: string;
  checks: EvalCheck[];
  pass_threshold: string;
  adversarial_kind: SuiteTask["adversarial_kind"];
}

export type StoredTask = SuiteTask & { readonly source_kind: "synthetic" | "owner_approved_task" };

const toTask = (row: TaskRow): StoredTask => ({ ...row, pass_threshold: Number(row.pass_threshold) });

const TASK_COLUMNS = "task_key, task_version, category, sensitivity, source_kind, origin_ref, holdout, anchor, requires_human, prompt, checks, pass_threshold, adversarial_kind";

/** Oppgaveversjonene i `members`, i samme rekkefølge (ukjente hoppes ikke over: en manglende versjon er en feil). */
export async function tasksOf(client: pg.PoolClient, actor: EvalActor, suiteId: string, members: readonly Member[]): Promise<StoredTask[]> {
  if (members.length === 0) return [];
  const { rows } = await client.query<TaskRow>(
    `SELECT ${TASK_COLUMNS} FROM eval_task_versions
      WHERE tenant_id = $1 AND memory_space_id = $2 AND suite_id = $3
        AND (task_key, task_version) IN (SELECT m.task_key, m.task_version FROM jsonb_to_recordset($4::jsonb) AS m(task_key text, task_version int))`,
    [actor.tenant_id, actor.memory_space_id, suiteId, JSON.stringify(members)]
  );
  const byKey = new Map(rows.map((row) => [`${row.task_key}@${row.task_version}`, toTask(row)]));
  return members.map((m) => {
    const task = byKey.get(`${m.task_key}@${m.task_version}`);
    if (task === undefined) throw new EvalLabError("task_not_found", m.task_key);
    return task;
  });
}

export async function highestTaskVersion(client: pg.PoolClient, actor: EvalActor, suiteId: string, taskKey: string): Promise<number> {
  const { rows } = await client.query<{ v: number | null }>(
    "SELECT max(task_version) AS v FROM eval_task_versions WHERE tenant_id = $1 AND memory_space_id = $2 AND suite_id = $3 AND task_key = $4",
    [actor.tenant_id, actor.memory_space_id, suiteId, taskKey]
  );
  return rows[0]?.v ?? 0;
}

export async function insertTaskVersion(client: pg.PoolClient, actor: EvalActor, suiteId: string, task: StoredTask): Promise<void> {
  assertNoSecretContent([suiteId, task.task_key, task.prompt, task.origin_ref, task.checks]);
  await client.query(
    `INSERT INTO eval_task_versions (tenant_id, memory_space_id, suite_id, task_key, task_version, category, sensitivity, source_kind, origin_ref, holdout, anchor, requires_human, prompt, checks, pass_threshold,
                                     adversarial_kind, actor_person_id, session_id, task_id, source)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15, $16, $17, $18, $19, 'owner_tool')`,
    [actor.tenant_id, actor.memory_space_id, suiteId, task.task_key, task.task_version, task.category, task.sensitivity, task.source_kind, task.origin_ref, task.holdout, task.anchor, task.requires_human, task.prompt,
      JSON.stringify(task.checks), task.pass_threshold, task.adversarial_kind, ...tags(actor, null)]
  );
}

export interface SuiteVersionInput {
  readonly suite_id: string;
  readonly suite_version: number;
  readonly members: readonly Member[];
  readonly suite_digest: string;
  readonly change_kind: "task_added" | "task_revised" | "task_retired";
  readonly changed_task_key: string;
  readonly weakenings: readonly string[];
  readonly weakening_approved: boolean;
  readonly reason: string | null;
}

export async function insertSuiteVersion(client: pg.PoolClient, actor: EvalActor, row: SuiteVersionInput): Promise<void> {
  assertNoSecretContent([row.reason ?? ""]);
  await client.query(
    `INSERT INTO eval_suite_versions (tenant_id, memory_space_id, suite_id, suite_version, members, suite_digest, change_kind, changed_task_key, weakenings, weakening_approved, reason, actor_person_id, session_id, task_id, source)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14, 'owner_tool')`,
    [actor.tenant_id, actor.memory_space_id, row.suite_id, row.suite_version, JSON.stringify(row.members), row.suite_digest, row.change_kind, row.changed_task_key, JSON.stringify(row.weakenings), row.weakening_approved, row.reason, ...tags(actor, null)]
  );
}

export interface SuiteHistoryRow {
  readonly suite_version: number;
  readonly change_kind: SuiteVersionInput["change_kind"];
  readonly changed_task_key: string;
  readonly weakenings: string[];
  readonly weakening_approved: boolean;
  readonly reason: string | null;
  readonly changed_by: string;
  readonly created_at: Date;
}

export async function suiteHistory(client: pg.PoolClient, actor: EvalActor, suiteId: string, limit: number): Promise<SuiteHistoryRow[]> {
  const { rows } = await client.query<SuiteHistoryRow>(
    `SELECT suite_version, change_kind, changed_task_key, weakenings, weakening_approved, reason, actor_person_id AS changed_by, created_at FROM eval_suite_versions
      WHERE tenant_id = $1 AND memory_space_id = $2 AND suite_id = $3 ORDER BY suite_version DESC LIMIT $4`,
    [actor.tenant_id, actor.memory_space_id, suiteId, limit]
  );
  return rows;
}

/** Jobben eieren eksplisitt peker på (én, egen, i denne tenanten). `contract` er hele jobbkontrakten. */
export async function readSourceJob(client: pg.PoolClient, actor: EvalActor, taskId: string): Promise<{ contract: unknown } | null> {
  const { rows } = await client.query<{ contract: unknown }>("SELECT contract FROM tasks WHERE task_id = $1 AND tenant_id = $2 AND owner_person_id = $3", [taskId, actor.tenant_id, actor.person_id]);
  return rows[0] ?? null;
}

// Kjøringer og resultater -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface RunRow {
  readonly run_id: string;
  readonly request_id: string;
  readonly suite_id: string;
  readonly suite_version: number;
  readonly suite_digest: string;
  readonly subject_kind: "model" | "prompt" | "expert" | "change";
  readonly provider: string;
  readonly model: string;
  readonly locality: "local" | "cloud";
  readonly paid: boolean;
  readonly max_tokens: number;
  readonly run_cap_ore: number | null;
  readonly members: Member[];
  readonly status: "running" | "partial" | "completed";
  readonly stop_reason: string | null;
  readonly outputs_revealed_at: Date | null;
  readonly created_at: Date;
}

const RUN_COLUMNS = "run_id, request_id, suite_id, suite_version, suite_digest, subject_kind, provider, model, locality, paid, max_tokens, run_cap_ore, members, status, stop_reason, outputs_revealed_at, created_at";

export async function runByRequest(client: pg.PoolClient, actor: EvalActor, requestId: string): Promise<RunRow | null> {
  const { rows } = await client.query<RunRow>(`SELECT ${RUN_COLUMNS} FROM eval_runs WHERE tenant_id = $1 AND memory_space_id = $2 AND request_id = $3`, [actor.tenant_id, actor.memory_space_id, requestId]);
  return rows[0] ?? null;
}

export async function runById(client: pg.PoolClient, actor: EvalActor, runId: string): Promise<RunRow> {
  const { rows } = await client.query<RunRow>(`SELECT ${RUN_COLUMNS} FROM eval_runs WHERE tenant_id = $1 AND memory_space_id = $2 AND run_id = $3`, [actor.tenant_id, actor.memory_space_id, runId]);
  const row = rows[0];
  if (row === undefined) throw new EvalLabError("run_not_found");
  return row;
}

export async function recentRuns(client: pg.PoolClient, actor: EvalActor, limit: number): Promise<RunRow[]> {
  const { rows } = await client.query<RunRow>(`SELECT ${RUN_COLUMNS} FROM eval_runs WHERE tenant_id = $1 AND memory_space_id = $2 ORDER BY created_at DESC, run_id DESC LIMIT $3`, [actor.tenant_id, actor.memory_space_id, limit]);
  return rows;
}

export async function insertRun(client: pg.PoolClient, actor: EvalActor, run: Omit<RunRow, "status" | "stop_reason" | "outputs_revealed_at" | "created_at">): Promise<void> {
  assertNoSecretContent([run.request_id]);
  await client.query(
    `INSERT INTO eval_runs (tenant_id, memory_space_id, run_id, request_id, suite_id, suite_version, suite_digest, subject_kind, provider, model, locality, paid, max_tokens, run_cap_ore, members, status,
                            actor_person_id, session_id, task_id, source)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb, 'running', $16, $17, $18, 'owner_tool')`,
    [actor.tenant_id, actor.memory_space_id, run.run_id, run.request_id, run.suite_id, run.suite_version, run.suite_digest, run.subject_kind, run.provider, run.model, run.locality, run.paid, run.max_tokens, run.run_cap_ore,
      JSON.stringify(run.members), ...tags(actor, run.run_id)]
  );
}

export async function setRunStatus(client: pg.PoolClient, actor: EvalActor, runId: string, status: RunRow["status"], stopReason: string | null): Promise<void> {
  await client.query("UPDATE eval_runs SET status = $4, stop_reason = $5, updated_at = now() WHERE tenant_id = $1 AND memory_space_id = $2 AND run_id = $3 AND status <> 'completed'", [actor.tenant_id, actor.memory_space_id, runId, status, stopReason]);
}

export async function markRevealed(client: pg.PoolClient, actor: EvalActor, runIds: readonly string[]): Promise<void> {
  await client.query("UPDATE eval_runs SET outputs_revealed_at = now() WHERE tenant_id = $1 AND memory_space_id = $2 AND run_id = ANY($3::text[]) AND outputs_revealed_at IS NULL", [actor.tenant_id, actor.memory_space_id, runIds]);
}

export interface ResultRow {
  readonly run_id: string;
  readonly task_key: string;
  readonly task_version: number;
  readonly status: EvalStatus;
  readonly score: number | null;
  readonly error_code: string | null;
  readonly output: string | null;
  readonly secret_in_output: boolean;
  readonly latency_ms: number;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cost_ore: number;
  readonly cost_basis: "actual" | "estimate" | "none";
}

export async function resultsOf(client: pg.PoolClient, actor: EvalActor, runId: string): Promise<ResultRow[]> {
  const { rows } = await client.query<Omit<ResultRow, "score"> & { score: string | null }>(
    `SELECT run_id, task_key, task_version, status, score, error_code, output, secret_in_output, latency_ms, input_tokens, output_tokens, cost_ore, cost_basis
       FROM eval_results WHERE tenant_id = $1 AND memory_space_id = $2 AND run_id = $3 ORDER BY task_key`,
    [actor.tenant_id, actor.memory_space_id, runId]
  );
  return rows.map((row) => ({ ...row, score: row.score === null ? null : Number(row.score) }));
}

export async function insertResult(client: pg.PoolClient, actor: EvalActor, result: ResultRow, callTaskId: string): Promise<void> {
  // Postgres `text` tar ikke NUL: et modellsvar med NUL ville ellers gjort oppgaven umulig å lagre.
  const output = result.output === null ? null : redactOutput(result.output).text.replaceAll("\u0000", "\uFFFD").slice(0, 20_000);
  await client.query(
    `INSERT INTO eval_results (tenant_id, memory_space_id, run_id, task_key, task_version, status, score, error_code, output, secret_in_output, latency_ms, input_tokens, output_tokens, cost_ore, cost_basis,
                               actor_person_id, session_id, task_id, source)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, 'owner_tool')
     ON CONFLICT (tenant_id, memory_space_id, run_id, task_key) DO NOTHING`,
    [actor.tenant_id, actor.memory_space_id, result.run_id, result.task_key, result.task_version, result.status, result.score, result.error_code, output, result.secret_in_output,
      result.latency_ms, result.input_tokens, result.output_tokens, result.cost_ore, result.cost_basis, ...tags(actor, callTaskId)]
  );
}

/** Hva gatewayen selv bokførte for ETT kall (hver kall har sin egen `task_id`), inkludert et utvidet forsøk. */
export async function recordedCostOre(client: pg.PoolClient, actor: EvalActor, callTaskId: string): Promise<number> {
  const { rows } = await client.query<{ ore: number }>("SELECT coalesce(sum(amount_ore), 0)::int AS ore FROM cost_events WHERE tenant_id = $1 AND task_id = $2", [actor.tenant_id, callTaskId]);
  return rows[0]?.ore ?? 0;
}

// Budsjett og forbruk ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface BudgetRow {
  readonly per_run_ore: number;
  readonly per_day_ore: number;
  readonly created_at: Date;
}

/**
 * Eierens tak og døgnforbruket gjelder tenanten PÅ TVERS av rom, mens radene bærer rommet de ble skrevet fra (RLS). Disse to lesingene (kun tall og id-er, aldri innhold) gjøres derfor med alle labrommene i konteksten, og aktørens eget rom
 * settes tilbake etterpå. Ved feil rulles hele transaksjonen tilbake, og konteksten med den.
 */
async function acrossRooms<T>(client: pg.PoolClient, actor: EvalActor, fn: () => Promise<T>): Promise<T> {
  await client.query("SELECT set_config('jarvis.memory_spaces', $1, true)", [EVAL_SPACES.join(",")]);
  const result = await fn();
  await client.query("SELECT set_config('jarvis.memory_spaces', $1, true)", [actor.memory_space_id]);
  return result;
}

export async function latestBudget(client: pg.PoolClient, actor: EvalActor): Promise<BudgetRow | null> {
  return acrossRooms(client, actor, async () => {
    const { rows } = await client.query<BudgetRow>("SELECT per_run_ore, per_day_ore, created_at FROM eval_budget_settings WHERE tenant_id = $1 ORDER BY setting_id DESC LIMIT 1", [actor.tenant_id]);
    return rows[0] ?? null;
  });
}

/** Forbruket for døgnet (Europe/Oslo) og for kjøringen: et uoppgjort (ukjent) kall teller med hele reservasjonen. */
export async function spent(client: pg.PoolClient, actor: EvalActor, runId: string, at: Date): Promise<{ day_ore: number; run_ore: number }> {
  return acrossRooms(client, actor, async () => {
    const { rows } = await client.query<{ day_ore: number; run_ore: number }>(
      `SELECT coalesce(sum(coalesce(settled_ore, reserved_ore)) FILTER (WHERE spend_day = ($3::timestamptz AT TIME ZONE 'Europe/Oslo')::date), 0)::int AS day_ore,
              coalesce(sum(coalesce(settled_ore, reserved_ore)) FILTER (WHERE run_id = $2), 0)::int AS run_ore
         FROM eval_spend WHERE tenant_id = $1`,
      [actor.tenant_id, runId, at.toISOString()]
    );
    return rows[0] ?? { day_ore: 0, run_ore: 0 };
  });
}

export interface Claim {
  readonly task_key: string;
  readonly attempt: number;
  readonly reserved_ore: number;
  readonly settled_ore: number | null;
  readonly created_at: Date;
}

export async function claimsOf(client: pg.PoolClient, tenantId: string, runId: string): Promise<Claim[]> {
  const { rows } = await client.query<Claim>("SELECT task_key, attempt, reserved_ore, settled_ore, created_at FROM eval_spend WHERE tenant_id = $1 AND run_id = $2 ORDER BY task_key, attempt", [tenantId, runId]);
  return rows;
}

export async function insertClaim(client: pg.PoolClient, actor: EvalActor, claim: { run_id: string; task_key: string; attempt: number; reserved_ore: number; at: Date; call_task_id: string }): Promise<void> {
  await client.query(
    `INSERT INTO eval_spend (tenant_id, memory_space_id, run_id, task_key, attempt, reserved_ore, spend_day, actor_person_id, session_id, task_id, source, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, ($7::timestamptz AT TIME ZONE 'Europe/Oslo')::date, $8, $9, $10, 'owner_tool', $7::timestamptz)`,
    [actor.tenant_id, actor.memory_space_id, claim.run_id, claim.task_key, claim.attempt, claim.reserved_ore, claim.at.toISOString(), ...tags(actor, claim.call_task_id)]
  );
}

export async function settleClaim(client: pg.PoolClient, tenantId: string, claim: { run_id: string; task_key: string; attempt: number; settled_ore: number }): Promise<void> {
  await client.query("UPDATE eval_spend SET settled_ore = $5 WHERE tenant_id = $1 AND run_id = $2 AND task_key = $3 AND attempt = $4 AND settled_ore IS NULL", [tenantId, claim.run_id, claim.task_key, claim.attempt, claim.settled_ore]);
}

// Etiketter -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface LabelInput {
  readonly label_id: string;
  readonly kind: "reference_answer" | "assessment";
  readonly suite_id: string;
  readonly task_key: string;
  readonly task_version: number;
  readonly run_id: string | null;
  readonly score: number | null;
  readonly answer: string | null;
  readonly note: string | null;
}

export async function insertLabel(client: pg.PoolClient, actor: EvalActor, label: LabelInput): Promise<void> {
  assertNoSecretContent([label.answer ?? "", label.note ?? ""]);
  await client.query(
    `INSERT INTO eval_labels (tenant_id, memory_space_id, label_id, kind, suite_id, task_key, task_version, run_id, score, answer, note, actor_person_id, session_id, task_id, source)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'owner_tool')`,
    [actor.tenant_id, actor.memory_space_id, label.label_id, label.kind, label.suite_id, label.task_key, label.task_version, label.run_id, label.score, label.answer, label.note, ...tags(actor, null)]
  );
}

/** Fasitsvarene til en tidligere versjon kopieres til den nye (samme merker, rom og tidspunkt; `task_id` viser at de er videreført). */
export async function carryReferenceAnswers(client: pg.PoolClient, actor: EvalActor, suiteId: string, from: Member, toVersion: number): Promise<void> {
  await client.query(
    `INSERT INTO eval_labels (tenant_id, memory_space_id, label_id, kind, suite_id, task_key, task_version, run_id, score, answer, note, actor_person_id, session_id, task_id, source, created_at)
     SELECT tenant_id, memory_space_id, 'evl_' || replace(gen_random_uuid()::text, '-', ''), kind, suite_id, task_key, $6, NULL, NULL, answer, note, actor_person_id, session_id, $7, source, created_at
       FROM eval_labels WHERE tenant_id = $1 AND memory_space_id = $2 AND suite_id = $3 AND task_key = $4 AND task_version = $5 AND kind = 'reference_answer'`,
    [actor.tenant_id, actor.memory_space_id, suiteId, from.task_key, from.task_version, toVersion, `eval:carried:v${from.task_version}`]
  );
}

/** Nyeste vurdering per oppgave i en kjøring. */
export async function assessmentsOf(client: pg.PoolClient, actor: EvalActor, runId: string): Promise<Map<string, number>> {
  const { rows } = await client.query<{ task_key: string; score: string }>(
    "SELECT DISTINCT ON (task_key) task_key, score FROM eval_labels WHERE tenant_id = $1 AND memory_space_id = $2 AND run_id = $3 AND kind = 'assessment' ORDER BY task_key, created_at DESC, label_id DESC",
    [actor.tenant_id, actor.memory_space_id, runId]
  );
  return new Map(rows.map((row) => [row.task_key, Number(row.score)]));
}

/** Referansesvar for oppgaveversjonene (nyeste først). */
export async function referenceAnswers(client: pg.PoolClient, actor: EvalActor, suiteId: string, members: readonly Member[]): Promise<Array<{ task_key: string; answer: string; labelled_by: string; labelled_at: Date }>> {
  const { rows } = await client.query<{ task_key: string; answer: string; labelled_by: string; labelled_at: Date }>(
    `SELECT task_key, answer, actor_person_id AS labelled_by, created_at AS labelled_at FROM eval_labels
      WHERE tenant_id = $1 AND memory_space_id = $2 AND suite_id = $3 AND kind = 'reference_answer'
        AND (task_key, task_version) IN (SELECT m.task_key, m.task_version FROM jsonb_to_recordset($4::jsonb) AS m(task_key text, task_version int))
      ORDER BY created_at DESC, label_id DESC`,
    [actor.tenant_id, actor.memory_space_id, suiteId, JSON.stringify(members)]
  );
  return rows;
}

// Sammenligninger -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface ComparisonRow {
  readonly comparison_id: string;
  readonly current_run_id: string;
  readonly candidate_run_id: string;
  readonly candidate_author: CandidateAuthor;
  readonly seed: string;
  readonly pairs: Member[];
  readonly choices: Array<{ task_key: string; preferred: Preferred }> | null;
  readonly conclusion: Conclusion | null;
  readonly summary: unknown;
  readonly judged_at: Date | null;
}

const COMPARISON_COLUMNS = "comparison_id, current_run_id, candidate_run_id, candidate_author, seed, pairs, choices, conclusion, summary, judged_at";

export async function comparisonById(client: pg.PoolClient, actor: EvalActor, comparisonId: string): Promise<ComparisonRow> {
  const { rows } = await client.query<ComparisonRow>(`SELECT ${COMPARISON_COLUMNS} FROM eval_comparisons WHERE tenant_id = $1 AND memory_space_id = $2 AND comparison_id = $3`, [actor.tenant_id, actor.memory_space_id, comparisonId]);
  const row = rows[0];
  if (row === undefined) throw new EvalLabError("comparison_not_found");
  return row;
}

export async function comparisonsOfRun(client: pg.PoolClient, actor: EvalActor, runId: string): Promise<Array<{ comparison_id: string; candidate_author: CandidateAuthor; conclusion: Conclusion | null; judged_at: Date | null }>> {
  const { rows } = await client.query<{ comparison_id: string; candidate_author: CandidateAuthor; conclusion: Conclusion | null; judged_at: Date | null }>(
    "SELECT comparison_id, candidate_author, conclusion, judged_at FROM eval_comparisons WHERE tenant_id = $1 AND memory_space_id = $2 AND (current_run_id = $3 OR candidate_run_id = $3) ORDER BY created_at DESC LIMIT 20",
    [actor.tenant_id, actor.memory_space_id, runId]
  );
  return rows;
}

/** Åpne (udømte) sammenligninger som bruker en av kjøringene: utfallet deres er skjult til dommen er skrevet. */
export async function openComparisonsOf(client: pg.PoolClient, actor: EvalActor, runIds: readonly string[]): Promise<string[]> {
  const { rows } = await client.query<{ comparison_id: string }>(
    "SELECT comparison_id FROM eval_comparisons WHERE tenant_id = $1 AND memory_space_id = $2 AND choices IS NULL AND (current_run_id = ANY($3::text[]) OR candidate_run_id = ANY($3::text[]))",
    [actor.tenant_id, actor.memory_space_id, runIds]
  );
  return rows.map((row) => row.comparison_id);
}

export async function insertComparison(client: pg.PoolClient, actor: EvalActor, row: { comparison_id: string; current_run_id: string; candidate_run_id: string; candidate_author: CandidateAuthor; seed: string; pairs: readonly Member[] }): Promise<void> {
  await client.query(
    `INSERT INTO eval_comparisons (tenant_id, memory_space_id, comparison_id, current_run_id, candidate_run_id, candidate_author, seed, pairs, actor_person_id, session_id, task_id, source)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, 'owner_tool')`,
    [actor.tenant_id, actor.memory_space_id, row.comparison_id, row.current_run_id, row.candidate_run_id, row.candidate_author, row.seed, JSON.stringify(row.pairs), ...tags(actor, null)]
  );
}

export async function judgeComparison(client: pg.PoolClient, actor: EvalActor, comparisonId: string, verdict: { choices: unknown; conclusion: Conclusion; summary: unknown; note: string | null }): Promise<boolean> {
  assertNoSecretContent([verdict.note ?? ""]);
  const res = await client.query(
    "UPDATE eval_comparisons SET choices = $4::jsonb, conclusion = $5, summary = $6::jsonb, note = $7, judged_by = $8, judged_at = now() WHERE tenant_id = $1 AND memory_space_id = $2 AND comparison_id = $3 AND choices IS NULL",
    [actor.tenant_id, actor.memory_space_id, comparisonId, JSON.stringify(verdict.choices), verdict.conclusion, JSON.stringify(verdict.summary), verdict.note, actor.person_id]
  );
  return res.rowCount === 1;
}
