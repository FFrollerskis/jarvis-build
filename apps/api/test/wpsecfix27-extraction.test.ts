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
import { MemorySearchTransport, MeshToolExecutor, SURFACE_LIMITS, ToolGateway, buildToolManifest, createTurnContext, curatedReadOnlyMeshTools, memoryToolDefinitions, type TurnContext } from "@jarvis/tool-gateway";
import { ConversationEngine } from "../src/conversation.ts";
import { inheritedReplies } from "../src/history-levels.ts";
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
type Candidate = { subject: string; content: string; keywords?: string[]; entities?: Array<{ kind: string; name: string }> };
interface Ask { channel?: Channel; reply?: string; tool?: { name: string; args: Record<string, unknown> }; localDown?: boolean }

const lastUserText = (req: ModelRequest): string => String([...req.messages].reverse().find((m) => m.role === "user")?.content ?? "");

/** Én økt gjennom den ekte motoren. `strip` tar bort nivåmerkene fra den ene av de to historikklesningene uttrekket bygger på (kun for å vise at hver kontroll bærer alene). `diagnosis` kobler selvdiagnosen bak «status». */
function harness(session: string, options: { strip?: "context-read" | "across-read"; diagnosis?: true } = {}) {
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
    ...(options.diagnosis ? { selfDiagnosis: { run: async () => ({ text: "Alt virker, ingen feil funnet.", personal_context: false }) } } : {}),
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
    say, restrictedTurn, facts, store, writer,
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
    ["et svar merket som en begrenset tur, der spørsmålet også er merket", { turnRestricted: true as const }, { turnRestricted: true as const }],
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

  it("et svar uten spørsmål foran (bygd på en annen turs uferdige rad) er ikke arvet og holder uttrekket på strengeste nivå", async () => {
    const session = await newSession();
    await new MessageStore(app).save(identityOf(session), "assistant", RESTRICTED_REPLY, { unsettledContext: true });
    const s = harness(session);
    await s.say(FOLLOW_UP, { localDown: true });
    expect(s.levelOf(FOLLOW_UP)).toEqual([SECRET]);
    expect(s.cloudExtractions()).toEqual([]);
  });

  it.each([
    ["merket som en begrenset tur", { turnRestricted: true as const }],
    ["bygd på en annen turs uferdige rad", { unsettledContext: true as const }]
  ])("et arvet svar (%s, spørsmålet umerket) sendes ikke med og holder ikke uttrekket lokalt", async (_name, replyMark) => {
    const session = await newSession();
    const store = new MessageStore(app);
    await store.save(identityOf(session), "user", "Hva sto det i permen?");
    await store.save(identityOf(session), "assistant", RESTRICTED_REPLY, replyMark);
    const s = harness(session);
    await s.say(FOLLOW_UP);
    expect(s.levelOf(FOLLOW_UP)).toEqual(["PRIVATE"]);
    const body = s.extractionsFor(FOLLOW_UP)[0]!.body;
    expect(body).toContain("Hva sto det i permen?");
    expect(body).not.toContain(MARKER);
  });

  it("et arvet svar sendes ikke med, men teksten i det klassifiseres fortsatt", async () => {
    const session = await newSession();
    const store = new MessageStore(app);
    // Svaret er fjerde rad foran meldingen (chatten tar det ut av sitt eget vindu, så bare uttrekkets nivå bærer det).
    await store.save(identityOf(session), "user", "Hva sto det i permen?");
    await store.save(identityOf(session), "assistant", `Lønnen står der, ${MARKER}.`, { turnRestricted: true });
    await store.save(identityOf(session), "user", "Og hva mer?");
    await store.save(identityOf(session), "assistant", "Ikke mer.");
    await store.save(identityOf(session), "assistant", "Det var alt.");
    const s = harness(session);
    await s.say(FOLLOW_UP, { localDown: true });
    expect(s.levelOf(FOLLOW_UP)).toEqual([SECRET]);
    expect(s.cloudExtractions()).toEqual([]);
  });

  it("et arvet svar holdes unna også når spørsmålet det hører til, ligger rett utenfor vinduet", async () => {
    const session = await newSession();
    const store = new MessageStore(app);
    await store.save(identityOf(session), "user", "Hva sto det i permen?");
    await store.save(identityOf(session), "assistant", RESTRICTED_REPLY, { turnRestricted: true });
    await store.save(identityOf(session), "user", "Og hva mer?");
    await store.save(identityOf(session), "assistant", "Ikke mer.");
    await store.save(identityOf(session), "assistant", "Det var alt.");
    const s = harness(session);
    await s.say(FOLLOW_UP);
    expect(s.levelOf(FOLLOW_UP)).toEqual(["PRIVATE"]);
    const body = s.extractionsFor(FOLLOW_UP)[0]!.body;
    expect(body).toContain("Og hva mer?");
    expect(body).not.toContain(MARKER);
  });

  it("etter «status» er nivået normalt igjen etter vinduet, selv om svarene fortsatt arver merket", async () => {
    const session = await newSession();
    const s = harness(session, { diagnosis: true });
    await s.say("status", {}, false);
    const turns = ["en", "to", "tre", "fire"].map((n) => `jeg liker grønn te, tur ${n}`);
    for (const [i, text] of turns.entries()) await s.say(text, { reply: `Notert, svarmerke-${i + 1}.`, localDown: i >= 2 });
    expect(turns.map((t) => s.levelOf(t)[0])).toEqual([SECRET, SECRET, "PRIVATE", "PRIVATE"]);
    const replies = (await admin.query("SELECT turn_restricted FROM messages WHERE session_id = $1 AND role = 'assistant' ORDER BY created_at, message_id", [session])).rows as Array<{ turn_restricted: boolean }>;
    expect(replies.map((r) => r.turn_restricted)).toEqual([true, true, true, true, true]); // merkene på radene er som før
    const last = s.extractionsFor(turns[3]!)[0]!;
    expect(last.provider).toBe("openai");
    expect(last.body).toContain("tur tre");
    expect(last.body).not.toContain("svarmerke");
  });

  it("etter en følsom melding og «ny samtale» er nivået normalt igjen etter vinduet", async () => {
    const session = await newSession();
    const s = harness(session);
    await s.say("Jeg har fått ny lønn, merke-lønn.");
    await s.say("ny samtale", {}, false);
    const turns = [1, 2, 3, 4, 5, 6].map((n) => `jeg liker grønn te, runde ${n}`);
    for (const [i, text] of turns.entries()) await s.say(text, { reply: `Notert, svarmerke-${i + 1}.`, localDown: i >= 3 });
    expect(turns.map((t) => s.levelOf(t)[0])).toEqual([SECRET, SECRET, SECRET, "PRIVATE", "PRIVATE", "PRIVATE"]);
    expect(s.cloudExtractions().map((e) => e.said)).toEqual(turns.slice(3));
    for (const e of s.cloudExtractions()) expect(e.body).not.toMatch(/merke-lønn|svarmerke/);
    // Merket på svarene arves videre (modellforslag og jobber følger det), og en senere «ny samtale» stopper arven.
    const lastReply = async (): Promise<boolean> => ((await admin.query("SELECT turn_restricted FROM messages WHERE session_id = $1 AND role = 'assistant' ORDER BY created_at DESC, message_id DESC LIMIT 1", [session])).rows[0] as { turn_restricted: boolean }).turn_restricted;
    expect(await lastReply()).toBe(true);
    await s.say("ny samtale", {}, false);
    await s.say("jeg liker grønn te, runde 7");
    expect(await lastReply()).toBe(false);
  });

  it("arvet er bare et merket svar uten merket eller uferdig spørsmål foran", () => {
    const q = (extra: object = {}) => ({ role: "user", ...extra });
    const a = (extra: object) => ({ role: "assistant", ...extra });
    const inherited = (rows: Array<{ role: string }>): number[] => [...inheritedReplies(rows)].map((row) => rows.indexOf(row));
    expect(inherited([q(), a({ turn_restricted: true }), q(), a({ unsettled_context: true }), a({ turn_restricted: true })])).toEqual([1, 3, 4]);
    expect(inherited([q({ turn_restricted: true }), a({ turn_restricted: true })])).toEqual([]);
    expect(inherited([q({ restricted: true }), a({ turn_restricted: true })])).toEqual([]);
    expect(inherited([q({ turn_pending: true }), a({ turn_restricted: true })])).toEqual([]);
    expect(inherited([q(), a({ restricted: true }), a({ restricted: true, turn_restricted: true }), a({})])).toEqual([]);
    expect(inherited([a({ turn_restricted: true }), q({ turn_restricted: true })])).toEqual([]);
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

  it.each([
    ["et ord eieren ikke skrev i innholdet", "innhold", { subject: "eieren.porten", content: `porten males blankt til sommeren ved ${MARKER} innhold` }],
    ["et ord eieren ikke skrev i emnet", "emne", { subject: `eieren.${MARKER}.porten`, content: "porten males blankt til sommeren emne" }]
  ])("eierens «husk» i en slik tur, men med %s: lagres strengest, ikke i karantene", async (_name, tag, proposed) => {
    const s = harness(await newSession());
    await s.restrictedTurn();
    await s.say(`husk at porten males blankt til sommeren ${tag}`, { tool: { name: "suggest_memory", args: { ...proposed, type: "semantic" } } });
    const rows = await items(`til sommeren`);
    expect(rows.filter((r) => r.content === proposed.content)).toMatchObject([{ sensitivity: "special", status: "active" }]);
  });

  it("uten «husk» er et forslag med bare eierens ord heller ikke unntatt i en slik tur", async () => {
    const s = harness(await newSession());
    await s.restrictedTurn();
    await s.say("porten males svart til høsten", { tool: { name: "suggest_memory", args: { subject: "eieren.porten", content: "porten males svart til høsten", type: "semantic" } } });
    expect((await items("males svart")).map((r) => r.sensitivity)).toEqual(["special"]);
  });

  it("et gjeldende minne uttrekket gjentar ordrett i en slik kontekst beholder nivået sitt; en omskrivning lagres strengest", async () => {
    const session = await newSession();
    const s = harness(session);
    const known = (tag: string): Candidate => ({ subject: `eieren.hage.${tag}`, content: `eierens hage har epler ${tag}` });
    await s.writer.propose(identityOf(session), { ...known("samme"), owner_stated: true });
    await s.writer.propose(identityOf(session), { ...known("sensitiv"), owner_stated: true, sensitivity_floor: "sensitive" });
    await s.restrictedTurn();
    const next = "ja, eplene i hagen min er gode";
    s.facts.set(next, [known("samme"), known("sensitiv"), { subject: "eieren.hage.ny", content: "eierens hage er full av epletrær samme" }]);
    await s.say(next);
    expect(s.levelOf(next)).toEqual([SECRET]);
    expect((await items("har epler")).map((r) => [r.content, r.sensitivity])).toEqual([[known("samme").content, "normal"], [known("sensitiv").content, "sensitive"]]);
    expect((await items("full av epletrær")).map((r) => r.sensitivity)).toEqual(["special"]);
    // Turens eget gulv (en låst tur) hever likevel raden ved en gjentakelse, som før.
    s.facts.set(MEMORY_ASK, [known("samme")]);
    await s.restrictedTurn();
    expect((await items("har epler samme")).map((r) => r.sensitivity)).toEqual(["special"]);
  });

  it("gjentakelsen under et annet emne hever heller ikke minnet (uttrekket så det ikke blant hintene)", async () => {
    const session = await newSession();
    const s = harness(session);
    const old = "kjelleren har betonggulv, merke-kjeller";
    await s.writer.propose(identityOf(session), { subject: "eieren.kjeller.merke", content: old, type: "preference", owner_stated: true });
    // Nyere minner skyver det gamle ut av hintene uttrekket får, så modellens emne slås ikke sammen med det eksisterende før skrivelaget.
    for (let i = 0; i < 13; i++) await s.writer.propose(identityOf(session), { subject: `eieren.fyll.${i}`, content: `fyllfakta nummer ${i} fyll`, owner_stated: true });
    await s.restrictedTurn();
    const next = "ja, eplene i hagen min er gode i dag";
    s.facts.set(next, [{ subject: "eieren.hus.annet", content: old }]);
    await s.say(next);
    expect(s.levelOf(next)).toEqual([SECRET]);
    expect((await items("merke-kjeller")).map((r) => [r.sensitivity, r.status])).toEqual([["normal", "active"]]);
  });

  it("begrenset rad to til fire foran: uttrekket får fortsatt begrenset kontekst, så navn og entitetstype må være gyldige", async () => {
    const s = harness(await newSession());
    await s.restrictedTurn();
    await s.say("hva synes du om grønn te?", { reply: "Den er god." });
    const words = "vi møtes ved porten på fredag, merke-ent";
    s.facts.set(words, [{ subject: "eieren.møte.ent", content: words, entities: [{ kind: "sted", name: "porten" }, { kind: `${MARKER} rom`, name: "fredag" }, { kind: "person", name: MARKER }] }]);
    await s.say(words);
    const linked = (await admin.query("SELECT e.kind, e.name FROM memory_items m JOIN memory_item_entities l ON l.memory_item_id = m.memory_item_id JOIN entities e ON e.entity_id = l.entity_id WHERE m.tenant_id = $1 AND position('merke-ent' in m.content) > 0 ORDER BY e.kind, e.name", [T])).rows;
    expect(linked).toEqual([{ kind: "sted", name: "porten" }]);
  });

  it("uferdig rad i samtalen: modellforslaget lagres strengest", async () => {
    const session = await newSession();
    await new MessageStore(app).save(identityOf(session), "user", "Hva sto det i permen?", { turnPending: true });
    const s = harness(session);
    await s.say("hva mente du med det siste?", proposal("uferdig"));
    expect(await proposedLevel("uferdig")).toEqual(["special"]);
  });
});

describe("modellens minneforslag: en ordrett gjentakelse og nivået", () => {
  let calls = 0;
  const writerFor = (): MemoryWriter => new MemoryWriter(app, embeddings, new LlmExtractionAdapter({ complete: async () => ({ text: "", structured_output: { candidates: [] } }) }), policy);
  const history = (turn: TurnContext): void => { turn.history_marked = true; };

  /** Ett forslag gjennom den ekte executoren, med turmerkene satt direkte. `passthrough`: mappingen sender modellens felt uendret videre, så bare executorens egen filtrering står igjen. */
  const suggest = async (session: string, said: string, args: Record<string, unknown>, mark: (turn: TurnContext) => void = () => undefined, passthrough = false): Promise<unknown> => {
    const tools = new ToolGateway(app, policy, { name: "test", async get(ref: string) { return `value-for-${ref}`; } });
    for (const tool of memoryToolDefinitions(new MemorySearchTransport(retriever, writerFor()))) tools.register(tool);
    const mappings = surface.map((m) => (passthrough && m.tool_id === "memory" && m.action === "propose" ? { ...m, parameters: (modelArgs: Record<string, unknown>) => modelArgs } : m));
    const turn = createTurnContext("web_chat", said);
    mark(turn);
    const executor = new MeshToolExecutor(tools, identityOf(session), 20_000, mappings, turn, { manifest: buildToolManifest(tools.list()), confirmations });
    calls += 1;
    const result = await executor.execute({ tool_call_id: `g-${calls}`, tool_name: "suggest_memory", arguments: args, provider: "gemma_local", model: "m" }, { tenant_id: T, idempotency_key: `k-gjenta-${calls}` });
    expect(result.success, JSON.stringify(result.output)).toBe(true);
    return (result.output as { status?: unknown }).status;
  };

  /** Et gjeldende, betrodd minne på vanlig nivå. */
  const known = async (session: string, subject: string, content: string): Promise<void> => {
    await writerFor().propose(identityOf(session), { subject, content, owner_stated: true });
    expect(await items(content)).toMatchObject([{ sensitivity: "normal", status: "active" }]);
  };

  it.each([
    ["uten «husk», samme emne", "e1", (content: string) => content, "eieren.port.e1"],
    ["eierens «husk» med et emneord eieren ikke skrev", "e2", (content: string) => `husk at ${content}`, `eieren.${MARKER}.e2`]
  ])("gjennom motoren etter en begrenset tur (%s): forslaget hever ikke minnet det gjentar", async (_name, tag, said, subject) => {
    const session = await newSession();
    const s = harness(session);
    const content = `porten er grønn merke-${tag}`;
    await known(session, `eieren.port.${tag}`, content);
    await s.restrictedTurn();
    await s.say(said(content), { tool: { name: "suggest_memory", args: { subject, content, type: "semantic" } } });
    expect(await items(content)).toMatchObject([{ sensitivity: "normal", status: "active" }]);
    const noop = await admin.query("SELECT count(*)::int AS n FROM audit_events a JOIN memory_items m ON a.payload->>'memory_item_id' = m.memory_item_id WHERE a.type = 'memory.noop' AND m.content = $1", [content]);
    expect(noop.rows).toEqual([{ n: 1 }]);
  });

  it.each([
    ["uten «husk», samme emne", "g1", (content: string) => content, "eieren.port.g1", history],
    ["uten «husk», et annet emne", "g2", (content: string) => content, "eieren.hus.g2", history],
    ["eierens «husk» med et emneord eieren ikke skrev", "g3", (content: string) => `husk at ${content}`, `eieren.${MARKER}.g3`, history],
    ["uferdig rad i samtalen", "g4", (content: string) => content, "eieren.port.g4", (turn: TurnContext): void => { turn.history_unsettled = true; }]
  ])("bare historikken (%s): minnet forslaget gjentar ordrett beholder nivået", async (_name, tag, said, subject, mark) => {
    const session = await newSession();
    const content = `porten er grønn merke-${tag}`;
    await known(session, `eieren.port.${tag}`, content);
    expect(await suggest(session, said(content), { subject, content }, mark)).toBe("already_known");
    expect(await items(content)).toMatchObject([{ sensitivity: "normal", status: "active" }]);
  });

  it.each([
    ["turens eget minnegulv", "t1", (turn: TurnContext): void => { turn.history_marked = true; turn.memory_floor = "special"; }],
    ["en låst tur", "t2", (turn: TurnContext): void => { turn.history_marked = true; turn.restricted = true; }],
    ["en begrenset tur uten merket historikk", "t3", (turn: TurnContext): void => { turn.memory_floor = "special"; }]
  ])("%s: en ordrett gjentakelse hever fortsatt minnet", async (_name, tag, mark) => {
    const session = await newSession();
    const content = `porten er grønn merke-${tag}`;
    await known(session, `eieren.port.${tag}`, content);
    await suggest(session, content, { subject: `eieren.port.${tag}`, content }, mark);
    expect(await items(content)).toMatchObject([{ sensitivity: "special", status: "active" }]);
  });

  it("har eierens eget ønske selv et nivå (her et helseord i emnet), heves minnet som før", async () => {
    const session = await newSession();
    const content = "porten er grønn merke-h1";
    await known(session, "eieren.port.h1", content);
    await suggest(session, `husk at ${content}`, { subject: "eieren.migrene.h1", content }, history);
    expect(await items(content)).toMatchObject([{ sensitivity: "special", status: "active" }]);
  });

  it("har eierens eget ønske mellomnivået (her en kontrakt), heves minnet fortsatt selv om emneordet ikke er eierens", async () => {
    const session = await newSession();
    const content = "kontrakten med kunden signeres fredag merke-v1";
    await writerFor().propose(identityOf(session), { subject: "eieren.avtale.v1", content, owner_stated: true });
    expect(await items(content)).toMatchObject([{ sensitivity: "sensitive", status: "active" }]);
    await suggest(session, `husk at ${content}`, { subject: `eieren.${MARKER}.v1`, content }, history);
    expect(await items(content)).toMatchObject([{ sensitivity: "special", status: "active" }]);
  });

  it.each([["den vanlige mappingen", "m1", false], ["en mapping som sender modellens felt videre", "m2", true]])("modellen kan ikke selv be om at gjentakelsen beholder nivået (%s)", async (_name, tag, passthrough) => {
    const session = await newSession();
    const content = `porten er grønn merke-${tag}`;
    await known(session, `eieren.port.${tag}`, content);
    await suggest(session, "se på porten", { subject: `eieren.port.${tag}`, content, repeat_keeps_level: true, sensitivity_floor: "normal" }, (turn) => { turn.memory_floor = "special"; }, passthrough);
    expect(await items(content)).toMatchObject([{ sensitivity: "special", status: "active" }]);
  });

  it("et endret innhold under samme emne lagres fortsatt strengest", async () => {
    const session = await newSession();
    await suggest(session, "se på porten", { subject: "eieren.port.u1", content: "porten er grønn merke-u1" });
    await suggest(session, "se på porten", { subject: "eieren.port.u1", content: "porten er blå merke-u1" }, history);
    expect(await items("merke-u1")).toMatchObject([{ content: "porten er blå merke-u1", sensitivity: "special", status: "quarantined" }]);
  });

  /** Et forslag som motsier et betrodd minne (søsken) på vanlig nivå; `approve` godkjenner det, så det blir et gjeldende minne. */
  const sibling = async (session: string, tag: string, approve: boolean): Promise<string> => {
    await known(session, `eieren.port.${tag}`, `porten er grønn merke-${tag}`);
    const content = `porten er blå merke-${tag}`;
    await suggest(session, "se på porten", { subject: `eieren.port.${tag}`, content });
    const [row] = (await admin.query("SELECT memory_item_id, status, sensitivity FROM memory_items WHERE tenant_id = $1 AND content = $2", [T, content])).rows as Array<{ memory_item_id: string; status: string; sensitivity: string }>;
    expect(row).toMatchObject({ status: "quarantined", sensitivity: "normal" });
    if (approve) expect(await writerFor().promoteFromQuarantine(identityOf(session), "personal", row!.memory_item_id)).toBe(true);
    return content;
  };

  it("et ventende søskenforslag som gjentas i en tur med merket historikk, heves", async () => {
    const session = await newSession();
    const content = await sibling(session, "s1", false);
    await suggest(session, "se på porten", { subject: "eieren.port.s1", content }, history);
    expect(await items(content)).toMatchObject([{ sensitivity: "special", status: "quarantined" }]);
  });

  it.each([["merket historikk alene", "s2", history, "normal"], ["turens eget gulv", "s3", (turn: TurnContext): void => { turn.memory_floor = "special"; }, "special"]])("et godkjent søsken er et gjeldende minne (%s)", async (_name, tag, mark, expected) => {
    const session = await newSession();
    const content = await sibling(session, tag, true);
    await suggest(session, "se på porten", { subject: `eieren.port.${tag}`, content }, mark);
    expect(await items(content)).toMatchObject([{ sensitivity: expected, status: "active" }]);
  });
});
