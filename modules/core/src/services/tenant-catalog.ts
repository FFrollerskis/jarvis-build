import type pg from "pg";
import { MemorySpaceSchema } from "@jarvis/contracts";
import { withTenantTransaction } from "../db/pool.ts";

/**
 * Q-27 (2026-08-18, D-65): ETT kanonisk, RLS-trygt mønster for å telle opp
 * bedrifts-tenants for scheduler-fan-out - erstatter tre uavhengige, rå
 * `pool.query("SELECT tenant_id FROM tenants WHERE kind='business'...")`
 * som ALLE var strukturelt RLS-blinde (se `023_business_tenant_catalog.sql`
 * for rotårsak/fiks). Kaller den smale `SECURITY DEFINER`-katalogfunksjonen
 * - ALDRI en direkte spørring mot `tenants`. Ingen ny permission-modell:
 * `jarvis_runtime` forblir NOSUPERUSER/NOBYPASSRLS (Q-21) uendret.
 */
export class BusinessTenantEnumerationError extends Error {
  constructor(cause: unknown) {
    super(`business_tenant_enumeration_failed: ${(cause as Error)?.message ?? String(cause)}`);
    this.name = "BusinessTenantEnumerationError";
  }
}

/**
 * WP-MC2 fiks-runde 1 (M2b): valgfritt, FLAGGBUNDET filter på katalogen. `mc-membership.ts` installerer det KUN når `JARVIS_MC_MEMBERSHIP_V2=true` (api og worker), med samme avgjørelse som skriveporten (`createOrgWriteGate`): en
 * organisasjon som ikke har skrivetilgang (`suspended`, `offboarding`, `archived`, `delete_pending`, `deleted`) utelates fra business-sveipene, som skriver direkte uten om ToolGateway. Uten filter (flagg AV) er katalogen uendret.
 * Filteret leses ferskt ved hvert kall; en feil i filteret utelater tenanten (fail closed) og velter aldri kallet. Det har ingen effekt på `listAllTenantIds` (retensjons-/vedlikeholdssveip må fortsatt nå alle).
 */
export type BusinessTenantCatalogFilter = (tenantId: string) => Promise<boolean>;
let businessTenantCatalogFilter: BusinessTenantCatalogFilter | undefined;

/** Installerer (eller fjerner, med `undefined`) filteret for denne prosessen. Kalles kun av oppstarten med flagget PÅ (og av tester). */
export function setBusinessTenantCatalogFilter(filter: BusinessTenantCatalogFilter | undefined): void {
  businessTenantCatalogFilter = filter;
}

/**
 * Returnerer `tenant_id` for alle bedrifts-tenants (`kind='business'`),
 * bounded (default/maks 200, se migrasjonen for øvre grense). Kaster en
 * typet `BusinessTenantEnumerationError` ved faktisk spørrings-/tillatelse-
 * feil - ALDRI stille tolket som "0 tenants" (§14: en gyldig tom mengde og
 * en feil er to forskjellige ting). Logger KUN et antall, aldri tenant-IDer,
 * til vanlig prosess-logg (§15 - unngå unødvendig tenant-identifiserende
 * utskrift i produksjonslogger).
 */
export async function listBusinessTenantIds(pool: pg.Pool, limit = 200): Promise<string[]> {
  let result;
  try {
    result = await pool.query<{ tenant_id: string }>(
      "SELECT tenant_id FROM jarvis_list_business_tenant_ids($1)",
      [limit]
    );
  } catch (err) {
    throw new BusinessTenantEnumerationError(err);
  }
  const tenantIds = result.rows.map((row) => row.tenant_id);
  console.log(JSON.stringify({ msg: "business_tenants_enumerated", count: tenantIds.length }));
  if (tenantIds.length === 0) {
    // D-396 (JARVIS-044): en tom katalog gjør ALLE business-sveip (open loops, scoring, brief, event-sync, finans, vekst) til stille no-ops - synliggjør det.
    console.warn(JSON.stringify({
      msg: "business_sweeps_no_business_tenants",
      hint: "ingen tenant med kind='business' finnes - alle business-sveip er no-ops til en business-tenant opprettes (se docs/remediation/FINDINGS_LEDGER.md JARVIS-044)"
    }));
  }
  const filter = businessTenantCatalogFilter;
  if (filter === undefined) return tenantIds;
  const kept: string[] = [];
  let filterErrors = 0;
  for (const tenantId of tenantIds) {
    let keep = false;
    try {
      keep = await filter(tenantId);
    } catch {
      // Feiler lukket (tenanten utelates), men telles separat: en feil i filteret skal ikke se ut som en livssyklusavgjørelse i loggen (kun antall, aldri tekst eller tenant-IDer).
      keep = false;
      filterErrors += 1;
    }
    if (keep) kept.push(tenantId);
  }
  if (kept.length !== tenantIds.length) {
    console.log(JSON.stringify({ msg: "business_tenants_excluded_by_org_lifecycle", excluded: tenantIds.length - kept.length, remaining: kept.length, filter_errors: filterErrors }));
  }
  if (kept.length === 0 && tenantIds.length > 0) {
    // Som D-396 over, men for en katalog som FILTERET tømte: alle business-sveip er no-ops (flagget PÅ, ingen aktiv organisasjon, eller filteret feiler for alle).
    console.warn(JSON.stringify({
      msg: "business_sweeps_no_active_business_tenants",
      excluded: tenantIds.length,
      filter_errors: filterErrors,
      hint: "filteret (org-livssyklus, flagget JARVIS_MC_MEMBERSHIP_V2) utelot alle business-tenants - alle business-sveip er no-ops; filter_errors > 0 betyr at skriveporten var utilgjengelig (se org_write_gate_unavailable)"
    }));
  }
  return kept;
}

export class AllTenantEnumerationError extends Error {
  constructor(cause: unknown) {
    super(`all_tenant_enumeration_failed: ${(cause as Error)?.message ?? String(cause)}`);
    this.name = "AllTenantEnumerationError";
  }
}

/**
 * UA-8 (D-130): SAMME mønster/begrunnelse som `listBusinessTenantIds` over
 * (Q-27/D-65 - RLS-blind rå spørring erstattet med en smal SECURITY DEFINER-
 * katalogfunksjon), men UTEN `kind`-filter - trengs av `location`/`health`-
 * retensjons-sveipene, som må nå BÅDE bedrifts- OG person-tenants (personlig
 * lokasjons-/helsedata hører like naturlig hjemme i en persons EGEN tenant).
 * `listBusinessTenantIds` selv er BEVISST uendret og fortsatt kun for
 * eksisterende bedrifts-sveip.
 */
export async function listAllTenantIds(pool: pg.Pool, limit = 200, options: { quiet?: boolean } = {}): Promise<string[]> {
  let result;
  try {
    result = await pool.query<{ tenant_id: string }>("SELECT tenant_id FROM jarvis_list_all_tenant_ids($1)", [limit]);
  } catch (err) {
    throw new AllTenantEnumerationError(err);
  }
  const tenantIds = result.rows.map((row) => row.tenant_id);
  // WP-OPS2a K2: `quiet` er kun for en kaller som kjører hvert minutt (vakthundens `stuck_tasks`); sveipene (daglig/ukentlig) logger som før.
  if (options.quiet !== true) console.log(JSON.stringify({ msg: "all_tenants_enumerated", count: tenantIds.length }));
  return tenantIds;
}

/**
 * WP-MC13b: revisjonskjedens tenant-oppramsing: `tenants` pluss tenant-id-ene i revisjonsradene (en rad kan bære en tenant uten rad i `tenants`), keyset-sidedelt (`after` = siste id i forrige side; `null` = fra start).
 * Kun for kjedens runder og eierens sink-kvittering: andre sveip bruker `listAllTenantIds`.
 */
export async function listAuditTenantIds(pool: pg.Pool, after: string | null, limit: number): Promise<string[]> {
  try {
    const result = await pool.query<{ tenant_id: string }>("SELECT tenant_id FROM jarvis_list_audit_tenant_ids($1, $2)", [after, limit]);
    return result.rows.map((row) => row.tenant_id);
  } catch (err) {
    throw new AllTenantEnumerationError(err);
  }
}

/**
 * UA-8 (D-130): hvilke memory spaces en gitt tenant faktisk har - trengs for
 * å vite hvilke (tenant, space)-par en space-skopet sveip (f.eks.
 * `location`/`health`-retensjon) skal kjøre for. `memory_spaces` selv har
 * INGEN space-nivå RLS-policy (den ER katalogen space-policyene slår opp i)
 * - kun tenant-RLS - `withTenantTransaction` (ikke `withMemoryTransaction`)
 * er derfor korrekt og tilstrekkelig her, samme som erasure-modulets eget
 * (uavhengige) `tenantSpaces()`-hjelpefunksjon.
 */
export async function listTenantMemorySpaces(pool: pg.Pool, tenantId: string): Promise<string[]> {
  return withTenantTransaction(pool, tenantId, async (client) => {
    const result = await client.query<{ space: string }>(
      "SELECT DISTINCT space FROM memory_spaces WHERE tenant_id = $1",
      [tenantId]
    );
    return result.rows.map((row) => row.space);
  });
}

/** Tabellene de romskopede vedlikeholdssveipene arbeider med, med romkolonnen deres (kun disse kan oppgis til `listSweepSpaces`). */
const SWEEP_TABLE_ROOM_COLUMN = {
  location_observations: "memory_space_id",
  memory_episodes: "space",
  memory_items: "space",
  memory_profiles: "space",
  summaries: "space",
  vision_capture_requests: "memory_space_id",
  vision_event_observations: "memory_space_id",
  vision_inventory_items: "memory_space_id",
  vision_snapshot_tombstones: "memory_space_id",
  vision_snapshots: "memory_space_id"
} as const;
export type SweepTable = keyof typeof SWEEP_TABLE_ROOM_COLUMN;

/**
 * Rommene et vedlikeholdssveip skal gå gjennom for en tenant: rommene med `memory_spaces`-rad, og hvert annet rom der tenanten har minst én rad i en av `tables`. Ingen romskopet tabell har fremmednøkkel til `memory_spaces`
 * (en tenant får normalt rad bare for noen rom), så katalogen alene ville latt radene i de andre rommene bli liggende; slettingen går allerede gjennom alle rom. Hvert rom uten rad sjekkes i sin egen RLS-kontekst (ett rom om
 * gangen, så `health` aldri blandes med andre), og et rom uten noe å gjøre besøkes ikke.
 */
export async function listSweepSpaces(pool: pg.Pool, tenantId: string, tables: readonly SweepTable[]): Promise<string[]> {
  const listed = await listTenantMemorySpaces(pool, tenantId);
  const unlisted = MemorySpaceSchema.options.filter((space) => !listed.includes(space));
  if (unlisted.length === 0) return listed;
  const withRows = await withTenantTransaction(pool, tenantId, async (client) => {
    const found: string[] = [];
    for (const space of unlisted) {
      await client.query("SELECT set_config('jarvis.memory_spaces', $1, true)", [space]);
      for (const table of tables) {
        const { rows } = await client.query(`SELECT 1 FROM ${table} WHERE tenant_id = $1 AND ${SWEEP_TABLE_ROOM_COLUMN[table]} = $2 LIMIT 1`, [tenantId, space]);
        if (rows.length > 0) {
          found.push(space);
          break;
        }
      }
    }
    return found;
  });
  return [...listed, ...withRows];
}
