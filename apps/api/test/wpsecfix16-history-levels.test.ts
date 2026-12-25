import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { ContextBuilder, MessageStore, createPool, runMigrations } from "@jarvis/core";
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

interface Ask { channel?: Channel; tool?: string; reply?: string; provider?: string }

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
function chat(session: string, opts: { guard?: boolean; paid?: boolean; rejectTools?: boolean } = {}) {
  const calls: Call[] = [];
  const executed: string[] = [];
  const failing = new Set<string>();
  const ingests: Array<{ text: string; opts: { recent_turns?: Array<{ content: string }>; min_sensitivity?: string } }> = [];
  const delegations: boolean[] = [];
  const local = { up: true };
  let plan: Ask = {};
  const paid = opts.paid !== false;
  const usage = { input_tokens: 1, output_tokens: 1 };
  const next = (provider: string, model: string, req: ModelRequest): ModelResult => {
    calls.push({ provider, system: String(req.system ?? ""), messages: req.messages.map((m) => ({ role: m.role, content: String(m.content) })) });
    if (opts.rejectTools && provider === "gemma_local" && req.tools && req.tools.length > 0) throw new ProviderError(provider, "bad_request", "does not support tools");
    const wanted = plan.tool ? nameOf(plan.tool) : undefined;
    const offered = wanted ? req.tools?.find((t) => t.name === wanted) : undefined;
    if (wanted && offered && (req.tool_exchanges ?? []).length === 0) {
      return { text: "", provider, model, usage, latency_ms: 1, tool_calls: [{ tool_call_id: `c-${calls.length}`, tool_name: wanted, arguments: argsFor(offered.input_schema as Record<string, unknown>), provider, model }] } as unknown as ModelResult;
    }
    return { text: plan.reply ?? "ok", provider, model, usage, latency_ms: 1 } as unknown as ModelResult;
  };
  const adapter = (name: string, model: string, up: () => boolean): ModelProviderAdapter =>
    ({ name, model, available: up, complete: async (r: ModelRequest) => next(name, model, r), stream: async (r: ModelRequest) => next(name, model, r) }) as unknown as ModelProviderAdapter;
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
      return { ok: true as const, data: { items: [{ name: "oppføring" }] }, output_trust: trustOf.get(key) ?? "untrusted", deduplicated: false };
    }
  } as unknown as ToolGateway;
  const engine = new ConversationEngine({
    messages: new MessageStore(app), context: new ContextBuilder(app), gateway,
    tasks: {} as unknown as TaskService, worker: {} as unknown as InProcessWorker, trace: new MemoryTraceSink(),
    ...(paid ? { toolTurnRoute: ROUTE } : {}),
    newConversationAllowed: () => true,
    costReport: { run: async () => "Rapport klar, merke-1626." },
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
    local, calls, executed, failing, ingests, delegations,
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
      expect(s.ingests[1]!.opts.min_sensitivity).toBe("PRIVATE");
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

  it("app-rollen kan ikke endre kolonnene etter innsetting", async () => {
    for (const column of ["channel = NULL", "connector_data = false", "turn_restricted = false"]) {
      await expect(app.query(`UPDATE messages SET ${column} WHERE session_id = 's-16-finnes-ikke'`), column).rejects.toThrow(/permission denied/);
    }
  });
});
