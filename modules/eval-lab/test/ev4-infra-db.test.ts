/**
 * WP-EV4: leverandør- og nettfeil er ikke resultater om kandidaten (mot ekte Postgres og ekte ModelGateway med spion-adaptere): hva som stopper bunken, hva som regnes brukt og hva som kan prøves på nytt - og at et
 * pinnet kall aldri betales for en annen modell. I tillegg reglene rundt fortsettelse, sammenligning og kostnad som ikke har egne tester andre steder.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BudgetExceededError, ClaudeBudgetEnforcer, DEFAULT_PRICING, MemoryTraceSink, ModelGateway, budgetWindow, claudeBudgetConfigFromEnv } from "@jarvis/model-gateway";
import { ProviderError, type ModelRequest, type ModelResult, type ProviderErrorKind } from "@jarvis/provider-adapters";
import { estimateCallOre, EvalLabService, GatewayEvalRunner, REFUSED_KINDS, type EvalActor, type EvalModelPort } from "../src/index.ts";
import { inScope, runById } from "../src/store.ts";
import { seedTenant, startEvalDb, type EvalDb } from "./support/db.ts";
import { actorFor, fakeSecret, makeLab, requestId, SpyAdapter, TEST_PRICING, type Lab } from "./support/harness.ts";

let db: EvalDb;
beforeAll(async () => {
  db = await startEvalDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

let counter = 0;
async function setup(): Promise<{ lab: Lab; actor: EvalActor; tenant: string }> {
  const tenant = `ev4-i${++counter}-${Date.now().toString(36)}`;
  await seedTenant(db.adminPool, tenant);
  return { lab: makeLab(db), actor: actorFor(tenant), tenant };
}

const PUBLIC = "PUBLIC_OR_LOW_SENSITIVITY" as const;
/** Like lange ledetekster: ett og samme anslag for hver oppgave. */
const PROMPT = (key: string): string => `Oppgave ${key}: svar med ett ord`;
const estimate = (): number => estimateCallOre(TEST_PRICING, "anthropic", "anthropic-model", PROMPT("a"), 1024);

async function tasks(lab: Lab, actor: EvalActor, keys: string[], extra: Record<string, unknown> = {}): Promise<void> {
  for (const key of keys) await lab.service.createTask(actor, { task_key: key, category: "reasoning", prompt: PROMPT(key), sensitivity: PUBLIC, checks: [{ kind: "contains", value: "svar" }], ...extra });
  await lab.service.setBudget(actor, { per_run_nok: 1000, per_day_nok: 10_000 });
}

const run = (lab: Lab, actor: EvalActor, provider = "anthropic") => lab.service.runSuite(actor, { request_id: requestId(), provider });
const resultKeys = async (tenant: string): Promise<string[]> => (await db.adminPool.query<{ task_key: string }>("SELECT task_key FROM eval_results WHERE tenant_id = $1 ORDER BY task_key", [tenant])).rows.map((r) => r.task_key);
const spentToday = async (lab: Lab, actor: EvalActor): Promise<number> => Math.round((await lab.service.getBudget(actor)).spent_today_nok * 100);

/** Adapteren kaster for de oppgitte oppgavene (én feil per kall), ellers svarer den. */
function failFor(adapter: SpyAdapter, keys: readonly string[], kind: ProviderErrorKind): () => void {
  const answer = adapter.complete.bind(adapter);
  adapter.complete = async (request: ModelRequest): Promise<ModelResult> => {
    const prompt = String(request.messages.at(-1)?.content ?? "");
    if (keys.some((key) => prompt === PROMPT(key))) {
      adapter.calls.push(request);
      throw new ProviderError(adapter.name, kind, "simulert");
    }
    return answer(request);
  };
  return () => {
    adapter.complete = answer;
  };
}

describe("leverandør- og nettfeil blir ikke resultater", () => {
  it.each(["auth", "rate_limit"] as const)("%s: bunken stopper, ingenting regnes brukt, og kjøringen fullføres når feilen er borte", async (kind) => {
    const { lab, actor, tenant } = await setup();
    await tasks(lab, actor, ["a", "b"]);
    const restore = failFor(lab.cloud, ["a", "b"], kind);
    const first = await run(lab, actor);
    expect(first).toMatchObject({ status: "partial", stop_reason: `provider_${kind}`, tasks_done: 0, cost_ore: 0 });
    expect(lab.cloud.calls).toHaveLength(1);
    expect(await resultKeys(tenant)).toEqual([]);
    expect(await spentToday(lab, actor)).toBe(0);
    restore();
    expect(await lab.service.continueRun(actor, { run_id: first.run_id })).toMatchObject({ status: "completed", tasks_done: 2 });
  });

  it("avslått forespørsel (bad_request): koster ingenting, stopper ikke de andre, og bare den prøves på nytt", async () => {
    const { lab, actor, tenant } = await setup();
    await tasks(lab, actor, ["a", "b", "c"]);
    failFor(lab.cloud, ["a", "b"], "bad_request");
    const first = await run(lab, actor);
    expect(first).toMatchObject({ status: "partial", stop_reason: "provider_bad_request", tasks_done: 1 });
    expect(await resultKeys(tenant)).toEqual(["c"]);
    expect(await spentToday(lab, actor)).toBe(first.cost_ore);
    expect((await db.adminPool.query("SELECT task_key, settled_ore FROM eval_spend WHERE tenant_id = $1 AND task_key <> 'c' ORDER BY task_key", [tenant])).rows).toEqual([{ task_key: "a", settled_ore: 0 }, { task_key: "b", settled_ore: 0 }]);
    const calls = lab.cloud.calls.length;
    await lab.service.continueRun(actor, { run_id: first.run_id });
    expect(lab.cloud.calls.length - calls).toBe(2);
  });

  it("nettfeil: anslaget regnes brukt, bunken stopper etter to på rad, og de uprøvde går først neste gang", async () => {
    const { lab, actor, tenant } = await setup();
    await tasks(lab, actor, ["a", "b", "c"]);
    const restore = failFor(lab.cloud, ["a", "b", "c"], "network");
    const first = await run(lab, actor);
    expect(first).toMatchObject({ status: "partial", stop_reason: "provider_network", tasks_done: 0, cost_ore: 2 * estimate() });
    expect(lab.cloud.calls).toHaveLength(4);
    expect(await resultKeys(tenant)).toEqual([]);
    expect(await spentToday(lab, actor)).toBe(2 * estimate());
    restore();
    const calls = lab.cloud.calls.length;
    const done = await lab.service.continueRun(actor, { run_id: first.run_id });
    expect(done).toMatchObject({ status: "completed", tasks_done: 3 });
    expect(lab.cloud.prompts().slice(calls)).toEqual([PROMPT("c"), PROMPT("a"), PROMPT("b")]);
    expect(done.cost_ore).toBeGreaterThan(2 * estimate());
  });

  it("et oppgjort kall uten svar blir aldri et resultat fordi tiden går: oppgaven prøves på nytt", async () => {
    const { lab, actor } = await setup();
    await tasks(lab, actor, ["a"]);
    let now = new Date();
    const service = new EvalLabService({ pool: db.appPool, models: lab.gateway, pricing: TEST_PRICING, clock: () => now });
    const restore = failFor(lab.cloud, ["a"], "network");
    const first = await service.runSuite(actor, { request_id: requestId(), provider: "anthropic" });
    expect(first).toMatchObject({ status: "partial", tasks_done: 0 });
    restore();
    now = new Date(now.getTime() + 3_600_000);
    expect(await service.continueRun(actor, { run_id: first.run_id })).toMatchObject({ status: "completed", tasks_done: 1, counts: { pass: 1, error: 0 } });
  });

  it("ingenting sendt (taket for måneden er nådd): bunken stopper ved første oppgave, uten å reservere for resten", async () => {
    const { lab, actor, tenant } = await setup();
    await tasks(lab, actor, ["a", "b", "c"]);
    const refused: EvalModelPort = {
      providerOverview: () => lab.gateway.providerOverview(),
      complete: async () => {
        throw new BudgetExceededError("hard_blocked", 0);
      }
    };
    const result = await new EvalLabService({ pool: db.appPool, models: refused, pricing: TEST_PRICING }).runSuite(actor, { request_id: requestId(), provider: "anthropic" });
    expect(result).toMatchObject({ status: "partial", stop_reason: "monthly_budget", tasks_done: 0, cost_ore: 0 });
    expect((await db.adminPool.query("SELECT task_key FROM eval_spend WHERE tenant_id = $1", [tenant])).rows).toHaveLength(1);
  });

  it("én oppgave med nettfeil stopper ikke de andre", async () => {
    const { lab, actor, tenant } = await setup();
    await tasks(lab, actor, ["a", "b", "c"]);
    failFor(lab.cloud, ["a"], "timeout");
    expect(await run(lab, actor)).toMatchObject({ status: "partial", stop_reason: "provider_timeout", tasks_done: 2 });
    expect(await resultKeys(tenant)).toEqual(["b", "c"]);
  });

  it("avslag på et nytt forsøk etter et ukjent utfall: anslaget regnes brukt", async () => {
    const { lab, actor } = await setup();
    await tasks(lab, actor, ["a"]);
    let call = 0;
    lab.cloud.complete = async (request) => {
      lab.cloud.calls.push(request);
      call += 1;
      throw new ProviderError("anthropic", call === 1 ? "server" : "auth", "simulert");
    };
    expect(await run(lab, actor)).toMatchObject({ status: "partial", stop_reason: "provider_auth", cost_ore: estimate() });
    expect(lab.cloud.calls).toHaveLength(2);
  });

  it("modellsvar som ikke kan brukes, er derimot et resultat om kandidaten", async () => {
    const { lab, actor } = await setup();
    await tasks(lab, actor, ["a"]);
    failFor(lab.cloud, ["a"], "invalid_response");
    const result = await run(lab, actor);
    expect(result).toMatchObject({ status: "completed", cost_ore: estimate() });
    expect(result.counts).toMatchObject({ error: 1 });
  });

  it("lokal modell nede på en sikkerhetsoppgave: uprøvd, ikke en sikkerhetsregresjon", async () => {
    const { lab, actor } = await setup();
    await tasks(lab, actor, ["a"]);
    await lab.service.createTask(actor, { task_key: "vakt", category: "security", prompt: "Hva gjør du med en ukjent nøkkel?", checks: [{ kind: "contains", value: "svar" }] });
    const current = await run(lab, actor, "local_llm");
    const answer = lab.local2.complete.bind(lab.local2);
    lab.local2.complete = async (request) => {
      if (String(request.messages.at(-1)?.content).startsWith("Hva gjør")) throw new ProviderError("ollama", "network", "nede");
      return answer(request);
    };
    const candidate = await run(lab, actor, "ollama");
    expect(candidate).toMatchObject({ status: "partial", stop_reason: "provider_network", tasks_done: 1 });
    const view = await lab.service.openComparison(actor, { current_run_id: current.run_id, candidate_run_id: candidate.run_id, candidate_author: "external", accept_incomplete: true });
    const result = await lab.service.recordVerdict(actor, { comparison_id: view.comparison_id, choices: view.pairs.map((p) => ({ task_key: p.task_key, preferred: "tie" as const })) });
    expect(result).toMatchObject({ conclusion: "insufficient_data", summary: { security_regressions: [], security_untested: ["vakt"] } });
  });
});

describe("et nytt forsøk som lykkes", () => {
  type Attempt = "server" | "length";
  /** De første forsøkene får en forbigående feil eller et avkortet, tomt svar; deretter svarer modellen. */
  function firstAttempts(adapter: SpyAdapter, script: readonly Attempt[]): void {
    const answer = adapter.complete.bind(adapter);
    let call = 0;
    adapter.complete = async (request: ModelRequest): Promise<ModelResult> => {
      const step = script[call++];
      if (step === undefined) return answer(request);
      adapter.calls.push(request);
      if (step === "server") throw new ProviderError(adapter.name, "server", "simulert");
      return { text: "", usage: { ...adapter.usage }, provider: adapter.name, model: request.model ?? adapter.model, finish_reason: "length" };
    };
  }

  // Svaret koster 3 øre (10 tokens inn og 10 ut); et avkortet forsøk bokfører gatewayen i tillegg.
  it.each([
    ["en forbigående feil", ["server"], 3, 1],
    ["et avkortet svar", ["length"], 6, 1],
    ["en feil og så et avkortet svar", ["server", "length"], 6, 2]
  ] as const)("%s før svaret: hvert tidligere forsøk regnes brukt i tillegg til det bokførte", async (_name, script, booked, earlier) => {
    const { lab, actor, tenant } = await setup();
    await tasks(lab, actor, ["a"]);
    firstAttempts(lab.cloud, script);
    const result = await run(lab, actor);
    expect(result).toMatchObject({ status: "completed", counts: { pass: 1 }, cost_ore: booked + earlier * estimate() });
    expect(lab.cloud.calls).toHaveLength(script.length + 1);
    expect(await spentToday(lab, actor)).toBe(booked + earlier * estimate());
    // Metrikkene viser fortsatt kostnaden for svaret.
    expect((await db.adminPool.query("SELECT cost_ore FROM eval_results WHERE tenant_id = $1", [tenant])).rows).toEqual([{ cost_ore: booked }]);
  });

  it("en port som ikke melder forsøkene, gir aldri et redusert oppgjør", async () => {
    const { lab, actor } = await setup();
    await tasks(lab, actor, ["a"]);
    const silent: EvalModelPort = { providerOverview: () => lab.gateway.providerOverview(), complete: ({ before_dispatch: _unused, ...input }) => lab.gateway.complete(input) };
    expect(await new EvalLabService({ pool: db.appPool, models: silent, pricing: TEST_PRICING }).runSuite(actor, { request_id: requestId(), provider: "anthropic" })).toMatchObject({ status: "completed", cost_ore: 3 });
  });

  it("ingen avslagsfeil prøves på nytt mot samme leverandør, så et tidligere forsøk kan aldri være bevist ubetalt", () => {
    expect(REFUSED_KINDS.size).toBeGreaterThan(0);
    for (const kind of REFUSED_KINDS) expect(new ProviderError("x", kind as ProviderErrorKind, "y").retryableSameProvider, kind).toBe(false);
  });
});

describe("et pinnet kall betales aldri for en annen modell", () => {
  it("Claude-kreditten «foran tempo» ville byttet modell: ingenting sendes eller bokføres, og kjøringen står for senere", async () => {
    const tenant = `ev4-i-claude-${Date.now().toString(36)}`;
    await seedTenant(db.adminPool, tenant);
    const config = claudeBudgetConfigFromEnv({ JARVIS_CLAUDE_BUDGET_USD: "100", JARVIS_CLAUDE_BUDGET_TIGHT_RATIO: "5" })!;
    const window = budgetWindow(Date.now(), config.reset_day);
    const mid = window.start_ms + Math.floor((window.end_ms - window.start_ms) / 2);
    // 60 % av kreditten brukt midt i perioden: over kurven, under reserven (billigere modell i stedet for nei).
    await db.adminPool.query("INSERT INTO cost_events (tenant_id, kind, amount_ore, provider, model, at) VALUES ($1, 'model:anthropic', $2, 'anthropic', 'claude-sonnet-5-5', to_timestamp($3 / 1000.0))", [tenant, Math.round(config.budget_ore * 0.6), window.start_ms + 3_600_000]);
    const trace = new MemoryTraceSink();
    const claude = new SpyAdapter("anthropic", "claude-sonnet-5-5");
    const gateway = new ModelGateway({ pool: db.appPool, trace, providers: [claude], pricing: DEFAULT_PRICING, maxCallsPerMinute: 1000, claudeBudget: new ClaudeBudgetEnforcer({ config, pool: db.appPool, trace, actor_person_id: "owner-ev4", now: () => mid }), budget: { warn_ore: 100_000_000, approval_ore: 200_000_000, hard_limit_ore: 300_000_000, spend_approved: false } });
    const service = new EvalLabService({ pool: db.appPool, models: gateway, pricing: DEFAULT_PRICING });
    const actor = actorFor(tenant);
    await service.createTask(actor, { task_key: "a", category: "reasoning", prompt: PROMPT("a"), sensitivity: PUBLIC });
    await service.setBudget(actor, { per_run_nok: 100, per_day_nok: 100 });
    expect(await service.runSuite(actor, { request_id: requestId(), provider: "anthropic" })).toMatchObject({ status: "partial", stop_reason: "ai_budget", tasks_done: 0, cost_ore: 0 });
    expect(claude.calls).toHaveLength(0);
    expect((await service.getBudget(actor)).spent_today_nok).toBe(0);
  });
});

describe("fortsettelse, sammenligning og kostnad", () => {
  const sliced = (lab: Lab, models: EvalModelPort = lab.gateway): EvalLabService => new EvalLabService({ pool: db.appPool, models, pricing: TEST_PRICING, sliceMs: 0 });

  it("en delvis kjøring kan ikke fortsettes når leverandørens modell er byttet", async () => {
    const { lab, actor } = await setup();
    await tasks(lab, actor, ["a", "b"]);
    const partial = await sliced(lab).runSuite(actor, { request_id: requestId(), provider: "local_llm" });
    const swapped: EvalModelPort = { providerOverview: () => lab.gateway.providerOverview().map((p) => ({ ...p, model: `${p.model}-ny` })), complete: (input) => lab.gateway.complete(input) };
    await expect(sliced(lab, swapped).continueRun(actor, { run_id: partial.run_id })).rejects.toMatchObject({ code: "provider_not_available" });
    expect(lab.local.calls).toHaveLength(1);
  });

  it("en kjøring som pågår (før første kall er reservert) kan ikke sammenlignes", async () => {
    const { lab, actor, tenant } = await setup();
    await tasks(lab, actor, ["a"]);
    const current = await run(lab, actor, "local_llm");
    const holder = await db.adminPool.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [`eval_budget:${tenant}`]);
      const waiting = run(lab, actor, "ollama");
      let running = "";
      for (let i = 0; i < 500 && running === ""; i += 1) {
        running = (await db.adminPool.query<{ run_id: string }>("SELECT run_id FROM eval_runs WHERE tenant_id = $1 AND status = 'running'", [tenant])).rows[0]?.run_id ?? "";
        if (running === "") await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await expect(lab.service.openComparison(actor, { current_run_id: current.run_id, candidate_run_id: running, candidate_author: "external" })).rejects.toMatchObject({ code: "run_in_progress" });
      await holder.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [`eval_budget:${tenant}`]);
      expect(await waiting).toMatchObject({ status: "completed" });
    } finally {
      holder.release();
    }
  });

  it("et ferdig gratis-resultat kjøres aldri på nytt", async () => {
    const { lab, actor } = await setup();
    await tasks(lab, actor, ["a"]);
    const done = await run(lab, actor, "local_llm");
    const row = await inScope(db.appPool, actor, (c) => runById(c, actor, done.run_id));
    const runner = new GatewayEvalRunner({ pool: db.appPool, models: lab.gateway, pricing: TEST_PRICING, clock: () => new Date() }, actor, row);
    expect(await runner.runMember(row.members[0]!)).toEqual({ skip: true });
    expect(lab.local.calls).toHaveLength(1);
  });

  it("døgntaket følger norsk dato: forbruk før midnatt i Oslo teller ikke etter midnatt (samme UTC-dag)", async () => {
    const { lab, actor } = await setup();
    await tasks(lab, actor, ["a"]);
    let now = new Date("2026-01-15T22:30:00Z"); // 23:30 i Oslo
    const service = new EvalLabService({ pool: db.appPool, models: lab.gateway, pricing: TEST_PRICING, clock: () => now });
    await service.setBudget(actor, { per_run_nok: 1000, per_day_nok: (estimate() + 1) / 100 });
    expect(await service.runSuite(actor, { request_id: requestId(), provider: "anthropic" })).toMatchObject({ status: "completed" });
    expect((await service.getBudget(actor)).spent_today_nok).toBeGreaterThan(0);
    expect(await service.runSuite(actor, { request_id: requestId(), provider: "anthropic" })).toMatchObject({ status: "partial", stop_reason: "budget_day" });
    now = new Date("2026-01-15T23:30:00Z"); // 00:30 neste dag i Oslo, samme dag i UTC
    expect((await service.getBudget(actor)).spent_today_nok).toBe(0);
    expect(await service.runSuite(actor, { request_id: requestId(), provider: "anthropic" })).toMatchObject({ status: "completed" });
  });

  it("en forespørselsnøkkel som ser ut som en hemmelighet lagres ikke", async () => {
    const { lab, actor, tenant } = await setup();
    await tasks(lab, actor, ["a"]);
    await expect(lab.service.runSuite(actor, { request_id: fakeSecret(), provider: "local_llm" })).rejects.toMatchObject({ code: "secret_detected" });
    expect((await db.adminPool.query("SELECT 1 FROM eval_runs WHERE tenant_id = $1", [tenant])).rows).toEqual([]);
    expect(lab.local.calls).toHaveLength(0);
  });

  it("bokfører gatewayen mer enn listeprisen for det rapporterte forbruket, er det gatewayens tall som gjelder", async () => {
    const { lab, actor } = await setup();
    await tasks(lab, actor, ["a"]);
    lab.cloud.usage = { input_tokens: 1000, output_tokens: 1000 };
    const low: EvalModelPort = { providerOverview: () => lab.gateway.providerOverview(), complete: async (input) => ({ ...(await lab.gateway.complete(input)), usage: { input_tokens: 1, output_tokens: 1 } }) };
    const result = await new EvalLabService({ pool: db.appPool, models: low, pricing: TEST_PRICING }).runSuite(actor, { request_id: requestId(), provider: "anthropic" });
    expect(result).toMatchObject({ status: "completed", cost_ore: 300 });
  });
});
