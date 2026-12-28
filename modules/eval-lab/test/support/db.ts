import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-EV4: ekte embedded Postgres med ALLE migrasjoner. `adminPool` (superbruker: så tenants, les og tukle; omgår RLS) og `appPool` (medlem av `jarvis_app`, NOSUPERUSER/NOBYPASSRLS: slik runtime kjører).
 */
export interface EvalDb {
  readonly adminPool: pg.Pool;
  readonly appPool: pg.Pool;
  stop(): Promise<void>;
}

const APP_ROLE = "jarvis_ev4";

export async function startEvalDb(): Promise<EvalDb> {
  const databaseDir = await mkdtemp(join(tmpdir(), "jarvis-pg-ev4-"));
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
