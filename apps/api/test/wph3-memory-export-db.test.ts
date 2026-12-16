import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import {
  MEMORY_EXPORT_CONTRACT_VERSION, MEMORY_EXPORT_HARD_MAX_ROWS, MEMORY_EXPORT_KIND, MEMORY_EXPORT_MAX_FIELD_CHARS, MEMORY_EXPORT_MAX_TOTAL_CHARS, MemoryJsonExporter, sessionIdFromSource,
  type MemoryExport
} from "@jarvis/memory";
import { seedTenants, startH0Db, type H0Db } from "./support/h0-db.ts";
import { memoryWorld, seedMemoryWorld } from "./support/wph3-memory-world.ts";

/**
 * WP-H3 (JARVIS-060): `MemoryJsonExporter` over EKTE Postgres som EKTE app-rolle (RLS gjelder). Beviser: stabil kontrakt (`contract_version`), alle seksjoner med proveniens og merkelapper (person, tenant, område, kilde, sesjon, `task_id: null`),
 * tenant-isolasjon (A ser aldri B), person-/område-/tenant-omfang, helse isolert (egen lesing, bare med uttrykkelig valg), hemmeligheter redigert (bygget under kjøring) uten at kilden endres, tak og avkortning (aldri stille),
 * sletteminner (tombstones) uten hasher, ren lesing (READ ONLY, ingen skriving) og ingen filsystem-vei.
 */
let db: H0Db;
const A = memoryWorld("tenant-mx-a", "person-mx-a", "person-mx-a2");
const B = memoryWorld("tenant-mx-b", "person-mx-b", "person-mx-b2");
const C = { tenant: "tenant-mx-c", owner: "person-mx-c" };
const NOW = new Date(Date.UTC(2026, 11, 16, 12, 0, 0));
const idOf = (w: { tenant: string; owner: string }, person = w.owner): IdentityContext => ({ person_id: person, tenant_id: w.tenant, memory_space_id: "personal", session_id: "s-mx", device_id: "d-mx", channel: "web", auth_strength: "signed" });
const exporter = (pool: pg.Pool = db.appPool): MemoryJsonExporter => new MemoryJsonExporter(pool, { now: () => NOW });
const ids = (e: MemoryExport, section: string, key = "memory_item_id"): string[] => (e.sections[section]?.rows ?? []).map((r) => String(r[key])).sort();

/** En pool som logger hver spørring og gjenoppretter klienten ved release (klientene gjenbrukes av poolen). */
function recordingPool(pool: pg.Pool): { pool: pg.Pool; log: string[]; connections: () => number } {
  const log: string[] = [];
  let connections = 0;
  const proxy = {
    connect: async (): Promise<pg.PoolClient> => {
      const client = await pool.connect();
      connections += 1;
      const original = client.query.bind(client) as (...args: unknown[]) => unknown;
      const release = client.release.bind(client) as (err?: boolean | Error) => void;
      (client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]): unknown => {
        const first = args[0];
        log.push(`${typeof first === "string" ? first : (first as { text: string }).text}${args[1] !== undefined ? ` ${JSON.stringify(args[1])}` : ""}`);
        return original(...args);
      };
      (client as unknown as { release: (err?: boolean | Error) => void }).release = (err?: boolean | Error): void => {
        (client as unknown as { query: unknown }).query = original;
        (client as unknown as { release: unknown }).release = release;
        release(err);
      };
      return client;
    }
  };
  return { pool: proxy as unknown as pg.Pool, log, connections: () => connections };
}

const rowCounts = async (): Promise<Record<string, number>> => {
  const out: Record<string, number> = {};
  for (const t of ["memory_items", "memory_versions", "memory_episodes", "memory_links", "entities", "relations", "summaries", "memory_profiles", "decisions", "commitments", "deadlines", "memory_sources", "erasure_requests", "erasure_fingerprints", "audit_events"]) {
    out[t] = Number((await db.adminPool.query(`SELECT count(*) AS n FROM ${t}`)).rows[0].n);
  }
  return out;
};

beforeAll(async () => {
  db = await startH0Db("wph3x");
  await seedTenants(db.adminPool, [{ tenant_id: A.tenant, person_id: A.owner }, { tenant_id: B.tenant, person_id: B.owner }, { tenant_id: C.tenant, person_id: C.owner }]);
  for (const w of [A, B]) {
    await db.adminPool.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [w.other]);
    await db.adminPool.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'member')", [w.other, w.tenant]);
    await seedMemoryWorld(db.adminPool, w);
  }
}, 300_000);

afterAll(async () => { await db?.stop(); }, 120_000);

describe("kontrakt og omfang tenant", () => {
  let e: MemoryExport;
  beforeAll(async () => { e = await exporter().export(idOf(A), { type: "tenant" }); });

  it("har stabil kontrakt: versjon, art, tidspunkt, omfang, grenser, totaler - og er ren JSON (rundtur uten tap)", () => {
    expect(MEMORY_EXPORT_CONTRACT_VERSION).toBe(1);
    expect(e.contract_version).toBe(1);
    expect(e.kind).toBe(MEMORY_EXPORT_KIND);
    expect(e.kind).toBe("jarvis.memory_export");
    expect(e.generated_at).toBe(NOW.toISOString());
    expect(e.scope).toEqual({ type: "tenant", tenant_id: A.tenant, person_id: null, memory_space: null, memory_spaces: ["personal", "business", "project", "home", "guest", "shared"] });
    expect(e.limits).toEqual({ max_rows_per_section: 2000, max_field_chars: MEMORY_EXPORT_MAX_FIELD_CHARS, max_total_chars: MEMORY_EXPORT_MAX_TOTAL_CHARS });
    expect(JSON.parse(JSON.stringify(e))).toEqual(e);
    expect(Object.keys(e).sort()).toEqual(["contract_version", "excluded", "generated_at", "kind", "limits", "notes", "scope", "sections", "totals"]);
  });

  it("eksporterer alle seksjonene med riktige rader (helse er ikke med)", () => {
    expect(ids(e, "memory_items")).toEqual([A.ids.items.business, A.ids.items.long, A.ids.items.otherPerson, A.ids.items.personal, A.ids.items.secret].sort());
    expect(e.sections["memory_versions"]?.count).toBe(1);
    expect(e.sections["memory_episodes"]?.count).toBe(2);
    expect(e.sections["memory_links"]?.count).toBe(1);
    expect(e.sections["memory_item_entities"]?.count).toBe(2);
    expect(e.sections["entities"]?.count).toBe(2);
    expect(e.sections["relations"]?.count).toBe(1);
    expect(e.sections["summaries"]?.count).toBe(1);
    expect(e.sections["memory_profiles"]?.count).toBe(1);
    expect(e.sections["decisions"]?.count).toBe(1);
    expect(e.sections["commitments"]?.count).toBe(1);
    expect(e.sections["deadlines"]?.count).toBe(1);
    expect(e.sections["sources"]?.count).toBe(3);
    expect(e.sections["erasure_tombstones"]?.count).toBe(2);
    expect(e.sections["erasure_fingerprint_counts"]?.count).toBe(1);
    expect(e.totals.sections).toBe(Object.keys(e.sections).length);
    expect(e.totals.rows).toBe(Object.values(e.sections).reduce((a, s) => a + s.count, 0));
    expect(e.totals.truncated_sections).toEqual([]);
    for (const s of Object.values(e.sections)) expect(s.rows).toHaveLength(s.count);
  });

  it("helse eksporteres ikke uten valg: verken innholdet eller id-en er med, kun ANTALL står i `excluded` - sammen med det andre som bevisst ikke er med", () => {
    const text = JSON.stringify(e);
    expect(text).not.toContain("hodepine");
    expect(text).not.toContain(A.ids.items.health);
    expect(e.excluded).toEqual(expect.arrayContaining([
      { area: "health", reason: "not_requested_use_include_health", count: 1 },
      { area: "knowledge_documents", reason: "separate_area_not_in_memory_export" },
      { area: "messages_and_sessions", reason: "conversation_transcripts_not_in_memory_export" },
      { area: "embeddings_and_vectors", reason: "derived_model_dependent_not_exported" },
      { area: "audit_events", reason: "append_only_security_log_not_exported" }
    ]));
  });

  it("merkelappene (person, tenant, område, kilde, sesjon, task_id) er på hver minnerad, med sesjon utledet kun fra kilden - og `task_id` er alltid null (kjent gap står i notatene)", () => {
    const byId = new Map((e.sections["memory_items"]?.rows ?? []).map((r) => [String(r["memory_item_id"]), r]));
    const personal = byId.get(A.ids.items.personal) as { tags: Record<string, unknown> };
    expect(personal.tags).toEqual({ person_id: A.owner, tenant_id: A.tenant, memory_space: "personal", source_id: A.ids.sources.conv, source_kind: "conversation", session_id: "sess-tenantmxa-1", task_id: null });
    const business = byId.get(A.ids.items.business) as { tags: Record<string, unknown> };
    expect(business.tags).toEqual({ person_id: A.owner, tenant_id: A.tenant, memory_space: "business", source_id: A.ids.sources.tool, source_kind: "tool", session_id: "sess-tenantmxa-2", task_id: null });
    const other = byId.get(A.ids.items.otherPerson) as { tags: Record<string, unknown> };
    expect(other.tags).toEqual({ person_id: A.other, tenant_id: A.tenant, memory_space: "personal", source_id: A.ids.sources.doc, source_kind: "document", session_id: null, task_id: null });
    for (const r of e.sections["memory_items"]?.rows ?? []) expect((r["tags"] as Record<string, unknown>)["task_id"]).toBeNull();
    for (const section of ["decisions", "commitments", "relations"]) for (const r of e.sections[section]?.rows ?? []) expect((r["tags"] as Record<string, unknown>)["tenant_id"], section).toBe(A.tenant);
    for (const r of e.sections["memory_episodes"]?.rows ?? []) expect(r["tags"], "episode").toMatchObject({ tenant_id: A.tenant, source_kind: "conversation", task_id: null });
    expect(e.notes.join(" ")).toContain("task_id");
  });

  it("kildene (proveniens) følger med: art, referanse og tillitsnivå for hver kilde en rad peker på", () => {
    const sources = new Map((e.sections["sources"]?.rows ?? []).map((r) => [String(r["source_id"]), r]));
    expect([...sources.keys()].sort()).toEqual([A.ids.sources.conv, A.ids.sources.doc, A.ids.sources.tool].sort());
    expect(sources.get(A.ids.sources.conv)).toMatchObject({ kind: "conversation", ref: "sess-tenantmxa-1", trust_level: "trusted" });
    expect(sources.get(A.ids.sources.tool)).toMatchObject({ kind: "tool", trust_level: "internal" });
  });

  it("slettemin ner (tombstones): kun identifikatorer og tellere; fingeravtrykkene (hasher) eksporteres aldri, kun antall per kilde", () => {
    const tomb = e.sections["erasure_tombstones"]?.rows ?? [];
    expect(tomb.map((r) => r["status"]).sort()).toEqual(["completed", "failed"]);
    const done = tomb.find((r) => r["status"] === "completed") as Record<string, unknown>;
    expect(done).toMatchObject({ scope_type: "person", actor_person_id: A.owner, record_counts: { memory_items: 2 } });
    expect(Object.keys(done).sort()).toEqual(["actor_person_id", "completed_at", "error", "record_counts", "request_id", "scope_summary", "scope_type", "started_at", "status"]);
    expect(e.sections["erasure_fingerprint_counts"]?.rows[0]).toMatchObject({ source_type: "drive", source_instance_id: "inst-1", fingerprints: 1 });
    expect(JSON.stringify(e)).not.toContain("aaaa");
    expect(JSON.stringify(e)).not.toContain("fp-tenantmxa");
  });

  it("embeddings/vektorer, meldinger og kunnskapsdokumenter er ikke med (de står i `excluded`), og ingen seksjon heter noe av det", () => {
    for (const name of Object.keys(e.sections)) expect(name).not.toMatch(/embedding|vector|message|knowledge|audit/);
  });
});

describe("tenant-isolasjon og identitet", () => {
  it("A ser aldri B sine rader og B aldri A sine - i noen seksjon", async () => {
    const a = JSON.stringify(await exporter().export(idOf(A), { type: "tenant" }, { includeHealth: true }));
    const b = JSON.stringify(await exporter().export(idOf(B), { type: "tenant" }, { includeHealth: true }));
    expect(a).not.toContain("tenantmxb");
    expect(a).not.toContain(B.tenant);
    expect(b).not.toContain("tenantmxa");
    expect(b).not.toContain(A.tenant);
    expect(a).toContain("tenantmxa");
    expect(b).toContain("tenantmxb");
  });

  it("en identitet fra en annen tenant gir ingenting fra A, selv med A sin person-id: omfanget kommer fra identiteten, aldri fra et argument", async () => {
    const e = await exporter().export({ ...idOf(B), person_id: A.owner }, { type: "person" });
    expect(e.scope).toMatchObject({ tenant_id: B.tenant, person_id: A.owner });
    expect(e.sections["memory_items"]?.count).toBe(0);
    expect(JSON.stringify(e)).not.toContain("tenantmxa");
  });

  it("en tenant uten data gir en tom, gyldig eksport (alle seksjoner, 0 rader, 0 helse)", async () => {
    const e = await exporter().export(idOf(C), { type: "tenant" });
    expect(e.totals.rows).toBe(0);
    expect(e.excluded).toContainEqual({ area: "health", reason: "not_requested_use_include_health", count: 0 });
    for (const s of Object.values(e.sections)) expect(s).toEqual({ count: 0, truncated: false, rows: [] });
  });
});

describe("omfang person og minneområde", () => {
  it("person: kun identitetens egne minner (aldri en annen persons), og strukturer uten personkolonne er IKKE med - de står i `excluded`", async () => {
    const e = await exporter().export(idOf(A), { type: "person" });
    expect(e.scope).toMatchObject({ type: "person", person_id: A.owner });
    expect(ids(e, "memory_items")).toEqual([A.ids.items.business, A.ids.items.long, A.ids.items.personal, A.ids.items.secret].sort());
    expect(JSON.stringify(e)).not.toContain("Annen person");
    expect(e.sections["memory_versions"]?.count).toBe(1);
    expect(e.sections["memory_episodes"]?.count).toBe(1);
    expect(e.sections["memory_links"]?.count).toBe(1);
    expect(e.sections["memory_item_entities"]?.count).toBe(1);
    expect(e.sections["entities"]?.count).toBe(1);
    for (const gone of ["summaries", "memory_profiles", "decisions", "commitments", "deadlines", "relations", "erasure_fingerprint_counts"]) expect(e.sections[gone], gone).toBeUndefined();
    expect(e.excluded.map((x) => x.area)).toContain("tenant_level_structures");
    expect(e.sections["erasure_tombstones"]?.count).toBe(2);
  });

  it("en annen person i samme tenant får sin egen eksport (og ikke eierens)", async () => {
    const e = await exporter().export(idOf(A, A.other), { type: "person" });
    expect(ids(e, "memory_items")).toEqual([A.ids.items.otherPerson]);
    expect(JSON.stringify(e)).not.toContain("Prosjekt X");
    expect(e.sections["erasure_tombstones"]?.count).toBe(0);
  });

  it("minneområde: kun det området (og det som peker dit), med omfanget i svaret", async () => {
    const e = await exporter().export(idOf(A), { type: "memory_space", space: "business" });
    expect(e.scope).toEqual({ type: "memory_space", tenant_id: A.tenant, person_id: null, memory_space: "business", memory_spaces: ["business"] });
    expect(ids(e, "memory_items")).toEqual([A.ids.items.business]);
    expect(e.sections["decisions"]?.count).toBe(1);
    expect(e.sections["commitments"]?.count).toBe(1);
    expect(e.sections["deadlines"]?.count).toBe(1);
    expect(e.sections["summaries"]?.count).toBe(0);
    expect(e.sections["memory_episodes"]?.count).toBe(0);
    expect(e.excluded.map((x) => x.area)).not.toContain("health");
  });
});

describe("helse er isolert", () => {
  it("områdeeksport av helse uten uttrykkelig valg kastes (ingenting leses), og med valget er den ENESTE som leses i sin egen transaksjon", async () => {
    await expect(exporter().export(idOf(A), { type: "memory_space", space: "health" })).rejects.toThrow("health_requires_include_health");
    const rec = recordingPool(db.appPool);
    const e = await new MemoryJsonExporter(rec.pool, { now: () => NOW }).export(idOf(A), { type: "memory_space", space: "health" }, { includeHealth: true });
    expect(ids(e, "memory_items")).toEqual([A.ids.items.health]);
    expect(e.scope.memory_spaces).toEqual(["health"]);
    const spaceSets = rec.log.filter((q) => q.includes("jarvis.memory_spaces")).map((q) => q.slice(q.indexOf("[")));
    expect(spaceSets).toEqual([`["${A.tenant}","health"]`]);
  });

  it("tenant-eksport med helse: helse leses i en EGEN transaksjon (aldri sammen med andre områder), og de andre områdene aldri i helse-transaksjonen", async () => {
    const rec = recordingPool(db.appPool);
    const e = await new MemoryJsonExporter(rec.pool, { now: () => NOW }).export(idOf(A), { type: "tenant" }, { includeHealth: true });
    expect(ids(e, "memory_items")).toContain(A.ids.items.health);
    expect(e.scope.memory_spaces).toEqual(["personal", "business", "project", "home", "guest", "shared", "health"]);
    const sets = rec.log.filter((q) => q.includes("set_config('jarvis.memory_spaces'")).map((q) => JSON.parse(q.slice(q.indexOf("["))) as string[]);
    // ett område per transaksjon, helse sist og alene: ingen transaksjon har en liste med flere områder
    expect(sets.map((s) => s[1])).toEqual(["personal", "business", "project", "home", "guest", "shared", "health"]);
    for (const s of sets) expect(s[0]).toBe(A.tenant);
  });

  it("uten valg leses helse kun som ett ANTALL i en egen transaksjon (ingen helserad slipper ut)", async () => {
    const rec = recordingPool(db.appPool);
    const e = await new MemoryJsonExporter(rec.pool, { now: () => NOW }).export(idOf(A), { type: "tenant" });
    const healthTxns = rec.log.filter((q) => q.includes("jarvis.memory_spaces") && q.includes('"health"'));
    expect(healthTxns).toHaveLength(1);
    expect(e.excluded[0]).toEqual({ area: "health", reason: "not_requested_use_include_health", count: 1 });
    expect(JSON.stringify(e)).not.toContain("hodepine");
  });
});

describe("hemmeligheter og innholdsvern", () => {
  it("hemmelighetslignende verdier (bygget under kjøring) er redigert i eksporten, telt, og kilden i databasen er uendret", async () => {
    const e = await exporter().export(idOf(A), { type: "tenant" });
    const text = JSON.stringify(e);
    expect(text).not.toContain(A.secrets.token);
    expect(text).not.toContain(A.secrets.nested);
    expect(text).not.toContain(A.secrets.token.slice(0, 12));
    expect(text).toContain("[REDACTED");
    expect(e.totals.redacted_values).toBeGreaterThanOrEqual(2);
    const stored = (await db.adminPool.query("SELECT content FROM memory_items WHERE memory_item_id = $1", [A.ids.items.secret])).rows[0].content as string;
    expect(stored).toContain(A.secrets.token);
    expect(await exporter().export(idOf(B), { type: "tenant" }).then((x) => x.totals.redacted_values)).toBeGreaterThanOrEqual(2);
  });

  it("sesjons-merkelappen kommer fra en RÅ kildereferanse og går også gjennom hemmelighetsskanneren (skann først, kutt etterpå)", async () => {
    const src = "src-mx-tagsecret";
    const item = "mi-mx-tagsecret";
    await db.adminPool.query("INSERT INTO memory_sources (source_id, tenant_id, kind, ref, trust_level) VALUES ($1, $2, 'conversation', $3, 'trusted')", [src, A.tenant, `sess-${A.secrets.token}`]);
    await db.adminPool.query(
      `INSERT INTO memory_items (memory_item_id, tenant_id, space, owner_person_id, type, subject, content, source_id, observed_at, valid_from, trust_level, sensitivity, keywords)
       VALUES ($1, $2, 'personal', $3, 'semantic', 'Merkelapp', 'Ufarlig tekst', $4, now(), now(), 'trusted', 'normal', '{}')`, [item, A.tenant, A.owner, src]
    );
    try {
      const e = await exporter().export(idOf(A), { type: "tenant" });
      const row = (e.sections["memory_items"]?.rows ?? []).find((r) => r["memory_item_id"] === item) as { tags: { session_id: string | null } } | undefined;
      expect(row, "raden med den hemmelighetslignende kildereferansen").toBeDefined();
      expect(row?.tags.session_id).toContain("sess-");
      expect(row?.tags.session_id).not.toContain(A.secrets.token);
      expect(row?.tags.session_id).toContain("[REDACTED");
      expect(JSON.stringify(e)).not.toContain(A.secrets.token);
    } finally {
      await db.adminPool.query("DELETE FROM memory_items WHERE memory_item_id = $1", [item]);
      await db.adminPool.query("DELETE FROM memory_sources WHERE source_id = $1", [src]);
    }
  });

  it("hvert tekstfelt kuttes til taket med en synlig markør (aldri stille), og antallet kuttede felt telles", async () => {
    const e = await exporter().export(idOf(A), { type: "tenant" });
    const long = (e.sections["memory_items"]?.rows ?? []).find((r) => r["memory_item_id"] === A.ids.items.long) as { content: string };
    expect(long.content.length).toBe(MEMORY_EXPORT_MAX_FIELD_CHARS + "[avkortet]".length);
    expect(long.content.endsWith("[avkortet]")).toBe(true);
    expect(e.totals.field_truncations).toBeGreaterThanOrEqual(1);
  });
});

describe("tak: aldri en stille avkorting", () => {
  it("rader per seksjon: seksjonen står som truncated og totalene sier hvilke", async () => {
    const e = await exporter().export(idOf(A), { type: "tenant" }, { maxRowsPerSection: 2 });
    expect(e.limits.max_rows_per_section).toBe(2);
    expect(e.sections["memory_items"]).toMatchObject({ count: 2, truncated: true });
    expect(e.sections["memory_episodes"]).toMatchObject({ count: 2, truncated: false });
    // `sources` har tre rader (konversasjon, verktøy, dokument) og kuttes også ved taket 2; sletteminnene (2) og episodene (2) er innenfor
    expect(e.totals.truncated_sections).toEqual(["memory_items", "sources"]);
    expect(e.sections["sources"]).toMatchObject({ count: 2, truncated: true });
    expect(e.sections["erasure_tombstones"]).toMatchObject({ count: 2, truncated: false });
  });

  it("taket klemmes til [1, hardt tak] - 0/negativ gir 1 rad, et enormt tall gir det harde taket", async () => {
    expect((await exporter().export(idOf(A), { type: "tenant" }, { maxRowsPerSection: 0 })).limits.max_rows_per_section).toBe(1);
    expect((await exporter().export(idOf(A), { type: "tenant" }, { maxRowsPerSection: -5 })).limits.max_rows_per_section).toBe(1);
    expect((await exporter().export(idOf(A), { type: "tenant" }, { maxRowsPerSection: 10_000_000 })).limits.max_rows_per_section).toBe(MEMORY_EXPORT_HARD_MAX_ROWS);
  });

  it("tegnbudsjettet stopper eksporten med synlig avkorting (og kan bare strammes inn, aldri over det harde taket)", async () => {
    const e = await exporter().export(idOf(A), { type: "tenant" }, { maxTotalChars: 3_000 });
    expect(e.limits.max_total_chars).toBe(3_000);
    expect(e.totals.truncated_sections.length).toBeGreaterThan(0);
    const used = Object.values(e.sections).reduce((a, s) => a + s.rows.reduce((b, r) => b + JSON.stringify(r).length, 0), 0);
    expect(used).toBeLessThanOrEqual(3_000);
    expect((await exporter().export(idOf(A), { type: "tenant" }, { maxTotalChars: 999_999_999_999 })).limits.max_total_chars).toBe(MEMORY_EXPORT_MAX_TOTAL_CHARS);
    expect((await exporter().export(idOf(A), { type: "tenant" }, { maxTotalChars: 1 })).limits.max_total_chars).toBe(1_000);
  });
});

/** Summen av radenes JSON-lengde i alle seksjoner (det samme målet som budsjettet bruker for seksjoner uten merkelapper). */
const usedChars = (e: MemoryExport): number => Object.values(e.sections).reduce((a, s) => a + s.rows.reduce((b, r) => b + JSON.stringify(r).length, 0), 0);

describe("tak: standardbudsjettet er 8 000 000 tegn (fiksrunde 1, review A-X07)", () => {
  const D = { tenant: "tenant-mx-d", owner: "person-mx-d" };
  const ROWS = 420;
  let e: MemoryExport;

  beforeAll(async () => {
    await seedTenants(db.adminPool, [{ tenant_id: D.tenant, person_id: D.owner }]);
    await db.adminPool.query("INSERT INTO memory_sources (source_id, tenant_id, kind, ref, trust_level) VALUES ('src-mxd-1', $1, 'tool', 'ref-mxd', 'internal')", [D.tenant]);
    // 420 minner à 21 000 tegn (over feltgrensen på 20 000, så hvert felt kuttes): ca. 21 300 tegn per rad inkl. merkelappreserven, dvs. taket nås rundt rad 375 - langt under radtaket (2000) og under tallet vi satte inn.
    await db.adminPool.query(
      `INSERT INTO memory_items (memory_item_id, tenant_id, space, owner_person_id, type, subject, content, source_id, observed_at, valid_from, trust_level)
       SELECT 'mi-mxd-' || lpad(i::text, 4, '0'), $1, 'personal', $2, 'semantic', 'Rad ' || i, repeat('lang ', 4200), 'src-mxd-1', now(), now(), 'trusted' FROM generate_series(1, $3::int) AS i`,
      [D.tenant, D.owner, ROWS]
    );
    e = await exporter().export(idOf(D), { type: "tenant" });
  }, 120_000);

  it("grensen er nøyaktig 8 000 000 tegn (bokstavelig: en endret konstant feller testen, selv om resten av testene bruker konstanten)", () => {
    expect(MEMORY_EXPORT_MAX_TOTAL_CHARS).toBe(8_000_000);
    expect(e.limits.max_total_chars).toBe(8_000_000);
  });

  it("en eksport som overstiger budsjettet kuttes SYNLIG nær taket (aldri over, aldri langt under, aldri stille)", () => {
    const items = e.sections["memory_items"];
    expect(items?.truncated).toBe(true);
    expect(e.totals.truncated_sections).toContain("memory_items");
    expect(items?.count).toBeGreaterThan(300);
    expect(items?.count).toBeLessThan(ROWS);
    const used = usedChars(e);
    expect(used).toBeLessThanOrEqual(8_000_000);
    expect(used).toBeGreaterThanOrEqual(7_000_000);
    expect(e.limits.max_rows_per_section).toBe(2_000);
  });
});

describe("tak: grensen er `>` - et budsjett lik summen av radene passer, ett tegn mindre kutter siste rad (fiksrunde 1)", () => {
  const F = { tenant: "tenant-mx-f", owner: "person-mx-f" };

  beforeAll(async () => {
    await seedTenants(db.adminPool, [{ tenant_id: F.tenant, person_id: F.owner }]);
    for (const n of [1, 2, 3]) {
      await db.adminPool.query("INSERT INTO entities (entity_id, tenant_id, space, kind, name, canonical_key) VALUES ($1, $2, 'personal', 'person', $3, $4)", [`ent-mxf-${n}`, F.tenant, `${n}-${"navn ".repeat(80)}`, `person:mxf-${n}`]);
    }
  }, 60_000);

  it("eksakt budsjett: alle tre radene med; ett tegn mindre: kun to, og seksjonen står som truncated", async () => {
    const full = await exporter().export(idOf(F), { type: "tenant" });
    expect(full.sections["entities"]?.count).toBe(3);
    const used = usedChars(full);
    expect(used).toBeGreaterThanOrEqual(1_000); // under 1000 klemmes budsjettet opp, og grensen kan ikke testes
    const exact = await exporter().export(idOf(F), { type: "tenant" }, { maxTotalChars: used });
    expect(exact.limits.max_total_chars).toBe(used);
    expect(exact.totals.truncated_sections).toEqual([]);
    expect(exact.sections["entities"]?.count).toBe(3);
    const tight = await exporter().export(idOf(F), { type: "tenant" }, { maxTotalChars: used - 1 });
    expect(tight.totals.truncated_sections).toEqual(["entities"]);
    expect(tight.sections["entities"]).toMatchObject({ count: 2, truncated: true });
  });
});

describe("deterministisk rekkefølge: kontraktens ORDER BY gjelder uansett fysisk rekkefølge (fiksrunde 1, review A-X01)", () => {
  const E = { tenant: "tenant-mx-e", owner: "person-mx-e" };
  const T = (n: number): string => `2026-0${n}-01T00:00:00Z`;
  let e: MemoryExport;
  const order = (section: string, key: string): string[] => (e.sections[section]?.rows ?? []).map((r) => String(r[key]));

  beforeAll(async () => {
    await seedTenants(db.adminPool, [{ tenant_id: E.tenant, person_id: E.owner }]);
    const q = (text: string, params: unknown[]): Promise<unknown> => db.adminPool.query(text, params);
    await q("INSERT INTO memory_sources (source_id, tenant_id, kind, ref, trust_level) VALUES ('src-mxe-1', $1, 'tool', 'ref-mxe', 'internal')", [E.tenant]);
    // Innsettingsrekkefølgen (= fysisk rekkefølge uten ORDER BY) er bevisst forskjellig fra BÅDE sorteringen og id-rekkefølgen, og to rader har SAMME tidsstempel (tie-break på id).
    for (const [id, subject, at] of [["mi-mxe-a", "A", T(3)], ["mi-mxe-d", "D", T(2)], ["mi-mxe-c", "C", T(1)], ["mi-mxe-b", "B", T(1)]] as const) {
      await q(
        `INSERT INTO memory_items (memory_item_id, tenant_id, space, owner_person_id, type, subject, content, source_id, observed_at, valid_from, trust_level, created_at)
         VALUES ($1, $2, 'personal', $3, 'semantic', $4, 'innhold', 'src-mxe-1', now(), now(), 'trusted', $5)`, [id, E.tenant, E.owner, subject, at]
      );
    }
    for (const [id, at] of [["ep-mxe-a", T(2)], ["ep-mxe-b", T(1)]] as const) {
      await q(
        `INSERT INTO memory_episodes (episode_id, tenant_id, space, owner_person_id, session_id, channel, role, content, content_hash, trust_level, observed_at)
         VALUES ($1, $2, 'personal', $3, 'sess-mxe-1', 'web', 'user', 'tekst', $4, 'trusted', $5)`, [id, E.tenant, E.owner, `hash-${id}`, at]
      );
    }
    // Entitetene settes inn 3, 2, 1 med kanoniske nøkler i samme (omvendte) rekkefølge, så verken fysisk rekkefølge eller en indeks på nøkkelen gir id-rekkefølgen.
    for (const [n, key] of [[3, "a"], [2, "b"], [1, "c"]] as const) {
      await q("INSERT INTO entities (entity_id, tenant_id, space, kind, name, canonical_key) VALUES ($1, $2, 'personal', 'person', $3, $4)", [`ent-mxe-${n}`, E.tenant, `Entitet ${n}`, `person:mxe-${key}`]);
    }
    for (const [id, at] of [["dec-mxe-a", T(3)], ["dec-mxe-d", T(2)], ["dec-mxe-c", T(1)], ["dec-mxe-b", T(1)]] as const) {
      await q("INSERT INTO decisions (decision_id, tenant_id, space, content, decided_at, source_id) VALUES ($1, $2, 'personal', 'valg', $3, 'src-mxe-1')", [id, E.tenant, at]);
    }
    for (const [id, at] of [["com-mxe-x", null], ["com-mxe-y", T(2)], ["com-mxe-z", T(1)]] as const) {
      await q("INSERT INTO commitments (commitment_id, tenant_id, space, content, due_at, source_id) VALUES ($1, $2, 'personal', 'avtale', $3, 'src-mxe-1')", [id, E.tenant, at]);
    }
    for (const [id, at] of [["dl-mxe-a", T(2)], ["dl-mxe-b", T(1)]] as const) {
      await q("INSERT INTO deadlines (deadline_id, tenant_id, space, title, due_at) VALUES ($1, $2, 'personal', 'frist', $3)", [id, E.tenant, at]);
    }
    e = await exporter().export(idOf(E), { type: "tenant" });
  }, 60_000);

  it("memory_items: først created_at, så memory_item_id ved likt tidsstempel", () => {
    expect(order("memory_items", "memory_item_id")).toEqual(["mi-mxe-b", "mi-mxe-c", "mi-mxe-d", "mi-mxe-a"]);
  });

  it("memory_episodes: observed_at; entities: entity_id; decisions: decided_at og så id; deadlines: due_at", () => {
    expect(order("memory_episodes", "episode_id")).toEqual(["ep-mxe-b", "ep-mxe-a"]);
    expect(order("entities", "entity_id")).toEqual(["ent-mxe-1", "ent-mxe-2", "ent-mxe-3"]);
    expect(order("decisions", "decision_id")).toEqual(["dec-mxe-b", "dec-mxe-c", "dec-mxe-d", "dec-mxe-a"]);
    expect(order("deadlines", "deadline_id")).toEqual(["dl-mxe-b", "dl-mxe-a"]);
  });

  it("commitments: forfall stigende, og en forpliktelse uten forfall kommer sist", () => {
    expect(order("commitments", "commitment_id")).toEqual(["com-mxe-z", "com-mxe-y", "com-mxe-x"]);
  });

  it("samme data to ganger gir samme rekkefølge (ingen avhengighet av tilfeldig plan)", async () => {
    const again = await exporter().export(idOf(E), { type: "tenant" });
    for (const [name, section] of Object.entries(e.sections)) expect(again.sections[name]?.rows, name).toEqual(section.rows);
  });
});

describe("ren lesing", () => {
  it("hver transaksjon er READ ONLY, ingen skrivende setning kjøres, og databasen er uendret etterpå", async () => {
    const before = await rowCounts();
    const rec = recordingPool(db.appPool);
    await new MemoryJsonExporter(rec.pool, { now: () => NOW }).export(idOf(A), { type: "tenant" }, { includeHealth: true });
    const begins = rec.log.filter((q) => q === "BEGIN").length;
    expect(begins).toBeGreaterThanOrEqual(8);
    expect(rec.log.filter((q) => q.startsWith("SET LOCAL transaction_read_only = on")).length).toBe(begins);
    expect(rec.log.filter((q) => /^\s*(INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER|CREATE)\b/i.test(q))).toEqual([]);
    expect(rec.connections()).toBe(begins);
    expect(await rowCounts()).toEqual(before);
  });

  it("selv et forsøk på å skrive i samme transaksjon avvises av databasen (READ ONLY gjelder app-rollen også)", async () => {
    const client = await db.appPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('jarvis.tenant_id', $1, true), set_config('jarvis.memory_spaces', 'personal', true)", [A.tenant]);
      await client.query("SET LOCAL transaction_read_only = on");
      await expect(client.query("UPDATE memory_items SET content = 'x' WHERE tenant_id = $1", [A.tenant])).rejects.toThrow(/read-only transaction/);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});

describe("sessionIdFromSource", () => {
  it("samtale-kilder bærer sesjonen som ref, memory.propose-kilder etter kolon; alt annet (dokument, manuell, ukjent form) er null - aldri gjettet", () => {
    expect(sessionIdFromSource("conversation", "sess-1")).toBe("sess-1");
    expect(sessionIdFromSource("tool", "memory.propose:sess-2")).toBe("sess-2");
    expect(sessionIdFromSource("tool", "memory.propose.owner:sess-3")).toBe("sess-3");
    expect(sessionIdFromSource("tool", "annet-verktoy:sess-4")).toBeNull();
    expect(sessionIdFromSource("document", "sess-5")).toBeNull();
    expect(sessionIdFromSource("manual", "sess-6")).toBeNull();
    expect(sessionIdFromSource("conversation", "")).toBeNull();
    expect(sessionIdFromSource(null, null)).toBeNull();
  });
});

describe("kildevakt: ingen filsystem- eller prosess-vei", () => {
  it("export-json.ts importerer hverken node:fs, child_process, net, http eller en annen skrive-vei, og skriver ingen fil", () => {
    const source = readFileSync(fileURLToPath(new URL("../../../modules/memory/src/export-json.ts", import.meta.url)), "utf8");
    const imports = [...source.matchAll(/^import .* from "([^"]+)"/gm)].map((m) => m[1]).sort();
    expect(imports).toEqual(["./spaces.ts", "@jarvis/contracts", "@jarvis/core", "pg"]);
    expect(source).not.toMatch(/\bwriteFile|\bcreateWriteStream|\bappendFile|\bmkdir\b|\bfetch\(|\bimport\(|\brequire\(/);
  });
});
