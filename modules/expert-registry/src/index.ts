/**
 * `@jarvis/expert-registry` (WP-EX0b, HF4 EX-0 del b): ekspertregisteret, LESEFLATEN. Registeret er kunnskapens endringsregister (PCF-4-05): `experts`, `expert_versions`, `expert_claims`, `expert_sources`, `expert_evals`, `expert_recall_events`,
 * `expert_usage_events` og den hash-kjedede `expert_version_transitions` (migrasjon 190). Kjerne = Jarvis (`JARVIS_CANONICAL`); ingen leverandør, ingen ny avhengighet.
 *
 * Flatene er delt som i kapabilitetsregisteret (EV18): denne filen har ALDRI skrivefunksjoner. Skrivesti (`registerVersion`) ligger i `./writer` og kan kun importeres av filene importgrafvakten lister. Pakken importerer
 * `@jarvis/expertise` KUN i `expertise-adapter.ts`. Ingen HTTP-rute og ingen jobb. Inngangene er eier-CLI-en (`apps/api/src/expert-registry-main.ts`) og, fra WP-EX1, oppslaget (`lookup.ts`) bak de to lese-verktøyene (`JARVIS_EXPERT_LOOKUP`, AV som
 * standard); bruksregistreringen derfra går gjennom den smale inngangen `./usage`.
 */
export { EXPERTISE_FLAG_NAME, EXPERT_VERIFY_FLAG_NAME, parseExpertiseFlag, parseExpertVerifyFlag } from "./flag.ts";
export type { ExpertiseFlag } from "./flag.ts";

export { REGISTRY_ERROR_CODES, RegistryError, isRegistryError } from "./errors.ts";
export type { RegistryErrorCode } from "./errors.ts";

export { systemClock } from "./ports.ts";
export type { ConstitutionCheck, ConstitutionGatePort, ModelCatalogPort, PublicationAuthorityPort, PublicationAuthorityResult, PublicationProof, PublicationRequest, RegistryClock, RegistryVerification, ScopeCheck, ScopeResolver } from "./ports.ts";

export { PgScopeResolver, companyRefOf } from "./scope-resolver.ts";

export { FRESHNESS_OUTCOMES, TRANSITION_CHAIN_DOMAIN, GENESIS_HASH, firstBrokenSeq, stateOf, transitionEntryHash } from "./chain.ts";
export type { FreshnessOutcome, TransitionKind, VersionState } from "./chain.ts";

export { buildCatalog, exportVersion, freshnessSnapshotOf, listExperts, onlyTenant, previewRoute, registryStatus, showVersion, tenantKnown, verifyRegistry } from "./reader.ts";
export type {
  CatalogResult, ExpertSummary, ExpertVerification, ExportDeps, ExportOptions, ExportResult, ExportVerification, IntegrityProblem, PreviewRouteDeps, PreviewRouteRequest, RegistryReadDeps, RegistryStatus, RoutePreview, TransitionSummary, VerifyResult, VersionDetail, VersionSummary
} from "./reader.ts";

export { readExpertPack, searchExpertPacks, verificationAtUse } from "./lookup.ts";
export type { LookupCaller, LookupDeps, LookupFreshness, LookupHighRisk, LookupRefusal, LookupUse, ReadOutcome, ReadQuery, Refused, SearchOutcome, SearchQuery, SearchResultItem, UseVersion } from "./lookup.ts";
export { LOOKUP_SECTIONS } from "./lookup-content.ts";
export type { LookupSection, LookupUnit, LookupUnitType, SectionCounts, UseExclusions } from "./lookup-content.ts";

export { PACK_SCOPES, RECALL_REASONS, RISK_CLASSES, isPackScope } from "./expertise-adapter.ts";
export type { AudienceRefsInput, CatalogEntry, ExcludedItem, ExpertPack, PackScope, RecallReason, RouteDecision } from "./expertise-adapter.ts";
/** WP-EX4: formen på portene verifikasjonen trenger (uavhengighetsregelen og den valgfrie modellkontrollen); implementeres i apps/api. */
export type { InjectionReviewRequest, InjectionReviewResponse, InjectionReviewer, SupportEvaluator, SupportEvidence, SupportResult } from "./expertise-adapter.ts";

export type { ActorInput } from "./validate.ts";
