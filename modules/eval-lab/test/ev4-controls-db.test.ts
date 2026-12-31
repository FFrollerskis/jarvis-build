/**
 * WP-EV4: kontrollene rundt selve modellkallet (mot ekte Postgres og ekte ModelGateway med spion-adaptere): hva gatewayen får, brems rett før sending, etterbehandling som feiler og kostnadsporten under samtidighet.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { InteractivePriorityGate, type CompleteInput, type GatewayOptions } from "@jarvis/model-gateway";
import { ProviderError } from "@jarvis/provider-adapters";
import { estimateCallOre, EvalLabService, type EvalActor, type EvalLabDeps, type EvalModelPort } from "../src/index.ts";
import { seedTenant, startEvalDb, type EvalDb } from "./support/db.ts";
import { actorFor, fakeSecret, makeLab, requestId, TEST_PRICING, type Lab } from "./support/harness.ts";

let db: EvalDb;
beforeAll(async () => {
  db = await startEvalDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

let counter = 0;
async function setup(overrides: Partial<EvalLabDeps> = {}, gatewayOptions: Partial<GatewayOptions> = {}): Promise<{ lab: Lab; actor: EvalActor; tenant: string }> {
  const tenant = `ev4-k${++counter}-${Date.now().toString(36)}`;
  await seedTenant(db.adminPool, tenant);
  return { lab: makeLab(db, overrides, [], gatewayOptions), actor: actorFor(tenant), tenant };
}

/** Tjenesten mot samme gateway, men med en port som kan se (og endre) det som sendes og svares. */
const through = (lab: Lab, complete: EvalModelPort["complete"]): EvalLabService => new EvalLabService({ pool: db.appPool, models: { providerOverview: () => lab.gateway.providerOverview(), complete }, pricing: TEST_PRICING });

const PUBLIC = "PUBLIC_OR_LOW_SENSITIVITY" as const;
const MATH = "Hva er to pluss to?";
const estimate = (): number => estimateCallOre(TEST_PRICING, "anthropic", "anthropic-model", MATH, 1024);
const count = async (sql: string, params: unknown[]): Promise<number> => Number((await db.adminPool.query<{ n: string }>(sql, params)).rows[0]?.n ?? 0);
const until = async (ready: () => Promise<boolean> | boolean): Promise<void> => {
  for (let i = 0; i < 500; i += 1) {
    if (await ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("ventet forgjeves");
};
const gate = (): { wait: Promise<void>; open: () => void } => {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
};

/** Én offentlig oppgave og et tak som rekker til nøyaktig ett anslag. */
async function onePublicTask(lab: Lab, actor: EvalActor, perDayOre = estimate() + 2): Promise<void> {
  await lab.service.createTask(actor, { task_key: "t", category: "reasoning", prompt: MATH, sensitivity: PUBLIC });
  await lab.service.setBudget(actor, { per_run_nok: 1000, per_day_nok: perDayOre / 100 });
}

describe("det gatewayen får fra laboratoriet", () => {
  it("pinnet modell, egen kallbøtte, brems-krok og strengeste nivå for alt som ikke er erklært offentlig", async () => {
    const { lab, actor } = await setup();
    const inputs: CompleteInput[] = [];
    const service = through(lab, (input) => {
      inputs.push(input);
      return lab.gateway.complete(input);
    });
    await service.createTask(actor, { task_key: "a-offentlig", category: "reasoning", prompt: MATH, sensitivity: PUBLIC });
    await service.createTask(actor, { task_key: "b-privat", category: "reasoning", prompt: "Hva er tre pluss tre?", sensitivity: "PRIVATE" });
    await service.setBudget(actor, { per_run_nok: 100, per_day_nok: 1000 });
    await service.runSuite(actor, { request_id: requestId(), provider: "local_llm" });
    await service.runSuite(actor, { request_id: requestId(), provider: "anthropic" });
    const common = { pin_model: true, rate_bucket: "eval", purpose: "BACKGROUND", before_dispatch: expect.any(Function) };
    expect(inputs).toEqual([
      expect.objectContaining({ ...common, provider: "local_llm", sensitivity: PUBLIC, paid_models_allowed: false }),
      expect.objectContaining({ ...common, provider: "local_llm", sensitivity: "SECRET_RESTRICTED", paid_models_allowed: false }),
      expect.objectContaining({ ...common, provider: "anthropic", sensitivity: PUBLIC, paid_models_allowed: true })
    ]);
  });

  it("laboratoriet kan aldri bruke opp chattens kvote: egen delgrense på halvparten", async () => {
    const { lab, actor, tenant } = await setup({}, { maxCallsPerMinute: 4 });
    for (const key of ["a", "b", "c"]) await lab.service.createTask(actor, { task_key: key, category: "reasoning", prompt: `Si ordet ${key} nå` });
    expect(await lab.service.runSuite(actor, { request_id: requestId(), provider: "local_llm" })).toMatchObject({ status: "partial", stop_reason: "rate_limited", tasks_done: 2 });
    await expect(lab.gateway.complete({ tenant_id: tenant, purpose: "CHAT", provider: "local_llm", request: { messages: [{ role: "user", content: "hei" }] } })).resolves.toBeDefined();
  });
});

describe("brems og frys rett før sending", () => {
  it("brems satt mens kallet venter bak chat: ingenting sendes, reservasjonen frigis og bunken stopper", async () => {
    let brake = false;
    const { lab, actor, tenant } = await setup({ braked: async () => brake }, { priorityGate: new InteractivePriorityGate({ maxWaitMs: 30_000, quietMs: 50 }) });
    await onePublicTask(lab, actor);
    const chatHeld = gate();
    const answer = lab.local.complete.bind(lab.local);
    lab.local.complete = async (request) => {
      await chatHeld.wait;
      return answer(request);
    };
    const chat = lab.gateway.complete({ tenant_id: tenant, purpose: "CHAT", provider: "local_llm", request: { messages: [{ role: "user", content: "hei" }] } });
    const run = lab.service.runSuite(actor, { request_id: requestId(), provider: "anthropic" });
    await until(async () => (await count("SELECT count(*) AS n FROM eval_spend WHERE tenant_id = $1", [tenant])) === 1);
    brake = true;
    chatHeld.open();
    await chat;
    expect(await run).toMatchObject({ status: "partial", stop_reason: "brake_active", tasks_done: 0 });
    expect(lab.cloud.calls).toHaveLength(0);
    expect((await lab.service.getBudget(actor)).spent_today_nok).toBe(0);
  });

  it("brems mellom to forsøk etter at noe er sendt: ukjent utfall, hele anslaget regnes brukt, uten resultat, og bunken stopper", async () => {
    let reads = 0;
    // Lesing 1: før oppgaven. 2: før første forsøk. 3: før nytt forsøk (bare denne er satt; bunken skal likevel stoppe).
    const { lab, actor } = await setup({ braked: async () => ++reads === 3 });
    await onePublicTask(lab, actor, 1_000_000);
    await lab.service.createTask(actor, { task_key: "u", category: "reasoning", prompt: MATH, sensitivity: PUBLIC });
    lab.cloud.failure = new ProviderError("anthropic", "server", "midlertidig feil");
    const run = await lab.service.runSuite(actor, { request_id: requestId(), provider: "anthropic" });
    expect(lab.cloud.calls).toHaveLength(1);
    expect(run).toMatchObject({ status: "partial", stop_reason: "brake_active", tasks_done: 0, cost_ore: estimate() });
  });
});

describe("etterbehandlingen av et betalt svar", () => {
  it.each([
    ["en unntaksfeil", (result: object) => ({ ...result, usage: undefined as never }), "TypeError"],
    ["en kastet verdi som ikke er en Error (innholdet logges ikke)", (result: object) => Object.defineProperty({ ...result }, "usage", { get: () => { throw "innhold-som-ikke-skal-logges"; } }), "unknown"]
  ] as const)("%s blir et feilresultat med hele anslaget, aldri en hengende reservasjon, og logges bare med feilens navn", async (_name, broken, loggedName) => {
    const { lab, actor, tenant } = await setup();
    await onePublicTask(lab, actor, 1_000_000);
    const service = through(lab, async (input) => broken(await lab.gateway.complete(input)) as Awaited<ReturnType<typeof lab.gateway.complete>>);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let run: Awaited<ReturnType<typeof service.runSuite>>;
    let lines: string[];
    try {
      run = await service.runSuite(actor, { request_id: requestId(), provider: "anthropic" });
      lines = logged.mock.calls.map((call) => call.map(String).join(" ")).filter((line) => line.includes("eval_task"));
    } finally {
      logged.mockRestore();
    }
    // Nøyaktig én linje: ingen melding, ledetekst eller svar.
    expect(lines).toEqual([JSON.stringify({ msg: "eval_task_evaluation_failed", error: loggedName })]);
    expect(run).toMatchObject({ status: "completed", cost_ore: estimate() });
    expect(run.counts!.error).toBe(1);
    expect((await db.adminPool.query("SELECT settled_ore FROM eval_spend WHERE tenant_id = $1", [tenant])).rows).toEqual([{ settled_ore: estimate() }]);
    expect((await service.getReport(actor, { run_id: run.run_id })).per_task).toEqual([expect.objectContaining({ error_code: "evaluation_failed", cost_basis: "estimate" })]);
  });
});

describe("kostnadsporten", () => {
  it("parallelle kjøringer kan ikke begge bruke den samme plassen i døgntaket", async () => {
    const { lab, actor } = await setup();
    await onePublicTask(lab, actor);
    await db.adminPool.query("CREATE OR REPLACE FUNCTION ev4_test_slow() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN PERFORM pg_sleep(0.3); RETURN NEW; END'");
    await db.adminPool.query("CREATE TRIGGER ev4_test_slow BEFORE INSERT ON eval_spend FOR EACH ROW EXECUTE FUNCTION ev4_test_slow()");
    try {
      const runs = await Promise.all(Array.from({ length: 4 }, () => lab.service.runSuite(actor, { request_id: requestId(), provider: "anthropic" })));
      expect(lab.cloud.calls).toHaveLength(1);
      expect(runs.filter((r) => r.stop_reason === "budget_day")).toHaveLength(3);
    } finally {
      await db.adminPool.query("DROP TRIGGER ev4_test_slow ON eval_spend");
    }
  });

  it("døgntaket er felles for alle rom: samtidige kjøringer i to rom kan ikke begge bruke den samme plassen", async () => {
    const { lab, actor, tenant } = await setup();
    const home = actorFor(tenant, "personal");
    await onePublicTask(lab, actor);
    await lab.service.createTask(home, { task_key: "t", category: "reasoning", prompt: MATH, sensitivity: PUBLIC });
    await db.adminPool.query("CREATE OR REPLACE FUNCTION ev4_test_slow() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN PERFORM pg_sleep(0.3); RETURN NEW; END'");
    await db.adminPool.query("CREATE TRIGGER ev4_test_slow BEFORE INSERT ON eval_spend FOR EACH ROW EXECUTE FUNCTION ev4_test_slow()");
    try {
      const runs = await Promise.all([actor, home].map((who) => lab.service.runSuite(who, { request_id: requestId(), provider: "anthropic" })));
      expect(lab.cloud.calls).toHaveLength(1);
      expect(runs.filter((r) => r.stop_reason === "budget_day")).toHaveLength(1);
    } finally {
      await db.adminPool.query("DROP TRIGGER ev4_test_slow ON eval_spend");
    }
  });

  it("en reservasjon uten oppgjør (kall som pågår) teller i døgntaket", async () => {
    const { lab, actor } = await setup();
    await onePublicTask(lab, actor);
    const held = gate();
    let started = false;
    const answer = lab.cloud.complete.bind(lab.cloud);
    lab.cloud.complete = async (request) => {
      started = true;
      await held.wait;
      return answer(request);
    };
    const first = lab.service.runSuite(actor, { request_id: requestId(), provider: "anthropic" });
    await until(() => started);
    expect(await lab.service.runSuite(actor, { request_id: requestId(), provider: "anthropic" })).toMatchObject({ status: "partial", stop_reason: "budget_day" });
    held.open();
    await first;
    expect(lab.cloud.calls).toHaveLength(1);
  });

  it("døgnet er Europe/Oslo, ikke UTC", async () => {
    let at = new Date("2026-06-30T21:30:00Z"); // 23.30 den 30. i Oslo
    const { lab, actor } = await setup({ clock: () => at });
    await onePublicTask(lab, actor);
    const run = (): Promise<{ status: string; stop_reason: string | null }> => lab.service.runSuite(actor, { request_id: requestId(), provider: "anthropic" });
    expect(await run()).toMatchObject({ status: "completed" });
    at = new Date("2026-06-30T22:30:00Z"); // 00.30 den 1. i Oslo (samme UTC-døgn): nytt døgn
    expect(await run()).toMatchObject({ status: "completed" });
    at = new Date("2026-07-01T21:00:00Z"); // 23.00 den 1. i Oslo (neste UTC-døgn): samme døgn
    expect(await run()).toMatchObject({ status: "partial", stop_reason: "budget_day" });
    expect(lab.cloud.calls).toHaveLength(2);
  });
});

describe("det som lagres og vises", () => {
  it("utfall for oppgaver med svar vises først når eieren har valgt å se svarene", async () => {
    const { lab, actor } = await setup();
    await lab.service.createTask(actor, { task_key: "t", category: "reasoning", prompt: MATH, checks: [{ kind: "contains", value: "svar" }] });
    const run = await lab.service.runSuite(actor, { request_id: requestId(), provider: "local_llm" });
    expect(await lab.service.getReport(actor, { run_id: run.run_id })).toMatchObject({ per_task: [], per_task_hidden: "until_outputs_revealed" });
    await lab.service.revealOutputs(actor, { run_id: run.run_id });
    expect((await lab.service.getReport(actor, { run_id: run.run_id })).per_task).toHaveLength(1);
  });

  it("en hemmelighet som request_id lagres aldri", async () => {
    const { lab, actor, tenant } = await setup();
    await lab.service.createTask(actor, { task_key: "t", category: "reasoning", prompt: MATH });
    await expect(lab.service.runSuite(actor, { request_id: fakeSecret(), provider: "local_llm" })).rejects.toMatchObject({ code: "secret_detected" });
    expect(await count("SELECT count(*) AS n FROM eval_runs WHERE tenant_id = $1", [tenant])).toBe(0);
    expect(lab.local.calls).toHaveLength(0);
  });
});
