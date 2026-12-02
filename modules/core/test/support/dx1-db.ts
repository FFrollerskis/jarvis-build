import { copyFile, mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-DX1a: ekte embedded Postgres 16 med alle migrasjoner for utboks-testene. To pooler: `adminPool` (superbruker: kun for å så data og for å observere; omgår RLS) og `appPool` (en innlogging som er medlem av `jarvis_app`,
 * NOSUPERUSER/NOBYPASSRLS: slik runtime kjører, så RLS og GRANT gjelder). `connect(role)` gir en EKSTRA tilkobling for tester som trenger flere samtidige transaksjoner (to tilkoblinger: lav seq som committer sist).
 * `stopBefore: N` migrerer kun filene med prefiks < N (skjemaet «før migrasjon N»); `migrateRemaining()` anvender resten (oppover fra eksisterende rader).
 */
export interface Dx1Db {
  adminPool: pg.Pool;
  appPool: pg.Pool;
  port: number;
  /** Ny, egen tilkobling utenfor poolen (kalleren kobler fra). */
  connect(role: "admin" | "app"): Promise<pg.Client>;
  /** Anvender alle migrasjoner som ikke er anvendt (etter `stopBefore`). */
  migrateRemaining(): Promise<string[]>;
  stop(): Promise<void>;
}

export const MIGRATIONS_DIR = fileURLToPath(new URL("../../src/db/migrations", import.meta.url));
const APP_ROLE = "jarvis_dx1";

export async function startDx1Db(prefix = "dx1", options: { stopBefore?: number } = {}): Promise<Dx1Db> {
  const databaseDir = await mkdtemp(join(tmpdir(), `jarvis-pg-${prefix}-`));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir, user: "postgres", password: "pw", port, persistent: false }));
  await leased.postgres.createDatabase("jarvis_test");
  const adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  if (options.stopBefore === undefined) {
    await runMigrations(adminPool);
  } else {
    const before = await mkdtemp(join(tmpdir(), `jarvis-mig-${prefix}-before-`));
    for (const file of (await readdir(MIGRATIONS_DIR)).filter((f) => /^\d{3}_.*\.sql$/.test(f) && Number(f.slice(0, 3)) < (options.stopBefore as number))) await copyFile(join(MIGRATIONS_DIR, file), join(before, file));
    await runMigrations(adminPool, before);
  }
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
    migrateRemaining: () => runMigrations(adminPool),
    stop: async () => {
      await appPool.end();
      await adminPool.end();
      await leased.stop();
    }
  };
}

/** Tenant, person og tilhørighet (FK-ene krever det før hendelser, markører og revisjon kan så'es). Ingen personnavn: kun nøytrale IDer. */
export async function seedDx1Tenants(adminPool: pg.Pool, tenants: ReadonlyArray<{ tenant_id: string; person_id: string }>): Promise<void> {
  for (const t of tenants) {
    await adminPool.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'business') ON CONFLICT DO NOTHING", [t.tenant_id]);
    await adminPool.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1) ON CONFLICT DO NOTHING", [t.person_id]);
    await adminPool.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'owner') ON CONFLICT DO NOTHING", [t.person_id, t.tenant_id]);
  }
}
