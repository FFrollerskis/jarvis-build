import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { ContextBuilder, MessageStore, createPool, runMigrations, withTenantTransaction, type FastIntent } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { ExecutiveService, ExecutiveTransport, executiveToolDefinitions } from "@jarvis/executive";
import { GovernanceTransport, governanceToolDefinitions } from "@jarvis/governance";
import { MemoryTraceSink, ModelGateway, classifyContentSensitivity } from "@jarvis/model-gateway";
import { OwnerControlsTransport, ownerControlsToolDefinitions } from "@jarvis/owner-controls";
import { ProviderError, type ModelProviderAdapter, type ModelRequest, type ModelResult } from "@jarvis/provider-adapters";
import { SituationsTransport, situationsToolDefinitions } from "@jarvis/situations";
import type { InProcessWorker, TaskService } from "@jarvis/tasks";
import {
  KnowledgeSearchTransport, MemorySearchTransport, MeshToolExecutor, buildToolManifest, firstWaveTools, homeAssistantTools, knowledgeToolDefinitions, memoryToolDefinitions, resolveModelToolSurface, selectSurfaceTools,
  type Surface, type ToolDefinition, type ToolGateway, type TurnContext
} from "@jarvis/tool-gateway";
import { TasksDelegateTransport, tasksDelegateToolDefinitions } from "../src/chat-jobs.ts";
import { ConversationEngine } from "../src/conversation.ts";
import { PUBLIC_RESULT_ACTIONS, PUBLIC_RESULT_SERVICES, toolResultCarriesOwnerData } from "../src/history-levels.ts";
import { createDeliverySaver } from "../src/restricted-context-guard.ts";
import { RunRateTransport, runRateToolDefinitions } from "../src/run-rate.ts";
import { localOnlyNote, stripSystemNotes } from "../src/tool-turn-route.ts";

/**
 * WP-SECFIX16: nivå og kanal for samtalehistorikken.
 *  A. Et svar bygget på data fra en tilkoblet tjeneste holder senere turer på minst PRIVATE (aldri gratis sky) til «ny samtale».
 *  B. På en annen kanal enn eierflatene tas ikke begrensede meldinger som er skrevet et annet sted, med i noen modellkontekst.
 * Ekte ConversationEngine, ModelGateway, MessageStore, verktøyutvalg og MeshToolExecutor mot embedded Postgres; bare leverandørene og verktøysvarene er skriptet. Syntetiske data.
 */
const T = "tenant-secfix16";
const OWNER = "person-eier";
const ROUTE = { provider: "anthropic", model: "claude-sonnet-5-5" };
const FREE = "gemma_hosted";
const NOTE = "vises ikke på denne kanalen";
/** Minnetreff merket særlig følsomt (fra den falske minnetjenesten) uten at teksten selv sier noe: turen blir lokal. */
const MEMORY_ASK = "kapittel sju";
type Channel = IdentityContext["channel"];
const identityOf = (session: string, channel: Channel): IdentityContext => ({ person_id: OWNER, tenant_id: T, memory_space_id: "personal", session_id: session, device_id: "d-16", channel, auth_strength: "active" });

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
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix16-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_secfix16 LOGIN PASSWORD 'pw2'; GRANT jarvis_app TO jarvis_secfix16;");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T}','SECFIX16','person');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}','${T}');
  `);
  app = createPool({ ...base, user: "jarvis_secfix16", password: "pw2" });
}, 240_000);
afterAll(async () => { await app?.end(); await admin?.end(); await stop?.(); }, 120_000);

const quiet = async (run: () => Promise<void>): Promise<void> => {
  const spies = [vi.spyOn(console, "log").mockImplementation(() => undefined), vi.spyOn(console, "error").mockImplementation(() => undefined), vi.spyOn(console, "warn").mockImplementation(() => undefined)];
  try { await run(); } finally { for (const s of spies) s.mockRestore(); }
};

async function newSession(): Promise<string> {
  sessionNumber += 1;
  const id = `s-16-${sessionNumber}`;
  await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, status, last_channel, last_device_id) VALUES ($1,$2,$3,'closed','web','d-16')", [id, T, OWNER]);
  return id;
}

const rowsOf = async (session: string): Promise<Array<{ role: string; content: string }>> =>
  (await admin.query("SELECT role, content FROM messages WHERE session_id = $1 ORDER BY created_at, message_id", [session])).rows as Array<{ role: string; content: string }>;

interface Call { provider: string; system: string; messages: Array<{ role: string; content: string }> }
const providersOf = (calls: Call[]): string[] => [...new Set(calls.map((c) => c.provider))];
const seen = (calls: Call[]): string => calls.map((c) => `${c.system}\n${c.messages.map((m) => m.content).join("\n")}`).join("\n");

function fakeCostPool(): pg.Pool {
  const client = { query: async (sql: string) => (typeof sql === "string" && sql.includes("FROM cost_events") ? { rows: [{ spent: 0 }] } : { rows: [] }), release: () => undefined };
  return { connect: async () => client } as unknown as pg.Pool;
}

interface Ask { channel?: Channel; tool?: string; reply?: string; provider?: string; /** Modellen svikter etter at verktøyet er kjørt: turen får ikke noe svar. */ failAfterTool?: boolean; /** Denne leverandøren svarer ikke i turen. */ failProvider?: string }

interface ChatOptions {
  guard?: boolean; paid?: boolean; rejectTools?: boolean;
  /** Verktøyets svar per `tjeneste.handling` (standard: en nøytral liste). */
  outputs?: ReadonlyMap<string, unknown>;
  /** En jobb som `jobbstatus` finner (med resultat), og om den er begrenset. */
  job?: { restricted: boolean; result?: Record<string, unknown> };
  council?: boolean;
  /** Brukerraden lar seg ikke merke. */
  markFails?: boolean;
  /** Rapportverktøyene bak hurtigkommandoene kan ikke leses. */
  unreadableReports?: boolean;
}

const lastUserText = (req: ModelRequest): string => String([...req.messages].reverse().find((m) => m.role === "user")?.content ?? "");

const councilStub = {
  run: async () => ({
    council_id: "council-16", decision: "Rådets vurdering", consensus_status: "CONSENSUS", supporting_models: ["anthropic"], dissenting_models: [], key_evidence: [], key_disagreements: [], risk_summary: "", confidence: 80,
    recommended_action: "", provenance: { council_id: "council-16", full_council: false, requested_members: [], unavailable_members: [], round1: [], round2: [], round3: [], synthesis_provider: "anthropic" }
  })
};

/** Gyldige, syntetiske verdier for verktøyets påkrevde felt (gatewayen validerer argumentene mot skjemaet). */
function argsFor(schema: Record<string, unknown> | undefined): Record<string, unknown> {
  const properties = (schema?.["properties"] ?? {}) as Record<string, { type?: string; enum?: unknown[] }>;
  return Object.fromEntries(((schema?.["required"] ?? []) as string[]).map((key) => {
    const p = properties[key] ?? {};
    const value = p.enum?.[0] ?? (p.type === "number" || p.type === "integer" ? 1 : p.type === "boolean" ? false : p.type === "array" ? [] : p.type === "object" ? {} : "syntetisk");
    return [key, value];
  }));
}

/** Én økt gjennom den ekte motoren. `paid: false` = bare lokal og gratis sky; `rejectTools` = den lokale modellen avviser verktøy. */
function chat(session: string, opts: ChatOptions = {}) {
  const calls: Call[] = [];
  const executed: string[] = [];
  const failing = new Set<string>();
  const ingests: Array<{ text: string; opts: { recent_turns?: Array<{ content: string }>; min_sensitivity?: string } }> = [];
  const delegations: boolean[] = [];
  const reports: string[] = [];
  const local = { up: true };
  let plan: Ask = {};
  const paid = opts.paid !== false;
  const usage = { input_tokens: 1, output_tokens: 1 };
  const next = (provider: string, model: string, req: ModelRequest): ModelResult => {
    calls.push({ provider, system: String(req.system ?? ""), messages: req.messages.map((m) => ({ role: m.role, content: String(m.content) })) });
    if (plan.failProvider === provider) throw new ProviderError(provider, "timeout", "syntetisk tidsavbrudd");
    if (plan.failAfterTool && (req.tool_exchanges ?? []).length > 0) throw new ProviderError(provider, "server", "syntetisk feil");
    if (opts.rejectTools && provider === "gemma_local" && req.tools && req.tools.length > 0) throw new ProviderError(provider, "bad_request", "does not support tools");
    const wanted = plan.tool ? nameOf(plan.tool) : undefined;
    const offered = wanted ? req.tools?.find((t) => t.name === wanted) : undefined;
    if (wanted && offered && (req.tool_exchanges ?? []).length === 0) {
      return { text: "", provider, model, usage, latency_ms: 1, tool_calls: [{ tool_call_id: `c-${calls.length}`, tool_name: wanted, arguments: argsFor(offered.input_schema as Record<string, unknown>), provider, model }] } as unknown as ModelResult;
    }
    return { text: plan.reply ?? "ok", provider, model, usage, latency_ms: 1 } as unknown as ModelResult;
  };
  // Et modellkall kan holdes igjen (`hold`), så en annen tur kan skje mens dette pågår.
  const held = new Map<string, { arrived: () => void; released: Promise<void> }>();
  const serve = async (name: string, model: string, req: ModelRequest): Promise<ModelResult> => {
    const gate = held.get(lastUserText(req));
    if (gate) { gate.arrived(); await gate.released; }
    return next(name, model, req);
  };
  const adapter = (name: string, model: string, up: () => boolean): ModelProviderAdapter =>
    ({ name, model, available: up, complete: async (r: ModelRequest) => serve(name, model, r), stream: async (r: ModelRequest) => serve(name, model, r) }) as unknown as ModelProviderAdapter;
  const gateway = new ModelGateway({
    pool: fakeCostPool(), trace: new MemoryTraceSink(),
    providers: [adapter("gemma_local", "gemma-local", () => local.up), adapter(FREE, "gemma-4-26b-a4b-it", () => true), ...(paid ? [adapter("anthropic", ROUTE.model, () => true)] : [])]
  });
  const toolGateway = {
    get: () => undefined,
    execute: async (req: { tool_id: string; action: string }) => {
      const key = `${req.tool_id}.${req.action}`;
      if (failing.has(key)) return { ok: false as const, reason: "connector_unavailable" };
      executed.push(key);
      return { ok: true as const, data: opts.outputs?.get(key) ?? { items: [{ name: "oppføring" }] }, output_trust: trustOf.get(key) ?? "untrusted", deduplicated: false };
    }
  } as unknown as ToolGateway;
  const store = new MessageStore(app);
  if (opts.markFails) store.markTurnRestricted = async () => false;
  const job = opts.job;
  const report = (text: string) => ({ run: async () => (opts.unreadableReports ? null : text) });
  const engine = new ConversationEngine({
    messages: store, context: new ContextBuilder(app), gateway,
    tasks: {
      create: async () => ({ ok: true, value: { task_id: "t-2" } }),
      cancel: async () => ({ ok: true, value: { cancelled: true, outcome: "cancelled" } }),
      get: async (_i: unknown, id: string) => ({ ok: true, value: { task_id: id, status: "completed", ...(job?.result ? { result: job.result } : {}) } })
    } as unknown as TaskService,
    selfDiagnosis: { run: async () => (opts.unreadableReports ? null : { text: "Selvdiagnose, merke-1652.", personal_context: false }) }, sloReport: report("Tjenestemål, merke-1653."), evolutionReport: report("Evolusjon, merke-1654."), valueReport: report("Bruk, merke-1655."),
    worker: {} as unknown as InProcessWorker, trace: new MemoryTraceSink(),
    ...(job ? { jobOrigin: { isRestricted: async () => job.restricted } } : {}),
    ...(opts.council ? { council: councilStub } : {}),
    ...(paid ? { toolTurnRoute: ROUTE } : {}),
    newConversationAllowed: () => true,
    costReport: { run: async () => { reports.push("cost_report"); return "Rapport klar, merke-1626."; } },
    memory: {
      contextFor: async () => "",
      contextWithMeta: async (_i: unknown, userText: string) => ({ text: "", spaces: [], sensitivities: userText.includes(MEMORY_ASK) ? ["special"] : [] }),
      ingest: async (_i: unknown, userText: string, o?: (typeof ingests)[number]["opts"]) => { ingests.push({ text: userText, opts: o ?? {} }); }
    },
    delegateBackground: { run: async (_i: unknown, _p: string, o?: { cloudAllowed: boolean }) => { delegations.push(o?.cloudAllowed === true); return { started: true, reply: "Startet.", cloud: o?.cloudAllowed === true }; } },
    ...(opts.guard ? { restrictedContextGuard: true } : {}),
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
    local, calls, executed, failing, ingests, delegations, reports,
    /** Holder modellkallet for denne meldingen til `release()`; `reached` er løst når kallet er kommet dit. */
    hold(text: string): { reached: Promise<void>; release: () => void } {
      let arrived!: () => void;
      let release!: () => void;
      const reached = new Promise<void>((resolve) => { arrived = resolve; });
      const released = new Promise<void>((resolve) => { release = resolve; });
      held.set(text, { arrived, released });
      return { reached, release };
    },
    async say(text: string, ask: Ask = {}): Promise<{ reply: string; routed: string; calls: Call[] }> {
      plan = ask;
      const from = calls.length;
      const result = await engine.handle(identityOf(session, ask.channel ?? "web"), text, undefined, undefined, ask.provider);
      return { reply: result.reply, routed: result.routed, calls: calls.slice(from) };
    }
  };
}
type Chat = ReturnType<typeof chat>;

/** En jobblevering slik `ChatJobs` lagrer den (eierflaten `api`). */
const deliver = (session: string, content: string, restricted = false) =>
  createDeliverySaver(new MessageStore(app))(identityOf(session, "api"), "assistant", content, { ...(restricted ? { restricted: true as const } : {}), taint: { sources: ["tasks.job_delivery"] } });

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// A. Nivået fra tilkoblede tjenester
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
const CONNECTOR_CASES = [
  ["business.find_companies", "vis selskapene"],
  ["calendar.list_events", "hva står i kalenderen i morgen?"]
] as const;
const connectorTurn = async (s: Chat, [tool, ask]: readonly [string, string], marker: string, channel: Channel = "web"): Promise<void> => {
  await s.say(ask, { tool, reply: `Her er ${marker}.`, channel });
  expect(s.executed).toContain(tool);
};

describe("A: svar bygget på en tilkoblet tjeneste holder nivået i senere turer", () => {
  it.each(CONNECTOR_CASES.flatMap(([tool, ask]) => [[tool, ask, false] as const, [tool, ask, true] as const]))("%s: småprat etterpå går aldri til gratis skymodell (%s, vakt %s)", async (tool, ask, guard) => {
    await quiet(async () => {
      const s = chat(await newSession(), { guard });
      await connectorTurn(s, [tool, ask], "merke-1601");
      s.local.up = false;
      for (const text of ["takk", "ok"]) {
        const turn = await s.say(text);
        expect(providersOf(turn.calls)).toEqual(["anthropic"]);
        expect(seen(turn.calls)).toContain("merke-1601");
      }
    });
  });

  it("et oppslag i offentlige kilder hever ikke nivået", async () => {
    await quiet(async () => {
      const s = chat(await newSession());
      await connectorTurn(s, ["brave_search.web_search", "søk på nett etter nyheter om romfart"], "merke-1602");
      s.local.up = false;
      const turn = await s.say("takk");
      expect(providersOf(turn.calls)).toEqual([FREE]);
      expect(seen(turn.calls)).toContain("merke-1602");
    });
  });

  it("hvilke resultater som regnes som eierens data: alt unntatt offentlige oppslag og kvitteringen for en startet jobb, også ukjente (fail-closed)", () => {
    for (const source of [undefined, "business.find_companies", "calendar.list_events", "email.read_inbox", "memory.search", "home-assistant.read_states_detail", "tasks.get_task_status", "executive.get_connector_status", "ukjent.handling", "brave_search_x.web_search"]) {
      expect(toolResultCarriesOwnerData(source), String(source)).toBe(true);
    }
    for (const source of ["brave_search.web_search", "tavily.news_search", "exa.find_similar", "google_maps.geocode", "google_places.search_places", "google_routes.get_directions", "tasks.delegate_background_task"]) {
      expect(toolResultCarriesOwnerData(source), source).toBe(false);
    }
    // Unntakslisten viser bare til verktøy som faktisk finnes (en feilskrevet id ville vært et dødt unntak).
    const keys = new Set(defs.map((d) => `${d.tool_id}.${d.action}`));
    for (const action of PUBLIC_RESULT_ACTIONS) expect(keys.has(action), action).toBe(true);
    for (const service of PUBLIC_RESULT_SERVICES) expect(defs.some((d) => d.tool_id === service), service).toBe(true);
  });

  it("et minnesøk (ikke merket som ubetrodd) hever også nivået, og uttrekket av en senere tur følger", async () => {
    await quiet(async () => {
      const s = chat(await newSession());
      await connectorTurn(s, ["memory.search", "søk i minnet etter hytta"], "merke-1607");
      await vi.waitFor(() => expect(s.ingests).toHaveLength(1));
      s.local.up = false;
      const turn = await s.say("takk");
      expect(providersOf(turn.calls)).toEqual(["anthropic"]);
      await vi.waitFor(() => expect(s.ingests).toHaveLength(2));
      // WP-SECFIX27: minnetreffet i turen kan ikke kontrolleres for skyen, så turen er begrenset og svaret merket; uttrekket som får svaret holdes strengest (før: PRIVATE, med et begrenset svar i konteksten til en skymodell).
      expect(s.ingests[1]!.opts.min_sensitivity).toBe("SECRET_RESTRICTED");
    });
  });

  it("et verktøykall som ikke ga noe hever ikke nivået", async () => {
    await quiet(async () => {
      const s = chat(await newSession());
      s.failing.add("business.find_companies");
      await s.say("vis selskapene", { tool: "business.find_companies", reply: "Det gikk ikke." });
      s.local.up = false;
      expect(providersOf((await s.say("takk")).calls)).toEqual([FREE]);
    });
  });

  it("«ny samtale» slipper det: småprat går til gratis skymodell igjen, uten svaret", async () => {
    await quiet(async () => {
      const s = chat(await newSession());
      await connectorTurn(s, CONNECTOR_CASES[0], "merke-1603");
      await s.say("ny samtale");
      s.local.up = false;
      const turn = await s.say("takk");
      expect(providersOf(turn.calls)).toEqual([FREE]);
      expect(seen(turn.calls)).not.toContain("merke-1603");
    });
  });

  it("svar gitt med det i konteksten arver nivået også når det første svaret er ute av vinduet", async () => {
    await quiet(async () => {
      const s = chat(await newSession());
      await connectorTurn(s, CONNECTOR_CASES[0], "merke-1604");
      for (let i = 0; i < 12; i += 1) await s.say("takk");
      s.local.up = false;
      const turn = await s.say("takk");
      expect(seen(turn.calls)).not.toContain("merke-1604");
      expect(providersOf(turn.calls)).toEqual(["anthropic"]);
    });
  });

  it.each(CONNECTOR_CASES)("minneuttrekket av en senere tur får minst samme nivå (%s)", async (tool, ask) => {
    await quiet(async () => {
      const s = chat(await newSession());
      await connectorTurn(s, [tool, ask], "merke-1605");
      await vi.waitFor(() => expect(s.ingests).toHaveLength(1));
      expect(s.ingests[0]!.opts.min_sensitivity).toBeUndefined();
      await s.say("jeg liker grønn te");
      await vi.waitFor(() => expect(s.ingests).toHaveLength(2));
      expect(s.ingests[1]!.opts.min_sensitivity).toBe("PRIVATE");
    });
  });
});

const JOB_REPLY = "Samtalen inneholder et svar fra en bakgrunnsjobb, så den sendes ikke til gratis skymodell, og ingen modell kunne ta denne forespørselen. Prøv igjen om litt uten å velge en bestemt modell, eller skriv «ny samtale» for å fortsette uten jobbsvaret.";
const CONNECTOR_REPLY = "Samtalen inneholder svar bygget på tilkoblede tjenester, så den sendes ikke til gratis skymodell, og ingen modell kunne ta denne forespørselen. Prøv igjen om litt uten å velge en bestemt modell, eller skriv «ny samtale» for å fortsette uten dem.";
const HELD = [["jobbsvar", JOB_REPLY], ["tjenestesvar", CONNECTOR_REPLY]] as const;
const BLOCKED_ASKS = [
  ["eierens valg av modell i teksten", "takk, bruk kimi", undefined],
  ["eksplisitt leverandør", "takk", "openai"],
  ["uten betalte modeller", "takk, uten betalte modeller", undefined]
] as const;

describe("A: ingen modell kan ta turen - et tydelig og sant svar, aldri stillhet", () => {
  const seedHeld = async (s: Chat, session: string, kind: (typeof HELD)[number][0]): Promise<void> => {
    if (kind === "jobbsvar") await deliver(session, "Rapporten er klar, merke-1606.");
    else await connectorTurn(s, CONNECTOR_CASES[0], "merke-1606");
  };

  it.each(HELD.flatMap(([kind, reply]) => BLOCKED_ASKS.flatMap(([why, text, provider]) => (["telegram", "web"] as const).map((channel) => [kind, why, channel, reply, text, provider] as const))))(
    "%s, %s, %s", async (kind, _why, channel, reply, text, provider) => {
      await quiet(async () => {
        const session = await newSession();
        const s = chat(session);
        await seedHeld(s, session, kind);
        s.local.up = false;
        const turn = await s.say(text, { channel, ...(provider ? { provider } : {}) });
        expect({ reply: turn.reply, routed: turn.routed }).toEqual({ reply, routed: "blocked" });
        expect(turn.calls.filter((c) => c.provider === FREE)).toEqual([]);
      });
    });

  it.each(HELD)("bare gratis sky og lokal nede (%s): samme svar, og «ny samtale» virker", async (kind, reply) => {
    await quiet(async () => {
      const session = await newSession();
      const s = chat(session, { paid: false });
      await seedHeld(s, session, kind);
      s.local.up = false;
      const turn = await s.say("takk");
      expect({ reply: turn.reply, routed: turn.routed }).toEqual({ reply, routed: "blocked" });
      expect(classifyContentSensitivity({ texts: [reply] }).sensitivity).toBe("PUBLIC_OR_LOW_SENSITIVITY");
      await s.say("ny samtale");
      expect(providersOf((await s.say("takk")).calls)).toEqual([FREE]);
    });
  });

  it("uten holdt innhold er en sperret tur uendret (feilen kastes)", async () => {
    await quiet(async () => {
      const s = chat(await newSession());
      s.local.up = false;
      await expect(s.say("takk, uten betalte modeller")).rejects.toThrow(/paid_models_disabled|no_eligible_provider/);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// B. Kanalen
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
const NON_OWNER = ["voice", "telegram", "watch"] as const;
const OWNER_CHANNELS = ["web", "api", "desktop", "mobile"] as const;

/** Begrensede rader skrevet på en eierflate, gjennom ekte veier. Returnerer alt som ikke skal nå en annen kanal. */
const SEEDS: ReadonlyArray<readonly [string, (s: Chat, session: string) => Promise<string[]>]> = [
  ["minnetreff", async (s) => { await s.say(`${MEMORY_ASK}: hva vet du?`, { reply: "Her er merke-1611." }); return [MEMORY_ASK, "merke-1611"]; }],
  ["egne ord", async (s) => { await s.say("jeg har fått diagnosen migrene", { reply: "Notert, merke-1612." }); return ["migrene", "merke-1612"]; }],
  ["finansverktøy", async (s) => { await s.say("vis stripe-refusjonene", { tool: "finance_stripe.list_refunds", reply: "Her er merke-1613." }); expect(s.executed).toContain("finance_stripe.list_refunds"); return ["stripe-refusjonene", "merke-1613"]; }],
  ["jobblevering", async (_s, session) => { await deliver(session, "Rapporten er klar, merke-1614.", true); return ["merke-1614"]; }]
];

describe("B: andre kanaler får ikke med begrensede meldinger fra eierflatene", () => {
  it.each(SEEDS.flatMap(([kind, seed]) => NON_OWNER.flatMap((channel) => [[kind, channel, false, seed] as const, [kind, channel, true, seed] as const])))("%s → %s (vakt %s)", async (_kind, channel, guard, seed) => {
    await quiet(async () => {
      const session = await newSession();
      const s = chat(session, { guard });
      const hidden = await seed(s, session);
      const turn = await s.say("takk", { channel });
      expect(turn.calls.length).toBeGreaterThan(0);
      for (const piece of hidden) expect(seen(turn.calls)).not.toContain(piece);
      expect(turn.calls[0]!.system).toContain(NOTE);
      expect(turn.calls[0]!.messages.map((m) => m.content)).toEqual(["takk"]);
    });
  });

  it.each(SEEDS.flatMap(([kind, seed]) => OWNER_CHANNELS.flatMap((channel) => [[kind, channel, false, seed] as const, [kind, channel, true, seed] as const])))("eierflate uendret: %s → %s (vakt %s)", async (_kind, channel, guard, seed) => {
    await quiet(async () => {
      const session = await newSession();
      const s = chat(session, { guard });
      await seed(s, session);
      const turn = await s.say("takk", { channel });
      const before = (await rowsOf(session)).slice(0, -1).map((r) => ({ role: r.role, content: r.role === "assistant" ? stripSystemNotes(r.content) : r.content }));
      expect(turn.calls[0]!.messages).toEqual(before);
      expect(turn.calls[0]!.system).not.toContain(NOTE);
    });
  });

  it.each(NON_OWNER)("%s: utelatte meldinger låser heller ikke turen lokalt", async (channel) => {
    await quiet(async () => {
      const s = chat(await newSession(), { guard: true });
      await s.say("jeg har fått diagnosen migrene", { reply: "Notert, merke-1615." });
      s.local.up = false;
      const turn = await s.say("takk", { channel });
      expect(providersOf(turn.calls)).toEqual([FREE]);
      expect(seen(turn.calls)).not.toMatch(/merke-1615|migrene/);
    });
  });

  it("hele halen etter en begrenset melding utelates, og vanlige eldre meldinger beholdes", async () => {
    await quiet(async () => {
      const session = await newSession();
      const s = chat(session);
      await s.say("hei på deg", { reply: "hei, merke-1616." });
      await s.say("jeg har fått diagnosen migrene", { reply: "Notert." });
      await deliver(session, "Påminnelse om i morgen, merke-1617.");
      const turn = await s.say("takk", { channel: "voice" });
      expect(seen(turn.calls)).toContain("merke-1616");
      expect(seen(turn.calls)).not.toContain("merke-1617");
      expect(turn.calls[0]!.messages.map((m) => m.content)).toEqual(["hei på deg", "hei, merke-1616.", "takk"]);
    });
  });

  it.each([false, true])("begrensede meldinger skrevet på samme kanal beholdes der, men ikke på en annen (vakt %s)", async (guard) => {
    await quiet(async () => {
      const s = chat(await newSession(), { guard });
      await s.say(`${MEMORY_ASK}: hva vet du?`, { reply: "Her er merke-1618.", channel: "voice" });
      const same = await s.say("takk", { channel: "voice" });
      expect(seen(same.calls)).toContain("merke-1618");
      expect(same.calls[0]!.system).not.toContain(NOTE);
      const other = await s.say("takk", { channel: "telegram" });
      expect(seen(other.calls)).not.toContain("merke-1618");
      expect(other.calls[0]!.system).toContain(NOTE);
    });
  });

  it("begrensede meldinger skrevet på samme kanal starter ingen utelatelse: det som kommer etter beholdes", async () => {
    await quiet(async () => {
      const session = await newSession();
      const s = chat(session);
      await s.say("jeg har fått diagnosen migrene", { reply: "Notert.", channel: "voice" });
      await deliver(session, "Påminnelse om i morgen, merke-1623.");
      const turn = await s.say("takk", { channel: "voice" });
      expect(seen(turn.calls)).toContain("merke-1623");
      expect(turn.calls[0]!.system).not.toContain(NOTE);
    });
  });

  it("en systemmerknad nederst i et svar gjør ikke svaret begrenset på en annen kanal", async () => {
    await quiet(async () => {
      const session = await newSession();
      await new MessageStore(app).save(identityOf(session, "web"), "assistant", `Her er merke-1624.${localOnlyNote(["text:health"])}`);
      const turn = await chat(session).say("takk", { channel: "voice" });
      expect(seen(turn.calls)).toContain("merke-1624");
      expect(turn.calls[0]!.system).not.toContain(NOTE);
    });
  });

  it("svar fra en begrenset hurtigkommando merkes og vises ikke på andre kanaler, uansett vakt", async () => {
    await quiet(async () => {
      const session = await newSession();
      const s = chat(session);
      expect((await s.say("run-rate")).reply).toContain("merke-1626");
      const stored = (await admin.query("SELECT turn_restricted FROM messages WHERE session_id = $1 AND role = 'assistant'", [session])).rows;
      expect(stored).toEqual([{ turn_restricted: true }]);
      const turn = await s.say("takk", { channel: "voice" });
      expect(seen(turn.calls)).not.toContain("merke-1626");
      expect(turn.calls[0]!.system).toContain(NOTE);
    });
  });

  it("utelatte meldinger bak «ny samtale» låser heller ikke turen på en annen kanal; fra web uendret", async () => {
    await quiet(async () => {
      const after = async (channel: Channel): Promise<{ providers: string[]; routed: string }> => {
        const s = chat(await newSession());
        await s.say("jeg har fått diagnosen migrene", { reply: "Notert." });
        await s.say("ny samtale");
        s.local.up = false;
        const turn = await s.say("takk", { channel });
        return { providers: providersOf(turn.calls), routed: turn.routed };
      };
      expect(await after("voice")).toEqual({ providers: [FREE], routed: "model" });
      expect(await after("web")).toEqual({ providers: [], routed: "blocked" });
    });
  });

  it("«ny samtale»: ingenting er utelatt fra konteksten, så ingen merknad", async () => {
    await quiet(async () => {
      const s = chat(await newSession());
      await s.say(`${MEMORY_ASK}: hva vet du?`, { reply: "Her er merke-1619." });
      await s.say("ny samtale");
      const turn = await s.say("takk", { channel: "voice" });
      expect(seen(turn.calls)).not.toContain("merke-1619");
      expect(turn.calls[0]!.system).not.toContain(NOTE);
    });
  });

  it("merknaden står også når den lokale modellen avviser verktøy og svarer uten", async () => {
    await quiet(async () => {
      const s = chat(await newSession(), { paid: false, rejectTools: true });
      await s.say(`${MEMORY_ASK}: hva vet du?`, { reply: "Her er merke-1620." });
      const turn = await s.say("vis selskapene", { channel: "telegram" });
      const last = turn.calls.at(-1)!;
      expect(last.system).toContain("Verktøy er IKKE tilgjengelige");
      expect(last.system).toContain(NOTE);
      expect(seen(turn.calls)).not.toContain("merke-1620");
    });
  });

  it.each(["voice", "watch"] as const)("%s: minneuttrekkets siste turer får dem heller ikke, og nivået heves ikke av dem", async (channel) => {
    await quiet(async () => {
      const s = chat(await newSession());
      await s.say("hei på deg", { reply: "hei, merke-1621." });
      await s.say(`${MEMORY_ASK}: hva vet du?`, { reply: "Her er merke-1622." });
      await vi.waitFor(() => expect(s.ingests).toHaveLength(2));
      await s.say("jeg liker grønn te", { channel });
      await vi.waitFor(() => expect(s.ingests).toHaveLength(3));
      const recent = (s.ingests[2]!.opts.recent_turns ?? []).map((t) => t.content).join("\n");
      expect(recent).toContain("merke-1621");
      expect(recent).not.toMatch(/merke-1622|kapittel/);
      expect(s.ingests[2]!.opts.min_sensitivity).toBeUndefined();
    });
  });

  it.each(["voice", "watch"] as const)("%s: minneuttrekket får de siste SYNLIGE turene også når utelatte meldinger ligger imellom", async (channel) => {
    await quiet(async () => {
      const s = chat(await newSession());
      await s.say("hei på deg", { reply: "hei, merke-1623." });
      for (const n of [1, 2, 3]) await s.say(`${MEMORY_ASK} ${n}: hva vet du?`, { reply: `Her er merke-162${n + 3}.` });
      await s.say("jeg liker grønn te", { channel });
      await vi.waitFor(() => expect(s.ingests).toHaveLength(5));
      const recent = (s.ingests[4]!.opts.recent_turns ?? []).map((t) => t.content);
      expect(recent).toEqual(["hei på deg", "hei, merke-1623."]);
    });
  });

  it("delegering fra en annen kanal avgjøres uten dem; fra web uendret", async () => {
    await quiet(async () => {
      const ask = "tenk litt på middagsplanen for uka i bakgrunnen";
      for (const [channel, cloud] of [["watch", true], ["web", false]] as const) {
        const s = chat(await newSession());
        await s.say("jeg har fått diagnosen migrene", { reply: "Notert." });
        await s.say(ask, { channel });
        expect(s.delegations).toEqual([cloud]);
      }
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// B. Spørsmålet i en begrenset tur
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
const userMarks = async (session: string): Promise<Array<{ content: string; turn_restricted: boolean }>> =>
  (await admin.query("SELECT content, turn_restricted FROM messages WHERE session_id = $1 AND role = 'user' ORDER BY created_at, message_id", [session])).rows as Array<{ content: string; turn_restricted: boolean }>;
const BY_CONTEXT = `${MEMORY_ASK}: hva vet du?`;

describe("B: spørsmålet i en begrenset tur holdes unna andre kanaler", () => {
  it.each([false, true])("tur uten svar: konteksten og minneuttrekket (vakt %s)", async (guard) => {
    await quiet(async () => {
      const session = await newSession();
      const s = chat(session, { guard });
      await expect(s.say(`${MEMORY_ASK}: hva står i kalenderen i morgen?`, { tool: "calendar.list_events", failAfterTool: true })).rejects.toThrow();
      expect((await rowsOf(session)).map((r) => r.role)).toEqual(["user"]);
      expect((await userMarks(session)).map((r) => r.turn_restricted)).toEqual([true]);
      const turn = await s.say("takk", { channel: "voice" });
      expect(seen(turn.calls)).not.toContain(MEMORY_ASK);
      expect(turn.calls[0]!.system).toContain(NOTE);
      await vi.waitFor(() => expect(s.ingests.some((i) => i.text === "takk")).toBe(true));
      expect(JSON.stringify(s.ingests.find((i) => i.text === "takk")!.opts.recent_turns ?? [])).not.toContain(MEMORY_ASK);
    });
  });

  it.each([false, true])("samtidig tur på en annen kanal (vakt %s)", async (guard) => {
    await quiet(async () => {
      const s = chat(await newSession(), { guard });
      const gate = s.hold(BY_CONTEXT);
      const web = s.say(BY_CONTEXT);
      await gate.reached;
      const turn = await s.say("takk", { channel: "voice" });
      gate.release();
      await web;
      expect(seen(turn.calls)).not.toContain(MEMORY_ASK);
      expect(turn.calls[0]!.system).toContain(NOTE);
    });
  });

  it.each([false, true])("jobblevering mellom spørsmål og svar (vakt %s)", async (guard) => {
    await quiet(async () => {
      const session = await newSession();
      const s = chat(session, { guard });
      const gate = s.hold(BY_CONTEXT);
      const web = s.say(BY_CONTEXT, { reply: "Her er merke-1631." });
      await gate.reached;
      await deliver(session, "Rapporten er klar, merke-1632.");
      gate.release();
      await web;
      expect((await rowsOf(session)).map((r) => r.role)).toEqual(["user", "assistant", "assistant"]);
      const turn = await s.say("takk", { channel: "voice" });
      expect(seen(turn.calls)).not.toContain(MEMORY_ASK);
      expect(seen(turn.calls)).not.toContain("merke-1631");
    });
  });
});

/** Alle stedene en tur blir begrenset. `ask` er turens melding, `setup` det som må ligge i samtalen først. */
const RESTRICTION_PLACES: ReadonlyArray<readonly [string, { ask: string; turn?: Ask; options?: ChatOptions; setup?: (s: Chat) => Promise<void>; rejects?: boolean }]> = [
  ["rutingen (minnetreff)", { ask: BY_CONTEXT }],
  ["rutingen (egne ord)", { ask: "jeg har fått diagnosen migrene" }],
  ["hurtigkommando", { ask: "run-rate" }],
  ["bakgrunnsjobb", { ask: `oppsummer uka med ${MEMORY_ASK} i bakgrunnen` }],
  ["minnetreff lest av lokal modell", { ask: "søk i minnet etter hytta", turn: { tool: "memory.search" }, options: { outputs: new Map([["memory.search", [{ space: "personal", sensitivity: "special", subject: "x", content: "y" }]]]) } }],
  ["begrenset jobb lest av lokal modell", { ask: "hva er status på jobben?", turn: { tool: "tasks.get_task_status" }, options: { paid: false, outputs: new Map([["tasks.get_task_status", { job: { task_id: "t-1", status: "completed", restricted: true } }]]) } }],
  ["jobbstatus-kommandoen", { ask: "jobbstatus t-1", options: { job: { restricted: true, result: { sammendrag: "merke-1633" } } } }],
  ["rådet uten oppsett", { ask: "bruk AI-rådet: jeg har fått diagnosen migrene, hva bør jeg gjøre?" }],
  ["rådet", { ask: "bruk AI-rådet: jeg har fått diagnosen migrene, hva bør jeg gjøre?", options: { council: true } }],
  ["reserven etter en skyvariant", { ask: "vis selskapene", turn: { tool: "business.find_companies", failProvider: "anthropic" }, setup: async (s) => { await s.say("jeg har fått diagnosen migrene", { reply: "Notert." }); } }],
  ["reserven etter en skyvariant uten verktøykall", { ask: "vis selskapene", turn: { failProvider: "anthropic" }, setup: async (s) => { await s.say("jeg har fått diagnosen migrene", { reply: "Notert." }); } }]
];

describe("B: brukerraden merkes på hvert sted en tur blir begrenset, uansett vakt", () => {
  it.each(RESTRICTION_PLACES.flatMap(([name, c]) => [[name, false, c] as const, [name, true, c] as const]))("%s (vakt %s)", async (_name, guard, c) => {
    await quiet(async () => {
      const session = await newSession();
      const s = chat(session, { ...c.options, guard });
      await c.setup?.(s);
      await s.say(c.ask, { ...c.turn });
      expect((await userMarks(session)).at(-1)).toEqual({ content: c.ask, turn_restricted: true });
    });
  });

  it.each([false, true])("en vanlig tur og en trygg skyvariant merker ikke brukerraden (vakt %s)", async (guard) => {
    await quiet(async () => {
      const session = await newSession();
      const s = chat(session, { guard });
      await s.say("hei på deg");
      await s.say("jeg har fått diagnosen migrene", { reply: "Notert." });
      const turn = await s.say("vis selskapene", { tool: "business.find_companies" });
      expect(providersOf(turn.calls)).toEqual(["anthropic"]);
      expect((await userMarks(session)).map((r) => r.turn_restricted)).toEqual([false, true, false]);
    });
  });

  it.each([false, true])("kan raden ikke merkes, stopper turen før noe modellkall eller jobb (vakt %s)", async (guard) => {
    await quiet(async () => {
      const s = chat(await newSession(), { guard, markFails: true });
      await expect(s.say(BY_CONTEXT)).rejects.toThrow("restricted_marking_failed");
      expect(s.calls).toEqual([]);
      await expect(s.say(`oppsummer uka med ${MEMORY_ASK} i bakgrunnen`)).rejects.toThrow("restricted_marking_failed");
      expect(s.delegations).toEqual([]);
    });
  });

  // I testene under er stedet i navnet det første der turen blir begrenset, så en merking som mislykkes må stoppe turen akkurat der.
  it.each([false, true])("verktøysvar: kan raden ikke merkes, går svaret ikke videre til modellen (vakt %s)", async (guard) => {
    await quiet(async () => {
      const session = await newSession();
      const hit = [{ space: "personal", sensitivity: "special", subject: "x", content: "y" }];
      const s = chat(session, { guard, paid: false, markFails: true, outputs: new Map([["memory.search", hit]]) });
      await expect(s.say("søk i minnet etter hytta", { tool: "memory.search" })).rejects.toThrow("restricted_marking_failed");
      expect(s.executed).toEqual(["memory.search"]);
      expect(s.calls).toHaveLength(1);
      expect((await rowsOf(session)).map((r) => r.role)).toEqual(["user"]);
    });
  });

  it.each([false, true])("reserven etter en skyvariant: kan raden ikke merkes, kalles den ikke (vakt %s)", async (guard) => {
    await quiet(async () => {
      const session = await newSession();
      const earlier = new MessageStore(app);
      await earlier.save(identityOf(session, "web"), "user", "jeg har fått diagnosen migrene");
      await earlier.save(identityOf(session, "web"), "assistant", "Notert.");
      const s = chat(session, { guard, markFails: true });
      await expect(s.say("vis selskapene", { failProvider: "anthropic" })).rejects.toThrow("restricted_marking_failed");
      expect(providersOf(s.calls)).toEqual(["anthropic"]);
      expect((await rowsOf(session)).map((r) => r.role)).toEqual(["user", "assistant", "user"]);
    });
  });

  it.each([[false, false], [false, true], [true, false], [true, true]])("rådet: kan raden ikke merkes, verken kjøres eller svares det (oppsatt %s, vakt %s)", async (council, guard) => {
    await quiet(async () => {
      const session = await newSession();
      const s = chat(session, { guard, council, markFails: true });
      const run = vi.spyOn(councilStub, "run");
      try {
        await expect(s.say("bruk AI-rådet: jeg har fått diagnosen migrene, hva bør jeg gjøre?")).rejects.toThrow("restricted_marking_failed");
        expect(run).not.toHaveBeenCalled();
      } finally { run.mockRestore(); }
      expect((await rowsOf(session)).map((r) => r.role)).toEqual(["user"]);
    });
  });

  it.each([false, true])("hurtigkommando: kan raden ikke merkes, lages det ikke noe svar (vakt %s)", async (guard) => {
    await quiet(async () => {
      const session = await newSession();
      const s = chat(session, { guard, markFails: true });
      await expect(s.say("run-rate")).rejects.toThrow("restricted_marking_failed");
      expect(s.reports).toEqual([]);
      expect((await rowsOf(session)).map((r) => r.role)).toEqual(["user"]);
    });
  });
});

describe("B: et svar gitt med en begrenset melding i konteksten merkes også (kun lagring)", () => {
  const stored = async (session: string, piece: string): Promise<Array<{ turn_restricted: boolean; restricted: boolean }>> =>
    (await admin.query("SELECT turn_restricted, restricted FROM messages WHERE session_id = $1 AND role = 'assistant' AND content LIKE $2", [session, `%${piece}%`])).rows as Array<{ turn_restricted: boolean; restricted: boolean }>;

  it.each([["web", false], ["web", true], ["voice", false], ["voice", true]] as const)("fra %s (vakt %s): svaret vises ikke på andre kanaler, og rutingen er uendret", async (channel, guard) => {
    await quiet(async () => {
      const session = await newSession();
      const s = chat(session, { guard });
      await s.say(BY_CONTEXT, { reply: "Her er merke-1640.", channel });
      // Uten vakten rutes turen som før (kun lagringen endres; uten lokal modell går småprat fortsatt til gratis sky). Med vakten låser den merkede historikken turen lokalt, også som før.
      s.local.up = guard;
      const next = await s.say("takk", { reply: "Som sagt: merke-1641.", channel });
      s.local.up = true;
      expect(seen(next.calls)).toContain("merke-1640");
      expect(providersOf(next.calls)).toEqual(guard ? ["gemma_local"] : [FREE]);
      const [row] = await stored(session, "merke-1641");
      expect(row!.turn_restricted || row!.restricted).toBe(true);
      // Skyv den første turen ut av det nylige vinduet, så det ikke er halen som skjuler svaret.
      await s.say("ok", { channel });
      await s.say("fint", { channel });
      const other = await s.say("takk", { channel: "telegram" });
      expect(seen(other.calls)).not.toMatch(/merke-164[01]/);
    });
  });

  it("en rad merket restricted (uten turn_restricted) arves også uten vakten", async () => {
    await quiet(async () => {
      const session = await newSession();
      await new MessageStore(app).save(identityOf(session, "web"), "user", "merke-1644", { restricted: true });
      await chat(session, { guard: false }).say("takk", { reply: "Vær så god, merke-1645." });
      expect(await stored(session, "merke-1645")).toEqual([{ turn_restricted: true, restricted: false }]);
    });
  });

  it("etter «ny samtale» merkes ingenting videre", async () => {
    await quiet(async () => {
      const session = await newSession();
      const s = chat(session);
      await s.say(BY_CONTEXT, { reply: "Her er merke-1642." });
      await s.say("ny samtale");
      await s.say("takk", { reply: "Vær så god, merke-1643." });
      expect(await stored(session, "merke-1643")).toEqual([{ turn_restricted: false, restricted: false }]);
    });
  });
});

describe("A: kvitteringer og hurtigkommandoer", () => {
  it("kvitteringen for et minneforslag hever ikke nivået", async () => {
    await quiet(async () => {
      const s = chat(await newSession());
      await connectorTurn(s, ["memory.propose", "husk at jeg liker grønn te"], "merke-1650");
      s.local.up = false;
      expect(providersOf((await s.say("takk")).calls)).toEqual([FREE]);
    });
  });

  /** Hver hurtigintensjon: meldingen, og om svaret gjengir data fra en tjeneste. En ny intensjon kompilerer ikke før den står her. */
  const FAST: Readonly<Record<FastIntent["kind"], readonly [string, boolean]>> = {
    system_status: ["status", true], self_diagnosis: ["hva er galt med deg", true], slo_report: ["hvor bra yter du", true], evolution_report: ["hvordan utvikler du deg", true],
    cost_report: ["run-rate", true], value_report: ["min bruk", true], task_status: ["jobbstatus t-1", true], delegate_background: ["oppsummer uka i bakgrunnen", false],
    create_task: ["opprett jobb: lag en liste", false], cancel_task: ["avbryt jobb t-1", false], help: ["hjelp", false], new_conversation: ["ny samtale", false], home_light: ["skru på lyset", false]
  };
  const job = { restricted: false, result: { sammendrag: "merke-1651" } };

  it.each(Object.entries(FAST))("%s: svaret merkes som tjenestedata bare når det gjengir noe slikt", async (_kind, [text, data]) => {
    await quiet(async () => {
      const session = await newSession();
      const s = chat(session, { job });
      await s.say(text);
      const rows = (await admin.query("SELECT connector_data FROM messages WHERE session_id = $1 AND role = 'assistant'", [session])).rows as Array<{ connector_data: boolean }>;
      expect(rows).toEqual([{ connector_data: data }]);
    });
  });

  it("en jobbstatus uten resultat, og en rapport som ikke kan leses, merkes ikke", async () => {
    await quiet(async () => {
      for (const [text, options] of [["jobbstatus t-1", { job: { restricted: false } }], ["hva er galt med deg", { unreadableReports: true }]] as const) {
        const session = await newSession();
        await chat(session, options).say(text);
        const rows = (await admin.query("SELECT connector_data FROM messages WHERE session_id = $1 AND role = 'assistant'", [session])).rows;
        expect(rows, text).toEqual([{ connector_data: false }]);
      }
    });
  });

  it("småprat etter en selvdiagnose går aldri til gratis skymodell", async () => {
    await quiet(async () => {
      const s = chat(await newSession());
      expect((await s.say("hva er galt med deg")).reply).toContain("merke-1652");
      s.local.up = false;
      const turn = await s.say("takk");
      expect(providersOf(turn.calls)).toEqual(["anthropic"]);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Lagring (migrasjon 315)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
describe("lagring: kanal og nivåmerker settes kun ved innsetting", () => {
  it("kanalen lagres kun for andre kanaler enn eierflatene, merkene fail-closed, og revisjonen bærer dem uten innhold", async () => {
    const session = await newSession();
    const store = new MessageStore(app);
    const ids = [
      await store.save(identityOf(session, "web"), "user", "a"),
      await store.save(identityOf(session, "voice"), "user", "b"),
      await store.save(identityOf(session, "telegram"), "assistant", "c", { connectorData: "ja" as never, turnRestricted: 1 as never }),
      await store.save(identityOf(session, "desktop"), "assistant", "d", { connectorData: false, turnRestricted: undefined as never })
    ];
    const rows = (await admin.query("SELECT message_id, channel, connector_data, turn_restricted FROM messages WHERE session_id = $1", [session])).rows as Array<{ message_id: string; channel: string | null; connector_data: boolean; turn_restricted: boolean }>;
    expect(ids.map((id) => rows.find((r) => r.message_id === id)!).map((r) => [r.channel, r.connector_data, r.turn_restricted])).toEqual([
      [null, false, false], ["voice", false, false], ["telegram", true, true], [null, false, false]
    ]);
    const audit = (await admin.query("SELECT payload FROM audit_events WHERE type = 'message.saved' AND session_id = $1 AND payload->>'connector_data' = 'true'", [session])).rows as Array<{ payload: Record<string, unknown> }>;
    expect(audit.map((r) => r.payload)).toEqual([{ role: "assistant", connector_data: true, turn_restricted: true }]);
    // historien gir merkene tilbake, slik motoren leser dem
    const history = await store.history(identityOf(session, "web"), 20);
    expect(history.map((m) => [m.channel, m.connector_data, m.turn_restricted])).toEqual([[null, false, false], ["voice", false, false], ["telegram", true, true], [null, false, false]]);
  });

  it("app-rollen kan ikke endre kanalen eller tjenestemerket etter innsetting", async () => {
    for (const column of ["channel = NULL", "connector_data = false"]) {
      await expect(app.query(`UPDATE messages SET ${column} WHERE session_id = 's-16-finnes-ikke'`), column).rejects.toThrow(/permission denied/);
    }
  });

  it("markTurnRestricted merker kun egen tenant og sesjon, én gang, og revisjonen bærer bare meldings-id-en", async () => {
    const session = await newSession();
    const other = await newSession();
    const store = new MessageStore(app);
    const id = await store.save(identityOf(session, "web"), "user", "innhold");
    expect(await store.markTurnRestricted(identityOf(other, "web"), id)).toBe(false);
    expect(await store.markTurnRestricted(identityOf(session, "web"), "msg-finnes-ikke")).toBe(false);
    expect(await store.markTurnRestricted(identityOf(session, "web"), id)).toBe(true);
    expect(await store.markTurnRestricted(identityOf(session, "web"), id)).toBe(true);
    const marks = (await admin.query("SELECT payload FROM audit_events WHERE type = 'message.turn_restricted_marked' AND session_id = $1", [session])).rows as Array<{ payload: unknown }>;
    expect(marks.map((r) => r.payload)).toEqual([{ message_id: id }]);
    expect((await admin.query("SELECT turn_restricted, restricted FROM messages WHERE message_id = $1", [id])).rows).toEqual([{ turn_restricted: true, restricted: false }]);
  });

  it("merket er enveis: verken app-rollen eller en superbruker kan fjerne det", async () => {
    const session = await newSession();
    const id = await new MessageStore(app).save(identityOf(session, "web"), "assistant", "svar", { turnRestricted: true });
    const clear = "UPDATE messages SET turn_restricted = false WHERE message_id = $1";
    await expect(admin.query(clear, [id])).rejects.toThrow(/messages_turn_restricted_monotonic/);
    await expect(withTenantTransaction(app, T, (c) => c.query(clear, [id]))).rejects.toThrow(/messages_turn_restricted_monotonic/);
    expect((await admin.query("SELECT turn_restricted FROM messages WHERE message_id = $1", [id])).rows).toEqual([{ turn_restricted: true }]);
  });
});
