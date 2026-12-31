import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-JX5a: ekte embedded Postgres 16 med ALLE migrasjoner (223 medregnet). `adminPool` er superbruker (omgår RLS: kun til å så tenanter og observere); `appPool` er en innlogging som er medlem av
 * `jarvis_app` (NOSUPERUSER, NOBYPASSRLS), slik kjøretiden kobler seg til, så RLS, grants og triggere gjelder.
 */
export interface TelephonyDb {
  readonly adminPool: pg.Pool;
  readonly appPool: pg.Pool;
  connect(role: "admin" | "app"): Promise<pg.Client>;
  stop(): Promise<void>;
}

const APP_ROLE = "jarvis_jx5a";

export async function startTelephonyDb(prefix = "jx5a"): Promise<TelephonyDb> {
  const databaseDir = await mkdtemp(join(tmpdir(), `jarvis-pg-${prefix}-`));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir, user: "postgres", password: "pw", port, persistent: false }));
  const database = "jarvis_test";
  await leased.postgres.createDatabase(database);
  const adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database, user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query(`CREATE ROLE ${APP_ROLE} LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS`);
  await adminPool.query(`GRANT jarvis_app TO ${APP_ROLE}`);
  const appPool = createPool({ host: "127.0.0.1", port: leased.port, database, user: APP_ROLE, password: "pw2" });
  appPool.on("error", () => undefined);
  return {
    adminPool,
    appPool,
    connect: async (role) => {
      const client = new pg.Client({ host: "127.0.0.1", port: leased.port, database, user: role === "admin" ? "postgres" : APP_ROLE, password: role === "admin" ? "pw" : "pw2" });
      client.on("error", () => undefined);
      await client.connect();
      return client;
    },
    stop: async () => {
      await appPool.end();
      await adminPool.end();
      await leased.stop();
    }
  };
}

/** Kun nøytrale id-er. */
export async function seedTenants(adminPool: pg.Pool, tenants: ReadonlyArray<{ tenant_id: string; person_id: string }>): Promise<void> {
  for (const t of tenants) {
    await adminPool.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business') ON CONFLICT DO NOTHING", [t.tenant_id]);
    await adminPool.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1) ON CONFLICT DO NOTHING", [t.person_id]);
    await adminPool.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'owner') ON CONFLICT DO NOTHING", [t.person_id, t.tenant_id]);
  }
}

/** `fn` i én transaksjon med kontekstene RLS leser (null = ikke satt). Commit inkludert, så utsatte kontroller teller. */
export async function inContext<T>(client: pg.ClientBase, tenant: string | null, spaces: readonly string[] | null, fn: () => Promise<T>): Promise<T> {
  await client.query("BEGIN");
  try {
    if (tenant !== null) await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
    if (spaces !== null) await client.query("SELECT set_config('jarvis.memory_spaces', $1, true)", [spaces.join(",")]);
    const result = await fn();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

/** Feilen til én transaksjon (commit inkludert), eller `null` når den ble committet. */
export async function failureOf(run: () => Promise<unknown>): Promise<{ code: string | undefined; message: string } | null> {
  try {
    await run();
    return null;
  } catch (error) {
    const err = error as { code?: string; message: string };
    return { code: err.code, message: err.message };
  }
}

/** Telefonnumre til testene settes sammen ved kjøring (aldri ekte-lignende verdier i kildekoden). */
export const testNumber = (n: number): string => `+47${String(40_000_000 + n)}`;
