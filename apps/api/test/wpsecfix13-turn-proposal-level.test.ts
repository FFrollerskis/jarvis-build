import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { IdentityContext } from "@jarvis/contracts";
import { ConfirmationStore, ContextBuilder, MessageStore, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { MemoryTraceSink, ModelGateway, type CompleteInput } from "@jarvis/model-gateway";
import { LlmExtractionAdapter, LocalHashEmbedding, MemoryRetriever, MemoryWriter, type MemoryExtractionCompleter } from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import type { ModelProviderAdapter, ModelRequest, ModelResult, ToolCallRequest } from "@jarvis/provider-adapters";
import type { InProcessWorker, TaskService } from "@jarvis/tasks";
import {
  MemorySearchTransport, MeshToolExecutor, ToolGateway, buildToolManifest, createTurnContext, curatedReadOnlyMeshTools, memoryToolDefinitions,
  type ToolDefinition, type TurnContext
} from "@jarvis/tool-gateway";
import { screenToolResultForCloud } from "../src/cloud-tool-screen.ts";
import { ConversationEngine } from "../src/conversation.ts";

/**
 * WP-SECFIX13 (4): turens følsomhetsgulv gjelder også minneforslag modellen gjør med verktøyet. Er turen SECRET_RESTRICTED (tekst, historikk, et begrenset treff en lokal modell har lest, eller en låst tur),
 * lagres forslaget aldri lavere enn `special`, så det ikke går til en skymodell senere. Ekte ConversationEngine, ModelGateway, ToolGateway, MeshToolExecutor og skrivelag mot embedded Postgres; bare modellene er skriptet.
 */
const TENANT = "tenant-secfix13-forslag";
const OWNER = "person-eier";
const identityFor = (session: string): IdentityContext => ({ person_id: OWNER, tenant_id: TENANT, memory_space_id: "personal", session_id: session, device_id: "dev-forslag", channel: "web", auth_strength: "active" });
const ROUTE = { provider: "anthropic", model: "claude-sonnet-5-5" };
/** Ord klassifisereren regner som helse; selve forslagene er nøytrale. */
const HEALTH_MESSAGE = "Jeg fikk diagnosen migrene i går.";

class ScriptedCompleter implements MemoryExtractionCompleter {
  async complete(_input: CompleteInput): Promise<{ text: string; structured_output?: unknown }> {
    return { text: "", structured_output: { candidates: [] } };
  }
}

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let writer: MemoryWriter;
let retriever: MemoryRetriever;
let confirmations: ConfirmationStore;
let policy: PolicyGateway;
const surface = curatedReadOnlyMeshTools().filter((m) => m.tool_id === "memory" || (m.tool_id === "executive" && m.action === "get_capability_status"));
const toolName = (tool_id: string, action: string): string => {
  const found = surface.find((m) => m.tool_id === tool_id && m.action === action)?.def.name;
  if (!found) throw new Error(`verktøy mangler: ${tool_id}.${action}`);
  return found;
};
const LIMITS = { max_tools_per_round: 30, max_schema_tokens: 100_000, max_rounds: 6, max_calls_per_round: 8, max_total_calls: 30 };

const STATUS_TOOL: ToolDefinition = {
  tool_id: "executive", action: "get_capability_status", description: "status", input_schema: z.object({}).passthrough() as unknown as ToolDefinition["input_schema"],
  capability_class: "A", scopes: [], reversible: true, rollback_procedure: "ingen", idempotent_external: true, timeout_ms: 5_000, rate_limit_per_minute: 600, credential_ref: "DEMO_TOKEN", output_trust: "internal",
  transport: { invoke: async () => ({ external_id: "status", data: { ok: true } }) }
};

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix13forslag-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_secfix13_forslag LOGIN PASSWORD 'pw2'; GRANT jarvis_app TO jarvis_secfix13_forslag;");
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','SECFIX13','person');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Eier');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}','${TENANT}');
  `);
  app = createPool({ ...base, user: "jarvis_secfix13_forslag", password: "pw2" });
  const embeddings = new LocalHashEmbedding();
  policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch() });
  writer = new MemoryWriter(app, embeddings, new LlmExtractionAdapter(new ScriptedCompleter()), policy);
  retriever = new MemoryRetriever(app, embeddings);
  confirmations = new ConfirmationStore(app);
}, 240_000);

/** En ny gateway per tur (gatewayens kallgrense per minutt teller ellers på tvers av testene). */
const newToolGateway = (): ToolGateway => {
  const gateway = new ToolGateway(app, policy, { name: "test", async get(ref: string) { return `value-for-${ref}`; } });
  for (const tool of [...memoryToolDefinitions(new MemorySearchTransport(retriever, writer)), STATUS_TOOL]) gateway.register(tool);
  return gateway;
};

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

type Adapter = ModelProviderAdapter & { requests: ModelRequest[] };
type Step = { tool: string; args: Record<string, unknown> };

/** Gjør kallene i `script`, ett per runde, og svarer så med tekst. */
function adapter(name: string, model: string, script: () => Step[], up: () => boolean = () => true): Adapter {
  const requests: ModelRequest[] = [];
  const next = (req: ModelRequest): ModelResult => {
    requests.push(JSON.parse(JSON.stringify(req)) as ModelRequest);
    const usage = { input_tokens: 1, output_tokens: 1 };
    const step = req.tools === undefined ? undefined : script()[req.tool_exchanges?.length ?? 0];
    if (step) {
      const call: ToolCallRequest = { tool_call_id: `c-${requests.length}`, tool_name: step.tool, arguments: step.args, provider: name, model };
      return { text: "", provider: name, model, tool_calls: [call], usage, latency_ms: 1 } as unknown as ModelResult;
    }
    return { text: "Ferdig.", provider: name, model, usage, latency_ms: 1 } as unknown as ModelResult;
  };
  return { name, model, requests, available: up, complete: async (r: ModelRequest) => next(r), stream: async (r: ModelRequest) => next(r) } as unknown as Adapter;
}

function fakeCostPool(): pg.Pool {
  const client = { query: async (sql: string) => (typeof sql === "string" && sql.includes("FROM cost_events") ? { rows: [{ spent: 0 }] } : { rows: [] }), release: () => undefined };
  return { connect: async () => client } as unknown as pg.Pool;
}

const session = async (id: string): Promise<IdentityContext> => {
  await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, status, last_channel, last_device_id) VALUES ($1,$2,$3,'closed','web','dev-forslag')", [id, TENANT, OWNER]);
  return identityFor(id);
};

/** ÉN tur gjennom den ekte samtalemotoren; `route` = skyrute for verktøyturer. */
async function runTurn(identity: IdentityContext, text: string, script: Step[], options: { guard?: boolean; route?: boolean; cloudUp?: boolean } = {}) {
  const logged: string[] = [];
  const spies = [vi.spyOn(console, "log").mockImplementation((line: unknown) => { logged.push(String(line)); }), vi.spyOn(console, "error").mockImplementation(() => undefined)];
  try {
    const cloud = adapter("anthropic", ROUTE.model, () => script, () => options.cloudUp ?? true);
    const local = adapter("gemma_local", "llama3.1:8b", () => script);
    const gateway = new ModelGateway({ pool: fakeCostPool(), trace: new MemoryTraceSink(), providers: [cloud, local] });
    const toolGateway = newToolGateway();
    const manifest = buildToolManifest(toolGateway.list());
    const engine = new ConversationEngine({
      messages: new MessageStore(app), context: new ContextBuilder(app), gateway,
      tasks: {} as unknown as TaskService, worker: {} as unknown as InProcessWorker, trace: new MemoryTraceSink(),
      memory: { contextFor: async () => "", contextWithMeta: async () => ({ text: "", spaces: ["personal"], sensitivities: [] }), ingest: async () => undefined } as never,
      ...(options.guard ? { restrictedContextGuard: true } : {}),
      ...(options.route ? { toolTurnRoute: ROUTE } : {}),
      tools: {
        definitions: surface.map((m) => m.def),
        executorFor: (who: IdentityContext, turn?: TurnContext) => new MeshToolExecutor(toolGateway, who, 20_000, surface, turn, { manifest, confirmations }),
        select: () => ({ definitions: surface.map((m) => m.def), tool_ids: surface.map((m) => m.tool_id), limits: LIMITS })
      }
    });
    await engine.handle(identity, text);
    return { cloud, local, logged };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

const rows = async (needle: string): Promise<Array<{ memory_item_id: string; status: string; sensitivity: string }>> =>
  (await admin.query("SELECT memory_item_id, status, sensitivity FROM memory_items WHERE tenant_id = $1 AND position($2 in content) > 0 ORDER BY created_at", [TENANT, needle])).rows as never;
const propose = (content: string, subject: string): Step => ({ tool: toolName("memory", "propose"), args: { subject, content } });

/** Godkjenner forslaget og søker: hvor mange treff holdes tilbake fra en skymodell. */
async function heldBackAfterApproval(identity: IdentityContext, needle: string): Promise<number> {
  const [row] = await rows(needle);
  expect(await writer.promoteFromQuarantine(identity, "personal", row!.memory_item_id)).toBe(true);
  const hits = await retriever.search(identity, { spaces: ["personal"], query: needle });
  expect(hits.length).toBeGreaterThan(0);
  return screenToolResultForCloud({ tool_call_id: "x", tool_name: "search_my_memory", source: "memory.search", success: true, output: hits, execution_id: "e", at: new Date().toISOString() }, "search_my_memory").withheld;
}

describe("modellens minneforslag i en SECRET_RESTRICTED tur (standardoppsett, vakten av)", () => {
  it("meldingen er begrenset: forslaget lagres som special og går aldri til skyen, selv etter godkjenning", async () => {
    const identity = await session("s-melding");
    const { local, cloud } = await runTurn(identity, HEALTH_MESSAGE, [propose("Eieren liker ro om kvelden, merke-ro", "eieren.ro")]);
    expect(local.requests.length).toBeGreaterThan(0);
    expect(cloud.requests).toEqual([]);
    expect(await rows("merke-ro")).toMatchObject([{ status: "quarantined", sensitivity: "special" }]);
    expect(await heldBackAfterApproval(identity, "merke-ro")).toBe(1);
  });

  it("historikken låser turen: også et forslag i en nøytral melding lagres som special", async () => {
    const identity = await session("s-historikk");
    const messages = new MessageStore(app);
    await messages.save(identity, "user", HEALTH_MESSAGE);
    await messages.save(identity, "assistant", "Det var leit å høre.");
    await runTurn(identity, "Skriv to linjer om dagen.", [propose("Eieren liker stille ettermiddager, merke-stille", "eieren.stille")]);
    expect(await rows("merke-stille")).toMatchObject([{ sensitivity: "special" }]);
  });

  it("eierens egne ord i en låst tur lagres også som special", async () => {
    const identity = await session("s-egne");
    const messages = new MessageStore(app);
    await messages.save(identity, "user", HEALTH_MESSAGE);
    await messages.save(identity, "assistant", "Det var leit å høre.");
    await runTurn(identity, "Husk at stolen merke-stol er blå.", [propose("Stolen merke-stol er blå", "eieren.stol")]);
    expect(await rows("merke-stol")).toMatchObject([{ status: "active", sensitivity: "special" }]);
  });

  it("en lokal modell som har lest et særlig sensitivt treff i turen: forslaget etterpå lagres som special", async () => {
    const identity = await session("s-treff");
    await writer.propose(identity, { subject: "eieren.kveld", content: "Eieren drikker kamille om kvelden", owner_stated: true, sensitivity_floor: "special" });
    await runTurn(identity, "Hva vet du om kvelden min?", [
      { tool: toolName("memory", "search"), args: { query: "kamille kveld" } },
      propose("Eieren legger seg tidlig, merke-tidlig", "eieren.leggetid")
    ]);
    expect(await rows("merke-tidlig")).toMatchObject([{ sensitivity: "special" }]);
  });

  it("skyvarianten faller tilbake til hele historikken lokalt: forslaget lagres som special", async () => {
    const identity = await session("s-reserve");
    const messages = new MessageStore(app);
    await messages.save(identity, "user", HEALTH_MESSAGE);
    await messages.save(identity, "assistant", "Det var leit å høre.");
    const { local, cloud, logged } = await runTurn(identity, "Se hva som er tilkoblet.", [propose("Eieren vil ha korte svar, merke-kort", "eieren.svar")], { route: true, cloudUp: false });
    expect(logged.join("\n")).toContain("q51_cloud_variant_without_sensitive_messages");
    expect(cloud.requests).toEqual([]);
    expect(local.requests.length).toBeGreaterThan(0);
    expect(await rows("merke-kort")).toMatchObject([{ sensitivity: "special" }]);
  });
});

describe("ufarlige turer er uendret", () => {
  it("skyvarianten svarer: skymodellen ser ikke de sensitive meldingene, og forslaget lagres som før", async () => {
    const identity = await session("s-sky");
    const messages = new MessageStore(app);
    await messages.save(identity, "user", HEALTH_MESSAGE);
    await messages.save(identity, "assistant", "Det var leit å høre.");
    const { cloud } = await runTurn(identity, "Se hva som er tilkoblet.", [propose("Eieren bruker lys modus, merke-lys", "eieren.tema")], { route: true });
    expect(cloud.requests.length).toBeGreaterThan(0);
    expect(JSON.stringify(cloud.requests)).not.toContain("migrene");
    expect(await rows("merke-lys")).toMatchObject([{ sensitivity: "normal" }]);
  });

  it("en ufarlig tur: forslaget lagres som før (normal)", async () => {
    const identity = await session("s-ufarlig");
    await runTurn(identity, "Skriv to linjer om dagen.", [propose("Eieren liker grønn te, merke-te", "eieren.te")]);
    expect(await rows("merke-te")).toMatchObject([{ sensitivity: "normal" }]);
  });

  it("vakten på og en ufarlig tur: uendret", async () => {
    const identity = await session("s-ufarlig-vakt");
    await runTurn(identity, "Skriv to linjer om dagen.", [propose("Eieren liker blå kopper, merke-kopp", "eieren.kopp")], { guard: true });
    expect(await rows("merke-kopp")).toMatchObject([{ sensitivity: "normal" }]);
  });
});

describe("executoren: begge merkene på turen gir gulvet", () => {
  let calls = 0;
  const execute = async (mark: (turn: TurnContext) => void, content: string) => {
    const turn = createTurnContext("web_chat", "Skriv to linjer om dagen.");
    mark(turn);
    const toolGateway = newToolGateway();
    const executor = new MeshToolExecutor(toolGateway, identityFor("s-executor"), 20_000, surface, turn, { manifest: buildToolManifest(toolGateway.list()), confirmations });
    calls += 1;
    const step = propose(content, `eieren.executor${calls}`);
    const result = await executor.execute({ tool_call_id: `e-${calls}`, tool_name: step.tool, arguments: step.args, provider: "gemma_local", model: "m" }, { tenant_id: TENANT, idempotency_key: `k-executor-${calls}` });
    expect(result.success, JSON.stringify(result.output)).toBe(true);
  };

  it.each([
    ["låst tur (begrenset-vakten)", (turn: TurnContext) => { turn.restricted = true; }, "merke-vakt", "special"],
    ["turens eget gulv", (turn: TurnContext) => { turn.memory_floor = "special"; }, "merke-gulv", "special"],
    ["ingen av delene", () => undefined, "merke-ingen", "normal"]
  ])("%s", async (_name, mark, marker, expected) => {
    await execute(mark, `Eieren har en lampe, ${marker}`);
    expect(await rows(marker)).toMatchObject([{ sensitivity: expected }]);
  });
});
