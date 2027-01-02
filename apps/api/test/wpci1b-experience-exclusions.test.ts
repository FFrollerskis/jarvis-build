import { randomUUID } from "node:crypto";
import { experienceIdFor, listExperiences, runExperienceProjection, type ContentVerdicts, type ExperiencePorts } from "@jarvis/learning";
import type { ModelGateway, ToolExecutor } from "@jarvis/model-gateway";
import type { ToolCallRequest, ToolResultMessage } from "@jarvis/provider-adapters";
import { InProcessWorker, PgTaskQueue } from "@jarvis/tasks";
import { SURFACE_TOOL_GRANTS, curatedReadOnlyMeshTools, type MeshToolMapping } from "@jarvis/tool-gateway";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appendCorrection, freshTenant, insertTask, insertToolExecution, startCiDb, type CiDb } from "../../../modules/learning/test/support/ci-db.ts";
import { TasksDelegateTransport } from "../src/chat-jobs.ts";
import { executiveHandler, type ExecutiveHandlerOptions } from "../src/executive.ts";
import { createExperiencePorts, experienceRetentionWindows, jobContentRestrictedOf } from "../src/experience-ledger-wiring.ts";
import { buildExperienceSurface } from "../src/owner-ui/surfaces/experience.ts";

/**
 * WP-CI1b: det eierskjermen lover om hva registeret utelater, mot den ekte prosjektoren og de ekte portene fra apps/api (klassifiseringen av jobber og verktøy). Teksten og atferden endres sammen.
 */
const SCREEN_TEXT =
  "Gjenkjente helseopplysninger, økonomiverktøy (også jobber som har fått tilgang til dem), strengt fortrolig innhold som systemet gjenkjenner, og gjesterom utelates. Andre jobber som bare nevner penger (f.eks. budsjett eller faktura) kan være med, kun som referanser uten tekst.";

let db: CiDb;
beforeAll(async () => {
  db = await startCiDb("ci1bexcl");
}, 240_000);
afterAll(async () => {
  await db?.stop();
}, 120_000);

const project = (tenant: string) =>
  runExperienceProjection({ pool: db.app, tenantId: tenant, ports: createExperiencePorts({ get: () => undefined }), windows: experienceRetentionWindows({}) });

/** Lagrede erfaringer som «oppgave kilde», sortert. */
const storedOf = async (tenant: string): Promise<string[]> =>
  ((await db.admin.query("SELECT task_id, source_id FROM ci_experiences WHERE tenant_id = $1", [tenant])).rows as Array<{ task_id: string | null; source_id: string }>)
    .map((row) => `${row.task_id ?? "-"} ${row.source_id}`)
    .sort();
const both = (...jobs: string[]): string[] => jobs.flatMap((id) => [`${id} tasks`, `${id} tool_executions`]).sort();

/** Kontrakten den EKTE delegeringstransporten bygger for en tur (kun `submit` og antall aktive jobber er falske). */
async function delegatedContract(tenant: string, person: string, context: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  let captured: Record<string, unknown> | undefined;
  const transport = new TasksDelegateTransport(
    { submit: async (_identity: unknown, contract: Record<string, unknown>) => { captured = contract; return { ok: true, value: { task_id: contract["task_id"] } }; } } as never,
    { activeCount: async () => 0 } as never
  );
  await transport.invoke("delegate_background_task", { title: "Lag en oversikt", prompt: "Lag en oversikt over det vi snakket om" }, "", {
    identity: { tenant_id: tenant, person_id: person, session_id: "s-1", memory_space_id: "personal", channel: "web" },
    ...context
  } as never);
  return captured!;
}

const setResult = (taskId: string, result: Record<string, unknown>) => db.admin.query("UPDATE tasks SET result = $2::jsonb WHERE task_id = $1", [taskId, JSON.stringify(result)]);
const finish = (taskId: string, result: Record<string, unknown>) =>
  db.admin.query("UPDATE tasks SET status = 'completed', finished_at = now(), result = $2::jsonb WHERE task_id = $1", [taskId, JSON.stringify(result)]);

interface JobOpts {
  context?: Record<string, unknown>;
  status?: string;
  result?: Record<string, unknown>;
  taskId?: string;
  key?: string;
  edit?: (contract: Record<string, unknown>) => void;
}

/** En delegert jobb (kontrakten fra den ekte transporten, eventuelt endret). */
async function delegatedJob(tenant: string, person: string, opts: JobOpts = {}): Promise<string> {
  const contract = await delegatedContract(tenant, person, opts.context);
  opts.edit?.(contract);
  const taskId = await insertTask(db.admin, { tenant, person, contract, ...(opts.status === undefined ? {} : { status: opts.status }), ...(opts.taskId === undefined ? {} : { taskId: opts.taskId }) });
  if (opts.result !== undefined) await setResult(taskId, opts.result);
  return taskId;
}

/** En delegert jobb med ett verktøykall (`notes.list` er ukjent for gatewayen her: det er jobbens merke som teller). */
async function jobWithCall(tenant: string, person: string, opts: JobOpts = {}): Promise<string> {
  const taskId = await delegatedJob(tenant, person, opts);
  await insertToolExecution(db.admin, { tenant, person, tool: "notes", action: "list", taskId, ...(opts.key === undefined ? {} : { key: opts.key }) });
  return taskId;
}

const withoutTools = (contract: Record<string, unknown>): void => {
  (contract["input"] as { data: Record<string, unknown> }).data["tools"] = false;
  contract["allowed_tools"] = [];
};

describe("jobber systemet selv merker begrenset fanges ikke, og heller ikke kallene under dem", () => {
  it("bestilt fra en låst tur, fra en tur med merkede eller uferdige rader, eller med begrenset resultat", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const locked = await delegatedContract(tenant, person, { restrictedOrigin: true });
    const marked = await delegatedContract(tenant, person, { historyOrigin: "marked" });
    // Merkene settes av den ekte transporten (samme nøkler registeret leser).
    expect((locked["input"] as { data: Record<string, unknown> }).data).toMatchObject({ restricted_origin: true, tools: true });
    expect((marked["input"] as { data: Record<string, unknown> }).data).toMatchObject({ history_origin: "marked" });
    const excluded = [
      await jobWithCall(tenant, person, { context: { restrictedOrigin: true } }),
      await jobWithCall(tenant, person, { context: { historyOrigin: "marked" } }),
      await jobWithCall(tenant, person, { context: { historyOrigin: "unsettled" } }),
      await jobWithCall(tenant, person, { result: { text: "x", restricted: true } }),
      await jobWithCall(tenant, person, { result: { text: "x", restricted: "true" } })
    ];
    const captured = [await jobWithCall(tenant, person), await jobWithCall(tenant, person, { result: { text: "x", restricted: false } })];

    const report = await project(tenant);
    expect(await storedOf(tenant)).toEqual(both(...captured));
    expect(report).toMatchObject({ captured: 4, excluded_restricted: excluded.length * 2, withdrawn: 0 });
  });

  it("merket settes når jobben er ferdig: kallene under en jobb med verktøy venter til da", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const restricted = await jobWithCall(tenant, person, { status: "running" });
    const plain = await jobWithCall(tenant, person, { status: "running" });
    const paused = await jobWithCall(tenant, person, { status: "paused" });
    await project(tenant);
    expect(await storedOf(tenant)).toEqual([]);

    await finish(restricted, { text: "x", restricted: true });
    await finish(plain, { text: "x" });
    await project(tenant);
    // Den pausede jobben er fortsatt uavsluttet: kallet venter, og fanges når jobben er avsluttet (ingenting går tapt).
    expect(await storedOf(tenant)).toEqual(both(plain));
    await finish(paused, { text: "x" });
    await project(tenant);
    expect(await storedOf(tenant)).toEqual(both(plain, paused));
  });

  it("erfaringer som alt er lagret trekkes tilbake når merket kommer, med korreksjonene som peker på dem", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const callKey = `idem-${randomUUID()}`;
    const late = await jobWithCall(tenant, person, { key: callKey });
    const lockedLater = await jobWithCall(tenant, person);
    // En jobb-id med mellomrom har ingen scope-id i registeret: den finnes igjen på kildemerket.
    const spaced = await jobWithCall(tenant, person, { taskId: `jobb uten scope-id ${randomUUID()}` });
    const kept = await jobWithCall(tenant, person);
    await project(tenant);
    expect(await storedOf(tenant)).toHaveLength(8);
    const correct = (ref: { kind: string; id: string }) => appendCorrection(db.app, { tenant, person, experienceRef: ref });
    await correct({ kind: "experience", id: experienceIdFor(tenant, "tool_executions", callKey) });
    await correct({ kind: "tool_execution", id: callKey });
    await correct({ kind: "task", id: late });
    await correct({ kind: "experience", id: experienceIdFor(tenant, "tasks", kept) });
    await project(tenant);
    const deltas = async () => (await db.admin.query("SELECT prior_ref FROM ci_session_deltas WHERE tenant_id = $1", [tenant])).rows.map((r) => String(r.prior_ref));
    expect(await deltas()).toHaveLength(4);

    // En ny utførelse av samme kall kan mangle jobben i kilden: erfaringen finnes igjen på jobb-id-en den har.
    await db.admin.query("UPDATE tool_executions SET task_id = NULL WHERE tenant_id = $1 AND idempotency_key = $2", [tenant, callKey]);
    await finish(late, { text: "x", restricted: true });
    await finish(spaced, { text: "x", restricted: true });
    await db.admin.query("UPDATE tasks SET contract = jsonb_set(contract, '{input,data,restricted_origin}', 'true') WHERE task_id = $1", [lockedLater]);
    const report = await project(tenant);

    expect(report.withdrawn).toBe(6);
    expect(await storedOf(tenant)).toEqual(both(kept));
    expect(await deltas()).toEqual([`experience:${experienceIdFor(tenant, "tasks", kept)}`]);
    const marks = (await db.admin.query("SELECT disposition, count(*)::int AS n FROM ci_capture_marks WHERE tenant_id = $1 AND source_id <> 'events' GROUP BY disposition", [tenant])).rows;
    expect(marks.sort((a, b) => String(a.disposition).localeCompare(String(b.disposition)))).toEqual([{ disposition: "captured", n: 2 }, { disposition: "excluded_restricted", n: 6 }]);
    const audit = (await db.admin.query("SELECT payload FROM audit_events WHERE tenant_id = $1 AND type = 'ci.projection' ORDER BY audit_id DESC LIMIT 1", [tenant])).rows[0];
    expect(audit.payload).toMatchObject({ withdrawn: 6 });
    // Neste runde fanger dem ikke igjen.
    await project(tenant);
    expect(await storedOf(tenant)).toEqual(both(kept));
  });
});

const HEALTH = "Timen hos fastlegen er flyttet til torsdag";
const MONEY = "Saldoen på kontoene kunne ikke hentes";
const setContent = (taskId: string, status: string, result: Record<string, unknown> | null, lastError: string | null = null) =>
  db.admin.query("UPDATE tasks SET status = $2, finished_at = CASE WHEN $2 IN ('completed', 'failed', 'cancelled') THEN now() END, result = $3::jsonb, last_error = $4 WHERE task_id = $1", [
    taskId, status, result === null ? null : JSON.stringify(result), lastError
  ]);
/** Alt registeret har skrevet for tenanten, som tekst. */
const written = async (tenant: string): Promise<string> =>
  (
    await db.admin.query(
      `SELECT to_jsonb(e)::text AS j FROM ci_experiences e WHERE tenant_id = $1
       UNION ALL SELECT to_jsonb(m)::text FROM ci_capture_marks m WHERE tenant_id = $1
       UNION ALL SELECT payload::text FROM audit_events WHERE tenant_id = $1 AND type = 'ci.projection'`,
      [tenant]
    )
  ).rows.map((row) => String(row.j)).join("\n");

describe("svar eller feil med strengt fortrolig innhold utelates, også uten merke (teksten klassifiseres kun i minnet)", () => {
  it("bare i svaret, bare i feilen eller i kodejobbens beskrivelse: jobben og kallene under den fanges ikke, og ingen tekst skrives", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const answer = await jobWithCall(tenant, person);
    await setContent(answer, "completed", { text: HEALTH });
    const error = await jobWithCall(tenant, person);
    await setContent(error, "failed", null, MONEY);
    const coding = await jobWithCall(tenant, person);
    await setContent(coding, "completed", { branch: "jarvis/oppgave", description: MONEY, tests: "passed" });
    const plain = await jobWithCall(tenant, person);
    await setContent(plain, "completed", { text: "Oversikten er klar", description: "Ryddet i notatene" });
    const budget = await jobWithCall(tenant, person);
    await setContent(budget, "completed", { text: "Budsjettet er laget" });

    const report = await project(tenant);
    expect(await storedOf(tenant)).toEqual(both(plain, budget));
    expect(report).toMatchObject({ captured: 4, excluded_restricted: 6, withdrawn: 0 });
    expect(await written(tenant)).not.toMatch(/fastlege|saldo|Oversikten|Budsjettet/i);
  });

  it("kan teksten ikke klassifiseres, regnes jobben som begrenset", () => {
    const unreadable = { get text(): string { throw new Error("ulesbar"); } };
    expect(jobContentRestrictedOf({ result: unreadable, last_error: null })).toBe(true);
    expect(jobContentRestrictedOf({ result: null, last_error: null })).toBe(false);
    expect(jobContentRestrictedOf({ result: { text: "Oversikten er klar" }, last_error: "verktøyløkka stoppet" })).toBe(false);
  });

  it("lagrede erfaringer trekkes tilbake når svaret eller feilen får slikt innhold, uansett hvordan de peker på jobben; uendret tekst klassifiseres ikke på nytt", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    // Uten verktøyløkke fanges kallene mens jobben kjører; svaret finnes først etterpå. Her mangler kilden jobben etter en ny utførelse: kun erfaringens jobb-id peker på den.
    const rearmedKey = `idem-${randomUUID()}`;
    const rearmed = await jobWithCall(tenant, person, { edit: withoutTools, key: rearmedKey });
    await setContent(rearmed, "running", null);
    // Jobb-id uten scope-form: erfaringen har ingen jobb-id. Én finnes kun på jobbens egen erfaring, én kun på kallet.
    const spaced = await delegatedJob(tenant, person, { taskId: `jobb uten scope-id ${randomUUID()}` });
    const spacedRunning = await jobWithCall(tenant, person, { edit: withoutTools, taskId: `enda en uten scope-id ${randomUUID()}` });
    await setContent(spacedRunning, "running", null);
    // Avsluttede jobber der bare svaret, eller bare feilen, endres etter at teksten er vurdert.
    const answered = await delegatedJob(tenant, person);
    const errored = await delegatedJob(tenant, person);
    const quiet = await jobWithCall(tenant, person);

    const ports = createExperiencePorts({ get: () => undefined });
    let classified = 0;
    const counting: ExperiencePorts = { ...ports, jobContentRestricted: (job) => { classified += 1; return ports.jobContentRestricted(job); } };
    const contentVerdicts: ContentVerdicts = new Map();
    const round = () => runExperienceProjection({ pool: db.app, tenantId: tenant, ports: counting, windows: experienceRetentionWindows({}), contentVerdicts });

    await round();
    await db.admin.query("UPDATE tool_executions SET task_id = NULL WHERE tenant_id = $1 AND idempotency_key = $2", [tenant, rearmedKey]);
    expect(await storedOf(tenant)).toEqual([`${rearmed} tool_executions`, "- tasks", "- tool_executions", `${answered} tasks`, `${errored} tasks`, ...both(quiet)].sort());
    await round();
    classified = 0;
    await round();
    expect(classified).toBe(0);

    await setContent(rearmed, "completed", { text: HEALTH });
    await setContent(spaced, "completed", { text: "x" }, MONEY);
    await setContent(spacedRunning, "running", null, MONEY);
    await db.admin.query("UPDATE tasks SET result = $2::jsonb WHERE task_id = $1", [answered, JSON.stringify({ text: HEALTH })]);
    await db.admin.query("UPDATE tasks SET last_error = $2 WHERE task_id = $1", [errored, MONEY]);
    const report = await round();
    expect(report.withdrawn).toBe(5);
    expect(await storedOf(tenant)).toEqual(both(quiet));
    await round();
    expect(await storedOf(tenant)).toEqual(both(quiet));
  });
});

const checkpointAndStatus = async (taskId: string): Promise<{ status: string; checkpoint: unknown; result: Record<string, unknown> | null }> =>
  (await db.admin.query("SELECT status, checkpoint, result FROM tasks WHERE task_id = $1", [taskId])).rows[0];

/** En jobb i kø, med ett kall under seg. Uten svar og feil: kun det kjøringen selv setter. */
async function queuedJob(tenant: string, person: string, edit?: (contract: Record<string, unknown>) => void): Promise<string> {
  const taskId = await jobWithCall(tenant, person, edit === undefined ? {} : { edit });
  await db.admin.query("UPDATE tasks SET status = 'created', finished_at = NULL, result = NULL, last_error = NULL WHERE task_id = $1", [taskId]);
  return taskId;
}

const toolCall = (toolName: string): ToolCallRequest => ({ tool_call_id: "c-1", tool_name: toolName, arguments: {}, provider: "ollama", model: "lokal" });
const toolAnswer = (call: ToolCallRequest, sensitivity: "normal" | "special"): ToolResultMessage => ({
  tool_call_id: call.tool_call_id, tool_name: call.tool_name, execution_id: "x-1", success: true, at: new Date(0).toISOString(), source: "memory.search",
  output: [{ space: "personal", sensitivity, subject: "Emne", content: "Notat uten tema" }]
});

interface Run {
  /** Merket på minnetreffet verktøyet gir: `special` kan skyen ikke få, så jobben har lest strengt innhold. */
  hit: "normal" | "special";
  after?: () => Promise<void>;
  tool?: MeshToolMapping;
  options?: Partial<ExecutiveHandlerOptions>;
  onInput?: (input: Record<string, unknown>) => void;
}

/** Én runde i den ekte workeren og executive-handleren, med en modell som gjør ett verktøykall og så kjører `after`. */
async function runJob(run: Run): Promise<void> {
  const tool = run.tool ?? curatedReadOnlyMeshTools().find((mapping) => mapping.def.name === "search_my_memory")!;
  const gateway = {
    completeWithTools: async (input: { tenant_id: string; task_id: string }, loop: { executor: ToolExecutor }) => {
      run.onInput?.(input as unknown as Record<string, unknown>);
      await loop.executor.execute(toolCall(tool.def.name), { tenant_id: input.tenant_id, task_id: input.task_id, idempotency_key: "k-1" });
      await run.after?.();
      return { text: "Ferdig.", provider: "ollama", model: "lokal", usage: { input_tokens: 1, output_tokens: 1 } };
    }
  } as unknown as ModelGateway;
  const worker = new InProcessWorker(new PgTaskQueue(db.app));
  worker.register("executive", executiveHandler({ gateway, tools: { all: [tool], executorFor: () => ({ execute: async (call) => toolAnswer(call, run.hit) }) }, ...run.options }));
  expect(await worker.tick()).not.toBeNull();
}

const stop = async (): Promise<void> => {
  throw new Error("verktøyløkka stoppet");
};

describe("en jobb som har lest strengt innhold er merket også når den feiler, avbrytes eller forsøkes på nytt", () => {
  it("merket ligger på jobbraden før neste modellsteg og blir stående; jobben og kallene under den utelates", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const queue = new PgTaskQueue(db.app);

    const failed = await queuedJob(tenant, person);
    const atNextStep: unknown[] = [];
    await runJob({ hit: "special", after: async () => { atNextStep.push((await checkpointAndStatus(failed)).checkpoint); await stop(); } });
    expect(atNextStep).toEqual([{ restricted: true }]);
    expect(await checkpointAndStatus(failed)).toEqual({ status: "failed", checkpoint: { restricted: true }, result: null });

    const cancelled = await queuedJob(tenant, person);
    await runJob({ hit: "special", after: async () => { await queue.requestCancel(tenant, cancelled); } });
    expect(await checkpointAndStatus(cancelled)).toEqual({ status: "cancelled", checkpoint: { restricted: true }, result: null });

    const retried = await queuedJob(tenant, person, (contract) => { contract["retry_policy"] = { max_attempts: 2, backoff_seconds: 0 }; });
    await runJob({ hit: "special", after: stop });
    await runJob({ hit: "normal" });
    const second = await checkpointAndStatus(retried);
    expect(second).toMatchObject({ status: "completed", checkpoint: { restricted: true } });
    expect(second.result).not.toHaveProperty("restricted");

    const answered = await queuedJob(tenant, person);
    await runJob({ hit: "special" });
    expect(await checkpointAndStatus(answered)).toMatchObject({ status: "completed", checkpoint: { restricted: true }, result: { restricted: true } });

    // Uten strengt innhold merkes ingenting, og en feilet jobb fanges som før.
    const control = await queuedJob(tenant, person);
    await runJob({ hit: "normal", after: stop });
    expect(await checkpointAndStatus(control)).toEqual({ status: "failed", checkpoint: null, result: null });

    const report = await project(tenant);
    expect(await storedOf(tenant)).toEqual(both(control));
    expect(report).toMatchObject({ captured: 2, excluded_restricted: 8 });
  });

  it("kan merket ikke lagres, feiler verktøykallet: modellen får ikke resultatet, og jobben feiler", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const taskId = await queuedJob(tenant, person);
    await db.admin.query("CREATE FUNCTION refuse_checkpoint() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.checkpoint IS DISTINCT FROM OLD.checkpoint THEN RAISE EXCEPTION 'checkpoint refused'; END IF; RETURN NEW; END $$");
    let modelGotResult = false;
    try {
      await db.admin.query("CREATE TRIGGER refuse_checkpoint BEFORE UPDATE ON tasks FOR EACH ROW EXECUTE FUNCTION refuse_checkpoint()");
      await runJob({ hit: "special", after: async () => { modelGotResult = true; } });
    } finally {
      await db.admin.query("DROP TRIGGER IF EXISTS refuse_checkpoint ON tasks");
      await db.admin.query("DROP FUNCTION refuse_checkpoint()");
    }
    expect(modelGotResult).toBe(false);
    expect(await checkpointAndStatus(taskId)).toEqual({ status: "failed", checkpoint: null, result: null });
    const { rows } = await db.admin.query("SELECT last_error FROM tasks WHERE task_id = $1", [taskId]);
    expect(rows[0].last_error).toContain("checkpoint refused");
  });

  it("også på skyruten: et strengt verktøylag (økonomi, om bakgrunnsjobber noen gang får det) merker jobben før den feiler", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const grants = SURFACE_TOOL_GRANTS.background as unknown as Array<{ tool_id: string; action: string }>;
    grants.push({ tool_id: "finance", action: "list_invoices" });
    try {
      const taskId = await queuedJob(tenant, person, (contract) => {
        contract["allowed_tools"] = ["finance"];
        (contract["input"] as { data: Record<string, unknown> }).data["cloud_tool_turns_allowed"] = true;
      });
      const inputs: Array<Record<string, unknown>> = [];
      const invoices: MeshToolMapping = {
        def: { name: "list_invoices", description: "Les fakturaer", input_schema: { type: "object", properties: {}, required: [], additionalProperties: false } },
        tool_id: "finance",
        action: "list_invoices"
      } as MeshToolMapping;
      await runJob({ hit: "normal", tool: invoices, options: { toolTurnRoute: { provider: "anthropic" } }, onInput: (input) => inputs.push(input), after: stop });
      expect(inputs.map((input) => input["providerPreference"])).toEqual([["anthropic"]]);
      expect(await checkpointAndStatus(taskId)).toEqual({ status: "failed", checkpoint: { restricted: true }, result: null });
    } finally {
      grants.pop();
    }
  });
});

describe("utelatelsene slik skjermteksten sier", () => {
  it("flatens tekst om registeret er nøyaktig denne", () => {
    expect(buildExperienceSurface().sections.find((section) => section.id === "experiences")?.description_no).toBe(SCREEN_TEXT);
  });

  it("jobber som bare nevner penger fanges uten tekst; helse, økonomiverktøy, strengt fortrolig innhold og gjesterom fanges ikke", async () => {
    const { tenant, person } = await freshTenant(db.admin);
    const job = (goal: string, over: Record<string, unknown> = {}): Promise<string> =>
      insertTask(db.admin, { tenant, person, contract: { goal, allowed_memory_spaces: ["business"], allowed_tools: ["email"], input: { data: { prompt: goal } }, ...over } });
    const captured = {
      budsjett: await job("Lag budsjett for neste år"),
      // Samme allowlist som delegerte chat-jobber: en executive-handling uten økonomi utelates ikke.
      faktura: await job("Sjekk fakturaene fra forrige måned", { allowed_memory_spaces: ["personal"], allowed_tools: ["email", "executive.get_capability_status"] })
    };
    const excluded = {
      helse: await job("Bestill time hos fastlegen"),
      fortrolig: await job("Vis saldo på kontoene"),
      gjesterom: await job("Lag en liste", { allowed_memory_spaces: ["guest"] }),
      helserom: await job("Lag en liste", { allowed_memory_spaces: ["health"] }),
      okonomiverktoy: await job("Lag budsjett for neste år", { allowed_tools: ["email", "finance_stripe"] }),
      okonomisenter: await job("Lag budsjett for neste år", { allowed_tools: ["executive.get_finance_center"] }),
      // Hele verktøyet `executive` gir også økonomisenteret.
      heleExecutive: await job("Lag budsjett for neste år", { allowed_tools: ["executive"] }),
      helseverktoy: await job("Lag en liste", { allowed_tools: ["health_records.read"] })
    };
    // Verktøykall: et økonomiverktøy utelates, og det gjør også et annet verktøy under en jobb med økonomitilgang.
    await insertToolExecution(db.admin, { tenant, person, tool: "finance", action: "list_invoices", taskId: captured.budsjett });
    await insertToolExecution(db.admin, { tenant, person, tool: "notes", action: "list", taskId: excluded.okonomiverktoy });
    await runExperienceProjection({ pool: db.app, tenantId: tenant, ports: createExperiencePorts({ get: () => undefined }), windows: experienceRetentionWindows({}) });

    const stored = (await db.admin.query("SELECT task_id, to_jsonb(e)::text AS j FROM ci_experiences e WHERE tenant_id = $1", [tenant])).rows as Array<{ task_id: string; j: string }>;
    expect(stored.map((row) => row.task_id).sort()).toEqual(Object.values(captured).sort());
    expect(await listExperiences(db.app, tenant, { limit: 100 })).toHaveLength(2);
    // Referanser og lukkede trekk - ingen tekst fra jobben.
    for (const row of stored) expect(row.j).not.toMatch(/budsjett|faktura/i);
  });
});
