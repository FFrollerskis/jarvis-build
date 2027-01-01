/**
 * `@jarvis/expert-registry/writer` (WP-EX0b): SKRIVEFLATEN. Kun eier-CLI-en (`apps/api/src/expert-registry-cli.ts`) og registerets egne tester importerer denne filen (importgrafvakten i `test/importgraph.test.ts` lister dem eksakt). Ingen rute, ingen
 * modellverktøy og ingen jobb har noen vei hit: en ny skriver er en synlig endring i den listen, ikke en stille import.
 * Del a: `registerVersion` (manual_curated). Del b legger til evalbevis, publisering (alltid med signert v2-godkjenning), ferskhetskontroll og tilbakekalling.
 */
export { MAX_PACK_BYTES, registerVersion } from "./service.ts";
export type { CompileSummary, RegisterRequest, RegisterResult, RegistrationPlan, RegistryWriteDeps, ViolationSummary } from "./service.ts";

export { registerEvalDossier } from "./evals.ts";
export type { EvalDeps, EvalPlan, RegisterEvalRequest, RegisterEvalResult } from "./evals.ts";

export { preparePublication, publishVersion } from "./publish.ts";
export type { PreparePublicationRequest, PreparePublicationResult, PublicationPlan, PublishDeps, PublishRequest, PublishResult } from "./publish.ts";

export { recallVersion, recordFreshnessCheck, recordUsageEvent } from "./lifecycle.ts";
export type { FreshnessCheckRequest, FreshnessCheckResult, FreshnessDeps, LifecycleDeps, RecallRequest, RecallVersionResult, UsageRequest, UsageResult } from "./lifecycle.ts";

/** Håndtaket til karantenert råkildetekst (X17): brukes KUN som input til kompileringen (ordrett-kontrollen); teksten kan ikke leses ut igjen. */
export { quarantineRawText } from "./expertise-adapter.ts";
export type { QuarantinedText } from "./expertise-adapter.ts";
