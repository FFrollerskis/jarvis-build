import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DatabaseNotRegisteredError, hasRegistrationTable, registerDatabase, requireRegisteredDatabase, runMigrationsAsAdmin } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * En database som er gjenopprettet til en ny klynge eller en ny database er ikke den som sist ble migrert: migreringen stopper da, til slettingene er gjenanvendt og basen registrert (migrasjon 317, docs/DATA_ERASURE.md §8).
 */
let stop: (() => Promise<void>) | undefined;
let port = 0;
let cluster: InstanceType<typeof EmbeddedPostgres>;
const pools: pg.Pool[] = [];

const poolFor = (database: string): pg.Pool => {
  const pool = new pg.Pool({ host: "127.0.0.1", port, database, user: "postgres", password: "pw" });
  pool.on("error", () => undefined);
  pools.push(pool);
  return pool;
};
const env = (database: string): NodeJS.ProcessEnv => ({ JARVIS_DB_HOST: "127.0.0.1", JARVIS_DB_PORT: String(port), JARVIS_DB_NAME: database, JARVIS_DB_ADMIN_USER: "postgres", JARVIS_DB_ADMIN_PASSWORD: "pw" });
const registration = async (pool: pg.Pool) =>
  (await pool.query<{ system_identifier: string; database_oid: string; current_system: string; current_oid: string }>(
    `SELECT r.system_identifier, r.database_oid::text AS database_oid, (SELECT system_identifier::text FROM pg_control_system()) AS current_system, (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS current_oid
       FROM database_registration r`
  )).rows;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-registration-"));
  const leased = await startLeasedEmbeddedPostgres((p) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port: p, persistent: false }));
  stop = leased.stop;
  port = leased.port;
  cluster = leased.postgres;
  await cluster.createDatabase("jarvis_reg");
}, 240_000);

afterAll(async () => {
  for (const pool of pools) await pool.end().catch(() => undefined);
  await stop?.();
}, 120_000);

describe("registrering av databasen", { timeout: 180_000 }, () => {
  it("en fersk base registreres av migreringen og godtas igjen", async () => {
    expect((await runMigrationsAsAdmin(env("jarvis_reg"))).length).toBeGreaterThan(0);
    const pool = poolFor("jarvis_reg");
    const [row] = await registration(pool);
    expect(row).toMatchObject({ system_identifier: row!.current_system, database_oid: row!.current_oid });
    expect(await runMigrationsAsAdmin(env("jarvis_reg"))).toEqual([]);
    expect(await requireRegisteredDatabase(pool)).toBe("registered");
    await pool.end();
    pools.splice(pools.indexOf(pool), 1);
  });

  it("en kopi av basen (ny databaseidentitet) og en annen klynge stoppes til den er registrert på nytt", async () => {
    const source = poolFor("postgres");
    await source.query("CREATE DATABASE jarvis_copy TEMPLATE jarvis_reg");
    await expect(runMigrationsAsAdmin(env("jarvis_copy"))).rejects.toThrow("restored_database_not_registered");
    const copy = poolFor("jarvis_copy");
    await expect(requireRegisteredDatabase(copy)).rejects.toBeInstanceOf(DatabaseNotRegisteredError);
    await registerDatabase(copy);
    expect(await requireRegisteredDatabase(copy)).toBe("registered");
    expect(await runMigrationsAsAdmin(env("jarvis_copy"))).toEqual([]);
    await copy.query("UPDATE database_registration SET system_identifier = '1'");
    await expect(runMigrationsAsAdmin(env("jarvis_copy"))).rejects.toThrow("restored_database_not_registered");
  });

  it("uten tabellen (skjema fra før 317) sjekkes ingenting", async () => {
    await cluster.createDatabase("jarvis_old");
    const old = poolFor("jarvis_old");
    expect(await hasRegistrationTable(old)).toBe(false);
    expect(await requireRegisteredDatabase(old)).toBe("not_applicable");
  });

  it("klyngeidentiteten kan leses uten superbruker (migrate trenger ikke mer enn eierskap til basen)", async () => {
    const pool = poolFor("jarvis_reg");
    expect((await pool.query("SELECT has_function_privilege('public', 'pg_control_system()', 'EXECUTE') AS everyone")).rows).toEqual([{ everyone: true }]);
  });

  it("kjøretidsrollene har ingen tilgang til registreringen", async () => {
    const pool = poolFor("jarvis_reg");
    for (const role of ["jarvis_app", "jarvis_definer"]) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(`SET LOCAL ROLE ${role}`);
        for (const sql of ["SELECT * FROM database_registration", "UPDATE database_registration SET system_identifier = '1'", "DELETE FROM database_registration"]) {
          await client.query("SAVEPOINT s");
          await expect(client.query(sql), `${role}: ${sql}`).rejects.toThrow(/permission denied/);
          await client.query("ROLLBACK TO SAVEPOINT s");
        }
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    }
  });
});

describe("tjenestene venter på migreringen", () => {
  it("api og worker starter ikke før migrate har fullført", () => {
    const compose = readFileSync(fileURLToPath(new URL("../../../infra/local/docker-compose.yml", import.meta.url)), "utf8").split("\n");
    const block = (service: string): string => {
      const start = compose.findIndex((line) => new RegExp(`^  ${service}:\\s*$`).test(line));
      expect(start, service).toBeGreaterThan(-1);
      const end = compose.findIndex((line, i) => i > start && /^ {2}\S/.test(line));
      return compose.slice(start, end === -1 ? undefined : end).join("\n");
    };
    for (const service of ["api", "worker"]) expect(block(service), service).toMatch(/depends_on:[\s\S]*?\n {6}migrate:\n {8}condition: service_completed_successfully/);
    expect(block("migrate")).toContain("apps/api/src/migrate-main.ts");
  });
});
