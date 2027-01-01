// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import type { MemorySpace, SweepFailureCollector } from "@jarvis/contracts";
import { redactForLog } from "@jarvis/core";
import { withMemoryTransaction } from "@jarvis/memory";

/**
 * WP-WIRE-FIN (hull 2): eierens primærtenant (`kind = 'person'`) er ikke en bedriftstenant, så `listBusinessTenantIds` utelot den - og eierens egne betalinger ble aldri
 * synket, utgiftssveipet eller avstemt. De daglige finansjobbene tar den med når den er oppgitt (kun med eierbetalinger på, `apps/api/src/main.ts`).
 * Kryss-tenant-isolasjonen er uendret: hver tenant kjøres i sin egen org- og RLS-kontekst, og kun den ENE oppgitte eier-tenanten legges til.
 */
export interface FinanceSweepOptions {
  /** Eierens tenant, i tillegg til bedriftstenantene. Utelatt = kun bedriftstenantene (uendret). */
  readonly ownerFinanceTenantId?: string;
  /** Har eieren frosset connectoren (`stripe`/`vipps`/`neonomics`/`wallester`/`fiken`)? Sveipene kaller leverandørene utenom ToolGateway og må spørre selv. Utelatt = aldri frosset. */
  readonly connectorFrozen?: (connectorId: FinanceSweepConnector) => Promise<boolean>;
}

/** Connectorene finans-sveipene kaller direkte. */
export type FinanceSweepConnector = "stripe" | "vipps" | "neonomics" | "wallester" | "fiken";

/**
 * Sveipets frys-sjekk for én connector i én tenant: `true` = hopp over leverandørkallet (de lokale stegene kjører uansett). Spørres før hver betaling og refusjon i betalingssynkene, før hvert kall per samtykke,
 * konto og kort, og én gang før regnskapslesingen. Én slik operasjon kan selv gjøre flere leverandørkall, og et kall som allerede pågår avbrytes ikke.
 * Når den først har slått til står den slik for denne tenanten, og det logges én linje. Kan frys-tilstanden ikke leses, hoppes det også over (fail closed), feilen meldes så sveipet forsøkes på nytt, og
 * `onUnreadable` kalles (kalleren skal ikke vise det som en frys). En frys er ikke en feil i kjøringen.
 */
export function sweepFreezeGate(options: FinanceSweepOptions, connectorId: FinanceSweepConnector, tenantId: string, failures?: SweepFailureCollector, onUnreadable?: () => void): () => Promise<boolean> {
  let blocked = false;
  return async () => {
    if (blocked || options.connectorFrozen === undefined) return blocked;
    try {
      if (await options.connectorFrozen(connectorId)) {
        blocked = true;
        console.log(JSON.stringify({ msg: "finance_sweep_vendor_calls_skipped_connector_frozen", connector_id: connectorId, tenant_id: tenantId }));
      }
    } catch (err) {
      blocked = true;
      console.error(JSON.stringify({ msg: "finance_sweep_freeze_check_failed", connector_id: connectorId, tenant_id: tenantId, error: redactForLog(err instanceof Error ? err.message : String(err), 200) }));
      failures?.record(tenantId, err, "freeze_check");
      onUnreadable?.();
    }
    return blocked;
  };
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
