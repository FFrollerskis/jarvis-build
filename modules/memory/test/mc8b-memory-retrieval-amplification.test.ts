import type pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { RetrievalGuard, createAuditViolationSink, type RetrievalViolation, type RetrievalViolationSink } from "@jarvis/core";
import { LocalHashEmbedding, MemoryRetriever } from "@jarvis/memory";

/**
 * WP-MC8b fiksrunde 1 (F2): reviewer A sin `amp`-probe som fast test. Skriptet pool der ALLE søkeleddene returnerer fremmede rader: før fiksen ga ett `memory.search` seks sink-kall (seks revisjonstransaksjoner
 * og seks konsolllinjer); nå gir ett kall ÉN rapport (alle overtredelsene samlet) og ÉN revisjonstransaksjon, og en flom av slike kall gir maks N + 1. Svaret er uendret.
 */
const A = "tenant-iso-a";
const B = "tenant-iso-b";
const embeddings = new LocalHashEmbedding();
const identity = (): IdentityContext => ({ person_id: "person-a", tenant_id: A, memory_space_id: "personal", session_id: "sess-a", device_id: "dev-a", channel: "web", auth_strength: "active", });
const base = { observed_at: "2026-01-01T00:00:00Z", valid_from: "2026-01-01T00:00:00Z", valid_to: null, importance: 5, keywords: [], last_accessed_at: null, trust_level: "internal", sensitivity: "normal", source_kind: "manual", source_ref: "seed", has_conflict: false, type: "semantic", subject: "s" };
let counter = 0;
const itemRow = (id: string, tenant: string) => ({ ...base, id, tenant_id: tenant, space: "personal", content: `innhold-${id}`, rank: 1, sim: 0.9 });

function scriptedPool(): pg.Pool {
  const client = {
    async query(sql: string) {
      if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql) || /set_config/.test(sql) || /^UPDATE memory_items/.test(sql)) return { rows: [], rowCount: 0 };
      if (/information_schema\.columns/.test(sql)) return { rows: [{ has: false }], rowCount: 1 };
      if (/ts_rank_cd|FROM memory_vectors|FROM memory_episodes|FROM summaries|JOIN summaries|JOIN memory_episodes/.test(sql)) {
        counter += 1;
        return { rows: [itemRow(`own-${counter}`, A), itemRow(`f-${counter}`, B), itemRow(`g-${counter}`, B)], rowCount: 3 };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {}
  };
  return { connect: async () => client } as unknown as pg.Pool;
}

function countingAuditPool(): { pool: pg.Pool; begins: () => number } {
  const queries: string[] = [];
  const client = { async query(sql: string) { queries.push(sql); return { rows: [], rowCount: 0 }; }, release() {} };
  return { pool: { connect: async () => client } as unknown as pg.Pool, begins: () => queries.filter((q) => q === "BEGIN").length };
}

afterEach(() => vi.restoreAllMocks());

describe("ett søk der alle leddene bryter gir ÉN rapport og ÉN revisjonstransaksjon", () => {
  it("sink-kall per søk: 1 (reviewerens probe ga 6), og ingen fremmede rader i svaret", async () => {
    const reports: Array<{ entry: string; violations: readonly RetrievalViolation[] }> = [];
    const sink: RetrievalViolationSink = { report: (scope, violations) => void reports.push({ entry: scope.entry, violations }) };
    const guard = new RetrievalGuard({ sink });
    const retr = new MemoryRetriever(scriptedPool(), embeddings, { guard });
    const results = await retr.search(identity(), { spaces: ["personal"], query: "kolibri42", limit: 20 });
    await guard.drain();
    expect(results.length).toBeGreaterThan(0);
    for (const r of results) expect(r.memory_item_id.startsWith("own-")).toBe(true);
    expect(reports).toHaveLength(1);
    expect(reports[0]?.violations.length).toBeGreaterThanOrEqual(10);
    expect(guard.violations).toBe(reports[0]?.violations.length);
  });

  it("revisjonstransaksjoner per søk: 1; per 30 søk: maks 5 + 1", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const audit = countingAuditPool();
    const guard = new RetrievalGuard({ sink: createAuditViolationSink(audit.pool) });
    const retr = new MemoryRetriever(scriptedPool(), embeddings, { guard });
    await retr.search(identity(), { spaces: ["personal"], query: "kolibri42", limit: 20 });
    await guard.drain();
    expect(audit.begins()).toBe(1);
    for (let i = 0; i < 30; i += 1) {
      await retr.search(identity(), { spaces: ["personal"], query: "kolibri42", limit: 20 });
      guard.flushCalls();
    }
    await guard.drain();
    expect(audit.begins()).toBeLessThanOrEqual(1 + 5 + 1); // 1 + (resten av budsjettet: 4 fulle) + 1 oppsummering
    expect(audit.begins()).toBeGreaterThanOrEqual(5);
  });
});
