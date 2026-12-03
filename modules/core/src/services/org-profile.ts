import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { assertNoExternalTenantInOwnerTenants } from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";
import { listBusinessTenantIds } from "./tenant-catalog.ts";

/**
 * WP-MC2 (HF3 MC-2, D3 steg 2): hjelpere rundt organisasjonsprofilen (`organizations`, 1:1 mot `tenants`).
 *
 * `backfillOrgProfiles` kjører NØYAKTIG samme SQL som migrasjon 161 (én kilde, ingen kopi som kan drive): en idempotent bakfylling som oppretter profil + «historikk starter her»-hendelse for hver `kind = 'business'`-tenant som mangler profil
 * (typisk tenants opprettet av eldre kode, flagg AV, etter at migrasjonen ble anvendt) og fyller eier der nøyaktig én aktiv eier finnes. Den KREVER en rolle som omgår RLS (admin/migrate): den går på tvers av tenants og kjøres av eieren selv.
 */

const BACKFILL_SQL = fileURLToPath(new URL("../db/migrations/161_org_profile_backfill.sql", import.meta.url));

export interface OrgBackfillReport {
  profiles_before: number;
  profiles_after: number;
  profiles_created: number;
  events_created: number;
  owners_set: number;
}

async function counts(client: pg.PoolClient): Promise<{ profiles: number; events: number; owners: number }> {
  const r = await client.query(
    `SELECT (SELECT count(*) FROM organizations)::int AS profiles,
            (SELECT count(*) FROM org_lifecycle_events)::int AS events,
            (SELECT count(*) FROM organizations WHERE owner_person_id IS NOT NULL)::int AS owners`
  );
  return r.rows[0] as { profiles: number; events: number; owners: number };
}

/** Alt-eller-ingenting (én transaksjon). Idempotent: en kjøring nummer to oppretter og endrer ingenting. Avviser en rolle som ikke omgår RLS (`org_backfill_requires_admin`) FØR noe forsøkes. */
export async function backfillOrgProfiles(adminPool: pg.Pool): Promise<OrgBackfillReport> {
  const sql = await readFile(BACKFILL_SQL, "utf8");
  const client = await adminPool.connect();
  try {
    const role = (await client.query("SELECT (rolsuper OR rolbypassrls) AS bypass FROM pg_roles WHERE rolname = current_user")).rows[0] as { bypass: boolean } | undefined;
    if (role?.bypass !== true) throw new Error("org_backfill_requires_admin: bakfyllingen går på tvers av tenants og må kjøres med en admin-/migrate-tilkobling (en RLS-bundet rolle ser kun én tenant om gangen)");
    await client.query("BEGIN");
    try {
      const before = await counts(client);
      await client.query(sql);
      const after = await counts(client);
      await client.query("COMMIT");
      return { profiles_before: before.profiles, profiles_after: after.profiles, profiles_created: after.profiles - before.profiles, events_created: after.events - before.events, owners_set: after.owners - before.owners };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    }
  } finally {
    client.release();
  }
}

/**
 * Business-tenants som mangler en organisasjonsprofil (oppstartsvarsel når `JARVIS_MC_MEMBERSHIP_V2` er på; kjør `backfillOrgProfiles`/CLI-en). Katalogfunksjonen `jarvis_list_business_tenant_ids` gir tenantene (RLS-blind rå spørring ville sett ingenting,
 * Q-27); profilen sjekkes deretter under HVER tenants egen kontekst, så det virker også med runtime-rollen.
 */
export async function findBusinessTenantsWithoutOrgProfile(pool: pg.Pool, limit = 200): Promise<string[]> {
  const missing: string[] = [];
  for (const tenantId of await listBusinessTenantIds(pool, limit)) {
    const has = await withTenantTransaction(pool, tenantId, (client) => client.query("SELECT 1 FROM organizations WHERE tenant_id = $1", [tenantId]));
    if (!has.rowCount) missing.push(tenantId);
  }
  return missing;
}

/**
 * Hvilke av tenantene i `ownerTenants` som er EKSTERNE juridiske enheter (`organizations.ownership_relation = 'external'`). Leses per tenant under tenantens egen RLS-kontekst (runtime-rollen ser kun én tenant om gangen). En databasefeil KASTES
 * (aldri tolket som «ingen eksterne»): oppstartsvakten skal feile lukket.
 */
export async function findExternalOwnerTenants(pool: pg.Pool, ownerTenants: readonly string[]): Promise<string[]> {
  const external = new Set<string>();
  for (const tenantId of new Set(ownerTenants)) {
    const result = await withTenantTransaction(pool, tenantId, (client) => client.query("SELECT ownership_relation FROM organizations WHERE tenant_id = $1", [tenantId]));
    if ((result.rows[0] as { ownership_relation: string } | undefined)?.ownership_relation === "external") external.add(tenantId);
  }
  return ownerTenants.filter((tenantId, index) => external.has(tenantId) && ownerTenants.indexOf(tenantId) === index);
}

/** Oppstartsvakten (api og worker, kun med `JARVIS_MC_MEMBERSHIP_V2` på): kaster `ExternalTenantInOwnerTenantsError` hvis en ekstern tenant står i owner_tenants (HF3 §16.2/PC-2). */
export async function assertOwnerTenantsNotExternal(pool: pg.Pool, ownerTenants: readonly string[]): Promise<void> {
  assertNoExternalTenantInOwnerTenants(ownerTenants, await findExternalOwnerTenants(pool, ownerTenants));
}
