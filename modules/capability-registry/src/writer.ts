/**
 * @jarvis/capability-registry/writer (WP-EV18): SKRIVE-FLATEN. Her ligger det som kan FLYTTE en tilstand: `CapabilityLifecycleService` (registrering, overganger, seeding, verifisering) og `EventWriterPublisher`.
 * Subpath-en finnes for at lese-flaten (`@jarvis/capability-registry`, `@jarvis/contracts`) aldri skal kunne bringe skrivekoden med seg: HF6 (læring) og en senere gateway-hook importerer aldri denne filen.
 * Importgraf-vakten (`test/wpev18-importgraph.test.ts`) lister de ENESTE tillatte importørene; `modules/{tool-gateway,policy,core}` importerer aldri pakken.
 */
export {
  baselineDigest, CapabilityLifecycleService, EventWriterPublisher, supersedeKey,
  type CapabilityLifecycleDeps, type ChainReport, type EventReport, type RegisterResult, type RegisterSkillInput, type RegisterVersionInput, type SeedBaselineInput, type SeedReport, type TransitionInput, type TransitionResult
} from "./service.ts";
