import type pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IdentityContext, MemorySpace } from "@jarvis/contracts";
import { RetrievalGuard, type RetrievalScope, type RetrievalViolation, type RetrievalViolationSink, type RowAccessors } from "@jarvis/core";
import { LocalHashEmbedding, MemoryRetriever } from "@jarvis/memory";

/**
 * WP-MC8b DA2 (memory): SKRIPTET POOL - hvert enkelt ledd i retrieveren får en FREMMED rad på kjent posisjon, uten database. Dette er beviset for at HVER spørring er koblet til
 * valideringen (ikke bare det leddet som tilfeldigvis har data i DB-testen): fulltekst/vektor × fakta/episoder/sammendrag, relasjonsutvidelsen, tidsversjonene, motstridsversjonene,
 * profilen, de kommende forpliktelsene og sensitivitetsoppslaget. «Sist brukt»-oppdateringen skal kun få egne id-er.
 */
const A = "tenant-iso-a";
const B = "tenant-iso-b";
const QUERY = "kolibri42";
const embeddings = new LocalHashEmbedding();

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
      if (/^UPDATE memory_items/.test(sql)) return { rows: [], rowCount: 0 };
      const rows = handler(sql, params) ?? [];
      return { rows, rowCount: rows.length };
    },
    release() {}
  };
  return { pool: { connect: async () => client } as unknown as pg.Pool, calls };
}

const base = { observed_at: "2026-01-01T00:00:00Z", valid_from: "2026-01-01T00:00:00Z", valid_to: null, importance: 5, keywords: [], last_accessed_at: null, trust_level: "internal", sensitivity: "normal", source_kind: "manual", source_ref: "seed", has_conflict: false, type: "semantic", subject: "s" };
const itemRow = (id: string, tenant: string, space = "personal", extra: Record<string, unknown> = {}) => ({ ...base, id, tenant_id: tenant, space, content: `innhold-${id}`, rank: 1, sim: 0.9, ...extra });
const ids = (results: Array<{ memory_item_id: string }>): string[] => results.map((r) => r.memory_item_id).sort();

function collectingGuard(): { guard: RetrievalGuard; reports: Array<{ entry: string; violations: readonly RetrievalViolation[] }> } {
  const reports: Array<{ entry: string; violations: readonly RetrievalViolation[] }> = [];
  const sink: RetrievalViolationSink = { report: (scope, violations) => void reports.push({ entry: scope.entry, violations }) };
  return { guard: new RetrievalGuard({ sink, coalesceMs: 0 }), reports };
}

afterEach(() => vi.restoreAllMocks());

const LEGS: Array<{ name: string; match: RegExp; kinds: Array<"item" | "episode" | "summary">; own: string; foreign: string }> = [
  { name: "fakta fulltekst", match: /ts_rank_cd\(m\.fts/, kinds: ["item"], own: "mem-own", foreign: "mem-foreign" },
  { name: "fakta vektor", match: /FROM memory_vectors v\s+JOIN memory_items m/, kinds: ["item"], own: "mem-own", foreign: "mem-foreign" },
  { name: "episoder fulltekst", match: /FROM memory_episodes e\s+WHERE/, kinds: ["episode"], own: "ep-own", foreign: "ep-foreign" },
  { name: "episoder vektor", match: /JOIN memory_episodes e/, kinds: ["episode"], own: "ep-own", foreign: "ep-foreign" },
  { name: "sammendrag fulltekst", match: /FROM summaries s\s+WHERE/, kinds: ["summary"], own: "sum-own", foreign: "sum-foreign" },
  { name: "sammendrag vektor", match: /JOIN summaries s/, kinds: ["summary"], own: "sum-own", foreign: "sum-foreign" }
];

describe("hvert søkeledd: en fremmed rad på kjent posisjon fjernes FØR rangering, og de egne radene overlever uendret", () => {
  it.each(LEGS)("$name", async ({ match, kinds, own, foreign }) => {
    const { guard, reports } = collectingGuard();
    const { pool, calls } = scriptedPool((sql) => (match.test(sql) ? [itemRow(foreign, B), itemRow(own, A), itemRow(`${foreign}-2`, B, "personal"), itemRow(`${own}-2`, A)] : undefined));
    const retr = new MemoryRetriever(pool, embeddings, { guard });
    const results = await retr.search(identity(), { spaces: ["personal"], query: QUERY, kinds, limit: 20 });
    await guard.drain();
    expect(ids(results)).toEqual([own, `${own}-2`].sort());
    expect(results.every((r) => !("tenant_id" in r))).toBe(true); // intern kolonne lekker ikke ut i svaret
    expect(guard.violations).toBeGreaterThanOrEqual(2);
    expect(reports.flatMap((r) => r.violations).filter((v) => v.reason === "tenant_mismatch").map((v) => v.index)).toEqual(expect.arrayContaining([0, 2]));
    const touch = calls.find((c) => /^UPDATE memory_items/.test(c.sql));
    if (kinds[0] === "item") expect((touch?.params[0] as string[]).sort()).toEqual([own, `${own}-2`].sort());
  });

  it("fremmed rad i et uautorisert space (riktig tenant, annet rom) fjernes også", async () => {
    const { guard } = collectingGuard();
    const { pool } = scriptedPool((sql) => (/ts_rank_cd\(m\.fts/.test(sql) ? [itemRow("mem-health", A, "health"), itemRow("mem-personal", A, "personal")] : undefined));
    const retr = new MemoryRetriever(pool, embeddings, { guard });
    const results = await retr.search(identity(), { spaces: ["personal"], query: QUERY, kinds: ["item"] });
    expect(ids(results)).toEqual(["mem-personal"]);
    expect(guard.violations).toBe(1);
  });

  it("rad uten tenant-kolonne (f.eks. en fremtidig spørring som glemmer tenant_id) avvises: fail-closed", async () => {
    const { guard } = collectingGuard();
    const { pool } = scriptedPool((sql) => (/ts_rank_cd\(m\.fts/.test(sql) ? [{ ...itemRow("mem-x", A), tenant_id: undefined }, itemRow("mem-ok", A)] : undefined));
    const retr = new MemoryRetriever(pool, embeddings, { guard });
    const results = await retr.search(identity(), { spaces: ["personal"], query: QUERY, kinds: ["item"] });
    expect(ids(results)).toEqual(["mem-ok"]);
  });
});

describe("tilleggsspørringene: relasjonsutvidelse, tidsversjoner, motstridsversjoner", () => {
  it("relasjonsutvidelsen: en fremmed relatert rad kommer aldri med (kun egne), og den fremmede ID-en berøres ikke", async () => {
    const { guard, reports } = collectingGuard();
    const { pool, calls } = scriptedPool((sql) => {
      if (/ts_rank_cd\(m\.fts/.test(sql)) return [itemRow("mem-top", A)];
      if (/memory_item_entities me1/.test(sql)) return [{ ...itemRow("mem-rel-foreign", B), via: "relation" }, { ...itemRow("mem-rel-own", A), via: "link" }];
      return undefined;
    });
    const retr = new MemoryRetriever(pool, embeddings, { guard });
    const results = await retr.search(identity(), { spaces: ["personal"], query: QUERY, kinds: ["item"], limit: 5 });
    expect(ids(results)).toEqual(["mem-rel-own", "mem-top"]);
    expect((calls.find((c) => /^UPDATE memory_items/.test(c.sql))?.params[0] as string[]).sort()).toEqual(["mem-rel-own", "mem-top"]);
    expect(guard.violations).toBe(1);
    // den fremmede raden fjernes av LEDDETS egen vakt (ikke først av sikkerhetsnettet `#final`): to lag, hver for seg synlig
    expect(reports.map((r) => r.entry)).toEqual(["memory:MemoryRetriever.search"]);
  });

  it("sikkerhetsnettet `#final`: selv om vaktene i leddene skulle mangle (simulert), kommer ingen fremmed rad ut, og bruddet rapporteres under #final", async () => {
    const reports: Array<{ entry: string; violations: readonly RetrievalViolation[] }> = [];
    const sink: RetrievalViolationSink = { report: (scope, violations) => void reports.push({ entry: scope.entry, violations }) };
    /** En fremtidig spørring som glemmer vakten: alle ledd-vakter er bypasset, kun den siste kontrollen er virksom. */
    class FinalOnlyGuard extends RetrievalGuard {
      override admit<T>(rows: readonly T[], scope: RetrievalScope, accessors: RowAccessors<T> = {}): T[] {
        return scope.entry.endsWith("#final") ? super.admit(rows, scope, accessors) : [...rows];
      }
    }
    const guard = new FinalOnlyGuard({ sink });
    const { pool, calls } = scriptedPool((sql) => (/ts_rank_cd\(m\.fts/.test(sql) ? [itemRow("mem-foreign", B), itemRow("mem-own", A)] : undefined));
    const retr = new MemoryRetriever(pool, embeddings, { guard });
    const results = await retr.search(identity(), { spaces: ["personal"], query: QUERY, kinds: ["item"], limit: 5 });
    await guard.drain();
    expect(ids(results)).toEqual(["mem-own"]);
    expect(reports.map((r) => r.entry)).toEqual(["memory:MemoryRetriever.search#final"]);
    expect(reports[0]?.violations.map((v) => v.reason)).toEqual(["tenant_mismatch"]);
    expect((calls.find((c) => /^UPDATE memory_items/.test(c.sql))?.params[0] as string[]).sort()).toEqual(["mem-own"]); // «sist brukt» skrives aldri for en fremmed id
  });

  it("tidssøket: en fremmed versjonsrad (eller en versjon som peker på en fremmed item-rad) fjernes", async () => {
    const { guard } = collectingGuard();
    const version = (id: string, tenant: string, itemTenant: string, space = "personal") => ({
      memory_item_id: id, version: 1, subject: "s", content: `versjon-${id}`, valid_from: "2025-01-01T00:00:00Z", valid_to: "2025-06-01T00:00:00Z",
      type: "semantic", space, importance: 5, observed_at: "2025-01-01T00:00:00Z", trust_level: "internal", sensitivity: "normal", source_kind: "manual", source_ref: "seed",
      tenant_id: tenant, version_space: space, item_tenant_id: itemTenant
    });
    const { pool } = scriptedPool((sql) => (/FROM memory_versions v\s+JOIN memory_items m/.test(sql) ? [version("v-foreign", B, B), version("v-cross", A, B), version("v-own", A, A), version("v-health", A, A, "health")] : undefined));
    const retr = new MemoryRetriever(pool, embeddings, { guard });
    const results = await retr.search(identity(), { spaces: ["personal"], query: QUERY, kinds: ["item"], timeref: new Date("2025-03-01T00:00:00Z"), touch: false });
    expect(ids(results)).toEqual(["v-own"]);
    expect(guard.violations).toBe(3);
  });

  it("motstridsversjoner: kun egne versjoner legges ved et motstridende treff", async () => {
    const { guard } = collectingGuard();
    const v = (version: number, content: string, tenant: string, space = "personal") => ({ memory_item_id: "mem-conflict", version, content, valid_from: "2025-01-01T00:00:00Z", valid_to: "2025-02-01T00:00:00Z", tenant_id: tenant, space });
    const { pool } = scriptedPool((sql) => {
      if (/ts_rank_cd\(m\.fts/.test(sql)) return [itemRow("mem-conflict", A, "personal", { has_conflict: true })];
      if (/SELECT memory_item_id, version, content/.test(sql)) return [v(1, "egen-versjon", A), v(2, "fremmed-versjon", B), v(3, "feil-rom-versjon", A, "health")];
      return undefined;
    });
    const retr = new MemoryRetriever(pool, embeddings, { guard });
    const results = await retr.search(identity(), { spaces: ["personal"], query: QUERY, kinds: ["item"] });
    expect(results).toHaveLength(1);
    expect(results[0]?.versions?.map((x) => x.content)).toEqual(["egen-versjon"]);
    expect(JSON.stringify(results)).not.toContain("fremmed-versjon");
    expect(JSON.stringify(results)).not.toContain("feil-rom-versjon");
  });
});

describe("kontekstblokken: profil, kommende forpliktelser og sensitivitetsoppslag", () => {
  const upcoming = (id: string, tenant: string, content: string) => ({ tenant_id: tenant, memory_item_id: id, content, valid_from: new Date(Date.now() + 86_400_000), type: "commitment", space: "personal", sensitivity: "normal" });

  it("en fremmed profil, en fremmed kommende forpliktelse og et fremmed sensitivitetsoppslag blir aldri en del av kontekstteksten", async () => {
    const { guard } = collectingGuard();
    const { pool } = scriptedPool((sql) => {
      if (/FROM memory_profiles/.test(sql)) return [{ tenant_id: B, space: "personal", content: "FREMMED-PROFIL" }];
      if (/type IN \('commitment', 'decision'\)/.test(sql)) return [upcoming("c-foreign", B, "FREMMED-AVTALE"), upcoming("c-own", A, "EGEN-AVTALE")];
      if (/ts_rank_cd\(m\.fts/.test(sql)) return [itemRow("mem-own", A, "personal", { content: "EGET-TREFF" })];
      if (/SELECT tenant_id, space, memory_item_id, sensitivity/.test(sql)) return [{ tenant_id: B, space: "personal", memory_item_id: "mem-own", sensitivity: "special" }];
      return undefined;
    });
    const retr = new MemoryRetriever(pool, embeddings, { guard });
    const meta = await retr.contextWithMeta(identity(), `hva med ${QUERY}`);
    expect(meta.text).toContain("EGET-TREFF");
    expect(meta.text).toContain("EGEN-AVTALE");
    expect(meta.text).not.toContain("FREMMED-PROFIL");
    expect(meta.text).not.toContain("FREMMED-AVTALE");
    expect(meta.profile_included).toBe(false);
    // det fremmede sensitivitetsoppslaget (special) ble IKKE brukt til å skjule det egne treffet
    expect(meta.withheld_restricted).toBe(0);
    expect(guard.violations).toBe(3);
  });

  it("en egen profil og egne rader går uendret gjennom (flagg-AV-paritet: ingen avvik for legitime kall)", async () => {
    const { guard } = collectingGuard();
    const { pool } = scriptedPool((sql) => {
      if (/FROM memory_profiles/.test(sql)) return [{ tenant_id: A, space: "personal", content: "EGEN-PROFIL" }];
      if (/ts_rank_cd\(m\.fts/.test(sql)) return [itemRow("mem-own", A, "personal", { content: "EGET-TREFF" })];
      return undefined;
    });
    const retr = new MemoryRetriever(pool, embeddings, { guard });
    const meta = await retr.contextWithMeta(identity(), `hva med ${QUERY}`);
    expect(meta.text).toContain("EGEN-PROFIL");
    expect(meta.profile_included).toBe(true);
    expect(guard.violations).toBe(0);
  });
});
