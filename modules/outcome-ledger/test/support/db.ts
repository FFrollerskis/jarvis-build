import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-EV11: ekte embedded Postgres 16 med ALLE migrasjoner (285 inkludert). To pooler: `adminPool` (superbruker: kun for å så tenants og for å observere/tukle; omgår RLS) og `appPool` (en innlogging som er medlem av `jarvis_app`,
 * NOSUPERUSER/NOBYPASSRLS: slik runtime kjører, så RLS, GRANT og triggerne gjelder). `connect(role)` gir en EKSTRA tilkobling (samtidighetstester).
 */
export interface LedgerDb {
  readonly adminPool: pg.Pool;
  readonly appPool: pg.Pool;
  readonly port: number;
  connect(role: "admin" | "app"): Promise<pg.Client>;
  stop(): Promise<void>;
}

const APP_ROLE = "jarvis_ev11";

export async function startLedgerDb(prefix = "ev11"): Promise<LedgerDb> {
  const databaseDir = await mkdtemp(join(tmpdir(), `jarvis-pg-${prefix}-`));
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
    port: leased.port,
    connect: async (role) => {
      const client = new pg.Client({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: role === "admin" ? "postgres" : APP_ROLE, password: role === "admin" ? "pw" : "pw2" });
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

/** Tenant, person og tilhørighet. Ingen personnavn: kun nøytrale IDer. */
export async function seedTenants(adminPool: pg.Pool, tenants: ReadonlyArray<{ tenant_id: string; person_id: string }>): Promise<void> {
  for (const t of tenants) {
    await adminPool.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business') ON CONFLICT DO NOTHING", [t.tenant_id]);
    await adminPool.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1) ON CONFLICT DO NOTHING", [t.person_id]);
    await adminPool.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'owner') ON CONFLICT DO NOTHING", [t.person_id, t.tenant_id]);
  }
}

/** Kjører `fn` i en transaksjon med tenant- og romkonteksten satt (`SET LOCAL`), slik `inScope` gjør det (`spaces` = kommaseparert liste; `null` = ikke satt). */
export async function inTenantTx<T>(client: pg.ClientBase, tenant: string | null, fn: () => Promise<T>, spaces: string | null = null): Promise<T> {
  await client.query("BEGIN");
  try {
    if (tenant !== null) await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenant]);
    if (spaces !== null) await client.query("SELECT set_config('jarvis.memory_spaces', $1, true)", [spaces]);
    const r = await fn();
    await client.query("COMMIT");
    return r;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  }
}

export interface DbFailure {
  readonly code: string | undefined;
  readonly message: string;
}

/** Kjører en spørring i et savepoint (en feil forgifter ikke transaksjonen) og returnerer feilen eller null. */
export async function tryQuery(client: pg.ClientBase, sql: string, params: unknown[] = []): Promise<DbFailure | null> {
  await client.query("SAVEPOINT attempt");
  try {
    await client.query(sql, params);
    await client.query("RELEASE SAVEPOINT attempt");
    return null;
  } catch (e) {
    await client.query("ROLLBACK TO SAVEPOINT attempt");
    const err = e as { code?: string; message: string };
    return { code: err.code, message: err.message };
  }
}

/** Antall rader i en ledger-tabell sett med superbrukeren (omgår RLS): for å bevise at noe IKKE ble skrevet. */
export async function adminCount(adminPool: pg.Pool, table: string, where = "TRUE", params: unknown[] = []): Promise<number> {
  const r = await adminPool.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${table} WHERE ${where}`, params);
  return Number(r.rows[0]?.n ?? 0);
}
