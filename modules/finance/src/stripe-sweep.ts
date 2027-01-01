import type pg from "pg";
import type { SweepFailureCollector } from "@jarvis/contracts";
import { inOrgRuntime, listBusinessTenantIds, redactForLog, sweepTargets } from "@jarvis/core";
import type { FinanceService } from "./service.ts";
import type { StripeProviderAnomalyDetectionResult } from "./types.ts";
import { sweepFreezeGate, withOwnerFinanceTenant, type FinanceSweepOptions } from "./owner-scope.ts";

export interface StripePaymentSyncResult {
  sync: { synced: number; failed: number };
  anomalies: StripeProviderAnomalyDetectionResult;
}

/**
 * D-109 (UA-6 Slice 3) §15: periodisk Stripe-utfallssynk/-avviksdeteksjon
 * for ALLE bedrifts-tenants - SAMME reboot-durable `DailyScheduler`-
 * mekanisme og "for-alle-tenants"-mønster som
 * `runFinanceSpendIntegritySweepForAllTenants()`/
 * `runOpenLoopSweepForAllTenants()` - ingen ny scheduler-arkitektur.
 * Tenant-katalogen leses via den DELTE, RLS-trygge `listBusinessTenantIds()`
 * (@jarvis/core, Q-27) - ALDRI en rå spørring direkte mot `tenants`.
 * Kjøres FØR `finance-spend-integrity-sweep` (kl. 03, mot kl. 04) slik at
 * ferske Stripe-utfall er tilgjengelige når resten av finans-sveipet
 * kjører samme morgen.
 */
export async function runStripePaymentSyncForAllTenants(pool: pg.Pool, financeService: FinanceService, failures?: SweepFailureCollector, options: FinanceSweepOptions = {}): Promise<Record<string, StripePaymentSyncResult>> {
  // WP-MC9: fan-out per org (uten installert runtime er begge krokene rene gjennomløp). En policy-ekskludert org er IKKE en feil og får ingen resultatrad.
  const tenantIds = await sweepTargets("stripe-payment-sync", async () => withOwnerFinanceTenant(await listBusinessTenantIds(pool, 200), options.ownerFinanceTenantId));
  const results: Record<string, StripePaymentSyncResult> = {};
  for (const tenantId of tenantIds) {
    try {
      await inOrgRuntime("stripe-payment-sync", tenantId, async () => {
        // Eierens frys stopper leverandørkallet; avviksdeteksjonen under er lokal og kjører uansett.
        const frozen = sweepFreezeGate(options, "stripe", tenantId, failures);
        const sync = (await frozen()) ? { synced: 0, failed: 0 } : await financeService.syncPendingStripePayments(tenantId, "business", frozen);
        // D-442: tjenesten fanger per-betalings-feil og returnerer kun et tall - en leverandørnedetid ({synced:0, failed:n}) skal ikke bokføres som en fullført dag.
        if (sync.failed > 0) failures?.record(tenantId, `${sync.failed} betaling(er) kunne ikke synkes`, "payments");
        const anomalies = await financeService.runProviderAnomalyDetection(tenantId, "business");
        results[tenantId] = { sync, anomalies };
      });
    } catch (err) {
      // Én tenant sin sveip-feil skal aldri velte hele sveipet for andre tenants -
      // isolasjonen er UENDRET, kun stillheten var feilen (D-227, samme anti-mønster-klasse som D-218-222).
      console.error(JSON.stringify({
        msg: "stripe_sweep_tenant_failed", tenant_id: tenantId,
        error: redactForLog(err instanceof Error ? err.message : String(err), 300)
      }));
      failures?.record(tenantId, err);
      results[tenantId] = { sync: { synced: 0, failed: 0 }, anomalies: { payment_intent_flags_added: 0, refund_flags_added: 0, flags_cleared: 0 } };
    }
  }
  return results;
}
