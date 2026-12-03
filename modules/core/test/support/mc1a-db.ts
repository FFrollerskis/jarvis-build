import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";

/**
 * WP-MC1a: felles DB-sele for tjenestetestene (embedded Postgres, runtime-rollen er et NOSUPERUSER/NOBYPASSRLS-medlem av `jarvis_app`). Seed: en eier-tenant, en bedrifts-tenant, en login-/revisjonstenant og noen personer med
 * medlemskap. Kun testhjelper.
 */
export const T_OWNER = "t-owner";
export const T_BIZ = "t-biz";
export const T_LOGIN = "t-login";
export const P_OWNER = "p-owner";
export const P_MEMBER = "p-member";
export const P_BIZ = "p-biz";
export const P_OUTSIDER = "p-outsider";

export interface Mc1aDb {
  admin: pg.Pool;
  app: pg.Pool;
  stop(): Promise<void>;
}

export async function startMc1aDb(prefix: string): Promise<Mc1aDb> {
  const dir = await mkdtemp(join(tmpdir(), `jarvis-pg-${prefix}-`));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
  await leased.postgres.createDatabase("jarvis_test");
  const admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_mc1a_rt LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS");
  await admin.query("GRANT jarvis_app TO jarvis_mc1a_rt");
  const app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "jarvis_mc1a_rt", password: "pw2" });
  app.on("error", () => undefined);
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${T_OWNER}', 'Owner', 'person'), ('${T_BIZ}', 'Biz', 'business'), ('${T_LOGIN}', 'Login', 'person');
    INSERT INTO people (person_id, display_name) VALUES ('${P_OWNER}', 'Owner Person'), ('${P_MEMBER}', 'Member Person'), ('${P_BIZ}', 'Biz Person'), ('${P_OUTSIDER}', 'Outsider Person');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${P_OWNER}', '${T_OWNER}'), ('${P_MEMBER}', '${T_OWNER}'), ('${P_BIZ}', '${T_BIZ}'), ('${P_OWNER}', '${T_LOGIN}');`);
  return {
    admin,
    app,
    stop: async () => {
      await app.end();
      await admin.end();
      await leased.stop();
    }
  };
}
