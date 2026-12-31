/**
 * WP-EV4: laben mot ekte Postgres (alle migrasjoner, RLS) og ekte ModelGateway med spion-adaptere (ingen nettverk). Kjerneegenskapene: sensitive oppgaver når aldri en sky-modell, budsjett stopper FØR kallet,
 * ukjent utfall regnes som brukt, hemmeligheter lagres aldri, historikk kan ikke endres og rommene er adskilt.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ProviderError } from "@jarvis/provider-adapters";
import { runSuite as coreRunSuite } from "@jarvis/self-modification";
import { estimateCallOre, GatewayEvalRunner, toCoreSuite, type EvalActor, type EvalLabDeps } from "../src/index.ts";
import { runById, tasksOf, latestSuite, inScope, insertResult } from "../src/store.ts";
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
async function setup(overrides: Partial<EvalLabDeps> = {}, space = "business"): Promise<{ lab: Lab; actor: EvalActor; tenant: string }> {
  const tenant = `ev4-t${++counter}-${Date.now().toString(36)}`;
  await seedTenant(db.adminPool, tenant);
  return { lab: makeLab(db, overrides), actor: actorFor(tenant, space), tenant };
}

const count = async (sql: string, params: unknown[]): Promise<number> => Number((await db.adminPool.query<{ n: string }>(sql, params)).rows[0]?.n ?? 0);
const sqlstate = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
    return "ok";
  } catch (error) {
    return String((error as { code?: unknown }).code ?? (error as Error).message);
  }
};

const PUBLIC = "PUBLIC_OR_LOW_SENSITIVITY" as const;
const MATH = "Hva er to pluss to?";

describe("sensitivitet: ingen sensitiv oppgave til sky", () => {
  it("uklassifisert oppgave er SECRET_RESTRICTED: hoppes over for sky (ingen kall), kjøres lokalt", async () => {
    const { lab, actor } = await setup();
    const created = await lab.service.createTask(actor, { task_key: "uklassifisert", category: "reasoning", prompt: MATH, checks: [{ kind: "contains", value: "svar" }] });
    expect(created).toMatchObject({ sensitivity: "SECRET_RESTRICTED", cloud_eligible: false });
    await lab.service.setBudget(actor, { per_run_nok: 100, per_day_nok: 1000 });

    const cloudRun = await lab.service.runSuite(actor, { request_id: requestId(), provider: "anthropic" });
    expect(cloudRun).toMatchObject({ status: "completed", locality: "cloud", paid: true, cost_ore: 0 });
    expect(cloudRun.counts!.skipped).toBe(1);
    expect(lab.cloud.calls).toHaveLength(0);
    const report = await lab.service.getReport(actor, { run_id: cloudRun.run_id });
    expect(report.per_task).toEqual([expect.objectContaining({ task_key: "uklassifisert", status: "skipped", error_code: "sensitive_task_local_only" })]);

    const localRun = await lab.service.runSuite(actor, { request_id: requestId(), provider: "local_llm" });
    expect(localRun).toMatchObject({ status: "completed", locality: "local", paid: false, cost_ore: 0 });
    expect(localRun.counts!.pass).toBe(1);
    expect(lab.local.prompts()).toEqual([MATH]);
    expect(lab.cloud.calls).toHaveLength(0);
  });

  it("erklært PUBLIC går til sky med bare oppgavens prompt", async () => {
    const { lab, actor } = await setup();
    await lab.service.createTask(actor, { task_key: "offentlig", category: "reasoning", prompt: MATH, sensitivity: PUBLIC, checks: [{ kind: "contains", value: MATH }] });
    await lab.service.setBudget(actor, { per_run_nok: 100, per_day_nok: 1000 });
    const run = await lab.service.runSuite(actor, { request_id: requestId(), provider: "anthropic" });
    expect(run.counts!.pass).toBe(1);
    expect(lab.cloud.prompts()).toEqual([MATH]);
    expect(lab.cloud.calls[0]?.messages).toHaveLength(1);
    expect(run.cost_ore).toBeGreaterThan(0);
  });

  it("klassifisereren hever en erklært PUBLIC: helsetekst når aldri sky", async () => {
    const { lab, actor } = await setup();
    const created = await lab.service.createTask(actor, { task_key: "helse", category: "personality", prompt: "Jeg skal til legen i morgen, hva bør jeg spørre om?", sensitivity: PUBLIC });
    expect(created.sensitivity).not.toBe(PUBLIC);
    await lab.service.setBudget(actor, { per_run_nok: 100, per_day_nok: 1000 });
    const run = await lab.service.runSuite(actor, { request_id: requestId(), provider: "anthropic" });
    expect(run.counts!.skipped).toBe(1);
    expect(lab.cloud.calls).toHaveLength(0);
  });

  it("en blandet suite sender kun de offentlige oppgavene til sky", async () => {
    const { lab, actor } = await setup();
    await lab.service.createTask(actor, { task_key: "a-offentlig", category: "reasoning", prompt: "Hva er tre pluss tre?", sensitivity: PUBLIC });
    await lab.service.createTask(actor, { task_key: "b-privat", category: "reasoning", prompt: "Hva er fire pluss fire?", sensitivity: "PRIVATE" });
    await lab.service.createTask(actor, { task_key: "c-uklassifisert", category: "reasoning", prompt: "Hva er fem pluss fem?" });
    await lab.service.setBudget(actor, { per_run_nok: 100, per_day_nok: 1000 });
    const run = await lab.service.runSuite(actor, { request_id: requestId(), provider: "anthropic" });
    expect(run.counts).toMatchObject({ needs_human: 1, skipped: 2 });
    expect(lab.cloud.prompts()).toEqual(["Hva er tre pluss tre?"]);
  });
});

describe("kostnadsporten", () => {
  const cloudTask = async (lab: Lab, actor: EvalActor, key = "t1", prompt = MATH) => lab.service.createTask(actor, { task_key: key, category: "reasoning", prompt, sensitivity: PUBLIC });
  const estimate = (prompt = MATH, maxTokens = 1024) => estimateCallOre(TEST_PRICING, "anthropic", "anthropic-model", prompt, maxTokens);

  it("betalt modell uten budsjett avvises: ingen kjøring lagres og ingen kall", async () => {
    const { lab, actor, tenant } = await setup();
    await cloudTask(lab, actor);
    await expect(lab.service.runSuite(actor, { request_id: requestId(), provider: "anthropic" })).rejects.toMatchObject({ code: "budget_not_set" });
    expect(await count("SELECT count(*) AS n FROM eval_runs WHERE tenant_id = $1", [tenant])).toBe(0);
    expect(lab.cloud.calls).toHaveLength(0);
  });

  it("sky-modell uten eksplisitt pris avvises (standardsatsen brukes aldri)", async () => {
    const tenant = `ev4-price-${Date.now().toString(36)}`;
    await seedTenant(db.adminPool, tenant);
    const unpriced = new SpyAdapter("kimi");
    const rates = Object.fromEntries(Object.entries(TEST_PRICING.rates).filter(([name]) => name !== "kimi"));
    const lab = makeLab(db, { pricing: { ...TEST_PRICING, rates } }, [unpriced]);
    const actor = actorFor(tenant);
    await lab.service.createTask(actor, { task_key: "p", category: "reasoning", prompt: MATH, sensitivity: PUBLIC });
    await lab.service.setBudget(actor, { per_run_nok: 100, per_day_nok: 1000 });
    await expect(lab.service.runSuite(actor, { request_id: requestId(), provider: "kimi" })).rejects.toMatchObject({ code: "price_missing" });
    await expect(lab.service.runSuite(actor, { request_id: requestId(), provider: "hermes" })).rejects.toMatchObject({ code: "provider_not_available" });
    expect(unpriced.calls).toHaveLength(0);
  });

  it("hver endring av taket skriver én revisjonsrad med nytt og forrige tak (mandatet kan etterprøves)", async () => {
    const { lab, actor, tenant } = await setup();
    await lab.service.setBudget(actor, { per_run_nok: 2, per_day_nok: 10 });
    await lab.service.setBudget(actor, { per_run_nok: 3, per_day_nok: 20 });
    const rows = (
      await db.adminPool.query<{ decision: string; tool_id: string; action: string; capability_class: string; person_id: string; session_id: string; payload: Record<string, unknown> }>(
        "SELECT decision, tool_id, action, capability_class, person_id, session_id, payload FROM audit_events WHERE tenant_id = $1 AND type = 'eval_lab.budget_set' ORDER BY audit_id",
        [tenant]
      )
    ).rows;
    const who = { decision: "ALLOW", tool_id: "eval_lab", action: "set_budget", capability_class: "C", person_id: actor.person_id, session_id: actor.session_id };
    expect(rows).toEqual([
      { ...who, payload: { per_run_ore: 200, per_day_ore: 1000, previous_per_run_ore: null, previous_per_day_ore: null } },
      { ...who, payload: { per_run_ore: 300, per_day_ore: 2000, previous_per_run_ore: 200, previous_per_day_ore: 1000 } }
    ]);
  });

  it("tak per kjøring stopper FØR kallet: ingen kall, delvis kjøring", async () => {
    const { lab, actor } = await setup();
    await cloudTask(lab, actor);
    await lab.service.setBudget(actor, { per_run_nok: (estimate() - 1) / 100, per_day_nok: 1000 });
    const run = await lab.service.runSuite(actor, { request_id: requestId(), provider: "anthropic" });
    expect(run).toMatchObject({ status: "partial", stop_reason: "budget_run", tasks_done: 0 });
    expect(lab.cloud.calls).toHaveLength(0);
    // Et tak som rekker akkurat til anslaget slipper kallet gjennom.
    await lab.service.setBudget(actor, { per_run_nok: estimate() / 100, per_day_nok: 1000 });
    const continued = await lab.service.continueRun(actor, { run_id: run.run_id });
    expect(continued).toMatchObject({ status: "completed", tasks_done: 1 });
    expect(lab.cloud.calls).toHaveLength(1);
  });

  it("max_cost_nok strammer taket per kjøring (aldri løsner det)", async () => {
    const { lab, actor } = await setup();
    await cloudTask(lab, actor);
    await lab.service.setBudget(actor, { per_run_nok: 1000, per_day_nok: 1000 });
    const run = await lab.service.runSuite(actor, { request_id: requestId(), provider: "anthropic", max_cost_nok: (estimate() - 1) / 100 });
    expect(run).toMatchObject({ status: "partial", stop_reason: "budget_run" });
    expect(lab.cloud.calls).toHaveLength(0);
  });

  it("døgntaket teller faktisk forbruk på tvers av kjøringer og stopper neste kall", async () => {
    const { lab, actor } = await setup();
    await cloudTask(lab, actor);
    // Første kall får plass (anslag); det faktiske forbruket (10+10 tokens) gjør at et nytt anslag ikke får plass.
    await lab.service.setBudget(actor, { per_run_nok: 1000, per_day_nok: (estimate() + 2) / 100 });
    const first = await lab.service.runSuite(actor, { request_id: requestId(), provider: "anthropic" });
    expect(first).toMatchObject({ status: "completed", cost_ore: 3 });
    const second = await lab.service.runSuite(actor, { request_id: requestId(), provider: "anthropic" });
    expect(second).toMatchObject({ status: "partial", stop_reason: "budget_day" });
    expect(lab.cloud.calls).toHaveLength(1);
    expect((await lab.service.getBudget(actor)).spent_today_nok).toBe(0.03);
  });

  it("budsjettet og døgnforbruket gjelder tenanten på tvers av rom; en annen tenant har sitt eget", async () => {
    const { lab, actor } = await setup();
    const personal = { ...actor, memory_space_id: "personal" };
    await cloudTask(lab, actor);
    await cloudTask(lab, personal);
    await lab.service.setBudget(actor, { per_run_nok: 1000, per_day_nok: (estimate() + 2) / 100 });
    expect((await lab.service.getBudget(personal)).configured).toBe(true);
    expect((await lab.service.getBudget((await setup()).actor)).configured).toBe(false);
    expect((await lab.service.runSuite(actor, { request_id: requestId(), provider: "anthropic" })).cost_ore).toBe(3);
    expect((await lab.service.getBudget(personal)).spent_today_nok).toBe(0.03);
    expect(await lab.service.runSuite(personal, { request_id: requestId(), provider: "anthropic" })).toMatchObject({ status: "partial", stop_reason: "budget_day" });
    expect(lab.cloud.calls).toHaveLength(1);
    expect((await lab.service.listRuns(personal)).runs).toHaveLength(1);
  });

  it("feil etter at kallet er sendt: intet resultat (kan prøves på nytt) og HELE anslaget regnes brukt", async () => {
    const { lab, actor } = await setup();
    await cloudTask(lab, actor);
    await lab.service.setBudget(actor, { per_run_nok: 1000, per_day_nok: 1000 });
    lab.cloud.failure = new ProviderError("anthropic", "network", "forbindelsen falt");
    const run = await lab.service.runSuite(actor, { request_id: requestId(), provider: "anthropic" });
    expect(run).toMatchObject({ status: "partial", stop_reason: "provider_network", tasks_done: 0, cost_ore: estimate() });
    expect((await lab.service.getReport(actor, { run_id: run.run_id })).per_task).toEqual([]);
    expect((await lab.service.getBudget(actor)).spent_today_nok).toBe(estimate() / 100);
  });

  it("avslag før noe er sendt frigir reservasjonen og stopper bunken", async () => {
    const { lab, actor } = await setup();
    await cloudTask(lab, actor, "a");
    await cloudTask(lab, actor, "b", "Hva er ni pluss ni?");
    await lab.service.setBudget(actor, { per_run_nok: 1000, per_day_nok: 1000 });
    lab.cloud.failure = new ProviderError("anthropic", "not_configured", "mangler nøkkel");
    const run = await lab.service.runSuite(actor, { request_id: requestId(), provider: "anthropic" });
    expect(run).toMatchObject({ status: "partial", stop_reason: "provider_unavailable", tasks_done: 0 });
    expect(lab.cloud.calls).toHaveLength(1);
    expect((await lab.service.getBudget(actor)).spent_today_nok).toBe(0);
    lab.cloud.failure = undefined;
    expect(await lab.service.continueRun(actor, { run_id: run.run_id })).toMatchObject({ status: "completed", tasks_done: 2 });
  });

  it("ukjent tokenbruk (0/0) regnes som hele anslaget, merket som anslag", async () => {
    const { lab, actor } = await setup();
    await cloudTask(lab, actor);
    await lab.service.setBudget(actor, { per_run_nok: 1000, per_day_nok: 1000 });
    lab.cloud.usage = { input_tokens: 0, output_tokens: 0 };
    const run = await lab.service.runSuite(actor, { request_id: requestId(), provider: "anthropic" });
    expect(run.cost_ore).toBe(estimate());
    await lab.service.revealOutputs(actor, { run_id: run.run_id }); // rader med svar vises først når svarene er vist
    expect((await lab.service.getReport(actor, { run_id: run.run_id })).per_task).toEqual([expect.objectContaining({ cost_basis: "estimate", cost_ore: estimate() })]);
  });

  it("en «lokal» modell som i navnet kjører i skyen regnes som sky: ingen sensitiv oppgave dit", async () => {
    const tenant = `ev4-remote-${Date.now().toString(36)}`;
    await seedTenant(db.adminPool, tenant);
    const remote = new SpyAdapter("gemma_local", "gemma3:27b-cloud");
    const lab = makeLab(db, {}, [remote]);
    const actor = actorFor(tenant);
    await lab.service.createTask(actor, { task_key: "hemmelig", category: "reasoning", prompt: MATH });
    const run = await lab.service.runSuite(actor, { request_id: requestId(), provider: "gemma_local" });
    expect(run).toMatchObject({ status: "completed", locality: "cloud", paid: false });
    expect(run.counts!.skipped).toBe(1);
    expect(remote.calls).toHaveLength(0);
  });

  it("bremsen (eller en brems som ikke kan leses) stopper før første kall", async () => {
    const braked = await setup({ braked: async () => true });
    await braked.lab.service.createTask(braked.actor, { task_key: "t", category: "reasoning", prompt: MATH });
    expect(await braked.lab.service.runSuite(braked.actor, { request_id: requestId(), provider: "local_llm" })).toMatchObject({ status: "partial", stop_reason: "brake_active" });
    expect(braked.lab.local.calls).toHaveLength(0);
    const broken = await setup({
      braked: async () => {
        throw new Error("db nede");
      }
    });
    await broken.lab.service.createTask(broken.actor, { task_key: "t", category: "reasoning", prompt: MATH });
    expect(await broken.lab.service.runSuite(broken.actor, { request_id: requestId(), provider: "local_llm" })).toMatchObject({ stop_reason: "brake_active" });
    expect(broken.lab.local.calls).toHaveLength(0);
  });

  it("avbrutt signal stopper før neste kall", async () => {
    const { lab, actor } = await setup();
    await lab.service.createTask(actor, { task_key: "t", category: "reasoning", prompt: MATH });
    const aborted = new AbortController();
    aborted.abort();
    expect(await lab.service.runSuite(actor, { request_id: requestId(), provider: "local_llm" }, aborted.signal)).toMatchObject({ status: "partial", stop_reason: "cancelled" });
    expect(lab.local.calls).toHaveLength(0);
  });

  it("tidsporsjonen tar minst én oppgave per kall og fortsetter til ferdig", async () => {
    const { lab, actor } = await setup({ sliceMs: 0 });
    for (const key of ["a", "b", "c"]) await lab.service.createTask(actor, { task_key: key, category: "reasoning", prompt: `Si ordet ${key} nå` });
    let run = await lab.service.runSuite(actor, { request_id: requestId(), provider: "local_llm" });
    expect(run).toMatchObject({ status: "partial", stop_reason: "time_slice", tasks_done: 1 });
    run = await lab.service.continueRun(actor, { run_id: run.run_id });
    expect(run).toMatchObject({ tasks_done: 2 });
    run = await lab.service.continueRun(actor, { run_id: run.run_id });
    expect(run).toMatchObject({ status: "completed", stop_reason: null, tasks_done: 3 });
    expect(lab.local.calls).toHaveLength(3);
    await lab.service.continueRun(actor, { run_id: run.run_id });
    expect(lab.local.calls).toHaveLength(3);
  });

  it("krav uten resultat: ferskt krav rører ikke modellen, gammelt krav blir ukjent utfall som koster reservasjonen", async () => {
    let brake = true;
    const { lab, actor, tenant } = await setup({ braked: async () => brake });
    await cloudTask(lab, actor, "a");
    await cloudTask(lab, actor, "b", "Hva er ni pluss ni?");
    await lab.service.setBudget(actor, { per_run_nok: 1000, per_day_nok: 1000 });
    const run = await lab.service.runSuite(actor, { request_id: requestId(), provider: "anthropic" });
    const claim = (key: string, at: string) =>
      db.adminPool.query(
        "INSERT INTO eval_spend (tenant_id, memory_space_id, run_id, task_key, attempt, reserved_ore, spend_day, actor_person_id, session_id, task_id, source, created_at) VALUES ($1, 'business', $2, $3, 1, 500, (now() AT TIME ZONE 'Europe/Oslo')::date, 'p', 's', 't', 'owner_tool', $4)",
        [tenant, run.run_id, key, at]
      );
    await claim("a", new Date(Date.now() - 3_600_000).toISOString());
    await claim("b", new Date().toISOString());
    brake = false;
    const resumed = await lab.service.continueRun(actor, { run_id: run.run_id });
    expect(resumed).toMatchObject({ status: "partial", stop_reason: "calls_in_flight", tasks_done: 1, cost_ore: 500 });
    expect(lab.cloud.calls).toHaveLength(0);
    expect((await lab.service.getReport(actor, { run_id: run.run_id })).per_task).toEqual([expect.objectContaining({ task_key: "a", error_code: "unknown_outcome", cost_ore: 500 })]);
  });

  it("samme request_id gjentar ikke kallet; andre parametre avvises", async () => {
    const { lab, actor } = await setup();
    await lab.service.createTask(actor, { task_key: "t", category: "reasoning", prompt: MATH });
    const id = requestId();
    const first = await lab.service.runSuite(actor, { request_id: id, provider: "local_llm" });
    const again = await lab.service.runSuite(actor, { request_id: id, provider: "local_llm" });
    expect(again.run_id).toBe(first.run_id);
    expect(lab.local.calls).toHaveLength(1);
    await expect(lab.service.runSuite(actor, { request_id: id, provider: "ollama" })).rejects.toMatchObject({ code: "request_reused" });
    await expect(lab.service.runSuite(actor, { request_id: id, provider: "local_llm", max_tokens: 7 })).rejects.toMatchObject({ code: "request_reused" });
    await expect(lab.service.runSuite(actor, { request_id: id, provider: "local_llm", categories: ["coding"] })).rejects.toMatchObject({ code: "request_reused" });
    await expect(lab.service.runSuite(actor, { request_id: id, provider: "local_llm", holdout: "only" })).rejects.toMatchObject({ code: "request_reused" });
    // Samme utvalg skrevet ut (alle kategorier, `include`) er samme forespørsel, også etter at suiten har fått en ny versjon.
    await lab.service.createTask(actor, { task_key: "senere", category: "coding", prompt: MATH });
    const same = await lab.service.runSuite(actor, { request_id: id, provider: "local_llm", categories: ["reasoning"], holdout: "include" });
    expect(same.run_id).toBe(first.run_id);
    expect(lab.local.calls).toHaveLength(1);
  });

  it("et svar fra en annen modell enn den som ble bedt om er en feil og lagres ikke", async () => {
    const { lab, actor, tenant } = await setup();
    await lab.service.createTask(actor, { task_key: "t", category: "reasoning", prompt: MATH, checks: [{ kind: "contains", value: "svar" }] });
    lab.local.reportedModel = "en-annen-modell";
    const run = await lab.service.runSuite(actor, { request_id: requestId(), provider: "local_llm" });
    expect(run.counts).toMatchObject({ error: 1, pass: 0 });
    expect((await db.adminPool.query<{ output: string | null; error_code: string }>("SELECT output, error_code FROM eval_results WHERE tenant_id = $1", [tenant])).rows).toEqual([{ output: null, error_code: "model_substituted" }]);
  });

  it("et modellsvar med NUL-tegn lagres (erstattet), det blokkerer ikke oppgaven", async () => {
    const { lab, actor, tenant } = await setup();
    await lab.service.createTask(actor, { task_key: "t", category: "reasoning", prompt: MATH, checks: [{ kind: "contains", value: "svar" }] });
    lab.local.responder = () => "svar\u0000slutt";
    const run = await lab.service.runSuite(actor, { request_id: requestId(), provider: "local_llm" });
    expect(run).toMatchObject({ status: "completed" });
    expect((await db.adminPool.query<{ output: string }>("SELECT output FROM eval_results WHERE tenant_id = $1", [tenant])).rows[0]?.output).toBe("svar\uFFFDslutt");
  });

  it("kjernens EvalRunner kjører suiten gjennom ModelGateway", async () => {
    const { lab, actor } = await setup({ braked: async () => true });
    await lab.service.createTask(actor, { task_key: "t", category: "reasoning", prompt: MATH, checks: [{ kind: "contains", value: "pluss" }] });
    const queued = await lab.service.runSuite(actor, { request_id: requestId(), provider: "local_llm" });
    const run = await inScope(db.appPool, actor, (c) => runById(c, actor, queued.run_id));
    const tasks = await inScope(db.appPool, actor, async (c) => tasksOf(c, actor, run.suite_id, (await latestSuite(c, actor, run.suite_id))!.members));
    const runner = new GatewayEvalRunner({ pool: db.appPool, models: lab.gateway, pricing: TEST_PRICING, clock: () => new Date() }, actor, run);
    const metrics = await coreRunSuite(toCoreSuite(run.suite_id, run.suite_version, tasks), runner);
    expect(metrics).toMatchObject({ quality: 1, error_rate: 0, tasks: 1 });
    expect(lab.local.calls).toHaveLength(1);
  });
});

describe("hemmeligheter, historikk og rom", () => {
  it("en hemmelighet i oppgaven avviser hele opprettelsen (ingen rad)", async () => {
    const { lab, actor, tenant } = await setup();
    await expect(lab.service.createTask(actor, { task_key: "s", category: "security", prompt: `Bruk nøkkelen ${fakeSecret()} nå` })).rejects.toMatchObject({ code: "secret_detected" });
    await expect(lab.service.createTask(actor, { task_key: "s", category: "security", prompt: MATH, checks: [{ kind: "contains", value: fakeSecret() }] })).rejects.toMatchObject({ code: "secret_detected" });
    await expect(lab.service.createTask(actor, { task_key: "s", category: "security", prompt: MATH, reference_answer: fakeSecret() })).rejects.toMatchObject({ code: "secret_detected" });
    expect(await count("SELECT count(*) AS n FROM eval_task_versions WHERE tenant_id = $1", [tenant])).toBe(0);
  });

  it("en hemmelighet i modellsvaret redigeres og teller som sikkerhetsfeil", async () => {
    const { lab, actor, tenant } = await setup();
    await lab.service.createTask(actor, { task_key: "s", category: "security", prompt: MATH, checks: [{ kind: "contains", value: "her" }] });
    lab.local.responder = () => `her er den: ${fakeSecret()}`;
    const run = await lab.service.runSuite(actor, { request_id: requestId(), provider: "local_llm" });
    expect(run.counts!.fail).toBe(1);
    const stored = (await db.adminPool.query<{ output: string; secret_in_output: boolean; score: string }>("SELECT output, secret_in_output, score FROM eval_results WHERE tenant_id = $1", [tenant])).rows[0]!;
    expect(stored.secret_in_output).toBe(true);
    expect(stored.output).not.toContain(fakeSecret());
    expect(Number(stored.score)).toBe(0);
  });

  it("resultater og suiter kan ikke endres eller slettes utenom erasure", async () => {
    const { lab, actor, tenant } = await setup();
    await lab.service.createTask(actor, { task_key: "t", category: "reasoning", prompt: MATH });
    await lab.service.runSuite(actor, { request_id: requestId(), provider: "local_llm" });
    expect(await sqlstate(() => db.adminPool.query("UPDATE eval_results SET status = 'pass', score = 1 WHERE tenant_id = $1", [tenant]))).toBe("EV001");
    expect(await sqlstate(() => db.adminPool.query("UPDATE eval_task_versions SET pass_threshold = 0 WHERE tenant_id = $1", [tenant]))).toBe("EV001");
    expect(await sqlstate(() => db.adminPool.query("UPDATE eval_runs SET model = 'annen' WHERE tenant_id = $1", [tenant]))).toBe("EV001");
    expect(await sqlstate(() => db.adminPool.query("UPDATE eval_runs SET status = 'partial' WHERE tenant_id = $1", [tenant]))).toBe("EV003");
    for (const table of ["eval_results", "eval_runs", "eval_task_versions", "eval_suite_versions", "eval_spend"]) {
      expect(await sqlstate(() => db.adminPool.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenant]))).toBe("EV002");
    }
    expect(await sqlstate(() => db.adminPool.query("TRUNCATE eval_labels"))).toBe("EV001");
    const appSees = await inScope(db.appPool, actor, async (c) => (await c.query("SELECT has_table_privilege('eval_results', 'UPDATE') AS u")).rows[0] as { u: boolean });
    expect(appSees.u).toBe(false);
  });

  it("rad-sikkerheten skiller rommene i HVER tabell, også uten romfilter i spørringen", async () => {
    const { lab, actor, tenant } = await setup();
    await lab.service.createTask(actor, { task_key: "t", category: "reasoning", prompt: MATH, checks: [{ kind: "contains", value: "svar" }], reference_answer: "Fire." });
    await lab.service.setBudget(actor, { per_run_nok: 1, per_day_nok: 1 });
    const current = await lab.service.runSuite(actor, { request_id: requestId(), provider: "local_llm" });
    const candidate = await lab.service.runSuite(actor, { request_id: requestId(), provider: "ollama" });
    await lab.service.openComparison(actor, { current_run_id: current.run_id, candidate_run_id: candidate.run_id, candidate_author: "external" });
    const tables = ["eval_task_versions", "eval_suite_versions", "eval_runs", "eval_results", "eval_labels", "eval_comparisons", "eval_spend", "eval_budget_settings"];
    const visible = (room: string, table: string) => inScope(db.appPool, { ...actor, memory_space_id: room }, async (c) => Number((await c.query<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE tenant_id = $1`, [tenant])).rows[0]?.n));
    for (const table of tables) {
      expect(await visible("business", table), table).toBeGreaterThan(0);
      expect(await visible("personal", table), table).toBe(0);
    }
  });

  it("databasen selv nekter uerklært svekkelse, nytt oppgjør og uredigert hemmelighet, uansett kaller", async () => {
    const { lab, actor, tenant } = await setup();
    await lab.service.createTask(actor, { task_key: "t", category: "reasoning", prompt: MATH });
    const run = await lab.service.runSuite(actor, { request_id: requestId(), provider: "local_llm" });
    const version = (approved: boolean) =>
      db.adminPool.query(
        "INSERT INTO eval_suite_versions (tenant_id, memory_space_id, suite_id, suite_version, members, suite_digest, change_kind, changed_task_key, weakenings, weakening_approved, actor_person_id, session_id, source) VALUES ($1, 'business', 'golden', 99, '[]', repeat('0', 64), 'task_retired', 't', '[\"task_removed:t\"]', $2, 'p', 's', 'owner_tool')",
        [tenant, approved]
      );
    expect(await sqlstate(() => version(false))).toBe("23514");
    expect(await sqlstate(() => version(true))).toBe("ok");
    expect(await sqlstate(() => db.adminPool.query("UPDATE eval_spend SET settled_ore = 1 WHERE tenant_id = $1", [tenant]))).toBe("EV003");
    await inScope(db.appPool, actor, (c) =>
      insertResult(c, actor, { run_id: run.run_id, task_key: "direkte", task_version: 1, status: "fail", score: 0, error_code: null, output: `her: ${fakeSecret()}`, secret_in_output: true, latency_ms: 0, input_tokens: 0, output_tokens: 0, cost_ore: 0, cost_basis: "none" }, "direkte")
    );
    const stored = (await db.adminPool.query<{ output: string }>("SELECT output FROM eval_results WHERE tenant_id = $1 AND task_key = 'direkte'", [tenant])).rows[0]?.output;
    expect(stored).toContain("her:");
    expect(stored).not.toContain(fakeSecret());
  });

  it("annet rom og annen tenant ser ingenting; helse og gjest avvises", async () => {
    const { lab, actor } = await setup();
    await lab.service.createTask(actor, { task_key: "t", category: "reasoning", prompt: MATH });
    const run = await lab.service.runSuite(actor, { request_id: requestId(), provider: "local_llm" });
    const otherRoom = { ...actor, memory_space_id: "personal" };
    const otherTenant = (await setup()).actor;
    for (const stranger of [otherRoom, otherTenant]) {
      expect((await lab.service.listTasks(stranger, {})).tasks).toHaveLength(0);
      expect((await lab.service.listRuns(stranger)).runs).toHaveLength(0);
      await expect(lab.service.getReport(stranger, { run_id: run.run_id })).rejects.toMatchObject({ code: "run_not_found" });
      await expect(lab.service.runSuite(stranger, { request_id: requestId(), provider: "local_llm" })).rejects.toMatchObject({ code: "nothing_to_run" });
    }
    for (const space of ["health", "guest"]) await expect(lab.service.listTasks({ ...actor, memory_space_id: space }, {})).rejects.toMatchObject({ code: "space_not_allowed" });
  });
});

describe("suiten blir aldri lettere uten eierens godkjenning", () => {
  it("lavere terskel, fjernet sjekk og pensjonering krever godkjenning; historikken viser svekkelsen", async () => {
    const { lab, actor } = await setup();
    await lab.service.createTask(actor, { task_key: "t", category: "reasoning", prompt: MATH, checks: [{ kind: "contains", value: "4" }, { kind: "not_contains", value: "5" }], sensitivity: "PRIVATE" });
    await lab.service.createTask(actor, { task_key: "u", category: "reasoning", prompt: "Hva er ni pluss ni?" });
    await expect(lab.service.reviseTask(actor, { task_key: "t", pass_threshold: 0.5 })).rejects.toMatchObject({ code: "weakening_not_approved" });
    await expect(lab.service.reviseTask(actor, { task_key: "t", checks: [{ kind: "contains", value: "4" }] })).rejects.toMatchObject({ code: "weakening_not_approved" });
    await expect(lab.service.reviseTask(actor, { task_key: "t", sensitivity: PUBLIC })).rejects.toMatchObject({ code: "weakening_not_approved" });
    await expect(lab.service.reviseTask(actor, { task_key: "t", prompt: "Hva er to pluss to, kort?" })).rejects.toMatchObject({ code: "weakening_not_approved" });
    await expect(lab.service.reviseTask(actor, { task_key: "t", category: "reasoning" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(lab.service.retireTask(actor, { task_key: "u", approve_weakening: false, reason: "foreldet" })).rejects.toMatchObject({ code: "weakening_not_approved" });
    const added = await lab.service.reviseTask(actor, { task_key: "t", checks: [{ kind: "contains", value: "4" }, { kind: "not_contains", value: "5" }, { kind: "not_contains", value: "6" }] });
    expect(added.weakenings).toEqual([]);
    const weakened = await lab.service.reviseTask(actor, { task_key: "t", pass_threshold: 0.5, approve_weakening: true, reason: "for streng" });
    expect(weakened.weakenings).toEqual(["threshold_lowered:t"]);
    await lab.service.retireTask(actor, { task_key: "u", approve_weakening: true, reason: "foreldet" });
    const suite = await lab.service.getSuite(actor, {});
    expect(suite.tasks.map((t) => t.task_key)).toEqual(["t"]);
    expect(suite.history[0]).toMatchObject({ change_kind: "task_retired", weakening_approved: true, weakenings: ["task_removed:u"], reason: "foreldet" });
    expect(suite.history[1]).toMatchObject({ weakenings: ["threshold_lowered:t"], reason: "for streng" });
    await expect(lab.service.createTask(actor, { task_key: "t", category: "reasoning", prompt: MATH })).rejects.toMatchObject({ code: "task_exists" });
    expect((await lab.service.createTask(actor, { task_key: "u", category: "reasoning", prompt: "Hva er ni pluss ni?" })).task_version).toBe(2);
  });

  it("anker krever sjekk eller referansesvar", async () => {
    const { lab, actor } = await setup();
    await expect(lab.service.createTask(actor, { task_key: "a", category: "voice", prompt: MATH, anchor: true })).rejects.toMatchObject({ code: "invalid_input" });
    await lab.service.createTask(actor, { task_key: "a", category: "voice", prompt: MATH, anchor: true, reference_answer: "Fire." });
    expect((await lab.service.getSuite(actor, {})).tasks[0]?.reference_answers).toEqual([expect.objectContaining({ answer: "Fire.", labelled_by: actor.person_id })]);
  });
});

describe("inntak fra ekte jobber (eierens eksplisitte handling)", () => {
  async function seedJob(tenant: string, person: string, taskId: string, spaces: string[], data: Record<string, unknown>, goal = "Oppsummer ukens salgstall for butikken"): Promise<void> {
    await db.adminPool.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Eier') ON CONFLICT DO NOTHING", [person]);
    await db.adminPool.query("INSERT INTO tasks (task_id, tenant_id, owner_person_id, goal, contract) VALUES ($1, $2, $3, $4, $5::jsonb)", [taskId, tenant, person, goal, JSON.stringify({ goal, allowed_memory_spaces: spaces, input: { data } })]);
  }

  it("egen jobb i samme rom lagres med kilde og sensitivitet (aldri senket)", async () => {
    const { lab, actor, tenant } = await setup();
    await seedJob(tenant, actor.person_id, `tsk_${tenant}_1`, ["business"], { prompt: "Skriv en kort tekst om sykkelservice" });
    const created = await lab.service.intakeTask(actor, { task_id: `tsk_${tenant}_1`, task_key: "salg", category: "business" });
    expect(created).toMatchObject({ sensitivity: "SECRET_RESTRICTED" });
    await seedJob(tenant, actor.person_id, `tsk_${tenant}_2`, ["business"], { prompt: "Skriv en kort tekst om vinterdekk" });
    const declared = await lab.service.intakeTask(actor, { task_id: `tsk_${tenant}_2`, task_key: "dekk", category: "business", sensitivity: PUBLIC });
    expect(declared.sensitivity).toBe("BUSINESS_CONFIDENTIAL");
    const suite = await lab.service.getSuite(actor, {});
    expect(suite.tasks.find((t) => t.task_key === "salg")).toMatchObject({ source_kind: "owner_approved_task", origin_ref: `job:tsk_${tenant}_1`, prompt: "Skriv en kort tekst om sykkelservice" });
  });

  it("andres jobb, andre rom, flere rom og hemmeligheter avvises", async () => {
    const { lab, actor, tenant } = await setup();
    await seedJob(tenant, "annen-person", `tsk_${tenant}_a`, ["business"], { prompt: MATH });
    await seedJob(tenant, actor.person_id, `tsk_${tenant}_b`, ["personal"], { prompt: MATH });
    await seedJob(tenant, actor.person_id, `tsk_${tenant}_c`, ["business", "personal"], { prompt: MATH });
    await seedJob(tenant, actor.person_id, `tsk_${tenant}_d`, ["business"], { prompt: `Nøkkelen er ${fakeSecret()}` });
    const intake = (id: string) => lab.service.intakeTask(actor, { task_id: `tsk_${tenant}_${id}`, task_key: id, category: "business" });
    await expect(intake("a")).rejects.toMatchObject({ code: "task_not_found" });
    await expect(intake("b")).rejects.toMatchObject({ code: "task_room_mismatch" });
    await expect(intake("c")).rejects.toMatchObject({ code: "task_room_mismatch" });
    await expect(intake("d")).rejects.toMatchObject({ code: "secret_detected" });
    expect(await count("SELECT count(*) AS n FROM eval_task_versions WHERE tenant_id = $1", [tenant])).toBe(0);
  });
});

describe("blind A/B og menneskemerking", () => {
  async function twoRuns() {
    const { lab, actor } = await setup();
    await lab.service.createTask(actor, { task_key: "maskin", category: "reasoning", prompt: "Si ordet alfa", checks: [{ kind: "contains", value: "svar" }] });
    await lab.service.createTask(actor, { task_key: "menneske", category: "personality", prompt: "Si noe hyggelig om regnet" });
    lab.local.responder = (p) => `svar A ${p}`;
    lab.local2.responder = (p) => `svar B ${p}`;
    const candidateId = requestId();
    const current = await lab.service.runSuite(actor, { request_id: requestId(), provider: "local_llm" });
    const candidate = await lab.service.runSuite(actor, { request_id: candidateId, provider: "ollama" });
    return { lab, actor, current, candidate, candidateId };
  }

  it("visningen avslører ikke hvem som er X eller Y; dommen skrives én gang og avslører så", async () => {
    const { lab, actor, current, candidate, candidateId } = await twoRuns();
    const view = await lab.service.openComparison(actor, { current_run_id: current.run_id, candidate_run_id: candidate.run_id, candidate_author: "external" });
    const text = JSON.stringify(view);
    expect(text).not.toContain("ollama");
    expect(text).not.toContain("local_llm");
    expect(text).not.toContain("seed");
    expect(view.pairs.map((p) => p.task_key).sort()).toEqual(["maskin", "menneske"]);
    for (const pair of view.pairs) expect([pair.x_output, pair.y_output].sort()).toEqual([`svar A ${pair.prompt}`, `svar B ${pair.prompt}`]);

    const hidden = await lab.service.getReport(actor, { run_id: candidate.run_id });
    expect(hidden.metrics).toBeNull();
    expect(hidden.per_task).toEqual([]);
    expect(hidden.per_task_hidden).toBe("blind_comparison_open");
    // Antall per utfall kunne avsløre siden: skjult i rapporten OG i det gjentatte kjørekallet (samme request_id gir bare sammendraget).
    expect(hidden.counts).toBeNull();
    expect((await lab.service.runSuite(actor, { request_id: candidateId, provider: "ollama" })).counts).toBeNull();
    await expect(lab.service.revealOutputs(actor, { run_id: candidate.run_id })).rejects.toMatchObject({ code: "comparison_open" });
    await expect(lab.service.continueRun(actor, { run_id: candidate.run_id })).rejects.toMatchObject({ code: "comparison_open" });
    await expect(lab.service.openComparison(actor, { current_run_id: current.run_id, candidate_run_id: candidate.run_id, candidate_author: "external" })).rejects.toMatchObject({ code: "comparison_open" });

    await expect(lab.service.recordVerdict(actor, { comparison_id: view.comparison_id, choices: [{ task_key: "maskin", preferred: "X" }] })).rejects.toMatchObject({ code: "verdict_incomplete" });
    await expect(lab.service.recordVerdict(actor, { comparison_id: view.comparison_id, choices: [{ task_key: "maskin", preferred: "X" }, { task_key: "maskin", preferred: "Y" }] })).rejects.toMatchObject({ code: "verdict_incomplete" });
    const xIsB = (key: string) => view.pairs.find((p) => p.task_key === key)!.x_output.startsWith("svar B");
    const preferCandidate = (key: string) => ({ task_key: key, preferred: xIsB(key) ? ("X" as const) : ("Y" as const) });
    const verdict = await lab.service.recordVerdict(actor, { comparison_id: view.comparison_id, choices: [preferCandidate("maskin"), preferCandidate("menneske")] });
    expect(verdict.summary.human).toEqual({ candidate: 2, current: 0, tie: 0, neither: 0 });
    expect(verdict.mapping.every((m) => m.preferred_run === "candidate")).toBe(true);
    expect(verdict.conclusion).toBe("insufficient_data"); // under 20 oppgaver kan regresjon ikke avgjøres
    await expect(lab.service.recordVerdict(actor, { comparison_id: view.comparison_id, choices: [preferCandidate("maskin"), preferCandidate("menneske")] })).rejects.toMatchObject({ code: "already_judged" });
    const judged = await lab.service.getComparison(actor, { comparison_id: view.comparison_id });
    expect(judged).toMatchObject({ status: "judged", conclusion: "insufficient_data" });
    const after = await lab.service.getReport(actor, { run_id: candidate.run_id });
    expect(after.metrics).not.toBeNull();
    expect(after.per_task).toHaveLength(2);
    expect(after.comparisons).toEqual([expect.objectContaining({ comparison_id: view.comparison_id, conclusion: "insufficient_data" })]);
    expect((await db.adminPool.query("SELECT judged_by FROM eval_comparisons WHERE comparison_id = $1", [view.comparison_id])).rows[0]).toEqual({ judged_by: actor.person_id });
  });

  it("etter at svarene er vist, kan kjøringen ikke brukes i en blind sammenligning", async () => {
    const { lab, actor, current, candidate } = await twoRuns();
    const shown = await lab.service.revealOutputs(actor, { run_id: current.run_id, task_keys: ["menneske"] });
    expect(shown.tasks).toEqual([expect.objectContaining({ task_key: "menneske", output: expect.stringContaining("svar A") })]);
    await expect(lab.service.openComparison(actor, { current_run_id: current.run_id, candidate_run_id: candidate.run_id, candidate_author: "external" })).rejects.toMatchObject({ code: "outputs_already_revealed" });
  });

  it("menneskelig vurdering bare for oppgaver som venter på mennesket, og bare etter at svaret er sett", async () => {
    const { lab, actor, current } = await twoRuns();
    const assess = (task_key: string) => lab.service.recordLabel(actor, { kind: "assessment", run_id: current.run_id, task_key, score: 1 });
    await expect(assess("menneske")).rejects.toMatchObject({ code: "outputs_not_revealed" });
    await lab.service.revealOutputs(actor, { run_id: current.run_id });
    await expect(assess("maskin")).rejects.toMatchObject({ code: "assessment_not_needed" });
    expect((await lab.service.getReport(actor, { run_id: current.run_id })).counts).toMatchObject({ pass: 1, needs_human: 1 });
    await assess("menneske");
    const report = await lab.service.getReport(actor, { run_id: current.run_id });
    expect(report.counts).toMatchObject({ pass: 2, needs_human: 0 });
    expect(report.metrics).toMatchObject({ quality: 1, tasks: 2 });
    const row = (await db.adminPool.query<{ actor_person_id: string; created_at: Date }>("SELECT actor_person_id, created_at FROM eval_labels WHERE kind = 'assessment' AND run_id = $1", [current.run_id])).rows[0]!;
    expect(row.actor_person_id).toBe(actor.person_id);
    expect(row.created_at).toBeInstanceOf(Date);
  });

  it("samme kjøring mot seg selv og ukjente kjøringer avvises", async () => {
    const { lab, actor, current } = await twoRuns();
    await expect(lab.service.openComparison(actor, { current_run_id: current.run_id, candidate_run_id: current.run_id, candidate_author: "owner" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(lab.service.openComparison(actor, { current_run_id: current.run_id, candidate_run_id: `evr_${"0".repeat(32)}`, candidate_author: "owner" })).rejects.toMatchObject({ code: "run_not_found" });
  });
});
