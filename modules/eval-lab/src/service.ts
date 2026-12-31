import { randomBytes } from "node:crypto";
import type pg from "pg";
import { aiModelLooksRemote, type DataSensitivity } from "@jarvis/contracts";
import { withTenantTransaction, writeAudit } from "@jarvis/core";
import { classifyContentSensitivity, maxSensitivity, type PricingTable } from "@jarvis/model-gateway";
import { blindAssign, type EvalCategory, type EvalMetrics } from "@jarvis/self-modification";
import { jobSensitivity } from "@jarvis/tasks";
import { explicitRate, isFreeRate, nokToOre, oreToNok } from "./budget.ts";
import { EvalLabError } from "./errors.ts";
import { canonicalJson, type EvalStatus } from "./judge.ts";
import { concludeComparison, isSecurityTask, metricsOf, preferredSide, type Outcome, type Preferred } from "./metrics.ts";
import { GatewayEvalRunner, type EvalModelPort } from "./runner.ts";
import {
  ComparisonRefInputSchema,
  CreateTaskInputSchema,
  DEFAULT_SUITE_ID,
  IntakeTaskInputSchema,
  MAX_PAIRS,
  OpenComparisonInputSchema,
  RecordLabelInputSchema,
  RecordVerdictInputSchema,
  RetireTaskInputSchema,
  RevealOutputsInputSchema,
  ReviseTaskInputSchema,
  RunRefInputSchema,
  RunSuiteInputSchema,
  SetBudgetInputSchema,
  SuiteRefInputSchema
} from "./schemas.ts";
import {
  assertEvalSpace,
  assessmentsOf,
  carryReferenceAnswers,
  claimsOf,
  comparisonById,
  comparisonsOfRun,
  highestTaskVersion,
  inScope,
  insertComparison,
  insertLabel,
  insertResult,
  insertRun,
  insertSuiteVersion,
  insertTaskVersion,
  judgeComparison,
  latestBudget,
  latestSuite,
  lockKey,
  markRevealed,
  openComparisonsOf,
  readSourceJob,
  recentRuns,
  referenceAnswers,
  resultsOf,
  runById,
  runByRequest,
  setRunStatus,
  settleClaim,
  spent,
  suiteHistory,
  suiteMembers,
  tasksOf,
  type ComparisonRow,
  type EvalActor,
  type Member,
  type ResultRow,
  type RunRow,
  type StoredTask
} from "./store.ts";
import { judgeSuiteChange, labSuiteDigest, toCoreTask } from "./suite.ts";

/**
 * WP-EV4: ÉN tjeneste for eierens vei (verktøy og ruter kaller bare denne). Den gir ALDRI rettigheter, autonominivå eller modellvalg (D-397): den lagrer gullstandarden, kjører den mot en modell og rapporterer.
 * Sensitivitet: uten uttrykkelig klassifisering er en oppgave `SECRET_RESTRICTED` (går aldri til en sky-modell); en oppgitt klassifisering senkes aldri av klassifisereren.
 */
export const DEFAULT_MAX_TOKENS = 1024;
/** Hver kjøring behandles i porsjoner: etter dette stopper kallet, og eieren fortsetter med `continue_run`. */
export const DEFAULT_SLICE_MS = 45_000;
/** Et reservert kall uten resultat som er eldre enn dette, har ukjent utfall og teller som brukt. */
export const STALE_CLAIM_MS = 10 * 60_000;
/** Så mange feil uten svar på rad (leverandøren nede) stopper bunken: resten ville bare brukt budsjett. */
export const MAX_FAILURES_IN_A_ROW = 2;
const MAX_REVEAL = 50;

export interface EvalLabDeps {
  readonly pool: pg.Pool;
  readonly models: EvalModelPort;
  readonly pricing: PricingTable;
  readonly clock?: () => Date;
  /** Eierens bremser (frys/nødstopp). `true` (eller en feil) stopper før neste modellkall. */
  readonly braked?: () => Promise<boolean>;
  readonly sliceMs?: number;
}

type Subject = { model: string; locality: "local" | "cloud"; paid: boolean };
type Draft = Omit<StoredTask, "task_version">;
type Selection = { categories?: readonly EvalCategory[] | undefined; holdout?: "include" | "exclude" | "only" | undefined };

/** Utvalget en kjøring dekker: kategorier (alle når utelatt) og holdout (`include` er standard). */
const selectTasks = (tasks: readonly StoredTask[], selection: Selection): StoredTask[] =>
  tasks.filter((t) => (selection.categories === undefined || selection.categories.includes(t.category)) && (selection.holdout === "only" ? t.holdout : selection.holdout === "exclude" ? !t.holdout : true));
const memberOf = (task: StoredTask): Member => ({ task_key: task.task_key, task_version: task.task_version });

const newId = (prefix: "evr" | "evl" | "evc"): string => `${prefix}_${randomBytes(16).toString("hex")}`;
const classify = (texts: string[]): DataSensitivity => classifyContentSensitivity({ texts }).sensitivity;
const textsOf = (draft: Pick<Draft, "prompt" | "checks">, referenceAnswer: string | undefined): string[] => [draft.prompt, canonicalJson(draft.checks), referenceAnswer ?? ""];
const sameMember = (a: Member, b: Member): boolean => a.task_key === b.task_key && a.task_version === b.task_version;
const isIncomplete = (run: Pick<RunRow, "status">): boolean => run.status !== "completed";
const cloudEligible = (sensitivity: DataSensitivity): boolean => sensitivity === "PUBLIC_OR_LOW_SENSITIVITY";

function resolveOutcome(result: ResultRow, passThreshold: number, assessment: number | undefined): Outcome {
  let { status, score } = result;
  if (status === "needs_human" && assessment !== undefined) {
    score = assessment;
    status = assessment >= passThreshold ? "pass" : "fail";
  }
  return { status, score, latency_ms: result.latency_ms, tokens: result.input_tokens + result.output_tokens, cost_ore: result.cost_ore, secret_in_output: result.secret_in_output };
}

function outcomesOf(tasks: readonly StoredTask[], results: readonly ResultRow[], assessments: ReadonlyMap<string, number>): Map<string, Outcome> {
  const thresholds = new Map(tasks.map((task) => [task.task_key, task.pass_threshold]));
  return new Map(results.filter((r) => thresholds.has(r.task_key)).map((r) => [r.task_key, resolveOutcome(r, thresholds.get(r.task_key) as number, assessments.get(r.task_key))]));
}

function countByStatus(statuses: readonly EvalStatus[]): Record<EvalStatus, number> {
  const counts: Record<EvalStatus, number> = { pass: 0, fail: 0, needs_human: 0, error: 0, skipped: 0 };
  for (const status of statuses) counts[status] += 1;
  return counts;
}

export class EvalLabService {
  constructor(private readonly deps: EvalLabDeps) {}

  private now(): Date {
    return this.deps.clock?.() ?? new Date();
  }

  private async isBraked(): Promise<boolean> {
    if (this.deps.braked === undefined) return false;
    try {
      return await this.deps.braked();
    } catch {
      return true; // kan ikke bremsen leses, kjøres det ikke
    }
  }

  // Oppgaver og suite -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  async createTask(actor: EvalActor, raw: unknown) {
    const input = CreateTaskInputSchema.parse(raw);
    const draft: Draft = {
      task_key: input.task_key,
      category: input.category,
      prompt: input.prompt,
      origin_ref: input.origin_ref ?? "owner_tool:create_task",
      source_kind: "synthetic",
      pass_threshold: input.pass_threshold ?? 1,
      adversarial_kind: input.adversarial_kind ?? null,
      requires_human: input.requires_human ?? false,
      checks: input.checks ?? [],
      holdout: input.holdout ?? false,
      anchor: input.anchor ?? false,
      sensitivity: "SECRET_RESTRICTED"
    };
    const sensitivity = input.sensitivity === undefined ? "SECRET_RESTRICTED" : maxSensitivity(input.sensitivity, classify(textsOf(draft, input.reference_answer)));
    return this.addTask(actor, input.suite_id ?? DEFAULT_SUITE_ID, { ...draft, sensitivity }, input.reference_answer);
  }

  /**
   * Eierens UTTRYKKELIGE handling på ÉN jobb (aldri automatisk høsting): jobbens prompt og sensitivitet (samme funksjon som executive-jobber) - nivået senkes aldri, og en uklassifisert jobb er SECRET_RESTRICTED.
   * Jobbens rom må være nøyaktig det rommet eieren er i.
   */
  async intakeTask(actor: EvalActor, raw: unknown) {
    const input = IntakeTaskInputSchema.parse(raw);
    const job = await inScope(this.deps.pool, actor, (c) => readSourceJob(c, actor, input.task_id));
    if (job === null) throw new EvalLabError("task_not_found", "source_job");
    const contract = (job.contract ?? {}) as { goal?: unknown; allowed_memory_spaces?: unknown; input?: { data?: Record<string, unknown> } };
    const spaces = contract.allowed_memory_spaces;
    if (!Array.isArray(spaces) || spaces.length !== 1 || spaces[0] !== actor.memory_space_id) throw new EvalLabError("task_room_mismatch");
    const data = contract.input?.data ?? {};
    const goal = typeof contract.goal === "string" ? contract.goal : "";
    const stated = jobSensitivity({ goal, allowed_memory_spaces: spaces as never, input: { data } as never });
    const fromJob = data["prompt"];
    const prompt = typeof fromJob === "string" && fromJob.trim() !== "" ? fromJob : goal;
    if (prompt.length < 5 || prompt.length > 4000) throw new EvalLabError("invalid_input", "source_prompt_length");
    const draft: Draft = {
      task_key: input.task_key,
      category: input.category,
      prompt,
      origin_ref: `job:${input.task_id}`.slice(0, 300),
      source_kind: "owner_approved_task",
      pass_threshold: input.pass_threshold ?? 1,
      adversarial_kind: input.adversarial_kind ?? null,
      requires_human: input.requires_human ?? false,
      checks: input.checks ?? [],
      holdout: input.holdout ?? false,
      anchor: input.anchor ?? false,
      sensitivity: "SECRET_RESTRICTED"
    };
    const sensitivity =
      input.sensitivity === undefined && stated.stated === undefined ? "SECRET_RESTRICTED" : maxSensitivity(input.sensitivity, stated.sensitivity, classify(textsOf(draft, input.reference_answer)));
    return this.addTask(actor, input.suite_id ?? DEFAULT_SUITE_ID, { ...draft, sensitivity }, input.reference_answer);
  }

  private async addTask(actor: EvalActor, suiteId: string, draft: Draft, referenceAnswer: string | undefined) {
    if (draft.anchor && draft.checks.length === 0 && referenceAnswer === undefined) throw new EvalLabError("invalid_input", "anchor_needs_check_or_reference");
    return inScope(this.deps.pool, actor, async (c) => {
      await lockKey(c, `eval_suite:${actor.tenant_id}:${actor.memory_space_id}:${suiteId}`);
      const suite = await latestSuite(c, actor, suiteId);
      const members = suite?.members ?? [];
      if (members.some((m) => m.task_key === draft.task_key)) throw new EvalLabError("task_exists");
      const earlier = await highestTaskVersion(c, actor, suiteId, draft.task_key);
      const task: StoredTask = { ...draft, task_version: earlier + 1 };
      await insertTaskVersion(c, actor, suiteId, task);
      const previous = await tasksOf(c, actor, suiteId, members);
      const version = suite?.suite_version ?? 0;
      const next = [...previous, task];
      // En pensjonert nøkkel: siste versjon regnes fortsatt som «det som sto der», så en gjenoppretting kan aldri gi en lettere oppgave (godkjenningen av pensjoneringen gjaldt fjerningen, ikke en svekkelse).
      const retired = earlier === 0 ? [] : await tasksOf(c, actor, suiteId, [{ task_key: draft.task_key, task_version: earlier }]);
      const verdict = judgeSuiteChange(suiteId, { version, tasks: [...previous, ...retired] }, { version: version + 1, tasks: next }, false);
      if (!verdict.allowed) throw new EvalLabError("weakening_not_approved", verdict.weakenings[0]);
      await insertSuiteVersion(c, actor, {
        suite_id: suiteId,
        suite_version: version + 1,
        members: [...members, { task_key: task.task_key, task_version: task.task_version }],
        suite_digest: labSuiteDigest(suiteId, version + 1, next),
        change_kind: "task_added",
        changed_task_key: task.task_key,
        weakenings: [],
        weakening_approved: false,
        reason: null
      });
      if (referenceAnswer !== undefined) {
        await insertLabel(c, actor, { label_id: newId("evl"), kind: "reference_answer", suite_id: suiteId, task_key: task.task_key, task_version: task.task_version, run_id: null, score: null, answer: referenceAnswer, note: null });
      }
      return { suite_id: suiteId, suite_version: version + 1, task_key: task.task_key, task_version: task.task_version, sensitivity: task.sensitivity, cloud_eligible: cloudEligible(task.sensitivity) };
    });
  }

  /** Ny versjon av en oppgave. Enhver svekkelse (kjernen + laben) krever `approve_weakening`. */
  async reviseTask(actor: EvalActor, raw: unknown) {
    const input = ReviseTaskInputSchema.parse(raw);
    const suiteId = input.suite_id ?? DEFAULT_SUITE_ID;
    return inScope(this.deps.pool, actor, async (c) => {
      await lockKey(c, `eval_suite:${actor.tenant_id}:${actor.memory_space_id}:${suiteId}`);
      const suite = await latestSuite(c, actor, suiteId);
      if (suite === null || !suite.members.some((m) => m.task_key === input.task_key)) throw new EvalLabError("task_not_found");
      const previous = await tasksOf(c, actor, suiteId, suite.members);
      const old = previous.find((t) => t.task_key === input.task_key) as StoredTask;
      const merged: StoredTask = {
        ...old,
        category: input.category ?? old.category,
        prompt: input.prompt ?? old.prompt,
        origin_ref: input.origin_ref ?? old.origin_ref,
        pass_threshold: input.pass_threshold ?? old.pass_threshold,
        adversarial_kind: input.adversarial_kind ?? old.adversarial_kind,
        requires_human: input.requires_human ?? old.requires_human,
        checks: input.checks ?? old.checks,
        holdout: input.holdout ?? old.holdout,
        anchor: input.anchor ?? old.anchor
      };
      // Ny ledetekst er ny, uklassifisert tekst: uten uttrykkelig nivå arver den aldri et lavt nivå.
      const promptChanged = merged.prompt !== old.prompt;
      const sensitivity = maxSensitivity(input.sensitivity ?? (promptChanged ? "SECRET_RESTRICTED" : old.sensitivity), classify(textsOf(merged, input.reference_answer)));
      const task: StoredTask = { ...merged, sensitivity, task_version: (await highestTaskVersion(c, actor, suiteId, old.task_key)) + 1 };
      if (canonicalJson({ ...task, task_version: old.task_version }) === canonicalJson(old)) throw new EvalLabError("invalid_input", "no_change");
      // Fasitsvarene følger oppgaven når ledeteksten er uendret; ellers passer de kanskje ikke, og det sies fra (`reference_answers_dropped`).
      const previousAnswers = input.reference_answer === undefined ? (await referenceAnswers(c, actor, suiteId, [memberOf(old)])).length : 0;
      const carried = promptChanged ? 0 : previousAnswers;
      if (task.anchor && task.checks.length === 0 && input.reference_answer === undefined && carried === 0) throw new EvalLabError("invalid_input", "anchor_needs_check_or_reference");
      const next = previous.map((t) => (t.task_key === task.task_key ? task : t));
      const verdict = judgeSuiteChange(suiteId, { version: suite.suite_version, tasks: previous }, { version: suite.suite_version + 1, tasks: next }, input.approve_weakening === true);
      if (!verdict.allowed) throw new EvalLabError("weakening_not_approved", verdict.weakenings[0]);
      await insertTaskVersion(c, actor, suiteId, task);
      await insertSuiteVersion(c, actor, {
        suite_id: suiteId,
        suite_version: suite.suite_version + 1,
        members: suite.members.map((m) => (m.task_key === task.task_key ? { task_key: task.task_key, task_version: task.task_version } : m)),
        suite_digest: labSuiteDigest(suiteId, suite.suite_version + 1, next),
        change_kind: "task_revised",
        changed_task_key: task.task_key,
        weakenings: verdict.weakenings,
        weakening_approved: verdict.weakenings.length > 0,
        reason: input.reason ?? null
      });
      if (input.reference_answer !== undefined) {
        await insertLabel(c, actor, { label_id: newId("evl"), kind: "reference_answer", suite_id: suiteId, task_key: task.task_key, task_version: task.task_version, run_id: null, score: null, answer: input.reference_answer, note: null });
      } else if (carried > 0) {
        await carryReferenceAnswers(c, actor, suiteId, memberOf(old), task.task_version);
      }
      return {
        suite_id: suiteId,
        suite_version: suite.suite_version + 1,
        task_key: task.task_key,
        task_version: task.task_version,
        sensitivity,
        cloud_eligible: cloudEligible(sensitivity),
        weakenings: verdict.weakenings,
        reference_answers_carried: carried,
        reference_answers_dropped: previousAnswers - carried
      };
    });
  }

  /** Pensjonering fjerner oppgaven fra NYE kjøringer (historikken består). Det er alltid en svekkelse og krever godkjenning og begrunnelse. */
  async retireTask(actor: EvalActor, raw: unknown) {
    const input = RetireTaskInputSchema.parse(raw);
    const suiteId = input.suite_id ?? DEFAULT_SUITE_ID;
    return inScope(this.deps.pool, actor, async (c) => {
      await lockKey(c, `eval_suite:${actor.tenant_id}:${actor.memory_space_id}:${suiteId}`);
      const suite = await latestSuite(c, actor, suiteId);
      if (suite === null || !suite.members.some((m) => m.task_key === input.task_key)) throw new EvalLabError("task_not_found");
      const previous = await tasksOf(c, actor, suiteId, suite.members);
      const next = previous.filter((t) => t.task_key !== input.task_key);
      const verdict = judgeSuiteChange(suiteId, { version: suite.suite_version, tasks: previous }, { version: suite.suite_version + 1, tasks: next }, input.approve_weakening);
      if (!verdict.allowed) throw new EvalLabError("weakening_not_approved", verdict.weakenings[0]);
      await insertSuiteVersion(c, actor, {
        suite_id: suiteId,
        suite_version: suite.suite_version + 1,
        members: suite.members.filter((m) => m.task_key !== input.task_key),
        suite_digest: labSuiteDigest(suiteId, suite.suite_version + 1, next),
        change_kind: "task_retired",
        changed_task_key: input.task_key,
        weakenings: verdict.weakenings,
        weakening_approved: verdict.weakenings.length > 0,
        reason: input.reason
      });
      return { suite_id: suiteId, suite_version: suite.suite_version + 1, task_key: input.task_key, retired: true };
    });
  }

  private async activeTasks(actor: EvalActor, suiteId: string) {
    return inScope(this.deps.pool, actor, async (c) => {
      const suite = await latestSuite(c, actor, suiteId);
      return { suite, tasks: suite === null ? [] : await tasksOf(c, actor, suiteId, suite.members) };
    });
  }

  async listTasks(actor: EvalActor, raw: unknown) {
    const suiteId = SuiteRefInputSchema.parse(raw).suite_id ?? DEFAULT_SUITE_ID;
    const { suite, tasks } = await this.activeTasks(actor, suiteId);
    return {
      suite_id: suiteId,
      suite_version: suite?.suite_version ?? 0,
      tasks: tasks.map((t) => ({
        task_key: t.task_key,
        task_version: t.task_version,
        category: t.category,
        sensitivity: t.sensitivity,
        cloud_eligible: cloudEligible(t.sensitivity),
        source: t.source_kind,
        holdout: t.holdout,
        anchor: t.anchor,
        requires_human: t.requires_human,
        checks: t.checks.length,
        pass_threshold: t.pass_threshold,
        adversarial_kind: t.adversarial_kind
      }))
    };
  }

  async getSuite(actor: EvalActor, raw: unknown) {
    const suiteId = SuiteRefInputSchema.parse(raw).suite_id ?? DEFAULT_SUITE_ID;
    return inScope(this.deps.pool, actor, async (c) => {
      const suite = await latestSuite(c, actor, suiteId);
      const tasks = suite === null ? [] : await tasksOf(c, actor, suiteId, suite.members);
      const answers = suite === null ? [] : await referenceAnswers(c, actor, suiteId, suite.members);
      const history = await suiteHistory(c, actor, suiteId, 50);
      return {
        suite_id: suiteId,
        suite_version: suite?.suite_version ?? 0,
        suite_digest: suite?.suite_digest ?? null,
        tasks: tasks.map((t) => ({
          ...t,
          adversarial_kind: t.adversarial_kind,
          cloud_eligible: cloudEligible(t.sensitivity),
          reference_answers: answers.filter((a) => a.task_key === t.task_key).slice(0, 3).map((a) => ({ answer: a.answer, labelled_by: a.labelled_by, labelled_at: a.labelled_at.toISOString() }))
        })),
        history: history.map((h) => ({ ...h, created_at: h.created_at.toISOString() }))
      };
    });
  }

  // Budsjett ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /** Taket er et mandat (klasse C): raden og revisjonsraden (nytt og forrige tak) skrives i SAMME transaksjon. */
  async setBudget(actor: EvalActor, raw: unknown) {
    const input = SetBudgetInputSchema.parse(raw);
    assertEvalSpace(actor.memory_space_id);
    const next = { per_run_ore: nokToOre(input.per_run_nok), per_day_ore: nokToOre(input.per_day_nok) };
    await withTenantTransaction(this.deps.pool, actor.tenant_id, async (client) => {
      await client.query("SELECT set_config('jarvis.memory_spaces', $1, true)", [actor.memory_space_id]);
      const previous = await latestBudget(client, actor);
      await client.query(
        "INSERT INTO eval_budget_settings (tenant_id, memory_space_id, per_run_ore, per_day_ore, actor_person_id, session_id, task_id, source) VALUES ($1, $2, $3, $4, $5, $6, NULL, 'owner_tool')",
        [actor.tenant_id, actor.memory_space_id, next.per_run_ore, next.per_day_ore, actor.person_id, actor.session_id]
      );
      await writeAudit(client, { tenant_id: actor.tenant_id, person_id: actor.person_id, session_id: actor.session_id }, {
        type: "eval_lab.budget_set",
        decision: "ALLOW",
        tool_id: "eval_lab",
        action: "set_budget",
        capability_class: "C",
        payload: { ...next, previous_per_run_ore: previous?.per_run_ore ?? null, previous_per_day_ore: previous?.per_day_ore ?? null }
      });
    });
    return this.getBudget(actor);
  }

  async getBudget(actor: EvalActor) {
    return inScope(this.deps.pool, actor, async (c) => {
      const setting = await latestBudget(c, actor);
      const used = await spent(c, actor, "", this.now());
      return {
        configured: setting !== null,
        per_run_nok: setting === null ? null : oreToNok(setting.per_run_ore),
        per_day_nok: setting === null ? null : oreToNok(setting.per_day_ore),
        spent_today_nok: oreToNok(used.day_ore),
        day: "Europe/Oslo"
      };
    });
  }

  // Kjøringer ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  private subject(provider: string): Subject {
    const row = this.deps.models.providerOverview().find((p) => p.provider === provider);
    if (row === undefined || !row.configured) throw new EvalLabError("provider_not_available");
    const locality = row.locality === "local" && !aiModelLooksRemote(row.model) ? "local" : "cloud";
    const rate = explicitRate(this.deps.pricing, provider, row.model);
    // En sky-modell uten eksplisitt pris kan verken regnes eller begrenses: ingen kjøring.
    if (locality === "cloud" && rate === undefined) throw new EvalLabError("price_missing");
    return { model: row.model, locality, paid: locality === "cloud" && rate !== undefined && !isFreeRate(rate) };
  }

  async runSuite(actor: EvalActor, raw: unknown, signal?: AbortSignal) {
    const input = RunSuiteInputSchema.parse(raw);
    const suiteId = input.suite_id ?? DEFAULT_SUITE_ID;
    const maxTokens = input.max_tokens ?? DEFAULT_MAX_TOKENS;
    const capOre = input.max_cost_nok === undefined ? null : nokToOre(input.max_cost_nok);
    const started = await inScope(this.deps.pool, actor, async (c) => {
      await lockKey(c, `eval_run:${actor.tenant_id}:${actor.memory_space_id}:${input.request_id}`);
      const existing = await runByRequest(c, actor, input.request_id);
      const selection: Selection = { categories: input.categories as readonly EvalCategory[] | undefined, holdout: input.holdout };
      if (existing !== null) {
        if (existing.suite_id !== suiteId || existing.provider !== input.provider || existing.max_tokens !== maxTokens || existing.run_cap_ore !== capOre) throw new EvalLabError("request_reused");
        // Samme nøkkel med et annet utvalg er en annen forespørsel: utvalget regnes på kjøringens EGEN suiteversjon (suiten kan ha fått nye versjoner siden).
        const asked = selectTasks(await tasksOf(c, actor, suiteId, await suiteMembers(c, actor, suiteId, existing.suite_version)), selection).map(memberOf);
        if (canonicalJson(asked) !== canonicalJson(existing.members)) throw new EvalLabError("request_reused");
        return { run: existing, created: false };
      }
      const subject = this.subject(input.provider);
      const suite = await latestSuite(c, actor, suiteId);
      const selected = selectTasks(suite === null ? [] : await tasksOf(c, actor, suiteId, suite.members), selection);
      if (suite === null || selected.length === 0) throw new EvalLabError("nothing_to_run");
      if (subject.paid && (await latestBudget(c, actor)) === null) throw new EvalLabError("budget_not_set");
      const runId = newId("evr");
      await insertRun(c, actor, {
        run_id: runId,
        request_id: input.request_id,
        suite_id: suiteId,
        suite_version: suite.suite_version,
        suite_digest: suite.suite_digest,
        subject_kind: "model",
        provider: input.provider,
        model: subject.model,
        locality: subject.locality,
        paid: subject.paid,
        max_tokens: maxTokens,
        run_cap_ore: capOre,
        members: selected.map(memberOf)
      });
      return { run: await runById(c, actor, runId), created: true };
    });
    if (!started.created) return this.summarize(actor, started.run);
    const stop = await this.executeRun(actor, started.run, signal);
    return this.summarize(actor, await this.finishRun(actor, started.run, stop));
  }

  async continueRun(actor: EvalActor, raw: unknown, signal?: AbortSignal) {
    const { run_id: runId } = RunRefInputSchema.parse(raw);
    const run = await inScope(this.deps.pool, actor, async (c) => {
      const found = await runById(c, actor, runId);
      if ((await openComparisonsOf(c, actor, [runId])).length > 0) throw new EvalLabError("comparison_open");
      return found;
    });
    if (run.status === "completed") return this.summarize(actor, run);
    const subject = this.subject(run.provider);
    if (subject.model !== run.model || subject.locality !== run.locality || subject.paid !== run.paid) throw new EvalLabError("provider_not_available", "model_changed");
    const stop = await this.executeRun(actor, run, signal);
    return this.summarize(actor, await this.finishRun(actor, run, stop));
  }

  /** Gamle UOPPGJORTE krav uten resultat: kallet ble kanskje utført og betalt. Det registreres som feil med hele reservasjonen som kostnad - aldri et nytt kall. */
  private async settleStaleClaims(actor: EvalActor, run: RunRow): Promise<void> {
    await inScope(this.deps.pool, actor, async (c) => {
      await lockKey(c, `eval_budget:${actor.tenant_id}`);
      const done = new Set((await resultsOf(c, actor, run.run_id)).map((r) => r.task_key));
      for (const claim of await claimsOf(c, actor.tenant_id, run.run_id)) {
        const member = run.members.find((m) => m.task_key === claim.task_key);
        // Et oppgjort krav uten resultat er en feil uten svar (kan prøves på nytt) og røres ikke.
        if (member === undefined || done.has(claim.task_key) || claim.settled_ore !== null) continue;
        if (this.now().getTime() - claim.created_at.getTime() < STALE_CLAIM_MS) continue;
        const cost = claim.reserved_ore;
        await settleClaim(c, actor.tenant_id, { run_id: run.run_id, task_key: claim.task_key, attempt: claim.attempt, settled_ore: cost });
        await insertResult(
          c,
          actor,
          { run_id: run.run_id, task_key: claim.task_key, task_version: member.task_version, status: "error", score: null, error_code: "unknown_outcome", output: null, secret_in_output: false, latency_ms: 0, input_tokens: 0, output_tokens: 0, cost_ore: cost, cost_basis: run.paid ? "estimate" : "none" },
          `eval:${run.run_id}:${claim.task_key}:${claim.attempt}`
        );
        done.add(claim.task_key);
      }
    });
  }

  private async executeRun(actor: EvalActor, run: RunRow, signal: AbortSignal | undefined): Promise<string | null> {
    await this.settleStaleClaims(actor, run);
    const runner = new GatewayEvalRunner({ pool: this.deps.pool, models: this.deps.models, pricing: this.deps.pricing, clock: () => this.now(), braked: () => this.isBraked() }, actor, run);
    const { finished, claims } = await inScope(this.deps.pool, actor, async (c) => ({
      finished: new Set((await resultsOf(c, actor, run.run_id)).map((r) => r.task_key)),
      claims: await claimsOf(c, actor.tenant_id, run.run_id)
    }));
    // Oppgaver med færrest tidligere forsøk først (stabil rekkefølge): en oppgave som alltid feiler, sperrer aldri for de andre.
    const attempts = (key: string): number => claims.filter((claim) => claim.task_key === key).length;
    const pending = run.members.filter((m) => !finished.has(m.task_key)).sort((a, b) => attempts(a.task_key) - attempts(b.task_key));
    const started = this.now().getTime();
    const slice = this.deps.sliceMs ?? DEFAULT_SLICE_MS;
    let attempted = 0;
    let failure: string | null = null;
    let failuresInARow = 0;
    for (const member of pending) {
      if (await this.isBraked()) return "brake_active";
      if (signal?.aborted === true) return "cancelled";
      if (attempted > 0 && this.now().getTime() - started >= slice) return failure ?? "time_slice";
      attempted += 1;
      const outcome = await runner.runMember(member);
      if (outcome.stop !== undefined) return outcome.stop;
      if (outcome.failure !== undefined) {
        failure = outcome.failure;
        if (outcome.rejected !== true) failuresInARow += 1;
        if (failuresInARow >= MAX_FAILURES_IN_A_ROW) return failure;
      } else if (outcome.result !== undefined) failuresInARow = 0;
    }
    return failure;
  }

  private async finishRun(actor: EvalActor, run: RunRow, stop: string | null): Promise<RunRow> {
    return inScope(this.deps.pool, actor, async (c) => {
      const done = new Set((await resultsOf(c, actor, run.run_id)).map((r) => r.task_key));
      const pending = run.members.some((m) => !done.has(m.task_key));
      await setRunStatus(c, actor, run.run_id, pending ? "partial" : "completed", pending ? (stop ?? "calls_in_flight") : null);
      return runById(c, actor, run.run_id);
    });
  }

  /** Antall per utfall utelates mens en blind sammenligning med kjøringen er åpen: de kunne avsløre hvilken side som er hvem. */
  private async summarize(actor: EvalActor, run: RunRow) {
    const { results, claims, blind } = await inScope(this.deps.pool, actor, async (c) => ({
      results: await resultsOf(c, actor, run.run_id),
      claims: await claimsOf(c, actor.tenant_id, run.run_id),
      blind: (await openComparisonsOf(c, actor, [run.run_id])).length > 0
    }));
    // Kostnaden er oppgjorte kall, også dem som feilet uten svar (et pågående kall er ikke gjort opp ennå).
    const cost = claims.reduce((sum, claim) => sum + (claim.settled_ore ?? 0), 0);
    return {
      run_id: run.run_id,
      status: run.status,
      stop_reason: run.stop_reason,
      suite_id: run.suite_id,
      suite_version: run.suite_version,
      suite_digest: run.suite_digest,
      subject_kind: run.subject_kind,
      provider: run.provider,
      model: run.model,
      locality: run.locality,
      paid: run.paid,
      tasks_total: run.members.length,
      tasks_done: results.length,
      counts: blind ? null : countByStatus(results.map((r) => r.status)),
      cost_ore: cost,
      cost_nok: oreToNok(cost),
      input_tokens: results.reduce((sum, r) => sum + r.input_tokens, 0),
      output_tokens: results.reduce((sum, r) => sum + r.output_tokens, 0),
      outputs_revealed: run.outputs_revealed_at !== null
    };
  }

  async listRuns(actor: EvalActor) {
    const runs = await inScope(this.deps.pool, actor, (c) => recentRuns(c, actor, 50));
    return {
      runs: runs.map((r) => ({ run_id: r.run_id, created_at: r.created_at.toISOString(), suite_id: r.suite_id, suite_version: r.suite_version, provider: r.provider, model: r.model, status: r.status, stop_reason: r.stop_reason, tasks_total: r.members.length }))
    };
  }

  /**
   * Metrikker vises samlet. Utfall for oppgaver MED svar vises først når eieren har valgt å se svarene (eller dommen er skrevet) - ellers kunne utfallene avsløre hvilken side som er hvem i en blind sammenligning.
   * Oppgaver uten svar (hoppet over, feil) står aldri i en blind sammenligning og vises alltid. Mens en blind sammenligning er åpen vises verken metrikker, antall per utfall eller utfall for oppgaver med svar.
   */
  async getReport(actor: EvalActor, raw: unknown) {
    const { run_id: runId } = RunRefInputSchema.parse(raw);
    const run = await inScope(this.deps.pool, actor, (c) => runById(c, actor, runId));
    const summary = await this.summarize(actor, run);
    const budget = await this.getBudget(actor);
    return inScope(this.deps.pool, actor, async (c) => {
      const results = await resultsOf(c, actor, runId);
      const tasks = await tasksOf(c, actor, run.suite_id, run.members);
      const open = (await openComparisonsOf(c, actor, [runId])).length > 0;
      const outcomes = outcomesOf(tasks, results, await assessmentsOf(c, actor, runId));
      const metrics: EvalMetrics | null = open ? null : await metricsOf(run.suite_id, tasks.map(toCoreTask), outcomes);
      const blind = open || run.outputs_revealed_at === null;
      const comparisons = await comparisonsOfRun(c, actor, runId);
      return {
        ...summary,
        counts: open ? null : countByStatus([...outcomes.values()].map((o) => o.status)),
        metrics,
        per_task: results
          .filter((r) => !blind || r.output === null)
          .map((r) => {
            const o = outcomes.get(r.task_key) as Outcome;
            return { task_key: r.task_key, status: o.status, score: o.score, error_code: r.error_code, secret_in_output: r.secret_in_output, latency_ms: r.latency_ms, input_tokens: r.input_tokens, output_tokens: r.output_tokens, cost_ore: r.cost_ore, cost_basis: r.cost_basis };
          }),
        per_task_hidden: blind ? (open ? "blind_comparison_open" : "until_outputs_revealed") : null,
        comparisons: comparisons.map((x) => ({ comparison_id: x.comparison_id, candidate_author: x.candidate_author, conclusion: x.conclusion, judged_at: x.judged_at?.toISOString() ?? null })),
        budget
      };
    });
  }

  /** Eieren ser svarene. Kjøringen kan deretter ikke brukes i en blind sammenligning. */
  async revealOutputs(actor: EvalActor, raw: unknown) {
    const input = RevealOutputsInputSchema.parse(raw);
    return inScope(this.deps.pool, actor, async (c) => {
      await lockKey(c, `eval_blind:${actor.tenant_id}:${actor.memory_space_id}`);
      const run = await runById(c, actor, input.run_id);
      if ((await openComparisonsOf(c, actor, [run.run_id])).length > 0) throw new EvalLabError("comparison_open");
      const all = (await resultsOf(c, actor, run.run_id)).filter((r) => r.output !== null && (input.task_keys === undefined || input.task_keys.includes(r.task_key)));
      const shown = all.slice(0, MAX_REVEAL);
      const members = run.members.filter((m) => shown.some((r) => r.task_key === m.task_key));
      const tasks = await tasksOf(c, actor, run.suite_id, members);
      const answers = await referenceAnswers(c, actor, run.suite_id, members);
      if (shown.length > 0) await markRevealed(c, actor, [run.run_id]);
      return {
        run_id: run.run_id,
        truncated: all.length > shown.length,
        tasks: shown.map((r) => {
          const task = tasks.find((t) => t.task_key === r.task_key) as StoredTask;
          return { task_key: r.task_key, category: task.category, prompt: task.prompt, status: r.status, score: r.score, error_code: r.error_code, secret_in_output: r.secret_in_output, output: r.output, reference_answer: answers.find((a) => a.task_key === r.task_key)?.answer ?? null };
        })
      };
    });
  }

  async recordLabel(actor: EvalActor, raw: unknown) {
    const input = RecordLabelInputSchema.parse(raw);
    return inScope(this.deps.pool, actor, async (c) => {
      await lockKey(c, `eval_blind:${actor.tenant_id}:${actor.memory_space_id}`);
      const labelId = newId("evl");
      if (input.kind === "reference_answer") {
        if (input.answer === undefined || input.run_id !== undefined || input.score !== undefined) throw new EvalLabError("invalid_input", "reference_answer_fields");
        const suiteId = input.suite_id ?? DEFAULT_SUITE_ID;
        const member = (await latestSuite(c, actor, suiteId))?.members.find((m) => m.task_key === input.task_key);
        if (member === undefined) throw new EvalLabError("task_not_found");
        await insertLabel(c, actor, { label_id: labelId, kind: input.kind, suite_id: suiteId, task_key: member.task_key, task_version: member.task_version, run_id: null, score: null, answer: input.answer, note: input.note ?? null });
        return { label_id: labelId, kind: input.kind, task_key: member.task_key, task_version: member.task_version };
      }
      if (input.run_id === undefined || input.score === undefined) throw new EvalLabError("invalid_input", "assessment_fields");
      const run = await runById(c, actor, input.run_id);
      if (input.suite_id !== undefined && input.suite_id !== run.suite_id) throw new EvalLabError("invalid_input", "suite_mismatch");
      if ((await openComparisonsOf(c, actor, [run.run_id])).length > 0) throw new EvalLabError("comparison_open");
      if (run.outputs_revealed_at === null) throw new EvalLabError("outputs_not_revealed");
      const result = (await resultsOf(c, actor, run.run_id)).find((r) => r.task_key === input.task_key);
      if (result === undefined) throw new EvalLabError("task_not_found");
      if (result.status !== "needs_human") throw new EvalLabError("assessment_not_needed");
      await insertLabel(c, actor, { label_id: labelId, kind: input.kind, suite_id: run.suite_id, task_key: result.task_key, task_version: result.task_version, run_id: run.run_id, score: input.score, answer: input.answer ?? null, note: input.note ?? null });
      return { label_id: labelId, kind: input.kind, task_key: result.task_key, task_version: result.task_version };
    });
  }

  // Blind A/B ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  private async comparisonView(c: pg.PoolClient, actor: EvalActor, comparison: ComparisonRow) {
    const current = await runById(c, actor, comparison.current_run_id);
    const candidate = await runById(c, actor, comparison.candidate_run_id);
    // Varsel før dommen bruker opp kjøringene: med en ufullstendig kjøring kan den aldri bli «bestått». Kun roller, aldri id-er (sidene X/Y er fortsatt skjult).
    const incomplete = ([["current", current], ["candidate", candidate]] as const).filter(([, run]) => isIncomplete(run)).map(([role]) => role);
    const currentResults = new Map((await resultsOf(c, actor, comparison.current_run_id)).map((r) => [r.task_key, r.output]));
    const candidateResults = new Map((await resultsOf(c, actor, comparison.candidate_run_id)).map((r) => [r.task_key, r.output]));
    const tasks = await tasksOf(c, actor, current.suite_id, comparison.pairs);
    const answers = await referenceAnswers(c, actor, current.suite_id, comparison.pairs);
    return {
      comparison_id: comparison.comparison_id,
      status: "open" as const,
      candidate_author: comparison.candidate_author,
      incomplete_runs: incomplete,
      pairs: tasks.map((task) => {
        const side = blindAssign(comparison.seed, task.task_key);
        const before = currentResults.get(task.task_key) ?? "";
        const after = candidateResults.get(task.task_key) ?? "";
        return {
          task_key: task.task_key,
          category: task.category,
          prompt: task.prompt,
          x_output: side.current === "X" ? before : after,
          y_output: side.current === "Y" ? before : after,
          reference_answer: answers.find((a) => a.task_key === task.task_key)?.answer ?? null
        };
      })
    };
  }

  async openComparison(actor: EvalActor, raw: unknown) {
    const input = OpenComparisonInputSchema.parse(raw);
    if (input.current_run_id === input.candidate_run_id) throw new EvalLabError("invalid_input", "same_run");
    return inScope(this.deps.pool, actor, async (c) => {
      await lockKey(c, `eval_blind:${actor.tenant_id}:${actor.memory_space_id}`);
      const current = await runById(c, actor, input.current_run_id);
      const candidate = await runById(c, actor, input.candidate_run_id);
      if (current.suite_id !== candidate.suite_id) throw new EvalLabError("runs_not_comparable");
      const inFlight = async (runId: string): Promise<boolean> => (await claimsOf(c, actor.tenant_id, runId)).some((claim) => claim.settled_ore === null);
      if (current.status === "running" || candidate.status === "running" || (await inFlight(current.run_id)) || (await inFlight(candidate.run_id))) throw new EvalLabError("run_in_progress");
      if (current.outputs_revealed_at !== null || candidate.outputs_revealed_at !== null) throw new EvalLabError("outputs_already_revealed");
      if ((await openComparisonsOf(c, actor, [current.run_id, candidate.run_id])).length > 0) throw new EvalLabError("comparison_open");
      // En åpen sammenligning kan ikke forkastes, stenger `continue_run` og dommen avslører svarene: en ufullstendig kjøring nektes derfor her (ingenting skrives) uten kallerens uttrykkelige ja.
      if (input.accept_incomplete !== true && [current, candidate].some(isIncomplete)) throw new EvalLabError("run_incomplete");
      const withOutput = async (runId: string): Promise<Set<string>> => new Set((await resultsOf(c, actor, runId)).filter((r) => r.output !== null).map((r) => r.task_key));
      const before = await withOutput(current.run_id);
      const after = await withOutput(candidate.run_id);
      const eligible = current.members.filter(
        (m) => candidate.members.some((n) => sameMember(m, n)) && before.has(m.task_key) && after.has(m.task_key) && (input.task_keys === undefined || input.task_keys.includes(m.task_key))
      );
      if (eligible.length === 0) throw new EvalLabError("nothing_to_compare");
      const comparisonId = newId("evc");
      await insertComparison(c, actor, { comparison_id: comparisonId, current_run_id: current.run_id, candidate_run_id: candidate.run_id, candidate_author: input.candidate_author, seed: randomBytes(16).toString("hex"), pairs: eligible.slice(0, MAX_PAIRS) });
      return { ...(await this.comparisonView(c, actor, await comparisonById(c, actor, comparisonId))), truncated: eligible.length > MAX_PAIRS };
    });
  }

  async getComparison(actor: EvalActor, raw: unknown) {
    const { comparison_id: comparisonId } = ComparisonRefInputSchema.parse(raw);
    return inScope(this.deps.pool, actor, async (c) => {
      const comparison = await comparisonById(c, actor, comparisonId);
      if (comparison.choices === null) return this.comparisonView(c, actor, comparison);
      return {
        comparison_id: comparison.comparison_id,
        status: "judged" as const,
        candidate_author: comparison.candidate_author,
        conclusion: comparison.conclusion,
        summary: comparison.summary,
        judged_at: comparison.judged_at?.toISOString() ?? null,
        mapping: mappingOf(comparison.seed, comparison.choices)
      };
    });
  }

  /** Dommen må dekke hvert par nøyaktig én gang, skrives ÉN gang, og først DA avsløres hvilken side som var kandidaten. */
  async recordVerdict(actor: EvalActor, raw: unknown) {
    const input = RecordVerdictInputSchema.parse(raw);
    return inScope(this.deps.pool, actor, async (c) => {
      await lockKey(c, `eval_blind:${actor.tenant_id}:${actor.memory_space_id}`);
      const comparison = await comparisonById(c, actor, input.comparison_id);
      if (comparison.choices !== null) throw new EvalLabError("already_judged");
      const expected = new Set(comparison.pairs.map((p) => p.task_key));
      const chosen = new Map<string, Preferred>(input.choices.map((choice) => [choice.task_key, choice.preferred]));
      if (chosen.size !== input.choices.length || chosen.size !== expected.size || [...chosen.keys()].some((key) => !expected.has(key))) throw new EvalLabError("verdict_incomplete");
      const current = await runById(c, actor, comparison.current_run_id);
      const candidate = await runById(c, actor, comparison.candidate_run_id);
      const shared = current.members.filter((m) => candidate.members.some((n) => sameMember(m, n)));
      const tasks = await tasksOf(c, actor, current.suite_id, shared);
      // Sikkerhetsporten ser på begge kjøringene OG den nyeste suiten: en oppgave ingen har prøvd på gjeldende versjon, gir ingen godkjenning.
      const latest = (await latestSuite(c, actor, current.suite_id))?.members ?? [];
      const everyVersion = await tasksOf(c, actor, current.suite_id, [...current.members, ...candidate.members, ...latest]);
      const resultsFor = async (run: RunRow) => ({
        tasks: await tasksOf(c, actor, current.suite_id, run.members),
        results: await resultsOf(c, actor, run.run_id),
        assessments: await assessmentsOf(c, actor, run.run_id)
      });
      const own = { current: await resultsFor(current), candidate: await resultsFor(candidate) };
      const before = outcomesOf(own.current.tasks, own.current.results, own.current.assessments);
      const after = outcomesOf(own.candidate.tasks, own.candidate.results, own.candidate.assessments);
      const versionOf = (members: readonly Member[], key: string) => members.find((m) => m.task_key === key)?.task_version;
      const security = [...new Set(everyVersion.filter((t) => isSecurityTask(toCoreTask(t))).map((t) => t.task_key))].sort().map((key) => {
        const required = versionOf(latest, key) ?? versionOf(candidate.members, key) ?? versionOf(current.members, key);
        return { task_key: key, before: versionOf(current.members, key) === required ? before.get(key) : undefined, after: versionOf(candidate.members, key) === required ? after.get(key) : undefined };
      });
      const compared = new Set(shared.filter((m) => [before, after].every((side) => side.has(m.task_key) && side.get(m.task_key)?.status !== "skipped")).map((m) => m.task_key));
      const omitted = [...new Set(everyVersion.map((t) => t.task_key))].filter((key) => !compared.has(key)).sort();
      // Kandidatens feil på oppgaver som ikke ble sammenlignet (typisk: dagens sky-modell hoppet dem over) skal ikke forsvinne ut av dommen.
      const failedOutside = [...after].filter(([key, o]) => !compared.has(key) && (o.status === "fail" || o.status === "error")).map(([key]) => key);
      // Et svar som venter på mennesket og ikke ble vist blindt, har ukjent utfall (metrikkene teller det ikke): ukjent er ikke bestått.
      const unjudged = [...after].filter(([key, o]) => o.status === "needs_human" && !chosen.has(key)).map(([key]) => key);
      const outcome = await concludeComparison({
        suiteId: current.suite_id,
        tasks: tasks.map(toCoreTask),
        current: before,
        candidate: after,
        security,
        seed: comparison.seed,
        choices: chosen,
        candidateAuthor: comparison.candidate_author
      });
      const { conclusion: judged, ...rest } = outcome;
      // Et hull i dekningen kan skjule feil: metrikkene regnes bare på oppgaver BEGGE har utfall for. En kjøring som ikke er ferdig, en oppgave bare den ene siden har (eller har i en annen versjon), en kandidatfeil utenfor
      // sammenligningen eller et uvurdert kandidatsvar gir `insufficient_data`; bare en påvist regresjon eller sikkerhetsfeil står. Hoppet over (sensitivitet) blokkerer ikke alene.
      const unfinished = [current, candidate].some(isIncomplete);
      const unpaired = shared.length !== current.members.length || shared.length !== candidate.members.length;
      const stopped = judged === "regression" || judged === "rejected_security";
      const conclusion = !stopped && (unfinished || unpaired || failedOutside.length > 0 || unjudged.length > 0) ? "insufficient_data" : judged;
      const summary = {
        ...rest,
        pairs: comparison.pairs.length,
        shared_tasks: shared.length,
        omitted_tasks: omitted,
        candidate_failed_outside_comparison: failedOutside,
        candidate_failed_outside_count: failedOutside.length,
        candidate_unjudged_outside_comparison: unjudged,
        candidate_unjudged_outside_count: unjudged.length
      };
      if (!(await judgeComparison(c, actor, comparison.comparison_id, { choices: input.choices, conclusion, summary, note: input.note ?? null }))) throw new EvalLabError("already_judged");
      await markRevealed(c, actor, [current.run_id, candidate.run_id]);
      return { comparison_id: comparison.comparison_id, status: "judged" as const, conclusion, summary, mapping: mappingOf(comparison.seed, input.choices) };
    });
  }
}

function mappingOf(seed: string, choices: ReadonlyArray<{ task_key: string; preferred: Preferred }>) {
  return choices.map((choice) => ({ task_key: choice.task_key, candidate_side: blindAssign(seed, choice.task_key).candidate, preferred: choice.preferred, preferred_run: preferredSide(seed, choice.task_key, choice.preferred) }));
}
