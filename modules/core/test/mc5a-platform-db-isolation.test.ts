import { spawnSync } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { ensurePlatformRole } from "../src/services/platform-role.ts";
import { PLATFORM_TABLES } from "../src/platform-secrets/index.ts";

/**
 * WP-MC5a (K6): ISOLASJON PÅ DATABASENIVÅ mot en klynge som er satt opp som i drift (`bootstrap-databases.sql` kjørt: egne roller og databaser for infisical/langfuse, PUBLIC mister CONNECT der):
 *   - plattformens innloggingsrolle kan IKKE koble til infisical- eller langfuse-databasen (hvelvets egen database er ikke plattformregisterets å røre),
 *   - hvelvets og Langfuses egne roller kan koble til `jarvis`-databasen (PUBLIC beholder CONNECT der) men har INGEN privilegier på plattformtabellene,
 *   - plattformrollen kan ikke opprette roller/databaser, ikke bli en annen rolle, og ikke lese noe utenfor sine tre tabeller.
 * Krever psql (som `remediation-2-compose-isolation`).
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const hasPsql = spawnSync("psql", ["--version"]).status === 0;
const PW_INFISICAL = "IsoInfisicalPassw0rd-AAAAAAAAAA";
const PW_LANGFUSE = "IsoLangfusePassw0rd-BBBBBBBBBB";
const PW_PLATFORM = "IsoPlatformPassw0rd-CCCCCCCCCC";

describe.skipIf(!hasPsql)("platformrollen og tredjepartsrollene mot en bootstrap-et klynge (ekte Postgres 16)", () => {
  let port = 0;
  let stop: (() => Promise<void>) | undefined;
  let admin: pg.Pool;
  const connectAs = (user: string, password: string, database: string): pg.Pool => {
    const pool = new pg.Pool({ host: "127.0.0.1", port, database, user, password, max: 2 });
    pool.on("error", () => undefined);
    return pool;
  };

  beforeAll(async () => {
    const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-mc5a-iso-"));
    const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
    port = leased.port;
    stop = leased.stop;
    await leased.postgres.createDatabase("jarvis_test");
    admin = connectAs("postgres", "pw", "jarvis_test");
    await runMigrations(admin);
    const boot = spawnSync(
      "psql",
      ["-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "-d", "jarvis_test", "-v", "ON_ERROR_STOP=1", "-f", join(ROOT, "infra/local/bootstrap-databases.sql")],
      { env: { PATH: process.env["PATH"] ?? "", PGPASSWORD: "pw", INFISICAL_DB_PASSWORD: PW_INFISICAL, LANGFUSE_DB_PASSWORD: PW_LANGFUSE }, encoding: "utf8" }
    );
    expect(boot.status, boot.stderr).toBe(0);
    await ensurePlatformRole(admin, { user: "jarvis_platform_iso", password: PW_PLATFORM });
  }, 240_000);

  afterAll(async () => {
    await admin?.end();
    await stop?.();
  }, 120_000);

  it("plattformrollen kan IKKE koble til infisical- eller langfuse-databasen (CONNECT er fjernet fra PUBLIC), men kobler til jarvis", async () => {
    for (const database of ["infisical", "langfuse"]) {
      const p = connectAs("jarvis_platform_iso", PW_PLATFORM, database);
      await expect(p.query("SELECT 1")).rejects.toThrow(/permission denied|not permitted/i);
      await p.end();
    }
    const own = connectAs("jarvis_platform_iso", PW_PLATFORM, "jarvis_test");
    await expect(own.query("SELECT current_user AS u")).resolves.toMatchObject({ rows: [{ u: "jarvis_platform_iso" }] });
    await own.end();
  });

  it("infisical_app og langfuse_app kobler til jarvis-databasen (PUBLIC CONNECT) men har INGEN privilegier på noen plattformtabell - verken lese, skrive eller se kolonner", async () => {
    for (const [user, password] of [["infisical_app", PW_INFISICAL], ["langfuse_app", PW_LANGFUSE]] as const) {
      const p = connectAs(user, password, "jarvis_test");
      for (const table of PLATFORM_TABLES) {
        await expect(p.query(`SELECT * FROM ${table}`), `${user}:${table}`).rejects.toThrow(/permission denied/i);
        await expect(p.query(`DELETE FROM ${table}`), `${user}:${table}`).rejects.toThrow(/permission denied/i);
      }
      const reach = await p.query(
        `SELECT t AS table_name, has_table_privilege(current_user, t, 'SELECT') OR has_any_column_privilege(current_user, t, 'SELECT,INSERT,UPDATE') AS reachable FROM unnest($1::text[]) AS t`, [[...PLATFORM_TABLES]]
      );
      expect(reach.rows.every((r: { reachable: boolean }) => r.reachable === false)).toBe(true);
      await expect(p.query("SET ROLE jarvis_platform")).rejects.toThrow(/permission denied/i);
      await p.end();
    }
  });

  it("plattformrollen kan ikke opprette roller/databaser, ikke bli en annen rolle, og ikke lese noe utenfor registeret (tenants, people, minne ...)", async () => {
    const p = connectAs("jarvis_platform_iso", PW_PLATFORM, "jarvis_test");
    await expect(p.query("CREATE ROLE sneaky LOGIN")).rejects.toThrow(/permission denied/i);
    await expect(p.query("CREATE DATABASE sneaky")).rejects.toThrow(/permission denied/i);
    await expect(p.query("SET ROLE jarvis_app")).rejects.toThrow(/permission denied/i);
    await expect(p.query("SET ROLE postgres")).rejects.toThrow(/permission denied/i);
    for (const table of ["tenants", "people", "messages", "memory_items", "tool_executions", "audit_events"]) {
      await expect(p.query(`SELECT 1 FROM ${table} LIMIT 1`), table).rejects.toThrow(/permission denied|does not exist/i);
    }
    // og kun sine tre tabeller er synlige i det hele tatt
    const visible = await p.query(
      `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND (has_table_privilege(current_user, c.oid, 'SELECT') OR has_any_column_privilege(current_user, c.oid, 'SELECT')) ORDER BY 1`
    );
    expect(visible.rows.map((r: { relname: string }) => r.relname)).toEqual([...PLATFORM_TABLES].sort());
    await p.end();
  });
});
