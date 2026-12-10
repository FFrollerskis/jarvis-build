/**
 * Test-support-grensen for @jarvis/core (D-139 A.4).
 *
 * Denne barrelen er BEVISST ikke re-eksportert fra `@jarvis/core`. Alt her er
 * Node-spesifikk testinfrastruktur (node:net, node:fs, node:child_process) og
 * hoerer ikke hjemme i produksjons-API-et eller i kjernens avhengighetsgraf.
 * Den naas kun via subpath-en `@jarvis/core/testing`.
 */
export * from "./ephemeral-range.ts";
export * from "./port-lease.ts";
export * from "./embedded-postgres.ts";
// WP-MC8a (HF3 MC-8 del a): schemaklassifisering, migrasjonslint og negativ org-A/B-fixture (kun verktøy/test; ingen runtime-kode).
export * from "./schema-classes/index.ts";
// WP-MC4a (HF3 MC-4 del a): testsink for device trust-signaler (ingen database).
export * from "./device-trust-sink.ts";
// WP-MC4b (HF3 MC-4 del b): testmottakere for Company Lock- og recovery-signaler (ingen database).
export * from "./company-lock-sinks.ts";
export * from "./recovery-fakes.ts";
// WP-MC5b (HF3 MC-5 del b): testimplementasjonene av portene i vault v2 (registerleser, revisjon, signaler, maskinidentitet, hvelv) ligger i `modules/core/test/support/vault-v2-fakes.ts`, IKKE her (d396/A-M2a: de leverer verdier og tokens uten bevis).
