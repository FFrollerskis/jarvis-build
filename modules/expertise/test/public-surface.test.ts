import { join } from "node:path";
import { describe, expect, it } from "vitest";
import ts from "typescript";
import * as pkg from "../src/index.ts";
import { PKG } from "./ast-helpers.ts";
import { exportedNamesOf, listFiles, moduleRefs, parseText, read } from "./guard-lib.ts";

/**
 * A-L9 / B-L8 (fiks-runde 1): pakkens OFFENTLIGE flate er en eksplisitt, laast liste i `src/index.ts` (ikke `export *`). En ny eksport i en modul blir ikke offentlig av seg selv: den maa foerst
 * inn i `index.ts` og i listen under (en bevisst, synlig endring i diffen), og en fjernet eller omdoept eksport feiler ogsaa her. Navnelisten dekker verdier OG typer (typer finnes ikke ved
 * kjoering, saa de sjekkes mot kildeteksten).
 */
const LOCKED_SURFACE: readonly string[] = [
  "ACQUISITION_MODES", "ADVERSARIAL_KINDS", "ANCHOR_KINDS", "AcquisitionMode", "AdversarialKind", "Allocation", "AllocationSchema", "AnyLayerItem", "AudienceRef",
  "AudienceRefsInput", "AudienceViolation", "AudienceViolationCode", "AuthorityKeyFinding", "AuthorityKeyFindingReason", "BILLING_SCOPE_TYPES", "BillingScopeType",
  "Blocker", "BlockerCode", "BuildOptions", "Builder", "BuilderSchema", "CACHE_KEY_DOMAIN", "CACHE_KEY_PATTERN", "CACHE_KEY_PREFIX", "CHANGE_REASONS", "CHANGE_TYPES",
  "CLAIM_KINDS", "CLEAN_TAINT", "CLOSURE_REQUIREMENTS", "CONDITION_OPS", "CONFIDENCE_MULTIPLIER", "CacheEntry", "CacheKeyErrorCode", "CacheKeyResult", "CacheLookup",
  "CacheMissReason", "CacheRefLike", "CanonErrorCode", "CanonicalizationError", "CapabilityCatalog", "CapabilityCatalogEntry", "CaseOutcome", "CaseResult",
  "CatalogEntry", "CatalogEntrySchema", "ChangelogEntry", "ChangelogEntrySchema", "Checklist", "ChecklistItemSchema", "ChecklistSchema", "Claim", "ClaimSchema",
  "ClosureEvaluation", "ClosureRequirement", "CompileOptions", "CompileReport", "CompileResult", "CompileStage", "CompileViolation", "ConditionSchema", "ContextBundle",
  "ContextParts", "CrossLayerResult", "DEFAULT_EVAL_POLICY", "DEFAULT_SUITE_OPS", "DecisionNodeSchema", "DecisionTree", "DecisionTreeSchema", "DependencyContract",
  "DependencyContractSchema", "DeriveClaimInput", "DerivedArtifactRef", "DossierSuiteSchema", "ESCALATIONS", "EVAL_SUITE_KINDS", "EVIDENCE_CLASSES",
  "EVIDENCE_REF_PATTERN", "EXPECTED_ORIGIN_KIND", "EvalDeclaration", "EvalDeclarationSchema", "EvalDossier", "EvalDossierSchema", "EvalGateDecision", "EvalGateOptions",
  "EvalPolicy", "EvalSuiteKind", "EvalSuiteRef", "EvalSuiteRefSchema", "EvalViolation", "EvalViolationCode", "EvidenceClass", "EvidenceClassSchema", "Example",
  "ExampleSchema", "ExcludedItem", "ExpertCacheKeyParts", "ExpertCacheKeyPartsSchema", "ExpertManifest", "ExpertManifestSchema", "ExpertPack", "ExpertPackSchema",
  "ExpertRisk", "FALLBACK_MODES", "FRESHNESS_EVENTS", "FRESHNESS_STATES", "FRESHNESS_TRANSITIONS", "FallbackMode", "FilterContext", "FilterPurpose", "FilterResult",
  "FreshnessAssessment", "FreshnessBlockReason", "FreshnessEvent", "FreshnessSnapshot", "FreshnessSnapshotSchema", "FreshnessState", "FreshnessUsePolicy",
  "FreshnessWarning", "FundingDecision", "FundingInput", "FundingInputSchema", "FundingIssue", "FundingIssueCode", "GATE_RULE_REFERENCE", "GateRule", "GateViolation",
  "Grader", "GraderSchema", "HumanReviewSchema", "ID_PATTERN", "INITIAL_FRESHNESS_STATE", "INJECTION_REVIEW_OUTCOMES", "INJECTION_REVIEW_TASK", "INJECTION_RULE_IDS", "INTERNAL_EVIDENCE_CLASSES", "IdSchema", "ImpactFlag", "ImpactPriority",
  "ImpactRow", "IndependenceVerdict", "InjectionReviewContext", "InjectionReviewFlag", "InjectionReviewOutcome", "InjectionReviewRequest", "InjectionReviewResponse", "InjectionReviewResult", "InjectionReviewer", "InjectionScan", "InvisibleMode", "IsoDateSchema", "IsoDateTimeSchema", "ItemKey", "ItemKind", "ItemProvenance",
  "JURISDICTION_PATTERN", "JurisdictionSchema", "KNOWLEDGE_LAYERS", "KNOWN_UNKNOWN_KINDS", "KnowledgeLayer", "KnownUnknown", "KnownUnknownSchema", "LANGUAGE_PATTERN",
  "LanguageSchema", "LayerItem", "LayerViolationError", "MAX_CACHE_TTL_SECONDS", "MAX_COMPILE_FIELD_CHARS", "MAX_ECHO_CHARS", "MAX_FRESHNESS_WINDOW_DAYS",
  "MODEL_NAME_PATTERN", "NeutralizeAction", "NeutralizedField", "NeutralizedText", "OrgIdentity", "OrgIdentitySchema", "PACK_HASH_DOMAIN", "PACK_SCHEMA_VERSION",
  "PACK_SCOPES", "PackScope", "PackScopeRef", "PackScopeRefSchema", "PackScopeSchema", "PackUseCheck", "PackUseWithheld", "PhaseGateDecision", "PhaseGateOptions", "PhaseRequirement",
  "PhaseRequirementSchema", "Procedure", "ProcedureSchema", "ProcedureStepSchema", "ProvenanceReport", "PublicationContext", "PublicationDecision", "QuarantinedText",
  "RECALL_REASONS", "REDISTRIBUTION_LEVELS", "REF_PATTERN", "REJECTION_PRIORITY", "RIGHTS_PURPOSES", "RIGHT_STATES", "RISK_CLASSES", "RecallAction", "RecallEvidence",
  "RecallPlan", "RecallReason", "RecallTarget", "RedistributionLevel", "RefSchema", "RejectedField", "Rejection", "RejectionCode", "ResolvedToolRequirement",
  "RetentionPolicy", "RightState", "RightsContext", "RightsDecision", "RightsPurpose", "RightsReason", "RouteContext", "RouteDecision", "RouteTask", "RouteTaskSchema",
  "RouterCaller", "RouterCallerSchema", "SCOPE_BREADTH", "SEMVER_PATTERN", "SHA256_HEX_PATTERN", "SLICE_PATTERN", "SOURCE_KINDS", "SOURCE_PRIMACY",
  "STRUCTURAL_MARKER_IDS", "SUITE_CATEGORIES", "ScopeCeiling", "ScopeCeilingSchema", "ScopeRightsSuite", "Selection", "Sha256HexSchema", "Source", "SourceRights",
  "SourceRightsSchema", "SourceSchema", "StripResult", "SuiteCase", "SuiteCategory", "SuiteChange", "SuiteDefinition", "SuiteDefinitionSchema", "SuiteOps",
  "SuiteReport", "SuiteResultSchema", "SuiteReviewSchema", "SuiteSampling", "SuiteTask", "SuiteTaskSchema", "SupportEvaluator", "SupportEvidence", "SupportResult", "TAINT_RESTRICTIONS", "TOOL_ACTION_PATTERN",
  "TOOL_ID_PATTERN", "TOOL_NECESSITY", "Taint", "TaintLabel", "TaintLabelSchema", "TaintRestriction", "TaskRefusal", "ToolRequirementFinding",
  "ToolRequirementFindingCode", "ToolRequirementSchema", "ToolRequirements", "ToolRequirementsOptions", "ToolRequirementsSchema", "ToolRequirementsValidation",
  "TransitionResult", "USAGE_KINDS", "UsageEvent", "UsageEventSchema", "UsageKind", "VERBATIM_WINDOW_CHARS", "VERIFICATION_RULES", "VERSION_ID_PATTERN", "ValidatedFunding",
  "VerbatimFinding", "VerificationContext", "VerificationFinding", "VerificationReport", "VerificationRule", "VersionIdSchema", "analyzeProvenance", "asCompanyKnowledge", "asCurrentContext", "asExpertise", "asMemory", "assertFundingMatches", "assertLayer",
  "assertSuiteNotEasier", "assertValidNow", "assessFreshness", "audienceFor", "audienceOfContext", "audienceOfScope", "audienceViolations", "buildExpertCacheKey",
  "buildScopeRightsSuite", "cacheKeysToInvalidate", "canonicalJson", "canonicalPackJson", "catalogFromEntries", "ceilingLeq", "ceilingMeet", "ceilingOfTaint",
  "checkPackForUse", "classCeiling", "combineAllTaints", "combineTaint", "compareSemver", "compileDraftPack", "composeContext", "containsPackContent", "crossLayer",
  "decisionTreeGraphIssues", "decodeTagCharacters", "deepFreeze", "deriveClaim", "deriveMaxPackScope", "eligibleScopes", "evaluateEvalPublication",
  "evaluateFreshness", "evaluateGlobalPublication", "evaluateJobFunding", "evaluatePhaseGate", "evaluatePublication", "evaluateRecallClosure",
  "evaluateSourceRights", "evidenceClassRank", "exportDenied", "exportPack", "filterPackByRights", "findAuthorityKeys", "findExportLeaks", "findVerbatimSourceText",
  "fitsCeiling", "foldForScan", "freshnessUsePolicy", "hasControlCharacters", "hasTagCharacters", "impactScore", "ingestRadarItem", "isAuthorityKey",
  "isIndependentGrader", "isInternalClass", "isKnowledgeLayer", "isLayerItem", "isLicenseExpired", "isPackScope", "isReviewOverdue", "isValidIsoDate",
  "isValidIsoDateTime", "isValidatedFunding", "isoToMs", "itemKeyString", "itemScopeBelowAudience", "jurisdictionCovers", "locatorIssue", "lostWithCaveats", "makeTaint",
  "neutralizeText", "normalizeKey", "packScopeAllowed", "parseExpertPack", "parseSemver", "planRecall", "planScopeRightsSuite", "quarantineRawText",
  "redistributionCeiling", "refKind", "requireValidatedFunding", "resolveCacheHit", "retentionPolicyOf", "routeExperts", "runInjectionReview", "runScopeRightsSuite", "safeIssueMessage",
  "sanitizeEcho", "sanitizeUntrustedText", "scanForInjection", "scanInjectionDeep", "scanQuarantined", "scopeLeq", "scopeMeet", "sha256Hex", "shareCeilingOfRights", "sortedUnique",
  "strengthenPolicy", "strictestClass", "stringSet", "stripInvisible", "suiteDigest", "tagLayer", "taintEquals", "taintLeq", "taintOfLabel", "taintOfSource",
  "textSchema", "transitionFreshness", "validatePackToolRequirements", "validateToolRequirements", "verifyExpertPack", "versionIdOf", "versionIdOfPack"
];

/** Navn en modul bevisst eksporterer uten at de er offentlige (modulens filnavn -> navn). Tom: alt som en modul eksporterer er offentlig. En oppfoering her maa begrunnes i diffen. */
const INTERNAL_EXPORTS: Readonly<Record<string, readonly string[]>> = {
  // WP-EX4: delt traversering av tekstfeltene mellom den deterministiske verifikasjonen og den modellbaserte kontrollen; ikke en offentlig API.
  "verification.ts": ["TextLeaf", "textLeaves"]
};

const indexText = read(join(PKG, "src", "index.ts"));
const moduleFiles = listFiles(join(PKG, "src"), /\.ts$/).filter((f) => !f.endsWith("/index.ts"));

describe("A-L9: den offentlige flaten er en eksplisitt, laast liste", () => {
  it("index.ts har ingen `export *` og ingen `export * as` (ingen stille utvidelse), og hver erklaering har en navngitt liste og en relativ .ts-kilde", () => {
    const sf = parseText(indexText);
    const declarations = sf.statements.filter(ts.isExportDeclaration);
    expect(declarations.length).toBeGreaterThan(30);
    for (const d of declarations) {
      expect(d.exportClause !== undefined && ts.isNamedExports(d.exportClause), indexText.slice(d.pos, d.pos + 60)).toBe(true);
      expect(d.moduleSpecifier !== undefined && ts.isStringLiteral(d.moduleSpecifier) && /^\.\/[a-z0-9-]+\.ts$/.test(d.moduleSpecifier.text)).toBe(true);
    }
    expect(sf.statements.every((s) => ts.isExportDeclaration(s))).toBe(true);
  });

  it("de eksporterte navnene (verdier og typer) er NOEYAKTIG den laaste listen: ingen duplikater, sortert, og ingen stille endring", () => {
    const fromIndex = exportedNamesOf(indexText);
    expect(new Set(fromIndex).size, "duplikat eksport i index.ts").toBe(fromIndex.length);
    expect([...fromIndex].sort()).toEqual([...LOCKED_SURFACE]);
    expect([...LOCKED_SURFACE]).toEqual([...LOCKED_SURFACE].sort());
    expect(new Set(LOCKED_SURFACE).size).toBe(LOCKED_SURFACE.length);
    expect(LOCKED_SURFACE.length).toBe(411);
  });

  it("alle verdi-eksporter finnes ved kjoring, og ingenting utenfor listen er eksportert ved kjoring", () => {
    const runtime = Object.keys(pkg).sort();
    expect(runtime.length).toBeGreaterThan(200);
    expect(runtime.filter((n) => !LOCKED_SURFACE.includes(n))).toEqual([]);
    for (const name of ["evaluatePublication", "evaluateEvalPublication", "planScopeRightsSuite", "sanitizeEcho", "ExpertPackSchema", "DEFAULT_EVAL_POLICY"]) expect(Object.keys(pkg), name).toContain(name);
  });

  it("hver modul sine eksporter er enten i den offentlige listen eller bevisst internt (INTERNAL_EXPORTS): en ny modul-eksport kan ikke bli stille utelatt eller stille offentlig", () => {
    const missing: string[] = [];
    for (const file of moduleFiles) {
      const module = file.slice(file.lastIndexOf("/") + 1);
      const internal = new Set(INTERNAL_EXPORTS[module] ?? []);
      for (const name of exportedNamesOf(read(file))) if (!LOCKED_SURFACE.includes(name) && !internal.has(name)) missing.push(`${module}:${name}`);
    }
    expect(moduleFiles.length).toBeGreaterThanOrEqual(22);
    expect(missing).toEqual([]);
    // Og en intern oppfoering peker paa en eksport som faktisk finnes og ikke samtidig er offentlig.
    for (const [module, names] of Object.entries(INTERNAL_EXPORTS)) {
      const exported = exportedNamesOf(read(join(PKG, "src", module)));
      for (const name of names) {
        expect(exported, `${module}:${name}`).toContain(name);
        expect(LOCKED_SURFACE, `${module}:${name}`).not.toContain(name);
      }
    }
  });

  it("testene importerer fra src/* (ikke fra pakkenavnet), saa flaten kan endres uten at tester brytes av omdoepte reeksporter", () => {
    const tests = listFiles(join(PKG, "test"), /\.test\.ts$/);
    const importingBarrel = tests.filter((f) => /from "\.\.\/src\/index\.ts"/.test(read(f))).map((f) => f.slice(f.lastIndexOf("/") + 1));
    // Kun flate-testen og frysevakten (som maa se HELE kjoeretidsflaten: hver eksportert tabell skal vaere frosset) leser selve barrelen.
    expect(importingBarrel).toEqual(["guards-frozen.test.ts", "public-surface.test.ts"]);
    // AST (ikke tekst: positive kontroller i vaktene har pakkenavnet i strenger): ingen test har en faktisk import av pakkenavnet.
    const importingPackage = tests.filter((f) => moduleRefs(read(f)).some((r) => r.specifier !== null && (r.specifier === "@jarvis/expertise" || r.specifier.startsWith("@jarvis/expertise/"))));
    expect(importingPackage).toEqual([]);
  });
});
