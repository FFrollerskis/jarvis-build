/**
 * @jarvis/outcome-ledger (WP-EV11, HF2 EV-11): utfalls- og evidenslageret. LESE-FLATEN: kausalitets- og påstandsvakten (rene funksjoner), erfaringshistorikken (rådgivende), personvernvakten (tverr-rom deny-all, `health`/`guest` aldri lærbare),
 * lese-implementasjonen (ett (tenant, rom) per kall), eksporten og oppbevaringens konfigurasjon.
 * SKRIVE-FLATEN (`OutcomeRecorder`, oppbevaringsjobben) ligger bevisst IKKE her: den nås kun via subpath-en `@jarvis/outcome-ledger/writer`, og bare de listede kallerne kan importere den (importgraf-vakten i
 * `test/wpev11-importgraph.test.ts`). `modules/{policy,tool-gateway}` importerer aldri denne pakken. Lageret er EVIDENS, aldri myndighet: ingenting her gir en rettighet, et budsjett, et autonominivå eller en modellvei.
 * DORMANT: ingen kjøretidsimportør uten flagget `JARVIS_EV_OUTCOME_LEDGER` (apps/api).
 */
export * from "./errors.ts";
export * from "./causality.ts";
export * from "./experience.ts";
export * from "./privacy.ts";
export * from "./retention-config.ts";
export { exportOutcomeLedger, SCAN_CHUNK, type ExportActor, type ExportOptions } from "./export.ts";
export { PgOutcomeLedgerReader, assessObservations, MAX_PAGE, OBSERVATION_SCAN_CAP, STRATEGY_DECISION_CAP, SUCCESS_OUTCOME_CAP, type AssessedObservation, type OutcomeSuccessTaskReader } from "./reader.ts";
