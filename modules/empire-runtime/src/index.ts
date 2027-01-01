export * from "./flag.ts";
export * from "./inventory.ts";
export * from "./inventory-source.ts";
export * from "./store.ts";
export * from "./state-source.ts";
// Kun typer herfra. Verdier (nivålisten, skjemaet) hentes fra `@jarvis/empire`, som er beskyttet mot selv-endring: en verdi re-eksportert her kunne byttes ut uten å røre den beskyttede pakken.
export type { Tier } from "@jarvis/empire";
