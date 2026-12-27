import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { ContextBuilder, MessageStore, createPool, runMigrations, withTenantTransaction } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { ExecutiveService, ExecutiveTransport, executiveToolDefinitions } from "@jarvis/executive";
import { GovernanceTransport, governanceToolDefinitions } from "@jarvis/governance";
import { MemoryTraceSink, ModelGateway, NoEligibleProviderError } from "@jarvis/model-gateway";
import { OwnerControlsTransport, ownerControlsToolDefinitions } from "@jarvis/owner-controls";
import { ProviderError, type ModelProviderAdapter, type ModelRequest, type ModelResult, type StreamHandler } from "@jarvis/provider-adapters";
import { SituationsTransport, situationsToolDefinitions } from "@jarvis/situations";
import type { InProcessWorker, TaskService } from "@jarvis/tasks";
import {
  KnowledgeSearchTransport, MemorySearchTransport, MeshToolExecutor, buildToolManifest, firstWaveTools, homeAssistantTools, knowledgeToolDefinitions, memoryToolDefinitions, resolveModelToolSurface, selectSurfaceTools,
  type Surface, type ToolDefinition, type ToolGateway, type TurnContext
} from "@jarvis/tool-gateway";
import { TasksDelegateTransport, tasksDelegateToolDefinitions } from "../src/chat-jobs.ts";
import { ConversationEngine } from "../src/conversation.ts";
import { rowsVisibleOnChannel } from "../src/history-levels.ts";
import { RunRateTransport, runRateToolDefinitions } from "../src/run-rate.ts";

/**
 * WP-SECFIX21: brukerraden står som «ikke ferdig avgjort» (`messages.turn_pending`) til turen den hører til er ferdig. Så lenge merket står, behandler andre kanaler enn eierflatene raden som begrenset.
 * Ekte ConversationEngine, ModelGateway, MessageStore, verktøyutvalg og MeshToolExecutor mot embedded Postgres; bare leverandørene, minnet og verktøysvarene er skriptet. Rekkefølgen styres med porter, aldri med ventetid. Syntetiske data.
 */
const T = "tenant-secfix21";
const OWNER = "person-eier";
const ROUTE = { provider: "anthropic", model: "claude-sonnet-5-5" };
const FREE = "gemma_hosted";
const NOTE = "vises ikke på denne kanalen";
/** Minnetreff merket særlig følsomt uten at teksten selv sier noe: turen blir lokal og begrenset. */
const MEMORY_ASK = "kapittel sju: hva vet du?";
const PLAIN = "hva synes du om grønn te?";
const HIGH_IMPACT = "Stor beslutning: bør vi bygge om arkitekturen i testprosjektet?";
const COUNCIL_ASK = "bruk AI-rådet: bør vi male gjerdet?";
const MEMORY_HIT = [{ space: "personal", sensitivity: "special", subject: "x", content: "y" }];
type Channel = IdentityContext["channel"];
const NON_OWNER = ["voice", "telegram", "watch"] as const;
const identityOf = (session: string, channel: Channel): IdentityContext => ({ person_id: OWNER, tenant_id: T, memory_space_id: "personal", session_id: session, device_id: "d-21", channel, auth_strength: "active" });

/** Samme verktøyflate som produksjonen (lesenivået krever at hele settet er registrert). */
function productionDefinitions(): ToolDefinition[] {
  const fakeGw = { list: () => [], health: new Map(), hasSecret: async () => true } as unknown as ToolGateway;
  return firstWaveTools({}, {
    additionalTools: [
      ...homeAssistantTools({ invoke: async () => ({}) } as never),
      ...executiveToolDefinitions(new ExecutiveTransport(new ExecutiveService(fakeGw))),
      ...ownerControlsToolDefinitions(new OwnerControlsTransport({} as never, fakeGw)),
      ...governanceToolDefinitions(new GovernanceTransport({} as never)),
      ...situationsToolDefinitions(new SituationsTransport({} as never, {} as never)),
      ...memoryToolDefinitions(new MemorySearchTransport({} as never, {} as never)),
      ...knowledgeToolDefinitions(new KnowledgeSearchTransport({} as never)),
      ...tasksDelegateToolDefinitions(new TasksDelegateTransport({} as never, {} as never)),
      ...runRateToolDefinitions(new RunRateTransport({} as never))
    ]
  });
}
const defs = productionDefinitions();
const trustOf = new Map(defs.map((d) => [`${d.tool_id}.${d.action}`, d.output_trust]));
const manifest = buildToolManifest(defs);
const mappings = resolveModelToolSurface({ list: () => defs } as unknown as ToolGateway, { includeChatReadTier: true, includeChatActTier: true, includeChatDelegateTier: true });
const nameOf = (key: string): string => {
  const found = mappings.find((m) => `${m.tool_id}.${m.action}` === key)?.def.name;
  if (!found) throw new Error(`verktøy mangler: ${key}`);
  return found;
};

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let sessionNumber = 0;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix21-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_secfix21 LOGIN PASSWORD 'pw2'; GRANT jarvis_app TO jarvis_secfix21;");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T}','SECFIX21','person'), ('${T}-b','SECFIX21 B','person');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}','${T}');
  `);
  app = createPool({ ...base, user: "jarvis_secfix21", password: "pw2" });
}, 240_000);
afterAll(async () => { await app?.end(); await admin?.end(); await stop?.(); }, 120_000);

const quiet = async (run: () => Promise<void>): Promise<void> => {
  const spies = [vi.spyOn(console, "log").mockImplementation(() => undefined), vi.spyOn(console, "error").mockImplementation(() => undefined), vi.spyOn(console, "warn").mockImplementation(() => undefined)];
  try { await run(); } finally { for (const s of spies) s.mockRestore(); }
};

async function newSession(): Promise<string> {
  sessionNumber += 1;
  const id = `s-21-${sessionNumber}`;
  await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, status, last_channel, last_device_id) VALUES ($1,$2,$3,'closed','web','d-21')", [id, T, OWNER]);
  return id;
}

interface UserRow { content: string; turn_pending: boolean; turn_restricted: boolean }
const userRows = async (session: string): Promise<UserRow[]> =>
  (await admin.query("SELECT content, turn_pending, turn_restricted FROM messages WHERE session_id = $1 AND role = 'user' ORDER BY created_at, message_id", [session])).rows as UserRow[];
const assistantRows = async (session: string): Promise<Array<{ content: string; turn_restricted: boolean; turn_pending: boolean }>> =>
  (await admin.query("SELECT content, turn_restricted, turn_pending FROM messages WHERE session_id = $1 AND role = 'assistant' ORDER BY created_at, message_id", [session])).rows as Array<{ content: string; turn_restricted: boolean; turn_pending: boolean }>;

interface Call { provider: string; system: string; messages: Array<{ role: string; content: string }> }
const seen = (calls: Call[]): string => calls.map((c) => `${c.system}\n${c.messages.map((m) => m.content).join("\n")}`).join("\n");

/** Porter: `hold(nøkkel)` stopper det første anropet med nøkkelen til `release()`; `reached` er løst når det er kommet dit. */
function gateBook() {
  const gates = new Map<string, { arrived: () => void; released: Promise<void> }>();
  return {
    hold(key: string): { reached: Promise<void>; release: () => void } {
      let arrived!: () => void;
      let release!: () => void;
      const reached = new Promise<void>((resolve) => { arrived = resolve; });
      const released = new Promise<void>((resolve) => { release = resolve; });
      gates.set(key, { arrived, released });
      return { reached, release };
    },
    async pass(key: string): Promise<void> {
      const gate = gates.get(key);
      if (!gate) return;
      gates.delete(key);
      gate.arrived();
      await gate.released;
    }
  };
}

interface Ask { channel?: Channel; tool?: string; reply?: string; failAfterTool?: boolean; cancel?: boolean; interrupt?: boolean; stream?: boolean }
interface Options {
  outputs?: ReadonlyMap<string, unknown>;
  markFails?: boolean;
  /** `markTurnRestricted` svarer nei så mange ganger før den virker. */
  markFailures?: number;
  releaseFails?: boolean;
  /** Minnet feiler for meldinger som inneholder denne teksten. */
  memoryFails?: string;
  contextFails?: boolean;
  taskFails?: boolean;
  council?: "ok" | "unanswered" | "throws";
  spentOre?: number;
  localDown?: boolean;
  egressDeny?: boolean;
}

const lastUserText = (req: ModelRequest): string => String([...req.messages].reverse().find((m) => m.role === "user")?.content ?? "");
const costPool = (spent: number): pg.Pool => {
  const client = { query: async (sql: string) => (typeof sql === "string" && sql.includes("FROM cost_events") ? { rows: [{ spent }] } : { rows: [] }), release: () => undefined };
  return { connect: async () => client } as unknown as pg.Pool;
};
const councilStub = (mode: "ok" | "unanswered" | "throws") => ({
  run: async () => {
    if (mode === "unanswered") throw new NoEligibleProviderError("syntetisk: ingen medlem");
    if (mode === "throws") throw new Error("syntetisk rådsfeil");
    return {
      council_id: "council-21", decision: "Rådets vurdering", consensus_status: "CONSENSUS", supporting_models: ["anthropic"], dissenting_models: [], key_evidence: [], key_disagreements: [], risk_summary: "", confidence: 80,
      recommended_action: "", provenance: { council_id: "council-21", full_council: false, requested_members: [], unavailable_members: [], round1: [], round2: [], round3: [], synthesis_provider: "anthropic" }
    };
  }
});

/** Én økt gjennom den ekte motoren. */
function chat(session: string, opts: Options = {}) {
  const gates = gateBook();
  const calls: Call[] = [];
  const plans = new Map<string, Ask>();
  const ingests: Array<{ text: string; recent: string[]; level?: string }> = [];
  const ingestWaiters = new Map<string, () => void>();
  const usage = { input_tokens: 1, output_tokens: 1 };
  const next = (provider: string, model: string, req: ModelRequest, onEvent?: StreamHandler): ModelResult => {
    const plan = plans.get(lastUserText(req)) ?? {};
    calls.push({ provider, system: String(req.system ?? ""), messages: req.messages.map((m) => ({ role: m.role, content: String(m.content) })) });
    const afterTool = (req.tool_exchanges ?? []).length > 0;
    if (plan.failAfterTool && afterTool) throw new ProviderError(provider, "server", "syntetisk feil");
    if (plan.cancel) throw new ProviderError(provider, "cancelled", "syntetisk avbrudd");
    if (plan.interrupt && onEvent) {
      onEvent({ type: "text_delta", text: "delvis " });
      throw new ProviderError(provider, "server", "syntetisk brudd");
    }
    const wanted = plan.tool ? nameOf(plan.tool) : undefined;
    const offered = wanted ? req.tools?.find((t) => t.name === wanted) : undefined;
    if (wanted && offered && !afterTool) {
      return { text: "", provider, model, usage, latency_ms: 1, tool_calls: [{ tool_call_id: `c-${calls.length}`, tool_name: wanted, arguments: argsFor(offered.input_schema as Record<string, unknown>), provider, model }] } as unknown as ModelResult;
    }
    return { text: plan.reply ?? "ok", provider, model, usage, latency_ms: 1 } as unknown as ModelResult;
  };
  const serve = async (name: string, model: string, req: ModelRequest, onEvent?: StreamHandler): Promise<ModelResult> => {
    await gates.pass(`model:${lastUserText(req)}`);
    return next(name, model, req, onEvent);
  };
  const adapter = (name: string, model: string, up: boolean): ModelProviderAdapter =>
    ({ name, model, available: () => up, complete: async (r: ModelRequest) => serve(name, model, r), stream: async (r: ModelRequest, onEvent: StreamHandler) => serve(name, model, r, onEvent) }) as unknown as ModelProviderAdapter;
  const denyingEgress = { mode: "enforce", evaluate: async () => ({ block: true, reason: "provider_disabled" }), authorize: async () => ({ block: true, reason: "provider_disabled" }) };
  const gateway = new ModelGateway({
    pool: costPool(opts.spentOre ?? 0), trace: new MemoryTraceSink(),
    providers: [adapter("gemma_local", "gemma-local", !opts.localDown), adapter(FREE, "gemma-4-26b-a4b-it", true), adapter("anthropic", ROUTE.model, true)],
    ...(opts.egressDeny ? { aiEgress: denyingEgress as never } : {})
  });
  const toolGateway = {
    get: () => undefined,
    execute: async (req: { tool_id: string; action: string }) => {
      const key = `${req.tool_id}.${req.action}`;
      return { ok: true as const, data: opts.outputs?.get(key) ?? { items: [{ name: "oppføring" }] }, output_trust: trustOf.get(key) ?? "untrusted", deduplicated: false };
    }
  } as unknown as ToolGateway;
  const store = new MessageStore(app);
  if (opts.markFails) store.markTurnRestricted = async () => false;
  if (opts.markFailures !== undefined) {
    const real = store.markTurnRestricted.bind(store);
    let left = opts.markFailures;
    store.markTurnRestricted = async (identity, id) => (left-- > 0 ? false : real(identity, id));
  }
  if (opts.releaseFails) store.settleTurn = async () => { throw new Error("syntetisk feil ved frigjøring"); };
  const builder = new ContextBuilder(app);
  const engine = new ConversationEngine({
    messages: store,
    context: opts.contextFails ? { build: async () => { throw new Error("syntetisk kontekstfeil"); } } : builder,
    gateway,
    tasks: {
      create: async () => ({ ok: true, value: { task_id: "t-2" } }),
      cancel: async () => ({ ok: true, value: { cancelled: true, outcome: "cancelled" } }),
      get: async (_i: unknown, id: string) => {
        if (opts.taskFails) throw new Error("syntetisk oppslagsfeil");
        return { ok: true, value: { task_id: id, status: "completed" } };
      }
    } as unknown as TaskService,
    worker: {} as unknown as InProcessWorker, trace: new MemoryTraceSink(),
    ...(opts.council ? { council: councilStub(opts.council) } : {}),
    toolTurnRoute: ROUTE,
    newConversationAllowed: () => true,
    costReport: { run: async () => "Rapport klar, merke-2126." },
    memory: {
      contextFor: async () => "",
      contextWithMeta: async (_i: unknown, userText: string) => {
        await gates.pass(`routing:${userText}`);
        if (opts.memoryFails !== undefined && userText.includes(opts.memoryFails)) throw new Error("syntetisk minnefeil");
        return { text: "", spaces: [], sensitivities: userText.includes("kapittel sju") ? ["special"] : [] };
      },
      ingest: async (_i: unknown, userText: string, o?: { recent_turns?: Array<{ content: string }>; min_sensitivity?: string }) => {
        ingests.push({ text: userText, recent: (o?.recent_turns ?? []).map((r) => r.content), ...(o?.min_sensitivity ? { level: o.min_sensitivity } : {}) });
        ingestWaiters.get(userText)?.();
      }
    },
    delegateBackground: { run: async () => ({ started: true, reply: "Startet.", cloud: false }) },
    tools: {
      definitions: mappings.map((m) => m.def),
      executorFor: (i: IdentityContext, turn?: unknown) => new MeshToolExecutor(toolGateway, i, 20_000, mappings, turn as TurnContext, { manifest }),
      catalog: () => "",
      select: ({ surface, text, recent_owner_messages }: { surface: Surface; text: string; recent_owner_messages?: readonly string[] }) => {
        const s = selectSurfaceTools(surface, text, mappings, { recent_owner_messages: recent_owner_messages ?? [] });
        return { definitions: s.selected.map((m) => m.def), limits: s.limits, tool_ids: s.selected.map((m) => m.tool_id), ...(s.min_sensitivity ? { min_sensitivity: s.min_sensitivity } : {}) };
      }
    }
  } as never);
  return {
    gates, ingests,
    /** Uttrekket går etter svaret (fire-and-forget): venter til det er kalt for akkurat denne meldingen. */
    async ingested(text: string): Promise<{ text: string; recent: string[]; level?: string }> {
      if (!ingests.some((i) => i.text === text)) await new Promise<void>((resolve) => ingestWaiters.set(text, resolve));
      return ingests.find((i) => i.text === text)!;
    },
    async say(text: string, ask: Ask = {}): Promise<{ reply: string; routed: string; calls: Call[] }> {
      plans.set(text, ask);
      const from = calls.length;
      const result = await engine.handle(identityOf(session, ask.channel ?? "web"), text, ask.stream ? () => undefined : undefined);
      return { reply: result.reply, routed: result.routed, calls: calls.slice(from) };
    }
  };
}

/** Gyldige, syntetiske verdier for verktøyets påkrevde felt (gatewayen validerer argumentene mot skjemaet). */
function argsFor(schema: Record<string, unknown> | undefined): Record<string, unknown> {
  const properties = (schema?.["properties"] ?? {}) as Record<string, { type?: string; enum?: unknown[] }>;
  return Object.fromEntries(((schema?.["required"] ?? []) as string[]).map((key) => {
    const p = properties[key] ?? {};
    const value = p.enum?.[0] ?? (p.type === "number" || p.type === "integer" ? 1 : p.type === "boolean" ? false : p.type === "array" ? [] : p.type === "object" ? {} : "syntetisk");
    return [key, value];
  }));
}

describe("raden holdes unna andre kanaler til turen er ferdig", () => {
  it.each(NON_OWNER)("mens turen pågår får %s ikke brukerraden; etter en ubegrenset tur får kanalen den", async (channel) => {
    await quiet(async () => {
      const session = await newSession();
      const s = chat(session);
      const gate = s.gates.hold(`routing:${PLAIN}`);
      const web = s.say(PLAIN);
      await gate.reached;
      const during = await s.say("takk", { channel });
      expect(seen(during.calls)).not.toContain(PLAIN);
      expect(during.calls[0]!.system).toContain(NOTE);
      expect((await userRows(session))[0]).toEqual({ content: PLAIN, turn_pending: true, turn_restricted: false });
      gate.release();
      await web;
      expect((await userRows(session)).map((r) => r.turn_pending)).toEqual([false, false]);
      const after = await s.say("takk", { channel });
      expect(seen(after.calls)).toContain(PLAIN);
      expect(after.calls[0]!.system).not.toContain(NOTE);
    });
  });

  it.each(NON_OWNER)("en begrenset tur får %s verken mens den pågår eller etterpå", async (channel) => {
    await quiet(async () => {
      const session = await newSession();
      const s = chat(session);
      const gate = s.gates.hold(`routing:${MEMORY_ASK}`);
      const web = s.say(MEMORY_ASK);
      await gate.reached;
      expect(seen((await s.say("takk", { channel })).calls)).not.toContain(MEMORY_ASK);
      gate.release();
      await web;
      expect((await userRows(session))[0]).toEqual({ content: MEMORY_ASK, turn_pending: false, turn_restricted: true });
      expect(seen((await s.say("takk", { channel })).calls)).not.toContain(MEMORY_ASK);
    });
  });

  it("merket står til turen er ferdig, ikke bare til ruten er valgt: et verktøysvar kan begrense turen sent", async () => {
    await quiet(async () => {
      const session = await newSession();
      const ask = "søk i minnet etter hytta";
      const s = chat(session, { outputs: new Map([["memory.search", MEMORY_HIT]]) });
      const gate = s.gates.hold(`model:${ask}`);
      const web = s.say(ask, { tool: "memory.search" });
      await gate.reached;
      expect((await userRows(session))[0]).toEqual({ content: ask, turn_pending: true, turn_restricted: false });
      expect(seen((await s.say("takk", { channel: "voice" })).calls)).not.toContain(ask);
      gate.release();
      await web;
      expect((await userRows(session))[0]).toEqual({ content: ask, turn_pending: false, turn_restricted: true });
      expect(seen((await s.say("takk", { channel: "voice" })).calls)).not.toContain(ask);
    });
  });

  it("flere uferdige turer: hver kanal får bare sine egne uferdige rader", async () => {
    await quiet(async () => {
      const session = await newSession();
      const s = chat(session);
      const other = "hva synes du om svart te?";
      const first = s.gates.hold(`routing:${PLAIN}`);
      const web = s.say(PLAIN);
      await first.reached;
      const second = s.gates.hold(`routing:${other}`);
      const telegram = s.say(other, { channel: "telegram" });
      await second.reached;
      const voice = seen((await s.say("takk", { channel: "voice" })).calls);
      expect(voice).not.toContain(PLAIN);
      expect(voice).not.toContain(other);
      const own = seen((await s.say("hei", { channel: "telegram" })).calls);
      expect(own).toContain(other);
      expect(own).not.toContain(PLAIN);
      const owner = seen((await s.say("takk")).calls);
      expect(owner).toContain(PLAIN);
      expect(owner).toContain(other);
      first.release();
      second.release();
      await Promise.all([web, telegram]);
    });
  });

  it("svaret som har en annen uferdig rad i konteksten holdes unna andre kanaler; en tur alene merker ikke eget svar", async () => {
    await quiet(async () => {
      const session = await newSession();
      const s = chat(session);
      await s.say("hei på deg", { reply: "hei" });
      expect((await assistantRows(session))[0]).toEqual({ content: "hei", turn_restricted: false, turn_pending: false });
      const gate = s.gates.hold(`routing:${PLAIN}`);
      const first = s.say(PLAIN);
      await gate.reached;
      await s.say("hva mente jeg nå?", { reply: "svar-merke-2101" });
      expect((await assistantRows(session)).find((r) => r.content.startsWith("svar-merke-2101"))?.turn_restricted).toBe(true);
      gate.release();
      await first;
      expect(seen((await s.say("takk", { channel: "voice" })).calls)).not.toContain("svar-merke-2101");
    });
  });

  it("minneuttrekket av en tur på en annen kanal får ikke uferdige rader som tidligere turer", async () => {
    await quiet(async () => {
      const session = await newSession();
      const s = chat(session);
      await s.say("hei på deg", { reply: "hei" });
      const gate = s.gates.hold(`routing:${PLAIN}`);
      const web = s.say(PLAIN);
      await gate.reached;
      await s.say("jeg liker svart te", { channel: "voice" });
      await vi.waitFor(() => expect(s.ingests.some((i) => i.text === "jeg liker svart te")).toBe(true));
      const recent = s.ingests.find((i) => i.text === "jeg liker svart te")!.recent.join("\n");
      expect(recent).not.toContain(PLAIN);
      gate.release();
      await web;
    });
  });
});

describe("avbrutt før turen er avgjort: raden blir stående skjult", () => {
  const ABORTS: ReadonlyArray<readonly [string, string, Options]> = [
    ["minnet feiler", PLAIN, { memoryFails: PLAIN }],
    ["konteksten kan ikke bygges", PLAIN, { contextFails: true }],
    ["raden kan ikke merkes", MEMORY_ASK, { markFails: true }],
    ["oppslaget bak en kommando feiler", "jobbstatus t-1", { taskFails: true }],
    ["rådet faller gjennom og samtalen feiler", HIGH_IMPACT, { council: "unanswered", memoryFails: HIGH_IMPACT }]
  ];

  it.each(ABORTS)("%s: eierflaten ser raden, andre kanaler aldri", async (_name, ask, options) => {
    await quiet(async () => {
      const session = await newSession();
      await expect(chat(session, options).say(ask)).rejects.toThrow();
      expect((await userRows(session)).map((r) => [r.content, r.turn_pending])).toEqual([[ask, true]]);
      const s = chat(session);
      for (const channel of NON_OWNER) expect(seen((await s.say("takk", { channel })).calls), channel).not.toContain(ask);
      expect(seen((await s.say("takk")).calls)).toContain(ask);
    });
  });

  it("kan merket ikke fjernes, får eieren svaret likevel og raden blir stående skjult; loggen har ikke innholdet", async () => {
    await quiet(async () => {
      const session = await newSession();
      const s = chat(session, { releaseFails: true });
      expect((await s.say(PLAIN)).reply).toBe("ok");
      const logged = vi.mocked(console.error).mock.calls.map((c) => c.join(" ")).filter((line) => line.includes("secfix21_turn_release_failed"));
      expect(logged).toHaveLength(1);
      expect(logged[0]).not.toContain(PLAIN);
      expect((await userRows(session))[0]).toEqual({ content: PLAIN, turn_pending: true, turn_restricted: false });
      expect(seen((await s.say("takk", { channel: "voice" })).calls)).not.toContain(PLAIN);
    });
  });
});

describe("minneuttrekket av en annen tur med en uferdig rad foran seg holdes på strengeste nivå", () => {
  const LATER = "og kaffe, da?";

  it("mens den andre turen ikke er avgjort: uttrekket får SECRET_RESTRICTED (eierflaten ser raden som før)", async () => {
    await quiet(async () => {
      const session = await newSession();
      const s = chat(session);
      const gate = s.gates.hold(`routing:${PLAIN}`);
      const first = s.say(PLAIN);
      await gate.reached;
      await s.say(LATER);
      expect(await s.ingested(LATER)).toMatchObject({ level: "SECRET_RESTRICTED", recent: [PLAIN] });
      gate.release();
      await first;
    });
  });

  it("ble den andre turen avbrutt før avgjørelsen: nivået holdes strengt", async () => {
    await quiet(async () => {
      const session = await newSession();
      const s = chat(session, { memoryFails: PLAIN });
      await expect(s.say(PLAIN)).rejects.toThrow("syntetisk minnefeil");
      await s.say(LATER);
      expect((await s.ingested(LATER)).level).toBe("SECRET_RESTRICTED");
    });
  });

  it("kontroll: når den andre turen er ferdig og ubegrenset, er uttrekkets nivå som før", async () => {
    await quiet(async () => {
      const session = await newSession();
      const s = chat(session);
      await s.say(PLAIN);
      await s.say(LATER);
      const seenByIngest = await s.ingested(LATER);
      expect(seenByIngest.level).toBeUndefined();
      expect(seenByIngest.recent).toContain(PLAIN);
    });
  });
});

describe("turen er avgjort, men begrensningen kunne ikke merkes underveis", () => {
  const ask = "søk i minnet etter hytta";
  const late: Options = { outputs: new Map([["memory.search", MEMORY_HIT]]) };

  it.each([
    ["merkingen lykkes ved frigjøringen: merket og frigjort", 1, { turn_pending: false, turn_restricted: true }],
    ["merkingen feiler hver gang: raden blir stående skjult", Number.POSITIVE_INFINITY, { turn_pending: true, turn_restricted: false }]
  ] as const)("%s", async (_name, failures, expected) => {
    await quiet(async () => {
      const session = await newSession();
      await expect(chat(session, { ...late, markFailures: failures }).say(ask, { tool: "memory.search" })).rejects.toThrow("restricted_marking_failed");
      expect((await userRows(session))[0]).toEqual({ content: ask, ...expected });
      expect(seen((await chat(session).say("takk", { channel: "voice" })).calls)).not.toContain(ask);
    });
  });
});

interface Ending { ask: string; options?: Options; turn?: Ask; routed?: string; restricted?: boolean }
const ENDINGS: ReadonlyArray<readonly [string, Ending]> = [
  ["hurtigkommando", { ask: "hjelp", routed: "fast" }],
  ["rapportkommando", { ask: "run-rate", routed: "fast", restricted: true }],
  ["ny samtale", { ask: "ny samtale", routed: "fast" }],
  ["bakgrunnsjobb", { ask: "oppsummer uka i bakgrunnen", routed: "fast" }],
  ["jobbstatus", { ask: "jobbstatus t-1", routed: "fast" }],
  ["vanlig svar", { ask: PLAIN, routed: "model" }],
  ["begrenset svar", { ask: MEMORY_ASK, routed: "model", restricted: true }],
  ["verktøy", { ask: "vis selskapene", turn: { tool: "business.find_companies" }, routed: "model" }],
  ["råd", { ask: COUNCIL_ASK, options: { council: "ok" }, routed: "model" }],
  ["råd uten oppsett", { ask: COUNCIL_ASK, routed: "blocked" }],
  ["råd uten svar", { ask: COUNCIL_ASK, options: { council: "unanswered" }, routed: "blocked" }],
  ["råd som faller gjennom til samtale", { ask: HIGH_IMPACT, options: { council: "unanswered" }, routed: "model" }],
  ["budsjettstopp", { ask: PLAIN, options: { spentOre: 400_000 }, routed: "blocked" }],
  ["ingen lokal modell", { ask: MEMORY_ASK, options: { localDown: true }, routed: "blocked", restricted: true }],
  ["AI-grensen nekter", { ask: PLAIN, options: { egressDeny: true }, routed: "blocked" }],
  ["avbrutt av bruker", { ask: PLAIN, turn: { cancel: true }, routed: "model" }],
  ["strøm avbrutt", { ask: PLAIN, turn: { interrupt: true, stream: true }, routed: "model" }],
  ["feil etter avgjørelsen", { ask: "vis selskapene", turn: { tool: "business.find_companies", failAfterTool: true } }],
  ["rådet feiler uventet", { ask: COUNCIL_ASK, options: { council: "throws" } }]
];

describe("hver avslutningsvei frigjør raden", () => {
  it.each(ENDINGS)("%s", async (_name, c) => {
    await quiet(async () => {
      const session = await newSession();
      const s = chat(session, c.options);
      if (c.routed === undefined) await expect(s.say(c.ask, c.turn)).rejects.toThrow();
      else expect((await s.say(c.ask, c.turn)).routed).toBe(c.routed);
      expect(await userRows(session)).toEqual([{ content: c.ask, turn_pending: false, turn_restricted: c.restricted === true }]);
      expect((await assistantRows(session)).every((r) => r.turn_pending === false)).toBe(true);
    });
  });

  it("også når meldingen inneholdt en hemmelighet", async () => {
    await quiet(async () => {
      const session = await newSession();
      const secret = ["ghp", "_", "a1b2".repeat(9)].join("");
      await chat(session).say(`nøkkelen er ${secret}`);
      const rows = await userRows(session);
      expect(rows.map((r) => r.turn_pending)).toEqual([false]);
      expect(rows[0]!.content).not.toContain(secret);
    });
  });
});

describe("kanalfilteret", () => {
  const rows = [
    { role: "user", content: "eldre spørsmål" },
    { role: "assistant", content: "eldre svar" },
    { role: "user", content: "uferdig spørsmål", turn_pending: true },
    { role: "assistant", content: "svaret etterpå" }
  ];
  const contents = (channel: Channel, list: Array<{ role: string; content: string; turn_pending?: boolean; channel?: string }>): string[] => rowsVisibleOnChannel(channel, list).rows.map((r) => r.content);

  it("en uferdig rad skrevet et annet sted utelates med det som kommer etter; samme kanal og eierflatene er uendret", () => {
    for (const channel of NON_OWNER) expect(contents(channel, rows), channel).toEqual(["eldre spørsmål", "eldre svar"]);
    for (const channel of ["web", "api", "desktop", "mobile"] as const) expect(contents(channel, rows), channel).toEqual(rows.map((r) => r.content));
    expect(contents("voice", rows.map((r) => ({ ...r, channel: "voice" })))).toEqual(rows.map((r) => r.content));
  });
});

describe("migrasjon 318 og lageret", () => {
  const insert = (session: string, id: string, role: string, pending: boolean): Promise<pg.QueryResult> =>
    admin.query("INSERT INTO messages (message_id, tenant_id, session_id, role, content, turn_pending) VALUES ($1,$2,$3,$4,'x',$5)", [id, T, session, role, pending]);
  const pendingOf = async (id: string): Promise<boolean> => (await admin.query("SELECT turn_pending FROM messages WHERE message_id = $1", [id])).rows[0].turn_pending as boolean;

  it("kolonnen er enveis (kan bare fjernes), gjelder kun brukerrader, og app-rollen kan oppdatere den", async () => {
    const col = await admin.query("SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'messages' AND column_name = 'turn_pending'");
    expect(col.rows).toEqual([{ data_type: "boolean", is_nullable: "NO", column_default: "false" }]);
    const session = await newSession();
    await expect(insert(session, `${session}-a`, "assistant", true)).rejects.toThrow(/messages_turn_pending_user_only/);
    await insert(session, `${session}-u`, "user", true);
    await withTenantTransaction(app, T, (c) => c.query("UPDATE messages SET turn_pending = false WHERE message_id = $1", [`${session}-u`]));
    expect(await pendingOf(`${session}-u`)).toBe(false);
    await expect(admin.query("UPDATE messages SET turn_pending = true WHERE message_id = $1", [`${session}-u`])).rejects.toThrow(/messages_turn_pending_monotonic/);
    await expect(withTenantTransaction(app, T, (c) => c.query("UPDATE messages SET turn_pending = true WHERE message_id = $1", [`${session}-u`]))).rejects.toThrow(/messages_turn_pending_monotonic/);
    const privilege = async (column: string): Promise<boolean> => (await admin.query("SELECT has_column_privilege('jarvis_app', 'messages', $1, 'UPDATE') AS ok", [column])).rows[0].ok as boolean;
    expect(await privilege("turn_pending")).toBe(true);
    expect(await privilege("content")).toBe(false);
  });

  it("save merker raden fail-closed og bare når det er bedt om; settleTurn gjelder kun egen tenant og sesjon", async () => {
    const store = new MessageStore(app);
    const session = await newSession();
    const other = await newSession();
    const identity = identityOf(session, "web");
    const marked = await store.save(identity, "user", "a", { turnPending: true });
    const sloppy = await store.save(identity, "user", "b", { turnPending: "nei" as unknown as boolean });
    const plain = await store.save(identity, "user", "c");
    const off = await store.save(identity, "user", "d", { turnPending: false });
    expect([await pendingOf(marked), await pendingOf(sloppy), await pendingOf(plain), await pendingOf(off)]).toEqual([true, true, false, false]);
    expect((await store.history(identity)).map((m) => m.turn_pending)).toEqual([true, true, false, false]);
    expect(await store.settleTurn(identityOf(other, "web"), marked)).toBe(false);
    expect(await store.settleTurn({ ...identity, tenant_id: `${T}-b` }, marked)).toBe(false);
    // Også uten RLS (superbruker) gjelder det eksplisitte tenant-filteret: en annen tenants identitet kan ikke frigjøre raden.
    expect(await new MessageStore(admin).settleTurn({ ...identity, tenant_id: `${T}-b` }, marked)).toBe(false);
    expect(await pendingOf(marked)).toBe(true);
    expect(await store.settleTurn(identity, marked)).toBe(true);
    expect(await pendingOf(marked)).toBe(false);
    expect(await store.settleTurn(identity, marked)).toBe(true);
    expect(await store.settleTurn(identity, "msg-finnes-ikke")).toBe(false);
  });
});
