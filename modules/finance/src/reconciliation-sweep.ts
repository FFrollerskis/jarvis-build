import type pg from "pg";
import type { SweepFailureCollector } from "@jarvis/contracts";
import { inOrgRuntime, listBusinessTenantIds, redactForLog, sweepTargets } from "@jarvis/core";
import { FinanceAlertChannelNotConfiguredError, type FinanceReconciliationService, type ReconciliationReport } from "./reconciliation.ts";
import { sweepFreezeGate, withOwnerFinanceTenant, type FinanceSweepOptions } from "./owner-scope.ts";

/**
 * WP-F1 (D-462, UA-6 akseptanse): planlagt avstemmingssveip for ALLE bedrifts-tenants - SAMME reboot-durable `DailyScheduler`-mekanisme og «for-alle-tenants»-mønster
 * som `runStripePaymentSyncForAllTenants()`/`runNeonomicsSweepForAllTenants()` (ingen ny scheduler-arkitektur). Kjøres ETTER leverandørsynkene (Stripe/Vipps/Neonomics
 * kl. 3, utgifter kl. 4) og FØR open-loop-sveipet (kl. 6), slik at ferske utfall er avstemt og `RECONCILE_*`-flaggene er satt når avviksflaten leser dem.
 *
 * DORMANT uten credentials: den lokale delen krever ingen; Fiken-delen hoppes over synlig (`checks.fiken`). En tenant uten betalinger gir en tom, rask kjøring.
 * Observasjon og varsel - ALDRI en korreksjon eller en pengehandling.
 */
export async function runFinanceReconciliationForAllTenants(
  pool: pg.Pool, service: FinanceReconciliationService, failures?: SweepFailureCollector, options: FinanceSweepOptions = {}
): Promise<Record<string, Pick<ReconciliationReport, "run_id" | "checks" | "findings_open" | "findings_new" | "findings_reopened" | "findings_resolved" | "notified">>> {
  // WP-MC9: fan-out per org (uten installert runtime er begge krokene rene gjennomløp). En policy-ekskludert org er IKKE en feil og får ingen resultatrad.
  // WP-WIRE-FIN: en eiertenant som kun er med på grunn av eiervalget avstemmes uten Fiken (legitimasjonen er global og ikke bundet til den). Bedriftstenantene er uendret.
  const withoutFiken = new Set<string>();
  const tenantIds = await sweepTargets("finance-reconcile-sweep", async () => {
    const business = await listBusinessTenantIds(pool, 200);
    const all = withOwnerFinanceTenant(business, options.ownerFinanceTenantId);
    for (const id of all) if (!business.includes(id)) withoutFiken.add(id);
    return all;
  });
  const results: Record<string, Pick<ReconciliationReport, "run_id" | "checks" | "findings_open" | "findings_new" | "findings_reopened" | "findings_resolved" | "notified">> = {};
  for (const tenantId of tenantIds) {
    try {
      const run = await inOrgRuntime("finance-reconcile-sweep", tenantId, async () => {
        // Eierens frys av Fiken: leverandørlesingen hoppes over (synlig i `checks.fiken`), den lokale avstemmingen kjører. Kan frysen ikke leses, hoppes den også over, men vises med egen status.
        let unreadable = false;
        const stopped = !withoutFiken.has(tenantId) && (await sweepFreezeGate(options, "fiken", tenantId, failures, () => { unreadable = true; })());
        const report = await service.reconcileFinance(tenantId, "business", "sweep", {
          deferAlert: true, skipFiken: withoutFiken.has(tenantId), ...(stopped ? (unreadable ? { fikenFreezeUnreadable: true } : { fikenFrozen: true }) : {})
        });
        // En Fiken-lesing som feilet er IKKE en fullført dag for den delen av avstemmingen (D-442): meld den til sveip-oppsamleren, men la resten stå.
        const fiken = report.checks["fiken"];
        if (typeof fiken === "string" && fiken.startsWith("failed:")) failures?.record(tenantId, `Fiken-avstemming feilet (${fiken})`, "fiken");
        return report;
      });
      if (!run.ran) continue;
      const report = run.value;
      results[tenantId] = {
        run_id: report.run_id, checks: report.checks, findings_open: report.findings_open, findings_new: report.findings_new,
        findings_reopened: report.findings_reopened, findings_resolved: report.findings_resolved, notified: report.notified
      };
      // Varselet går til EIEREN med eierens identitet, ikke på vegne av organisasjonen: det leveres ETTER og UTENFOR org-konteksten (porten nekter ellers et kall med en annen tenants identitet).
      // Et ulevert varsel er en feil i kjøringen (nytt forsøk), unntatt når kanalen ikke er satt opp (hoppet over: et nytt forsøk kan ikke lykkes). Det blir uansett stående til det kommer frem.
      const delivery = await service.deliverPendingAlert(tenantId, "business", report.run_id);
      results[tenantId] = { ...results[tenantId]!, notified: delivery.notified };
      if (delivery.error instanceof FinanceAlertChannelNotConfiguredError) {
        console.log(JSON.stringify({ msg: "finance_reconcile_alert_skipped_not_configured", tenant_id: tenantId, reason: redactForLog(delivery.error.message, 120) }));
      } else if (delivery.error !== undefined) failures?.record(tenantId, delivery.error, "notify");
    } catch (err) {
      // Én tenant sin feil skal aldri velte sveipet for andre tenants - isolasjonen er uendret, kun stillheten var feilen (D-227).
      console.error(JSON.stringify({
        msg: "finance_reconcile_sweep_tenant_failed", tenant_id: tenantId, error: redactForLog(err instanceof Error ? err.message : String(err), 200)
      }));
      failures?.record(tenantId, err);
    }
  }
  return results;
}
