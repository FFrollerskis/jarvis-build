import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MemorySpaceSchema, type IdentityContext, type MemorySpace } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { markIsolationFixtureDatabase, startLeasedEmbeddedPostgres, stripForIsolation } from "@jarvis/core/testing";
import { FilesystemKnowledgeSource, KnowledgeSyncService } from "@jarvis/knowledge";
import { LocalHashEmbedding, MemoryWriter, type ExtractionAdapter, type MemoryCandidate } from "@jarvis/memory";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { ErasureService } from "../src/erasure-service.ts";
import { planScope } from "../src/plan.ts";
import type { ErasureScope } from "../src/scope.ts";
// Relative import of the neighbour's source (same precedent as the digital-twin erasure test): no new package dependency only for a test.
import { HealthService } from "../../health/src/service.ts";

/**
 * Sletting skal omfatte ALLE rom, også rom tenanten ikke har en `memory_spaces`-rad for (ingen romskopet tabell har fremmednøkkel dit, og en tenant får normalt bare rad for noen av rommene). To bevis:
 *  A. Generisk sveip over hver tabell i per-rom-planen: de samme radene seedes i en tenant der alle rom har rad, i en der bare `personal` har det og i en uten rad i det hele tatt. Forhåndsvisning, kvittering og
 *     det som står igjen må være likt i alle tre. Radene lages fra katalogen i en kortlivet fixture-database uten CHECK/FK og brukertriggere (RLS, policyer og GRANT er uberørt).
 *  B. Det samme mot det ekte skjemaet og de ekte skriverne, for en tenant med bare `personal`-raden.
 */
const ROOMS: readonly MemorySpace[] = MemorySpaceSchema.options;
/** Utenfor-rommene først, så en rad med nøkkel uten rom (`ON CONFLICT DO NOTHING`) havner i et rom uten rad. */
const SEED_ORDER: readonly MemorySpace[] = ["shared", "health", "home", "guest", "project", "business", "personal"];
const P = "person-s24-p";
const Q = "person-s24-q";
const PERSONS = [P, Q] as const;
const BYSTANDER = "s24-bystander";
const FAMILIES = ["ten", "per", "kdo", "kso"] as const;
type Family = (typeof FAMILIES)[number];
/** all = alle rom har rad, part = bare `personal`, none = ingen rad. */
const SHAPES = ["all", "part", "none"] as const;
type Shape = (typeof SHAPES)[number];
const tenantOf = (family: Family, shape: Shape): string => `s24-${family}-${shape}`;
const listedOf = (shape: Shape | "bystander"): readonly MemorySpace[] => (shape === "part" ? ["personal"] : shape === "none" ? [] : ROOMS);
const KNOWLEDGE_TABLES = ["knowledge_documents", "knowledge_embeddings", "knowledge_links", "knowledge_entities", "claim_evidence", "claim_verifications", "knowledge_sync_state"];

interface Column {
  tbl: string;
  col: string;
  type: string;
  notnull: boolean;
  hasdef: boolean;
  identity: boolean;
  generated: boolean;
  volatile: boolean;
}
interface Variant {
  tenant: string;
  room: MemorySpace;
  person: string;
  n: number;
}

let stop: (() => Promise<void>) | undefined;
let sweepAdmin: pg.Pool;
let sweepApp: pg.Pool;
let realAdmin: pg.Pool;
let realApp: pg.Pool;
const columns = new Map<string, Map<string, Column>>();
const foreignKeys = new Map<string, { parent: string; column: string }>();
const roomColumn = new Map<string, string>();
/** Tabellene per-rom-planen går gjennom (det memory_space-omfanget sletter). */
let planned: string[] = [];
const embeddings = new LocalHashEmbedding();
const policy = (owner: string, tenants: string[]): PolicyGateway =>
  new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), authority: { owner_person_id: owner, owner_tenants: tenants } });
const identityOf = (tenant: string, person: string, session = "sess-s24", space: MemorySpace = "personal"): IdentityContext => ({
  person_id: person, tenant_id: tenant, memory_space_id: space, session_id: session, device_id: "jarvis-core", channel: "api", auth_strength: "active"
});

/** Verdien en kolonne får i en variant: eier/rom/person, koblinger som følger fremmednøklene (så delspørringene i planen treffer), ellers et fyll etter typen. Lik i alle tenanter bortsett fra tenant-id-en. */
function valueOf(tbl: string, column: Column, v: Variant, depth = 0): unknown {
  const name = column.col;
  const ref = (parent: string, parentColumn: string): unknown => valueOf(parent, columns.get(parent)!.get(parentColumn)!, v, depth + 1);
  if (name === "tenant_id") return v.tenant;
  if (name === roomColumn.get(tbl)) return v.room;
  if (/(^|_)person_id$/.test(name) || name === "created_by") return v.person;
  if (name === "source_id") return `src-${v.tenant}-${v.room}-${v.person}`;
  if (name === "session_id") return `ses-${v.tenant}-${v.room}-${v.person}`;
  if (name === "source_type") return "stype";
  if (name === "source_instance_id") return "sinst";
  if (tbl === "memory_vectors" && name === "ref_kind") return "item";
  if (tbl === "memory_vectors" && name === "ref_id") return ref("memory_items", "memory_item_id");
  if (name === "evidence_item_ids" || name === "source_item_ids") return [ref("memory_items", "memory_item_id")];
  if (tbl === "claim_evidence" && name === "knowledge_document_id") return ref("knowledge_documents", "knowledge_document_id");
  const fk = foreignKeys.get(`${tbl}.${name}`);
  if (fk !== undefined && fk.parent !== tbl && depth < 5) return ref(fk.parent, fk.column);
  const type = column.type;
  if (type.endsWith("[]")) return [];
  if (type === "text" || type.startsWith("character")) {
    const text = `v-${v.tenant}-${tbl}-${name}-${v.n}`;
    const length = /\((\d+)\)/.exec(type);
    return length ? text.slice(-Number(length[1])) : text;
  }
  if (type === "integer" || type === "bigint" || type === "smallint") return v.n;
  if (type.startsWith("numeric") || type === "double precision" || type === "real") return 0;
  if (type === "boolean") return false;
  if (type === "jsonb" || type === "json") return "{}";
  if (type.startsWith("timestamp")) return "2026-01-01T00:00:00Z";
  if (type === "date") return "2026-01-01";
  if (type === "uuid") {
    const h = createHash("sha1").update(`${v.tenant}|${tbl}|${name}|${v.n}`).digest("hex");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
  }
  if (type === "bytea") return Buffer.from("00", "hex");
  throw new Error(`no filler for ${tbl}.${name} (${type})`);
}

/** Kolonnene raden må ha (eier/rom/person/koblinger og NOT NULL uten standardverdi); resten står til standardverdiene. */
function seededColumns(tbl: string): Column[] {
  return [...columns.get(tbl)!.values()].filter((c) => {
    if (c.generated || c.identity) return false;
    const fk = foreignKeys.get(`${tbl}.${c.col}`);
    return (
      c.col === "tenant_id" || c.col === roomColumn.get(tbl) || /(^|_)person_id$/.test(c.col) || (fk !== undefined && fk.parent !== tbl) ||
      ["created_by", "source_id", "session_id", "source_type", "source_instance_id", "ref_kind", "ref_id", "evidence_item_ids", "source_item_ids"].includes(c.col) ||
      (tbl === "claim_evidence" && c.col === "knowledge_document_id") || (c.notnull && !c.hasdef)
    );
  });
}

const variantsOf = (tenant: string): Variant[] =>
  SEED_ORDER.flatMap((room, roomIndex) => PERSONS.map((person, personIndex) => ({ tenant, room, person, n: roomIndex * PERSONS.length + personIndex + 1 })));

async function seedTenant(tenant: string, shape: Shape | "bystander", tables: readonly string[]): Promise<void> {
  await sweepAdmin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'person')", [tenant]);
  for (const person of PERSONS) await sweepAdmin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [person, tenant]);
  for (const space of listedOf(shape)) {
    await sweepAdmin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3)", [`ms-${tenant}-${space}`, tenant, space]);
  }
  for (const tbl of tables) {
    const cols = seededColumns(tbl);
    const rows = variantsOf(tenant).map((v) => cols.map((c) => valueOf(tbl, c, v)));
    const values = rows.flat();
    const tuples = rows.map((row, r) => `(${row.map((_, i) => `$${r * cols.length + i + 1}`).join(", ")})`);
    await sweepAdmin.query(`INSERT INTO ${tbl} (${cols.map((c) => `"${c.col}"`).join(", ")}) VALUES ${tuples.join(", ")} ON CONFLICT DO NOTHING`, values);
  }
}

/** Radene tenanten har i `tables`, uten tidsstempler og kolonner databasen selv regner ut (sekvenser, transaksjons-id-er, avledede søkevektorer) og med tenant-id-en normalisert, så tre tenanter kan sammenlignes rad for rad. */
async function snapshot(admin: pg.Pool, tenant: string, tables: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const tbl of tables) {
    const unstable = new Set([...columns.get(tbl)!.values()].filter((c) => c.identity || c.volatile || c.generated).map((c) => c.col));
    const { rows } = await admin.query<{ row: Record<string, unknown> }>(`SELECT to_jsonb(t) AS row FROM ${tbl} t WHERE t.tenant_id = $1`, [tenant]);
    for (const { row } of rows) {
      const kept = Object.fromEntries(Object.entries(row).filter(([k]) => !unstable.has(k) && !/_at$|^valid_to$/.test(k)));
      out.push(`${tbl} ${JSON.stringify(kept).replaceAll(tenant, "T").replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "U")}`);
    }
  }
  return out.sort();
}

async function count(admin: pg.Pool, sql: string, params: unknown[]): Promise<number> {
  return (await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, params)).rows[0]!.n;
}

/** Tellingene uten nullene (en tabell uten treff skal ikke gjøre to planer ulike). */
const nonZero = (counts: Record<string, number>): Record<string, number> => Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0).sort(([a], [b]) => a.localeCompare(b)));

/** Alle `jarvis.memory_spaces`-kontekstene planen setter for et omfang (tellemodus, rulles tilbake). */
async function contextsOf(scope: ErasureScope): Promise<string[][]> {
  const client = await sweepApp.connect();
  const seen: string[][] = [];
  const spy = new Proxy(client, {
    get(target, property) {
      if (property !== "query") return Reflect.get(target, property) as unknown;
      return (sql: string, values?: unknown[]) => {
        if (sql.includes("'jarvis.memory_spaces'")) seen.push(String(values?.at(-1)).split(","));
        return target.query(sql, values);
      };
    }
  });
  try {
    await client.query("BEGIN");
    await planScope(spy, "count", scope);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
  return seen;
}

/** Forhåndsvis og utfør omfanget for hver av de tre tenantene. */
async function run(family: Family, scopeOf: (tenant: string) => ErasureScope): Promise<Record<Shape, { preview: Record<string, number>; executed: Record<string, number> }>> {
  const service = new ErasureService(sweepApp, policy(P, SHAPES.map((s) => tenantOf(family, s))), embeddings);
  const out = {} as Record<Shape, { preview: Record<string, number>; executed: Record<string, number> }>;
  for (const shape of SHAPES) {
    const tenant = tenantOf(family, shape);
    const scope = scopeOf(tenant);
    const preview = (await service.previewErasure(scope)).affected;
    const result = await service.executeErasure({ scope, requestId: `req-s24-${randomUUID()}`, identity: identityOf(tenant, P), expectedCounts: preview });
    expect(result.error, `${family}/${shape}`).toBeUndefined();
    expect(result.status, `${family}/${shape}`).toBe("completed");
    out[shape] = { preview: nonZero(preview), executed: nonZero(result.record_counts) };
  }
  return out;
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix24-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  stop = leased.stop;
  const connection = { host: "127.0.0.1", port: leased.port, user: "postgres", password: "pw" };
  await leased.postgres.createDatabase("jarvis_tpl");
  const template = new pg.Pool({ ...connection, database: "jarvis_tpl" });
  await runMigrations(template);
  await template.query("CREATE ROLE jarvis_s24 LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await template.query("GRANT jarvis_app TO jarvis_s24");
  await template.end();
  const maintenance = new pg.Client({ ...connection, database: "postgres" });
  await maintenance.connect();
  await maintenance.query("CREATE DATABASE jarvis_sweep TEMPLATE jarvis_tpl");
  await maintenance.query("CREATE DATABASE jarvis_real TEMPLATE jarvis_tpl");
  await maintenance.end();
  sweepAdmin = new pg.Pool({ ...connection, database: "jarvis_sweep" });
  realAdmin = new pg.Pool({ ...connection, database: "jarvis_real" });
  sweepApp = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_sweep", user: "jarvis_s24", password: "pw2" });
  realApp = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_real", user: "jarvis_s24", password: "pw2" });
  for (const pool of [sweepAdmin, realAdmin, sweepApp, realApp]) pool.on("error", () => undefined);

  const catalog = await sweepAdmin.query<Column>(
    `SELECT c.relname AS tbl, a.attname AS col, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS notnull, a.atthasdef AS hasdef, (a.attidentity <> '') AS identity, (a.attgenerated <> '') AS generated,
            coalesce(pg_get_expr(d.adbin, d.adrelid) ~ 'nextval|txid|xact|random\\(|clock_timestamp|now\\(|CURRENT_', false) AS volatile
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped ORDER BY c.relname, a.attnum`
  );
  for (const c of catalog.rows) {
    if (!columns.has(c.tbl)) columns.set(c.tbl, new Map());
    columns.get(c.tbl)!.set(c.col, c);
  }
  const keys = await sweepAdmin.query<{ child: string; parent: string; child_cols: string[]; parent_cols: string[] }>(
    `SELECT child.relname AS child, parent.relname AS parent,
            ARRAY(SELECT a.attname::text FROM unnest(k.conkey) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.attnum ORDER BY u.ord) AS child_cols,
            ARRAY(SELECT a.attname::text FROM unnest(k.confkey) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = u.attnum ORDER BY u.ord) AS parent_cols
       FROM pg_constraint k JOIN pg_class child ON child.oid = k.conrelid JOIN pg_class parent ON parent.oid = k.confrelid JOIN pg_namespace n ON n.oid = child.relnamespace
      WHERE k.contype = 'f' AND n.nspname = 'public'`
  );
  for (const k of keys.rows) k.child_cols.forEach((col, i) => foreignKeys.set(`${k.child}.${col}`, { parent: k.parent, column: k.parent_cols[i]! }));
  const policies = await sweepAdmin.query<{ tablename: string; expr: string }>("SELECT tablename, coalesce(qual, '') || ' ' || coalesce(with_check, '') AS expr FROM pg_policies WHERE schemaname = 'public'");
  for (const p of policies.rows) {
    const m = /\b([a-z_]+) = ANY \(string_to_array\(current_setting\('jarvis\.memory_spaces'/.exec(p.expr);
    if (m) roomColumn.set(p.tablename, m[1]!);
  }
  const perRoom = new ErasureService(sweepApp, policy(P, []), embeddings);
  planned = Object.keys((await perRoom.previewErasure({ type: "memory_space", tenant_id: "s24-unused", memory_space_id: "personal" })).affected).filter((t) => columns.has(t)).sort();

  await markIsolationFixtureDatabase(sweepAdmin);
  await stripForIsolation(sweepAdmin);
  for (const person of PERSONS) await sweepAdmin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
  for (const family of FAMILIES) {
    const tables = family === "ten" || family === "per" ? planned : KNOWLEDGE_TABLES;
    for (const shape of SHAPES) await seedTenant(tenantOf(family, shape), shape, tables);
  }
  await seedTenant(BYSTANDER, "bystander", planned);
}, 600_000);

afterAll(async () => {
  for (const pool of [sweepApp, realApp, sweepAdmin, realAdmin]) await pool?.end();
  await stop?.();
}, 120_000);

describe("A: hver tabell i per-rom-planen, alle omfang som går på tvers av rom", () => {
  let bystanderBefore: string[] = [];

  it("sveipet er ikke tomt: per-rom-planen dekker mange tabeller, og hver har en rad i et rom uten `memory_spaces`-rad", async () => {
    expect(planned.length).toBeGreaterThan(100);
    for (const tbl of planned) {
      expect(roomColumn.has(tbl), `${tbl} mangler romvakt`).toBe(true);
      const room = roomColumn.get(tbl)!;
      expect(await count(sweepAdmin, `${tbl} WHERE tenant_id = $1`, [tenantOf("ten", "none")]), `${tbl}: ingen rad`).toBeGreaterThan(0);
      expect(await count(sweepAdmin, `${tbl} WHERE tenant_id = $1 AND ${room} <> 'personal'`, [tenantOf("ten", "part")]), `${tbl}: ingen rad utenfor de opplistede rommene`).toBeGreaterThan(0);
    }
    bystanderBefore = await snapshot(sweepAdmin, BYSTANDER, planned);
    expect(bystanderBefore.length).toBeGreaterThan(1000);
  });

  it("konteksten: rom uten rad settes ett om gangen, `health` aldri sammen med andre rom", async () => {
    for (const shape of SHAPES) {
      const tenant = tenantOf("per", shape);
      const unlisted = ROOMS.filter((r) => !listedOf(shape).includes(r));
      for (const scope of [{ type: "tenant", tenant_id: tenant }, { type: "person", tenant_id: tenant, person_id: P }] as const) {
        const contexts = await contextsOf(scope);
        for (const context of contexts) if (context.includes("health")) expect(context, `${scope.type}/${shape}`).toEqual(["health"]);
        for (const context of contexts) if (context.length > 1) expect(context.filter((r) => unlisted.includes(r as MemorySpace)), `${scope.type}/${shape}: rom uten rad i en felles kontekst`).toEqual([]);
        for (const room of unlisted) expect(contexts.some((c) => c.length === 1 && c[0] === room), `${scope.type}/${shape}: ${room} mangler egen kontekst`).toBe(true);
        if (scope.type === "tenant") for (const context of contexts) expect(context).toHaveLength(1);
      }
    }
  });

  it("tenant: lik forhåndsvisning og kvittering uansett hvilke rom som har rad, og alt i planen er borte etterpå", async () => {
    const results = await run("ten", (tenant) => ({ type: "tenant", tenant_id: tenant }));
    for (const shape of SHAPES) expect(results[shape].executed, shape).toEqual(results[shape].preview);
    expect(results.part.preview).toEqual(results.all.preview);
    expect(results.none.preview).toEqual(results.all.preview);
    for (const tbl of planned) expect(results.none.preview[tbl] ?? 0, tbl).toBeGreaterThan(0);
    for (const shape of SHAPES) expect(await snapshot(sweepAdmin, tenantOf("ten", shape), planned), shape).toEqual([]);
  });

  it("person: lik forhåndsvisning, kvittering og rest uansett hvilke rom som har rad; den andre personens rader og virksomhetens beholdes", async () => {
    const results = await run("per", (tenant) => ({ type: "person", tenant_id: tenant, person_id: P }));
    for (const shape of SHAPES) expect(results[shape].executed, shape).toEqual(results[shape].preview);
    expect(results.part.preview).toEqual(results.all.preview);
    expect(results.none.preview).toEqual(results.all.preview);
    const rest = await snapshot(sweepAdmin, tenantOf("per", "all"), planned);
    for (const shape of ["part", "none"] as const) expect(await snapshot(sweepAdmin, tenantOf("per", shape), planned), shape).toEqual(rest);
    // Absolutte kontroller (to like feil ville ellers passert): egne rader i rom uten rad er borte, den andres står, og virksomhetens styringsrader beholdes.
    const none = tenantOf("per", "none");
    for (const [tbl, column] of [["memory_items", "owner_person_id"], ["context_observations", "person_id"], ["health_metric_observations", "person_id"], ["vision_rooms", "person_id"], ["family_members", "person_id"], ["experts", "owner_person_id"], ["outcome_ledger_experiments", "actor_person_id"]]) {
      expect(await count(sweepAdmin, `${tbl} WHERE tenant_id = $1 AND ${column} = $2`, [none, P]), tbl).toBe(0);
      expect(await count(sweepAdmin, `${tbl} WHERE tenant_id = $1 AND ${column} = $2`, [none, Q]), `${tbl} (den andre)`).toBeGreaterThan(0);
    }
    for (const tbl of ["goals", "commitment_items"]) {
      const room = roomColumn.get(tbl)!;
      expect(await count(sweepAdmin, `${tbl} WHERE tenant_id = $1 AND owner_person_id = $2 AND ${room} NOT IN ('business', 'project')`, [none, P]), tbl).toBe(0);
      expect(await count(sweepAdmin, `${tbl} WHERE tenant_id = $1 AND owner_person_id = $2 AND ${room} IN ('business', 'project')`, [none, P]), `${tbl} (virksomheten)`).toBeGreaterThan(0);
    }
  });

  it("knowledge_document og knowledge_source: dokumenter i rom uten rad telles, slettes og får slettefingeravtrykk", async () => {
    const home = (tenant: string): Variant => variantsOf(tenant).find((v) => v.room === "home" && v.person === P)!;
    const documentOf = (tenant: string): string => valueOf("knowledge_documents", columns.get("knowledge_documents")!.get("knowledge_document_id")!, home(tenant)) as string;
    const single = await run("kdo", (tenant) => ({ type: "knowledge_document", tenant_id: tenant, knowledge_document_id: documentOf(tenant) }));
    for (const shape of SHAPES) {
      expect(single[shape].executed, shape).toEqual(single[shape].preview);
      expect(single[shape].preview, shape).toEqual(single.all.preview);
      expect(await count(sweepAdmin, "knowledge_documents WHERE tenant_id = $1 AND knowledge_document_id = $2", [tenantOf("kdo", shape), documentOf(tenantOf("kdo", shape))])).toBe(0);
      expect(await count(sweepAdmin, "erasure_fingerprints WHERE tenant_id = $1", [tenantOf("kdo", shape)]), shape).toBe(1);
    }
    expect(single.none.preview["knowledge_documents"]).toBe(1);
    const documents = await count(sweepAdmin, "knowledge_documents WHERE tenant_id = $1", [tenantOf("kso", "all")]);
    expect(documents).toBeGreaterThanOrEqual(ROOMS.length);
    const source = await run("kso", (tenant) => ({ type: "knowledge_source", tenant_id: tenant, source_type: "stype", source_instance_id: "sinst" }));
    for (const shape of SHAPES) {
      expect(source[shape].executed, shape).toEqual(source[shape].preview);
      expect(source[shape].preview, shape).toEqual(source.all.preview);
      expect(await count(sweepAdmin, "knowledge_documents WHERE tenant_id = $1", [tenantOf("kso", shape)]), shape).toBe(0);
      expect(await count(sweepAdmin, "erasure_fingerprints WHERE tenant_id = $1", [tenantOf("kso", shape)]), shape).toBe(documents);
    }
    expect(source.none.preview["knowledge_documents"]).toBe(documents);
  });

  it("memory_space (kontroll): ett rom uten rad tømmes, de andre rommene står", async () => {
    const tenant = BYSTANDER;
    await sweepAdmin.query("DELETE FROM memory_spaces WHERE tenant_id = $1 AND space = 'home'", [tenant]);
    const before = await snapshot(sweepAdmin, tenant, planned);
    const service = new ErasureService(sweepApp, policy(P, [tenant]), embeddings);
    const scope = { type: "memory_space" as const, tenant_id: tenant, memory_space_id: "home" as const };
    const preview = (await service.previewErasure(scope)).affected;
    expect(Object.values(preview).reduce((a, b) => a + b, 0)).toBeGreaterThan(100);
    const result = await service.executeErasure({ scope, requestId: `req-s24-${randomUUID()}`, identity: identityOf(tenant, P), expectedCounts: preview });
    expect(result.status).toBe("completed");
    for (const tbl of planned) expect(await count(sweepAdmin, `${tbl} WHERE tenant_id = $1 AND ${roomColumn.get(tbl)} = 'home'`, [tenant]), tbl).toBe(0);
    const kept = await snapshot(sweepAdmin, tenant, planned);
    expect(kept.length).toBeGreaterThan(before.length / 2);
  });

  it("den utenforstående tenanten er urørt av de andre omfangene (bare hennes eget memory_space-omfang tok `home`)", async () => {
    const after = await snapshot(sweepAdmin, BYSTANDER, planned);
    expect(after).toEqual(bystanderBefore.filter((row) => !/"(memory_space_id|space)":"home"/.test(row)));
  });
});

describe("B: ekte skjema og ekte skrivere for en tenant med bare `personal`-raden", () => {
  const OWNER = "person-s24-owner";
  const OTHER = "person-s24-other";
  const tenants = ["s24-real-person", "s24-real-tenant", "s24-real-other"] as const;
  const FACTS = new Map<string, Array<Omit<MemoryCandidate, "space">>>();
  const extractor: ExtractionAdapter = { async extract(text, who) { return (FACTS.get(text) ?? []).map((c) => ({ ...c, space: who.memory_space_id as MemorySpace })); } };

  async function say(tenant: string, person: string, space: MemorySpace, text: string, subject: string, entity: string): Promise<void> {
    FACTS.set(text, [{ type: "relation", subject, content: text, confidence: 0.9, entities: [{ kind: "organisasjon", name: entity }] }]);
    const writer = new MemoryWriter(realApp, embeddings, extractor, policy(OWNER, [...tenants]));
    await writer.ingestText(identityOf(tenant, person, `ses-${tenant}-${person}`, space), { kind: "conversation", ref: `ses-${tenant}-${person}`, trust: "internal" }, text);
  }

  async function document(tenant: string, space: MemorySpace, content: string): Promise<{ id: string; instance: string }> {
    const root = await mkdtemp(join(tmpdir(), "jarvis-s24-fs-"));
    await writeFile(join(root, `${space}.md`), content);
    const instance = `fs:s24-${randomUUID()}`;
    const report = await new KnowledgeSyncService(realApp, embeddings).sync(identityOf(tenant, OWNER, "sess-s24", space), space, new FilesystemKnowledgeSource(root, instance));
    expect(report.created).toBe(1);
    const { rows } = await realAdmin.query<{ id: string }>("SELECT knowledge_document_id AS id FROM knowledge_documents WHERE tenant_id = $1 AND source_instance_id = $2", [tenant, instance]);
    return { id: rows[0]!.id, instance };
  }

  const rowsOf = (tbl: string, tenant: string, person?: string, column = "person_id"): Promise<number> =>
    person === undefined ? count(realAdmin, `${tbl} WHERE tenant_id = $1`, [tenant]) : count(realAdmin, `${tbl} WHERE tenant_id = $1 AND ${column} = $2`, [tenant, person]);

  beforeAll(async () => {
    for (const person of [OWNER, OTHER]) await realAdmin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1)", [person]);
    await realAdmin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ('s24-real-seed', 's', 'person')");
    await realAdmin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, 's24-real-seed')", [OWNER]);
    await realAdmin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ('jarvis-core', 's24-real-seed', $1, 'service')", [OWNER]);
    const health = new HealthService(realApp);
    for (const tenant of tenants) {
      await realAdmin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'person')", [tenant]);
      await realAdmin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'personal')", [`ms-${tenant}`, tenant]);
      for (const person of [OWNER, OTHER]) {
        const device = `dev-${tenant}-${person}`;
        await realAdmin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [person, tenant]);
        await realAdmin.query("INSERT INTO devices (device_id, tenant_id, person_id, kind) VALUES ($1, $2, $3, 'pc')", [device, tenant, person]);
        await realAdmin.query("INSERT INTO sessions (session_id, tenant_id, person_id, last_channel, last_device_id, status) VALUES ($1, $2, $3, 'web', $4, 'closed')", [`ses-${tenant}-${person}`, tenant, person, device]);
      }
      // Entiteten skapes i `personal` og kobles fra et minne i `home` (lenken ligger i et annet rom enn entiteten).
      await say(tenant, OWNER, "personal", "Vi bruker Delt Verksted til bilen.", "bil", "Delt Verksted");
      await say(tenant, OWNER, "home", "Nøkkelen til Delt Verksted henger i gangen.", "nokkel", "Delt Verksted");
      await say(tenant, OWNER, "health", "Jeg tar en tablett hver morgen.", "tablett", "Legekontoret");
      await say(tenant, OTHER, "home", "Sykkelen står i boden.", "sykkel", "Sykkelbod");
      await health.setRetentionPolicy(tenant, { retention_days: 200, actor_person_id: OWNER });
      for (const person of [OWNER, OTHER]) await health.ingestObservation(tenant, person, { metric_type: "heart_rate", value: 66, unit: "bpm", observed_at: new Date().toISOString(), source_type: "test" });
    }
  }, 240_000);

  it("person: egne minner og helsemålinger i rom uten rad telles og slettes; den andre personens står", async () => {
    const tenant = "s24-real-person";
    expect(await rowsOf("memory_items", tenant, OWNER, "owner_person_id")).toBe(3);
    expect(await rowsOf("health_metric_observations", tenant, OWNER)).toBe(1);
    const service = new ErasureService(realApp, policy(OWNER, [...tenants]), embeddings);
    const scope = { type: "person" as const, tenant_id: tenant, person_id: OWNER };
    const preview = (await service.previewErasure(scope)).affected;
    expect(preview).toMatchObject({ memory_items: 3, health_metric_observations: 1 });
    const result = await service.executeErasure({ scope, requestId: `req-s24-${randomUUID()}`, identity: identityOf(tenant, OWNER), expectedCounts: preview });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe("completed");
    for (const tbl of ["memory_items", "memory_episodes"]) expect(await rowsOf(tbl, tenant, OWNER, "owner_person_id"), tbl).toBe(0);
    expect(await rowsOf("health_metric_observations", tenant, OWNER)).toBe(0);
    expect(await rowsOf("memory_items", tenant, OTHER, "owner_person_id")).toBe(1);
    expect(await rowsOf("health_metric_observations", tenant, OTHER)).toBe(1);
  });

  it("knowledge_document og knowledge_source: dokumenter i et rom uten rad slettes med fingeravtrykk", async () => {
    const tenant = "s24-real-other";
    const service = new ErasureService(realApp, policy(OWNER, [...tenants]), embeddings);
    for (const [name, scopeFor] of [
      ["dokument", (d: { id: string; instance: string }) => ({ type: "knowledge_document" as const, tenant_id: tenant, knowledge_document_id: d.id })],
      ["kilde", (d: { id: string; instance: string }) => ({ type: "knowledge_source" as const, tenant_id: tenant, source_type: "filesystem", source_instance_id: d.instance })]
    ] as const) {
      const doc = await document(tenant, "home", `Huskeliste ${name}: skift filter.`);
      const scope = scopeFor(doc);
      const preview = (await service.previewErasure(scope)).affected;
      expect(preview, name).toMatchObject({ knowledge_documents: 1, knowledge_embeddings: 1 });
      const before = await count(realAdmin, "erasure_fingerprints WHERE tenant_id = $1", [tenant]);
      const result = await service.executeErasure({ scope, requestId: `req-s24-${randomUUID()}`, identity: identityOf(tenant, OWNER), expectedCounts: preview });
      expect(result.status, name).toBe("completed");
      expect(await count(realAdmin, "knowledge_documents WHERE tenant_id = $1 AND knowledge_document_id = $2", [tenant, doc.id]), name).toBe(0);
      expect(await count(realAdmin, "erasure_fingerprints WHERE tenant_id = $1", [tenant]), name).toBe(before + 1);
    }
  });

  it("tenant: en rad i et kjent rom som peker inn i et rom uten rad slettes før raden den peker på", async () => {
    const tenant = "s24-real-order";
    await realAdmin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business')", [tenant]);
    await realAdmin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [OWNER, tenant]);
    await realAdmin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, 'business')", [`ms-${tenant}`, tenant]);
    await realAdmin.query("INSERT INTO contracts (contract_id, tenant_id, memory_space_id, title) VALUES ($1, $2, 'personal', 'leie')", [`con-${tenant}`, tenant]);
    await realAdmin.query("INSERT INTO contract_events (event_id, tenant_id, memory_space_id, contract_id, event_type, summary) VALUES ($1, $2, 'business', $3, 'contract_created', 'opprettet')", [`cev-${tenant}`, tenant, `con-${tenant}`]);
    const service = new ErasureService(realApp, policy(OWNER, [...tenants, tenant]), embeddings);
    const scope = { type: "tenant" as const, tenant_id: tenant };
    const preview = (await service.previewErasure(scope)).affected;
    expect(preview).toMatchObject({ contracts: 1, contract_events: 1 });
    const result = await service.executeErasure({ scope, requestId: `req-s24-${randomUUID()}`, identity: identityOf(tenant, OWNER), expectedCounts: preview });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe("completed");
    for (const tbl of ["contracts", "contract_events"]) expect(await rowsOf(tbl, tenant), tbl).toBe(0);
  });

  it("tenant: alt i rom uten rad er borte, også når en kobling ligger i et annet rom enn entiteten; den andre tenanten står", async () => {
    const tenant = "s24-real-tenant";
    await document(tenant, "home", "Manual: varmepumpen.");
    const otherBefore = await rowsOf("memory_items", "s24-real-other");
    const service = new ErasureService(realApp, policy(OWNER, [...tenants]), embeddings);
    const scope = { type: "tenant" as const, tenant_id: tenant };
    const preview = (await service.previewErasure(scope)).affected;
    expect(preview).toMatchObject({ memory_items: 4, health_metric_observations: 2, health_retention_policies: 1, knowledge_documents: 1 });
    const result = await service.executeErasure({ scope, requestId: `req-s24-${randomUUID()}`, identity: identityOf(tenant, OWNER), expectedCounts: preview });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe("completed");
    for (const tbl of ["memory_items", "memory_item_entities", "entities", "embeddings", "memory_episodes", "health_metric_observations", "health_retention_policies", "knowledge_documents", "knowledge_embeddings"]) {
      expect(await rowsOf(tbl, tenant), tbl).toBe(0);
    }
    // Dokumentet i `home` får slettefingeravtrykk også når hele tenanten slettes (ellers kan en ny synk gjenopplive det).
    expect(await count(realAdmin, "erasure_fingerprints WHERE tenant_id = $1", [tenant])).toBe(1);
    expect(await rowsOf("memory_items", "s24-real-other")).toBe(otherBefore);
  });
});
