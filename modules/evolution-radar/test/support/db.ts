import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-EV3: ekte embedded Postgres med ALLE migrasjoner. `adminPool` (superbruker: så tenants, observere og tukle; omgår RLS) og `appPool` (innlogging som er medlem av `jarvis_app`, NOSUPERUSER/NOBYPASSRLS: slik runtime
 * kjører, så RLS, GRANT og triggerne gjelder).
 */
export interface RadarDb {
  readonly adminPool: pg.Pool;
  readonly appPool: pg.Pool;
  stop(): Promise<void>;
}

const APP_ROLE = "jarvis_ev3";

export async function startRadarDb(): Promise<RadarDb> {
  const databaseDir = await mkdtemp(join(tmpdir(), "jarvis-pg-ev3-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir, user: "postgres", password: "pw", port, persistent: false }));
  await leased.postgres.createDatabase("jarvis_test");
  const adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query(`CREATE ROLE ${APP_ROLE} LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS`);
  await adminPool.query(`GRANT jarvis_app TO ${APP_ROLE}`);
  const appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: APP_ROLE, password: "pw2" });
  appPool.on("error", () => undefined);
  return {
    adminPool,
    appPool,
    stop: async () => {
      await appPool.end();
      await adminPool.end();
      await leased.stop();
    }
  };
}

export async function seedTenant(adminPool: pg.Pool, tenantId: string): Promise<void> {
  await adminPool.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business') ON CONFLICT DO NOTHING", [tenantId]);
}

/** Kjører `fn` i en transaksjon med tenant-konteksten satt, slik `withTenantTransaction` gjør det. Alt rulles tilbake. */
export async function asApp<T>(pool: pg.Pool, tenantId: string | null, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (tenantId !== null) await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenantId]);
    return await fn(client);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
}

/** SQLSTATE for en spørring som skal feile (`"ok"` hvis den ikke feiler). */
export async function sqlstate(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "ok";
  } catch (error) {
    return String((error as { code?: unknown }).code ?? "no_code");
  }
}
