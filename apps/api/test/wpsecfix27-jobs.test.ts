import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { ConfirmationStore, ContextBuilder, MessageStore, PgApprovalStore, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { MemoryTraceSink, type CompleteInput, type ModelGateway, type ToolExecutor } from "@jarvis/model-gateway";
import { InMemoryDeviceRegistry, KillSwitch, PolicyGateway } from "@jarvis/policy";
import type { ToolResultMessage } from "@jarvis/provider-adapters";
import { PgTaskQueue, TaskService, type InProcessWorker } from "@jarvis/tasks";
import { MeshToolExecutor, SURFACE_LIMITS, ToolGateway, allMeshTools, buildToolManifest, tasksSource, type HistoryOrigin, type TurnContext } from "@jarvis/tool-gateway";
import { ChatJobs, JOB_DELIVERY_TAINT_SOURCE, TasksDelegateTransport, channelJobViewOptions, tasksDelegateToolDefinitions } from "../src/chat-jobs.ts";
import { ConversationEngine } from "../src/conversation.ts";
import { confirmationHistoryOrigin, createDeliverySaver, toolOutputJobHistory } from "../src/restricted-context-guard.ts";
import { createApiServer, type ApiDeps } from "../src/server.ts";

/**
 * WP-SECFIX27: en delegert bakgrunnsjobb får samme nivå som turen den ble bestilt i, også når nivået kommer fra rader i historikken. Ekte ConversationEngine, MeshToolExecutor, ToolGateway, TaskService, jobbkø,
 * ChatJobs, ConfirmationStore og `/confirmations`-ruten mot embedded Postgres; bare modellporten er skriptet. Syntetiske data uten ord klassifisereren kjenner.
 */
const T = "tenant-secfix27-jobber";
const OWNER = "person-eier";
type Channel = IdentityContext["channel"];
const identityOf = (session: string, channel: Channel = "web"): IdentityContext => ({ person_id: OWNER, tenant_id: T, memory_space_id: "personal", session_id: session, device_id: "d-27", channel, auth_strength: "active" });
/** Minnetreff merket særlig følsomt uten at teksten sier noe: turen blir begrenset. */
const MEMORY_ASK = "kapittel sju: hva vet du?";
const HISTORY_REPLY = "Notatet kappelunde ligger i blå perm.";
const RESULT = "Porten lyngheia er smurt.";
const DELEGATE = "tasks__delegate_background_task";
const STATUS = "tasks__get_task_status";
const ASK_AGENT = "kan en agent se på gjerdet?";
const PLAIN = "hva synes du om grønn te?";
const DELIVERY = { sources: [JOB_DELIVERY_TAINT_SOURCE] };
const REQUEST = (tag: string) => ({ title: `Gjerdet ${tag}`, prompt: `Se på gjerdet og skriv en kort vurdering (${tag})` });

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let queue: PgTaskQueue;
let sessionNumber = 0;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix27-j-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_secfix27_j LOGIN PASSWORD 'pw2'; GRANT jarvis_app TO jarvis_secfix27_j;");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T}','SECFIX27','person');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}','${T}');
  `);
  app = createPool({ ...base, user: "jarvis_secfix27_j", password: "pw2" });
  queue = new PgTaskQueue(app);
}, 240_000);
afterAll(async () => { await app?.end(); await admin?.end(); await stop?.(); }, 120_000);
/** Hver test starter med tom kø og ingen ulevert jobb (ellers teller gamle jobber mot taket, `claimNext` tar feil jobb og sveipet leverer mer enn testens). */
beforeEach(async () => {
  for (;;) { const t = await queue.claimNext("w-drain", 30, ["executive"]); if (!t) break; await queue.complete(T, t.task_id, "w-drain", { text: "tømt" }); }
  await admin.query("UPDATE tasks SET delivered_at = now() WHERE tenant_id = $1 AND delivered_at IS NULL", [T]);
});

const quiet = async <R>(run: () => Promise<R>): Promise<R> => {
  const spies = [vi.spyOn(console, "log").mockImplementation(() => undefined), vi.spyOn(console, "error").mockImplementation(() => undefined), vi.spyOn(console, "warn").mockImplementation(() => undefined)];
  try { return await run(); } finally { for (const s of spies) s.mockRestore(); }
};

async function newSession(): Promise<string> {
  sessionNumber += 1;
  const id = `s-27-j-${sessionNumber}`;
  await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, status, last_channel, last_device_id) VALUES ($1,$2,$3,'closed','web','d-27')", [id, T, OWNER]);
  return id;
}

/** Ekte kjede koblet som `main.ts` (leveringsfabrikken, transporten og gatewayen), med spor av lagringer og varsler. */
function chain() {
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new PgApprovalStore(app), killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [T] } });
  const taskService = new TaskService(app, queue, policy, {});
  const saved: unknown[] = [];
  const notices: string[] = [];
  const store = new MessageStore(app);
  const spy = { save: (...args: Parameters<MessageStore["save"]>) => { saved.push(args[3]); return store.save(...args); } } as Pick<MessageStore, "save">;
  const jobs = new ChatJobs(app, { saveMessage: createDeliverySaver(spy), notify: async (text: string) => { notices.push(text); } });
  const gateway = new ToolGateway(app, policy, { name: "test", async get() { return "secret"; } });
  for (const tool of tasksDelegateToolDefinitions(new TasksDelegateTransport(taskService, jobs))) gateway.register(tool);
  return { gateway, jobs, taskService, saved, notices, manifest: buildToolManifest(gateway.list()), mesh: allMeshTools(gateway), confirmations: new ConfirmationStore(app) };
}
type Chain = ReturnType<typeof chain>;

/** Det `main.ts` sin `delegateBackground.run` gjør: jobbteksten er eierens melding. */
function delegateRun(gateway: ToolGateway) {
  return async (identity: IdentityContext, prompt: string) => {
    const result = await gateway.execute({
      identity, tool_id: "tasks", action: "delegate_background_task", parameters: { title: prompt.slice(0, 70), prompt: prompt.slice(0, 2000), use_tools: true },
      idempotency_key: `fast-delegate:${identity.session_id}:${randomUUID()}`, contentOrigin: "owner_direct" as const
    });
    return result.ok ? { started: true, reply: "Jobben er startet i bakgrunnen.", cloud: false } : null;
  };
}

interface Plan { tool?: { name: string; args: Record<string, unknown> }; reply?: string }
function engineFor(c: Chain, options: { guard?: boolean; fast?: boolean; jobHistory?: "failing" | "missing" } = {}) {
  const seen: string[] = [];
  const outputs: ToolResultMessage[] = [];
  let plan: Plan = {};
  const providerOf = (input: CompleteInput) => (input.providerPreference as string[] | undefined)?.[0] ?? "gemma_local";
  const answer = (input: CompleteInput) => {
    seen.push(JSON.stringify(input.request));
    return { text: plan.reply ?? "Ferdig.", usage: { input_tokens: 1, output_tokens: 1 }, provider: providerOf(input), model: "m" };
  };
  const gateway = {
    complete: async (input: CompleteInput) => answer(input),
    stream: async (input: CompleteInput) => answer(input),
    completeWithTools: async (input: CompleteInput, o: { executor: ToolExecutor }) => {
      if (plan.tool) outputs.push(await o.executor.execute({ tool_call_id: `c-${randomUUID()}`, tool_name: plan.tool.name, arguments: plan.tool.args, provider: providerOf(input), model: "m" }, { tenant_id: T, idempotency_key: `k-${randomUUID()}` }));
      return answer(input);
    }
  } as unknown as ModelGateway;
  const jobHistory = options.jobHistory === "failing"
    ? async (): Promise<HistoryOrigin | undefined> => { throw new Error("jobbdata utilgjengelig"); }
    : (who: IdentityContext, taskId: string) => c.jobs.historyOriginOf(who, taskId);
  const engine = new ConversationEngine({
    messages: new MessageStore(app), context: new ContextBuilder(app), gateway, tasks: c.taskService, worker: {} as unknown as InProcessWorker, trace: new MemoryTraceSink(),
    toolTurnRoute: { provider: "anthropic", model: "claude-sonnet-5-5" },
    memory: { contextFor: async () => "", contextWithMeta: async (_who: unknown, said: string) => ({ text: "", spaces: [], sensitivities: said.includes("kapittel sju") ? ["special"] : [] }), ingest: async () => undefined },
    tools: {
      definitions: c.mesh.map((m) => m.def), catalog: () => "k",
      executorFor: (who: IdentityContext, turn?: TurnContext) => new MeshToolExecutor(c.gateway, who, 20_000, c.mesh, turn, { manifest: c.manifest, confirmations: c.confirmations }),
      select: ({ surface }: { surface: keyof typeof SURFACE_LIMITS }) => ({ definitions: c.mesh.map((m) => m.def), limits: SURFACE_LIMITS[surface], tool_ids: c.mesh.map((m) => m.tool_id) })
    },
    jobOrigin: { isRestricted: (who: IdentityContext, taskId: string) => c.jobs.isRestrictedOrigin(who, taskId) },
    ...(options.jobHistory === "missing" ? {} : { jobHistory }),
    ...(options.fast ? { delegateBackground: { run: delegateRun(c.gateway) } } : {}),
    ...(options.guard === false ? {} : { restrictedContextGuard: true })
  } as never);
  const say = async (session: string, text: string, next: Plan = {}, channel: Channel = "web") => {
    plan = next;
    seen.length = 0;
    outputs.length = 0;
    return quiet(() => engine.handle(identityOf(session, channel), text));
  };
  return { say, seen, outputs, sent: () => seen.join("\n") };
}

type Seed = "marked" | "unsettled" | "clean";
/** Rader fra en tidligere tur: en merket tur, en annen turs uferdige brukerrad, eller en vanlig tur. */
async function seed(session: string, kind: Seed, options: { tainted?: boolean } = {}): Promise<void> {
  const store = new MessageStore(app);
  const who = identityOf(session);
  if (options.tainted) await store.save(who, "assistant", "Fra e-posten: møtet er på mandag.", { taint: { sources: ["email.read_inbox"] } });
  if (kind === "unsettled") {
    await store.save(who, "user", "Hva står det i notatet?", { turnPending: true });
    return;
  }
  const mark = kind === "marked" ? { turnRestricted: true as const } : {};
  await store.save(who, "user", "Hva står det i notatet?", mark);
  await store.save(who, "assistant", HISTORY_REPLY, mark);
}

interface Job { task_id: string; data: Record<string, unknown> }
const jobsOf = async (session: string): Promise<Job[]> =>
  (await admin.query("SELECT task_id, contract->'input'->'data' AS data FROM tasks WHERE contract->'input'->>'provenance' = $1 ORDER BY created_at", [`chat:${session}`])).rows as Job[];
interface Row { role: string; content: string; restricted: boolean; turn_restricted: boolean; unsettled_context: boolean }
const rowsOf = async (session: string): Promise<Row[]> =>
  (await admin.query("SELECT role, content, restricted, turn_restricted, unsettled_context FROM messages WHERE session_id = $1 ORDER BY created_at, message_id", [session])).rows as Row[];
const lastReply = async (session: string): Promise<Row> => (await rowsOf(session)).filter((r) => r.role === "assistant").at(-1)!;
const deliveryRow = async (session: string): Promise<Row> => (await rowsOf(session)).find((r) => r.content.startsWith("Bakgrunnsjobben"))!;

async function finish(taskId: string): Promise<void> {
  expect((await queue.claimNext("w-1", 30, ["executive"]))?.task_id).toBe(taskId);
  await queue.complete(T, taskId, "w-1", { text: RESULT });
}

/** Jobben bestilt med nivået satt av trusted kode (gjennom gatewayen, som fra executoren og `/confirmations`). */
async function delegated(c: Chain, session: string, origin: HistoryOrigin | undefined, title = "Gjerdet"): Promise<string> {
  const result = await c.gateway.execute({
    identity: identityOf(session), tool_id: "tasks", action: "delegate_background_task", parameters: { title, prompt: "Se på gjerdet og skriv en kort vurdering", use_tools: true },
    idempotency_key: `k-${randomUUID()}`, ...(origin ? { historyOrigin: origin } : {})
  });
  if (!result.ok) throw new Error(result.reason);
  return (result.data as { task_id: string }).task_id;
}

const LEVEL = { marked: { turnRestricted: true }, unsettled: { unsettledContext: true }, clean: {} } as const;

describe("delegering modellen gjør i en ny eiertur", () => {
  it.each([["marked", "marked"], ["unsettled", "unsettled"], ["clean", undefined]] as const)("%s historikk: kontrakten, leveringen og varselet får samme nivå som svaret", async (kind, origin) => {
    const c = chain();
    const session = await newSession();
    await seed(session, kind);
    const e = engineFor(c);
    await e.say(session, ASK_AGENT, { tool: { name: DELEGATE, args: REQUEST("a") } });
    expect(e.outputs[0]?.success).toBe(true);
    const [job] = await jobsOf(session);
    expect(job!.data["history_origin"]).toBe(origin);
    expect(job!.data["restricted_origin"]).toBeUndefined();
    await finish(job!.task_id);
    expect(await quiet(() => c.jobs.sweepDeliveries(identityOf(session)))).toBe(1);
    expect(c.saved).toEqual([{ ...LEVEL[kind], taint: DELIVERY }]);
    expect(await deliveryRow(session)).toMatchObject({ restricted: false, turn_restricted: origin === "marked", unsettled_context: origin === "unsettled" });
    expect(c.notices).toHaveLength(1);
    expect(c.notices[0]!.includes("lyngheia")).toBe(origin === undefined);
    // En annen kanal får resultatet kun når jobben ikke har noe nivå; eierflaten får det alltid.
    await e.say(session, PLAIN, {}, "voice");
    expect(e.sent().includes("lyngheia")).toBe(origin === undefined);
    await e.say(session, "fortell mer");
    expect(e.sent()).toContain("lyngheia");
    if (origin === "marked") expect(await lastReply(session)).toMatchObject({ turn_restricted: true });
  });

  it("begrenset tur, så en ny eiertur som delegerer (uten vakten): jobben og leveringen får turens nivå", async () => {
    const c = chain();
    const session = await newSession();
    const e = engineFor(c, { guard: false });
    await e.say(session, MEMORY_ASK, { reply: HISTORY_REPLY });
    expect((await rowsOf(session)).map((r) => r.turn_restricted)).toEqual([true, true]);
    await e.say(session, ASK_AGENT, { tool: { name: DELEGATE, args: REQUEST("b") } });
    expect(e.outputs[0]?.success).toBe(true);
    expect(e.sent()).toContain("kappelunde"); // eierflaten er uendret: skymodellen fikk radene, så turen er merket
    const [job] = await jobsOf(session);
    expect(job!.data["history_origin"]).toBe("marked");
    expect(job!.data["restricted_origin"]).toBeUndefined();
    await finish(job!.task_id);
    expect(await quiet(() => c.jobs.sweepDeliveries(identityOf(session)))).toBe(1);
    await e.say(session, PLAIN, {}, "voice");
    expect(e.sent()).not.toContain("lyngheia");
    expect(e.sent()).not.toContain("kappelunde");
  });

  it("med vakten får skymodellen ikke de begrensede radene, så jobben får ikke noe nivå", async () => {
    const c = chain();
    const session = await newSession();
    const e = engineFor(c);
    await e.say(session, MEMORY_ASK, { reply: HISTORY_REPLY });
    await e.say(session, ASK_AGENT, { tool: { name: DELEGATE, args: REQUEST("g") } });
    expect(e.outputs[0]?.success).toBe(true);
    expect(e.sent()).not.toContain("kappelunde");
    const [job] = await jobsOf(session);
    expect(job!.data["history_origin"]).toBeUndefined();
    expect(job!.data["restricted_origin"]).toBeUndefined();
  });

  it("en turs eget minnegulv er strengest: kun restricted_origin, ikke history_origin i tillegg", async () => {
    const c = chain();
    const session = await newSession();
    await seed(session, "marked");
    const e = engineFor(c);
    await e.say(session, MEMORY_ASK, { tool: { name: DELEGATE, args: REQUEST("c") } });
    expect(e.outputs[0]?.success).toBe(true);
    const [job] = await jobsOf(session);
    expect(job!.data["restricted_origin"]).toBe(true);
    expect(job!.data["history_origin"]).toBeUndefined();
  });
});

async function withRoute<R>(c: Chain, session: string, run: (approve: (confirmationId: string) => Promise<Response>) => Promise<R>): Promise<R> {
  const fake = {
    grants: { verify: async (token: string) => (token === "good-grant"
      ? { ok: true, grant: { person_id: OWNER, tenant_id: T, memory_space: "personal", session_id: session, device_id: "d-27", channel: "web", auth_strength: "signed" } }
      : { ok: false, reason: "grant_invalid" }) },
    identity: { resolveIdentity: async (i: Record<string, string>) => ({ ok: true, identity: { person_id: i["person_id"], tenant_id: i["tenant_id"], memory_space_id: i["memory_space"], session_id: i["session_id"], device_id: i["device_id"], channel: i["channel"], auth_strength: i["auth_strength"] } }) },
    executive: { gateway: c.gateway },
    confirmations: c.confirmations
  } as unknown as ApiDeps;
  const server = createApiServer(fake);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    return await run((confirmationId) => fetch(`${url}/confirmations`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_token: "good-grant", action: "decide", parameters: { confirmation_id: confirmationId, decision: "approve" } }) }));
  } finally {
    await new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
  }
}

describe("bekreftelseskortet: utførelsen flytter til `/confirmations`", () => {
  it.each([["marked", "history_marked_turn", "marked"], ["unsettled", "history_unsettled_turn", "unsettled"], ["clean", undefined, undefined]] as const)("%s historikk i en tur med ubetrodd innhold: kortet og godkjenningen bærer nivået", async (kind, reason, origin) => {
    const c = chain();
    const session = await newSession();
    await seed(session, kind, { tainted: true });
    const e = engineFor(c);
    await e.say(session, ASK_AGENT, { tool: { name: DELEGATE, args: REQUEST(`kort-${kind}`) } });
    const output = e.outputs[0]!.output as { confirmation_required?: boolean; confirmation_id: string };
    expect(output.confirmation_required).toBe(true);
    expect(await jobsOf(session)).toEqual([]);
    const card = (await admin.query("SELECT taint_reasons FROM action_confirmations WHERE confirmation_id = $1", [output.confirmation_id])).rows[0] as { taint_reasons: string[] };
    expect(card.taint_reasons.filter((r) => r.endsWith("_turn"))).toEqual(reason ? [reason] : []);
    const response = await quiet(() => withRoute(c, session, (approve) => approve(output.confirmation_id)));
    expect(response.status).toBe(200);
    const [job] = await jobsOf(session);
    expect(job!.data["history_origin"]).toBe(origin);
    await finish(job!.task_id);
    expect(await quiet(() => c.jobs.sweepDeliveries(identityOf(session)))).toBe(1);
    expect(c.saved).toEqual([{ ...LEVEL[kind], taint: DELIVERY }]);
  });

  it("andre handlingskort i en slik tur får ingen historikkgrunn (masseinnhold vises fortsatt som sammendrag)", async () => {
    const reasons: string[][] = [];
    const confirmations = { checkAndConsume: async (_call: unknown, _who: unknown, given: string[]) => { reasons.push(given); return { ok: false as const, reason: "confirmation_required", confirmation_id: "c-1" }; } };
    const executor = new MeshToolExecutor(
      { get: () => undefined, execute: async () => { throw new Error("skal ikke utføres"); } } as never, identityOf("s-27-j-annet"), 20_000,
      [{ def: { name: "drive__create_file", description: "t", parameters: { type: "object", properties: {} } }, tool_id: "drive", action: "create_file" }] as never,
      { history_marked: true } as TurnContext, { manifest: { get: () => ({}) } as never, confirmations: confirmations as never }
    );
    const result = await executor.execute({ tool_call_id: "c-annet", tool_name: "drive__create_file", arguments: { name: "notat.txt", content: "linje ".repeat(2000) }, provider: "p", model: "m" }, { tenant_id: T, idempotency_key: "k-annet" });
    expect(result.output).toMatchObject({ confirmation_required: true });
    expect(reasons).toEqual([["owner_action_tier"]]);
  });

  it("kun delegeringen får noe fra kortets grunner", () => {
    const reasons = ["history_marked_turn", "history_unsettled_turn"];
    expect(confirmationHistoryOrigin({ tool_id: "tasks", action: "delegate_background_task", taint_reasons: reasons })).toEqual({ historyOrigin: "marked" });
    expect(confirmationHistoryOrigin({ tool_id: "tasks", action: "delegate_background_task", taint_reasons: ["history_unsettled_turn"] })).toEqual({ historyOrigin: "unsettled" });
    expect(confirmationHistoryOrigin({ tool_id: "tasks", action: "delegate_background_task" })).toEqual({});
    expect(confirmationHistoryOrigin({ tool_id: "tasks", action: "get_task_status", taint_reasons: reasons })).toEqual({});
    expect(confirmationHistoryOrigin({ tool_id: "email", action: "delegate_background_task", taint_reasons: reasons })).toEqual({});
  });
});

describe("hurtigbanen «i bakgrunnen»", () => {
  it("jobbteksten er kun eierens ord i turen, så jobben får ikke historikkens merke", async () => {
    const c = chain();
    const session = await newSession();
    await seed(session, "marked");
    const e = engineFor(c, { fast: true });
    await e.say(session, "se på gjerdet i bakgrunnen");
    const [job] = await jobsOf(session);
    expect(JSON.stringify(job!.data)).not.toContain("kappelunde");
    expect(job!.data["history_origin"]).toBeUndefined();
    expect(job!.data["restricted_origin"]).toBeUndefined();
  });
});

describe("jobbstatus (hurtigbanen)", () => {
  it.each(["marked", "unsettled"] as const)("%s: klokke og tale får kun status; eierflaten får resultatet og svaret merkes", async (origin) => {
    const c = chain();
    const session = await newSession();
    const taskId = await delegated(c, session, origin);
    await finish(taskId);
    const e = engineFor(c);
    for (const channel of ["watch", "voice"] as const) {
      const hidden = await e.say(session, `jobbstatus ${taskId}`, {}, channel);
      expect(hidden.reply).not.toContain("lyngheia");
      expect(hidden.reply).toContain("begrenset");
    }
    const shown = await e.say(session, `jobbstatus ${taskId}`);
    expect(shown.reply).toContain("lyngheia");
    expect(await lastReply(session)).toMatchObject(origin === "marked" ? { turn_restricted: true } : { unsettled_context: true });
  });

  it("en jobb uten nivå er uendret, og uten lesingen av nivået likeså", async () => {
    const c = chain();
    const session = await newSession();
    const taskId = await delegated(c, session, undefined);
    await finish(taskId);
    for (const e of [engineFor(c), engineFor(c, { jobHistory: "missing" })]) {
      const shown = await e.say(session, `jobbstatus ${taskId}`, {}, "watch");
      expect(shown.reply).toContain("lyngheia");
      expect(await lastReply(session)).toMatchObject({ turn_restricted: false, unsettled_context: false });
    }
  });

  it("kan nivået ikke leses, regnes jobben som merket", async () => {
    const c = chain();
    const session = await newSession();
    const taskId = await delegated(c, session, undefined);
    await finish(taskId);
    const e = engineFor(c, { jobHistory: "failing" });
    expect((await e.say(session, `jobbstatus ${taskId}`, {}, "watch")).reply).not.toContain("lyngheia");
    expect((await e.say(session, `jobbstatus ${taskId}`)).reply).toContain("lyngheia");
    expect(await lastReply(session)).toMatchObject({ turn_restricted: true });
  });
});

describe("andre lesere av jobbinnholdet", () => {
  it.each(["marked", "unsettled"] as const)("%s: modellen leser jobben på web og svaret merkes; på klokke holdes innholdet tilbake", async (origin) => {
    const c = chain();
    const session = await newSession();
    const taskId = await delegated(c, session, origin);
    await finish(taskId);
    const e = engineFor(c);
    await e.say(session, "hva sier agenten om gjerdet?", { tool: { name: STATUS, args: { task_id: taskId } }, reply: "Den sier at porten er smurt." });
    expect(JSON.stringify(e.outputs[0]!.output)).toContain("lyngheia");
    expect(await lastReply(session)).toMatchObject(origin === "marked" ? { turn_restricted: true } : { unsettled_context: true });
    await e.say(session, "hva sier agenten om gjerdet nå?", { tool: { name: STATUS, args: { task_id: taskId } } }, "watch");
    expect(JSON.stringify(e.outputs[0]!.output)).toContain("withheld");
    expect(JSON.stringify(e.outputs[0]!.output)).not.toContain("lyngheia");
    expect(e.sent()).not.toContain("lyngheia");
  });

  it("visningene: eierens ruter er uendret, andre kanaler holder tilbake, og modellens view bærer nivået", async () => {
    const c = chain();
    const session = await newSession();
    const taskId = await delegated(c, session, "marked", "Porten lyngheia");
    await finish(taskId);
    const who = identityOf(session);
    const owner = await c.jobs.get(who, taskId);
    expect(owner!.result_text).toContain("lyngheia");
    expect(owner).not.toHaveProperty("history_origin");
    expect(await c.jobs.get(who, taskId, channelJobViewOptions("watch"))).toMatchObject({ withheld: true, result_text: null });
    const listed = (await c.jobs.list(who, 25, channelJobViewOptions("voice"))).find((j) => j.task_id === taskId);
    expect(listed).toMatchObject({ withheld: true, result_text: null });
    expect(JSON.stringify(listed)).not.toContain("lyngheia");
    expect(await c.jobs.get(who, taskId, { withholdRestricted: true })).toMatchObject({ history_origin: "marked", result_text: RESULT });
    expect(await c.jobs.historyOriginOf(who, "task-finnes-ikke")).toBeUndefined();
  });

  it("dagsbriefen holder tittelen tilbake utenfor eierens flater", async () => {
    const c = chain();
    const session = await newSession();
    const marked = await delegated(c, session, "marked", "Porten lyngheia");
    const clean = await delegated(c, session, undefined, "Porten myrull");
    const source = tasksSource(app);
    const titles = async (view?: { ownerLocal: boolean }) => Object.fromEntries((await source.collect(identityOf(session), view)).map((i) => [i.ref, i.title]));
    const elsewhere = await titles();
    expect(elsewhere[marked]).not.toContain("lyngheia");
    expect(elsewhere[clean]).toContain("myrull");
    expect((await titles({ ownerLocal: true }))[marked]).toContain("lyngheia");
  });

  it("en ukjent verdi i kontrakten regnes som merket", async () => {
    const c = chain();
    const session = await newSession();
    const taskId = await delegated(c, session, "marked", "Porten lyngheia");
    await admin.query("UPDATE tasks SET contract = jsonb_set(contract, '{input,data,history_origin}', '\"annet\"') WHERE task_id = $1", [taskId]);
    await finish(taskId);
    const who = identityOf(session);
    expect(await c.jobs.historyOriginOf(who, taskId)).toBe("marked");
    expect(await c.jobs.get(who, taskId, channelJobViewOptions("watch"))).toMatchObject({ withheld: true, result_text: null });
  });

  it("leveringsfabrikken lagrer turmerkene også uten taint, og uten merker som før", async () => {
    const calls: unknown[][] = [];
    const save = createDeliverySaver({ save: async (...args: Parameters<MessageStore["save"]>) => { calls.push(args.slice(3)); return {} as never; } });
    const who = identityOf("s-27-j-fabrikk");
    await save(who, "assistant", "x", { turnRestricted: true });
    await save(who, "assistant", "x", { unsettledContext: true });
    await save(who, "assistant", "x");
    expect(calls).toEqual([[{ turnRestricted: true }], [{ unsettledContext: true }], []]);
  });

  it("`main.ts` kobler jobbstatus-oppslaget til jobbene", () => {
    const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    expect(main).toContain('jobHistory: (identity: Parameters<ChatJobs["historyOriginOf"]>[0], taskId: string) => chatJobs.historyOriginOf(identity, taskId),');
  });

  it("en jobblesing som ikke kan avgjøres regnes som merket; andre kilder teller ikke", () => {
    const view = (history_origin?: string) => ({ task_id: "t", ...(history_origin ? { history_origin } : {}) });
    expect(toolOutputJobHistory("tasks.get_task_status", { job: view("marked") })).toBe("marked");
    expect(toolOutputJobHistory("tasks.get_task_status", { jobs: [view(), view("unsettled")] })).toBe("unsettled");
    expect(toolOutputJobHistory("tasks.get_task_status", { jobs: [view("unsettled"), view("marked")] })).toBe("marked");
    expect(toolOutputJobHistory("tasks.get_task_status", { truncated: true, preview: "{" })).toBe("marked");
    expect(toolOutputJobHistory("tasks.get_task_status", { jobs: [view()] })).toBeUndefined();
    expect(toolOutputJobHistory("tasks.get_task_status", { job: null })).toBeUndefined();
    expect(toolOutputJobHistory("memory.search", { truncated: true })).toBeUndefined();
  });
});
