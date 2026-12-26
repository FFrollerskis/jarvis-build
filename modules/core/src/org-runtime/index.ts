// WP-MC9 (HF3 MC-9): agent-runtime per organisasjon og miljø (kontekst, avgjørelse, sveipregister, planlegger, installasjon, porten i ToolGateway). DORMANT bak `JARVIS_MC_PER_ORG_FANOUT`: kun `apps/api/src/org-runtime-wiring.ts` installerer en runtime, og bare med flagget på.
// Kontekstinngangen `runInOrgRuntime` (scope.ts) er BEVISST ikke offentlig API (fiksrunde 1, F4): kun `inOrgRuntime` i install.ts setter en org-kontekst. En navngitt liste (aldri `export *`) holder den ute, og en vakt i `apps/api/test/wpmc9-guards.test.ts` feller all annen bruk i produksjonskode.
export { OrgRuntimeError, isOrgRuntimeError, currentOrgRuntime } from "./scope.ts";
export * from "./decision.ts";
export * from "./sweep-registry.ts";
export * from "./facts.ts";
export { ORG_FACTS_TIMEOUT_BOUNDS, ORG_FACTS_TIMEOUT_MS, OrgFactsConfigError, OrgFactsTimeoutError } from "./timebox.ts";
export * from "./planner.ts";
export * from "./install.ts";
export * from "./gate.ts";
