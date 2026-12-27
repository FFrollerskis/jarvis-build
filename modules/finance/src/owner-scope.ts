// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import type { MemorySpace } from "@jarvis/contracts";
import { withMemoryTransaction } from "@jarvis/memory";

/**
 * WP-WIRE-FIN (hull 2): eierens primærtenant (`kind = 'person'`) er ikke en bedriftstenant, så `listBusinessTenantIds` utelot den - og eierens egne betalinger ble aldri
 * synket, utgiftssveipet eller avstemt. De daglige finansjobbene tar den med når den er oppgitt (kun med eierbetalinger på, `apps/api/src/main.ts`).
 * Kryss-tenant-isolasjonen er uendret: hver tenant kjøres i sin egen org- og RLS-kontekst, og kun den ENE oppgitte eier-tenanten legges til.
 */
export interface FinanceSweepOptions {
  /** Eierens tenant, i tillegg til bedriftstenantene. Utelatt = kun bedriftstenantene (uendret). */
  readonly ownerFinanceTenantId?: string;
}

export function withOwnerFinanceTenant(businessTenantIds: readonly string[], ownerTenantId?: string): string[] {
  if (ownerTenantId === undefined || ownerTenantId === "" || businessTenantIds.includes(ownerTenantId)) return [...businessTenantIds];
  return [ownerTenantId, ...businessTenantIds];
}

/**
 * WP-WIRE-FIN (hull 3): hvilke av de oppgitte rommene en betalingsintensjon ligger i, i ÉN tenant (RLS på tenant OG rom). Ren lesing av rom-kolonnen; ingen beløp, mottaker eller referanser.
 */
export async function findPaymentIntentSpaces(pool: pg.Pool, tenantId: string, paymentIntentId: string, spaces: readonly MemorySpace[]): Promise<MemorySpace[]> {
  return withMemoryTransaction(pool, tenantId, [...spaces], async (client) => {
    const { rows } = await client.query(
      "SELECT memory_space_id FROM payment_intents WHERE tenant_id = $1 AND payment_intent_id = $2 AND memory_space_id = ANY($3::text[])", [tenantId, paymentIntentId, [...spaces]]
    );
    return rows.map((r) => (r as { memory_space_id: MemorySpace }).memory_space_id);
  });
}
