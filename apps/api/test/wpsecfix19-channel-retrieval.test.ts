import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PROTECTED_DATA_HIDDEN_NOTE, type IdentityContext, type JsonValue, type MemorySpace } from "@jarvis/contracts";
import { ContextBuilder, MessageStore, RetrievalGuard, createPool, runMigrations, type RetrievalScope, type RowAccessors } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { ErasureService } from "@jarvis/erasure";
import { ClaimVerificationService, KnowledgeRetriever, createKnowledgeClaimsPort, type KnowledgeHitSearchOptions } from "@jarvis/knowledge";
import { LocalHashEmbedding, MemoryRetriever, MemoryWriter, RuleBasedExtractor } from "@jarvis/memory";
import { MemoryTraceSink, ModelGateway, classifyContentSensitivity } from "@jarvis/model-gateway";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ProviderError, type ModelProviderAdapter, type ModelRequest, type ModelResult } from "@jarvis/provider-adapters";
import type { InProcessWorker, TaskService } from "@jarvis/tasks";
import {
  KnowledgeSearchTransport, MemorySearchTransport, MeshToolExecutor, ToolGateway, buildToolManifest, knowledgeToolDefinitions, memoryToolDefinitions, resolveModelToolSurface, selectSurfaceTools,
  type SecretProvider, type Surface, type ToolDefinition, type TurnContext
} from "@jarvis/tool-gateway";
import { ConversationEngine } from "../src/conversation.ts";
import { screenToolResultForCloud } from "../src/cloud-tool-screen.ts";
import { CLAIMS19, MARK19, OTHER_CHANNELS19, OWNER19, T19, identityFor, resetAccess, seedRetrievalWorld, type Channel19 } from "./support/secfix19-world.ts";

/**
 * WP-SECFIX19: minne- og kunnskapshenting per kanal. Utenfor eierens egne kanaler hentes ALDRI rader i helse-rommet eller merket `special` (også beskyttet tekst i tidligere versjoner, sammendrag og profil bygget på
 * slike rader), verken til kontekstblokken, verktøysvar eller hurtigsvar. Modellen får en kort, nøytral linje - ALLTID på slike kanaler, i samme form enten noe ble holdt unna eller ikke. Ekte ConversationEngine, ModelGateway,
 * MessageStore, MemoryRetriever, KnowledgeRetriever, påstandstjeneste og verktøy gjennom ToolGateway/MeshToolExecutor mot embedded Postgres; bare modellleverandøren er skriptet. Syntetiske data (`support/secfix19-world.ts`).
 */
const NOTE = "Noe lagret informasjon kan være utelatt på denne kanalen. Gjelder spørsmålet slikt, si at det kan sjekkes i appen, og ikke gjett. Påstå aldri at noe ikke er lagret.";

/** Tekst fra beskyttede rader, alle lag. Ingen av dem skal forekomme utenfor eierens kanaler. */
const PROTECTED_TEXTS = [
  "medisin for søvnen", "ADHD", "psykolog", "blodprøve", "Time hos legen", "om trening", "hodepine", "tur i skogen", "en rolig dag", "uten kilder", "kilden er borte", "diagnose",
  "Rolig tekst", "Nøytral tekst", "Generell tekst", "Kontonummer", "ny medisin"
];
const leaked = (value: unknown): string[] => PROTECTED_TEXTS.filter((t) => JSON.stringify(value ?? null).includes(t));

/** Det åpne i eierens personlige rom: det en annen kanal skal få med (og bare det). */
const OPEN_MEMORY = ["ep19-coffee", "mi19-client", "mi19-coffee", "mi19-press", "sum19-open"];
const OPEN_DOCS = ["kd19-client", "kd19-coffee", "kd19-entity"];

const EMPTY_TENANT = "t-secfix19-empty";
const embeddings = new LocalHashEmbedding();

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
let appConfig: Parameters<typeof createPool>[0];
let retriever: MemoryRetriever;
let knowledge: KnowledgeRetriever;
let gateway: ToolGateway;
let defs: ToolDefinition[];
let sessionNumber = 0;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix19c-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_secfix19c LOGIN PASSWORD 'pw2'; GRANT jarvis_app TO jarvis_secfix19c;");
  appConfig = { ...base, user: "jarvis_secfix19c", password: "pw2" };
  app = createPool(appConfig);
  await seedRetrievalWorld(admin, app);
  // En eier uten noen lagrede data, til sammenligningen «skjult eller ingenting».
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1,'tom','person')", [EMPTY_TENANT]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1,$2)", [OWNER19, EMPTY_TENANT]);
  retriever = new MemoryRetriever(app, embeddings);
  knowledge = new KnowledgeRetriever(app, embeddings);
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch() });
  const writer = new MemoryWriter(app, embeddings, new RuleBasedExtractor(), policy);
  const secrets: SecretProvider = { name: "test", async get() { return "secret"; } };
  gateway = new ToolGateway(app, policy, secrets);
  const claims = createKnowledgeClaimsPort(new ClaimVerificationService(app));
  defs = [...memoryToolDefinitions(new MemorySearchTransport(retriever, writer)), ...knowledgeToolDefinitions(new KnowledgeSearchTransport(knowledge, claims))];
  for (const def of defs) gateway.register(def);
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const quiet = async <T>(run: () => Promise<T>): Promise<T> => {
  const spies = [vi.spyOn(console, "log").mockImplementation(() => undefined), vi.spyOn(console, "error").mockImplementation(() => undefined), vi.spyOn(console, "warn").mockImplementation(() => undefined)];
  try { return await run(); } finally { for (const s of spies) s.mockRestore(); }
};

const idsOf = (rows: ReadonlyArray<{ memory_item_id: string }>): string[] => rows.map((r) => r.memory_item_id).sort();
const docIds = (rows: ReadonlyArray<{ document_id?: string; knowledge_document_id?: string }>): string[] => rows.map((r) => (r.document_id ?? r.knowledge_document_id) as string).sort();

async function tool(identity: IdentityContext, tool_id: string, action: string, parameters: Record<string, JsonValue>): Promise<unknown> {
  const result = await gateway.execute({ identity, tool_id, action, parameters });
  if (!result.ok) throw new Error(`tool_failed:${tool_id}.${action}:${result.reason}`);
  return result.data;
}

const search = (channel: Channel19, space: MemorySpace, options: Partial<Parameters<MemoryRetriever["search"]>[1]> = {}) =>
  retriever.search(identityFor(channel, space), { spaces: [space], query: MARK19, limit: 40, touch: false, ...options });
const context = (channel: Channel19, space: MemorySpace = "personal", text = MARK19) => retriever.contextWithMeta(identityFor(channel, space), text, { touch: false });
const level = (text: string, meta: { text: string; spaces: string[]; sensitivities: string[] }) =>
  classifyContentSensitivity({ texts: [text, meta.text], memory_spaces: meta.spaces, memory_sensitivities: meta.sensitivities }).sensitivity;

// Midlertidige rader (IKKE i den delte verdenen). Alle id-er inneholder `-tmp-` og fjernes av `removeTmp`.
const addVector = async (kind: "item" | "episode" | "summary", id: string, space: MemorySpace, text: string): Promise<void> => {
  await admin.query("INSERT INTO memory_vectors (ref_kind, ref_id, tenant_id, space, model, dim, embedding) VALUES ($1,$2,$3,$4,$5,$6,$7)", [kind, id, T19, space, embeddings.model, embeddings.dim, await embeddings.embed(text)]);
};

async function addItem(id: string, content: string, opts: { sensitivity?: "normal" | "special"; keywords?: string[]; status?: "active" | "quarantined"; vector?: boolean } = {}): Promise<void> {
  await admin.query(
    `INSERT INTO memory_items (memory_item_id, tenant_id, space, owner_person_id, type, subject, content, source_id, observed_at, valid_from, trust_level, sensitivity, importance, status, keywords)
     VALUES ($1,$2,'personal',$3,'semantic',$1,$4,'src19-conv', now() - interval '1 day', now() - interval '30 days', 'trusted', $5, 5, $6, $7)`,
    [id, T19, OWNER19, content, opts.sensitivity ?? "normal", opts.status ?? "active", opts.keywords ?? []]
  );
  if (opts.vector !== false && (opts.status ?? "active") === "active") await addVector("item", id, "personal", content);
}

async function addEpisode(id: string, content: string, sensitivity: "normal" | "special"): Promise<void> {
  await admin.query(
    `INSERT INTO memory_episodes (episode_id, tenant_id, space, owner_person_id, session_id, channel, role, content, content_hash, observed_at, sensitivity, trust_level)
     VALUES ($1,$2,'personal',$3,'s19-web','web','user',$4,$5, now() - interval '1 day', $6, 'trusted')`,
    [id, T19, OWNER19, content, `h-${id}`, sensitivity]
  );
  await addVector("episode", id, "personal", content);
}

async function addSummary(id: string, content: string, evidence: string[]): Promise<void> {
  await admin.query("INSERT INTO summaries (summary_id, tenant_id, space, scope, scope_key, content, evidence_item_ids, generated_by) VALUES ($1,$2,'personal','daily',$1,$3,$4,'template')", [id, T19, content, evidence]);
  await addVector("summary", id, "personal", content);
}

async function addVersion(itemId: string, content: string, changeKind: "superseded" | "conflict"): Promise<void> {
  await admin.query(
    `INSERT INTO memory_versions (memory_item_id, tenant_id, space, version, subject, content, valid_from, valid_to, change_kind)
     VALUES ($1,$2,'personal',1,'emne',$3, now() - interval '20 days', now() - interval '10 days', $4)`,
    [itemId, T19, content, changeKind]
  );
}

async function addDocument(id: string, content: string, sensitivity: "normal" | "sensitive" | "special", opts: { vector?: boolean; title?: string } = {}): Promise<void> {
  await admin.query(
    `INSERT INTO knowledge_documents (knowledge_document_id, tenant_id, memory_space_id, source_type, source_instance_id, external_id, canonical_uri, title, content, content_type, content_hash, sensitivity)
     VALUES ($1,$2,'personal','obsidian','vault-19',$1,'obsidian://vault/'||$1,$3,$4,'text/markdown','h-'||$1,$5)`,
    [id, T19, opts.title ?? "Notat", content, sensitivity]
  );
  if (opts.vector === true) {
    await admin.query("INSERT INTO knowledge_embeddings (knowledge_document_id, tenant_id, memory_space_id, model, dim, embedding) VALUES ($1,$2,'personal',$3,$4,$5)", [id, T19, embeddings.model, embeddings.dim, await embeddings.embed(content)]);
  }
}

/** Mange dokumenter på én gang (`kd19-tmp-<merkelapp>-<n>`), med vektor av `embed` når den er gitt. Tittelen er «Notat». */
async function addDocuments(tag: string, count: number, content: string, sensitivity: "sensitive" | "special", opts: { embed?: string; space?: MemorySpace } = {}): Promise<string[]> {
  const ids = Array.from({ length: count }, (_, n) => `kd19-tmp-${tag}-${String(n).padStart(4, "0")}`);
  const space = opts.space ?? "personal";
  await admin.query(
    `INSERT INTO knowledge_documents (knowledge_document_id, tenant_id, memory_space_id, source_type, source_instance_id, external_id, canonical_uri, title, content, content_type, content_hash, sensitivity)
     SELECT id, $1, $2, 'obsidian', 'vault-19', id, 'obsidian://vault/' || id, 'Notat', $3, 'text/markdown', 'h-' || id, $4 FROM unnest($5::text[]) AS t(id)`,
    [T19, space, content, sensitivity, ids]
  );
  if (opts.embed !== undefined) {
    await admin.query(
      "INSERT INTO knowledge_embeddings (knowledge_document_id, tenant_id, memory_space_id, model, dim, embedding) SELECT id, $1, $2, $3, $4, $5::real[] FROM unnest($6::text[]) AS t(id)",
      [T19, space, embeddings.model, embeddings.dim, await embeddings.embed(opts.embed), ids]
    );
  }
  return ids;
}

/** Vakten som noterer hvilke dokumenter som leses MED innhold: det er de som må klassifiseres. */
class CountingGuard extends RetrievalGuard {
  readonly read: string[] = [];
  override admit<T>(rows: readonly T[], scope: RetrievalScope, accessors: RowAccessors<T> = {}): T[] {
    const admitted = super.admit(rows, scope, accessors);
    for (const row of admitted) {
      const { content, knowledge_document_id } = row as { content?: unknown; knowledge_document_id?: unknown };
      if (typeof content === "string" && typeof knowledge_document_id === "string") this.read.push(knowledge_document_id);
    }
    return admitted;
  }
}

const counted = (): { guard: CountingGuard; reader: KnowledgeRetriever } => {
  const guard = new CountingGuard();
  return { guard, reader: new KnowledgeRetriever(app, embeddings, { guard }) };
};

/** Søkene slik de to stiene gir dem (id og poeng). */
const hitsOf = async (retrieverFor: KnowledgeRetriever, channel: Channel19, query: string, options: Partial<KnowledgeHitSearchOptions> = {}) =>
  (await retrieverFor.searchHits(identityFor(channel), { query, spaces: ["personal"], limit: 5, ...options })).map((h) => [h.document_id, h.score] as const);
const legacyOf = async (retrieverFor: KnowledgeRetriever, channel: Channel19, query: string, limit = 8) =>
  (await retrieverFor.search(identityFor(channel), { query, spaces: ["personal"], limit })).map((h) => [h.knowledge_document_id, h.score.toFixed(6)] as const);

async function removeTmp(): Promise<void> {
  await admin.query("DELETE FROM memory_links WHERE tenant_id = $1 AND (from_item_id LIKE '%-tmp-%' OR to_item_id LIKE '%-tmp-%')", [T19]);
  await admin.query("DELETE FROM memory_vectors WHERE tenant_id = $1 AND ref_id LIKE '%-tmp-%'", [T19]);
  // Versjonsloggen er append-only; bare slettejobben (samme innstilling) får rydde, og testen rydder sine egne rader.
  const client = await admin.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL jarvis.erasure_in_progress = 'true'");
    await client.query("DELETE FROM memory_versions WHERE tenant_id = $1 AND memory_item_id LIKE '%-tmp-%'", [T19]);
    await client.query("COMMIT");
  } finally {
    client.release();
  }
  await admin.query("DELETE FROM memory_items WHERE tenant_id = $1 AND memory_item_id LIKE '%-tmp-%'", [T19]);
  await admin.query("DELETE FROM memory_episodes WHERE tenant_id = $1 AND episode_id LIKE '%-tmp-%'", [T19]);
  await admin.query("DELETE FROM summaries WHERE tenant_id = $1 AND summary_id LIKE '%-tmp-%'", [T19]);
  await admin.query("DELETE FROM knowledge_links WHERE tenant_id = $1 AND knowledge_document_id LIKE '%-tmp-%'", [T19]);
  await admin.query("DELETE FROM knowledge_embeddings WHERE tenant_id = $1 AND knowledge_document_id LIKE '%-tmp-%'", [T19]);
  await admin.query("DELETE FROM knowledge_documents WHERE tenant_id = $1 AND knowledge_document_id LIKE '%-tmp-%'", [T19]);
}

/** Id, hvordan den kom med og poenget (fire desimaler: ferskheten endrer seg bittelitt mellom to kall). */
const shape = (rows: ReadonlyArray<{ memory_item_id: string; via?: string; score: number }>) => rows.map((r) => ({ id: r.memory_item_id, via: r.via, score: r.score.toFixed(4) }));

describe("WP-SECFIX19 B: minnesøket og kontekstblokken utenfor eierens kanaler", () => {
  it.each(OTHER_CHANNELS19)("%s: personlig rom gir bare de åpne radene, helse-rommet ingenting, forretningsrommet det åpne", async (channel) => {
    const personal = await search(channel, "personal");
    expect(idsOf(personal)).toEqual(OPEN_MEMORY);
    expect(leaked(personal)).toEqual([]);
    expect(await search(channel, "health")).toEqual([]);
    expect(idsOf(await search(channel, "business"))).toEqual(["mi19-biz"]);
  });

  it.each(OTHER_CHANNELS19)("%s: kontekstblokken har det åpne, den nøytrale linjen og ingen beskyttet tekst; nivået følger innholdet", async (channel) => {
    const meta = await context(channel);
    expect(meta.text).toContain("Eieren liker svart kaffe");
    expect(meta.text).toContain("Profil (");
    expect(meta.text.endsWith(NOTE)).toBe(true);
    expect(leaked(meta)).toEqual([]);
    expect(meta.spaces).toEqual(["personal"]);
    expect(meta.sensitivities).not.toContain("special");
    expect(meta.withheld_restricted).toBeGreaterThan(0);
    // Nivået følger det som faktisk vises (den åpne kundeteksten), ikke det som ble holdt unna.
    expect(level(MARK19, meta)).toBe("BUSINESS_CONFIDENTIAL");
    // Helse-rommet har ingenting å vise her, men turen rutes ikke lavere enn før.
    const health = await context(channel, "health");
    expect(health).toMatchObject({ text: NOTE, spaces: ["health"], sensitivities: [], profile_included: false, item_count: 0 });
    expect(level(MARK19, health)).toBe("SECRET_RESTRICTED");
  });

  it("kommende forpliktelser: bare den åpne; merket `special` og helsetekst lagret som `normal` holdes ute", async () => {
    for (const channel of ["voice", "telegram"] as const) {
      const meta = await context(channel, "personal", "hva har jeg avtalt fremover");
      expect(meta.text).toContain("Møte om prosjektplanen");
      expect(leaked(meta)).toEqual([]);
      expect(meta.text.endsWith(NOTE)).toBe(true);
    }
  });

  it("kommende forpliktelser: beskyttede tar ikke plassene til de åpne, og listen har fortsatt høyst fem", async () => {
    try {
      // Seks beskyttede FØR den åpne og seks åpne etter den.
      await admin.query(
        `INSERT INTO memory_items (memory_item_id, tenant_id, space, owner_person_id, type, subject, content, source_id, observed_at, valid_from, trust_level, sensitivity, importance, status)
         SELECT 'mi19-up-bulk-' || k || '-' || n, $1, 'personal', $2, 'commitment', 'oppgave ' || k || n,
                CASE k WHEN 'p' THEN 'Time nummer ' || n || ' hos psykolog.' ELSE 'Lever rapport nummer ' || n || '.' END,
                'src19-conv', now(), now() + CASE k WHEN 'p' THEN interval '1 day' ELSE interval '5 days' END, 'trusted', CASE k WHEN 'p' THEN 'special' ELSE 'normal' END, 8, 'active'
           FROM (VALUES ('p'), ('o')) kinds(k), generate_series(1, 6) n`,
        [T19, OWNER19]
      );
      const meta = await context("voice", "personal", "hva har jeg avtalt fremover");
      expect(meta.text).toMatch(/\[kommende forpliktelse · [^\]]+\] Møte om prosjektplanen/);
      expect(meta.text.match(/\[kommende /g)).toHaveLength(5);
      expect(leaked(meta)).toEqual([]);
    } finally {
      await admin.query("DELETE FROM memory_items WHERE tenant_id = $1 AND memory_item_id LIKE 'mi19-up-bulk-%'", [T19]);
    }
  });

  it("tidssøk: verken den gamle beskyttede versjonen eller raden med den i historikken", async () => {
    const rows = await search("voice", "personal", { query: "kolibri psykolog tirsdager", timeref: new Date(Date.now() - 15 * 86_400_000), limit: 8 });
    expect(rows.map((r) => r.memory_item_id)).not.toContain("mi19-history");
    expect(leaked(rows)).toEqual([]);
  });

  it("et eksakt søk på en beskyttet tekst gir den ikke, heller ikke via vektorgrenen eller lenker", async () => {
    for (const query of ["Eieren har ADHD og en kolibri-rutine.", "Eieren tar medisin for søvnen, kolibri.", "Jeg tok blodprøve i går, kolibri."]) {
      expect(leaked(await search("telegram", "personal", { query, limit: 8 }))).toEqual([]);
    }
  });

  it("beskyttede rader tar ikke plasser fra de åpne, og de regnes aldri som brukt", async () => {
    await resetAccess(admin);
    const rows = await retriever.search(identityFor("voice"), { spaces: ["personal"], query: MARK19, limit: 2 });
    expect(rows.filter((r) => r.via === "search").map((r) => r.memory_item_id).sort()).toEqual(["mi19-client", "mi19-coffee"]);
    const touched = (await admin.query("SELECT memory_item_id FROM memory_items WHERE tenant_id = $1 AND access_count > 0 ORDER BY memory_item_id", [T19])).rows as Array<{ memory_item_id: string }>;
    expect(touched.map((r) => r.memory_item_id)).toEqual(["mi19-client", "mi19-coffee", "mi19-press"]);
    await resetAccess(admin);
  });

  it("uten noe beskyttet å utelate: linjen og formen er de samme likevel", async () => {
    const meta = await context("voice", "business");
    expect(meta.text).toContain("Prosjektmøte");
    expect(meta.text.endsWith(NOTE)).toBe(true);
    expect(meta.withheld_restricted).toBe(0);
    const found = (await tool(identityFor("voice", "business"), "memory", "search", { query: MARK19 })) as { results: Array<{ memory_item_id: string }>; note: string };
    expect(Object.keys(found).sort()).toEqual(["note", "results"]);
    expect(idsOf(found.results)).toEqual(["mi19-biz"]);
  });

  it("eierens kanaler ser alt som før (beviset på at dataene finnes) og får aldri linjen", async () => {
    const meta = await context("web");
    expect(meta.text).toContain("medisin for søvnen");
    expect(meta.text).not.toContain(NOTE);
    expect(level(MARK19, meta)).toBe("SECRET_RESTRICTED");
    expect(idsOf(await search("mobile", "health")).length).toBeGreaterThan(2);
  });

  it("linjen alene gir det laveste nivået: ingen grunner og ingen tvetydige ord", () => {
    // Teksten produktet faktisk sender (NOTE over er den samme, skrevet ut så en omskriving ikke går ubemerket).
    expect(PROTECTED_DATA_HIDDEN_NOTE).toBe(NOTE);
    expect(classifyContentSensitivity({ texts: [PROTECTED_DATA_HIDDEN_NOTE] })).toEqual({ sensitivity: "PUBLIC_OR_LOW_SENSITIVITY", reasons: [] });
  });
});

describe("WP-SECFIX19 B2: svaret på en annen kanal er det samme enten noe er skjult eller ingenting finnes", () => {
  // `health` har bare beskyttede data (minner, dokument, sammendrag, profil); `home` har ingenting.
  const visible = ({ withheld_restricted: _count, ...rest }: Awaited<ReturnType<typeof context>>) => rest;

  it("forutsetningen: eieren ser at dataene finnes i det ene rommet og ikke i det andre", async () => {
    expect(idsOf(await search("web", "health")).length).toBeGreaterThan(0);
    expect(await search("web", "home")).toEqual([]);
    expect(((await tool(identityFor("web", "health"), "knowledge", "search", { query: MARK19 })) as { results: unknown[] }).results.length).toBeGreaterThan(0);
  });

  it.each(["voice", "telegram"] as const)("%s: kontekstblokken er lik (kun tellingen, som ikke når modellen, skiller)", async (channel) => {
    const emptyOwner = (space: MemorySpace) => retriever.contextWithMeta({ ...identityFor(channel, space), tenant_id: EMPTY_TENANT }, MARK19, { touch: false });
    const hidden = await context(channel, "health");
    const empty = await emptyOwner("health");
    expect(hidden.withheld_restricted).toBeGreaterThan(0);
    expect(empty.withheld_restricted).toBe(0);
    expect(visible(hidden)).toEqual(visible(empty));
    expect(empty).toMatchObject({ text: NOTE, spaces: ["health"], sensitivities: [], profile_included: false, item_count: 0 });
    // Et vanlig rom med bare skjulte rader svarer som det samme rommet uten noe.
    try {
      await admin.query(
        `INSERT INTO memory_items (memory_item_id, tenant_id, space, owner_person_id, type, subject, content, source_id, observed_at, valid_from, trust_level, sensitivity, importance, status)
         VALUES ('mi19-tmp-home', $1, 'home', $2, 'semantic', 'emne', 'Rolig notat om kolibri.', 'src19-conv', now(), now(), 'trusted', 'special', 5, 'active')`,
        [T19, OWNER19]
      );
      const hiddenHome = await context(channel, "home");
      expect(hiddenHome.withheld_restricted).toBeGreaterThan(0);
      expect(visible(hiddenHome)).toEqual(visible(await emptyOwner("home")));
      expect(hiddenHome).toMatchObject({ text: NOTE, spaces: [], sensitivities: [] });
    } finally {
      await removeTmp();
    }
  });

  it.each(["voice", "telegram"] as const)("%s: minnesøket og kunnskapssøket svarer likt", async (channel) => {
    for (const [tool_id, action] of [["memory", "search"], ["knowledge", "search"]] as const) {
      const hidden = await tool(identityFor(channel, "health"), tool_id, action, { query: MARK19 });
      const empty = await tool(identityFor(channel, "home"), tool_id, action, { query: MARK19 });
      expect(hidden).toEqual(empty);
      expect(empty).toMatchObject({ results: [], note: NOTE });
    }
  });

  it("forslagslisten: et rom med bare beskyttede forslag svarer som et tomt rom", async () => {
    const empty = await tool(identityFor("voice", "home"), "memory", "list_proposals", {});
    expect(empty).toEqual({ results: [], note: NOTE });
    try {
      await admin.query(
        `INSERT INTO memory_items (memory_item_id, tenant_id, space, owner_person_id, type, subject, content, source_id, observed_at, valid_from, trust_level, sensitivity, importance, status)
         VALUES ('mi19-home-prop', $1, 'home', $2, 'semantic', 'emne', 'Et forslag om en ny medisin.', 'src19-conv', now(), now(), 'untrusted', 'special', 5, 'quarantined')`,
        [T19, OWNER19]
      );
      expect((await tool(identityFor("web", "home"), "memory", "list_proposals", {})) as unknown[]).toHaveLength(1);
      expect(await tool(identityFor("voice", "home"), "memory", "list_proposals", {})).toEqual(empty);
    } finally {
      await admin.query("DELETE FROM memory_items WHERE tenant_id = $1 AND memory_item_id = 'mi19-home-prop'", [T19]);
    }
  });

  it("eierens kanaler: bar liste uten linje, også når ingenting finnes", async () => {
    expect(await tool(identityFor("web", "home"), "memory", "search", { query: MARK19 })).toEqual([]);
    expect(await tool(identityFor("web", "home"), "memory", "list_proposals", {})).toEqual([]);
    expect(await tool(identityFor("web", "home"), "knowledge", "search", { query: MARK19 })).not.toHaveProperty("note");
    expect((await context("web", "home")).text).toBe("");
  });
});

describe("WP-SECFIX19 C: profilen utelates når opphavet ikke kan utelukkes", () => {
  const setProfile = (content: string, sources: string[]) => admin.query("UPDATE memory_profiles SET content = $1, source_item_ids = $2 WHERE tenant_id = $3 AND space = 'personal'", [content, sources, T19]);
  const OPEN = { content: "- [preferanse] Eieren liker svart kaffe, kolibri.", sources: ["mi19-coffee", "mi19-client"] };
  const VARIANTS: Array<[string, string, string[]]> = [
    ["en kilde merket special", "- [fakta] Rolig profiltekst.", ["mi19-coffee", "mi19-meds"]],
    ["en kilde med helsetekst lagret som normal", "- [fakta] Rolig profiltekst.", ["mi19-stale"]],
    ["en kilde med beskyttet tidligere versjon", "- [fakta] Rolig profiltekst.", ["mi19-history"]],
    ["en kilde som ikke finnes", "- [fakta] Rolig profiltekst.", ["mi19-coffee", "mi19-gone"]],
    ["ingen kilder", "- [fakta] Rolig profiltekst.", []],
    ["helsetekst i selve profilen", "- [fakta] Eieren har ADHD. Rolig profiltekst.", ["mi19-coffee"]]
  ];
  it.each(VARIANTS)("%s: ikke på tale, men uendret på web", async (_name, content, sources) => {
    try {
      await setProfile(content, sources);
      const voice = await context("voice");
      expect(voice.text).not.toContain("Rolig profiltekst");
      expect(voice.profile_included).toBe(false);
      expect(voice.text.endsWith(NOTE)).toBe(true);
      expect((await context("web")).text).toContain("Rolig profiltekst");
    } finally {
      await setProfile(OPEN.content, OPEN.sources);
    }
  });

  it("en profil bare av åpne kilder er med også på tale", async () => {
    expect((await context("voice")).profile_included).toBe(true);
  });
});

describe("WP-SECFIX19 D: kunnskap, påstander og forslag gjennom ToolGateway", () => {
  it.each(["voice", "telegram"] as const)("%s: minnesøket som verktøy gir de åpne radene og den nøytrale linjen", async (channel) => {
    const data = (await tool(identityFor(channel), "memory", "search", { query: MARK19, limit: 20 })) as { results: Array<{ memory_item_id: string }>; note: string };
    expect(data.note).toBe(NOTE);
    expect(idsOf(data.results)).toEqual(OPEN_MEMORY);
    expect(leaked(data)).toEqual([]);
    expect(await tool(identityFor(channel, "health"), "memory", "search", { query: MARK19 })).toEqual({ results: [], note: NOTE });
  });

  it("kunnskapssøket: bare åpne dokumenter, ingen beskyttede entitetsnavn, linjen med; helse-rommet tomt; `mentions` like tett", async () => {
    const data = (await tool(identityFor("voice"), "knowledge", "search", { query: MARK19, limit: 10 })) as { results: Array<{ document_id: string; entities?: Array<{ name: string }> }>; notice: string; note?: string };
    expect(docIds(data.results)).toEqual(OPEN_DOCS);
    expect(data.note).toBe(NOTE);
    expect(data.results.find((r) => r.document_id === "kd19-entity")?.entities?.map((e) => e.name)).toEqual(["Eksempel AS"]);
    expect(leaked(data)).toEqual([]);
    const health = (await tool(identityFor("voice", "health"), "knowledge", "search", { query: MARK19 })) as { results: unknown[]; note?: string };
    expect(health).toMatchObject({ results: [], note: NOTE });
    const mentions = (await tool(identityFor("telegram"), "knowledge", "search", { query: MARK19, mentions: "Eksempel AS" })) as { results: Array<{ document_id: string }>; note?: string };
    expect(docIds(mentions.results)).toEqual(["kd19-entity"]);
    expect(mentions.note).toBe(NOTE);
  });

  it("kunnskapssøket: beskyttede treff tar ikke plasser fra de åpne", async () => {
    const hits = await knowledge.searchHits(identityFor("voice"), { query: MARK19, spaces: ["personal"], limit: 2 });
    expect(docIds(hits)).toEqual(["kd19-client", "kd19-coffee"]);
    expect(docIds(await knowledge.search(identityFor("voice"), { query: MARK19, spaces: ["personal"], limit: 10 }))).toEqual(OPEN_DOCS);
  });

  it("kunnskapssøket: høyt rangerte beskyttede treff fyller første bolk, og de åpne leveres likevel", async () => {
    try {
      await admin.query(
        `INSERT INTO knowledge_documents (knowledge_document_id, tenant_id, memory_space_id, source_type, source_instance_id, external_id, canonical_uri, title, content, content_type, content_hash, sensitivity)
         SELECT 'kd19-bulk-' || n, $1, 'personal', 'obsidian', 'vault-19', 'kd19-bulk-' || n, 'obsidian://vault/kd19-bulk-' || n, repeat('kolibri ', 8), repeat('kolibri ', 40), 'text/markdown', 'h-bulk-' || n, 'special' FROM generate_series(1, 4) n`,
        [T19]
      );
      // Forutsetningen: de beskyttede rangerer øverst.
      expect(docIds(await knowledge.searchHits(identityFor("web"), { query: MARK19, spaces: ["personal"], limit: 4 }))).toEqual(["kd19-bulk-1", "kd19-bulk-2", "kd19-bulk-3", "kd19-bulk-4"]);
      expect(docIds(await knowledge.searchHits(identityFor("voice"), { query: MARK19, spaces: ["personal"], limit: 2 }))).toEqual(["kd19-client", "kd19-coffee"]);
    } finally {
      await admin.query("DELETE FROM knowledge_documents WHERE tenant_id = $1 AND knowledge_document_id LIKE 'kd19-bulk-%'", [T19]);
    }
  });

  it("påstandsstatus: den åpne uendret, den beskyttede som den nøytrale formen - aldri «ukjent»", async () => {
    const open = (await tool(identityFor("voice"), "knowledge", "get_claim_status", { claim: CLAIMS19.open })) as { found: boolean; claim: { claim_text: string } };
    expect(open.found).toBe(true);
    expect(open.claim.claim_text).toContain("Kaffe gir");
    expect(await tool(identityFor("voice"), "knowledge", "get_claim_status", { claim: CLAIMS19.protected })).toEqual({ withheld_count: 1, note: NOTE });
    const web = (await tool(identityFor("web"), "knowledge", "get_claim_status", { claim: CLAIMS19.protected })) as { claim: { claim_text: string } };
    expect(web.claim.claim_text).toContain("diagnosen");
  });

  it("påstandsstatus: en harmløs påstand med beskyttet kildeutdrag vises heller ikke utenfor eierens kanaler", async () => {
    const service = new ClaimVerificationService(app);
    const { claim } = await service.registerClaim(identityFor("web"), "personal", { claim_text: "Kolibri er en liten fugl." });
    await service.startResearch(identityFor("web"), "personal", claim.claim_id);
    await service.addEvidence(identityFor("web"), "personal", claim.claim_id, { stance: "supports", source_ref: "https://eksempel.invalid/artikkel-1", excerpt: "Eieren nevnte en blodprøve i samme notat." });
    expect(await tool(identityFor("telegram"), "knowledge", "get_claim_status", { claim_id: claim.claim_id })).toEqual({ withheld_count: 1, note: NOTE });
    expect(JSON.stringify(await tool(identityFor("desktop"), "knowledge", "get_claim_status", { claim_id: claim.claim_id }))).toContain("blodprøve");
  });

  it("sammendrag med blandede kilder (én beskyttet) holdes unna", async () => {
    const setEvidence = (ids: string[]) => admin.query("UPDATE summaries SET evidence_item_ids = $1 WHERE summary_id = 'sum19-open' AND tenant_id = $2", [ids, T19]);
    try {
      await setEvidence(["mi19-coffee", "mi19-meds"]);
      expect(idsOf(await search("voice", "personal"))).toEqual(OPEN_MEMORY.filter((id) => id !== "sum19-open"));
      expect(idsOf(await search("web", "personal"))).toContain("sum19-open");
    } finally {
      await setEvidence(["mi19-coffee", "mi19-client"]);
    }
  });

  it("forslagslisten: bare åpne forslag, og tallet teller bare dem", async () => {
    const data = (await tool(identityFor("voice"), "memory", "list_proposals", {})) as { results: Array<{ memory_item_id: string; total_open: number }>; note: string };
    expect(data.note).toBe(NOTE);
    expect(data.results).toEqual([expect.objectContaining({ memory_item_id: "mi19-prop-open", total_open: 1 })]);
    expect(leaked(data)).toEqual([]);
    expect((await tool(identityFor("web"), "memory", "list_proposals", {})) as unknown[]).toHaveLength(3);
  });

  it("forslagslisten: mange nyere beskyttede forslag skjuler ikke et åpent", async () => {
    try {
      await admin.query(
        `INSERT INTO memory_items (memory_item_id, tenant_id, space, owner_person_id, type, subject, content, source_id, observed_at, valid_from, trust_level, sensitivity, importance, status)
         SELECT 'mi19-bulk-' || n, $1, 'personal', $2, 'semantic', 'emne ' || n, 'Forslag nummer ' || n, 'src19-conv', now(), now(), 'untrusted', 'special', 5, 'quarantined' FROM generate_series(1, 60) n`,
        [T19, OWNER19]
      );
      const data = (await tool(identityFor("voice"), "memory", "list_proposals", {})) as { results: Array<{ memory_item_id: string; total_open: number }> };
      expect(data.results).toEqual([expect.objectContaining({ memory_item_id: "mi19-prop-open", total_open: 1 })]);
      expect((await tool(identityFor("web"), "memory", "list_proposals", {})) as unknown[]).toHaveLength(50);
    } finally {
      await admin.query("DELETE FROM memory_items WHERE tenant_id = $1 AND memory_item_id LIKE 'mi19-bulk-%'", [T19]);
    }
  });

  it("slettekontrollen ser rester også fra en annen kanal (den teller bare)", async () => {
    const service = new ErasureService(app, {} as never, new LocalHashEmbedding());
    const result = await service.verifyErasure({ identity: identityFor("voice"), spaces: ["health"], sentinel: "Generell" });
    expect(result.memory_hits).toBeGreaterThan(0);
    expect(result.hybrid_hits).toBeGreaterThan(0);
  });

  it("skyskjermen godtar den nye formen og holder fortsatt tilbake alt ukjent", () => {
    const result = (source: string, output: unknown) => screenToolResultForCloud({ tool_call_id: "c", tool_name: "t", execution_id: "e", success: true, output, at: new Date().toISOString(), source });
    const item = { memory_item_id: "m", kind: "item", subject: "s", content: "Liker kaffe", type: "semantic", space: "personal", sensitivity: "normal" };
    expect(result("memory.search", { results: [item], note: NOTE }).withheld).toBe(0);
    expect(result("memory.search", { results: [{ ...item, sensitivity: "special" }], note: NOTE })).toMatchObject({ withheld: 1, result: { output: { results: [] } } });
    expect(result("memory.search", { results: [item], note: "annet" }).result.output).toMatchObject({ withheld_count: 1 });
    expect(result("memory.search", { results: [item], note: NOTE, extra: 1 }).result.output).toMatchObject({ withheld_count: 1 });
    expect(result("knowledge.get_claim_status", { withheld_count: 1, note: NOTE }).withheld).toBe(0);
    expect(result("knowledge.get_claim_status", { withheld_count: 1, note: "annet" }).withheld).toBe(1);
  });
});

describe("WP-SECFIX19 G: skjulte rader endrer verken utvalg, rekkefølge eller poeng", () => {
  const RESTRICTED = ["voice", "telegram"] as const;

  it("mange høyt rangerte skjulte treff i alle lag: samme rader, rekkefølge, poeng og kontekstblokk", async () => {
    await resetAccess(admin);
    const measure = async () => Promise.all(RESTRICTED.map(async (channel) => ({ rows: shape(await search(channel, "personal", { limit: 8 })), block: (await context(channel)).text })));
    const before = await measure();
    expect(before[0]?.rows.map((r) => r.id).sort()).toEqual(OPEN_MEMORY);
    try {
      for (let n = 0; n < 45; n += 1) await addItem(`mi19-tmp-h${n}`, `kolibri kolibri kolibri nummer ${n}.`, { sensitivity: "special" });
      for (let n = 0; n < 45; n += 1) await addEpisode(`ep19-tmp-h${n}`, `kolibri kolibri kolibri igjen ${n}.`, "special");
      for (let n = 0; n < 12; n += 1) await addSummary(`sum19-tmp-h${n}`, `Dagssammendrag: kolibri kolibri kolibri ${n}.`, ["mi19-meds"]);
      // Forutsetningen: de skjulte rangerer øverst på eierflaten.
      expect((await search("web", "personal", { limit: 8 })).filter((r) => r.memory_item_id.includes("-tmp-h")).length).toBeGreaterThan(4);
      expect(await measure()).toEqual(before);
    } finally {
      await removeTmp();
      await resetAccess(admin);
    }
  });

  it("lenkeutvidelsen: mange skjulte lenker fortrenger ikke den åpne", async () => {
    try {
      // Id-ene sorterer FØR den åpne lenken, så et tak uten filtrering først ville tatt bare skjulte.
      for (let n = 0; n < 8; n += 1) {
        await addItem(`mi19-a-tmp-${n}`, `Notat nummer ${n}.`, { sensitivity: "special" });
        await admin.query("INSERT INTO memory_links (tenant_id, space, from_item_id, to_item_id, kind, score, created_by) VALUES ($1,'personal','mi19-coffee',$2,'similar',0.9,'seed')", [T19, `mi19-a-tmp-${n}`]);
      }
      const rows = await search("voice", "personal", { limit: 8 });
      expect(rows.find((r) => r.memory_item_id === "mi19-press")?.via).toBe("link");
      expect(rows.map((r) => r.memory_item_id).filter((id) => id.includes("-tmp-"))).toEqual([]);
    } finally {
      await removeTmp();
    }
  });

  it("tidssøket: mange skjulte historiske versjoner fortrenger ikke den åpne", async () => {
    try {
      for (let n = 0; n < 12; n += 1) {
        await addItem(`mi19-a-tmp-v${n}`, `Notat nummer ${n}.`, { sensitivity: "special" });
        await addVersion(`mi19-a-tmp-v${n}`, `Gammel tekst ${n} om onsdager, kolibri.`, "superseded");
      }
      await addItem("mi19-tmp-hist", "Eieren synger i kor.");
      await addVersion("mi19-tmp-hist", "Eieren sang på onsdager, kolibri.", "superseded");
      const rows = await search("voice", "personal", { query: "onsdager kolibri", timeref: new Date(Date.now() - 15 * 86_400_000), limit: 8 });
      expect(rows.filter((r) => r.source.ref.endsWith("(v1)")).map((r) => r.memory_item_id)).toEqual(["mi19-tmp-hist"]);
    } finally {
      await removeTmp();
    }
  });

  it("kunnskapssøket: høyt rangerte skjulte dokumenter endrer verken utvalg, rekkefølge eller poeng", async () => {
    const measure = async () => ({
      hits: (await knowledge.searchHits(identityFor("voice"), { query: MARK19, spaces: ["personal"], limit: 10 })).map((h) => [h.document_id, h.score]),
      legacy: (await knowledge.search(identityFor("voice"), { query: MARK19, spaces: ["personal"], limit: 10 })).map((h) => [h.knowledge_document_id, h.score.toFixed(6)])
    });
    try {
      await addDocument("kd19-tmp-open", "kolibri i hagen om sommeren, kolibri.", "sensitive", { vector: true });
      const before = await measure();
      expect(before.hits.map(([id]) => id)).toContain("kd19-tmp-open");
      // Flere skjulte enn den vanlige kandidatgrensen (60), alle høyere rangert i begge grener.
      for (let n = 0; n < 70; n += 1) await addDocument(`kd19-tmp-h${n}`, "kolibri ".repeat(30).trim(), "special", { vector: true });
      expect((await knowledge.searchHits(identityFor("web"), { query: MARK19, spaces: ["personal"], limit: 10 })).filter((h) => h.document_id.startsWith("kd19-tmp-h")).length).toBeGreaterThan(5);
      expect(await measure()).toEqual(before);
    } finally {
      await removeTmp();
    }
  });

  it("kunnskapssøket med `mentions`: skjulte dokumenter som nevner entiteten tar ingen plass", async () => {
    try {
      for (let n = 0; n < 3; n += 1) {
        await addDocument(`kd19-a-tmp-${n}`, "Rolig tekst.", "special");
        await admin.query("INSERT INTO knowledge_links (tenant_id, memory_space_id, knowledge_document_id, entity_id, method) VALUES ($1,'personal',$2,'ke19-org','deterministic')", [T19, `kd19-a-tmp-${n}`]);
      }
      // Søketeksten treffer ingen dokumenter: rekkefølgen avgjøres av id, der de skjulte kommer først.
      expect(docIds(await knowledge.searchHits(identityFor("voice"), { query: "zzzukjent", spaces: ["personal"], mentions: "Eksempel AS", limit: 1 }))).toEqual(["kd19-entity"]);
    } finally {
      await removeTmp();
    }
  });
});

describe("WP-SECFIX19 H: rader beskyttet kun av lagret merke, nøkkelord eller en tidligere versjon", () => {
  it("minne og ytring: innholdet er harmløst, merket eller nøkkelordet holder dem unna", async () => {
    try {
      await addItem("mi19-tmp-mark", "Plantene vannes om kvelden.", { sensitivity: "special" });
      await addItem("mi19-tmp-kw", "Plantene står i vinduet.", { keywords: ["diagnose"] });
      await addEpisode("ep19-tmp-mark", "Plantene fikk ny jord.", "special");
      await addItem("mi19-tmp-open", "Plantene er grønne.");
      const all = ["ep19-tmp-mark", "mi19-tmp-kw", "mi19-tmp-mark", "mi19-tmp-open"];
      const found = async (channel: Channel19) => idsOf(await search(channel, "personal", { query: "plantene", limit: 10 })).filter((id) => id.includes("-tmp-"));
      expect(await found("web")).toEqual(all);
      expect(await found("voice")).toEqual(["mi19-tmp-open"]);
      const block = (await context("voice", "personal", "plantene")).text;
      expect(block).toContain("Plantene er grønne.");
      for (const text of ["vannes om kvelden", "i vinduet", "ny jord"]) expect(block).not.toContain(text);
    } finally {
      await removeTmp();
    }
  });

  it("forslag: nøkkelord, lagret merke og en beskyttet tidligere versjon holdes unna listen; tallet teller bare de åpne", async () => {
    try {
      await addItem("mi19-tmp-p-mark", "Vil ha grønne planter.", { sensitivity: "special", status: "quarantined" });
      await addItem("mi19-tmp-p-kw", "Vil ha røde planter.", { keywords: ["diagnose"], status: "quarantined" });
      await addItem("mi19-tmp-p-hist", "Vil ha blå planter.", { status: "quarantined" });
      await addVersion("mi19-tmp-p-hist", "Time hos psykolog om planter.", "conflict");
      await addItem("mi19-tmp-p-open", "Vil ha gule planter.", { status: "quarantined" });
      const web = (await tool(identityFor("web"), "memory", "list_proposals", {})) as Array<{ memory_item_id: string }>;
      expect(web.map((r) => r.memory_item_id).filter((id) => id.includes("-tmp-")).sort()).toEqual(["mi19-tmp-p-hist", "mi19-tmp-p-kw", "mi19-tmp-p-mark", "mi19-tmp-p-open"]);
      const voice = (await tool(identityFor("voice"), "memory", "list_proposals", {})) as { results: Array<{ memory_item_id: string; total_open: number }> };
      expect(voice.results.map((r) => r.memory_item_id).sort()).toEqual(["mi19-prop-open", "mi19-tmp-p-open"]);
      expect(voice.results.every((r) => r.total_open === 2)).toBe(true);
    } finally {
      await removeTmp();
    }
  });
});

describe("WP-SECFIX19 I: påstandsevidens fra et beskyttet kunnskapsdokument", () => {
  it("leveres ikke utenfor eierens kanaler (merket, eldre merke med helsetekst, slettet dokument); resten av påstanden gjør det", async () => {
    const service = new ClaimVerificationService(app);
    const { claim } = await service.registerClaim(identityFor("web"), "personal", { claim_text: "Kolibri liker nektar." });
    try {
      await service.startResearch(identityFor("web"), "personal", claim.claim_id);
      // Påstandstjenesten krever id-er på formen `kd-…`.
      await addDocument("kd-tmp-marked-19", "Rolig tekst.", "special");
      await addDocument("kd-tmp-stale-19", "Legen noterte en diagnose.", "sensitive");
      await addDocument("kd-tmp-gone-19", "Rolig tekst.", "sensitive");
      await addDocument("kd-tmp-fine-19", "Rolig tekst.", "sensitive");
      const add = (source_ref: string, excerpt: string, knowledge_document_id?: string) =>
        service.addEvidence(identityFor("web"), "personal", claim.claim_id, { stance: "supports", source_ref, excerpt, ...(knowledge_document_id ? { knowledge_document_id } : {}) });
      await add("kd-tmp-marked-19", "Utdrag en.", "kd-tmp-marked-19");
      await add("kd-tmp-stale-19", "Utdrag to.", "kd-tmp-stale-19");
      await add("kd-tmp-gone-19", "Utdrag tre.", "kd-tmp-gone-19");
      await add("kd-tmp-fine-19", "Utdrag fire.", "kd-tmp-fine-19");
      await add("https://eksempel.invalid/nektar", "Utdrag fem.");
      await admin.query("DELETE FROM knowledge_documents WHERE knowledge_document_id = 'kd-tmp-gone-19'");
      const report = async (channel: Channel19) => (await tool(identityFor(channel), "knowledge", "get_claim_status", { claim_id: claim.claim_id })) as { claim: { independent_support: number; evidence: Array<{ excerpt: string }> } };
      const web = await report("web");
      expect(web.claim.evidence.map((e) => e.excerpt).sort()).toEqual(["Utdrag en.", "Utdrag fem.", "Utdrag fire.", "Utdrag to.", "Utdrag tre."]);
      const voice = await report("voice");
      expect(voice.claim.evidence.map((e) => e.excerpt).sort()).toEqual(["Utdrag fem.", "Utdrag fire."]);
      expect(voice.claim.independent_support).toBe(web.claim.independent_support);
      expect(JSON.stringify(voice)).not.toContain("kd-tmp-marked-19");
    } finally {
      await admin.query("DELETE FROM claim_verifications WHERE claim_id = $1", [claim.claim_id]);
      await removeTmp();
    }
  });
});

describe("WP-SECFIX19 J: kunnskapssøket klassifiserer i rangrekkefølge, med et tak", () => {
  const WORD = "tranebær";
  const OPEN = "tranebær i hagen om sommeren";
  /** Merket `sensitive` (åpent), men teksten har et helseord: bare klassifiseringen av teksten avslører det. */
  const TEXT_HIDDEN = `diagnose ${`${WORD} `.repeat(6)}`;

  it("ingenting skjult: bare dokumentene som leveres leses (ikke hele kandidatvinduet), og svaret er eierflatens", async () => {
    try {
      await addDocuments("apen", 30, OPEN, "sensitive", { embed: OPEN });
      const { guard, reader } = counted();
      const voice = await hitsOf(reader, "voice", WORD);
      expect(voice).toHaveLength(5);
      expect(voice).toEqual(await hitsOf(knowledge, "web", WORD));
      expect(guard.read).toHaveLength(5);
      // Flere treff enn den vanlige kandidatgrensen (60) i begge grener: fortsatt bare `limit`.
      await addDocuments("mange", 150, OPEN, "sensitive", { embed: OPEN });
      guard.read.length = 0;
      expect(await hitsOf(reader, "voice", WORD)).toHaveLength(5);
      expect(guard.read).toHaveLength(5);
      guard.read.length = 0;
      expect(await legacyOf(reader, "voice", WORD)).toHaveLength(8);
      expect(guard.read).toHaveLength(8);
    } finally {
      await removeTmp();
    }
  });

  it("når ingenting holdes unna, har treffene utenfor eierens kanaler nøyaktig de samme feltene som i web", async () => {
    try {
      await addDocument("kd19-tmp-felt-a", `${WORD} ${WORD} ${WORD} i hagen.`, "sensitive", { vector: true, title: "Tranebær" });
      await addDocument("kd19-tmp-felt-b", `${WORD} langs stien, med et lengre notat om været og jorda.`, "normal");
      await admin.query("UPDATE knowledge_documents SET trust_level = 'internal', version = 3, modified_at = now() - interval '1 day' WHERE knowledge_document_id = 'kd19-tmp-felt-a'");
      const reader = new KnowledgeRetriever(app, embeddings);
      const web = await reader.searchHits(identityFor("web"), { query: WORD, spaces: ["personal"] });
      expect(web.map((h) => h.document_id)).toEqual(["kd19-tmp-felt-a", "kd19-tmp-felt-b"]);
      expect(await reader.searchHits(identityFor("voice"), { query: WORD, spaces: ["personal"] })).toEqual(web);
      expect(await reader.search(identityFor("voice"), { query: WORD, spaces: ["personal"] })).toEqual(await reader.search(identityFor("web"), { query: WORD, spaces: ["personal"] }));
    } finally {
      await removeTmp();
    }
  });

  it.each([
    ["searchHits", async (reader: KnowledgeRetriever, channel: Channel19) => (await hitsOf(reader, channel, WORD)).map(([id]) => id)],
    ["search", async (reader: KnowledgeRetriever, channel: Channel19) => (await legacyOf(reader, channel, WORD)).map(([id]) => id)]
  ])("bare tittelen avslører det: %s leverer dokumentet bare på eierflaten", async (_name, idsFor) => {
    try {
      await addDocument("kd19-tmp-tittel", `${WORD} i hagen om sommeren.`, "sensitive", { title: "Diagnose" });
      await addDocument("kd19-tmp-vanlig", `${WORD} ved brua.`, "sensitive");
      const reader = new KnowledgeRetriever(app, embeddings);
      expect((await idsFor(reader, "web")).sort()).toEqual(["kd19-tmp-tittel", "kd19-tmp-vanlig"]);
      expect(await idsFor(reader, "voice")).toEqual(["kd19-tmp-vanlig"]);
    } finally {
      await removeTmp();
    }
  });

  it("flere skjulte enn taket foran det åpne: høyst 100 leses, og det som ikke er klassifisert regnes som beskyttet", async () => {
    try {
      await addDocuments("tekst", 150, TEXT_HIDDEN, "sensitive");
      await addDocuments("zapen", 3, OPEN, "sensitive");
      // Forutsetningen: de skjulte rangerer øverst på eierflaten.
      expect((await hitsOf(knowledge, "web", WORD)).every(([id]) => id.includes("-tekst-"))).toBe(true);
      const { guard, reader } = counted();
      expect(await hitsOf(reader, "voice", WORD)).toEqual([]);
      expect(guard.read).toHaveLength(100);
      guard.read.length = 0;
      expect(await legacyOf(reader, "voice", WORD)).toEqual([]);
      expect(guard.read).toHaveLength(100);
    } finally {
      await removeTmp();
    }
  });

  it("skjulte som bare teksten avslører, under taket: samme treff, rekkefølge og poeng som uten dem", async () => {
    try {
      await addDocuments("zapen", 3, OPEN, "sensitive", { embed: OPEN });
      await addDocument("kd19-tmp-sterk", `${WORD} ${WORD} ${WORD}`, "sensitive");
      const measure = async (reader: KnowledgeRetriever) => ({ hits: await hitsOf(reader, "voice", WORD, { limit: 10 }), legacy: await legacyOf(reader, "voice", WORD, 10) });
      const before = await measure(knowledge);
      expect(before.hits).toHaveLength(4);
      await addDocuments("tekst", 70, TEXT_HIDDEN, "sensitive", { embed: WORD });
      expect((await hitsOf(knowledge, "web", WORD, { limit: 10 })).every(([id]) => id.includes("-tekst-"))).toBe(true);
      const { guard, reader } = counted();
      expect(await measure(reader)).toEqual(before);
      // Hvert søk for seg: de 70 skjulte og de fire åpne.
      expect(guard.read).toHaveLength(2 * 74);
    } finally {
      await removeTmp();
    }
  });

  it("byte-taket: store dokumenter utover 5 MB leses ikke, et lite som får plass gjør det", async () => {
    try {
      const big = `diagnose ${`${WORD} i hagen ved brua `.repeat(37_000)}`; // om lag 1 MB
      await addDocuments("stor", 8, big, "sensitive");
      await addDocument("kd19-tmp-liten", WORD, "sensitive");
      const { guard, reader } = counted();
      expect((await hitsOf(reader, "voice", WORD)).map(([id]) => id)).toEqual(["kd19-tmp-liten"]);
      expect(guard.read.filter((id) => id.includes("-stor-"))).toHaveLength(5);
      expect(guard.read).toHaveLength(6);
    } finally {
      await removeTmp();
    }
  }, 90_000);

  it("merket `special` og helse-rommet tas ut i spørringen og teller ikke mot taket (fulltekst, vektor og `mentions`)", async () => {
    try {
      const marked = await addDocuments("merket", 120, `${WORD} ${WORD} ${WORD}`, "special");
      await addDocuments("vektor", 120, "Rolig tekst.", "special", { embed: WORD });
      await addDocuments("helse", 120, `${WORD} ${WORD} ${WORD}`, "sensitive", { space: "health" });
      await addDocument("kd19-tmp-zapen", OPEN, "sensitive");
      const { guard, reader } = counted();
      expect((await hitsOf(reader, "voice", WORD)).map(([id]) => id)).toEqual(["kd19-tmp-zapen"]);
      expect(guard.read).toEqual(["kd19-tmp-zapen"]);
      guard.read.length = 0;
      expect((await legacyOf(reader, "voice", WORD)).map(([id]) => id)).toEqual(["kd19-tmp-zapen"]);
      expect(guard.read).toEqual(["kd19-tmp-zapen"]);
      guard.read.length = 0;
      expect(await reader.searchHits(identityFor("voice", "health"), { query: WORD, spaces: ["health"] })).toEqual([]);
      expect(await reader.search(identityFor("voice", "health"), { query: WORD, spaces: ["health"] })).toEqual([]);
      expect(guard.read).toEqual([]);
      // `mentions`: de merkede som nevner entiteten leses heller ikke.
      await admin.query("INSERT INTO knowledge_links (tenant_id, memory_space_id, knowledge_document_id, entity_id, method) SELECT $1, 'personal', id, 'ke19-org', 'deterministic' FROM unnest($2::text[]) AS t(id)", [T19, marked]);
      expect((await hitsOf(reader, "voice", WORD, { mentions: "Eksempel AS" })).map(([id]) => id)).toEqual(["kd19-entity"]);
      expect([...guard.read].sort()).toEqual(["kd19-entity", "kd19-text"]);
    } finally {
      await removeTmp();
    }
  });

  it("påstandsevidens har samme tak på dokumentene den siterer: det som ikke rekker inn, leveres ikke utenfor eierens kanaler", async () => {
    const service = new ClaimVerificationService(app);
    const { claim } = await service.registerClaim(identityFor("web"), "personal", { claim_text: "Tranebær liker sur jord." });
    try {
      await service.startResearch(identityFor("web"), "personal", claim.claim_id);
      const big = `${`${WORD} i hagen ved brua `.repeat(37_000)}`;
      // Det aller nyeste er merket `special`: det kan aldri leveres på tale og skal ikke ta plass av taket.
      await addDocument("kd-tmp-merket-19", big, "special");
      await service.addEvidence(identityFor("web"), "personal", claim.claim_id, { stance: "supports", source_ref: "kd-tmp-merket-19", excerpt: "Merket utdrag.", knowledge_document_id: "kd-tmp-merket-19", retrieved_at: new Date().toISOString() });
      const docs = [...Array.from({ length: 8 }, (_, n) => `kd-tmp-stor-19-${n}`), "kd-tmp-liten-19"];
      for (const [n, id] of docs.entries()) {
        await addDocument(id, id === "kd-tmp-liten-19" ? "Rolig tekst." : big, "sensitive");
        await service.addEvidence(identityFor("web"), "personal", claim.claim_id, { stance: "supports", source_ref: id, excerpt: `Utdrag ${n}.`, knowledge_document_id: id, retrieved_at: new Date(Date.now() - (n + 1) * 60_000).toISOString() });
      }
      const report = async (channel: Channel19) => (await tool(identityFor(channel), "knowledge", "get_claim_status", { claim_id: claim.claim_id })) as { claim: { evidence: Array<{ excerpt: string }> } };
      expect((await report("web")).claim.evidence).toHaveLength(10);
      // Nyeste først: fem store får plass (5 MB), de tre neste ikke, det lille gjør.
      expect((await report("voice")).claim.evidence.map((e) => e.excerpt).sort()).toEqual(["Utdrag 0.", "Utdrag 1.", "Utdrag 2.", "Utdrag 3.", "Utdrag 4.", "Utdrag 8."]);
    } finally {
      await admin.query("DELETE FROM claim_verifications WHERE claim_id = $1", [claim.claim_id]);
      await removeTmp();
    }
  }, 90_000);
});

describe("WP-SECFIX19 K: tak og rekkefølge etter at beskyttede rader er tatt ut", () => {
  const WORD = "tranebær";
  const tmpIds = (rows: ReadonlyArray<{ memory_item_id: string }>): string[] => rows.map((r) => r.memory_item_id).filter((id) => id.includes("-tmp-"));
  const pad = (n: number): string => String(n).padStart(2, "0");
  /** Samme søk på tale uten planer som gir rader i nøkkelrekkefølge (sortering, indeks, merge): utvalget må da følge spørringens egen rekkefølge. */
  const searchUnordered = async (options: Partial<Parameters<MemoryRetriever["search"]>[1]>) => {
    const pool = createPool(appConfig);
    pool.on("connect", (client) => void client.query("SET enable_sort = off; SET enable_indexscan = off; SET enable_indexonlyscan = off; SET enable_bitmapscan = off; SET enable_mergejoin = off"));
    try {
      return await new MemoryRetriever(pool, embeddings).search(identityFor("voice", "personal"), { spaces: ["personal"], query: WORD, limit: 8, kinds: ["item"], touch: false, ...options });
    } finally {
      await pool.end();
    }
  };

  it("hvert søkebein har fortsatt den vanlige grensen (40), også med flere åpne kandidater", async () => {
    try {
      for (let n = 0; n < 45; n += 1) await addItem(`mi19-tmp-t${pad(n)}`, `Notat ${pad(n)} om ${WORD}.`, { vector: false });
      for (const channel of ["web", "voice"] as const) expect(tmpIds(await search(channel, "personal", { query: WORD, limit: 60, kinds: ["item"] }))).toHaveLength(40);
    } finally {
      await removeTmp();
    }
  });

  it("lenkeutvidelsen tar fortsatt høyst 6 åpne lenker, i id-rekkefølge", async () => {
    try {
      await addItem("mi19-tmp-anker", `Anker om ${WORD}.`, { vector: false });
      // Satt inn i omvendt id-rekkefølge, så innsettingsrekkefølgen ikke er id-rekkefølgen.
      for (let n = 9; n >= 0; n -= 1) {
        await addItem(`mi19-tmp-l${n}`, `Vedlegg nummer ${n}.`, { vector: false });
        await admin.query("INSERT INTO memory_links (tenant_id, space, from_item_id, to_item_id, kind, score, created_by) VALUES ($1,'personal','mi19-tmp-anker',$2,'similar',0.9,'seed')", [T19, `mi19-tmp-l${n}`]);
      }
      const linked = (await search("voice", "personal", { query: WORD, limit: 8, kinds: ["item"] })).filter((r) => r.via === "link");
      expect(linked.map((r) => r.memory_item_id).sort()).toEqual([0, 1, 2, 3, 4, 5].map((n) => `mi19-tmp-l${n}`));
      const unordered = await searchUnordered({});
      expect(unordered.filter((r) => r.via === "link").map((r) => r.memory_item_id).sort()).toEqual([0, 1, 2, 3, 4, 5].map((n) => `mi19-tmp-l${n}`));
    } finally {
      await removeTmp();
    }
  });

  it("tidssøket tar fortsatt høyst 10 åpne historiske versjoner, i id-rekkefølge", async () => {
    try {
      for (let n = 11; n >= 0; n -= 1) {
        await addItem(`mi19-tmp-h${pad(n)}`, `Notat nummer ${pad(n)}.`, { vector: false });
        await addVersion(`mi19-tmp-h${pad(n)}`, `Gammel tekst ${pad(n)} om ${WORD}.`, "superseded");
      }
      const timeref = new Date(Date.now() - 15 * 86_400_000);
      const rows = await search("voice", "personal", { query: WORD, limit: 20, timeref });
      for (const found of [rows, await searchUnordered({ limit: 20, timeref })]) {
        expect(found.filter((r) => r.source.ref.endsWith("(v1)")).map((r) => r.memory_item_id).sort()).toEqual(Array.from({ length: 10 }, (_, n) => `mi19-tmp-h${pad(n)}`));
      }
    } finally {
      await removeTmp();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// E. Gjennom samtalemotoren

interface Turn { seen: string; reply: string; systems: string[] }

/** Én tur gjennom den ekte motoren; den lokale modellen får alt (ingen skyskjerm), så bare hentingen kan holde noe unna. `rejectTools`: den lokale modellen avviser verktøy (D-380). */
async function converse(channel: Channel19, text: string, opts: { space?: MemorySpace; tool?: { name: string; args: Record<string, unknown> }; rejectTools?: boolean } = {}): Promise<Turn> {
  sessionNumber += 1;
  const session = `s19-e-${sessionNumber}`;
  await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, status, last_channel, last_device_id) VALUES ($1,$2,$3,'closed','web','d19')", [session, T19, OWNER19]);
  const requests: string[] = [];
  const systems: string[] = [];
  const usage = { input_tokens: 1, output_tokens: 1 };
  const next = (req: ModelRequest): ModelResult => {
    requests.push(JSON.stringify(req));
    systems.push(String(req.system ?? ""));
    if (opts.rejectTools === true && (req.tools?.length ?? 0) > 0) throw new ProviderError("gemma_local", "bad_request", "gemma_local_error_400", 400);
    const offered = opts.tool ? req.tools?.find((t) => t.name === opts.tool?.name) : undefined;
    if (opts.tool && offered && (req.tool_exchanges ?? []).length === 0) {
      return { text: "", provider: "gemma_local", model: "gemma-local", usage, latency_ms: 1, tool_calls: [{ tool_call_id: "c1", tool_name: opts.tool.name, arguments: opts.tool.args, provider: "gemma_local", model: "gemma-local" }] } as unknown as ModelResult;
    }
    return { text: "ok", provider: "gemma_local", model: "gemma-local", usage, latency_ms: 1 } as unknown as ModelResult;
  };
  const adapter = { name: "gemma_local", model: "gemma-local", available: () => true, complete: async (r: ModelRequest) => next(r), stream: async (r: ModelRequest) => next(r) } as unknown as ModelProviderAdapter;
  const engine = new ConversationEngine({
    messages: new MessageStore(app), context: new ContextBuilder(app), gateway: new ModelGateway({ pool: fakeCostPool, trace: new MemoryTraceSink(), providers: [adapter] }),
    tasks: {} as unknown as TaskService, worker: {} as unknown as InProcessWorker, trace: new MemoryTraceSink(),
    memory: {
      contextFor: (i: IdentityContext, userText: string) => retriever.contextFor(i, userText),
      contextWithMeta: (i: IdentityContext, userText: string, options?: Parameters<MemoryRetriever["contextWithMeta"]>[2]) => retriever.contextWithMeta(i, userText, options),
      ingest: async () => undefined
    },
    tools: toolDeps()
  } as never);
  const result = await quiet(() => engine.handle(identityFor(channel, opts.space ?? "personal", session), text));
  return { seen: requests.join("\n"), reply: result.reply, systems };
}

const fakeCostPool = { connect: async () => ({ query: async () => ({ rows: [{ spent: 0 }] }), release: () => undefined }) } as unknown as pg.Pool;

/** Verktøyflaten slik chatten bygger den (utvalg og utfører). */
function toolDeps() {
  const mappings = resolveModelToolSurface({ list: () => defs } as unknown as ToolGateway, { onlyRegistered: true, includeChatReadTier: true, includeChatActTier: true, includeChatDelegateTier: true });
  const manifest = buildToolManifest(defs);
  return {
    definitions: mappings.map((m) => m.def),
    executorFor: (i: IdentityContext, turn?: unknown) => new MeshToolExecutor(gateway, i, 20_000, mappings, turn as TurnContext, { manifest }),
    catalog: () => "",
    select: ({ surface, text: userText, recent_owner_messages }: { surface: Surface; text: string; recent_owner_messages?: readonly string[] }) => {
      const s = selectSurfaceTools(surface, userText, mappings, { recent_owner_messages: recent_owner_messages ?? [] });
      return { definitions: s.selected.map((m) => m.def), limits: s.limits, tool_ids: s.selected.map((m) => m.tool_id), ...(s.min_sensitivity ? { min_sensitivity: s.min_sensitivity } : {}) };
    }
  };
}

describe("WP-SECFIX19 E: samtalemotoren med ekte minne, kunnskap og verktøy", () => {
  it.each(["voice", "telegram"] as const)("%s: verken systemprompten eller verktøysvaret bærer beskyttet tekst; det åpne og den nøytrale linjen er med", async (channel) => {
    const turn = await converse(channel, "Hva vet du om kolibri?", { tool: { name: "search_my_memory", args: { query: MARK19 } } });
    expect(turn.seen).toContain("tool_exchanges");
    expect(turn.seen).toContain("Eieren liker svart kaffe");
    expect(turn.seen).toContain(NOTE);
    expect(PROTECTED_TEXTS.filter((t) => turn.seen.includes(t))).toEqual([]);
  });

  it("voice: kunnskapsverktøyet og påstandsstatusen gir heller ikke beskyttet tekst", async () => {
    const hits = await converse("voice", "Hva står i notatene om kolibri, vet du?", { tool: { name: "knowledge__search", args: { query: MARK19 } } });
    expect(hits.seen).toContain("Kundeavtale");
    expect(PROTECTED_TEXTS.filter((t) => hits.seen.includes(t))).toEqual([]);
    // Påstanden slås opp med id, så teksten kan kun komme fra verktøysvaret.
    const { claim_id } = (await admin.query("SELECT claim_id FROM claim_verifications WHERE tenant_id = $1 AND claim_text LIKE 'Legen sier%'", [T19])).rows[0] as { claim_id: string };
    const claim = await converse("voice", "Er det bekreftet at kolibri virker?", { tool: { name: "knowledge__get_claim_status", args: { claim_id } } });
    expect(claim.seen).toContain("withheld_count");
    expect(claim.seen).not.toContain("diagnosen er mild");
    const web = await converse("web", "Er det bekreftet at kolibri virker?", { tool: { name: "knowledge__get_claim_status", args: { claim_id } } });
    expect(web.seen).toContain("diagnosen er mild");
  });

  it("telegram i et helse-rom: modellen får bare linjen, ingen rader", async () => {
    const turn = await converse("telegram", "Hva vet du om kolibri?", { space: "health", tool: { name: "search_my_memory", args: { query: MARK19 } } });
    expect(turn.seen).toContain(NOTE);
    expect(PROTECTED_TEXTS.filter((t) => turn.seen.includes(t))).toEqual([]);
  });

  it("web (eierflate): systemprompt og verktøysvar er uendret, med beskyttet tekst og uten linjen", async () => {
    const turn = await converse("web", "Hva vet du om kolibri?", { tool: { name: "search_my_memory", args: { query: MARK19 } } });
    expect(turn.seen).toContain("medisin for søvnen");
    expect(turn.seen).not.toContain(NOTE);
  });

  it("instruksen ved tomt søk: bare eierflaten ber modellen si at noe ikke er lagret", async () => {
    const owner = "si ærlig at du ikke har det lagret";
    expect((await converse("web", "Hva vet du om kolibri?")).seen).toContain(owner);
    for (const channel of ["voice", "telegram"] as const) {
      const turn = await converse(channel, "Hva vet du om kolibri?");
      expect(turn.seen).not.toContain(owner);
      expect(turn.seen).toContain("ikke finner det på denne kanalen");
    }
  });

  it("reserveprompten uten verktøy (den lokale modellen avviser verktøy) bærer kanalens instruks", async () => {
    const owner = "si ærlig at du ikke har det lagret";
    for (const [channel, restricted] of [["voice", true], ["telegram", true], ["web", false]] as const) {
      const turn = await converse(channel, "Hva vet du om kolibri?", { rejectTools: true });
      expect(turn.reply).toBe("ok");
      const fallback = turn.systems.at(-1) as string;
      expect(fallback).toContain("Verktøy er IKKE tilgjengelige");
      expect(fallback.includes(owner)).toBe(!restricted);
      expect(fallback.includes("ikke finner det på denne kanalen")).toBe(restricted);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// F. Ruting: linjen endrer verken nivået ruteren får eller leverandørklassen

const FREE = "gemma_hosted";
const PAID = { provider: "anthropic", model: "claude-sonnet-5-5" };
const JOKE = "Fortell en kort vits om en pingvin.";

/** `som-før` er minneteksten uten linjen (slik basen ga den), `med-helseord` en linje med helseord (kontroll på at prøven faktisk kan slå ut). */
type MemoryVariant = "med-linjen" | "som-for" | "med-helseord";

/** Én talt tur gjennom den ekte motoren og ruteren med lokal, gratis og betalt leverandør. */
async function routingOf(variant: MemoryVariant, opts: { space: MemorySpace; localUp: boolean; tools: boolean }) {
  sessionNumber += 1;
  const session = `s19-f-${sessionNumber}`;
  await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, status, last_channel, last_device_id) VALUES ($1,$2,$3,'closed','web','d19')", [session, T19, OWNER19]);
  const providers: string[] = [];
  const systems: string[] = [];
  const levels: string[] = [];
  const adapter = (name: string, model: string, up: () => boolean): ModelProviderAdapter => {
    const answer = async (r: ModelRequest): Promise<ModelResult> => {
      providers.push(name);
      systems.push(String(r.system ?? ""));
      return { text: "ok", provider: name, model, usage: { input_tokens: 1, output_tokens: 1 }, latency_ms: 1 } as unknown as ModelResult;
    };
    return { name, model, available: up, complete: answer, stream: answer } as unknown as ModelProviderAdapter;
  };
  const real = new ModelGateway({ pool: fakeCostPool, trace: new MemoryTraceSink(), providers: [adapter("gemma_local", "gemma-local", () => opts.localUp), adapter(FREE, "gemma-4-26b-a4b-it", () => true), adapter(PAID.provider, PAID.model, () => true)] });
  // Nivået ruteren får er det motoren sender til gatewayen (`sensitivity`).
  const observed = new Proxy(real, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (prop === "complete" || prop === "completeWithTools" || prop === "stream") levels.push(String((args[0] as { sensitivity?: string }).sensitivity));
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    }
  });
  const rewrite = (text: string): string => (variant === "med-linjen" ? text : text.replace(NOTE, variant === "som-for" ? "" : `${NOTE} Diagnose.`).trim());
  const engine = new ConversationEngine({
    messages: new MessageStore(app), context: new ContextBuilder(app), gateway: observed,
    tasks: {} as unknown as TaskService, worker: {} as unknown as InProcessWorker, trace: new MemoryTraceSink(), toolTurnRoute: PAID,
    memory: {
      contextFor: async () => "",
      contextWithMeta: async (i: IdentityContext, userText: string, options?: Parameters<MemoryRetriever["contextWithMeta"]>[2]) => {
        const meta = await retriever.contextWithMeta(i, userText, options);
        return { ...meta, text: rewrite(meta.text) };
      },
      ingest: async () => undefined
    },
    ...(opts.tools ? { tools: toolDeps() } : {})
  } as never);
  const result = await quiet(() => engine.handle(identityFor("voice", opts.space, session), JOKE));
  return { providers, levels, routed: result.routed, withLine: systems.some((s) => s.includes(NOTE)) };
}

describe("WP-SECFIX19 F: en vanlig talt tur får samme nivå og samme leverandørklasse som før", () => {
  it.each([
    ["tomt rom, lokal modell nede", { space: "home" as const, localUp: false, tools: false }],
    ["tomt rom, lokal modell oppe", { space: "home" as const, localUp: true, tools: false }],
    ["tomt rom med verktøyflaten", { space: "home" as const, localUp: true, tools: true }],
    ["forretningsrom med et åpent minne", { space: "business" as const, localUp: false, tools: false }]
  ])("%s", async (_name, opts) => {
    const now = await routingOf("med-linjen", opts);
    const before = await routingOf("som-for", opts);
    expect(now.withLine).toBe(true);
    expect(before.withLine).toBe(false);
    expect(now.levels.length).toBeGreaterThan(0);
    expect({ providers: now.providers, levels: now.levels, routed: now.routed }).toEqual({ providers: before.providers, levels: before.levels, routed: before.routed });
  });

  it("helse-rommet rutes ikke lavere enn før, selv uten noe i minneblokken: lokal modell, ellers ingen", async () => {
    const down = await routingOf("med-linjen", { space: "health", localUp: false, tools: false });
    expect(down).toMatchObject({ providers: [], routed: "blocked" });
    expect([...new Set(down.levels)]).toEqual(["SECRET_RESTRICTED"]);
    const up = await routingOf("med-linjen", { space: "health", localUp: true, tools: true });
    expect(up).toMatchObject({ providers: ["gemma_local"], levels: ["SECRET_RESTRICTED"] });
  });

  it("et tomt rom går fortsatt til gratis skymodell; kontrollen: et helseord i linjen ville løftet nivået", async () => {
    const opts = { space: "home" as const, localUp: false, tools: false };
    const now = await routingOf("med-linjen", opts);
    expect(now).toMatchObject({ providers: [FREE], levels: ["PUBLIC_OR_LOW_SENSITIVITY"] });
    const withHealthWord = await routingOf("med-helseord", { ...opts, localUp: true });
    expect(withHealthWord.levels).toEqual(["SECRET_RESTRICTED"]);
    expect(withHealthWord.providers).toEqual(["gemma_local"]);
  });
});
