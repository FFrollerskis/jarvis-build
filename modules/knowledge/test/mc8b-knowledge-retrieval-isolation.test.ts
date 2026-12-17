import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { IdentityContext, MemorySpace } from "@jarvis/contracts";
import { RetrievalGuard, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { LocalHashEmbedding } from "@jarvis/memory";
import { superuserPool, violationRowCount, waitForViolationRows } from "../../core/test/support/mc8b-default-wiring.ts";
import { DeterministicEntityExtractor } from "../src/entity-extractor.ts";
import { KnowledgeEntityIndexer } from "../src/entity-indexer.ts";
import { KnowledgeRetriever } from "../src/retriever.ts";
import type { KnowledgeListResult, KnowledgeRecord, KnowledgeSource } from "../src/source.ts";
import { KnowledgeSyncService } from "../src/sync.ts";

/**
 * WP-MC8b DA2 (knowledge): negativ org A/B-test for kunnskaps-retrieval (`search`, `searchHits` inkl. entitetsfilter og kildefilter) + bevis for validering FØR retur.
 *
 *  1. ÆRLIG RLS: runtime-rollen (NOSUPERUSER/NOBYPASSRLS) - org A spør, begge retninger, delte rom, fulltekst og vektor, entitetsfilter, tom/identisk spørring, grense, feil/manglende tenant.
 *  2. ØDELAGT RLS (simulert): SAMME retriever på en SUPERUSER-pool (RLS omgått). Kontrollspørringen viser at B er synlig for rå SQL; retrieveren skal likevel kun returnere A (fremmede
 *     kandidater fjernes FØR rangering og grense), og skrive en revisjonsrad + logglinje UTEN innhold.
 */
const A = "tenant-kn-a";
const B = "tenant-kn-b";
const MARK = "kolibri42";
const TOKEN: Record<string, string> = { [A]: "ALFAUNIK", [B]: "BETAUNIK" };
const SHARED_EMAIL = "delt@example.test";
const OWN_EMAIL: Record<string, string> = { [A]: "alfa@a.example.test", [B]: "beta@b.example.test" };
const ENTITY_BODY: Record<string, string> = { [A]: `Kontakt ${SHARED_EMAIL} og ${OWN_EMAIL[A]}.`, [B]: `Kontakt ${SHARED_EMAIL} og ${OWN_EMAIL[B]}.` };

let stop: (() => Promise<void>) | undefined;
let port = 0;
let admin: pg.Pool;
let app: pg.Pool;
const embedding = new LocalHashEmbedding();
let retriever: KnowledgeRetriever;
let sync: KnowledgeSyncService;
const owned: Record<string, Set<string>> = { [A]: new Set(), [B]: new Set() };
const exactText: Record<string, string> = {};

function identity(tenant: string, space: MemorySpace = "personal"): IdentityContext {
  return { person_id: `person-${tenant}`, tenant_id: tenant, memory_space_id: space, session_id: `sess-${tenant}`, device_id: `dev-${tenant}`, channel: "web", auth_strength: "active" };
}
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

interface Doc {
  ext: string;
  content: string;
}
function source(type: string, instance: string, docs: Doc[]): KnowledgeSource {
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

async function seedTenant(tenant: string, extraMatches: number): Promise<void> {
  const tok = TOKEN[tenant] as string;
  const personal: Doc[] = [{ ext: "kontrakt", content: `Kontrakt ${MARK} ${tok} med oppsigelsestid for ${tenant}. ${ENTITY_BODY[tenant]} Se https://www.example.test/avtale.` }];
  for (let i = 0; i < extraMatches; i += 1) personal.push({ ext: `ekstra${i}`, content: `Ekstra ${MARK} ${MARK} ${MARK} dokument ${i} ${tok} hos ${tenant}. ${ENTITY_BODY[tenant]}` });
  exactText[tenant] = (personal[0] as Doc).content;
  await sync.sync(identity(tenant, "personal"), "personal", source("filesystem", `fs:${tenant}`, personal), { entity_indexer: indexer() });
  await sync.sync(identity(tenant, "business"), "business", source("obsidian", `obs:${tenant}`, [{ ext: "forretning", content: `Forretningsnotat ${MARK} ${tok} bedriftsrom for ${tenant}. ${ENTITY_BODY[tenant]}` }]), { entity_indexer: indexer() });
  await sync.sync(identity(tenant, "health"), "health", source("filesystem", `fs-health:${tenant}`, [{ ext: "helse", content: `Helsenotat ${MARK} ${tok} strengt rom for ${tenant}.` }]), { entity_indexer: indexer() });
}

beforeAll(async () => {
  const databaseDir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc8b-kn-"));
  const leased = await startLeasedEmbeddedPostgres(
    (leasedPort) => new EmbeddedPostgres({ databaseDir, user: "postgres", password: "test-superuser-pw", port: leasedPort, persistent: false }),
    { identity: { user: "postgres", password: "test-superuser-pw", database: "postgres" } }
  );
  stop = leased.stop;
  port = leased.port;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "test-superuser-pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_mc8b_kn LOGIN PASSWORD 'rt-pw' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_mc8b_kn");
  for (const t of [A, B]) {
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'person')", [t]);
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [`person-${t}`]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [`person-${t}`, t]);
  }
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_mc8b_kn", password: "rt-pw" });
  app.on("error", () => undefined);
  retriever = new KnowledgeRetriever(app, embedding);
  sync = new KnowledgeSyncService(app, embedding);
  await seedTenant(A, 2);
  await seedTenant(B, 6);
  for (const t of [A, B]) {
    const rows = await admin.query("SELECT knowledge_document_id AS id FROM knowledge_documents WHERE tenant_id = $1", [t]);
    for (const r of rows.rows as Array<{ id: string }>) owned[t]?.add(r.id);
  }
}, 300_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const DIRECTIONS: Array<[string, string]> = [[A, B], [B, A]];
const ALL_SPACES: MemorySpace[] = ["personal", "business"];
const textOfSearch = (results: Array<{ title: string; content: string }>): string => results.map((r) => `${r.title} ${r.content}`).join("\n");
const textOfHits = (hits: Array<{ title: string; snippet: string; uri: string; entities?: Array<{ name: string }> | undefined }>): string =>
  hits.map((h) => `${h.title} ${h.snippet} ${h.uri} ${(h.entities ?? []).map((e) => e.name).join(" ")}`).join("\n");

describe("seed: begge tenanter har dokumenter, vektorer og entitetslenker i alle rom (kontroll mot et vakuøst bevis)", () => {
  it("A og B har dokumenter i tre rom, vektorer og lenker til den delte e-postadressen", async () => {
    for (const t of [A, B]) {
      const counts = await admin.query(
        `SELECT (SELECT count(*) FROM knowledge_documents WHERE tenant_id = $1)::int AS docs,
                (SELECT count(DISTINCT memory_space_id) FROM knowledge_documents WHERE tenant_id = $1)::int AS spaces,
                (SELECT count(*) FROM knowledge_embeddings WHERE tenant_id = $1)::int AS vectors,
                (SELECT count(*) FROM knowledge_links WHERE tenant_id = $1)::int AS links`,
        [t]
      );
      const c = counts.rows[0] as { docs: number; spaces: number; vectors: number; links: number };
      expect(c.docs, t).toBeGreaterThanOrEqual(4);
      expect(c.spaces, t).toBe(3);
      expect(c.vectors, t).toBe(c.docs);
      expect(c.links, t).toBeGreaterThanOrEqual(c.docs - 1);
    }
  });
});

describe("ÆRLIG RLS: org A ser aldri org B (begge retninger)", () => {
  it.each(DIRECTIONS)("%s -> data i %s: search() med delt søkeord gir kun egne dokumenter", async (from, to) => {
    const results = await retriever.search(identity(from), { spaces: ALL_SPACES, query: MARK, limit: 50 });
    expect(results.length).toBeGreaterThan(0);
    for (const r of results) expect(owned[from]?.has(r.knowledge_document_id), r.knowledge_document_id).toBe(true);
    expect(textOfSearch(results)).toContain(TOKEN[from] as string);
    expect(textOfSearch(results)).not.toContain(TOKEN[to] as string);
    expect(textOfSearch(results)).not.toContain(to);
    expect(JSON.stringify(results)).not.toContain(`fs:${to}`);
  });

  it.each(DIRECTIONS)("%s -> data i %s: searchHits() med delt søkeord gir kun egne treff (tittel, utdrag, uri, entiteter)", async (from, to) => {
    const hits = await retriever.searchHits(identity(from), { spaces: ALL_SPACES, query: MARK, limit: 10 });
    expect(hits.length).toBeGreaterThan(0);
    for (const h of hits) expect(owned[from]?.has(h.document_id), h.document_id).toBe(true);
    expect(textOfHits(hits)).toContain(TOKEN[from] as string);
    expect(textOfHits(hits)).not.toContain(TOKEN[to] as string);
    expect(textOfHits(hits)).not.toContain(to);
  });

  it.each(DIRECTIONS)("%s -> %s: søk etter den ANDRES unike ord gir ingenting (FTS har kun treff i den andre tenanten)", async (from, to) => {
    for (const query of [TOKEN[to] as string, `${TOKEN[to]} ${to}`, OWN_EMAIL[to] as string]) {
      const results = await retriever.search(identity(from), { spaces: ALL_SPACES, query, limit: 20 });
      for (const r of results) expect(owned[from]?.has(r.knowledge_document_id)).toBe(true);
      expect(textOfSearch(results), query).not.toContain(TOKEN[to] as string);
      const hits = await retriever.searchHits(identity(from), { spaces: ALL_SPACES, query, limit: 10 });
      for (const h of hits) expect(owned[from]?.has(h.document_id)).toBe(true);
      expect(textOfHits(hits), query).not.toContain(TOKEN[to] as string);
    }
  });

  it.each(DIRECTIONS)("%s -> %s: vektornærmeste nabo finnes kun i den andre tenanten (eksakt dokumenttekst) - A får aldri B sitt dokument", async (from, to) => {
    // Kontroll: eieren av teksten finner dokumentet via vektor/fulltekst; den andre skal ikke få det.
    const mine = await retriever.searchHits(identity(to), { spaces: ["personal"], query: exactText[to] as string, limit: 3 });
    expect(mine.length).toBeGreaterThan(0);
    expect(owned[to]?.has((mine[0] as { document_id: string }).document_id)).toBe(true);
    const theirs = await retriever.searchHits(identity(from), { spaces: ["personal"], query: exactText[to] as string, limit: 10 });
    for (const h of theirs) expect(owned[from]?.has(h.document_id)).toBe(true);
    const theirsSearch = await retriever.search(identity(from), { spaces: ["personal"], query: exactText[to] as string, limit: 10 });
    for (const r of theirsSearch) expect(owned[from]?.has(r.knowledge_document_id)).toBe(true);
    expect(JSON.stringify([theirs, theirsSearch])).not.toContain(TOKEN[to] as string);
  });

  it.each(DIRECTIONS)("%s: delt rom er likevel tenant-avgrenset, og et annet rom i samme tenant er usynlig", async (from, to) => {
    const biz = await retriever.searchHits(identity(from, "business"), { spaces: ["business"], query: MARK, limit: 10 });
    expect(biz.length).toBeGreaterThan(0);
    expect(new Set(biz.map((h) => h.memory_space))).toEqual(new Set(["business"]));
    for (const h of biz) expect(owned[from]?.has(h.document_id)).toBe(true);
    expect(textOfHits(biz)).not.toContain(TOKEN[to] as string);
    const health = await retriever.search(identity(from, "health"), { spaces: ["health"], query: MARK, limit: 10 });
    expect(health.length).toBeGreaterThan(0);
    expect(textOfSearch(health)).toContain("Helsenotat");
    expect(textOfSearch(health)).not.toContain(TOKEN[to] as string);
    expect(textOfSearch(health)).not.toContain("Forretningsnotat");
  });

  it.each(DIRECTIONS)("%s: entitetsfilteret (mentions) - delt e-postadresse gir kun egne dokumenter, den andres unike adresse gir ingenting", async (from, to) => {
    const shared = await retriever.searchHits(identity(from), { spaces: ALL_SPACES, query: MARK, mentions: SHARED_EMAIL, limit: 10 });
    expect(shared.length).toBeGreaterThan(0);
    for (const h of shared) expect(owned[from]?.has(h.document_id)).toBe(true);
    expect(textOfHits(shared)).not.toContain(TOKEN[to] as string);
    const foreign = await retriever.searchHits(identity(from), { spaces: ALL_SPACES, query: MARK, mentions: OWN_EMAIL[to] as string, limit: 10 });
    expect(foreign).toEqual([]);
    const own = await retriever.searchHits(identity(from), { spaces: ALL_SPACES, query: MARK, mentions: OWN_EMAIL[from] as string, limit: 10 });
    expect(own.length).toBeGreaterThan(0);
    for (const h of own) expect(owned[from]?.has(h.document_id)).toBe(true);
  });

  it.each(DIRECTIONS)("%s: kildefilteret (source_kinds) gir aldri den andres dokumenter, heller ikke sammen med entitetsfilteret", async (from, to) => {
    const kinds = await retriever.searchHits(identity(from), { spaces: ALL_SPACES, query: MARK, source_kinds: ["filesystem", "obsidian"], limit: 10 });
    expect(kinds.length).toBeGreaterThan(0);
    for (const h of kinds) expect(owned[from]?.has(h.document_id)).toBe(true);
    const both = await retriever.searchHits(identity(from), { spaces: ALL_SPACES, query: MARK, source_kinds: ["obsidian"], mentions: SHARED_EMAIL, limit: 10 });
    expect(both.length).toBeGreaterThan(0);
    for (const h of both) {
      expect(owned[from]?.has(h.document_id)).toBe(true);
      expect(h.source_kind).toBe("obsidian");
    }
    expect(textOfHits([...kinds, ...both])).not.toContain(TOKEN[to] as string);
  });

  it.each(DIRECTIONS)("%s: grense og telling lekker ikke (B har flere treff, men A får nøyaktig sine egne og ikke flere)", async (from, to) => {
    const ownPersonal = [...(owned[from] ?? [])].length;
    const all = await retriever.search(identity(from), { spaces: ["personal"], query: MARK, limit: 50 });
    const own = await admin.query("SELECT count(*)::int AS n FROM knowledge_documents WHERE tenant_id = $1 AND memory_space_id = 'personal' AND deleted = false", [from]);
    expect(all.length).toBeGreaterThan(0);
    expect(all.length).toBeLessThanOrEqual((own.rows[0] as { n: number }).n);
    const limited = await retriever.searchHits(identity(from), { spaces: ["personal"], query: MARK, limit: 2 });
    expect(limited.length).toBeLessThanOrEqual(2);
    const wide = await retriever.searchHits(identity(from), { spaces: ["personal"], query: MARK, limit: 10 });
    expect(wide.length).toBeLessThanOrEqual((own.rows[0] as { n: number }).n);
    for (const h of [...limited, ...wide]) expect(owned[from]?.has(h.document_id)).toBe(true);
    expect(ownPersonal).toBeGreaterThan(0);
    void to;
  });

  it.each(DIRECTIONS)("%s: tom, mellomroms-, identisk og symbol-spørring gir aldri den andres rader", async (from, to) => {
    for (const query of ["", "   ", "???", MARK, MARK.toUpperCase(), "kolibri42 kolibri42 kolibri42"]) {
      const results = await retriever.search(identity(from), { spaces: ["personal"], query, limit: 50 });
      for (const r of results) expect(owned[from]?.has(r.knowledge_document_id), JSON.stringify(query)).toBe(true);
      const hits = await retriever.searchHits(identity(from), { spaces: ["personal"], query, limit: 10 });
      for (const h of hits) expect(owned[from]?.has(h.document_id), JSON.stringify(query)).toBe(true);
      expect(textOfSearch(results) + textOfHits(hits)).not.toContain(TOKEN[to] as string);
    }
  });

  it("feil eller manglende tenant-kontekst gir tomt svar (ukjent tenant, tom tenant, tenant med mellomrom/store bokstaver)", async () => {
    for (const tenant of ["tenant-kn-zzz", "", ` ${A}`, A.toUpperCase(), `${A} `]) {
      expect(await retriever.search(identity(tenant), { spaces: ["personal"], query: MARK, limit: 50 }), JSON.stringify(tenant)).toEqual([]);
      expect(await retriever.searchHits(identity(tenant), { spaces: ["personal"], query: MARK, mentions: SHARED_EMAIL, limit: 10 }), JSON.stringify(tenant)).toEqual([]);
      expect(await retriever.searchHits(identity(tenant), { spaces: ["personal"], query: MARK, limit: 10 }), JSON.stringify(tenant)).toEqual([]);
    }
  });
});

describe("STANDARDKOBLING (F1): tjenesten bygget UTEN guard-valg på en superuser-pool skriver selv revisjonsraden", () => {
  it.each(DIRECTIONS)("%s -> %s: KnowledgeRetriever(pool, embedding) uten options droppes den fremmede raden og revisjonsraden havner i FORESPURT tenants strøm", async (from, to) => {
    const pool = superuserPool(port, "jarvis_test", "postgres", "test-superuser-pw");
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const retr = new KnowledgeRetriever(pool, embedding); // ingen `guard`: slik main.ts bygger den
      const before = await violationRowCount(admin, from);
      const beforeForeign = await violationRowCount(admin, to);
      const results = await retr.search(identity(from), { spaces: ["personal"], query: MARK, limit: 50 });
      expect(results.length).toBeGreaterThan(0);
      for (const r of results) expect(owned[from]?.has(r.knowledge_document_id), r.knowledge_document_id).toBe(true);
      expect(textOfSearch(results)).not.toContain(TOKEN[to] as string);
      const rows = await waitForViolationRows(admin, from, before);
      expect(rows.length).toBe(1); // ÉN revisjonsrad for ÉTT søk (F2)
      for (const row of rows) {
        expect(row.decision).toBe("DENY");
        expect(String(row.payload["entry"])).toMatch(/^knowledge:/);
      }
      expect(await violationRowCount(admin, to)).toBe(beforeForeign);
      const everything = JSON.stringify(rows) + errors.mock.calls.map((c) => String(c[0])).join("\n");
      expect(everything).not.toContain(TOKEN[to] as string);
      expect(everything).not.toContain(`"${to}"`);
    } finally {
      errors.mockRestore();
      await pool.end();
    }
  });
});

describe("ØDELAGT RLS (simulert): superuser-pool omgår RLS, men validering FØR retur holder A utenfor B", () => {
  async function bypassRetriever(): Promise<{ retr: KnowledgeRetriever; guard: RetrievalGuard; pool: pg.Pool }> {
    const pool = new pg.Pool({ host: "127.0.0.1", port, database: "jarvis_test", user: "postgres", password: "test-superuser-pw" });
    pool.on("error", () => undefined);
    const guard = RetrievalGuard.forPool(pool);
    return { retr: new KnowledgeRetriever(pool, embedding, { guard }), guard, pool };
  }

  it("KONTROLL (ikke vakuøst): på superuser-poolen ser rå SQL med jarvis.tenant_id = A også B sine dokumenter og lenker", async () => {
    const { pool } = await bypassRetriever();
    try {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('jarvis.tenant_id', $1, true), set_config('jarvis.memory_spaces', 'personal', true)", [A]);
        const docs = (await client.query("SELECT count(DISTINCT tenant_id)::int AS n FROM knowledge_documents")).rows[0] as { n: number };
        const links = (await client.query("SELECT count(DISTINCT tenant_id)::int AS n FROM knowledge_links")).rows[0] as { n: number };
        expect(docs.n).toBe(2); // RLS er faktisk omgått: begge tenantene er synlige
        expect(links.n).toBe(2);
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
    } finally {
      await pool.end();
    }
  });

  it.each(DIRECTIONS)("%s -> %s: search() returnerer kun egne dokumenter, begrenser etter fjerning (egne tar aldri plassen) og skriver revisjon + logg uten innhold", async (from, to) => {
    const { retr, guard, pool } = await bypassRetriever();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const ownCount = ((await admin.query("SELECT count(*)::int AS n FROM knowledge_documents WHERE tenant_id = $1 AND memory_space_id = 'personal'", [from])).rows[0] as { n: number }).n;
      const auditBefore = (await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE type = 'retrieval_isolation_violation' AND tenant_id = $1", [from])).rows[0] as { n: number };
      const results = await retr.search(identity(from), { spaces: ["personal"], query: MARK, limit: ownCount });
      await guard.drain();
      expect(results.length).toBe(ownCount); // alle egne treff overlever selv om fremmede lå først i rangeringen
      for (const r of results) expect(owned[from]?.has(r.knowledge_document_id), r.knowledge_document_id).toBe(true);
      expect(textOfSearch(results)).not.toContain(TOKEN[to] as string);
      expect(guard.violations).toBeGreaterThan(0);
      const audit = await admin.query("SELECT tenant_id, decision, reason, payload FROM audit_events WHERE type = 'retrieval_isolation_violation' AND tenant_id = $1 ORDER BY audit_id DESC", [from]);
      expect(audit.rows.length).toBeGreaterThan(auditBefore.n);
      const row = audit.rows[0] as { tenant_id: string; decision: string; reason: string; payload: Record<string, unknown> };
      expect(row.decision).toBe("DENY");
      expect(String(row.payload["entry"])).toMatch(/^knowledge:KnowledgeRetriever\.search/);
      expect(Number(row.payload["count"])).toBeGreaterThan(0);
      const everything = JSON.stringify(audit.rows) + errors.mock.calls.map((c) => String(c[0])).join("\n");
      expect(everything).not.toContain(TOKEN[to] as string);
      expect(everything).not.toContain(`"${to}"`);
      expect(everything).toContain("retrieval_isolation_violation");
    } finally {
      errors.mockRestore();
      await pool.end();
    }
  });

  it.each(DIRECTIONS)("%s -> %s: searchHits() (fulltekst, vektor, detaljer) returnerer kun egne treff på superuser-poolen", async (from, to) => {
    const { retr, guard, pool } = await bypassRetriever();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      for (const query of [MARK, TOKEN[to] as string, exactText[to] as string]) {
        const hits = await retr.searchHits(identity(from), { spaces: ALL_SPACES, query, limit: 10 });
        await guard.drain();
        for (const h of hits) expect(owned[from]?.has(h.document_id), `${query}: ${h.document_id}`).toBe(true);
        expect(textOfHits(hits), query).not.toContain(TOKEN[to] as string);
      }
      expect(guard.violations).toBeGreaterThan(0);
    } finally {
      vi.restoreAllMocks();
      await pool.end();
    }
  });

  it.each(DIRECTIONS)("%s -> %s: entitetsfilteret (mentions) på superuser-poolen - delt e-postadresse gir kun egne dokumenter, den andres unike adresse gir ingenting", async (from, to) => {
    const { retr, guard, pool } = await bypassRetriever();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const shared = await retr.searchHits(identity(from), { spaces: ALL_SPACES, query: MARK, mentions: SHARED_EMAIL, limit: 10 });
      await guard.drain();
      expect(shared.length).toBeGreaterThan(0);
      for (const h of shared) expect(owned[from]?.has(h.document_id)).toBe(true);
      const foreign = await retr.searchHits(identity(from), { spaces: ALL_SPACES, query: MARK, mentions: OWN_EMAIL[to] as string, limit: 10 });
      await guard.drain();
      expect(foreign).toEqual([]);
      // Entitetsgrafens SQL er eksplisitt skopet til (tenant, rom) og id-filteret består kun av egne id-er, så vakten fjerner ingenting her (forsvar i dybden): beviset for at selve
      // grafleddene er koblet til vakten ligger i `mc8b-knowledge-retrieval-legs.test.ts` (fremmede rader injisert per ledd).
      expect(guard.violations).toBe(0);
    } finally {
      vi.restoreAllMocks();
      await pool.end();
    }
  });

  it("space-avgrensningen holdes også uten RLS: et business-spørsmål får aldri personal- eller health-dokumenter", async () => {
    const { retr, guard, pool } = await bypassRetriever();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const results = await retr.search(identity(A, "business"), { spaces: ["business"], query: MARK, limit: 50 });
      const hits = await retr.searchHits(identity(A, "business"), { spaces: ["business"], query: MARK, limit: 10 });
      await guard.drain();
      expect(results.length).toBeGreaterThan(0);
      expect(hits.length).toBeGreaterThan(0);
      for (const r of results) expect(owned[A]?.has(r.knowledge_document_id)).toBe(true);
      expect(new Set(hits.map((h) => h.memory_space))).toEqual(new Set(["business"]));
      expect(textOfSearch(results) + textOfHits(hits)).not.toContain("Helsenotat");
    } finally {
      vi.restoreAllMocks();
      await pool.end();
    }
  });

  it("tom tenant på superuser-poolen: alt avvises (scope_invalid), ingenting returneres", async () => {
    const { retr, guard, pool } = await bypassRetriever();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(await retr.search(identity(""), { spaces: ["personal"], query: MARK, limit: 50 })).toEqual([]);
      expect(await retr.searchHits(identity(""), { spaces: ["personal"], query: MARK, limit: 10 })).toEqual([]);
      await guard.drain();
      expect(guard.violations).toBeGreaterThan(0);
    } finally {
      vi.restoreAllMocks();
      await pool.end();
    }
  });
});
