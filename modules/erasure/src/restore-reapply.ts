import type pg from "pg";
import { setErasureInProgress } from "./context.ts";
import { planScope } from "./plan.ts";
import type { ErasureScope } from "./scope.ts";

/**
 * Gjenanvendelse av en tidligere fullført sletting etter en gjenoppretting (docs/DATA_ERASURE.md §8). Kjøres i KALLERENS transaksjon og rolle og bruker samme plan som den opprinnelige slettingen: kalleren MÅ ha byttet til app-rollen
 * (RLS begrenser omfanget) med triggere på (fremmednøkler og kaskader). Etterpå skal omfanget være tomt; ellers kastes `restore_erasure_incomplete`, så kalleren ruller tilbake.
 */
export async function reapplyErasureScope(client: pg.PoolClient, scope: ErasureScope): Promise<Record<string, number>> {
  await setErasureInProgress(client);
  const done = await planScope(client, "delete", scope);
  const rest = await planScope(client, "count", scope);
  if (Object.values(rest.recordCounts).some((n) => n > 0)) throw new Error("restore_erasure_incomplete");
  return done.recordCounts;
}
