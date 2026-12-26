import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { JobContractSchema, type IdentityContext, type JobContract } from "@jarvis/contracts";
import { ContextBuilder, MessageStore, PgApprovalStore, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { MemoryTraceSink, ModelGateway, classifyContentSensitivity } from "@jarvis/model-gateway";
import { InMemoryDeviceRegistry, KillSwitch, PolicyGateway } from "@jarvis/policy";
import type { ModelProviderAdapter, ModelRequest, ModelResult, ToolCallRequest } from "@jarvis/provider-adapters";
import { PgTaskQueue, type InProcessWorker, type TaskService } from "@jarvis/tasks";
import { MeshToolExecutor, ToolGateway, resolveModelToolSurface, selectSurfaceTools, type Surface, type TurnContext } from "@jarvis/tool-gateway";
import { ChatJobs, TasksDelegateTransport, tasksDelegateToolDefinitions } from "../src/chat-jobs.ts";
import { ConversationEngine } from "../src/conversation.ts";
import { createDeliverySaver } from "../src/restricted-context-guard.ts";

/**
 * WP-SECFIX15 (2): et privat jobbsvar (chat-jobber har nivået PRIVATE) holder dette nivået så lenge det eller et svar bygd på det er i historikken - en småprat-tur uten verktøy går ellers til en gratis skymodell med svaret i konteksten.
 * Ekte kø, ToolGateway, MeshToolExecutor, ChatJobs (levering), verktøyutvalg, ModelGateway og ConversationEngine mot embedded Postgres; bare leverandørene er skriptet. Syntetiske data.
 */
const T = "tenant-secfix15-jobbniva";
const OWNER = "person-eier";
const identity = (session: string): IdentityContext => ({ person_id: OWNER, tenant_id: T, memory_space_id: "personal", session_id: session, device_id: "d-1", channel: "web", auth_strength: "active" });
const ROUTE = { provider: "anthropic", model: "claude-sonnet-5-5" };
const FREE = "gemma_hosted";
const MARKER = "merke-9002";
const RESULT = `Møtet er flyttet til torsdag, ${MARKER}.`;

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let queue: PgTaskQueue;
let sessionNumber = 0;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix15niva-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_secfix15_niva LOGIN PASSWORD 'pw2'; GRANT jarvis_app TO jarvis_secfix15_niva;");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T}','SECFIX15','person');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}','${T}');
  `);
  app = createPool({ ...base, user: "jarvis_secfix15_niva", password: "pw2" });
  queue = new PgTaskQueue(app);
}, 240_000);
afterAll(async () => { await app?.end(); await admin?.end(); await stop?.(); }, 120_000);

const quiet = () => { const spies = [vi.spyOn(console, "log").mockImplementation(() => undefined), vi.spyOn(console, "error").mockImplementation(() => undefined), vi.spyOn(console, "warn").mockImplementation(() => undefined)]; return () => { for (const s of spies) s.mockRestore(); }; };

async function newSession(): Promise<string> {
  sessionNumber += 1;
  const id = `s-niva-${sessionNumber}`;
  await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, status, last_channel, last_device_id) VALUES ($1,$2,$3,'closed','web','d-1')", [id, T, OWNER]);
  return id;
}

/** Produksjonskoblingen for bakgrunnsjobber: transporten, køen og leveringen (`createDeliverySaver`). */
function chain() {
  const submitted: JobContract[] = [];
  const tasks = { submit: async (_i: IdentityContext, contract: unknown) => { const parsed = JobContractSchema.parse(contract); await queue.enqueue(T, parsed); submitted.push(parsed); return { ok: true as const, value: { task_id: parsed.task_id } }; } };
  const jobs = new ChatJobs(app, { saveMessage: createDeliverySaver(new MessageStore(app)) });
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new PgApprovalStore(app), killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [T] } });
  const gateway = new ToolGateway(app, policy, { name: "test", async get() { return "secret"; } });
  for (const tool of tasksDelegateToolDefinitions(new TasksDelegateTransport(tasks as unknown as Pick<TaskService, "submit">, jobs))) gateway.register(tool);
  return { gateway, submitted, jobs };
}
type Chain = ReturnType<typeof chain>;

/** Delegerer en jobb fra chatten og fullfører den med et vanlig (ikke begrenset) svar, eller det gitte. */
async function finishedJob(c: Chain, session: string, text: string = RESULT): Promise<string> {
  const r = await c.gateway.execute({
    identity: identity(session), tool_id: "tasks", action: "delegate_background_task",
    parameters: { title: "Ukerapport", prompt: "Lag en kort rapport om uken", use_tools: true } as never,
    idempotency_key: `k-${randomUUID()}`, servingModel: ROUTE
  });
  expect(r.ok).toBe(true);
  const taskId = c.submitted.at(-1)!.task_id;
  expect((await queue.claimNext("w-1", 30, ["executive"]))?.task_id).toBe(taskId);
  await queue.complete(T, taskId, "w-1", { text });
  return taskId;
}

interface Call { provider: string; content: string }

function adapter(name: string, model: string, up: () => boolean, calls: Call[]): ModelProviderAdapter {
  const next = (req: ModelRequest): ModelResult => {
    calls.push({ provider: name, content: req.messages.map((m) => String(m.content)).join("\n") });
    const usage = { input_tokens: 1, output_tokens: 1 };
    const exchanges = req.tool_exchanges ?? [];
    const status = req.tools?.find((t) => t.name.includes("get_task_status"));
    if (status && exchanges.length === 0 && /\bjobben\b/i.test(String(req.messages.at(-1)?.content ?? ""))) {
      const call: ToolCallRequest = { tool_call_id: `c-${calls.length}`, tool_name: status.name, arguments: {}, provider: name, model };
      return { text: "", provider: name, model, tool_calls: [call], usage, latency_ms: 1 } as unknown as ModelResult;
    }
    // Svaret gjengir jobben når verktøyet ga den.
    return { text: JSON.stringify(exchanges).includes(MARKER) ? `Jobben sier: ${MARKER}.` : "ok", provider: name, model, usage, latency_ms: 1 } as unknown as ModelResult;
  };
  return { name, model, available: up, complete: async (r: ModelRequest) => next(r), stream: async (r: ModelRequest) => next(r) } as unknown as ModelProviderAdapter;
}

function fakeCostPool(): pg.Pool {
  const client = { query: async (sql: string) => (typeof sql === "string" && sql.includes("FROM cost_events") ? { rows: [{ spent: 0 }] } : { rows: [] }), release: () => undefined };
  return { connect: async () => client } as unknown as pg.Pool;
}

/** ÉN økt gjennom den ekte samtalemotoren; den lokale modellen kan slås av og på. `paid: false` = bare lokal og gratis sky er satt opp. */
function chat(session: string, c: Chain, opts: { guard?: boolean; paid?: boolean; channel?: IdentityContext["channel"] } = {}) {
  const calls: Call[] = [];
  const local = { up: true };
  const paid = opts.paid !== false;
  const gateway = new ModelGateway({
    pool: fakeCostPool(), trace: new MemoryTraceSink(),
    providers: [adapter("gemma_local", "gemma-local", () => local.up, calls), adapter(FREE, "gemma-4-26b-a4b-it", () => true, calls), ...(paid ? [adapter("anthropic", ROUTE.model, () => true, calls)] : [])]
  });
  const surface = resolveModelToolSurface(c.gateway, { onlyRegistered: true, includeChatDelegateTier: true });
  const who = { ...identity(session), channel: opts.channel ?? ("web" as const) };
  const e = new ConversationEngine({
    messages: new MessageStore(app), context: new ContextBuilder(app), gateway,
    tasks: { get: async (_i: unknown, taskId: string) => { const t = await queue.get(T, taskId); return t ? { ok: true, value: t } : { ok: false, reason: "task_not_found" }; } } as unknown as TaskService,
    worker: {} as unknown as InProcessWorker, trace: new MemoryTraceSink(), ...(paid ? { toolTurnRoute: ROUTE } : {}), newConversationAllowed: () => true,
    jobOrigin: { isRestricted: (i: IdentityContext, id: string) => c.jobs.isRestrictedOrigin(i, id) },
    ...(opts.guard ? { restrictedContextGuard: true } : {}),
    tools: {
      definitions: surface.map((m) => m.def),
      executorFor: (i: IdentityContext, turn?: unknown) => new MeshToolExecutor(c.gateway, i, 20_000, surface, turn as TurnContext),
      catalog: () => "",
      select: ({ surface: sf, text, recent_owner_messages }: { surface: Surface; text: string; recent_owner_messages?: readonly string[] }) => {
        const s = selectSurfaceTools(sf, text, surface, { recent_owner_messages: recent_owner_messages ?? [] });
        return { definitions: s.selected.map((m) => m.def), limits: s.limits, tool_ids: s.selected.map((m) => m.tool_id), ...(s.min_sensitivity ? { min_sensitivity: s.min_sensitivity } : {}) };
      }
    }
  } as never);
  return {
    local,
    calls,
    /** Kjører turen og gir tilbake svaret og leverandørkallene den gjorde. */
    async say(text: string): Promise<{ reply: string; routed: string; calls: Call[] }> {
      const from = calls.length;
      const result = await e.handle(who, text);
      return { reply: result.reply, routed: result.routed, calls: calls.slice(from) };
    }
  };
}

const sweep = async (c: Chain, session: string) => expect(await c.jobs.sweepDeliveries(identity(session))).toBeGreaterThan(0);
const providersOf = (calls: Call[]) => [...new Set(calls.map((call) => call.provider))];
const taintOfLastAnswer = async (session: string): Promise<string[]> =>
  (await admin.query("SELECT taint_sources FROM messages WHERE session_id = $1 AND role = 'assistant' ORDER BY created_at DESC, message_id DESC LIMIT 1", [session])).rows[0]?.taint_sources ?? [];

describe("et privat jobbsvar holder sitt nivå i samtalen", () => {
  it("uten et jobbsvar går småprat til gratis-skymodellen når den lokale er nede (uendret)", async () => {
    const restore = quiet();
    try {
      const c = chain();
      const session = await newSession();
      const s = chat(session, c);
      s.local.up = false;
      expect(providersOf((await s.say("takk")).calls)).toEqual([FREE]);
      // en annen merket kilde (talt melding) gir heller ikke jobbnivået
      await new MessageStore(app).save(identity(session), "assistant", "greit", { taint: { sources: ["input:voice"] } });
      expect(providersOf((await s.say("takk")).calls)).toEqual([FREE]);
    } finally { restore(); }
  });

  it.each([["av", false], ["på", true]] as const)("etter leveringen går småprat aldri til gratis-skymodellen (vakten %s)", async (_name, guard) => {
    const restore = quiet();
    try {
      const c = chain();
      const session = await newSession();
      await finishedJob(c, session);
      await sweep(c, session);
      const s = chat(session, c, { guard });
      s.local.up = false;
      for (const text of ["takk", "ok"]) {
        const turn = await s.say(text);
        expect(providersOf(turn.calls)).toEqual(["anthropic"]);
        expect(turn.calls[0]!.content).toContain(MARKER);
      }
      expect(s.calls.filter((call) => call.provider === FREE)).toEqual([]);
    } finally { restore(); }
  });

  it("jobbstatus gjengir jobben: neste småprat holder nivået", async () => {
    const restore = quiet();
    try {
      const c = chain();
      const session = await newSession();
      const taskId = await finishedJob(c, session);
      const s = chat(session, c);
      s.local.up = false;
      expect((await s.say(`jobbstatus ${taskId}`)).reply).toContain(MARKER);
      const turn = await s.say("takk");
      expect(providersOf(turn.calls)).toEqual(["anthropic"]);
    } finally { restore(); }
  });

  it("et modellsvar etter tasks.get_task_status gjengir jobben: neste småprat holder nivået", async () => {
    const restore = quiet();
    try {
      const c = chain();
      const session = await newSession();
      await finishedJob(c, session);
      const s = chat(session, c);
      s.local.up = false;
      expect((await s.say("hvordan går det med jobben?")).reply).toContain(MARKER);
      const turn = await s.say("takk");
      expect(providersOf(turn.calls)).toEqual(["anthropic"]);
    } finally { restore(); }
  });

  it("svar gitt mens leveringen var i konteksten holder nivået også når leveringen er ute av vinduet", async () => {
    const restore = quiet();
    try {
      const c = chain();
      const session = await newSession();
      await finishedJob(c, session);
      await sweep(c, session);
      const s = chat(session, c);
      for (let i = 0; i < 12; i += 1) await s.say("takk");
      s.local.up = false;
      const turn = await s.say("takk");
      expect(turn.calls.map((call) => call.content).join("\n")).not.toContain(MARKER);
      expect(providersOf(turn.calls)).toEqual(["anthropic"]);
    } finally { restore(); }
  });

  it("mer enn 16 kilder kutter ikke bort jobbkilden", async () => {
    const restore = quiet();
    try {
      const c = chain();
      const session = await newSession();
      await finishedJob(c, session);
      await sweep(c, session);
      await new MessageStore(app).save(identity(session), "assistant", "oversikt", { taint: { sources: Array.from({ length: 16 }, (_v, i) => `a.kilde_${String(i).padStart(2, "0")}`) } });
      const s = chat(session, c);
      await s.say("takk");
      const sources = await taintOfLastAnswer(session);
      expect(sources).toContain("tasks.job_delivery");
      expect(sources.length).toBeLessThanOrEqual(16);
    } finally { restore(); }
  });

  it("mer enn 16 kilder kutter heller ikke bort kilden fra et verktøysvar", async () => {
    const restore = quiet();
    try {
      const c = chain();
      const session = await newSession();
      await finishedJob(c, session);
      await new MessageStore(app).save(identity(session), "assistant", "oversikt", { taint: { sources: Array.from({ length: 16 }, (_v, i) => `a.kilde_${String(i).padStart(2, "0")}`) } });
      const s = chat(session, c);
      expect((await s.say("hvordan går det med jobben?")).reply).toContain(MARKER);
      expect(await taintOfLastAnswer(session)).toContain("tasks.get_task_status");
    } finally { restore(); }
  });

  it("en levering D-384 holder utenfor turen hever ikke nivået (bare det som sendes teller)", async () => {
    const restore = quiet();
    try {
      const c = chain();
      const session = await newSession();
      await new MessageStore(app).save(identity(session), "assistant", `Fakturaen til kunden er sendt, ${MARKER}.`, { taint: { sources: ["tasks.job_delivery"] } });
      const s = chat(session, c);
      for (let i = 0; i < 2; i += 1) await s.say("hjelp");
      s.local.up = false;
      const turn = await s.say("takk");
      expect(providersOf(turn.calls)).toEqual([FREE]);
      expect(turn.calls[0]!.content).not.toContain(MARKER);
    } finally { restore(); }
  });

  it("«ny samtale» slipper jobbsvaret: småprat går til gratis-skymodellen igjen, uten det", async () => {
    const restore = quiet();
    try {
      const c = chain();
      const session = await newSession();
      await finishedJob(c, session);
      await sweep(c, session);
      const s = chat(session, c);
      await s.say("ny samtale");
      s.local.up = false;
      const turn = await s.say("takk");
      expect(providersOf(turn.calls)).toEqual([FREE]);
      expect(turn.calls[0]!.content).not.toContain(MARKER);
    } finally { restore(); }
  });
});

// WP-SECFIX16: teksten er sann også ved eierens eget modellvalg og uten betalte modeller.
const NO_LOCAL_JOB_REPLY = "Samtalen inneholder et svar fra en bakgrunnsjobb, så den sendes ikke til gratis skymodell, og ingen modell kunne ta denne forespørselen. Prøv igjen om litt uten å velge en bestemt modell, eller skriv «ny samtale» for å fortsette uten jobbsvaret.";

describe("bare gratis sky, og den lokale modellen er nede etter en levering", () => {
  it.each(["telegram", "web"] as const)("%s: et tydelig svar i stedet for stillhet, og «ny samtale» virker", async (channel) => {
    const restore = quiet();
    try {
      const c = chain();
      const session = await newSession();
      await finishedJob(c, session);
      await sweep(c, session);
      const s = chat(session, c, { channel, paid: false });
      s.local.up = false;
      const turn = await s.say("takk");
      expect({ reply: turn.reply, routed: turn.routed }).toEqual({ reply: NO_LOCAL_JOB_REPLY, routed: "blocked" });
      expect(turn.calls.filter((call) => call.provider === FREE)).toEqual([]);
      expect(classifyContentSensitivity({ texts: [NO_LOCAL_JOB_REPLY] }).sensitivity).toBe("PUBLIC_OR_LOW_SENSITIVITY");
      await s.say("ny samtale");
      expect(providersOf((await s.say("takk")).calls)).toEqual([FREE]);
    } finally { restore(); }
  });
});

describe("tasks.get_task_status følger kanalen for en begrenset jobb", () => {
  const LOCAL = { provider: "gemma_local", model: "gemma-local" };
  const SECRET_TEXT = `Jeg fikk diagnosen migrene i går, ${MARKER}-s.`;
  type View = { task_id: string; title: string; result_text: string | null; withheld?: boolean; restricted?: boolean; note_no?: string };
  const read = async (c: Chain, session: string, channel: IdentityContext["channel"], parameters: Record<string, unknown>, servingModel?: typeof LOCAL) => {
    const r = await c.gateway.execute({ identity: { ...identity(session), channel }, tool_id: "tasks", action: "get_task_status", parameters: parameters as never, idempotency_key: `k-${randomUUID()}`, ...(servingModel ? { servingModel } : {}) });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    return (r as unknown as { data: { job?: View; jobs?: View[] } }).data;
  };
  /** Én begrenset og én vanlig jobb i samme kø. */
  const two = async (c: Chain, session: string) => ({ secret: await finishedJob(c, session, SECRET_TEXT), plain: await finishedJob(c, session) });

  it.each(["telegram", "voice", "watch", "slack", "system"] as const)("%s: heller ikke en lokal modell får innholdet; en vanlig jobb er uendret", async (channel) => {
    const restore = quiet();
    try {
      const c = chain();
      const session = await newSession();
      const ids = await two(c, session);
      for (const servingModel of [LOCAL, ROUTE, undefined]) {
        const job = (await read(c, session, channel, { task_id: ids.secret }, servingModel)).job!;
        expect(job, JSON.stringify(servingModel)).toMatchObject({ task_id: ids.secret, result_text: null, withheld: true });
        expect(JSON.stringify(job)).not.toContain("migrene");
        expect(job.note_no).toContain("web eller app");
        expect((await read(c, session, channel, { task_id: ids.plain }, servingModel)).job).toMatchObject({ result_text: RESULT });
      }
      const listed = (await read(c, session, channel, {}, LOCAL)).jobs!;
      expect(listed.find((j) => j.task_id === ids.secret)).toMatchObject({ withheld: true, result_text: null });
      expect(listed.find((j) => j.task_id === ids.plain)).toMatchObject({ result_text: RESULT });
      expect(JSON.stringify(listed)).not.toContain("migrene");
    } finally { restore(); }
  });

  it.each(["web", "desktop", "api", "mobile"] as const)("%s: eierens egen flate får det fulle innholdet (lokal modell: merket)", async (channel) => {
    const restore = quiet();
    try {
      const c = chain();
      const session = await newSession();
      const ids = await two(c, session);
      expect((await read(c, session, channel, { task_id: ids.secret }, LOCAL)).job).toMatchObject({ result_text: SECRET_TEXT, restricted: true });
      expect((await read(c, session, channel, { task_id: ids.secret })).job).toMatchObject({ result_text: SECRET_TEXT });
      expect((await read(c, session, channel, {}, LOCAL)).jobs!.find((j) => j.task_id === ids.secret)).toMatchObject({ result_text: SECRET_TEXT, restricted: true });
    } finally { restore(); }
  });
});
