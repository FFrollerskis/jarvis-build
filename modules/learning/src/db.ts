// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { LEARNING_SPACES, type LearningClient } from "./types.ts";

/** Minneområdene erfaringsregisteret kan se (RLS): aldri helse eller gjesterom, heller ikke i kildespørringene som har områdepolicy (situasjonsloggen). Settes per transaksjon (`set_config(..., true)`). */
export async function setLearningSpaces(client: LearningClient): Promise<void> {
  await client.query("SELECT set_config('jarvis.memory_spaces', $1, true)", [LEARNING_SPACES.join(",")]);
}
