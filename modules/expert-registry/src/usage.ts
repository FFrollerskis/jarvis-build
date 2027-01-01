/**
 * `@jarvis/expert-registry/usage` (WP-EX1): den ENESTE skrivefunksjonen kjøretiden får. Oppslagsverktøyet (`apps/api/src/expert-lookup-wiring.ts`, importgrafvakten lister det) registrerer at en versjon ble brukt, i samme tenant, før innholdet leveres.
 * Ingen registrering, publisering, tilbakekalling eller ferskhetskontroll går gjennom denne inngangen: de ligger bak `./writer`, som kun eier-CLI-en importerer.
 */
export { recordUsageEvent } from "./lifecycle.ts";
export type { LifecycleDeps, UsageRequest, UsageResult } from "./lifecycle.ts";
