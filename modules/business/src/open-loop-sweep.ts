import type pg from "pg";
import type { SweepFailureCollector } from "@jarvis/contracts";
import { inOrgRuntime, listBusinessTenantIds, orgRuntimeFailure, redactForLog, sweepTargets } from "@jarvis/core";
import type { OpenLoopService } from "./open-loop-service.ts";
import { ProductUsageService } from "./product-usage-service.ts";
import type { SweepResult } from "./open-loop-types.ts";

/**
 * UA-3 next slice (D-53) §19/§20: periodisk reevaluering av tidsbaserte
 * open-loop-vilkaar (forfalt oppfoelging, stagnert opportunity). Gjenbruker
 * EKSISTERENDE `DailyScheduler` (samme reboot-durable, tenant-uavhengige
 * claim-mekanisme som den personlige daglige briefen) - ingen ny koe.
 * Denne funksjonen er selve "deliver"-callbacken scheduleren kaller: den
 * itererer alle bedrifts-tenants og kjoerer en full sweep for hver, bounded
 * (LIMIT 200 tenants), tenant-scoped, trygg aa kjoere flere ganger (sweep
 * selv er idempotent - se OpenLoopService.runSweep()).
 *
 * Q-27 (2026-08-18, D-65): tenant-katalogen leses via den DELTE, RLS-trygge
 * `listBusinessTenantIds()` (@jarvis/core) - ALDRI en rå `pool.query`
 * direkte mot `tenants` (som var strukturelt RLS-blind, se D-65).
 */
export async function runOpenLoopSweepForAllTenants(
  pool: pg.Pool,
  openLoops: OpenLoopService,
  failures?: SweepFailureCollector
): Promise<Record<string, SweepResult>> {
  // WP-MC9: fan-out per org (uten installert runtime er begge krokene rene gjennomløp). En policy-ekskludert org er IKKE en feil og får ingen resultatrad;
  // sveipet er et RETENSJONSSVEIP (produktbruk slettes etter 400 dager): for en ekskludert org kjører ikke slettingen (revisjonsraden sier det i klartekst).
  const tenantIds = await sweepTargets("business-open-loop-sweep", () => listBusinessTenantIds(pool, 200));
  const results: Record<string, SweepResult> = {};
  const usage = new ProductUsageService(pool);
  for (const tenantId of tenantIds) {
    try {
      const run = await inOrgRuntime("business-open-loop-sweep", tenantId, async () => {
        // Retensjon av rå produktbruk-hendelser (400 dager) er et EGET steg (PR #326, F6): tidligere kjørte den kun inne i churn-detektoren, så en kastende tidligere detektor i samme sveip hoppet over slettingen.
        // Best effort: en feil her stopper hverken sveipet eller de andre tenantene, men meldes (D-227/D-442).
        try {
          await usage.purgeExpired(tenantId, "business");
        } catch (err) {
          console.error(JSON.stringify({ msg: "product_usage_purge_failed", tenant_id: tenantId, error: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200) }));
          failures?.record(tenantId, err);
        }
        try {
          results[tenantId] = await openLoops.runSweep(tenantId, "business");
        } catch (err) {
          // Én tenant sin sweep-feil skal aldri velte hele sveipet for andre tenants -
          // isolasjonen er UENDRET, kun stillheten var feilen (D-227, samme anti-mønster-klasse som D-218-222).
          console.error(JSON.stringify({
            msg: "open_loop_sweep_tenant_failed", tenant_id: tenantId,
            error: err instanceof Error ? err.message : String(err)
          }));
          failures?.record(tenantId, err);
          results[tenantId] = { detected: 0, updated: 0, auto_resolved: 0 };
        }
      });
      if (!run.ran) continue;
    } catch (err) {
      // WP-MC9: kroppen over har egne try-blokker, så hit kommer kun den typede runtime-feilen (`org_facts_unavailable`): bokføres som en FEIL (D-442). Alt annet kastes videre som før.
      console.error(JSON.stringify({ msg: "open_loop_sweep_org_runtime_failed", tenant_id: tenantId, error: redactForLog(orgRuntimeFailure(err).message, 300) }));
      failures?.record(tenantId, err, "org_runtime");
      results[tenantId] = { detected: 0, updated: 0, auto_resolved: 0 };
    }
  }
  return results;
}
