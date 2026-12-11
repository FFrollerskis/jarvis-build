import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-MC4b FIKS-RUNDE 2 (delta-review B, B-M1; reviewer B ZB-M): migrasjonen for Company Lock (indeksene på `audit_events`) tar LÅSENE i riktig rekkefølge. Migratoren kjører HELE filen i ÉN transaksjon, og en `ALTER TABLE` holder ACCESS EXCLUSIVE til COMMIT:
 * stod indeksbyggingen etter `ALTER TABLE organizations` og `ALTER TABLE session_grants`, ble innlogging og verify blokkert i hele byggetiden. Nå står indeksene FØRST (`CREATE INDEX IF NOT EXISTS`), så en stor tabell kan forhåndsbygges med `CONCURRENTLY`.
 *  A. filens form: de to indeksene er de første setningene, `IF NOT EXISTS`, før enhver `ALTER TABLE`
 *  B. låsene: etter indeksbyggingen holdes en SHARE-lås på `audit_events`, men INGEN lås på `organizations` eller `session_grants` (en leser blir ikke blokkert); `ALTER TABLE`-låsene kommer først etterpå
 *  C. en forhåndsbygd indeks (`CREATE INDEX CONCURRENTLY IF NOT EXISTS`, samme definisjon) gjør migreringen vellykket uten ny bygging, og indeksene kan opprettes på nytt uten feil.
 */
const MIGRATIONS = fileURLToPath(new URL("../src/db/migrations", import.meta.url));
/** Migrasjonsfilen for Company Lock og prompt-ledgeren (funnet på navn: ingen hardkodet migrasjonsnummer). */
const LOCK_FILE_SUFFIX = "_company_lock_prompt_ledger.sql";
const INDEXES = ["audit_events_class_d_deny_idx", "audit_events_trust_would_deny_idx"] as const;
const CONCURRENT = [
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_events_class_d_deny_idx ON audit_events (tenant_id, person_id, at) WHERE capability_class = 'D' AND decision = 'DENY'",
  "CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_events_trust_would_deny_idx ON audit_events (tenant_id, device_id, at) WHERE type = 'device.trust_would_deny'"
] as const;

let stop: (() => Promise<void>) | undefined;
let postgres: EmbeddedPostgres;
let port: number;
let lockFile = "";
let lockSql = "";
let below = "";
const pools: pg.Pool[] = [];

/** En katalog med KOPIER av alle migrasjonsfiler FØR Company Lock-filen (databasen står da der den stod før migreringen). */
async function copiesBelow(file: string): Promise<string> {
  const limit = Number(file.slice(0, 3));
  const dir = await mkdtemp(join(tmpdir(), "jarvis-mig-below-"));
  for (const name of (await readdir(MIGRATIONS)).filter((f) => /^\d{3}_.*\.sql$/.test(f) && Number(f.slice(0, 3)) < limit)) await writeFile(join(dir, name), await readFile(join(MIGRATIONS, name), "utf8"));
  return dir;
}

async function freshDatabase(name: string): Promise<pg.Pool> {
  await postgres.createDatabase(name);
  const pool = new pg.Pool({ host: "127.0.0.1", port, database: name, user: "postgres", password: "pw", max: 4 });
  pool.on("error", () => undefined);
  pools.push(pool);
  await runMigrations(pool, below);
  return pool;
}

beforeAll(async () => {
  lockFile = (await readdir(MIGRATIONS)).find((f) => f.endsWith(LOCK_FILE_SUFFIX)) ?? "";
  expect(lockFile).not.toBe("");
  lockSql = await readFile(join(MIGRATIONS, lockFile), "utf8");
  below = await copiesBelow(lockFile);
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc4b-mig-"));
  const leased = await startLeasedEmbeddedPostgres((p) => {
    postgres = new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false });
    return postgres;
  });
  stop = leased.stop;
  port = leased.port;
}, 300_000);

afterAll(async () => {
  for (const pool of pools) await pool.end().catch(() => undefined);
  await stop?.();
}, 120_000);

/** Filens kjørbare tekst: linjekommentarer fjernet. */
const executable = (sql: string): string => sql.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");

describe("A: filens form (de to indeksene først, `IF NOT EXISTS`, før enhver ALTER TABLE)", () => {
  it("de to `CREATE INDEX IF NOT EXISTS` på `audit_events` er de to FØRSTE setningene, og ingen `ALTER TABLE` står før dem; ingen indeks på `audit_events` mangler `IF NOT EXISTS`", () => {
    const code = executable(lockSql).trimStart();
    expect(code.startsWith("CREATE INDEX IF NOT EXISTS audit_events_class_d_deny_idx ON audit_events (tenant_id, person_id, at) WHERE capability_class = 'D' AND decision = 'DENY';")).toBe(true);
    const second = code.indexOf("CREATE INDEX IF NOT EXISTS audit_events_trust_would_deny_idx ON audit_events (tenant_id, device_id, at) WHERE type = 'device.trust_would_deny';");
    expect(second).toBeGreaterThan(0);
    const firstAlter = code.indexOf("ALTER TABLE");
    expect(firstAlter).toBeGreaterThan(second);
    for (const match of code.matchAll(/CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)[^\n]* ON audit_events/g)) throw new Error(`indeks uten IF NOT EXISTS: ${match[0]}`);
    // ingen annen setning (DDL eller DML) står før de to indeksene
    expect(code.slice(0, code.indexOf("ALTER TABLE")).match(/;/g)?.length).toBe(2);
  });
});

describe("B: låsrekkefølgen (reviewer B ZB-M snudd): ingen lås på de varme tabellene mens indeksene bygges", () => {
  it("etter indeksbyggingen holdes en SHARE-lås på `audit_events` men INGEN lås på `organizations` eller `session_grants` (en leser av dem blokkeres ikke); først `ALTER TABLE`-ene tar ACCESS EXCLUSIVE, og alt kan COMMITes", async () => {
    const pool = await freshDatabase("jarvis_lock_order");
    await pool.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ('t-mig', 't-mig', 'business')");
    await pool.query(
      `INSERT INTO audit_events (at, tenant_id, person_id, device_id, type, decision, reason, capability_class, payload)
       SELECT now() - (random() * interval '30 days'), 't-mig', 'p-' || (g % 50), 'd-' || (g % 50), 'type.' || (g % 10), (ARRAY['ALLOW','DENY','ASK'])[1 + g % 3], 'r', (ARRAY[NULL,'A','B','C','D'])[1 + g % 5], '{}'::jsonb FROM generate_series(1, 20000) g`
    );
    // (kommentarene er fjernet: en kommentar kan nevne `ALTER TABLE organizations`)
    const code = executable(lockSql);
    const cut = code.indexOf("ALTER TABLE organizations");
    expect(cut).toBeGreaterThan(0);
    const head = code.slice(0, cut);
    const tail = code.slice(cut);
    const runner = await pool.connect();
    const probe = await pool.connect();
    const locks = async (pid: number): Promise<string[]> =>
      (await pool.query("SELECT c.relname || ':' || l.mode AS lock FROM pg_locks l JOIN pg_class c ON c.oid = l.relation WHERE l.pid = $1 AND l.mode IN ('AccessExclusiveLock', 'ShareLock') AND c.relname IN ('organizations', 'session_grants', 'audit_events') ORDER BY 1", [pid])).rows.map((r) => r.lock as string);
    try {
      await runner.query("BEGIN");
      const pid = (await runner.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
      await runner.query(head);
      // begge indeksene er bygget (synlige i transaksjonen), og låsene som holdes nå er de som gjelder HELE byggetiden
      expect((await runner.query("SELECT indexname FROM pg_indexes WHERE tablename = 'audit_events' AND indexname = ANY($1) ORDER BY 1", [INDEXES])).rows.map((r) => r.indexname)).toEqual([...INDEXES].sort());
      const afterBuild = await locks(pid);
      expect(afterBuild).toContain("audit_events:ShareLock");
      expect(afterBuild.filter((l) => l.startsWith("organizations:") || l.startsWith("session_grants:"))).toEqual([]);
      // en leser av de varme tabellene blokkeres ikke (en lås-tidsavbrudd ville kastet)
      for (const sql of ["SELECT count(*) FROM organizations", "SELECT count(*) FROM session_grants"]) {
        await probe.query("BEGIN");
        await probe.query("SET LOCAL lock_timeout = '300ms'");
        await probe.query(sql);
        await probe.query("ROLLBACK");
      }
      // først nå tas ALTER TABLE-låsene
      await runner.query(tail);
      const beforeCommit = await locks(pid);
      expect(beforeCommit).toContain("organizations:AccessExclusiveLock");
      expect(beforeCommit).toContain("session_grants:AccessExclusiveLock");
      await runner.query("COMMIT");
    } finally {
      await runner.query("ROLLBACK").catch(() => undefined);
      runner.release();
      probe.release();
    }
  }, 120_000);
});

describe("C: en forhåndsbygd indeks (CONCURRENTLY, samme definisjon) og gjentakelse", () => {
  const validIndexes = async (pool: pg.Pool): Promise<Array<{ name: string; valid: boolean }>> =>
    (await pool.query("SELECT c.relname AS name, i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = ANY($1) ORDER BY 1", [INDEXES])).rows as Array<{ name: string; valid: boolean }>;

  it("indeksene bygget på forhånd uten skrivelås (`CREATE INDEX CONCURRENTLY IF NOT EXISTS`) gjør migreringen vellykket uten ny bygging: begge finnes, er gyldige og er de SAMME objektene; filen er registrert", async () => {
    const pool = await freshDatabase("jarvis_lock_prebuilt");
    await pool.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ('t-pre', 't-pre', 'business')");
    for (const statement of CONCURRENT) await pool.query(statement);
    const before = (await pool.query("SELECT c.relname AS name, c.oid::int AS oid FROM pg_class c WHERE c.relname = ANY($1) ORDER BY 1", [INDEXES])).rows as Array<{ name: string; oid: number }>;
    expect(before).toHaveLength(2);
    const applied = await runMigrations(pool);
    expect(applied).toContain(lockFile);
    expect((await pool.query("SELECT count(*)::int AS n FROM schema_migrations WHERE name = $1", [lockFile])).rows[0].n).toBe(1);
    expect(await validIndexes(pool)).toEqual([{ name: INDEXES[0], valid: true }, { name: INDEXES[1], valid: true }]);
    // migreringen bygde dem IKKE på nytt: samme objekter som før
    expect((await pool.query("SELECT c.relname AS name, c.oid::int AS oid FROM pg_class c WHERE c.relname = ANY($1) ORDER BY 1", [INDEXES])).rows).toEqual(before);
  }, 120_000);

  it("uten forhåndsbygging bygger migreringen begge (gyldige); å kjøre indekssetningene fra filen på nytt gir ingen feil og ingen ekstra indeks, og begge forhåndsbygg-setningene er også ufarlige å gjenta", async () => {
    const pool = await freshDatabase("jarvis_lock_plain");
    await runMigrations(pool);
    expect(await validIndexes(pool)).toEqual([{ name: INDEXES[0], valid: true }, { name: INDEXES[1], valid: true }]);
    const statements = executable(lockSql).match(/CREATE INDEX IF NOT EXISTS [^;]+;/g) ?? [];
    expect(statements).toHaveLength(2);
    for (const statement of statements) await pool.query(statement);
    for (const statement of CONCURRENT) await pool.query(statement);
    expect(await validIndexes(pool)).toEqual([{ name: INDEXES[0], valid: true }, { name: INDEXES[1], valid: true }]);
    expect((await pool.query("SELECT count(*)::int AS n FROM pg_indexes WHERE tablename = 'audit_events' AND indexname = ANY($1)", [INDEXES])).rows[0].n).toBe(2);
  }, 120_000);
});
