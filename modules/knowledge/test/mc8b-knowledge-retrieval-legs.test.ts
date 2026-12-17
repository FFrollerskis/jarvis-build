import type pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IdentityContext, MemorySpace } from "@jarvis/contracts";
import { RetrievalGuard, type RetrievalViolation, type RetrievalViolationSink } from "@jarvis/core";
import { LocalHashEmbedding } from "@jarvis/memory";
import { documentsMentioning, loadEntitiesForDocuments } from "../src/entity-graph.ts";
import { KnowledgeRetriever } from "../src/retriever.ts";

/**
 * WP-MC8b DA2 (knowledge): SKRIPTET POOL - hvert ledd i kunnskapsretrieveren får en FREMMED rad på kjent posisjon, uten database. Beviset for at HVER spørring er koblet til
 * valideringen (ikke bare leddet som tilfeldigvis har data i DB-testen): `search` (fulltekst, vektor), `searchHits` (entitetsfilter, kildefilter-oppslag, fulltekst, vektor, detaljer,
 * entiteter per treff) og de to grafspørringene (`documentsMentioning`, `loadEntitiesForDocuments`).
 */
const A = "tenant-kn-a";
const B = "tenant-kn-b";
const QUERY = "kolibri42";
const embedding = new LocalHashEmbedding();

function identity(space: MemorySpace = "personal"): IdentityContext {
  return { person_id: "person-a", tenant_id: A, memory_space_id: space, session_id: "sess-a", device_id: "dev-a", channel: "web", auth_strength: "active" };
}

interface Call {
  sql: string;
  params: unknown[];
}
type Handler = (sql: string, params: unknown[]) => unknown[] | undefined;

function scriptedPool(handler: Handler): { pool: pg.Pool; calls: Call[] } {
  const calls: Call[] = [];
  const client = {
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql)) return { rows: [], rowCount: 0 };
      if (/set_config/.test(sql)) return { rows: [], rowCount: 0 };
      if (/information_schema\.columns/.test(sql)) return { rows: [{ has: false }], rowCount: 1 };
      const rows = handler(sql, params) ?? [];
      return { rows, rowCount: rows.length };
    },
    release() {}
  };
  return { pool: { connect: async () => client } as unknown as pg.Pool, calls };
}

const docRow = (id: string, tenant: string, space = "personal", extra: Record<string, unknown> = {}) => ({
  knowledge_document_id: id, tenant_id: tenant, memory_space_id: space, title: `tittel-${id}`, content: `innhold-${id}`, source_type: "filesystem", source_instance_id: "fs:x", external_id: id,
  canonical_uri: `test://x/${id}`, content_hash: "hash", version: 1, last_synced_at: "2026-01-01T00:00:00Z", modified_at: null, fts_rank: 1, sim: 0.9, sensitivity: "normal", trust_level: "untrusted", ...extra
});
const idsOf = (rows: Array<{ knowledge_document_id?: string; document_id?: string }>): string[] => rows.map((r) => (r.knowledge_document_id ?? r.document_id) as string).sort();

function collectingGuard(): { guard: RetrievalGuard; reports: Array<{ entry: string; violations: readonly RetrievalViolation[] }> } {
  const reports: Array<{ entry: string; violations: readonly RetrievalViolation[] }> = [];
  const sink: RetrievalViolationSink = { report: (scope, violations) => void reports.push({ entry: scope.entry, violations }) };
  return { guard: new RetrievalGuard({ sink, coalesceMs: 0 }), reports };
}

afterEach(() => vi.restoreAllMocks());

const FTS_SEARCH = /FROM knowledge_documents\s+WHERE deleted = false AND fts @@ plainto_tsquery/;
const VEC_SEARCH = /SELECT d\.knowledge_document_id, d\.tenant_id, d\.memory_space_id, d\.title, d\.content/;
const MENTIONS = /FROM knowledge_links l[\s\S]*unnest\(/;
const ALLOWED = /^SELECT knowledge_document_id, tenant_id, memory_space_id FROM knowledge_documents/;
const FTS_HITS = /ts_rank_cd\(fts, to_tsquery/;
const VEC_HITS = /SELECT d\.knowledge_document_id, d\.tenant_id, d\.memory_space_id, 1 - |SELECT d\.knowledge_document_id, d\.tenant_id, d\.memory_space_id, cosine_sim/;
const DETAILS = /source_type, title, content, canonical_uri, modified_at, last_synced_at, sensitivity, trust_level/;
const ENTITY_ROWS = /FROM knowledge_links l\s+JOIN knowledge_entities e ON[\s\S]*l\.knowledge_document_id = ANY/;

describe("search(): hvert søkeledd fjerner en fremmed rad FØR fusjon og grense", () => {
  const LEGS: Array<{ name: string; match: RegExp }> = [
    { name: "fulltekst", match: FTS_SEARCH },
    { name: "vektor", match: VEC_SEARCH }
  ];
  it.each(LEGS)("$name", async ({ match }) => {
    const { guard, reports } = collectingGuard();
    const { pool } = scriptedPool((sql) => (match.test(sql) ? [docRow("doc-foreign", B), docRow("doc-own", A), docRow("doc-foreign-2", B), docRow("doc-own-2", A)] : undefined));
    const retr = new KnowledgeRetriever(pool, embedding, { guard });
    const results = await retr.search(identity(), { spaces: ["personal"], query: QUERY, limit: 20 });
    await guard.drain();
    expect(idsOf(results)).toEqual(["doc-own", "doc-own-2"]);
    expect(results.every((r) => !("tenant_id" in r) && !("memory_space_id" in r))).toBe(true); // interne kolonner lekker ikke ut i svaret
    expect(guard.violations).toBeGreaterThanOrEqual(2);
    expect(reports.flatMap((r) => r.violations).filter((v) => v.reason === "tenant_mismatch").map((v) => v.index)).toEqual(expect.arrayContaining([0, 2]));
    expect(reports.every((r) => r.entry === "knowledge:KnowledgeRetriever.search")).toBe(true);
  });

  it("fremmede rader tar aldri plassen til egne: limit 1 gir det egne dokumentet selv om fremmede lå først", async () => {
    const { guard } = collectingGuard();
    const { pool } = scriptedPool((sql) => (FTS_SEARCH.test(sql) ? [docRow("doc-foreign", B, "personal", { fts_rank: 9 }), docRow("doc-own", A, "personal", { fts_rank: 1 })] : undefined));
    const retr = new KnowledgeRetriever(pool, embedding, { guard });
    expect(idsOf(await retr.search(identity(), { spaces: ["personal"], query: QUERY, limit: 1 }))).toEqual(["doc-own"]);
  });

  it("riktig tenant men uautorisert rom fjernes, og rad uten tenant-kolonne avvises (fail-closed)", async () => {
    const { guard } = collectingGuard();
    const { pool } = scriptedPool((sql) => (FTS_SEARCH.test(sql) ? [docRow("doc-health", A, "health"), { ...docRow("doc-x", A), tenant_id: undefined }, docRow("doc-ok", A, "personal")] : undefined));
    const retr = new KnowledgeRetriever(pool, embedding, { guard });
    expect(idsOf(await retr.search(identity(), { spaces: ["personal"], query: QUERY }))).toEqual(["doc-ok"]);
    expect(guard.violations).toBe(2);
  });
});

describe("searchHits(): hvert ledd er koblet til valideringen", () => {
  /** Skriptet «ødelagt RLS»: detaljspørringen svarer for ALLE forespurte id-er, og id-er som starter med `foreign` tilhører B. */
  function brokenDetails(base: Handler): Handler {
    return (sql, params) => {
      if (DETAILS.test(sql)) return (params[0] as string[]).map((id) => docRow(id, id.startsWith("foreign") ? B : A));
      return base(sql, params);
    };
  }

  it("fulltekstleddet (#fts): en fremmed kandidat kommer aldri til rangering eller detaljoppslag", async () => {
    const { guard, reports } = collectingGuard();
    const { pool, calls } = scriptedPool(brokenDetails((sql) => (FTS_HITS.test(sql) ? [{ ...docRow("foreign-1", B), fts_rank: 9 }, { ...docRow("own-1", A), fts_rank: 1 }] : undefined)));
    const retr = new KnowledgeRetriever(pool, embedding, { guard });
    const hits = await retr.searchHits(identity(), { spaces: ["personal"], query: QUERY, limit: 5 });
    await guard.drain();
    expect(idsOf(hits)).toEqual(["own-1"]);
    const details = calls.find((c) => DETAILS.test(c.sql));
    expect(details?.params[0]).toEqual(["own-1"]); // den fremmede id-en ble aldri slått opp
    expect(reports.map((r) => r.entry)).toContain("knowledge:KnowledgeRetriever.searchHits#fts");
  });

  it("vektorleddet (#vector): en fremmed nærmeste nabo fjernes", async () => {
    const { guard, reports } = collectingGuard();
    const { pool, calls } = scriptedPool(brokenDetails((sql) => (VEC_HITS.test(sql) ? [{ ...docRow("foreign-1", B), sim: 0.99 }, { ...docRow("own-1", A), sim: 0.5 }] : undefined)));
    const retr = new KnowledgeRetriever(pool, embedding, { guard });
    const hits = await retr.searchHits(identity(), { spaces: ["personal"], query: QUERY, limit: 5 });
    await guard.drain();
    expect(idsOf(hits)).toEqual(["own-1"]);
    expect(calls.find((c) => DETAILS.test(c.sql))?.params[0]).toEqual(["own-1"]);
    expect(reports.map((r) => r.entry)).toContain("knowledge:KnowledgeRetriever.searchHits#vector");
  });

  it("detaljleddet (#details): en fremmed rad for en forespurt id gir ikke treff", async () => {
    const { guard, reports } = collectingGuard();
    const { pool } = scriptedPool((sql, params) => {
      if (FTS_HITS.test(sql)) return [{ ...docRow("own-1", A), fts_rank: 2 }, { ...docRow("own-2", A), fts_rank: 1 }];
      if (DETAILS.test(sql)) return (params[0] as string[]).map((id) => docRow(id, id === "own-2" ? B : A));
      return undefined;
    });
    const retr = new KnowledgeRetriever(pool, embedding, { guard });
    const hits = await retr.searchHits(identity(), { spaces: ["personal"], query: QUERY, limit: 5 });
    await guard.drain();
    expect(idsOf(hits)).toEqual(["own-1"]);
    expect(reports.map((r) => r.entry)).toContain("knowledge:KnowledgeRetriever.searchHits#details");
  });

  it("entitetsfilteret: fremmede grafrader (#mentions-leddet og selve grafspørringen) gir ingen kandidater", async () => {
    const { guard, reports } = collectingGuard();
    const { pool, calls } = scriptedPool((sql) => {
      if (MENTIONS.test(sql)) return [{ knowledge_document_id: "foreign-1", tenant_id: B, memory_space_id: "personal", mention_count: 9 }];
      return undefined;
    });
    const retr = new KnowledgeRetriever(pool, embedding, { guard });
    expect(await retr.searchHits(identity(), { spaces: ["personal"], query: QUERY, mentions: "delt@example.test" })).toEqual([]);
    await guard.drain();
    expect(reports.map((r) => r.entry)).toContain("knowledge:entity-graph.documentsMentioning");
    expect(calls.some((c) => ALLOWED.test(c.sql))).toBe(false); // ingen oppslag på den fremmede id-en
  });

  it("entitetsfilteret: en fremmed rad fra id-oppslaget (#mentions) fjernes selv om grafen var ren", async () => {
    const { guard, reports } = collectingGuard();
    const { pool, calls } = scriptedPool(
      brokenDetails((sql, params) => {
        if (MENTIONS.test(sql)) return [{ knowledge_document_id: "own-1", tenant_id: A, memory_space_id: "personal", mention_count: 3 }, { knowledge_document_id: "own-2", tenant_id: A, memory_space_id: "personal", mention_count: 2 }];
        if (ALLOWED.test(sql)) return [{ knowledge_document_id: "own-1", tenant_id: A, memory_space_id: "personal" }, { knowledge_document_id: "own-2", tenant_id: B, memory_space_id: "personal" }];
        // Som i databasen: fulltekstspørringen får id-filteret (parameter 2) fra entitetsfilteret og returnerer kun rader innenfor det.
        if (FTS_HITS.test(sql)) return [{ ...docRow("own-1", A), fts_rank: 1 }, { ...docRow("own-2", A), fts_rank: 1 }].filter((r) => (params[1] as string[]).includes(r.knowledge_document_id));
        return undefined;
      })
    );
    const retr = new KnowledgeRetriever(pool, embedding, { guard });
    const hits = await retr.searchHits(identity(), { spaces: ["personal"], query: QUERY, mentions: "delt@example.test", limit: 5 });
    await guard.drain();
    expect(idsOf(hits)).toEqual(["own-1"]);
    const fts = calls.find((c) => FTS_HITS.test(c.sql));
    expect(fts?.params[1]).toEqual(["own-1"]); // id-filteret til søket inneholder bare den godkjente id-en
    expect(reports.map((r) => r.entry)).toContain("knowledge:KnowledgeRetriever.searchHits#mentions");
  });

  it("entitetene per treff: en fremmed lenke eller en fremmed entitet (annen tenant) kommer aldri med på treffet", async () => {
    const { guard, reports } = collectingGuard();
    const link = (tenant: string, entityTenant: string, name: string, space = "personal") => ({ knowledge_document_id: "own-1", tenant_id: tenant, memory_space_id: space, entity_tenant_id: entityTenant, kind: "organization", display_name: name });
    const { pool } = scriptedPool((sql, params) => {
      if (FTS_HITS.test(sql)) return [{ ...docRow("own-1", A), fts_rank: 1 }];
      if (DETAILS.test(sql)) return (params[0] as string[]).map((id) => docRow(id, A));
      if (ENTITY_ROWS.test(sql)) return [link(A, A, "Egen Org"), link(B, A, "Fremmed lenke"), link(A, B, "Fremmed entitet"), link(A, A, "Feil rom", "health")];
      return undefined;
    });
    const retr = new KnowledgeRetriever(pool, embedding, { guard });
    const hits = await retr.searchHits(identity(), { spaces: ["personal"], query: QUERY, limit: 5 });
    await guard.drain();
    expect(hits.map((h) => h.entities)).toEqual([[{ kind: "organization", name: "Egen Org" }]]);
    expect(reports.map((r) => r.entry).sort()).toEqual(
      expect.arrayContaining(["knowledge:entity-graph.loadEntitiesForDocuments", "knowledge:entity-graph.loadEntitiesForDocuments#entity"])
    );
  });
});

describe("grafspørringene direkte (uten guard fjerner de likevel, og med guard rapporterer de)", () => {
  const client = (rows: Record<string, unknown>[]): pg.PoolClient => ({ query: async () => ({ rows, rowCount: rows.length }) }) as unknown as pg.PoolClient;

  it("documentsMentioning: kun egne rader, uten og med vakt", async () => {
    const rows = [
      { knowledge_document_id: "own-1", tenant_id: A, memory_space_id: "personal", mention_count: 3 },
      { knowledge_document_id: "foreign-1", tenant_id: B, memory_space_id: "personal", mention_count: 9 },
      { knowledge_document_id: "wrong-space", tenant_id: A, memory_space_id: "health", mention_count: 5 }
    ];
    const target = [{ kind: "email_address" as const, key: "k" }];
    expect(await documentsMentioning(client(rows), A, ["personal"], target)).toEqual([{ knowledge_document_id: "own-1", mention_count: 3 }]);
    const { guard } = collectingGuard();
    expect(await documentsMentioning(client(rows), A, ["personal"], target, guard)).toEqual([{ knowledge_document_id: "own-1", mention_count: 3 }]);
    expect(guard.violations).toBe(2);
  });

  it("loadEntitiesForDocuments: tom tenant avviser alt (scope_invalid)", async () => {
    const rows = [{ knowledge_document_id: "own-1", tenant_id: A, memory_space_id: "personal", entity_tenant_id: A, kind: "organization", display_name: "Egen Org" }];
    const { guard } = collectingGuard();
    expect((await loadEntitiesForDocuments(client(rows), "", ["personal"], ["own-1"], guard)).size).toBe(0);
    expect(guard.violations).toBeGreaterThan(0);
    expect((await loadEntitiesForDocuments(client(rows), A, ["personal"], ["own-1"], guard)).get("own-1")).toEqual([{ kind: "organization", name: "Egen Org" }]);
  });
});
