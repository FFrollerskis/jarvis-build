import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { JobContractSchema, type IdentityContext, type JobContract } from "@jarvis/contracts";
import { ContextBuilder, MessageStore, PgApprovalStore, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { MemoryTraceSink, classifyContentSensitivity, type CompleteInput, type ModelGateway, type ToolExecutor } from "@jarvis/model-gateway";
import { InMemoryDeviceRegistry, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ProviderError } from "@jarvis/provider-adapters";
import { PgTaskQueue, type InProcessWorker, type TaskService } from "@jarvis/tasks";
import { MeshToolExecutor, SURFACE_LIMITS, ToolGateway, createTurnContext, resolveModelToolSurface, type TurnContext } from "@jarvis/tool-gateway";
import { ChatJobs, TasksDelegateTransport, tasksDelegateToolDefinitions } from "../src/chat-jobs.ts";
import { ConversationEngine } from "../src/conversation.ts";
import { createDeliverySaver } from "../src/restricted-context-guard.ts";

/**
 * WP-SECFIX13 (D-378): resultatet av en begrenset bakgrunnsjobb (startet fra en begrenset tur, merket av executive, eller med en kontrakt som er SECRET_RESTRICTED) går aldri til en skymodell, med begrenset-vakten AV
 * (produksjonens standard) - verken gjennom `tasks.get_task_status`, leveringsmeldingen i historikken, `jobbstatus` eller et lokalt svar bygd på det. Eieren ser fortsatt status og resultat.
 * Ekte kø, ToolGateway, MeshToolExecutor, ChatJobs, MessageStore og ConversationEngine mot embedded Postgres; bare modellene er skriptet. Syntetiske data.
 */
const T = "tenant-secfix13-sky";
const OWNER = "person-eier";
const identity = (session: string): IdentityContext => ({ person_id: OWNER, tenant_id: T, memory_space_id: "personal", session_id: session, device_id: "d-1", channel: "web", auth_strength: "active" });
const CLOUD = { provider: "anthropic", model: "claude-sonnet-5-5" };
const LOCAL = { provider: "gemma_local", model: "gemma3:4b" };
/** Nøytrale ord (klassifisereren reagerer ikke), så bare merkene avgjør hvor teksten kan gå. */
const MARKER = "merke-9001";
const RESULT = `Møtet er flyttet til torsdag, ${MARKER}.`;
const ERROR = `Kalenderen svarte ikke, ${MARKER}.`;
const ASK = "hvordan går det med jobben jeg ba om?";
const PR = "list åpne PR-er på github";

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let queue: PgTaskQueue;
let sessionNumber = 0;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix13sky-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_secfix13_sky LOGIN PASSWORD 'pw2'; GRANT jarvis_app TO jarvis_secfix13_sky;");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T}','SECFIX13','person');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}','${T}');
  `);
  app = createPool({ ...base, user: "jarvis_secfix13_sky", password: "pw2" });
  queue = new PgTaskQueue(app);
}, 240_000);
afterAll(async () => { await app?.end(); await admin?.end(); await stop?.(); }, 120_000);
/** Hver test starter med tom kø (ellers ville eldre jobber stjele `claimNext` og telle mot taket på aktive jobber). */
beforeEach(async () => { for (;;) { const t = await queue.claimNext("w-drain", 30, ["executive"]); if (!t) break; await queue.complete(T, t.task_id, "w-drain", { text: "tømt" }); } });

const quiet = () => { const a = vi.spyOn(console, "log").mockImplementation(() => undefined); const b = vi.spyOn(console, "error").mockImplementation(() => undefined); return () => { a.mockRestore(); b.mockRestore(); }; };

async function newSession(): Promise<string> {
  sessionNumber += 1;
  const id = `s-sky-${sessionNumber}`;
  await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, status, last_channel, last_device_id) VALUES ($1,$2,$3,'closed','web','d-1')", [id, T, OWNER]);
  return id;
}

/** Produksjonskoblingen: transporten og leveringen uten begrenset-vakt. */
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

/** Hva som gjør jobben begrenset. */
type Mark = "executive" | "turn" | "contract" | "none";
async function startJob(c: Chain, session: string, mark: Mark): Promise<string> {
  const r = await c.gateway.execute({
    identity: identity(session), tool_id: "tasks", action: "delegate_background_task",
    parameters: { title: "Ukerapport", prompt: mark === "contract" ? "Lag en plan for diabetesen min denne uken" : "Lag en kort rapport om uken", use_tools: true } as never,
    idempotency_key: `k-${randomUUID()}`, servingModel: LOCAL, ...(mark === "turn" ? { restrictedOrigin: true as const } : {})
  });
  expect(r.ok).toBe(true);
  return c.submitted.at(-1)!.task_id;
}
async function complete(taskId: string, mark: Mark, text = RESULT): Promise<void> {
  expect((await queue.claimNext("w-1", 30, ["executive"]))?.task_id).toBe(taskId);
  await queue.complete(T, taskId, "w-1", { text, ...(mark === "executive" ? { restricted: true } : {}) });
}
async function fail(taskId: string): Promise<void> {
  expect((await queue.claimNext("w-1", 30, ["executive"]))?.task_id).toBe(taskId);
  expect(await queue.fail(T, taskId, "w-1", ERROR)).toBe("failed");
}
const MARKS: Array<[string, Mark]> = [["merket av executive", "executive"], ["startet fra en begrenset tur", "turn"], ["kontrakten er SECRET_RESTRICTED", "contract"]];

interface Call { pref: string; sensitivity: string | undefined; messages: string[] }
interface Seen { calls: Call[]; outputs: Array<{ pref: string; output: unknown }>; turns: TurnContext[] }
const seen = (): Seen => ({ calls: [], outputs: [], turns: [] });

/** Samtalemotoren UTEN begrenset-vakten. `local`: dagstaket for sky er nådd, så verktøyturer går til den lokale modellen. `cloudFails`: første skykall feiler, og den lokale reserven gjengir det den har i konteksten. */
function engine(session: string, c: Chain, s: Seen, local = false, opts: { memory?: unknown; cloudFails?: boolean } = {}) {
  let failCloud = opts.cloudFails === true;
  const surface = resolveModelToolSurface(c.gateway, { onlyRegistered: true, includeChatDelegateTier: true });
  const statusDef = surface.find((m) => m.tool_id === "tasks" && m.action === "get_task_status")!.def;
  const github = { name: "github__list_pull_requests", description: "x", input_schema: { type: "object", properties: {} } };
  const prefOf = (input: CompleteInput): string => (input.providerPreference as string[] | undefined)?.[0] ?? "gemma_local";
  const record = (input: CompleteInput): string => { const pref = prefOf(input); s.calls.push({ pref, sensitivity: input.sensitivity, messages: input.request.messages.map((m) => String(m.content)) }); return pref; };
  const answer = (text: string, pref: string) => ({ text, usage: { input_tokens: 1, output_tokens: 1 }, provider: pref, model: "m" });
  const plain = async (input: CompleteInput) => {
    const pref = record(input);
    const last = String(input.request.messages.at(-1)?.content ?? "");
    // Den lokale modellen gjengir det den har i konteksten når eieren ber om mer.
    return answer(/fortell mer/i.test(last) && input.request.messages.some((m) => String(m.content).includes(MARKER)) ? `Ja: ${MARKER}.` : "ok", pref);
  };
  const e = new ConversationEngine({
    messages: new MessageStore(app), context: new ContextBuilder(app),
    gateway: {
      complete: plain, stream: plain,
      completeWithTools: async (input: CompleteInput, run: { executor: ToolExecutor }) => {
        const pref = record(input);
        if (failCloud && pref === "anthropic") { failCloud = false; throw new ProviderError("anthropic", "timeout", "anthropic_timeout"); }
        if (opts.cloudFails && input.request.messages.some((m) => String(m.content).includes(MARKER))) return answer(`Ja: ${MARKER}.`, pref);
        if (!/jobben/i.test(String(input.request.messages.at(-1)?.content ?? ""))) return answer("ok", pref);
        const out = await run.executor.execute({ tool_call_id: "c1", tool_name: statusDef.name, arguments: {}, provider: pref, model: "m" } as never, { tenant_id: T, idempotency_key: `k-${randomUUID()}` });
        s.outputs.push({ pref, output: out.output });
        const jobs = (out.output as { jobs?: Array<{ result_text?: string | null; status?: string }> } | null)?.jobs ?? [];
        return answer(`Status ${jobs[0]?.status}: ${jobs[0]?.result_text ?? "(ingen tekst)"}`, pref);
      }
    } as unknown as ModelGateway,
    tasks: { get: async (_i: unknown, taskId: string) => { const t = await queue.get(T, taskId); return t ? { ok: true, value: t } : { ok: false, reason: "task_not_found" }; } } as unknown as TaskService,
    worker: {} as unknown as InProcessWorker, trace: new MemoryTraceSink(), toolTurnRoute: CLOUD, newConversationAllowed: () => true,
    ...(opts.memory ? { memory: opts.memory } : {}),
    jobOrigin: { isRestricted: (i: IdentityContext, id: string) => c.jobs.isRestrictedOrigin(i, id) },
    ...(local ? { toolTurnDayCap: { cap_ore: 1, spentToday: async () => 1000 } } : {}),
    tools: {
      definitions: [statusDef, github] as never,
      executorFor: (i: IdentityContext, turn?: unknown) => { s.turns.push(turn as TurnContext); return new MeshToolExecutor(c.gateway, i, 20_000, surface, turn as never) as unknown as ToolExecutor; },
      catalog: () => "k",
      select: ({ surface: sf, text }: { surface: keyof typeof SURFACE_LIMITS; text: string }) => ({ definitions: (/\bjobben\b/i.test(text) ? [statusDef] : /\bPR\b/i.test(text) ? [github] : []) as never, limits: SURFACE_LIMITS[sf], tool_ids: /\bjobben\b/i.test(text) ? ["tasks"] : /\bPR\b/i.test(text) ? ["github"] : [] })
    }
  } as never);
  return (text: string) => e.handle(identity(session), text);
}

const rows = async (s: string) => (await admin.query("SELECT role, content, restricted FROM messages WHERE session_id = $1 ORDER BY created_at, message_id", [s])).rows as Array<{ role: string; content: string; restricted: boolean }>;
/** Alt en skymodell har fått: meldingene i hvert kall og verktøysvarene den ville fått tilbake. */
const cloudSaw = (s: Seen): string => JSON.stringify([s.calls.filter((c) => c.pref === "anthropic"), s.outputs.filter((o) => o.pref === "anthropic")]);
const sweep = async (c: Chain, session: string) => expect(await c.jobs.sweepDeliveries(identity(session))).toBeGreaterThan(0);

describe("tasks.get_task_status: en begrenset jobb holdes tilbake fra skymodeller uten begrenset-vakten", () => {
  it.each(MARKS)("fullført jobb %s: skymodellen får bare status, eieren får resultatet", async (_name, mark) => {
    const restore = quiet();
    try {
      const c = chain();
      const session = await newSession();
      const taskId = await startJob(c, session, mark);
      await complete(taskId, mark);
      const s = seen();
      await engine(session, c, s)(ASK);
      expect(s.outputs.map((o) => o.pref)).toEqual(["anthropic"]);
      const job = (s.outputs[0]!.output as { jobs: Array<Record<string, unknown>> }).jobs.find((j) => j["task_id"] === taskId)!;
      expect(job).toMatchObject({ status: "completed", result_text: null, error: null, withheld: true });
      expect(cloudSaw(s)).not.toContain(MARKER);
      // eierens egne ruter (ingen modell i løkka): uendret
      expect(await c.jobs.get(identity(session), taskId)).toMatchObject({ status: "completed", result_text: RESULT });
      const owner = await c.gateway.execute({ identity: identity(session), tool_id: "tasks", action: "get_task_status", parameters: { task_id: taskId } as never, idempotency_key: `k-${randomUUID()}` });
      expect(JSON.stringify(owner)).toContain(MARKER);
    } finally { restore(); }
  });

  it.each(MARKS.filter(([, mark]) => mark !== "executive"))("feilet jobb %s: skymodellen får verken feiltekst eller tittel", async (_name, mark) => {
    const restore = quiet();
    try {
      const c = chain();
      const session = await newSession();
      const taskId = await startJob(c, session, mark);
      await fail(taskId);
      const s = seen();
      await engine(session, c, s)(ASK);
      const job = (s.outputs[0]!.output as { jobs: Array<Record<string, unknown>> }).jobs.find((j) => j["task_id"] === taskId)!;
      expect(job).toMatchObject({ status: "failed", error: null, withheld: true });
      expect(job["title"]).not.toContain("Ukerapport");
      expect(cloudSaw(s)).not.toContain(MARKER);
    } finally { restore(); }
  });
});

describe("tasks.get_task_status: helseopplysninger bare i resultatet eller feilteksten", () => {
  it.each<[string, "completed" | "failed"]>([["resultatteksten", "completed"], ["feilteksten", "failed"]])("kun %s (ingen merker, nøytral kontrakt): skymodellen får bare status, eieren får teksten", async (_name, outcome) => {
    const restore = quiet();
    try {
      const c = chain();
      const session = await newSession();
      const taskId = await startJob(c, session, "none");
      const health = `Diagnosen er bekreftet, ${MARKER}.`;
      expect((await queue.claimNext("w-1", 30, ["executive"]))?.task_id).toBe(taskId);
      if (outcome === "completed") await queue.complete(T, taskId, "w-1", { text: health });
      else expect(await queue.fail(T, taskId, "w-1", health)).toBe("failed");
      const s = seen();
      await engine(session, c, s)(ASK);
      expect(s.outputs.map((o) => o.pref)).toEqual(["anthropic"]);
      const job = (s.outputs[0]!.output as { jobs: Array<Record<string, unknown>> }).jobs.find((j) => j["task_id"] === taskId)!;
      expect(job).toMatchObject({ status: outcome, result_text: null, error: null, withheld: true });
      expect(cloudSaw(s)).not.toContain(MARKER);
      expect(JSON.stringify(await c.jobs.get(identity(session), taskId))).toContain(MARKER);
      expect(await c.jobs.isRestrictedOrigin(identity(session), taskId)).toBe(true);
    } finally { restore(); }
  });
});

describe("leveringen og svar bygd på den holdes utenfor skyen uten begrenset-vakten", () => {
  it.each(MARKS)("levering av en jobb %s: merket begrenset, og neste verktøytur til skyen går uten den", async (_name, mark) => {
    const restore = quiet();
    try {
      const c = chain();
      const session = await newSession();
      await complete(await startJob(c, session, mark), mark);
      await sweep(c, session);
      expect((await rows(session)).map((r) => [r.content.includes(MARKER), r.restricted])).toEqual([[true, true]]);
      const s = seen();
      await engine(session, c, s)(PR);
      expect(s.calls.map((call) => call.pref)).toEqual(["anthropic"]);
      expect(cloudSaw(s)).not.toContain(MARKER);
      // bruker- og svarraden er ikke merket: eierens egne ord er uendret uten vakten
      expect((await rows(session)).slice(1).map((r) => r.restricted)).toEqual([false, false]);
    } finally { restore(); }
  });

  it("følsomt ord først etter forhåndsvisningen i et langt resultat: leveringen merkes, og neste skytur går uten den", async () => {
    const restore = quiet();
    try {
      const c = chain();
      const session = await newSession();
      const long = `${RESULT} ${"Alt gikk som ventet. ".repeat(80)}Diagnosen er bekreftet.`;
      // forutsetningen: forhåndsvisningen (leveringens tekst) er nøytral, hele resultatet er det ikke
      expect(classifyContentSensitivity({ texts: [long.slice(0, 1500)] }).sensitivity).not.toBe("SECRET_RESTRICTED");
      expect(classifyContentSensitivity({ texts: [long] }).sensitivity).toBe("SECRET_RESTRICTED");
      await complete(await startJob(c, session, "none"), "none", long);
      await sweep(c, session);
      const s = seen();
      await engine(session, c, s)(PR);
      expect(s.calls.map((call) => call.pref)).toEqual(["anthropic"]);
      expect(cloudSaw(s)).not.toContain(MARKER);
      expect((await rows(session))[0]).toMatchObject({ restricted: true });
    } finally { restore(); }
  });

  it("resultattekst som er SECRET_RESTRICTED uten merke på jobben: heller ikke en senere skytur får innholdet", async () => {
    const restore = quiet();
    try {
      const c = chain();
      const session = await newSession();
      await complete(await startJob(c, session, "none"), "none", `Diagnosen er bekreftet, ${MARKER}.`);
      await sweep(c, session);
      const s = seen();
      const say = engine(session, c, s);
      expect((await say("fortell mer om det")).reply).toContain(MARKER);
      await say("takk, det var alt");
      await say(PR);
      expect(s.calls.at(-1)!.pref).toBe("anthropic");
      expect(cloudSaw(s)).not.toContain(MARKER);
      expect((await rows(session)).slice(0, 3).map((r) => r.restricted)).toEqual([true, false, true]);
    } finally { restore(); }
  });

  /** 0 kilder, eller så mange andre i historikken at jobbkilden faller utenfor de 16 en rad kan bære. */
  it.each([["", 0], [" - også når historikken har flere kilder enn en rad kan bære", 16]])("et lokalt svar bygd på leveringen merkes også, så det ikke følger historikken til skyen senere%s", async (_name, otherSources) => {
    const restore = quiet();
    try {
      const c = chain();
      const session = await newSession();
      await complete(await startJob(c, session, "executive"), "executive");
      if (otherSources > 0) await new MessageStore(app).save(identity(session), "assistant", "Tidligere svar.", { taint: { sources: Array.from({ length: otherSources }, (_, i) => `email.kilde_${String(i).padStart(2, "0")}`) } });
      await sweep(c, session);
      const s = seen();
      const say = engine(session, c, s);
      const reply = await say("fortell mer om det");
      expect(reply.reply).toContain(MARKER);
      await say("takk, det var alt");
      await say(PR);
      expect(s.calls.at(-1)!.pref).toBe("anthropic");
      expect(cloudSaw(s)).not.toContain(MARKER);
      expect((await rows(session)).find((r) => r.content === `Ja: ${MARKER}.`)!.restricted).toBe(true);
    } finally { restore(); }
  });

  it("skykallet feiler og den lokale reserven svarer med hele historikken: svaret merkes og går ikke til skyen senere", async () => {
    const restore = quiet();
    try {
      const c = chain();
      const session = await newSession();
      await complete(await startJob(c, session, "executive"), "executive");
      await sweep(c, session);
      const s = seen();
      const say = engine(session, c, s, false, { cloudFails: true });
      const reply = await say(PR);
      expect(s.calls.map((call) => call.pref)).toEqual(["anthropic", "gemma_local"]);
      expect(reply.reply).toContain(MARKER);
      expect((await rows(session)).find((r) => r.content.startsWith(`Ja: ${MARKER}.`))!.restricted).toBe(true);
      s.calls.length = 0;
      await say("takk, det var alt");
      await say(PR);
      expect(s.calls.at(-1)!.pref).toBe("anthropic");
      expect(cloudSaw(s)).not.toContain(MARKER);
    } finally { restore(); }
  });

  it.each<[Mark, boolean]>([["executive", true], ["none", false]])("minneuttrekket etter en levering fra en jobb merket %s: strengeste nivå = %s", async (mark, strict) => {
    const restore = quiet();
    try {
      const c = chain();
      const session = await newSession();
      await complete(await startJob(c, session, mark), mark);
      await sweep(c, session);
      const floors: unknown[] = [];
      const memory = { contextFor: async () => "", ingest: async (_i: unknown, _t: string, o?: { min_sensitivity?: string }) => { floors.push(o?.min_sensitivity); } };
      await engine(session, c, seen(), false, { memory })("takk for det");
      await vi.waitFor(() => expect(floors).toHaveLength(1));
      expect(floors[0] === "SECRET_RESTRICTED").toBe(strict);
    } finally { restore(); }
  });

  it("«ny samtale» løfter ikke låsen mens leveringen er blant de siste radene", async () => {
    const restore = quiet();
    try {
      const c = chain();
      const session = await newSession();
      await complete(await startJob(c, session, "executive"), "executive");
      await sweep(c, session);
      const s = seen();
      const say = engine(session, c, s);
      expect((await say("ny samtale")).routed).toBe("fast");
      await say(PR);
      expect(s.calls.map((call) => call.pref)).not.toContain("anthropic");
    } finally { restore(); }
  });

  it("vanlige turer holder seg lokale etter leveringen (svarene merkes), til to skyverktøyturer på rad har skjøvet de merkede radene ut", async () => {
    const restore = quiet();
    try {
      const c = chain();
      const session = await newSession();
      await complete(await startJob(c, session, "executive"), "executive");
      await sweep(c, session);
      const s = seen();
      const say = engine(session, c, s);
      for (const text of ["hei", "takk", "fint", "ok da", "god dag", "hva nå"]) await say(text);
      expect(s.calls.map((call) => call.sensitivity)).toEqual(Array(6).fill("SECRET_RESTRICTED"));
      expect((await rows(session)).filter((r) => r.role === "assistant").every((r) => r.restricted)).toBe(true);
      await say(PR);
      await say(PR);
      await say("videre");
      // WP-SECFIX15: låsen opphører, men svarene bærer fortsatt jobbkilden, så nivået holder seg PRIVATE (ingen gratis skymodell) til «ny samtale».
      expect(s.calls.slice(6).map((call) => [call.pref, call.sensitivity])).toEqual([["anthropic", "PRIVATE"], ["anthropic", "PRIVATE"], ["gemma_local", "PRIVATE"]]);
      expect(cloudSaw(s)).not.toContain(MARKER);
    } finally { restore(); }
  });

  it("«ny samtale» avslutter kjeden, men de to første meldingene etterpå er fortsatt lokale", async () => {
    const restore = quiet();
    try {
      const c = chain();
      const session = await newSession();
      await complete(await startJob(c, session, "executive"), "executive");
      await sweep(c, session);
      const s = seen();
      const say = engine(session, c, s);
      for (const text of ["hei", "takk", "ny samtale", "hei igjen", "en til", "og en til", PR]) await say(text);
      expect(s.calls.slice(2).map((call) => [call.pref, call.sensitivity])).toEqual([["gemma_local", "SECRET_RESTRICTED"], ["gemma_local", "SECRET_RESTRICTED"], ["gemma_local", "PUBLIC_OR_LOW_SENSITIVITY"], ["anthropic", "PRIVATE"]]);
      expect(cloudSaw(s)).not.toContain(MARKER);
    } finally { restore(); }
  });

  it.each<[string, string[], string[]]>([
    ["to regelbaserte kommandoer skyver også de merkede radene ut", ["hei", "hjelp", "hjelp", "videre"], ["SECRET_RESTRICTED", "PUBLIC_OR_LOW_SENSITIVITY"]],
    ["en kommando før «ny samtale»: bare den første meldingen etterpå er lokal", ["hjelp", "ny samtale", "hei", "takk"], ["SECRET_RESTRICTED", "PUBLIC_OR_LOW_SENSITIVITY"]],
    ["en senere følsom melding henter de merkede radene inn igjen, og kjeden starter på nytt", ["hei", "hjelp", "hjelp", "videre", "Jeg har diabetes", "takk", "hei", "og"], ["SECRET_RESTRICTED", "PUBLIC_OR_LOW_SENSITIVITY", "SECRET_RESTRICTED", "SECRET_RESTRICTED", "SECRET_RESTRICTED", "SECRET_RESTRICTED"]]
  ])("%s", async (_name, texts, levels) => {
    const restore = quiet();
    try {
      const c = chain();
      const session = await newSession();
      await complete(await startJob(c, session, "executive"), "executive");
      await sweep(c, session);
      const s = seen();
      const say = engine(session, c, s);
      for (const text of texts) await say(text);
      expect(s.calls.map((call) => call.sensitivity)).toEqual(levels);
    } finally { restore(); }
  });

  it("en lokal modell leser en begrenset jobb: turens minnegulv settes, svaret merkes, og neste skytur går uten det", async () => {
    const restore = quiet();
    try {
      const c = chain();
      const session = await newSession();
      await complete(await startJob(c, session, "executive"), "executive");
      const local = seen();
      const reply = await engine(session, c, local, true)(ASK);
      expect(local.outputs.map((o) => o.pref)).not.toContain("anthropic");
      expect(reply.reply).toContain(MARKER);
      expect(local.turns.at(-1)).toMatchObject({ restricted: true, memory_floor: "special" });
      expect((await rows(session)).map((r) => r.restricted)).toEqual([false, true]);
      const s = seen();
      await engine(session, c, s)(PR);
      expect(s.calls.map((call) => call.pref)).toEqual(["anthropic"]);
      expect(cloudSaw(s)).not.toContain(MARKER);
    } finally { restore(); }
  });

  it("«jobbstatus <id>» for en begrenset jobb: eieren får resultatet, svaret merkes, og neste skytur går uten det", async () => {
    const restore = quiet();
    try {
      const c = chain();
      const session = await newSession();
      const taskId = await startJob(c, session, "turn");
      await complete(taskId, "turn");
      const s = seen();
      const say = engine(session, c, s);
      const reply = await say(`jobbstatus ${taskId}`);
      expect(reply.routed).toBe("fast");
      expect(reply.reply).toContain(MARKER);
      expect((await rows(session)).map((r) => r.restricted)).toEqual([false, true]);
      await say(PR);
      expect(s.calls.map((call) => call.pref)).toEqual(["anthropic"]);
      expect(cloudSaw(s)).not.toContain(MARKER);
    } finally { restore(); }
  });
});

describe("en delegering modellen gjør selv i en tur med minnegulv, uten begrenset-vakten", () => {
  it.each<[string, "special" | undefined]>([["med minnegulv: jobben får restricted_origin", "special"], ["uten: uendret", undefined]])("%s", async (_name, floor) => {
    const restore = quiet();
    try {
      const c = chain();
      const session = await newSession();
      const surface = resolveModelToolSurface(c.gateway, { onlyRegistered: true, includeChatDelegateTier: true });
      const delegate = surface.find((m) => m.tool_id === "tasks" && m.action === "delegate_background_task")!.def;
      const turn = createTurnContext("web_chat", "start en jobb");
      if (floor) turn.memory_floor = floor;
      const out = await new MeshToolExecutor(c.gateway, identity(session), 20_000, surface, turn).execute(
        { tool_call_id: "c1", tool_name: delegate.name, arguments: { title: "Ukerapport", prompt: "Lag en kort rapport om uken", use_tools: true }, provider: LOCAL.provider, model: LOCAL.model },
        { tenant_id: T, idempotency_key: `k-${randomUUID()}` }
      );
      expect(out.output).not.toHaveProperty("confirmation_id");
      expect(c.submitted).toHaveLength(1);
      expect((c.submitted[0]!.input.data as Record<string, unknown>)["restricted_origin"]).toBe(floor ? true : undefined);
    } finally { restore(); }
  });
});

describe("kontroll: en ubegrenset jobb er uendret", () => {
  it("skymodellen får resultatet, leveringen lagres umerket og følger historikken", async () => {
    const restore = quiet();
    try {
      const c = chain();
      const session = await newSession();
      const taskId = await startJob(c, session, "none");
      await complete(taskId, "none");
      const s = seen();
      const say = engine(session, c, s);
      await say(ASK);
      expect(s.outputs.map((o) => o.pref)).toEqual(["anthropic"]);
      expect(cloudSaw(s)).toContain(MARKER);
      await sweep(c, session);
      expect((await rows(session)).every((r) => r.restricted === false)).toBe(true);
      s.calls.length = 0;
      await say(PR);
      expect(cloudSaw(s)).toContain(MARKER);
      const fast = await say(`jobbstatus ${taskId}`);
      expect(fast.routed).toBe("fast");
      expect((await rows(session)).every((r) => r.restricted === false)).toBe(true);
    } finally { restore(); }
  });
});
