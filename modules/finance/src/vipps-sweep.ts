import type pg from "pg";
import type { SweepFailureCollector } from "@jarvis/contracts";
import { inOrgRuntime, listBusinessTenantIds, redactForLog, sweepTargets } from "@jarvis/core";
import type { FinanceService } from "./service.ts";
import type { VippsProviderAnomalyDetectionResult } from "./types.ts";
import { sweepFreezeGate, withOwnerFinanceTenant, type FinanceSweepOptions } from "./owner-scope.ts";

export interface VippsPaymentSyncResult {
  sync: { synced: number; failed: number };
  anomalies: VippsProviderAnomalyDetectionResult;
}

/**
 * D-110 (UA-6 Slice 4) §14: periodisk Vipps-utfallssynk/-avviksdeteksjon
 * for ALLE bedrifts-tenants - SAMME reboot-durable `DailyScheduler`-
 * mekanisme og "for-alle-tenants"-mønster som
 * `runStripePaymentSyncForAllTenants()` - ingen ny scheduler-arkitektur.
 * Tenant-katalogen leses via den DELTE, RLS-trygge `listBusinessTenantIds()`
 * (@jarvis/core, Q-27) - ALDRI en rå spørring direkte mot `tenants`.
 */
export async function runVippsPaymentSyncForAllTenants(pool: pg.Pool, financeService: FinanceService, failures?: SweepFailureCollector, options: FinanceSweepOptions = {}): Promise<Record<string, VippsPaymentSyncResult>> {
  // WP-MC9: fan-out per org (uten installert runtime er begge krokene rene gjennomløp). En policy-ekskludert org er IKKE en feil og får ingen resultatrad.
  const tenantIds = await sweepTargets("vipps-payment-sync", async () => withOwnerFinanceTenant(await listBusinessTenantIds(pool, 200), options.ownerFinanceTenantId));
  const results: Record<string, VippsPaymentSyncResult> = {};
  for (const tenantId of tenantIds) {
    try {
      await inOrgRuntime("vipps-payment-sync", tenantId, async () => {
        // Eierens frys stopper leverandørkallet; avviksdeteksjonen under er lokal og kjører uansett.
        const frozen = sweepFreezeGate(options, "vipps", tenantId, failures);
        const sync = (await frozen()) ? { synced: 0, failed: 0 } : await financeService.syncPendingVippsPayments(tenantId, "business", frozen);
        // D-442: tjenesten fanger per-betalings-feil og returnerer kun et tall - en leverandørnedetid ({synced:0, failed:n}) skal ikke bokføres som en fullført dag.
        if (sync.failed > 0) failures?.record(tenantId, `${sync.failed} betaling(er) kunne ikke synkes`, "payments");
        const anomalies = await financeService.runVippsProviderAnomalyDetection(tenantId, "business");
        results[tenantId] = { sync, anomalies };
      });
    } catch (err) {
      // Én tenant sin sveip-feil skal aldri velte hele sveipet for andre tenants -
      // isolasjonen er UENDRET, kun stillheten var feilen (D-227, samme anti-mønster-klasse som D-218-222).
      console.error(JSON.stringify({
        msg: "vipps_sweep_tenant_failed", tenant_id: tenantId,
        error: redactForLog(err instanceof Error ? err.message : String(err), 300)
      }));
      failures?.record(tenantId, err);
      results[tenantId] = { sync: { synced: 0, failed: 0 }, anomalies: { payment_intent_flags_added: 0, capture_flags_added: 0, refund_flags_added: 0, flags_cleared: 0 } };
    }
  }
  return results;
}
