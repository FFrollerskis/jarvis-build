/**
 * @jarvis/outcome-ledger/writer (WP-EV11): SKRIVE-FLATEN. Her ligger det som kan FLYTTE en tilstand i lageret: `OutcomeRecorder` (skriveporten) og `runOutcomeRetention` (sletting av gamle beslutningstrær).
 * Subpath-en finnes for at lese-flaten (`@jarvis/outcome-ledger`, `@jarvis/contracts`) aldri skal kunne bringe skrivekoden med seg: CI-1/JX/EX og rapportseksjonen importerer aldri denne filen.
 * Importgraf-vakten (`test/wpev11-importgraph.test.ts`) lister de ENESTE tillatte importørene (`apps/api/src/outcome-ledger-wiring.ts` og projektoren); `modules/{policy,tool-gateway}` importerer aldri pakken.
 */
export { OutcomeRecorder } from "./recorder.ts";
export { runOutcomeRetention, type RetentionOptions, type RetentionResult } from "./retention.ts";
