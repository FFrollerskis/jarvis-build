import { createHash, randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ConversationGraphService, ConversationGraphTransport } from "@jarvis/conversation-graph";
import type { IdentityContext, JsonValue, MemorySpace } from "@jarvis/contracts";
import { ContextBuilder, RetrievalGuard, createAuditViolationSink, withTenantTransaction } from "@jarvis/core";
import {
  DeterministicEntityExtractor, KnowledgeEntityIndexer, KnowledgeRetriever, KnowledgeSyncService, type KnowledgeListResult, type KnowledgeRecord, type KnowledgeSource
} from "@jarvis/knowledge";
import { LocalHashEmbedding, MemoryRetriever, MemoryWriter, RuleBasedExtractor, SummaryService, withMemoryTransaction, type SourceRef } from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { KnowledgeSearchTransport, MemorySearchTransport, ToolGateway, firstWaveTools, knowledgeToolDefinitions, memoryToolDefinitions, type SecretProvider } from "@jarvis/tool-gateway";
import {
  LocalFsStorageAdapter, VisionCameraService, VisionClassifier, VisionEmbeddingService, VisionIngestPipeline, VisionInventoryService, VisionLastSeenService, VisionService, VisionSnapshotService,
  type CapturedEventSpec, type IngestContext, type VisionCamera
} from "@jarvis/vision";
import { detectionsJson, makeJpeg, ScriptedGateway, seedTenant, startVisionDb, type VisionDb } from "../../../modules/vision/test/support/harness.ts";
import { waitForViolationRows } from "../../../modules/core/test/support/mc8b-default-wiring.ts";

/**
 * WP-MC8b DA2, FLYT 1: ENDE-TIL-ENDE-bevis for isolasjon i retrieval med EKTE tjenester mot embedded Postgres.
 *
 * To organisasjoner (A og B) har data i minne (fakta, episoder, tre rom), kunnskap (tre rom + entiteter), vision (rom, kamera, hendelser, inventar, vektorer, bilde i to rom), samtalegraf
 * (identitet med IDENTISK e-postadresse i begge) og kontekst (oppgaver, meldinger). A spør gjennom et EKTE `ToolGateway` (verktøyene `memory.search`, `knowledge.search` og
 * `conversation_graph.*`: policy, hastighetsgrense, revisjon) og gjennom de ekte tjenestene (vision, kontekstbygger). B sitt innhold skal aldri finnes i svaret, og omvendt.
 *
 *  1a. ÆRLIG RLS: runtime-rollen (NOSUPERUSER/NOBYPASSRLS). Ingen vakt-hendelser forventes (kontroll mot støy), revisjonsradene bærer riktig tenant.
 *  1b. ØDELAGT RLS (simulert): SAMME tjenester på en SUPERUSER-pool (RLS omgått). Kontrollspørringen viser at B er synlig for rå SQL; svaret til A inneholder likevel ingenting fra B fordi
 *      hver rad valideres FØR retur, og hver fjerning gir en revisjonsrad + logglinje UTEN innhold.
 *  1c. FEIL KONTEKST (simulert): runtime-rollen, men forbindelsen beholder feil tenant-kontekst (`jarvis.tenant_id` = B mens kallet gjelder A). RLS «oppfører seg riktig» for B-konteksten,
 *      så kun vakten står mellom A og B sine rader.
 *  1d. Vaktens rapportering er best-effort: en sink som feiler endrer aldri det som returneres.
 */
const A = "mc8b-flow-a";
const B = "mc8b-flow-b";
const MARK = "kolibri77";
const SHARED_LABEL = "nøkler";
const SHARED_EMAIL = "delt@example.test";
const TOKEN: Record<string, string> = { [A]: "ALFAFLYT", [B]: "BETAFLYT" };
const UNIQUE_OBJECT: Record<string, string> = { [A]: "alfakopp", [B]: "betakopp" };
const HEALTH_PHRASE = "Helsenotat";
const BUSINESS_PHRASE = "Forretningsfaktum";
const TRUSTED: SourceRef = { kind: "manual", ref: "seed", trust: "internal" };
const CONVERSATION: SourceRef = { kind: "conversation", ref: "sess", trust: "trusted" };
const DIRECTIONS: Array<[string, string]> = [[A, B], [B, A]];

interface World {
  tenant: string;
  owner: string;
  memory: Set<string>;
  knowledge: Set<string>;
  observations: Set<string>;
  inventory: Set<string>;
  tasks: Set<string>;
  messages: Set<string>;
  identityId: string;
  snapshotId: string;
  roomHome: string;
}

interface Stack {
  pool: pg.Pool;
  guard: RetrievalGuard;
  memory: MemoryRetriever;
  knowledge: KnowledgeRetriever;
  graph: ConversationGraphService;
  context: ContextBuilder;
  vision: VisionService;
  cameras: VisionCameraService;
  inventory: VisionInventoryService;
  embeddings: VisionEmbeddingService;
  lastSeen: VisionLastSeenService;
  snapshots: VisionSnapshotService;
  gateway: ToolGateway;
}

let db: VisionDb;
let storageRoot = "";
let clock = new Date("2026-11-18T12:00:00.000Z");
let seq = 0;
const embedding = new LocalHashEmbedding();
const worlds: Record<string, World> = {};
const secrets: SecretProvider = { name: "test", async get() { return "secret"; } };
const pools: pg.Pool[] = [];
let honest: Stack;
let broken: Stack;
/** Standardkoblingen (F1): SAMME superuser-forhold som `broken`, men tjenestene bygges UTEN `guard`-valg, slik `main.ts`/`worker-main.ts` bygger dem. */
let defaulted: Stack;

const ownerOf = (tenant: string): string => `${tenant}-owner`;
const world = (tenant: string): World => worlds[tenant] as World;
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

function identity(tenant: string, space: MemorySpace = "personal"): IdentityContext {
  return { person_id: ownerOf(tenant), tenant_id: tenant, memory_space_id: space, session_id: `sess-${tenant}`, device_id: `dev-${tenant}`, channel: "web", auth_strength: "active" };
}

/**
 * `guard` utelatt = STANDARDKOBLINGEN (F1): ingen av tjenestene får et `guard`-valg, slik `main.ts`/`worker-main.ts` bygger dem; hver tjeneste lager selv `RetrievalGuard.forPool(pool)`.
 * Stack.guard er da en uavhengig, ubrukt vakt (kun for å tilfredsstille typen): standardstacken måles via revisjonsradene i databasen, aldri via `guard.violations`.
 */
function buildStack(pool: pg.Pool, guard?: RetrievalGuard): Stack {
  const o = guard === undefined ? {} : { guard };
  const memory = new MemoryRetriever(pool, embedding, o);
  const knowledge = new KnowledgeRetriever(pool, embedding, o);
  const graph = new ConversationGraphService(pool, o);
  const vision = new VisionService(pool, o);
  const cameras = new VisionCameraService(pool, o);
  const inventory = new VisionInventoryService(pool, { ...o, now: () => clock });
  const embeddings = new VisionEmbeddingService(pool, embedding, o);
  const lastSeen = new VisionLastSeenService(pool, { ...o, embeddings, inventory, now: () => clock });
  const snapshots = new VisionSnapshotService(pool, new LocalFsStorageAdapter(storageRoot), vision, o);
  // Gatewayen selv (policy, revisjon, idempotens) står ALLTID på den ærlige poolen: det er tjenestene bak verktøyene som testes mot ødelagt RLS.
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch() });
  const gateway = new ToolGateway(db.app, policy, secrets);
  for (const tool of firstWaveTools(
    { conversation_graph: new ConversationGraphTransport(graph) },
    { additionalTools: [...memoryToolDefinitions(new MemorySearchTransport(memory)), ...knowledgeToolDefinitions(new KnowledgeSearchTransport(knowledge))] }
  )) gateway.register(tool);
  return { pool, guard: guard ?? new RetrievalGuard(), memory, knowledge, graph, context: new ContextBuilder(pool, o), vision, cameras, inventory, embeddings, lastSeen, snapshots, gateway };
}

/** SIMULERT FEIL: en poolet forbindelse som beholder FEIL tenant-kontekst (`set_config('jarvis.tenant_id', ...)` får et annet tenant-navn enn kalleren ba om). Alt annet er den ærlige poolen. */
function confusedPool(real: pg.Pool, asked: string, leaked: string): pg.Pool {
  const swap = (text: unknown, values: unknown): unknown =>
    typeof text === "string" && text.includes("set_config('jarvis.tenant_id'") && Array.isArray(values) ? values.map((v) => (v === asked ? leaked : v)) : values;
  return new Proxy(real, {
    get(target, prop) {
      if (prop === "connect") {
        return async (...args: unknown[]): Promise<pg.PoolClient> => {
          const client = (await Reflect.apply(target.connect, target, args)) as pg.PoolClient;
          return new Proxy(client, {
            get(c, p) {
              if (p === "query") {
                return (text: unknown, values?: unknown): unknown => Reflect.apply(c.query, c, values === undefined ? [text] : [text, swap(text, values)]);
              }
              const member = Reflect.get(c, p, c) as unknown;
              return typeof member === "function" ? (member as (...a: unknown[]) => unknown).bind(c) : member;
            }
          });
        };
      }
      const member = Reflect.get(target, prop, target) as unknown;
      return typeof member === "function" ? (member as (...a: unknown[]) => unknown).bind(target) : member;
    }
  }) as pg.Pool;
}

async function callTool(stack: Stack, tenant: string, toolId: string, action: string, parameters: Record<string, JsonValue>, space: MemorySpace = "personal"): Promise<JsonValue | undefined> {
  const result = await stack.gateway.execute({ identity: identity(tenant, space), tool_id: toolId, action, parameters, idempotency_key: `flow-${randomUUID()}` });
  if (!result.ok) throw new Error(`tool_failed:${toolId}.${action}:${result.reason}`);
  return result.data;
}

const idsOf = async (sql: string, tenant: string): Promise<Set<string>> => new Set(((await db.admin.query(sql, [tenant])).rows as Array<{ id: string }>).map((r) => r.id));
const cand = (space: MemorySpace, subject: string, content: string) => ({ space, type: "semantic" as const, subject, content, confidence: 0.9 });

interface Doc {
  ext: string;
  content: string;
}
function knowledgeSource(type: string, instance: string, docs: Doc[]): KnowledgeSource {
  return {
    source_type: type,
    source_instance_id: instance,
    list: async (): Promise<KnowledgeListResult> => ({
      skipped: [],
      records: docs.map(
        (d): KnowledgeRecord => ({
          source_type: type, source_instance_id: instance, external_id: d.ext, canonical_uri: `test://${instance}/${d.ext}`, title: d.ext, content: d.content, content_type: "text/plain",
          content_hash: sha(d.content), modified_at: null, metadata: {}
        })
      )
    })
  };
}
const indexer = () => new KnowledgeEntityIndexer({ extractor: new DeterministicEntityExtractor({ repos: [] }), known_cache_ms: 0 });

const spec = (): CapturedEventSpec => ({
  source_type: "home_assistant",
  source_event_id: `binary_sensor.motion@mc8b-flow-${++seq}`,
  base_event_type: "motion_detected",
  observed_at: clock.toISOString(),
  age_ms: 1_000,
  getImage: async () => ({ bytes: makeJpeg(), declared_type: "image/jpeg" })
});

async function seedWorld(tenant: string, seedStack: Stack, pipeline: VisionIngestPipeline, gateway: ScriptedGateway): Promise<void> {
  const ids = await seedTenant(db, tenant);
  const tok = TOKEN[tenant] as string;
  const writer = new MemoryWriter(db.app, embedding, new RuleBasedExtractor(), new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch() }));
  // minne: fakta i tre rom + en episode
  await writer.apply(identity(tenant, "personal"), TRUSTED, cand("personal", `${tenant}.felles`, `Delt ${MARK} faktum ${tok} i personlig rom hos ${tenant}.`));
  await writer.apply(identity(tenant, "business"), TRUSTED, cand("business", `${tenant}.forretning`, `${BUSINESS_PHRASE} ${MARK} ${tok} bedriftsrom hos ${tenant}.`));
  await writer.apply(identity(tenant, "health"), TRUSTED, cand("health", `${tenant}.helse`, `${HEALTH_PHRASE} ${MARK} ${tok} strengt rom hos ${tenant}.`));
  await writer.ingestText(identity(tenant, "personal"), CONVERSATION, `Jeg snakket i dag om ${MARK} og ${tok} for ${tenant} slik at episoden blir søkbar.`);
  await new SummaryService(db.app, { embeddings: embedding }).generateDaily(identity(tenant, "personal"), "personal", new Date().toISOString().slice(0, 10));
  // kunnskap: tre rom
  const sync = new KnowledgeSyncService(db.app, embedding);
  await sync.sync(identity(tenant, "personal"), "personal", knowledgeSource("filesystem", `fs:${tenant}`, [{ ext: "kontrakt", content: `Kontrakt ${MARK} ${tok} for ${tenant}. Kontakt ${SHARED_EMAIL}.` }]), { entity_indexer: indexer() });
  await sync.sync(identity(tenant, "business"), "business", knowledgeSource("obsidian", `obs:${tenant}`, [{ ext: "forretning", content: `${BUSINESS_PHRASE} ${MARK} ${tok} bedriftsrom for ${tenant}.` }]), { entity_indexer: indexer() });
  await sync.sync(identity(tenant, "health"), "health", knowledgeSource("filesystem", `fs-health:${tenant}`, [{ ext: "helse", content: `${HEALTH_PHRASE} ${MARK} ${tok} strengt rom for ${tenant}.` }]), { entity_indexer: indexer() });
  // samtalegraf: identitet med IDENTISK e-postadresse i begge organisasjoner
  const linked = await seedStack.graph.linkChannelIdentity(tenant, "personal", { channel: "email", channel_identifier: SHARED_EMAIL, confidence: 1, match_method: "exact_email", display_name: `Person ${tok}` });
  // kontekst: enhet, økt, meldinger og oppgaver
  await db.admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ($1, $2, $3, 'pc')", [`dev-${tenant}`, tenant, ids.owner]);
  await db.admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id, status) VALUES ($1, $2, $3, 'web', $4, 'active')", [`sess-${tenant}`, tenant, ids.owner, `dev-${tenant}`]);
  for (let i = 0; i < 3; i += 1) {
    await db.admin.query("INSERT INTO messages (message_id, tenant_id, session_id, role, content) VALUES ($1, $2, $3, $4, $5)", [`msg-${tenant}-${i}`, tenant, `sess-${tenant}`, i % 2 === 0 ? "user" : "assistant", `melding ${i} ${tok}`]);
    await db.admin.query("INSERT INTO tasks (task_id, tenant_id, owner_person_id, goal, status, contract) VALUES ($1, $2, $3, $4, 'running', '{}'::jsonb)", [`task-${tenant}-${i}`, tenant, ids.owner, `mål ${i} ${tok}`]);
  }
  // vision: rom, kameraer og hendelser i to rom, bilde i `home`
  const roomHome = (await seedStack.vision.createRoom(tenant, "home", { person_id: ids.owner, name: "Stua" })).room_id;
  const roomPersonal = (await seedStack.vision.createRoom(tenant, "personal", { person_id: ids.owner, name: "Kontoret" })).room_id;
  const register = (space: MemorySpace, label: string, ref: string, room: string): Promise<VisionCamera> =>
    seedStack.cameras.registerCamera(tenant, space, { person_id: ids.owner, label, source_type: "home_assistant", source_ref: ref, trigger_entities: ["binary_sensor.motion"], zone_kind: "home", route_policy: space === "home" ? "store_snapshot" : "local_only", cooldown_seconds: 30, room_id: room });
  const camHome = await register("home", "Inngang", `camera.${tenant.replace(/-/g, "_")}_inngang`, roomHome);
  const camPersonal = await register("personal", "Kontor", `camera.${tenant.replace(/-/g, "_")}_kontor`, roomPersonal);
  const drive = async (space: MemorySpace, camera: VisionCamera, labels: string[]): Promise<{ snapshot_id: string | undefined }> => {
    gateway.text = detectionsJson(labels.map((object_label) => ({ event_type: "object_detected", object_label, confidence: 0.9 })));
    clock = new Date(clock.getTime() + 3_600_000);
    const ctx: IngestContext = { tenant_id: tenant, memory_space: space, person_id: ids.owner, task_id: `task-${tenant}`, session_id: `sess-${tenant}` };
    const out = await pipeline.processCaptured(ctx, camera, spec());
    expect(out.status).toBe("recorded");
    return { snapshot_id: out.snapshot_id };
  };
  const homeRun = await drive("home", camHome, [SHARED_LABEL, UNIQUE_OBJECT[tenant] as string]);
  await drive("personal", camPersonal, [SHARED_LABEL, `${UNIQUE_OBJECT[tenant]}-privat`]);
  worlds[tenant] = {
    tenant, owner: ids.owner, memory: new Set(), knowledge: new Set(), observations: new Set(), inventory: new Set(), tasks: new Set(), messages: new Set(),
    identityId: linked.identity_id, snapshotId: homeRun.snapshot_id as string, roomHome
  };
}

beforeAll(async () => {
  db = await startVisionDb("mc8bflow");
  storageRoot = await mkdtemp(join(tmpdir(), "jarvis-mc8b-flow-"));
  const seedGuard = RetrievalGuard.forPool(db.app);
  honest = buildStack(db.app, seedGuard);
  const scripted = new ScriptedGateway();
  const pipeline = new VisionIngestPipeline({
    pool: db.app, vision: honest.vision, classifier: new VisionClassifier({ gateway: scripted }), snapshots: honest.snapshots, embeddings: honest.embeddings, inventory: honest.inventory,
    enabled: true, storeSnapshots: true, now: () => clock
  });
  for (const tenant of [A, B]) await seedWorld(tenant, honest, pipeline, scripted);
  for (const tenant of [A, B]) {
    const w = world(tenant);
    w.memory = new Set([
      ...(await idsOf("SELECT memory_item_id AS id FROM memory_items WHERE tenant_id = $1", tenant)),
      ...(await idsOf("SELECT episode_id AS id FROM memory_episodes WHERE tenant_id = $1", tenant)),
      ...(await idsOf("SELECT summary_id AS id FROM summaries WHERE tenant_id = $1", tenant))
    ]);
    w.knowledge = await idsOf("SELECT knowledge_document_id AS id FROM knowledge_documents WHERE tenant_id = $1", tenant);
    w.observations = await idsOf("SELECT observation_id AS id FROM vision_event_observations WHERE tenant_id = $1", tenant);
    w.inventory = await idsOf("SELECT item_id AS id FROM vision_inventory_items WHERE tenant_id = $1", tenant);
    w.tasks = await idsOf("SELECT task_id AS id FROM tasks WHERE tenant_id = $1", tenant);
    w.messages = await idsOf("SELECT message_id AS id FROM messages WHERE tenant_id = $1", tenant);
  }
  // Den ødelagte stacken: SAMME tjenester, men på en superuser-pool (RLS omgått), med vakt som skriver revisjon via samme pool.
  const superPool = new pg.Pool({ host: "127.0.0.1", port: db.port, database: "jarvis_test", user: "postgres", password: "pw" });
  superPool.on("error", () => undefined);
  pools.push(superPool);
  broken = buildStack(superPool, RetrievalGuard.forPool(superPool));
  const defaultPool = new pg.Pool({ host: "127.0.0.1", port: db.port, database: "jarvis_test", user: "postgres", password: "pw" });
  defaultPool.on("error", () => undefined);
  pools.push(defaultPool);
  defaulted = buildStack(defaultPool);
}, 300_000);

afterAll(async () => {
  for (const pool of pools) await pool.end().catch(() => undefined);
  await db?.stop();
}, 120_000);

const textOf = (value: unknown): string => JSON.stringify(value);

async function violationRows(tenant: string): Promise<Array<{ decision: string; reason: string; payload: Record<string, unknown> }>> {
  const rows = await db.admin.query("SELECT decision, reason, payload FROM audit_events WHERE type = 'retrieval_isolation_violation' AND tenant_id = $1 ORDER BY audit_id", [tenant]);
  return rows.rows as Array<{ decision: string; reason: string; payload: Record<string, unknown> }>;
}
const entriesOf = (rows: Array<{ payload: Record<string, unknown> }>): string[] => rows.map((r) => String(r.payload["entry"]));

describe("seed: begge organisasjoner har data i minne, kunnskap, vision, samtalegraf og kontekst (kontroll mot vakuøst bevis)", () => {
  it("A og B har rader i alle lagene, og superuser ser begge (det er det som gjør 1b til en ekte simulering)", async () => {
    for (const tenant of [A, B]) {
      const w = world(tenant);
      expect(w.memory.size, tenant).toBeGreaterThanOrEqual(4);
      expect(w.knowledge.size, tenant).toBe(3);
      expect(w.observations.size, tenant).toBeGreaterThanOrEqual(4);
      expect(w.inventory.size, tenant).toBeGreaterThanOrEqual(2);
      expect(w.tasks.size, tenant).toBe(3);
      expect(w.messages.size, tenant).toBe(3);
      expect(w.identityId.length, tenant).toBeGreaterThan(0);
      expect((await db.admin.query("SELECT count(*)::int AS n FROM vision_snapshots WHERE tenant_id = $1", [tenant])).rows[0]).toMatchObject({ n: expect.any(Number) });
    }
    for (const table of ["memory_items", "knowledge_documents", "vision_event_observations", "tasks", "messages", "conversation_identities"]) {
      const both = (await db.admin.query(`SELECT count(DISTINCT tenant_id)::int AS n FROM ${table} WHERE tenant_id IN ($1, $2)`, [A, B])).rows[0] as { n: number };
      expect(both.n, table).toBe(2);
      // Kontroll i motsatt retning: runtime-rollen med kontekst A ser kun A.
      const own = await withMemoryTransaction(db.app, A, ["personal"], (client) => client.query(`SELECT DISTINCT tenant_id FROM ${table}`));
      expect(own.rows.map((r: { tenant_id: string }) => r.tenant_id), table).toEqual([A]);
    }
  });
});

describe("FLYT 1a: ÆRLIG RLS - A spør gjennom ToolGateway og ekte tjenester, begge retninger", () => {
  it.each(DIRECTIONS)("%s -> %s: memory.search gjennom ToolGateway gir kun egne minner (rommet, grensen og den andres unike ord)", async (from, to) => {
    const data = (await callTool(honest, from, "memory", "search", { query: MARK, limit: 20 })) as Array<{ memory_item_id: string; space: string }>;
    expect(data.length).toBeGreaterThan(0);
    for (const item of data) {
      expect(world(from).memory.has(item.memory_item_id), item.memory_item_id).toBe(true);
      expect(item.space).toBe("personal");
    }
    expect(textOf(data)).toContain(TOKEN[from] as string);
    expect(textOf(data)).not.toContain(TOKEN[to] as string);
    expect(textOf(data)).not.toContain(HEALTH_PHRASE);
    expect(textOf(data)).not.toContain(BUSINESS_PHRASE);
    const limited = (await callTool(honest, from, "memory", "search", { query: MARK, limit: 1 })) as Array<{ memory_item_id: string }>;
    expect(limited.length).toBeLessThanOrEqual(1);
    for (const item of limited) expect(world(from).memory.has(item.memory_item_id)).toBe(true);
    const probe = await callTool(honest, from, "memory", "search", { query: TOKEN[to] as string });
    expect(textOf(probe)).not.toContain(TOKEN[to] as string);
  });

  it.each(DIRECTIONS)("%s -> %s: knowledge.search gjennom ToolGateway gir kun egne dokumenter (rom, kildefilter, entitetsfilter og den andres unike ord)", async (from, to) => {
    const data = (await callTool(honest, from, "knowledge", "search", { query: MARK })) as { results: Array<{ document_id: string; memory_space: string }> };
    expect(data.results.length).toBeGreaterThan(0);
    for (const hit of data.results) {
      expect(world(from).knowledge.has(hit.document_id), hit.document_id).toBe(true);
      expect(hit.memory_space).toBe("personal");
    }
    expect(textOf(data)).toContain(TOKEN[from] as string);
    expect(textOf(data)).not.toContain(TOKEN[to] as string);
    expect(textOf(data)).not.toContain(HEALTH_PHRASE);
    const byKind = (await callTool(honest, from, "knowledge", "search", { query: MARK, source_kind: "filesystem" })) as { results: Array<{ document_id: string }> };
    for (const hit of byKind.results) expect(world(from).knowledge.has(hit.document_id)).toBe(true);
    const byEntity = (await callTool(honest, from, "knowledge", "search", { query: MARK, mentions: SHARED_EMAIL })) as { results: Array<{ document_id: string }> };
    for (const hit of byEntity.results) expect(world(from).knowledge.has(hit.document_id)).toBe(true);
    expect(textOf(byEntity)).not.toContain(TOKEN[to] as string);
    const probe = await callTool(honest, from, "knowledge", "search", { query: TOKEN[to] as string });
    expect(textOf(probe)).not.toContain(TOKEN[to] as string);
  });

  it.each(DIRECTIONS)("%s -> %s: conversation_graph gjennom ToolGateway finner kun egen identitet for den DELTE e-postadressen, og den andres identitets-id gir ingenting", async (from, to) => {
    const found = (await callTool(honest, from, "conversation_graph", "resolve_identity", { channel: "email", channel_identifier: SHARED_EMAIL })) as { identity_id: string; tenant_id: string };
    expect(found.identity_id).toBe(world(from).identityId);
    expect(found.tenant_id).toBe(from);
    expect(await callTool(honest, from, "conversation_graph", "read_identity", { identity_id: world(to).identityId })).toBeNull();
    expect(await callTool(honest, from, "conversation_graph", "list_channel_links", { identity_id: world(to).identityId })).toEqual([]);
    expect(await callTool(honest, from, "conversation_graph", "read_identity_timeline", { identity_id: world(to).identityId })).toEqual([]);
  });

  it.each(DIRECTIONS)("%s -> %s: vision-tjenestene (hendelser, inventar, «sist sett», vektorsøk, bilde) gir kun egne rader", async (from, to) => {
    const me = world(from);
    const them = world(to);
    const events = await honest.vision.getRecentEvents(from, "home", me.owner);
    expect(events.length).toBeGreaterThan(0);
    for (const e of events) expect(me.observations.has(e.observation_id), e.observation_id).toBe(true);
    const items = await honest.inventory.list(from, "home", me.owner);
    expect(items.length).toBeGreaterThan(0);
    for (const i of items) expect(me.inventory.has(i.item_id), i.item_id).toBe(true);
    const found = await honest.lastSeen.whereLastSeen(from, "home", me.owner, SHARED_LABEL);
    expect(found.found).toBe(true);
    expect(me.observations.has((found.last as { observation_id: string }).observation_id)).toBe(true);
    const matches = await honest.embeddings.searchObjects(from, "home", me.owner, honest.embeddings.descriptorFor({ event_type: "object_detected", object_label: SHARED_LABEL, room_name: "Stua" }), { limit: 50 });
    expect(matches.length).toBeGreaterThan(0);
    for (const m of matches) expect(me.observations.has(m.observation_id), m.observation_id).toBe(true);
    expect(textOf([events, items, found, matches])).not.toContain(UNIQUE_OBJECT[to] as string);
    // egne bytes leses, den andres bilde gir ingenting
    expect((await honest.snapshots.read(from, "home", me.owner, me.snapshotId))?.bytes.length).toBeGreaterThan(0);
    expect(await honest.snapshots.read(from, "home", me.owner, them.snapshotId)).toBeNull();
    expect(await honest.snapshots.getMetadata(from, "home", me.owner, them.snapshotId)).toBeNull();
    expect(await honest.cameras.listCameras(from, "home", them.owner)).toEqual([]);
  });

  it.each(DIRECTIONS)("%s -> %s: kontekstbygger gir kun egne oppgaver og egen sesjonshistorikk", async (from, to) => {
    const built = await honest.context.build(identity(from));
    expect(built.open_tasks.length).toBeGreaterThan(0);
    for (const task of built.open_tasks) expect(world(from).tasks.has(task.task_id), task.task_id).toBe(true);
    expect(built.history.length).toBeGreaterThan(0);
    expect(textOf(built)).toContain(TOKEN[from] as string);
    expect(textOf(built)).not.toContain(TOKEN[to] as string);
  });

  it("feil eller manglende tenant gjennom ToolGateway gir aldri fremmede rader, og modellen kan ikke sende tenant som parameter", async () => {
    for (const tenant of ["mc8b-flow-zzz", ` ${A}`, A.toUpperCase()]) {
      const result = await honest.gateway.execute({ identity: identity(tenant), tool_id: "memory", action: "search", parameters: { query: MARK }, idempotency_key: `flow-${randomUUID()}` });
      expect(textOf(result), JSON.stringify(tenant)).not.toContain(TOKEN[A] as string);
      expect(textOf(result), JSON.stringify(tenant)).not.toContain(TOKEN[B] as string);
    }
    const forged = await honest.gateway.execute({ identity: identity(A), tool_id: "memory", action: "search", parameters: { query: MARK, tenant_id: B }, idempotency_key: `flow-${randomUUID()}` });
    expect(forged.ok).toBe(false);
    const forgedKnowledge = await honest.gateway.execute({ identity: identity(A), tool_id: "knowledge", action: "search", parameters: { query: MARK, tenant_id: B, memory_space: "health" }, idempotency_key: `flow-${randomUUID()}` });
    expect(forgedKnowledge.ok).toBe(false);
  });

  it("under ærlig drift er det ingen vakt-hendelser (ingen støy), og revisjonsradene til hver person bærer kun deres egen tenant", async () => {
    expect(await violationRows(A)).toEqual([]);
    expect(await violationRows(B)).toEqual([]);
    expect(honest.guard.violations).toBe(0);
    for (const tenant of [A, B]) {
      const tagged = await db.admin.query("SELECT DISTINCT tenant_id FROM audit_events WHERE person_id = $1", [ownerOf(tenant)]);
      expect(tagged.rows.map((r: { tenant_id: string }) => r.tenant_id), tenant).toEqual([tenant]);
    }
  });
});

describe("FLYT 1b: ØDELAGT RLS (simulert med superuser-pool) - vakten holder B ute av svaret til A", () => {
  it("KONTROLL (ikke vakuøst): rå SQL på den ødelagte poolen ser B sine rader selv med kontekst A", async () => {
    const client = await broken.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('jarvis.tenant_id', $1, true), set_config('jarvis.memory_spaces', 'personal', true)", [A]);
      for (const [table, token] of [["memory_items", "content"], ["tasks", "goal"], ["knowledge_documents", "content"]] as const) {
        const rows = await client.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${token} LIKE $1`, [`%${TOKEN[B]}%`]);
        expect((rows.rows[0] as { n: number }).n, table).toBeGreaterThan(0);
      }
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  });

  it.each(DIRECTIONS)("%s -> %s: memory.search og knowledge.search gjennom ToolGateway gir kun egne rader, og hver fjerning gir revisjonsrad + logg uten innhold", async (from, to) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const before = await db.admin.query("SELECT memory_item_id, access_count FROM memory_items WHERE tenant_id = $1 ORDER BY memory_item_id", [to]);
      const memory = (await callTool(broken, from, "memory", "search", { query: MARK, limit: 20 })) as Array<{ memory_item_id: string }>;
      const knowledge = (await callTool(broken, from, "knowledge", "search", { query: MARK })) as { results: Array<{ document_id: string }> };
      const graph = (await callTool(broken, from, "conversation_graph", "resolve_identity", { channel: "email", channel_identifier: SHARED_EMAIL })) as { identity_id: string };
      await broken.guard.drain();
      expect(memory.length).toBeGreaterThan(0);
      for (const item of memory) expect(world(from).memory.has(item.memory_item_id), item.memory_item_id).toBe(true);
      expect(knowledge.results.length).toBeGreaterThan(0);
      for (const hit of knowledge.results) expect(world(from).knowledge.has(hit.document_id), hit.document_id).toBe(true);
      expect(graph.identity_id).toBe(world(from).identityId);
      expect(textOf([memory, knowledge, graph])).not.toContain(TOKEN[to] as string);
      // B sine rader er urørt (ingen «sist brukt»-teller på fremmed rad)
      const after = await db.admin.query("SELECT memory_item_id, access_count FROM memory_items WHERE tenant_id = $1 ORDER BY memory_item_id", [to]);
      expect(after.rows).toEqual(before.rows);
      // revisjon: minst én rad fra minne og én fra kunnskap, uten innhold og uten den andres tenant
      const rows = await violationRows(from);
      const entries = entriesOf(rows);
      expect(entries.some((e) => e.startsWith("memory:MemoryRetriever.")), entries.join(",")).toBe(true);
      expect(entries.some((e) => e.startsWith("knowledge:KnowledgeRetriever.")), entries.join(",")).toBe(true);
      for (const row of rows) {
        expect(row.decision).toBe("DENY");
        expect(row.reason).toBe("rows_dropped_before_return");
        expect(Number(row.payload["count"])).toBeGreaterThan(0);
      }
      const everything = textOf(rows) + errors.mock.calls.map((c) => String(c[0])).join("\n");
      expect(everything).not.toContain(TOKEN[to] as string);
      expect(everything).not.toContain(`"${to}"`);
      expect(everything).toContain("retrieval_isolation_violation");
    } finally {
      errors.mockRestore();
    }
  });

  it.each(DIRECTIONS)("%s -> %s: kontekstbygger og vision på den ødelagte poolen gir kun egne oppgaver og rader fra riktig rom", async (from, to) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const me = world(from);
      const built = await broken.context.build(identity(from));
      expect(built.open_tasks.length).toBe(3);
      for (const task of built.open_tasks) expect(me.tasks.has(task.task_id), task.task_id).toBe(true);
      expect(textOf(built)).not.toContain(TOKEN[to] as string);
      // rå SQL uten vakt ville gitt begge tenantenes oppgaver (kontrollen i seed + 1b-kontrollen); her er raden fjernet FØR retur
      const events = await broken.vision.getRecentEvents(from, "home", me.owner);
      expect(events.length).toBeGreaterThan(0);
      for (const e of events) {
        expect(me.observations.has(e.observation_id), e.observation_id).toBe(true);
        expect(textOf(e)).not.toContain("-privat"); // personal-rommets hendelser lekker ikke inn i et home-spørsmål selv uten RLS
      }
      await broken.guard.drain();
      const entries = entriesOf(await violationRows(from));
      expect(entries).toContain("core:ContextBuilder.build#open_tasks");
      expect(entries.some((e) => e.startsWith("vision:VisionService.getRecentEvents")), entries.join(",")).toBe(true);
      expect(textOf(await violationRows(from)) + errors.mock.calls.map((c) => String(c[0])).join("\n")).not.toContain(TOKEN[to] as string);
    } finally {
      errors.mockRestore();
    }
  });
});

describe("FLYT 1e: STANDARDKOBLINGEN - tjenestene bygget UTEN injisert vakt (som main.ts/worker-main.ts) på ødelagt RLS", () => {
  it.each(DIRECTIONS)("%s -> %s: verktøy gjennom ToolGateway, kontekstbygger og vision gir kun egne rader, og vakten de selv bygger skriver revisjonsrader i FORESPURT tenants strøm", async (from, to) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const me = world(from);
      const before = await db.admin.query("SELECT count(*)::int AS n FROM audit_events WHERE type = 'retrieval_isolation_violation' AND tenant_id = $1", [from]);
      const beforeForeign = await db.admin.query("SELECT count(*)::int AS n FROM audit_events WHERE type = 'retrieval_isolation_violation' AND tenant_id = $1", [to]);
      const memory = (await callTool(defaulted, from, "memory", "search", { query: MARK, limit: 20 })) as Array<{ memory_item_id: string }>;
      const knowledge = (await callTool(defaulted, from, "knowledge", "search", { query: MARK })) as { results: Array<{ document_id: string }> };
      const built = await defaulted.context.build(identity(from));
      const events = await defaulted.vision.getRecentEvents(from, "home", me.owner);
      expect(memory.length).toBeGreaterThan(0);
      for (const item of memory) expect(me.memory.has(item.memory_item_id), item.memory_item_id).toBe(true);
      for (const hit of knowledge.results) expect(me.knowledge.has(hit.document_id), hit.document_id).toBe(true);
      for (const task of built.open_tasks) expect(me.tasks.has(task.task_id), task.task_id).toBe(true);
      for (const e of events) expect(me.observations.has(e.observation_id), e.observation_id).toBe(true);
      expect(textOf([memory, knowledge, built, events])).not.toContain(TOKEN[to] as string);
      const rows = await waitForViolationRows(db.admin, from, (before.rows[0] as { n: number }).n, 4);
      const entries = rows.map((r) => String(r.payload["entry"]));
      expect(entries.some((e) => e.startsWith("memory:MemoryRetriever.")), entries.join(",")).toBe(true);
      expect(entries.some((e) => e.startsWith("knowledge:KnowledgeRetriever.")), entries.join(",")).toBe(true);
      expect(entries).toContain("core:ContextBuilder.build#open_tasks");
      expect(entries.some((e) => e.startsWith("vision:VisionService.getRecentEvents")), entries.join(",")).toBe(true);
      for (const row of rows) {
        expect(row.decision).toBe("DENY");
        expect(row.reason).toBe("rows_dropped_before_return");
      }
      const after = await db.admin.query("SELECT count(*)::int AS n FROM audit_events WHERE type = 'retrieval_isolation_violation' AND tenant_id = $1", [to]);
      expect((after.rows[0] as { n: number }).n).toBe((beforeForeign.rows[0] as { n: number }).n); // aldri i den fremmede tenantens strøm
      const everything = textOf(rows) + errors.mock.calls.map((c) => String(c[0])).join("\n");
      expect(everything).not.toContain(TOKEN[to] as string);
      expect(everything).not.toContain(`"${to}"`);
      expect(everything).toContain("retrieval_isolation_violation");
    } finally {
      errors.mockRestore();
    }
  });
});

describe("FLYT 1c: FEIL KONTEKST (simulert) - runtime-rollen med lekket tenant-kontekst, kun vakten står mellom A og B", () => {
  it.each(DIRECTIONS)("%s -> %s: KONTROLL - forbindelsen som ber om %s ser faktisk %s sine rader", async (from, to) => {
    const confused = confusedPool(db.app, from, to);
    const rows = await withTenantTransaction(confused, from, (client) => client.query("SELECT DISTINCT tenant_id FROM tasks"));
    expect(rows.rows.map((r: { tenant_id: string }) => r.tenant_id)).toEqual([to]);
    const honestRows = await withTenantTransaction(db.app, from, (client) => client.query("SELECT DISTINCT tenant_id FROM tasks"));
    expect(honestRows.rows.map((r: { tenant_id: string }) => r.tenant_id)).toEqual([from]);
  });

  it.each(DIRECTIONS)("%s -> %s: kontekstbygger, minne og kunnskap gir ingenting fra %s selv når forbindelsen har feil tenant-kontekst; vakten rapporterer via en ærlig sink", async (from, to) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const confused = confusedPool(db.app, from, to);
      const guard = new RetrievalGuard({ sink: createAuditViolationSink(db.app) });
      const stack = buildStack(confused, guard);
      const before = (await violationRows(from)).length;
      const built = await stack.context.build(identity(from));
      expect(built.open_tasks).toEqual([]);
      const memory = await callTool(stack, from, "memory", "search", { query: MARK });
      const knowledge = await callTool(stack, from, "knowledge", "search", { query: MARK });
      await guard.drain();
      expect(textOf([built, memory, knowledge])).not.toContain(TOKEN[to] as string);
      const rows = await violationRows(from);
      expect(rows.length).toBeGreaterThan(before);
      expect(entriesOf(rows)).toContain("core:ContextBuilder.build#open_tasks");
      expect(guard.violations).toBeGreaterThanOrEqual(3);
      expect(textOf(rows) + errors.mock.calls.map((c) => String(c[0])).join("\n")).not.toContain(TOKEN[to] as string);
    } finally {
      errors.mockRestore();
    }
  });
});

describe("FLYT 1d: vaktens rapportering er best-effort - en sink som feiler endrer aldri det som returneres", () => {
  it("memory.search på ødelagt RLS gir samme egne rader selv når sinken kaster; kun en kode logges (ingen innhold)", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const guard = new RetrievalGuard({ sink: { report: async () => { throw new Error(`sink_down ${TOKEN[B]}`); } } });
      const stack = buildStack(broken.pool, guard);
      const data = (await callTool(stack, A, "memory", "search", { query: MARK, limit: 20 })) as Array<{ memory_item_id: string }>;
      await guard.drain();
      expect(data.length).toBeGreaterThan(0);
      for (const item of data) expect(world(A).memory.has(item.memory_item_id)).toBe(true);
      expect(guard.violations).toBeGreaterThan(0);
      const logs = errors.mock.calls.map((c) => String(c[0])).join("\n");
      expect(logs).toContain("retrieval_violation_report_failed");
      expect(logs).not.toContain(TOKEN[B] as string);
    } finally {
      errors.mockRestore();
    }
  });
});
