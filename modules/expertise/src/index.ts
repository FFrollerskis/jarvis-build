/**
 * `@jarvis/expertise` (WP-EX0a/EX0c, HF4 EX-0): rent bibliotek - typer, algebraer, porter og policyer for kuraterte, versjonerte, rettighetsmerkede ekspertpakker.
 * Ingen DB, ingen runtime-kobling, ingen modellkall, ingen nye flagg, ingen importoer i apps/*. Alle senere EX-pakker (registry EX0b, verktoy EX1, anskaffelse EX3 ...)
 * importerer typene og portene herfra. Pakken legger KUN til skjema, adaptere og policy: ingen ny tenancy-, Policy Gateway-, sverm-, Eval Lab-, freshness-monitor-, ACL-
 * eller credential-modell (D-EX-01, plan kap. 2).
 *
 * Den offentlige flaten er en EKSPLISITT liste (A-L9/B-L8), ikke `export *`: en ny eksport i en modul blir ikke offentlig av seg selv, og `test/public-surface.test.ts` laaser listen
 * (en ny eller fjernet eksport krever en bevisst endring her OG i listen i den testen). Hver modul sine eksporter staar i ett `export { ... }` (verdier) og ett `export type { ... }` (typer) under.
 */
export {
  ID_PATTERN, IdSchema, IsoDateSchema, IsoDateTimeSchema, JURISDICTION_PATTERN, JurisdictionSchema, LANGUAGE_PATTERN, LanguageSchema, MAX_ECHO_CHARS, REF_PATTERN,
  RefSchema, SHA256_HEX_PATTERN, Sha256HexSchema, VERSION_ID_PATTERN, VersionIdSchema, assertValidNow, deepFreeze, hasControlCharacters, isValidIsoDate,
  isValidIsoDateTime, isoToMs, locatorIssue, refKind, safeIssueMessage, sanitizeEcho, sortedUnique, stringSet, textSchema
} from "./primitives.ts";

export {
  PACK_SCOPES, SCOPE_BREADTH, ceilingLeq, ceilingMeet, fitsCeiling, isPackScope, scopeLeq, scopeMeet
} from "./scope.ts";
export type {
  PackScope, ScopeCeiling
} from "./scope.ts";

export {
  CLEAN_TAINT, EVIDENCE_CLASSES, EXPECTED_ORIGIN_KIND, EvidenceClassSchema, INTERNAL_EVIDENCE_CLASSES, TAINT_RESTRICTIONS, TaintLabelSchema, ceilingOfTaint,
  classCeiling, combineAllTaints, combineTaint, evidenceClassRank, isInternalClass, makeTaint, strictestClass, taintEquals, taintLeq, taintOfLabel
} from "./evidence.ts";
export type {
  EvidenceClass, Taint, TaintLabel, TaintRestriction
} from "./evidence.ts";

export {
  REDISTRIBUTION_LEVELS, RIGHTS_PURPOSES, RIGHT_STATES, SourceRightsSchema, evaluateSourceRights, exportDenied, isLicenseExpired, isReviewOverdue,
  redistributionCeiling, retentionPolicyOf, shareCeilingOfRights
} from "./rights.ts";
export type {
  RedistributionLevel, RetentionPolicy, RightState, RightsContext, RightsDecision, RightsPurpose, RightsReason, SourceRights
} from "./rights.ts";

export {
  ACQUISITION_MODES, CHANGE_REASONS, CHANGE_TYPES, CLAIM_KINDS, CONDITION_OPS, ChangelogEntrySchema, ChecklistItemSchema, ChecklistSchema, ClaimSchema,
  ConditionSchema, DecisionNodeSchema, DecisionTreeSchema, ESCALATIONS, EVAL_SUITE_KINDS, EvalDeclarationSchema, EvalSuiteRefSchema, ExampleSchema,
  ExpertManifestSchema, ExpertPackSchema, KNOWN_UNKNOWN_KINDS, KnownUnknownSchema, PACK_SCHEMA_VERSION, PackScopeRefSchema, PackScopeSchema, ProcedureSchema,
  ProcedureStepSchema, RISK_CLASSES, SOURCE_KINDS, SOURCE_PRIMACY, SourceSchema, TOOL_ACTION_PATTERN, TOOL_ID_PATTERN, TOOL_NECESSITY, ToolRequirementSchema,
  ToolRequirementsSchema, decisionTreeGraphIssues
} from "./pack-schema.ts";
export type {
  AcquisitionMode, ChangelogEntry, Checklist, Claim, DecisionTree, EvalDeclaration, EvalSuiteKind, EvalSuiteRef, Example, ExpertManifest, ExpertPack, ExpertRisk,
  KnownUnknown, PackScopeRef, Procedure, Source, ToolRequirements
} from "./pack-schema.ts";

export {
  findAuthorityKeys, isAuthorityKey, normalizeKey
} from "./authority-keys.ts";
export type {
  AuthorityKeyFinding, AuthorityKeyFindingReason
} from "./authority-keys.ts";

export {
  CanonicalizationError, PACK_HASH_DOMAIN, canonicalJson, canonicalPackJson, sha256Hex, versionIdOf, versionIdOfPack
} from "./canonical.ts";
export type {
  CanonErrorCode
} from "./canonical.ts";

export {
  KNOWLEDGE_LAYERS, LayerViolationError, asCompanyKnowledge, asCurrentContext, asExpertise, asMemory, assertLayer, composeContext, containsPackContent, crossLayer,
  isKnowledgeLayer, isLayerItem, tagLayer
} from "./layers.ts";
export type {
  AnyLayerItem, ContextBundle, ContextParts, CrossLayerResult, KnowledgeLayer, LayerItem
} from "./layers.ts";

export {
  analyzeProvenance, audienceFor, audienceOfScope, audienceViolations, deriveClaim, deriveMaxPackScope, itemKeyString, itemScopeBelowAudience, packScopeAllowed,
  taintOfSource
} from "./provenance.ts";
export type {
  AudienceRef, AudienceRefsInput, AudienceViolation, AudienceViolationCode, DeriveClaimInput, ItemKey, ItemKind, ItemProvenance, ProvenanceReport
} from "./provenance.ts";

export {
  GATE_RULE_REFERENCE, eligibleScopes, evaluateGlobalPublication, evaluatePublication, parseExpertPack
} from "./publication-gate.ts";
export type {
  GateRule, GateViolation, PublicationContext, PublicationDecision
} from "./publication-gate.ts";

export { lostWithCaveats } from "./caveats.ts";

export {
  audienceOfContext, exportPack, filterPackByRights, findExportLeaks
} from "./export-filter.ts";
export type {
  ExcludedItem, FilterContext, FilterPurpose, FilterResult
} from "./export-filter.ts";

export {
  catalogFromEntries, validatePackToolRequirements, validateToolRequirements
} from "./tool-requirements.ts";
export type {
  CapabilityCatalog, CapabilityCatalogEntry, ResolvedToolRequirement, ToolRequirementFinding, ToolRequirementFindingCode, ToolRequirementsOptions,
  ToolRequirementsValidation
} from "./tool-requirements.ts";

export {
  STRUCTURAL_MARKER_IDS, VERBATIM_WINDOW_CHARS, decodeTagCharacters, findVerbatimSourceText, foldForScan, hasTagCharacters, ingestRadarItem, neutralizeText,
  quarantineRawText, sanitizeUntrustedText, scanForInjection, scanQuarantined, stripInvisible
} from "./injection-port.ts";
export type {
  InjectionScan, InvisibleMode, NeutralizeAction, NeutralizedText, QuarantinedText, StripResult, VerbatimFinding
} from "./injection-port.ts";

export {
  MAX_COMPILE_FIELD_CHARS, compileDraftPack
} from "./compile-gate.ts";
export type {
  CompileOptions, CompileReport, CompileResult, CompileStage, CompileViolation, NeutralizedField, RejectedField
} from "./compile-gate.ts";

export {
  DEFAULT_SUITE_OPS, SUITE_CATEGORIES, buildScopeRightsSuite, planScopeRightsSuite, runScopeRightsSuite
} from "./scope-rights-suite.ts";
export type {
  BuildOptions, CaseOutcome, CaseResult, ScopeRightsSuite, SuiteCase, SuiteCategory, SuiteOps, SuiteReport, SuiteSampling
} from "./scope-rights-suite.ts";

export {
  CONFIDENCE_MULTIPLIER, FRESHNESS_EVENTS, FRESHNESS_STATES, FRESHNESS_TRANSITIONS, FreshnessSnapshotSchema, INITIAL_FRESHNESS_STATE, MAX_FRESHNESS_WINDOW_DAYS,
  assessFreshness, evaluateFreshness, freshnessUsePolicy, transitionFreshness
} from "./freshness.ts";
export type {
  FreshnessAssessment, FreshnessBlockReason, FreshnessEvent, FreshnessSnapshot, FreshnessState, FreshnessUsePolicy, FreshnessWarning, TransitionResult
} from "./freshness.ts";

export {
  CatalogEntrySchema, REJECTION_PRIORITY, RouteTaskSchema, RouterCallerSchema, ScopeCeilingSchema, jurisdictionCovers, routeExperts
} from "./router.ts";
export type {
  CatalogEntry, Rejection, RejectionCode, RouteContext, RouteDecision, RouteTask, RouterCaller, Selection, TaskRefusal
} from "./router.ts";

export {
  CACHE_KEY_DOMAIN, CACHE_KEY_PATTERN, CACHE_KEY_PREFIX, ExpertCacheKeyPartsSchema, MAX_CACHE_TTL_SECONDS, OrgIdentitySchema, SLICE_PATTERN, buildExpertCacheKey,
  cacheKeysToInvalidate, resolveCacheHit
} from "./cache-key.ts";
export type {
  CacheEntry, CacheKeyErrorCode, CacheKeyResult, CacheLookup, CacheMissReason, ExpertCacheKeyParts, OrgIdentity
} from "./cache-key.ts";

export {
  CLOSURE_REQUIREMENTS, RECALL_REASONS, USAGE_KINDS, UsageEventSchema, evaluateRecallClosure, impactScore, planRecall
} from "./recall.ts";
export type {
  CacheRefLike, ClosureEvaluation, ClosureRequirement, DerivedArtifactRef, ImpactFlag, ImpactPriority, ImpactRow, RecallAction, RecallEvidence, RecallPlan,
  RecallReason, RecallTarget, UsageEvent, UsageKind
} from "./recall.ts";

export {
  AllocationSchema, BILLING_SCOPE_TYPES, FundingInputSchema, assertFundingMatches, evaluateJobFunding, isValidatedFunding, requireValidatedFunding
} from "./funding.ts";
export type {
  Allocation, BillingScopeType, FundingDecision, FundingInput, FundingIssue, FundingIssueCode, ValidatedFunding
} from "./funding.ts";

export {
  DependencyContractSchema, EVIDENCE_REF_PATTERN, FALLBACK_MODES, PhaseRequirementSchema, SEMVER_PATTERN, compareSemver, evaluatePhaseGate, parseSemver
} from "./dependency-contract.ts";
export type {
  Blocker, BlockerCode, DependencyContract, FallbackMode, PhaseGateDecision, PhaseGateOptions, PhaseRequirement
} from "./dependency-contract.ts";

export {
  ADVERSARIAL_KINDS, ANCHOR_KINDS, BuilderSchema, DEFAULT_EVAL_POLICY, DossierSuiteSchema, EvalDossierSchema, GraderSchema, HumanReviewSchema, MODEL_NAME_PATTERN,
  SuiteDefinitionSchema, SuiteResultSchema, SuiteReviewSchema, SuiteTaskSchema, assertSuiteNotEasier, evaluateEvalPublication, isIndependentGrader, strengthenPolicy,
  suiteDigest
} from "./eval-gate.ts";
export type {
  AdversarialKind, Builder, EvalDossier, EvalGateDecision, EvalGateOptions, EvalPolicy, EvalViolation, EvalViolationCode, Grader, IndependenceVerdict, SuiteChange,
  SuiteDefinition, SuiteTask
} from "./eval-gate.ts";

export { INJECTION_RULE_IDS, scanInjectionDeep } from "./injection-scanner.ts";
export { VERIFICATION_RULES, checkPackForUse, verifyExpertPack } from "./verification.ts";
export type {
  PackUseCheck, PackUseWithheld, SupportEvaluator, SupportEvidence, SupportResult, VerificationContext, VerificationFinding, VerificationReport, VerificationRule
} from "./verification.ts";
export { INJECTION_REVIEW_OUTCOMES, INJECTION_REVIEW_TASK, runInjectionReview } from "./injection-review.ts";
export type {
  InjectionReviewContext, InjectionReviewFlag, InjectionReviewOutcome, InjectionReviewRequest, InjectionReviewResponse, InjectionReviewResult, InjectionReviewer
} from "./injection-review.ts";
