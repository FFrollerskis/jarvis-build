// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { LEARNING_SPACES, type LearningClient } from "./types.ts";

/** Minneområdene erfaringsregisteret kan se (RLS): aldri helse eller gjesterom, heller ikke i kildespørringene som har områdepolicy (situasjonsloggen). Settes per transaksjon (`set_config(..., true)`). */
export async function setLearningSpaces(client: LearningClient): Promise<void> {
  await client.query("SELECT set_config('jarvis.memory_spaces', $1, true)", [LEARNING_SPACES.join(",")]);
}

/**
 * Én skriver om gangen i registeret for tenanten: en projeksjonsrunde og en «glem dette» holder begge denne til transaksjonen er ferdig, så en glemt erfaring aldri kan skrives tilbake av en runde som leste
 * kilderaden før glemmingen. Tas ETTER slettevernet (begge holder det delt, så rekkefølgen kan ikke gi vranglås).
 */
export async function lockExperienceLedger(client: LearningClient, tenantId: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`jarvis_experience_projection:${tenantId}`]);
}
