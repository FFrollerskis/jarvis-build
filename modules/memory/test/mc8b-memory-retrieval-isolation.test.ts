import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { IdentityContext, MemorySpace } from "@jarvis/contracts";
import { RetrievalGuard, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { LocalHashEmbedding, MemoryRetriever, MemoryWriter, RuleBasedExtractor, SummaryService, type SourceRef } from "@jarvis/memory";
import { superuserPool, violationRowCount, waitForViolationRows } from "../../core/test/support/mc8b-default-wiring.ts";

/**
 * WP-MC8b DA2 (memory): negativ org A/B-test for minne-retrieval + bevis for validering FØR retur.
 *
 *  1. ÆRLIG RLS: runtime-rollen (NOSUPERUSER/NOBYPASSRLS) - org A spør, begge retninger, over alle tre lag (fakta, episoder, sammendrag), fulltekst OG vektor, delte spaces,
 *     tom/identisk spørring, grense, «sist brukt»-telleren, kontekstblokken og feil/manglende tenant: A ser aldri B.
 *  2. ØDELAGT RLS (simulert): SAMME retriever kjørt på en SUPERUSER-pool (RLS omgått = feilkonfigurert rolle). Kontrollspørringen viser at B er synlig for rå SQL; retrieveren skal likevel kun
 *     returnere A, la B sine rader være urørt og skrive en revisjonsrad + logglinje UTEN innhold.
 *  3. SKRIPTET POOL: hvert ledd (fulltekst/vektor × fakta/episoder/sammendrag, relasjonsutvidelse, tidsversjoner, motstridsversjoner, profil, kommende) får en fremmed rad på kjent posisjon.
 */
const A = "tenant-iso-a";
const B = "tenant-iso-b";
const MARK = "kolibri42";
const TRUSTED: SourceRef = { kind: "manual", ref: "seed", trust: "internal" };
const CONVERSATION: SourceRef = { kind: "conversation", ref: "sess", trust: "trusted" };
const TOKEN: Record<string, string> = { [A]: "ALFAUNIK", [B]: "BETAUNIK" };

let stop: (() => Promise<void>) | undefined;
let port = 0;
let admin: pg.Pool;
let app: pg.Pool;
let embeddings: LocalHashEmbedding;
let writer: MemoryWriter;
let retriever: MemoryRetriever;
const owned: Record<string, Set<string>> = { [A]: new Set(), [B]: new Set() };
const itemIds: Record<string, string[]> = { [A]: [], [B]: [] };

function identity(tenant: string, space: MemorySpace = "personal", person = `person-${tenant}`): IdentityContext {
  return { person_id: person, tenant_id: tenant, memory_space_id: space, session_id: `sess-${tenant}`, device_id: `dev-${tenant}`, channel: "web", auth_strength: "active" };
}
const cand = (space: MemorySpace, subject: string, content: string) => ({ space, type: "semantic" as const, subject, content, confidence: 0.9 });

async function seedTenant(tenant: string, extraMatches: number): Promise<void> {
  const tok = TOKEN[tenant] as string;
  const personal = identity(tenant, "personal");
  const business = identity(tenant, "business");
  const health = identity(tenant, "health");
  const first = await writer.apply(personal, TRUSTED, cand("personal", `${tenant}.felles`, `Delt ${MARK} faktum ${tok} i personlig rom hos ${tenant}.`));
  itemIds[tenant]?.push(first.memory_item_id);
  for (let i = 0; i < extraMatches; i += 1) {
    const out = await writer.apply(personal, TRUSTED, cand("personal", `${tenant}.ekstra${i}`, `Ekstra ${MARK} ${MARK} ${MARK} treff nummer ${i} ${tok} hos ${tenant}.`));
    itemIds[tenant]?.push(out.memory_item_id);
  }
  const biz = await writer.apply(business, TRUSTED, cand("business", `${tenant}.forretning`, `Forretningsfaktum ${MARK} ${tok} bedriftsrom hos ${tenant}.`));
  itemIds[tenant]?.push(biz.memory_item_id);
  const hlth = await writer.apply(health, TRUSTED, cand("health", `${tenant}.helse`, `Helsenotat ${MARK} ${tok} strengt rom hos ${tenant}.`));
  itemIds[tenant]?.push(hlth.memory_item_id);
  await writer.ingestText(personal, CONVERSATION, `Jeg snakket i dag om ${MARK} og ${tok} for ${tenant} slik at episoden blir søkbar.`);
  await new SummaryService(app, { embeddings }).generateDaily(personal, "personal", new Date().toISOString().slice(0, 10));
}

beforeAll(async () => {
  const databaseDir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc8b-mem-"));
  const leased = await startLeasedEmbeddedPostgres(
    (port) => new EmbeddedPostgres({ databaseDir, user: "postgres", password: "test-superuser-pw", port, persistent: false }),
    { identity: { user: "postgres", password: "test-superuser-pw", database: "postgres" } }
  );
  stop = leased.stop;
  port = leased.port;
  await leased.postgres.createDatabase("jarvis_test");
  admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "test-superuser-pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_mc8b_rt LOGIN PASSWORD 'rt-pw' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_mc8b_rt");
  for (const t of [A, B]) {
    await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'person')", [t]);
    await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [`person-${t}`]);
    await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [`person-${t}`, t]);
    await admin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ($1, $2, $3, 'pc')", [`dev-${t}`, t, `person-${t}`]);
    await admin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id, status) VALUES ($1, $2, $3, 'web', $4, 'active')", [`sess-${t}`, t, `person-${t}`, `dev-${t}`]);
  }
  app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_mc8b_rt", password: "rt-pw" });
  app.on("error", () => undefined);
  embeddings = new LocalHashEmbedding();
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch() });
  writer = new MemoryWriter(app, embeddings, new RuleBasedExtractor(), policy);
  retriever = new MemoryRetriever(app, embeddings);
  await seedTenant(A, 2);
  await seedTenant(B, 6);
  for (const t of [A, B]) {
    for (const table of [["memory_items", "memory_item_id"], ["memory_episodes", "episode_id"], ["summaries", "summary_id"]] as const) {
      const rows = await admin.query(`SELECT ${table[1]} AS id FROM ${table[0]} WHERE tenant_id = $1`, [t]);
      for (const r of rows.rows as Array<{ id: string }>) owned[t]?.add(r.id);
    }
  }
}, 300_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

const DIRECTIONS: Array<[string, string]> = [[A, B], [B, A]];
const textOf = (results: Array<{ content: string; subject: string }>): string => results.map((r) => `${r.subject} ${r.content}`).join("\n");

describe("seed: begge tenanter har data i alle lag (kontroll mot et vakuøst bevis)", () => {
  it("A og B har fakta, episoder og sammendrag med vektorer, og delt søkeord", async () => {
    for (const t of [A, B]) {
      const counts = await admin.query(
        `SELECT (SELECT count(*) FROM memory_items WHERE tenant_id = $1)::int AS items, (SELECT count(*) FROM memory_episodes WHERE tenant_id = $1)::int AS episodes,
                (SELECT count(*) FROM summaries WHERE tenant_id = $1)::int AS summaries, (SELECT count(*) FROM memory_vectors WHERE tenant_id = $1)::int AS vectors`,
        [t]
      );
      const c = counts.rows[0] as { items: number; episodes: number; summaries: number; vectors: number };
      expect(c.items, t).toBeGreaterThanOrEqual(3);
      expect(c.episodes, t).toBeGreaterThanOrEqual(1);
      expect(c.summaries, t).toBeGreaterThanOrEqual(1);
      expect(c.vectors, t).toBeGreaterThanOrEqual(c.items + c.episodes);
    }
  });
});

describe("ÆRLIG RLS: org A ser aldri org B (begge retninger)", () => {
  it.each(DIRECTIONS)("%s -> data i %s: delt søkeord gir kun egne rader over alle lag, og aldri den andres unike ord", async (from, to) => {
    const results = await retriever.search(identity(from), { spaces: ["personal", "business"], query: MARK, limit: 50 });
    expect(results.length).toBeGreaterThan(0);
    const kinds = new Set(results.map((r) => r.kind));
    expect(kinds.has("item")).toBe(true);
    expect(kinds.has("episode")).toBe(true);
    expect(kinds.has("summary")).toBe(true);
    for (const r of results) expect(owned[from]?.has(r.memory_item_id), `${r.kind} ${r.memory_item_id}`).toBe(true);
    expect(textOf(results)).not.toContain(TOKEN[to] as string);
    expect(textOf(results)).not.toContain(to);
    expect(textOf(results)).toContain(TOKEN[from] as string);
  });

  it.each(DIRECTIONS)("%s -> %s: søk etter den ANDRES unike ord gir ingenting (FTS og vektor har kun treff i den andre tenanten)", async (from, to) => {
    for (const query of [TOKEN[to] as string, `${TOKEN[to]} ${to}`, `${to}.felles`]) {
      const results = await retriever.search(identity(from), { spaces: ["personal", "business"], query, limit: 20 });
      for (const r of results) expect(owned[from]?.has(r.memory_item_id)).toBe(true);
      expect(textOf(results), query).not.toContain(TOKEN[to] as string);
    }
  });

  it.each(DIRECTIONS)("%s: delt memory space er likevel tenant-avgrenset, og et annet space i samme tenant er usynlig", async (from, to) => {
    const biz = await retriever.search(identity(from, "business"), { spaces: ["business"], query: MARK, limit: 50 });
    expect(biz.length).toBeGreaterThan(0);
    expect(new Set(biz.map((r) => r.space))).toEqual(new Set(["business"]));
    for (const r of biz) expect(owned[from]?.has(r.memory_item_id)).toBe(true);
    expect(textOf(biz)).not.toContain(TOKEN[to] as string);
    const health = await retriever.search(identity(from, "health"), { spaces: ["health"], query: MARK, limit: 50 });
    expect(new Set(health.map((r) => r.space))).toEqual(new Set(["health"]));
    expect(textOf(health)).toContain(`Helsenotat`);
    expect(textOf(health)).not.toContain(TOKEN[to] as string);
    expect(textOf(health)).not.toContain("Forretningsfaktum");
  });

  it.each(DIRECTIONS)("%s: grense og telling lekker ikke (B har flere treff, men A får nøyaktig sine egne og ikke flere)", async (from, to) => {
    const all = await retriever.search(identity(from), { spaces: ["personal"], query: MARK, limit: 50, kinds: ["item"] });
    const ownCount = itemIds[from]?.length ?? 0;
    expect(all.length).toBeGreaterThan(0);
    expect(all.length).toBeLessThanOrEqual(ownCount);
    const limited = await retriever.search(identity(from), { spaces: ["personal"], query: MARK, limit: 2, kinds: ["item"] });
    expect(limited.length).toBeLessThanOrEqual(2 + 3);
    for (const r of [...all, ...limited]) expect(owned[from]?.has(r.memory_item_id)).toBe(true);
    void to;
  });

  it.each(DIRECTIONS)("%s: tom, mellomroms-, identisk og symbol-spørring gir aldri den andres rader", async (from, to) => {
    for (const query of ["", "   ", "???", MARK, MARK.toUpperCase(), "kolibri42 kolibri42 kolibri42"]) {
      const results = await retriever.search(identity(from), { spaces: ["personal"], query, limit: 50 });
      for (const r of results) expect(owned[from]?.has(r.memory_item_id), JSON.stringify(query)).toBe(true);
      expect(textOf(results)).not.toContain(TOKEN[to] as string);
    }
  });

  it.each(DIRECTIONS)("%s: kontekstblokken til modellen (contextFor/contextWithMeta) har aldri den andres innhold", async (from, to) => {
    const text = await retriever.contextFor(identity(from), `fortell om ${MARK}`);
    expect(text).toContain(TOKEN[from] as string);
    expect(text).not.toContain(TOKEN[to] as string);
    const meta = await retriever.contextWithMeta(identity(from, "health"), `hva vet du om ${MARK}`);
    expect(meta.text).not.toContain(TOKEN[to] as string);
    expect(meta.spaces.every((s) => s === "health")).toBe(true);
  });

  it("feil eller manglende tenant-kontekst gir tomt svar (ukjent tenant, tom tenant, tenant med mellomrom/store bokstaver)", async () => {
    for (const tenant of ["tenant-iso-zzz", "", ` ${A}`, A.toUpperCase(), `${A} `]) {
      const results = await retriever.search(identity(tenant), { spaces: ["personal"], query: MARK, limit: 50 });
      expect(results, JSON.stringify(tenant)).toEqual([]);
    }
  });

  it("A sin retrieval endrer aldri B sine rader (sist brukt/teller på fremmed rad urørt)", async () => {
    const before = await admin.query("SELECT memory_item_id, access_count, last_accessed_at FROM memory_items WHERE tenant_id = $1 ORDER BY memory_item_id", [B]);
    await retriever.search(identity(A), { spaces: ["personal", "business"], query: MARK, limit: 50 });
    await retriever.search(identity(A), { spaces: ["personal"], query: TOKEN[B] as string });
    const after = await admin.query("SELECT memory_item_id, access_count, last_accessed_at FROM memory_items WHERE tenant_id = $1 ORDER BY memory_item_id", [B]);
    expect(after.rows).toEqual(before.rows);
  });
});

describe("STANDARDKOBLING (F1): tjenesten bygget UTEN guard-valg på en superuser-pool skriver selv revisjonsraden", () => {
  it.each(DIRECTIONS)("%s -> %s: MemoryRetriever(pool, embeddings) uten options droppes den fremmede raden og revisjonsraden havner i FORESPURT tenants strøm", async (from, to) => {
    const pool = superuserPool(port, "jarvis_test", "postgres", "test-superuser-pw");
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const retr = new MemoryRetriever(pool, embeddings); // ingen `guard`: slik main.ts/worker-main.ts bygger den
      const before = await violationRowCount(admin, from);
      const beforeForeign = await violationRowCount(admin, to);
      const results = await retr.search(identity(from), { spaces: ["personal", "business"], query: MARK, limit: 50 });
      expect(results.length).toBeGreaterThan(0);
      for (const r of results) expect(owned[from]?.has(r.memory_item_id), r.memory_item_id).toBe(true);
      expect(textOf(results)).not.toContain(TOKEN[to] as string);
      const rows = await waitForViolationRows(admin, from, before);
      expect(rows.length).toBe(1); // ÉN revisjonsrad for ÉTT søk (F2: samlet per kall, også når flere ledd bryter)
      for (const row of rows) {
        expect(row.decision).toBe("DENY");
        expect(String(row.payload["entry"])).toMatch(/^memory:MemoryRetriever\./);
      }
      expect(await violationRowCount(admin, to)).toBe(beforeForeign); // aldri i den fremmede tenantens strøm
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
  async function bypassRetriever(): Promise<{ retr: MemoryRetriever; guard: RetrievalGuard; pool: pg.Pool }> {
    const pool = new pg.Pool({ host: "127.0.0.1", port, database: "jarvis_test", user: "postgres", password: "test-superuser-pw" });
    pool.on("error", () => undefined);
    const guard = RetrievalGuard.forPool(pool);
    return { retr: new MemoryRetriever(pool, embeddings, { guard }), guard, pool };
  }

  it("KONTROLL (ikke vakuøst): på superuser-poolen ser rå SQL med jarvis.tenant_id = A også B sine rader", async () => {
    const { pool } = await bypassRetriever();
    try {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('jarvis.tenant_id', $1, true), set_config('jarvis.memory_spaces', 'personal', true)", [A]);
        const visible = (await client.query("SELECT count(DISTINCT tenant_id)::int AS n FROM memory_items")).rows[0] as { n: number };
        expect(visible.n).toBe(2); // RLS er faktisk omgått: begge tenantene er synlige
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
    } finally {
      await pool.end();
    }
  });

  it.each(DIRECTIONS)("%s -> %s: retrieveren returnerer kun egne rader (fremmede fjernes FØR rangering), rører ikke fremmede rader og skriver revisjon + logg uten innhold", async (from, to) => {
    const { retr, guard, pool } = await bypassRetriever();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const before = await admin.query("SELECT memory_item_id, access_count FROM memory_items WHERE tenant_id = $1 ORDER BY memory_item_id", [to]);
      const auditBefore = (await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE type = 'retrieval_isolation_violation' AND tenant_id = $1", [from])).rows[0] as { n: number };
      const results = await retr.search(identity(from), { spaces: ["personal", "business"], query: MARK, limit: 50 });
      await guard.drain();
      expect(results.length).toBeGreaterThan(0);
      for (const r of results) expect(owned[from]?.has(r.memory_item_id), r.memory_item_id).toBe(true);
      expect(textOf(results)).not.toContain(TOKEN[to] as string);
      expect(guard.violations).toBeGreaterThan(0);
      const after = await admin.query("SELECT memory_item_id, access_count FROM memory_items WHERE tenant_id = $1 ORDER BY memory_item_id", [to]);
      expect(after.rows).toEqual(before.rows);
      const audit = await admin.query("SELECT tenant_id, person_id, decision, reason, payload FROM audit_events WHERE type = 'retrieval_isolation_violation' AND tenant_id = $1 ORDER BY audit_id DESC", [from]);
      expect(audit.rows.length).toBeGreaterThan(auditBefore.n);
      const row = audit.rows[0] as { tenant_id: string; person_id: string; decision: string; reason: string; payload: Record<string, unknown> };
      expect(row.decision).toBe("DENY");
      // F11 (B-L6, G19): revisjonsraden bærer den FORESPURTE personen (aldri en verdi fra den fremmede raden).
      expect(row.person_id).toBe(`person-${from}`);
      // F11 (B-L6, G14): nyttelasten er en oppsummering; ingen rå `violations`-liste med radreferanser.
      expect(Object.keys(row.payload)).not.toContain("violations");
      expect(JSON.stringify(row.payload)).not.toContain(to);
      expect(row.payload["entry"]).toBe("memory:MemoryRetriever.search");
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

  it("F11: fremmede rader (høyere rangert) fortrenger ikke egne rader innenfor `limit`: fjernes FØR avgrensningen, ikke i sluttkontrollen", async () => {
    const { retr, guard, pool } = await bypassRetriever();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      // A har tre personlige treff; B har seks med høyere treffvekt. Med limit = 3 må ALLE tre egne rader komme tilbake.
      const results = await retr.search(identity(A, "personal"), { spaces: ["personal"], query: MARK, limit: 3 });
      await guard.drain();
      expect(guard.violations).toBeGreaterThan(0); // de fremmede radene var faktisk i kandidatsettet
      const own = results.filter((r) => owned[A]?.has(r.memory_item_id));
      expect(own.length).toBe(results.length);
      expect(results.length).toBe(3);
    } finally {
      vi.restoreAllMocks();
      await pool.end();
    }
  });

  it("space-avgrensningen holdes også uten RLS: et business-spørsmål får aldri personal- eller health-rader", async () => {
    const { retr, guard, pool } = await bypassRetriever();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const results = await retr.search(identity(A, "business"), { spaces: ["business"], query: MARK, limit: 50 });
      await guard.drain();
      expect(results.length).toBeGreaterThan(0);
      expect(new Set(results.map((r) => r.space))).toEqual(new Set(["business"]));
      for (const r of results) expect(owned[A]?.has(r.memory_item_id)).toBe(true);
    } finally {
      vi.restoreAllMocks();
      await pool.end();
    }
  });

  it("kontekstblokken (contextWithMeta: profil, kommende, sensitivitet) er også ren uten RLS", async () => {
    const { retr, guard, pool } = await bypassRetriever();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const meta = await retr.contextWithMeta(identity(A), `hva vet du om ${MARK}`);
      await guard.drain();
      expect(meta.text).toContain(TOKEN[A] as string);
      expect(meta.text).not.toContain(TOKEN[B] as string);
    } finally {
      vi.restoreAllMocks();
      await pool.end();
    }
  });

  it("tom tenant på superuser-poolen: alt avvises (scope_invalid), ingenting returneres", async () => {
    const { retr, guard, pool } = await bypassRetriever();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const results = await retr.search(identity(""), { spaces: ["personal"], query: MARK, limit: 50 });
      await guard.drain();
      expect(results).toEqual([]);
      expect(guard.violations).toBeGreaterThan(0);
    } finally {
      vi.restoreAllMocks();
      await pool.end();
    }
  });
});
