import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { createPool, runMigrations, withTenantTransaction, writeAudit } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-MC13b: felles DB-sele for revisjonskjede-testene (embedded Postgres, runtime-rollen er et NOSUPERUSER/NOBYPASSRLS-medlem av `jarvis_app`). `adminPool` er superbrukeren (brukes til manipulasjonsangrep).
 * Kun testhjelper.
 */
export const T_A = "t-mc13b-a";
export const T_B = "t-mc13b-b";
export const P_A = "p-mc13b-a";

export interface Mc13bDb {
  admin: pg.Pool;
  app: pg.Pool;
  port: number;
  stop(): Promise<void>;
}

export async function startMc13bDb(prefix: string, options: { upTo?: (admin: pg.Pool) => Promise<void>; seed?: boolean } = {}): Promise<Mc13bDb> {
  const dir = await mkdtemp(join(tmpdir(), `jarvis-pg-${prefix}-`));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  await leased.postgres.createDatabase("jarvis_test");
  const admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw", max: 6 });
  admin.on("error", () => undefined);
  if (options.upTo) await options.upTo(admin);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_mc13b_rt LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_mc13b_rt");
  const app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_mc13b_rt", password: "pw2" });
  app.on("error", () => undefined);
  if (options.seed !== false) await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T_A}', 'A', 'person'), ('${T_B}', 'B', 'business') ON CONFLICT DO NOTHING;
    INSERT INTO people (person_id, display_name) VALUES ('${P_A}', 'Person A') ON CONFLICT DO NOTHING;
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${P_A}', '${T_A}'), ('${P_A}', '${T_B}') ON CONFLICT DO NOTHING;`);
  return {
    admin,
    app,
    port: leased.port,
    stop: async () => {
      await app.end();
      await admin.end();
      await leased.stop();
    }
  };
}

/** Skriver `n` revisjonsrader for `tenant` i ÉN transaksjon gjennom den ekte skriveren (runtime-rollen). */
export async function writeRows(db: Mc13bDb, tenant: string, types: readonly string[], payload: Record<string, unknown> = {}): Promise<void> {
  await withTenantTransaction(db.app, tenant, async (client) => {
    for (const type of types) await writeAudit(client, { tenant_id: tenant, person_id: P_A }, { type, payload });
  });
}

export interface ChainRow {
  audit_id: string;
  tenant_id: string;
  audit_domain: string;
  chain_seq: string;
  prev_hash: string;
  event_hash: string;
}

export async function chainRows(admin: pg.Pool, tenant: string): Promise<ChainRow[]> {
  const r = await admin.query<ChainRow>("SELECT audit_id::text AS audit_id, tenant_id, audit_domain, chain_seq::text AS chain_seq, prev_hash, event_hash FROM audit_event_chain WHERE tenant_id = $1 ORDER BY audit_domain, audit_event_chain.chain_seq", [tenant]);
  return r.rows;
}
