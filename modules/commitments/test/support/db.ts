import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-JX3a: real embedded Postgres 16 with ALL migrations (220 included). `adminPool` is the superuser (bypasses RLS: only to seed tenants and to observe); `appPool` is a login that is a member of
 * `jarvis_app` (NOSUPERUSER, NOBYPASSRLS), the way the runtime connects, so RLS, grants and triggers apply.
 */
export interface CommitmentsDb {
  readonly adminPool: pg.Pool;
  readonly appPool: pg.Pool;
  readonly port: number;
  readonly database: string;
  connect(role: "admin" | "app", database?: string): Promise<pg.Client>;
  stop(): Promise<void>;
}

const APP_ROLE = "jarvis_jx3a";

export async function startCommitmentsDb(prefix = "jx3a"): Promise<CommitmentsDb> {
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
    port: leased.port,
    database,
    connect: async (role, db = database) => {
      const client = new pg.Client({ host: "127.0.0.1", port: leased.port, database: db, user: role === "admin" ? "postgres" : APP_ROLE, password: role === "admin" ? "pw" : "pw2" });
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

/** Tenants and persons: neutral ids only. */
export async function seedTenants(adminPool: pg.Pool, tenants: ReadonlyArray<{ tenant_id: string; person_id: string }>): Promise<void> {
  for (const t of tenants) {
    await adminPool.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business') ON CONFLICT DO NOTHING", [t.tenant_id]);
    await adminPool.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1) ON CONFLICT DO NOTHING", [t.person_id]);
    await adminPool.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'owner') ON CONFLICT DO NOTHING", [t.person_id, t.tenant_id]);
  }
}

/** `fn` in one transaction of an already connected client, with the tenant and memory-space settings RLS reads (null = not set). */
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

export interface DbFailure {
  readonly code: string | undefined;
  readonly message: string;
}

/** The error of one transaction (commit included, so deferred constraint triggers count), or null when it committed. */
export async function failureOf(run: () => Promise<unknown>): Promise<DbFailure | null> {
  try {
    await run();
    return null;
  } catch (error) {
    const err = error as { code?: string; message: string };
    return { code: err.code, message: err.message };
  }
}

/** Waits (at most ~10 s) until `count` backends of this database wait for a lock: the deterministic way to overlap two commands. */
export async function waitForLockWaiters(admin: pg.Pool, count: number): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const { rows } = await admin.query<{ n: string }>("SELECT count(*)::text AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
    if (Number(rows[0]?.n ?? "0") >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`lock_waiters_not_reached:${count}`);
}
