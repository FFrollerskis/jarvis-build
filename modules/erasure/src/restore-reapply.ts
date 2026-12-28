import type pg from "pg";
import { setErasureInProgress } from "./context.ts";
import { planScope } from "./plan.ts";
import type { ErasureScope } from "./scope.ts";

/**
 * Gjenanvendelse av en tidligere fullført sletting etter en gjenoppretting (docs/DATA_ERASURE.md §8). Kjøres i KALLERENS transaksjon og rolle og bruker samme plan som den opprinnelige slettingen: kalleren MÅ ha byttet til app-rollen
 * (RLS begrenser omfanget) med triggere på (fremmednøkler og kaskader). Etterpå skal omfanget være tomt; ellers kastes `restore_erasure_incomplete`, så kalleren ruller tilbake.
 * `retained` er kvitteringens liste over det som ble beholdt (`erasure_requests.retained`). CRM-kjernen tas bare når lista finnes og IKKE har `crm_core`: uten liste (eldre kvittering) eller med `crm_core` ble slettingen utført uten CRM,
 * og den skal gjentas, ikke utvides.
 */
export async function reapplyErasureScope(client: pg.PoolClient, scope: ErasureScope, retained: unknown): Promise<Record<string, number>> {
  const includeCrm = Array.isArray(retained) && !retained.some((entry) => (entry as { id?: unknown } | null)?.id === "crm_core");
  await setErasureInProgress(client);
  const done = await planScope(client, "delete", scope, includeCrm);
  const rest = await planScope(client, "count", scope, includeCrm);
  if (Object.values(rest.recordCounts).some((n) => n > 0)) throw new Error("restore_erasure_incomplete");
  return done.recordCounts;
}
