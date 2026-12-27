/**
 * WP-SECFIX7 (M3): jobbreléet som ModelGateway-kunde. En kodejobb i sandboxen har verken modellnøkkelen eller en direkte vei til leverandøren; hvert modellkall går hit og får de SAMME portene som ethvert annet
 * gateway-kall, i denne rekkefølgen - alle fail closed:
 *  1. nødbremsen, 2. eierens pause/tilbakekall av Anthropic, 3. nøkkel/adapter, 4. månedsvakten, 5. Claude-kreditten (stengt = nektet),
 *  6. jobbens tak: antall kall og kostnad (`model_budget_ore`, aldri over 20 000 øre) og dagstaket, med en verstefallsreservasjon så parallelle kall ikke kan overskride,
 *  7. rate limit per tenant (delt med resten av gatewayen): telles sist, så kun kall som faktisk sendes videre bruker av kvoten.
 * Forbruket bokføres i `cost_events` (samme rader som gatewayen ellers skriver) og telles derfra, så et nytt forsøk på samme jobb deler budsjettet. Ukjent eller avbrutt bruk bokfører reservasjonen.
 * En pågående strøm avbrytes når bremsen slås på eller leverandøren pauses/tilbakekalles. Ingen kropper eller headerverdier logges noe sted.
 */
import type pg from "pg";
import { withTenantTransaction } from "@jarvis/core";
import {
  createRelayUsageMeter, isMessagesRelayAdapter, type MessagesRelayAdapter, type ModelProviderAdapter, type ModelUsage, type SanitizedRelayBody
} from "@jarvis/provider-adapters";
import { dailySpentOre, type BudgetLevel } from "./budget-guard.ts";
import type { ClaudeBudgetEnforcer, PacingTicket } from "./claude-budget-enforcer.ts";
import type { BudgetOrigin } from "./claude-budget.ts";
import type { CatalogModel } from "./model-catalog.ts";
import { costOre, rateFor, type PricingTable } from "./pricing.ts";

export const JOB_RELAY_PROVIDER = "anthropic";
export const JOB_RELAY_DEFAULT_MODEL = "claude-sonnet-5-5";
export const JOB_RELAY_DEFAULT_MAX_CALLS = 40;
/** Tak for utdata i ett kall (CLI-en ber om 128 000). */
export const JOB_RELAY_MAX_OUTPUT_TOKENS = 32_000;
/** Har jobben ikke råd til minst så mange tokens ut (eller det klienten ba om, hvis mindre), er budsjettet tomt. */
export const JOB_RELAY_MIN_OUTPUT_TOKENS = 2_048;
/** Øvre grense for én jobbs modellbudsjett (samme som kontraktens `model_budget_ore`). */
export const JOB_RELAY_BUDGET_CEILING_ORE = 20_000;

export interface JobRelayTimings {
  /** Hvor ofte bremsen og pausen sjekkes mens et kall pågår. */
  watch_ms: number;
  headers_ms: number;
  idle_ms: number;
  total_ms: number;
}
export const DEFAULT_JOB_RELAY_TIMINGS: JobRelayTimings = { watch_ms: 2_000, headers_ms: 120_000, idle_ms: 120_000, total_ms: 600_000 };

export interface JobRelayJob {
  tenant_id: string;
  task_id: string;
  session_id: string;
  budget_origin?: BudgetOrigin;
  /** `model_budget_ore` fra jobbkontrakten. */
  budget_ore: number;
  max_calls: number;
  /** 0 = ingen dagstak. */
  daily_cap_ore: number;
}

export interface JobRelayGuards {
  /** Nødbremsen fra den delte durable kilden. Alt annet enn et eksplisitt `false` (også et kast) nekter. */
  brakeActive(): Promise<boolean>;
}

export interface JobRelayCall {
  request: SanitizedRelayBody;
  anthropicVersion?: string;
  anthropicBeta?: string;
  accept?: string;
  /** Avbrytes når klienten (jobben) går fra forespørselen. */
  signal: AbortSignal;
}

export interface JobRelaySettlement {
  cost_ore: number;
  /** Hele svaret sett og bokført fra leverandørens tokenregnskap. */
  complete: boolean;
  abort_reason: string | null;
}

export type JobRelayReply =
  /** `cost_ore`: det som ble bokført på jobben for kallet, selv om det ble avslått (frist, brudd eller brems etter sending). */
  | { kind: "refused"; status: number; reason: string; retryAfterSeconds?: number; errorType?: string; vendorMessage?: string; cost_ore?: number }
  | { kind: "response"; status: number; headers: Record<string, string>; body: AsyncIterable<Uint8Array>; settle(): Promise<JobRelaySettlement> };

export interface JobRelayBooking {
  tenant_id: string;
  task_id: string;
  session_id: string;
  model: string;
  usage: ModelUsage;
  cost_ore: number;
  success: boolean;
  stream: boolean;
  latency_ms: number;
}

/** Det reléet trenger fra `ModelGateway` (de samme portene resten av gatewayen bruker). */
export interface JobRelayHost {
  pool: pg.Pool;
  pricing: PricingTable;
  catalog: readonly CatalogModel[];
  claudeBudget: ClaudeBudgetEnforcer | undefined;
  adapter(): ModelProviderAdapter | undefined;
  /** Eierens pause og tilbakekall (live, fail closed ved ukjent tilstand). */
  pausedProviders(): Promise<ReadonlySet<string>>;
  /** WP-MC6b: AI-grensen (finnes kun med flagget på). `block: true` = ingenting sendes. Kaster aldri. */
  egress?(job: JobRelayJob): Promise<{ readonly block: boolean }>;
  monthlyLevel(tenantId: string): Promise<BudgetLevel>;
  rateLimit(tenantId: string): void;
  book(entry: JobRelayBooking): Promise<void>;
}

type Gate = { ok: true; adapter: MessagesRelayAdapter } | { ok: false; reason: string };

const VENDOR_ERROR_TYPE = /^[a-z_]{1,60}$/;
const RETRY_AFTER = /^\d{1,6}$/;
const HEADER_VALUE = /^[\x20-\x7e]{1,200}$/;
/** Feilkoder fra tilkobling og TLS-håndtrykk (før forespørselen sendes). */
const UNSENT_CODE = /^(?:UND_ERR_CONNECT_TIMEOUT|ERR_TLS_CERT_ALTNAME_INVALID|ERR_SSL_WRONG_VERSION_NUMBER|(?:DEPTH_ZERO_)?SELF_SIGNED_CERT(?:_IN_CHAIN)?|CERT_(?:HAS_EXPIRED|NOT_YET_VALID|UNTRUSTED|SIGNATURE_FAILURE)|UNABLE_TO_(?:VERIFY_LEAF_SIGNATURE|GET_ISSUER_CERT(?:_LOCALLY)?))$/;

/**
 * `true` kun når feilen fra `fetch` beviselig skjedde før en byte av forespørselen gikk ut (navneoppslag, tilkobling, TLS-håndtrykk). Alt annet (motparten lukket, nullstilt, ugyldig svar, omdirigering, ukjent)
 * kan bety at leverandøren har mottatt og regnet på kallet, og da bokføres reservasjonen.
 */
export function neverSent(err: unknown): boolean {
  const cause = (err as { cause?: unknown } | null)?.cause;
  const many = (cause as { errors?: unknown } | null | undefined)?.errors;
  const parts = Array.isArray(many) ? many : [cause];
  return parts.length > 0 && parts.every((part) => {
    const { code, syscall } = (part ?? {}) as { code?: unknown; syscall?: unknown };
    return syscall === "connect" || syscall === "getaddrinfo" || (typeof code === "string" && UNSENT_CODE.test(code));
  });
}

function refused(status: number, reason: string, extra: { retryAfterSeconds?: number; errorType?: string; vendorMessage?: string; cost_ore?: number } = {}): JobRelayReply {
  return { kind: "refused", status, reason, ...extra };
}

export class JobRelay {
  /** Pågående reservasjoner per jobb (`tenant\u0000task`): kall og øre som ikke er bokført ennå. */
  private readonly reserved = new Map<string, { calls: number; ore: number }>();
  /** Én kø per tenant: «les forbruk, sjekk, reserver» og «bokfør, frigi» skjer aldri samtidig. */
  private readonly queues = new Map<string, Promise<void>>();

  constructor(private readonly host: JobRelayHost, private readonly timings: JobRelayTimings = DEFAULT_JOB_RELAY_TIMINGS) {}

  private locked<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(tenantId) ?? Promise.resolve();
    const run = previous.then(fn);
    const next = run.then(() => undefined, () => undefined);
    this.queues.set(tenantId, next);
    void next.then(() => { if (this.queues.get(tenantId) === next) this.queues.delete(tenantId); });
    return run;
  }

  private async gate(job: JobRelayJob, guards: JobRelayGuards): Promise<Gate> {
    const tenantId = job.tenant_id;
    let brake: boolean;
    try {
      brake = await guards.brakeActive();
    } catch {
      return { ok: false, reason: "kill_switch_unreadable" };
    }
    if (brake !== false) return { ok: false, reason: "kill_switch_active" };
    let paused: ReadonlySet<string>;
    try {
      paused = await this.host.pausedProviders();
    } catch {
      return { ok: false, reason: "pause_state_unavailable" };
    }
    if (paused.has(JOB_RELAY_PROVIDER)) return { ok: false, reason: "provider_paused" };
    const adapter = this.host.adapter();
    if (adapter === undefined || !isMessagesRelayAdapter(adapter) || !adapter.available()) return { ok: false, reason: "provider_not_configured" };
    if (this.host.egress !== undefined && (await this.host.egress(job)).block) return { ok: false, reason: "ai_egress_denied" };
    let level: BudgetLevel;
    try {
      level = await this.host.monthlyLevel(tenantId);
    } catch {
      return { ok: false, reason: "spend_unreadable" };
    }
    if (level === "hard_blocked") return { ok: false, reason: "budget_hard_blocked" };
    if (level === "needs_approval") return { ok: false, reason: "budget_needs_approval" };
    return { ok: true, adapter };
  }

  private priced(model: string): boolean {
    return Object.hasOwn(this.host.pricing.rates, `${JOB_RELAY_PROVIDER}:${model}`);
  }

  private async pacing(job: JobRelayJob, model: string, request: { system?: string; messages: unknown[]; max_tokens: number }): Promise<PacingTicket | undefined> {
    const enforcer = this.host.claudeBudget;
    if (enforcer === undefined) return undefined;
    return enforcer.begin({
      tenant_id: job.tenant_id, task_id: job.task_id, session_id: job.session_id, purpose: "CODE",
      ...(job.budget_origin !== undefined ? { budget_origin: job.budget_origin } : {}),
      request: { ...request, messages: request.messages as never, model }, pricing: this.host.pricing, catalog: this.host.catalog, provider_default_model: model,
      trace_id: `relay-${job.task_id}`, started: Date.now()
    });
  }

  /** Jobbens forbruk (alle `cost_events`-rader med jobb-id-en) og dagens samlede forbruk for tenanten. */
  private async counters(job: JobRelayJob): Promise<{ calls: number; spent: number; day: number }> {
    const [row, day] = await Promise.all([
      withTenantTransaction(this.host.pool, job.tenant_id, (client) =>
        client.query("SELECT count(*)::int AS calls, coalesce(sum(amount_ore), 0)::int AS spent FROM cost_events WHERE task_id = $1", [job.task_id])),
      job.daily_cap_ore > 0 ? dailySpentOre(this.host.pool, job.tenant_id) : Promise.resolve(0)
    ]);
    const first = row.rows[0] as { calls: number; spent: number };
    return { calls: first.calls, spent: first.spent, day };
  }

  /** Ledig rom (øre) etter bokført og pågående forbruk, og hvilket tak som binder. */
  private room(job: JobRelayJob, counted: { spent: number; day: number }): { ore: number; reason: "job_budget_exhausted" | "daily_cap_reached" } {
    const prefix = `${job.tenant_id}\u0000`;
    let dayReserved = 0;
    for (const [key, value] of this.reserved) if (key.startsWith(prefix)) dayReserved += value.ore;
    const jobRoom = Math.min(job.budget_ore, JOB_RELAY_BUDGET_CEILING_ORE) - counted.spent - (this.reserved.get(`${prefix}${job.task_id}`)?.ore ?? 0);
    const dayRoom = job.daily_cap_ore > 0 ? job.daily_cap_ore - counted.day - dayReserved : Number.POSITIVE_INFINITY;
    return dayRoom < jobRoom ? { ore: dayRoom, reason: "daily_cap_reached" } : { ore: jobRoom, reason: "job_budget_exhausted" };
  }

  private outputCost(model: string, tokens: number): number {
    return costOre(this.host.pricing, JOB_RELAY_PROVIDER, model, { input_tokens: 0, output_tokens: tokens });
  }

  /**
   * Velger jobbens modell FØR sandboxen får noe: alle porter må være åpne og jobben må ha råd til minst ett kall. Claude-kreditten kan velge en billigere (priset) modell. Reserverer ingenting.
   */
  async plan(job: JobRelayJob, requestedModel: string, guards: JobRelayGuards): Promise<{ ok: true; model: string } | { ok: false; reason: string }> {
    const gate = await this.gate(job, guards);
    if (!gate.ok) return gate;
    if (!this.priced(requestedModel)) return { ok: false, reason: "model_not_priced" };
    let model = requestedModel;
    const ticket = await this.pacing(job, model, { messages: [], max_tokens: JOB_RELAY_MIN_OUTPUT_TOKENS });
    if (ticket !== undefined) {
      ticket.release();
      if (ticket.constraint === "closed") return { ok: false, reason: "claude_budget_closed" };
      if (ticket.downgrade_model !== undefined && this.priced(ticket.downgrade_model)) model = ticket.downgrade_model;
    }
    let counted: { calls: number; spent: number; day: number };
    try {
      counted = await this.counters(job);
    } catch {
      return { ok: false, reason: "spend_unreadable" };
    }
    if (counted.calls >= job.max_calls) return { ok: false, reason: "job_call_limit" };
    const room = this.room(job, counted);
    if (room.ore < this.outputCost(model, JOB_RELAY_MIN_OUTPUT_TOKENS)) return { ok: false, reason: room.reason };
    return { ok: true, model };
  }

  /** Ett kall fra jobben. `model` er billettens modell: ingen annen godtas. */
  async call(job: JobRelayJob, model: string, call: JobRelayCall, guards: JobRelayGuards): Promise<JobRelayReply> {
    const gate = await this.gate(job, guards);
    if (!gate.ok) return refused(403, gate.reason);
    const request = call.request;
    if (request.model !== model || !this.priced(model)) return refused(400, "model_not_allowed");
    const requested = Math.min(request.maxTokens, JOB_RELAY_MAX_OUTPUT_TOKENS);
    // Claude-kreditten tar sin beslutning for HVERT kall. Stengt = nektet. «Billigere modell» midt i en jobb ignoreres (modellbytte midt i en samtale er ikke trygt): jobben beholder sin modell til den er ferdig eller stengt.
    const system = request.body["system"];
    const ticket = await this.pacing(job, model, {
      messages: request.body["messages"] as unknown[], max_tokens: requested, ...(typeof system === "string" ? { system } : {})
    });
    if (ticket?.constraint === "closed") {
      ticket.release();
      return refused(403, "claude_budget_closed");
    }

    const key = `${job.tenant_id}\u0000${job.task_id}`;
    let reservation: number;
    let maxTokens: number;
    try {
      const decision = await this.locked(job.tenant_id, async () => {
        const counted = await this.counters(job);
        const mine = this.reserved.get(key) ?? { calls: 0, ore: 0 };
        if (counted.calls + mine.calls >= job.max_calls) return { ok: false as const, reason: "job_call_limit" };
        const room = this.room(job, counted);
        const inputOnly = { input_tokens: request.estimatedInputTokens, cache_write_tokens: request.estimatedInputTokens };
        const inputCost = costOre(this.host.pricing, JOB_RELAY_PROVIDER, model, { ...inputOnly, output_tokens: 0 });
        const perThousandOut = rateFor(this.host.pricing, JOB_RELAY_PROVIDER, model).output_per_1k_ore;
        const affordable = perThousandOut > 0 ? Math.floor(((room.ore - inputCost) * 1000) / perThousandOut) : JOB_RELAY_MAX_OUTPUT_TOKENS;
        const tokens = Math.min(requested, affordable);
        if (room.ore < inputCost || tokens < Math.min(requested, JOB_RELAY_MIN_OUTPUT_TOKENS)) return { ok: false as const, reason: room.reason };
        // Jobben kan ha gått mens portene ble sjekket: da sendes ingenting, ingenting reserveres og rate-plassen brukes ikke.
        if (call.signal.aborted) return { ok: false as const, reason: "client_gone" };
        // Gatewayens rate limit per tenant (delt med resten): telles ETTER portene, så avslåtte relékall aldri bruker opp kvoten.
        try {
          this.host.rateLimit(job.tenant_id);
        } catch {
          return { ok: false as const, reason: "rate_limited" };
        }
        const ore = costOre(this.host.pricing, JOB_RELAY_PROVIDER, model, { ...inputOnly, output_tokens: tokens });
        this.reserved.set(key, { calls: mine.calls + 1, ore: mine.ore + ore });
        return { ok: true as const, tokens, ore };
      });
      if (!decision.ok) {
        ticket?.release();
        if (decision.reason === "rate_limited") return refused(429, decision.reason, { retryAfterSeconds: 10 });
        return refused(403, decision.reason);
      }
      reservation = decision.ore;
      maxTokens = decision.tokens;
    } catch {
      ticket?.release();
      return refused(403, "spend_unreadable");
    }

    // Ingen I/O mellom signalsjekken over og sendingen, så signalet kan ikke ha endret seg.
    return this.forward(gate.adapter, job, model, call, guards, { key, reservation, maxTokens, ticket });
  }

  private unreserve(key: string, ore: number): void {
    const mine = this.reserved.get(key);
    if (mine === undefined) return;
    const rest = { calls: mine.calls - 1, ore: mine.ore - ore };
    if (rest.calls <= 0) this.reserved.delete(key);
    else this.reserved.set(key, rest);
  }

  /** Kroppen som sendes: billettens modell, kappet `max_tokens` og en tenkekvote som alltid er lavere enn den. */
  private outgoing(request: SanitizedRelayBody, maxTokens: number): Record<string, unknown> {
    const body: Record<string, unknown> = { ...request.body, max_tokens: maxTokens };
    const thinking = body["thinking"] as { type?: string; budget_tokens?: number } | undefined;
    if (thinking?.type === "enabled" && thinking.budget_tokens !== undefined && thinking.budget_tokens >= maxTokens) {
      body["thinking"] = maxTokens - 1 >= 1_024 ? { ...thinking, budget_tokens: maxTokens - 1 } : { type: "disabled" };
    }
    return body;
  }

  private async forward(
    adapter: MessagesRelayAdapter, job: JobRelayJob, model: string, call: JobRelayCall, guards: JobRelayGuards,
    held: { key: string; reservation: number; maxTokens: number; ticket: PacingTicket | undefined }
  ): Promise<JobRelayReply> {
    const started = Date.now();
    const abort = new AbortController();
    let abortReason: string | null = null;
    const stop = (reason: string): void => {
      if (abortReason !== null) return;
      abortReason = reason;
      abort.abort(new Error(reason));
    };
    const clientGone = (): void => stop("client_gone");
    // `call` har nettopp sjekket at signalet ikke er avbrutt, uten I/O imellom.
    call.signal.addEventListener("abort", clientGone, { once: true });

    let done = false;
    let watchTimer: ReturnType<typeof setTimeout> | undefined;
    const watch = (): void => {
      watchTimer = setTimeout(() => {
        void this.abortReason(guards).then((reason) => {
          if (done) return;
          if (reason !== null) stop(reason);
          else watch();
        });
      }, this.timings.watch_ms);
      watchTimer.unref?.();
    };
    watch();
    const total = setTimeout(() => stop("vendor_timeout"), this.timings.total_ms);
    total.unref?.();
    let phase: ReturnType<typeof setTimeout> | undefined;
    const arm = (ms: number): void => {
      if (phase !== undefined) clearTimeout(phase);
      phase = setTimeout(() => stop("vendor_timeout"), ms);
      phase.unref?.();
    };
    const release = (): void => {
      done = true;
      if (watchTimer !== undefined) clearTimeout(watchTimer);
      if (phase !== undefined) clearTimeout(phase);
      clearTimeout(total);
      call.signal.removeEventListener("abort", clientGone);
    };

    let settled: Promise<JobRelaySettlement> | undefined;
    const finish = (usage: ModelUsage, cost: number, complete: boolean): Promise<JobRelaySettlement> => {
      settled ??= (async () => {
        release();
        await this.locked(job.tenant_id, async () => {
          try {
            await this.host.book({
              tenant_id: job.tenant_id, task_id: job.task_id, session_id: job.session_id, model, usage, cost_ore: cost, success: complete,
              stream: call.request.stream, latency_ms: Date.now() - started
            });
          } catch {
            // Bokføringen feilet: reservasjonen beholdes (teller mot taket i denne prosessen) i stedet for å frigis. Beløpet logges så det kan føres etter.
            console.error(JSON.stringify({ msg: "job_model_relay_booking_failed", task_id: job.task_id, model, amount_ore: cost, input_tokens: usage.input_tokens, output_tokens: usage.output_tokens }));
            held.ticket?.release();
            return;
          }
          this.unreserve(held.key, held.reservation);
          held.ticket?.noteBooked(cost);
          held.ticket?.release();
        });
        return { cost_ore: cost, complete, abort_reason: abortReason };
      })();
      return settled;
    };
    const nothing: ModelUsage = { input_tokens: 0, output_tokens: 0 };

    let response: Response;
    arm(this.timings.headers_ms);
    try {
      response = await adapter.relayMessages({
        body: this.outgoing(call.request, held.maxTokens), signal: abort.signal,
        ...(call.anthropicVersion !== undefined ? { anthropicVersion: call.anthropicVersion } : {}),
        ...(call.anthropicBeta !== undefined ? { anthropicBeta: call.anthropicBeta } : {}),
        ...(call.accept !== undefined ? { accept: call.accept } : {})
      });
    } catch (err) {
      // Leverandøren kan ha regnet på kallet med mindre feilen beviselig kom før noe ble sendt: reservasjonen bokføres (kallet teller uansett).
      const why = abortReason as string | null;
      const { cost_ore } = await finish(nothing, why === null && neverSent(err) ? 0 : held.reservation, false);
      const booked = cost_ore > 0 ? { cost_ore } : {};
      if (why === null) return refused(529, "vendor_unreachable", booked);
      return refused(why === "vendor_timeout" ? 504 : 403, why, booked);
    }

    if (!response.ok || response.body === null) {
      let text = "";
      try {
        text = (await response.text()).slice(0, 4_000);
      } catch {
        // Uten feiltekst: status alene er nok.
      }
      await finish(nothing, 0, false);
      return this.vendorError(adapter, response, text);
    }

    const meter = createRelayUsageMeter(call.request.stream);
    const reader = response.body.getReader();
    const settle = (): Promise<JobRelaySettlement> => {
      const report = meter.report();
      // Leverandørens sluttregnskap sett = kostnaden er kjent, også om jobben går fra forespørselen (eller bremsen slår inn) etter siste hendelse.
      const complete = report.complete && report.usage !== null;
      if (!complete) {
        abort.abort();
        void reader.cancel().catch(() => undefined);
      }
      const usage = report.usage ?? nothing;
      const cost = complete ? costOre(this.host.pricing, JOB_RELAY_PROVIDER, model, usage) : Math.max(held.reservation, costOre(this.host.pricing, JOB_RELAY_PROVIDER, model, usage));
      return finish(usage, cost, complete);
    };
    const body = (async function* (timings: JobRelayTimings): AsyncGenerator<Uint8Array> {
      for (;;) {
        arm(timings.idle_ms);
        const next = await reader.read();
        if (next.done) return;
        meter.push(next.value);
        yield next.value;
      }
    })(this.timings);

    const headers: Record<string, string> = {};
    for (const name of ["content-type", "retry-after", "request-id"]) {
      const value = response.headers.get(name);
      if (value !== null && HEADER_VALUE.test(value)) headers[name] = value;
    }
    return { kind: "response", status: response.status, headers, body, settle };
  }

  private async abortReason(guards: JobRelayGuards): Promise<string | null> {
    try {
      if ((await guards.brakeActive()) !== false) return "kill_switch_active";
    } catch {
      return "kill_switch_unreadable";
    }
    try {
      return (await this.host.pausedProviders()).has(JOB_RELAY_PROVIDER) ? "provider_paused" : null;
    } catch {
      return "pause_state_unavailable";
    }
  }

  /** Leverandørfeil oversatt: nøkkelproblemer aldri videre; 429/5xx beholder status (CLI-en kan vente og prøve igjen); 400 bærer en rensket feiltekst. */
  private vendorError(adapter: MessagesRelayAdapter, response: Response, text: string): JobRelayReply {
    const status = response.status;
    const retryAfter = response.headers.get("retry-after");
    const retry = retryAfter !== null && RETRY_AFTER.test(retryAfter) ? { retryAfterSeconds: Number(retryAfter) } : {};
    if (status === 401 || status === 403) return refused(403, "vendor_auth_failed");
    if (status === 429) return refused(429, "vendor_rate_limited", retry);
    if (status >= 500 && status < 600) return refused(status, "vendor_server_error", retry);
    let errorType: string | undefined;
    let vendorMessage: string | undefined;
    if (status === 400 || status === 413) {
      try {
        const parsed = JSON.parse(text) as { error?: { type?: unknown; message?: unknown } };
        if (typeof parsed.error?.type === "string" && VENDOR_ERROR_TYPE.test(parsed.error.type)) errorType = parsed.error.type;
        if (typeof parsed.error?.message === "string") vendorMessage = adapter.redactVendorText(parsed.error.message).slice(0, 500);
      } catch {
        // Ukjent form: kun status.
      }
    }
    const passthrough = status >= 400 && status < 500 ? status : 502;
    return refused(passthrough, "vendor_rejected_request", { ...(errorType !== undefined ? { errorType } : {}), ...(vendorMessage !== undefined ? { vendorMessage } : {}) });
  }
}
