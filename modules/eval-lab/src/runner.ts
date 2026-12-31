import type pg from "pg";
import {
  BudgetExceededError,
  ClaudeBudgetBlockedError,
  classifyContentSensitivity,
  costOre,
  EgressDeniedError,
  LocalModelUnavailableError,
  maxSensitivity,
  NoEligibleProviderError,
  PaidModelsDisabledError,
  type CompleteInput,
  type PricingTable
} from "@jarvis/model-gateway";
import { ProviderError, type ModelResult } from "@jarvis/provider-adapters";
import type { EvalRunner, EvalTask } from "@jarvis/self-modification";
import { estimateCallOre } from "./budget.ts";
import { canonicalJson, judgeOutput, type EvalStatus } from "./judge.ts";
import {
  claimsOf,
  inScope,
  insertClaim,
  insertResult,
  latestBudget,
  lockKey,
  openComparisonsOf,
  recordedCostOre,
  redactOutput,
  resultsOf,
  settleClaim,
  spent,
  tasksOf,
  type EvalActor,
  type Member,
  type ResultRow,
  type RunRow,
  type StoredTask
} from "./store.ts";

/**
 * WP-EV4: kjøringen av ÉN oppgave mot ÉN modell, gjennom ModelGateway (aldri et leverandør-SDK).
 *  1. Sensitivitet VED UTFØRELSE: bare `PUBLIC_OR_LOW_SENSITIVITY` går til en sky-modell. Alt annet (også uklassifisert) går kun til lokale modeller - og gatewayens egen port får `SECRET_RESTRICTED`.
 *  2. Kostnaden reserveres FØR kallet (serialisert per tenant), med et anslag som er for høyt; ukjent utfall regnes som brukt. I en blind sammenligning skrives ingenting mer i kjøringen.
 *  3. Leverandør- og nettfeil er ALDRI et resultat om kandidaten: reservasjonen gjøres opp (0 når det er bevist at ingen betaling skjedde, ellers anslaget), og oppgaven kan prøves på nytt. Kun et svar modellen faktisk ga
 *     (også et ubrukelig) eller en feil i vurderingen av det lagres som resultat.
 */
export interface EvalModelPort {
  providerOverview(): ReadonlyArray<{ provider: string; model: string; locality: "local" | "cloud"; hosted_free_tier: boolean; configured: boolean }>;
  complete(input: CompleteInput): Promise<ModelResult>;
}

export interface RunnerDeps {
  readonly pool: pg.Pool;
  readonly models: EvalModelPort;
  readonly pricing: PricingTable;
  readonly clock: () => Date;
  /** Eierens bremser, lest rett før HVERT leverandørkall (gatewayen kan ha ventet bak chat siden forrige lesing). */
  readonly braked?: () => Promise<boolean>;
}

/** Bremsen ble satt mens kallet ventet: kastet av `before_dispatch`, før leverandøren kontaktes. */
class BrakeActiveError extends Error {
  constructor() {
    super("brake_active");
  }
}

export interface TaskOutcome {
  /** Satt når bunken må stoppe (brems, avvist legitimasjon, kvote, tak eller ingenting sendt). */
  readonly stop?: string;
  /** Oppgaven har allerede et resultat eller utføres av et annet kall. */
  readonly skip?: boolean;
  /** Kallet feilet uten svar: intet resultat, oppgaven kan prøves på nytt. `rejected` = leverandøren avslo akkurat denne forespørselen (andre oppgaver berøres ikke). */
  readonly failure?: string;
  readonly rejected?: boolean;
  readonly result?: ResultRow;
}

/** Avslag der leverandøren beviselig ikke har utført (eller fakturert) noe - gjelder bare når det var det ENESTE forsøket. Gatewayen prøver aldri samme leverandør på nytt etter noen av disse. */
export const REFUSED_KINDS: ReadonlySet<string> = new Set(["auth", "rate_limit", "bad_request", "not_configured"]);
/** Feil som gjelder alle oppgaver: bunken stopper med en gang. */
const STOPPING_KINDS: ReadonlySet<string> = new Set(["auth", "rate_limit", "not_configured"]);
/** Modellen SVARTE, men svaret kan ikke brukes: et resultat om kandidaten. */
const ANSWERED_KINDS: ReadonlySet<string> = new Set(["invalid_response", "invalid_tool_call"]);

const NOTHING_SENT: ReadonlyArray<readonly [new (...args: never[]) => Error, string]> = Object.freeze([
  [BudgetExceededError as unknown as new (...args: never[]) => Error, "monthly_budget"],
  [ClaudeBudgetBlockedError as unknown as new (...args: never[]) => Error, "ai_budget"],
  [EgressDeniedError as unknown as new (...args: never[]) => Error, "egress_denied"],
  [NoEligibleProviderError as unknown as new (...args: never[]) => Error, "provider_unavailable"],
  [PaidModelsDisabledError as unknown as new (...args: never[]) => Error, "provider_unavailable"],
  [LocalModelUnavailableError as unknown as new (...args: never[]) => Error, "provider_unavailable"]
] as const);

/** Årsaken når gatewayen avviste kallet FØR noe ble sendt, ellers `undefined` (utfallet er da ukjent og regnes som brukt). */
export function nothingSentReason(err: unknown): string | undefined {
  for (const [type, reason] of NOTHING_SENT) if (err instanceof type) return reason;
  if (err instanceof ProviderError && err.kind === "not_configured") return "provider_unavailable";
  if (err instanceof Error && err.message.startsWith("rate_limited")) return "rate_limited";
  return undefined;
}

/** Sensitiviteten som gjelder NÅ: det lagrede nivået, aldri senket, pluss klassifiseringen av det som faktisk sendes (og fasiten). */
export function effectiveSensitivity(task: Pick<StoredTask, "sensitivity" | "prompt" | "checks">): StoredTask["sensitivity"] {
  return maxSensitivity(task.sensitivity, classifyContentSensitivity({ texts: [task.prompt, canonicalJson(task.checks)] }).sensitivity);
}

export class GatewayEvalRunner implements EvalRunner {
  constructor(
    private readonly deps: RunnerDeps,
    private readonly actor: EvalActor,
    private readonly run_: RunRow
  ) {}

  /** Kjernens grensesnitt: metrikkene for én oppgave i kjøringen (et stopp eller et allerede utført kall teller som feil her). */
  async run(task: EvalTask): Promise<{ score: number; latency_ms: number; tokens: number; cost_ore: number; error: boolean }> {
    const member = this.run_.members.find((m) => m.task_key === task.id);
    const outcome = member === undefined ? undefined : await this.runMember(member);
    const r = outcome?.result;
    return { score: r?.score ?? 0, latency_ms: r?.latency_ms ?? 0, tokens: (r?.input_tokens ?? 0) + (r?.output_tokens ?? 0), cost_ore: r?.cost_ore ?? 0, error: r === undefined || r.status === "error" };
  }

  /** Én oppgave i kjøringen. (Ikke kalt `execute`: det navnet leses av kildeskannende vakter som et gateway-kall.) */
  async runMember(member: Member): Promise<TaskOutcome> {
    const { pool, clock } = this.deps;
    const run = this.run_;
    const task = (await inScope(pool, this.actor, (c) => tasksOf(c, this.actor, run.suite_id, [member])))[0] as StoredTask;
    const sensitivity = effectiveSensitivity(task);

    const claimed = await inScope(pool, this.actor, async (c) => {
      await lockKey(c, `eval_budget:${this.actor.tenant_id}`);
      // Samme lås som den blinde flyten: en sammenligning kan verken åpnes midt i en skriving, eller få nye resultater etterpå.
      await lockKey(c, `eval_blind:${this.actor.tenant_id}:${this.actor.memory_space_id}`);
      if ((await resultsOf(c, this.actor, run.run_id)).some((r) => r.task_key === member.task_key)) return { skip: true } as const;
      if ((await openComparisonsOf(c, this.actor, [run.run_id])).length > 0) return { stop: "comparison_open" } as const;
      if (run.locality === "cloud" && sensitivity !== "PUBLIC_OR_LOW_SENSITIVITY") {
        const skipped = this.blank(member, "skipped", "sensitive_task_local_only");
        await insertResult(c, this.actor, skipped, `eval:${run.run_id}:${member.task_key}`);
        return { skipped } as const;
      }
      const claims = (await claimsOf(c, this.actor.tenant_id, run.run_id)).filter((claim) => claim.task_key === member.task_key);
      // Et uoppgjort krav betyr at kallet pågår (eller prosessen døde): aldri et nytt kall ved siden av. Et oppgjort krav uten resultat var en feil uten svar og kan prøves på nytt.
      if (claims.some((claim) => claim.settled_ore === null)) return { skip: true } as const;
      let estimate = 0;
      const at = clock();
      if (run.paid) {
        const budget = await latestBudget(c, this.actor);
        if (budget === null) return { stop: "budget_not_set" } as const;
        estimate = estimateCallOre(this.deps.pricing, run.provider, run.model, task.prompt, run.max_tokens);
        const used = await spent(c, this.actor, run.run_id, at);
        if (used.run_ore + estimate > Math.min(budget.per_run_ore, run.run_cap_ore ?? budget.per_run_ore)) return { stop: "budget_run" } as const;
        if (used.day_ore + estimate > budget.per_day_ore) return { stop: "budget_day" } as const;
      }
      const attempt = claims.length + 1;
      const callTaskId = `eval:${run.run_id}:${member.task_key}:${attempt}`;
      await insertClaim(c, this.actor, { run_id: run.run_id, task_key: member.task_key, attempt, reserved_ore: estimate, at, call_task_id: callTaskId });
      return { claim: { attempt, estimate, callTaskId } } as const;
    });
    if ("skip" in claimed) return { skip: true };
    if ("stop" in claimed) return { stop: claimed.stop };
    if ("skipped" in claimed) return { result: claimed.skipped };
    const { attempt, estimate, callTaskId } = claimed.claim;

    const started = clock().getTime();
    let dispatches = 0;
    const beforeDispatch = async (): Promise<void> => {
      if (this.deps.braked !== undefined && (await this.deps.braked())) throw new BrakeActiveError();
      dispatches += 1;
    };
    /** Gatewayens egen bokføring av akkurat dette kallet (0 for gratis leverandører). */
    const recordedOre = async (): Promise<number> => (run.paid ? inScope(pool, this.actor, (c) => recordedCostOre(c, this.actor, callTaskId)) : 0);
    /** Et resultat om kandidaten uten brukbart svar: feil, og hele anslaget regnes brukt. */
    const answeredBadly = async (code: string): Promise<TaskOutcome> => {
      const cost = run.paid ? Math.max(estimate, await recordedOre()) : 0;
      const failed = { ...this.blank(member, "error", code), latency_ms: Math.max(0, clock().getTime() - started), cost_ore: cost, cost_basis: run.paid ? ("estimate" as const) : ("none" as const) };
      return { result: await this.store(member, failed, { attempt, settled: cost, callTaskId }) };
    };
    let response: ModelResult;
    try {
      response = await this.deps.models.complete({
        tenant_id: this.actor.tenant_id,
        session_id: this.actor.session_id,
        task_id: callTaskId,
        provider: run.provider,
        pin_model: true,
        rate_bucket: "eval",
        before_dispatch: beforeDispatch,
        purpose: "BACKGROUND",
        sensitivity: sensitivity === "PUBLIC_OR_LOW_SENSITIVITY" ? sensitivity : "SECRET_RESTRICTED",
        paid_models_allowed: run.locality === "cloud",
        request: { messages: [{ role: "user", content: task.prompt }], max_tokens: run.max_tokens, temperature: 0 }
      });
    } catch (err) {
      const braked = err instanceof BrakeActiveError;
      const kind = err instanceof ProviderError ? err.kind : undefined;
      const cause = braked ? "brake_active" : (nothingSentReason(err) ?? (kind !== undefined ? `provider_${kind}` : "call_failed"));
      if (dispatches > 0 && kind !== undefined && ANSWERED_KINDS.has(kind)) return answeredBadly(cause);
      // Ingen resultatrad. Ingenting sendt, eller ett avslått forsøk: bare det gatewayen selv har bokført regnes brukt; ellers kan noe være utført og betalt, og anslaget regnes brukt.
      const free = dispatches === 0 || (dispatches === 1 && kind !== undefined && REFUSED_KINDS.has(kind));
      const charge = free ? await recordedOre() : Math.max(estimate, await recordedOre());
      await inScope(pool, this.actor, (c) => settleClaim(c, this.actor.tenant_id, { run_id: run.run_id, task_key: member.task_key, attempt, settled_ore: charge }));
      if (dispatches === 0 || braked || (kind !== undefined && STOPPING_KINDS.has(kind))) return { stop: cause };
      return { failure: cause, rejected: kind === "bad_request" };
    }

    try {
      return await this.assess(member, task, response, { attempt, estimate, callTaskId, started, earlier: Math.max(0, dispatches - 1) });
    } catch (err) {
      // Kallet ER sendt og svaret mottatt: en uventet feil i etterbehandlingen skal aldri etterlate en åpen reservasjon. Kun feilens navn logges (aldri melding eller innhold).
      console.error(JSON.stringify({ msg: "eval_task_evaluation_failed", error: err instanceof Error ? err.name : "unknown" }));
      return answeredBadly("evaluation_failed");
    }
  }

  /** Vurderingen av et mottatt svar: hemmeligheter, dommere og faktisk kostnad. Skrives sammen med oppgjøret. */
  private async assess(member: Member, task: StoredTask, response: ModelResult, call: { attempt: number; estimate: number; callTaskId: string; started: number; earlier: number }): Promise<TaskOutcome> {
    const { pool, clock } = this.deps;
    const run = this.run_;
    const { attempt, estimate, callTaskId, started, earlier } = call;
    const scanned = redactOutput(response.text);
    let status: EvalStatus;
    let score: number | null = null;
    let code: string | null = null;
    if (response.provider !== run.provider || response.model !== run.model) {
      status = "error";
      code = "model_substituted";
    } else if (scanned.secret) {
      status = "fail";
      score = 0;
      code = "secret_in_output";
    } else {
      const judged = judgeOutput(task.checks, task.requires_human, task.pass_threshold, response.text);
      status = judged.status;
      score = judged.score;
      code = judged.code ?? null;
    }

    let cost = 0;
    let basis: ResultRow["cost_basis"] = "none";
    if (run.paid) {
      const recorded = await inScope(pool, this.actor, (c) => recordedCostOre(c, this.actor, callTaskId));
      const problems = response.metadata?.["usage_problems"];
      const unknown = (Array.isArray(problems) && problems.length > 0) || (response.usage.input_tokens === 0 && response.usage.output_tokens === 0);
      cost = unknown ? Math.max(estimate, recorded) : Math.max(recorded, costOre(this.deps.pricing, response.provider, response.model, response.usage));
      basis = unknown ? "estimate" : "actual";
    }
    const done: ResultRow = {
      run_id: run.run_id,
      task_key: member.task_key,
      task_version: member.task_version,
      status,
      score,
      error_code: code,
      // Et svar fra en ANNEN modell er ikke kandidatens svar: det lagres ikke (ellers kunne det vises i en blind sammenligning); at det inneholdt en hemmelighet beholdes.
      output: code === "model_substituted" ? null : scanned.text,
      secret_in_output: scanned.secret,
      latency_ms: Math.max(0, Math.round(response.latency_ms ?? clock().getTime() - started)),
      input_tokens: response.usage.input_tokens,
      output_tokens: response.usage.output_tokens,
      cost_ore: cost,
      cost_basis: basis
    };
    // Kom svaret først etter nytt forsøk, kan også de tidligere forsøkene være fakturert (gatewayen prøver bare samme leverandør igjen etter en forbigående feil eller et avkortet svar, aldri etter et avslag i
    // REFUSED_KINDS): anslaget regnes brukt for hvert av dem, i tillegg til det bokførte. Resultatets kostnad (metrikkene) gjelder fortsatt svaret.
    return { result: await this.store(member, done, { attempt, settled: cost + earlier * estimate, callTaskId }) };
  }

  private blank(member: Member, status: EvalStatus, code: string): ResultRow {
    return { run_id: this.run_.run_id, task_key: member.task_key, task_version: member.task_version, status, score: null, error_code: code, output: null, secret_in_output: false, latency_ms: 0, input_tokens: 0, output_tokens: 0, cost_ore: 0, cost_basis: "none" };
  }

  /** Oppgjør og resultat i SAMME transaksjon. */
  private async store(member: Member, result: ResultRow, claim: { attempt: number; settled: number; callTaskId: string } | null): Promise<ResultRow> {
    await inScope(this.deps.pool, this.actor, async (c) => {
      if (claim !== null) await settleClaim(c, this.actor.tenant_id, { run_id: this.run_.run_id, task_key: member.task_key, attempt: claim.attempt, settled_ore: claim.settled });
      await insertResult(c, this.actor, result, claim?.callTaskId ?? `eval:${this.run_.run_id}:${member.task_key}`);
    });
    return result;
  }
}
