/**
 * @jarvis/capability-registry (WP-EV18, HF2 EV-18 del a): registeret over lærte evner. LESE-FLATEN: skill-modellen, klasseberegningen, livssyklusens rene regler, feilkodene, lese-implementasjonen og driftberegningen.
 * SKRIVE-FLATEN (`CapabilityLifecycleService`, seeding) ligger bevisst IKKE her: den nås kun via subpath-en `@jarvis/capability-registry/writer`, og bare de listede kallerne kan importere den (importgraf-vakten i
 * `test/wpev18-importgraph.test.ts`). HF6 og en senere gateway-hook importerer kun `@jarvis/contracts` (aldri denne pakken); `modules/{tool-gateway,policy,core}` importerer den aldri.
 * DORMANT: ingen importør i `apps/*`, ingen flagg; tabellene er tomme til noe kobler registeret.
 */
export * from "./errors.ts";
export * from "./skill.ts";
export * from "./risk.ts";
export * from "./lifecycle.ts";
export * from "./ports.ts";
export * from "./drift.ts";
export { PgCapabilityRegistryReader } from "./reader.ts";
