import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { ConnectionRegistry, createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import type { ConnectorCapability, ConnectorCapabilityCatalog } from "../../src/index.ts";

/**
 * WP-MCE1: ekte embedded Postgres 16 med ALLE migrasjoner (191 inkludert). `adminPool` (superbruker: kun for å så og observere; omgår RLS) og `appPool` (medlem av `jarvis_app`, NOSUPERUSER/NOBYPASSRLS: slik runtime kjører).
 * Syntetiske, nøytrale identifikatorer; ingen personnavn.
 */
export interface TierDb {
  readonly adminPool: pg.Pool;
  readonly appPool: pg.Pool;
  /** En tom, fersk database på samme server (for gjenoppretting fra sikkerhetskopi), som superbruker; lukkes av `stop`. */
  createDatabase(name: string): Promise<pg.Pool>;
  stop(): Promise<void>;
}

const APP_ROLE = "jarvis_mce1";

export async function startTierDb(): Promise<TierDb> {
  const databaseDir = await mkdtemp(join(tmpdir(), "jarvis-pg-mce1-"));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir, user: "postgres", password: "pw", port, persistent: false }));
  await leased.postgres.createDatabase("jarvis_test");
  const adminPool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query(`CREATE ROLE ${APP_ROLE} LOGIN PASSWORD 'pw2' NOSUPERUSER NOBYPASSRLS`);
  await adminPool.query(`GRANT jarvis_app TO ${APP_ROLE}`);
  const appPool = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: APP_ROLE, password: "pw2" });
  appPool.on("error", () => undefined);
  const extra: pg.Pool[] = [];
  return {
    adminPool,
    appPool,
    createDatabase: async (name) => {
      await leased.postgres.createDatabase(name);
      const pool = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: name, user: "postgres", password: "pw" });
      pool.on("error", () => undefined);
      extra.push(pool);
      return pool;
    },
    stop: async () => {
      for (const pool of extra) await pool.end();
      await appPool.end();
      await adminPool.end();
      await leased.stop();
    }
  };
}

/** En virksomhet med eier og organisasjonsprofil (admin-innsetting, slik bakfyllingen gjør). */
export async function seedBusiness(admin: pg.Pool, tenant: string, owner: string, options: { lifecycle?: string; profile?: boolean; kind?: "business" | "person" } = {}): Promise<void> {
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, $2) ON CONFLICT DO NOTHING", [tenant, options.kind ?? "business"]);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1) ON CONFLICT DO NOTHING", [owner]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'owner') ON CONFLICT DO NOTHING", [owner, tenant]);
  if (options.profile !== false) {
    await admin.query("INSERT INTO organizations (org_id, tenant_id, name, owner_person_id, lifecycle_state) VALUES ($1, $2, $2, $3, $4)", [`org-${tenant}`, tenant, owner, options.lifecycle ?? "active"]);
  }
}

/** En lovlig livssyklusendring slik tjenesten gjør den: endringen OG historikkraden i SAMME transaksjon (databasen krever begge). */
export async function setLifecycle(admin: pg.Pool, tenant: string, from: string, to: string): Promise<void> {
  const client = await admin.connect();
  try {
    await client.query("BEGIN");
    await client.query("UPDATE organizations SET lifecycle_state = $2 WHERE tenant_id = $1", [tenant, to]);
    await client.query("INSERT INTO org_lifecycle_events (event_id, tenant_id, from_state, to_state, actor_kind, reason) VALUES ($1, $2, $3, $4, 'system', 'test')", [`ev-${tenant}-${to}-${Date.now()}`, tenant, from, to]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function addMember(admin: pg.Pool, tenant: string, person: string, options: { status?: string; role?: string; validFrom?: Date; validTo?: Date; orgRoles?: readonly string[] } = {}): Promise<void> {
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, $1) ON CONFLICT DO NOTHING", [person]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role, status, status_reason, valid_from, valid_to, org_roles) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)", [
    person, tenant, options.role ?? "member", options.status ?? "active", options.status === undefined || options.status === "active" || options.status === "invited" ? null : "test",
    options.validFrom ?? null, options.validTo ?? null, [...(options.orgRoles ?? [])]
  ]);
}

export async function registerConnection(admin: pg.Pool, tenant: string, connector: string, options: { mode?: string; dataClass?: string; label?: string; person?: string } = {}): Promise<string> {
  const row = await new ConnectionRegistry(admin).register(
    {
      tenant_id: tenant,
      environment: "dev",
      mode: options.mode ?? "organization_owned",
      connector_id: connector,
      account_label: options.label ?? `${connector}_a`,
      data_class: options.dataClass ?? "BUSINESS_CONFIDENTIAL",
      ...(options.person !== undefined ? { delegated_person_id: options.person } : {})
    },
    "person:owner-a"
  );
  return row.connection_id;
}

/** Syntetisk connector-katalog for modul-testene (den ekte bygges i api fra connector-registeret). */
export const TEST_CATALOG: ConnectorCapabilityCatalog = new Map<string, ConnectorCapability>([
  ["slack", { category: "tool_gateway", max_class: "C" }],
  ["github", { category: "tool_gateway", max_class: "D" }],
  ["vercel", { category: "tool_gateway", max_class: "D" }],
  ["wiki", { category: "tool_gateway", max_class: "A" }],
  ["openai", { category: "model_provider", max_class: "none" }],
  ["fiken", { category: "finance", max_class: "D" }],
  ["neonomics", { category: "finance", max_class: "B" }],
  ["wallester", { category: "finance", max_class: "C" }]
]);
