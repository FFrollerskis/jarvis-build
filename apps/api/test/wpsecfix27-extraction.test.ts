import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { ConfirmationStore, ContextBuilder, MessageStore, createPool, runMigrations, type StoredMessage } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { LlmExtractionAdapter, LocalHashEmbedding, MemoryRetriever, MemoryWriter } from "@jarvis/memory";
import { MemoryTraceSink, ModelGateway, type CompleteInput } from "@jarvis/model-gateway";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import type { ModelProviderAdapter, ModelRequest, ModelResult, ToolCallRequest } from "@jarvis/provider-adapters";
import type { InProcessWorker, TaskService } from "@jarvis/tasks";
import { MemorySearchTransport, MeshToolExecutor, SURFACE_LIMITS, ToolGateway, buildToolManifest, curatedReadOnlyMeshTools, memoryToolDefinitions, type TurnContext } from "@jarvis/tool-gateway";
import { ConversationEngine } from "../src/conversation.ts";
import { createMemoryIngest } from "../src/memory-ingest.ts";

/**
 * WP-SECFIX27: minneuttrekket holder nivået til radene det får. Ekte ConversationEngine, ContextBuilder, MessageStore, ModelGateway (skriptede leverandører), LlmExtractionAdapter, MemoryWriter og MeshToolExecutor mot
 * embedded Postgres. Uttrekket fanges ved modellporten, så testene ser hvilken leverandør som fikk hva. Syntetiske data uten ord klassifisereren kjenner.
 */
const T = "tenant-secfix27-uttrekk";
const OWNER = "person-eier";
const ROUTE = { provider: "anthropic", model: "claude-sonnet-5-5" };
const SECRET = "SECRET_RESTRICTED";
/** Minnetreff merket særlig følsomt uten at teksten sier noe: turen blir begrenset, og svaret står som turen. */
const MEMORY_ASK = "kapittel sju: hva vet du?";
const MARKER = "kappelunde";
const RESTRICTED_REPLY = `Notatet ${MARKER} ligger i blå perm.`;
const FOLLOW_UP = "Husk at vi møtes ved porten på fredag, merke-oppf.";

type Channel = IdentityContext["channel"];
const identityOf = (session: string, channel: Channel = "web"): IdentityContext => ({ person_id: OWNER, tenant_id: T, memory_space_id: "personal", session_id: session, device_id: "d-27", channel, auth_strength: "active" });

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let policy: PolicyGateway;
let retriever: MemoryRetriever;
let confirmations: ConfirmationStore;
let sessionNumber = 0;
const embeddings = new LocalHashEmbedding();
const surface = curatedReadOnlyMeshTools();

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix27-u-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_secfix27_u LOGIN PASSWORD 'pw2'; GRANT jarvis_app TO jarvis_secfix27_u;");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T}','SECFIX27','person');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}','${T}');
  `);
  app = createPool({ ...base, user: "jarvis_secfix27_u", password: "pw2" });
  policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch() });
  retriever = new MemoryRetriever(app, embeddings);
  confirmations = new ConfirmationStore(app);
}, 240_000);
afterAll(async () => { await app?.end(); await admin?.end(); await stop?.(); }, 120_000);

async function newSession(): Promise<string> {
  sessionNumber += 1;
  const id = `s-27-u-${sessionNumber}`;
  await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, status, last_channel, last_device_id) VALUES ($1,$2,$3,'closed','web','d-27')", [id, T, OWNER]);
  return id;
}

interface Extraction { provider: string; said: string; body: string }
type Candidate = { subject: string; content: string; keywords?: string[] };
interface Ask { channel?: Channel; reply?: string; tool?: { name: string; args: Record<string, unknown> }; localDown?: boolean }

const lastUserText = (req: ModelRequest): string => String([...req.messages].reverse().find((m) => m.role === "user")?.content ?? "");

/** Én økt gjennom den ekte motoren. `strip` tar bort nivåmerkene fra den ene av de to historikklesningene uttrekket bygger på (kun for å vise at hver kontroll bærer alene). */
function harness(session: string, options: { strip?: "context-read" | "across-read" } = {}) {
  const extractions: Extraction[] = [];
  const levels: Array<{ said: string; level: string | undefined }> = [];
  const facts = new Map<string, Candidate[]>();
  const plans = new Map<string, Ask>();
  let localDown = false;
  const pending: Array<Promise<unknown>> = [];
  let ingested = 0;
  let turns = 0;
  const usage = { input_tokens: 1, output_tokens: 1 };
  const adapter = (name: string, model: string): ModelProviderAdapter => {
    const next = (req: ModelRequest): ModelResult => {
      if (req.structured_schema !== undefined) {
        const said = String(req.messages[0]?.content ?? "");
        extractions.push({ provider: name, said, body: JSON.stringify(req) });
        const candidates = (facts.get(said) ?? []).map((c) => ({ type: "preference", confidence: 0.95, ...c }));
        return { text: "", structured_output: { candidates }, provider: name, model, usage, latency_ms: 1 } as unknown as ModelResult;
      }
      const plan = plans.get(lastUserText(req));
      if (plan?.tool && req.tools !== undefined && (req.tool_exchanges ?? []).length === 0) {
        const call: ToolCallRequest = { tool_call_id: `c-${++turns}`, tool_name: plan.tool.name, arguments: plan.tool.args, provider: name, model };
        return { text: "", provider: name, model, tool_calls: [call], usage, latency_ms: 1 } as unknown as ModelResult;
      }
      return { text: plan?.reply ?? "Ferdig.", provider: name, model, usage, latency_ms: 1 } as unknown as ModelResult;
    };
    return { name, model, available: () => !(name === "gemma_local" && localDown), complete: async (r: ModelRequest) => next(r), stream: async (r: ModelRequest) => next(r) } as unknown as ModelProviderAdapter;
  };
  const client = { query: async (sql: string) => (typeof sql === "string" && sql.includes("FROM cost_events") ? { rows: [{ spent: 0 }] } : { rows: [] }), release: () => undefined };
  // `openai` er skyleverandøren som kan gi strukturert svar (uttrekket), `anthropic` svarer i chatten.
  const gateway = new ModelGateway({ pool: { connect: async () => client } as unknown as pg.Pool, trace: new MemoryTraceSink(), providers: [adapter("anthropic", ROUTE.model), adapter("openai", "gpt-5"), adapter("gemma_local", "llama3.1:8b")] });
  const writer = new MemoryWriter(app, embeddings, new LlmExtractionAdapter({ complete: async (input: CompleteInput) => { levels.push({ said: String(input.request.messages[0]?.content ?? ""), level: input.sensitivity }); return gateway.complete(input); } }), policy);
  const real = createMemoryIngest(writer);
  const toolGateway = new ToolGateway(app, policy, { name: "test", async get(ref: string) { return `value-for-${ref}`; } });
  for (const tool of memoryToolDefinitions(new MemorySearchTransport(retriever, writer))) toolGateway.register(tool);
  const manifest = buildToolManifest(toolGateway.list());
  const store = new MessageStore(app);
  if (options.strip !== undefined) {
    const read = store.history.bind(store);
    store.history = async (who: IdentityContext, limit?: number, opts?: { acrossReset?: boolean }) => {
      const rows = await read(who, limit as number, opts);
      const hit = (options.strip === "across-read") === (opts?.acrossReset === true);
      return hit ? rows.map((r: StoredMessage) => ({ ...r, restricted: false, turn_restricted: false, turn_pending: false, unsettled_context: false })) : rows;
    };
  }
  const engine = new ConversationEngine({
    messages: store, gateway, context: new ContextBuilder(app),
    tasks: {} as unknown as TaskService, worker: {} as unknown as InProcessWorker, trace: new MemoryTraceSink(), toolTurnRoute: ROUTE,
    newConversationAllowed: () => true,
    memory: {
      contextFor: async () => "",
      contextWithMeta: async (_who: unknown, said: string) => ({ text: "", spaces: [], sensitivities: said.includes("kapittel sju") ? ["special"] : [] }),
      ingest: (who: IdentityContext, said: string, opts?: Parameters<typeof real>[2]) => {
        ingested += 1;
        const done = real(who, said, opts);
        pending.push(done.catch(() => undefined));
        return done;
      }
    } as never,
    tools: {
      definitions: surface.map((m) => m.def),
      executorFor: (who: IdentityContext, turn?: TurnContext) => new MeshToolExecutor(toolGateway, who, 20_000, surface, turn, { manifest, confirmations }),
      select: () => ({ definitions: surface.map((m) => m.def), tool_ids: surface.map((m) => m.tool_id), limits: SURFACE_LIMITS.web_chat })
    }
  } as never);
  /** Én tur, og uttrekket den starter (ventet på). `ingest: false` for kommandoer som ikke har uttrekk. */
  const say = async (text: string, ask: Ask = {}, expectIngest = true): Promise<{ reply: string }> => {
    plans.set(text, ask);
    localDown = ask.localDown === true;
    const before = ingested;
    const spies = [vi.spyOn(console, "log").mockImplementation(() => undefined), vi.spyOn(console, "error").mockImplementation(() => undefined), vi.spyOn(console, "warn").mockImplementation(() => undefined)];
    try {
      const result = await engine.handle(identityOf(session, ask.channel ?? "web"), text);
      if (expectIngest) await vi.waitFor(() => expect(ingested).toBe(before + 1), { timeout: 10_000, interval: 10 });
      await Promise.all(pending);
      return { reply: result.reply };
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  };
  /** Den begrensede turen: minnetreffet gjør den særlig følsom, så den går lokalt og svaret står som turen. */
  const restrictedTurn = async (): Promise<void> => {
    await say(MEMORY_ASK, { reply: RESTRICTED_REPLY });
    const rows = (await admin.query("SELECT role, turn_restricted FROM messages WHERE session_id = $1 ORDER BY created_at, message_id", [session])).rows as Array<{ role: string; turn_restricted: boolean }>;
    expect(rows.slice(-2)).toEqual([{ role: "user", turn_restricted: true }, { role: "assistant", turn_restricted: true }]);
  };
  return {
    say, restrictedTurn, facts, store,
    levelOf: (said: string) => levels.filter((l) => l.said === said).map((l) => l.level),
    extractionsFor: (said: string) => extractions.filter((e) => e.said === said),
    cloudExtractions: () => extractions.filter((e) => e.provider !== "gemma_local")
  };
}

const items = async (needle: string): Promise<Array<{ content: string; sensitivity: string; status: string; subject: string; keywords: string[] | null }>> =>
  (await admin.query("SELECT content, sensitivity, status, subject, keywords FROM memory_items WHERE tenant_id = $1 AND position($2 in content) > 0 ORDER BY created_at, memory_item_id", [T, needle])).rows as never;

describe("uttrekket etter en begrenset tur", () => {
  it("neste tur på eierflaten: nivået er strengest, og uttrekket går til den lokale modellen (med turene)", async () => {
    const s = harness(await newSession());
    await s.restrictedTurn();
    await s.say(FOLLOW_UP);
    expect(s.levelOf(FOLLOW_UP)).toEqual([SECRET]);
    expect(s.extractionsFor(FOLLOW_UP).map((e) => e.provider)).toEqual(["gemma_local"]);
    expect(s.extractionsFor(FOLLOW_UP)[0]!.body).toContain(MARKER);
    for (const e of s.cloudExtractions()) expect(e.body).not.toContain(MARKER);
  });

  it("lokal modell nede: uttrekket blir heller borte enn å gå til skyen", async () => {
    const s = harness(await newSession());
    await s.restrictedTurn();
    await s.say(FOLLOW_UP, { localDown: true });
    expect(s.levelOf(FOLLOW_UP)).toEqual([SECRET]);
    expect(s.extractionsFor(FOLLOW_UP)).toEqual([]);
  });

  it("bak «ny samtale»: radene sendes aldri til uttrekket, og nivået der følger samme regel som chatten (WP-SECFIX5b)", async () => {
    const s = harness(await newSession());
    await s.restrictedTurn();
    await s.say("ny samtale", {}, false);
    await s.say(FOLLOW_UP);
    expect(s.extractionsFor(FOLLOW_UP)).toHaveLength(1);
    expect(s.extractionsFor(FOLLOW_UP)[0]!.body).not.toContain(MARKER);
    expect(s.levelOf(FOLLOW_UP)).toEqual(["PRIVATE"]);
  });

  it.each([
    ["et svar bygd på en annen turs uferdige rad", {}, { unsettledContext: true as const }],
    ["et svar merket som en begrenset tur", {}, { turnRestricted: true as const }],
    ["en rad merket begrenset, med begrenset-vakten av", {}, { restricted: true as const }],
    ["en brukerrad som fortsatt er uferdig", { turnPending: true as const }, {}]
  ])("%s holder uttrekket på strengeste nivå", async (_name, userMark, replyMark) => {
    const session = await newSession();
    const store = new MessageStore(app);
    await store.save(identityOf(session), "user", "Hva sto det i permen?", userMark);
    await store.save(identityOf(session), "assistant", RESTRICTED_REPLY, replyMark);
    const s = harness(session);
    await s.say(FOLLOW_UP, { localDown: true });
    expect(s.levelOf(FOLLOW_UP)).toEqual([SECRET]);
    expect(s.cloudExtractions()).toEqual([]);
  });

  it.each([["bare den ene historikklesningen", "context-read" as const], ["bare den andre", "across-read" as const]])("nivået holdes også når %s bærer merkene", async (_name, strip) => {
    const session = await newSession();
    const s = harness(session);
    await s.restrictedTurn();
    const stripped = harness(session, { strip });
    await stripped.say(FOLLOW_UP, { localDown: true });
    expect(stripped.levelOf(FOLLOW_UP)).toEqual([SECRET]);
    expect(stripped.cloudExtractions()).toEqual([]);
  });

  it("tale etter en begrenset tur på web: radene sendes aldri til taleuttrekket", async () => {
    const s = harness(await newSession());
    await s.restrictedTurn();
    const spoken = "vi møtes ved porten på fredag, merke-tale";
    await s.say(spoken, { channel: "voice" });
    expect(s.extractionsFor(spoken)).toHaveLength(1);
    expect(s.extractionsFor(spoken)[0]!.body).not.toContain(MARKER);
  });

  it("uten begrenset tur: nivået og turene er uendret", async () => {
    const s = harness(await newSession());
    await s.say("hva synes du om grønn te?", { reply: `Grønn te er godt, ${MARKER}.` });
    await s.say(FOLLOW_UP, { localDown: true });
    expect(s.levelOf(FOLLOW_UP)).toEqual(["PRIVATE"]);
    expect(s.extractionsFor(FOLLOW_UP).map((e) => e.provider)).toEqual(["openai"]);
    expect(s.extractionsFor(FOLLOW_UP)[0]!.body).toContain(MARKER);
  });
});

describe("nivået på det som lagres etter en begrenset tur", () => {
  const WORDS = "Husk at vi møtes ved porten på fredag klokka tolv, merke-ord.";
  const facts = (tag: string): Candidate[] => [
    { subject: `eieren.møte.${tag}`, content: `vi møtes ved porten på fredag, merke-ord ${tag}` },
    { subject: `eieren.notat.${tag}`, content: `vi møtes ved porten på fredag, merke-ord ${MARKER} ${tag}` },
    { subject: `eieren.perm.${tag}`, content: `Notatet ${MARKER} ligger i blå perm, ${tag}` },
    { subject: `eieren.${MARKER}.${tag}`, content: `møtes ved porten klokka tolv ${tag}`, keywords: [MARKER, "porten"] }
  ];
  /** Ordene i kandidatene som ikke er eierens (`tag`) må stå i meldingen for at kandidaten skal regnes som eierens egne ord. */
  const said = (tag: string): string => `${WORDS} ${tag}`;

  it("bare eierens egne ord beholder sitt nivå; alt annet lagres strengest, og emne og nøkkelord er eierens ord", async () => {
    const s = harness(await newSession());
    await s.restrictedTurn();
    s.facts.set(said("runde-en"), facts("runde-en"));
    await s.say(said("runde-en"));
    const rows = await items("runde-en");
    expect(rows.map((r) => r.sensitivity)).toEqual(["normal", "special", "special", "normal"]);
    const own = rows[3]!;
    expect(own.subject).not.toContain(MARKER);
    expect(own.keywords ?? []).not.toContain(MARKER);
    expect(own.keywords ?? []).toContain("porten");
  });

  it("en uferdig rad i samtalen: det uttrekket lagrer som ikke er eierens ord, lagres strengest", async () => {
    const session = await newSession();
    await new MessageStore(app).save(identityOf(session), "user", RESTRICTED_REPLY, { turnPending: true });
    const s = harness(session);
    s.facts.set(said("runde-tre"), facts("runde-tre"));
    await s.say(said("runde-tre"));
    expect((await items("runde-tre")).map((r) => r.sensitivity)).toEqual(["normal", "special", "special", "normal"]);
  });

  it("kontroll uten begrenset tur: nivå, emne og nøkkelord som før", async () => {
    const s = harness(await newSession());
    await s.say("hva synes du om grønn te?");
    s.facts.set(said("runde-to"), facts("runde-to"));
    await s.say(said("runde-to"));
    const rows = await items("runde-to");
    expect(rows.map((r) => r.sensitivity)).toEqual(["normal", "normal", "normal", "normal"]);
    expect(rows[3]!.subject).toContain(MARKER);
    expect(rows[3]!.keywords ?? []).toContain(MARKER);
  });

  const proposal = (tag: string) => ({ tool: { name: "suggest_memory", args: { subject: `eieren.${tag}`, content: `Notatet ${MARKER} ligger i blå perm ${tag}`, type: "semantic" } } });
  const proposedLevel = async (tag: string): Promise<string[]> => (await items(`blå perm ${tag}`)).map((r) => r.sensitivity);

  it("et modellforslag i en tur som har merkede rader i samtalen lagres strengest; uten dem som før", async () => {
    const marked = harness(await newSession());
    await marked.restrictedTurn();
    await marked.say("hva mente du med det siste?", proposal("fra-historikken"));
    expect(await proposedLevel("fra-historikken")).toEqual(["special"]);
    const clean = harness(await newSession());
    await clean.say("hva mente du med det siste?", proposal("uten-historikk"));
    expect(await proposedLevel("uten-historikk")).toEqual(["normal"]);
  });

  it("det eieren selv ber om å få lagret i en slik tur beholder sitt nivå", async () => {
    const s = harness(await newSession());
    await s.restrictedTurn();
    const words = "husk at porten males grønn til sommeren";
    await s.say(words, { tool: { name: "suggest_memory", args: { subject: "eieren.porten", content: "porten males grønn til sommeren", type: "semantic" } } });
    expect((await items("males grønn")).map((r) => r.sensitivity)).toEqual(["normal"]);
  });

  it("uferdig rad i samtalen: modellforslaget lagres strengest", async () => {
    const session = await newSession();
    await new MessageStore(app).save(identityOf(session), "user", "Hva sto det i permen?", { turnPending: true });
    const s = harness(session);
    await s.say("hva mente du med det siste?", proposal("uferdig"));
    expect(await proposedLevel("uferdig")).toEqual(["special"]);
  });
});
