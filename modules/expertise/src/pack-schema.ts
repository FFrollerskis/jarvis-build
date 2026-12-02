import { z } from "zod";
import { EXPECTED_ORIGIN_KIND, EvidenceClassSchema, TaintLabelSchema, isInternalClass } from "./evidence.ts";
import {
  IdSchema,
  IsoDateSchema,
  IsoDateTimeSchema,
  JurisdictionSchema,
  LanguageSchema,
  RefSchema,
  Sha256HexSchema,
  VersionIdSchema,
  isoToMs,
  locatorIssue,
  refKind,
  stringSet,
  textSchema
} from "./primitives.ts";
import { SourceRightsSchema } from "./rights.ts";
import { PACK_SCOPES } from "./scope.ts";

/**
 * WP-EX0a (K1, X16, D-EX-06): ekspertpakke-skjemaet (plan kap. 10). ALLE objekter er `.strict()`: en ukjent noekkel avvises, saa en pakke kan aldri baere
 * `tools_granted`/`budget`/`credentials`/`authority`/`policy_override` e.l. (X57/N08, se `authority-keys.ts`). Pakkeinnhold er DATA - aldri en privilegert instruks:
 * verktoykrav er deklarative `(tool_id, action)`-par, prosedyrer og beslutningstraer er typede felt, og all fritekst skannes av injeksjonsporten (`injection-port.ts`).
 *
 * Ett pakkeskjema (PC7): domenepakkene i de tilstoetende programplanene og ekspertpakkene er ett og samme skjema, eid av EX.
 * Mengde-felt (jurisdiksjoner, referanser, tagger) normaliseres til sortert/unik og id-noeklede samlinger sorteres paa id, saa to likeverdige pakker gir samme versjons-ID (K2).
 */
export const PACK_SCHEMA_VERSION = "expert-pack/1" as const;

export const RISK_CLASSES = Object.freeze(["low", "medium", "high"] as const);
export type ExpertRisk = (typeof RISK_CLASSES)[number];
export const ACQUISITION_MODES = Object.freeze(["manual_curated", "assisted_research", "swarm_acquisition"] as const);
export type AcquisitionMode = (typeof ACQUISITION_MODES)[number];

export const PackScopeSchema = z.enum(PACK_SCOPES);

/**
 * Hvilket scope pakken har, og hvem som eier det. `access_ref` er en ugjennomsiktig referanse til en MC-styrt rollemengde (restricted); pakken lister ALDRI roller selv
 * (ingen parallell ACL-modell, N03).
 */
export const PackScopeRefSchema = z
  .object({
    kind: PackScopeSchema,
    owner_ref: RefSchema.nullable(),
    company_ref: RefSchema.nullable(),
    access_ref: RefSchema.nullable()
  })
  .strict()
  .superRefine((s, ctx) => {
    const issue = (path: string, message: string): void => {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
    };
    const owner = s.owner_ref === null ? null : refKind(s.owner_ref);
    const company = s.company_ref === null ? null : refKind(s.company_ref);
    switch (s.kind) {
      case "global":
        if (s.owner_ref !== null) issue("owner_ref", "global_has_no_owner");
        if (s.company_ref !== null) issue("company_ref", "global_has_no_company");
        break;
      case "empire":
        if (owner !== "empire") issue("owner_ref", "empire_scope_requires_empire_owner");
        if (s.company_ref !== null) issue("company_ref", "empire_scope_has_no_company");
        break;
      case "company":
        if (owner !== "company") issue("owner_ref", "company_scope_requires_company_owner");
        if (s.company_ref !== s.owner_ref) issue("company_ref", "company_ref_must_equal_owner_ref");
        break;
      case "business_unit":
        if (owner !== "bu") issue("owner_ref", "business_unit_scope_requires_bu_owner");
        if (company !== "company") issue("company_ref", "business_unit_scope_requires_company_ref");
        break;
      case "restricted":
        if (owner !== "company") issue("owner_ref", "restricted_scope_requires_company_owner");
        if (s.company_ref !== s.owner_ref) issue("company_ref", "company_ref_must_equal_owner_ref");
        if (s.access_ref === null) issue("access_ref", "restricted_scope_requires_access_ref");
        break;
      case "private":
        if (owner !== "user") issue("owner_ref", "private_scope_requires_user_owner");
        if (s.company_ref !== null && company !== "company") issue("company_ref", "company_ref_must_be_company");
        break;
    }
    if (s.kind !== "restricted" && s.access_ref !== null) issue("access_ref", "access_ref_only_for_restricted");
  });
export type PackScopeRef = z.infer<typeof PackScopeRefSchema>;

/** expert.json: stabil identitet, scope, anskaffelsesmodus og policy-metadata. Ingen fritekst utover tittelen. */
export const ExpertManifestSchema = z
  .object({
    schema_version: z.literal(PACK_SCHEMA_VERSION),
    expert_id: IdSchema,
    title: textSchema(160),
    domain: IdSchema,
    jurisdictions: stringSet(JurisdictionSchema, { min: 1, max: 30 }),
    risk_class: z.enum(RISK_CLASSES),
    acquisition_mode: z.enum(ACQUISITION_MODES),
    scope: PackScopeRefSchema,
    language: LanguageSchema,
    /** Domenets freshness-vindu i dager (planen spesifiserer ikke vinduene per domene; her er de eksplisitte per pakke). */
    freshness_window_days: z.number().int().min(1).max(3650),
    previous_version_id: VersionIdSchema.nullable()
  })
  .strict();
export type ExpertManifest = z.infer<typeof ExpertManifestSchema>;

export const SOURCE_KINDS = Object.freeze(["official_primary", "standard_body", "licensed_database", "secondary_publication", "company_internal", "user_provided", "web_other"] as const);
export const SOURCE_PRIMACY = Object.freeze(["primary", "secondary", "tertiary"] as const);

/**
 * sources/: proveniens, primaerhet, rettigheter og datoer. Raatekst er ALDRI med (kun sjekksum og en ugjennomsiktig karantene-referanse): raa kildetekst forblir i karantene (X17).
 */
export const SourceSchema = z
  .object({
    source_id: IdSchema,
    title: textSchema(240),
    kind: z.enum(SOURCE_KINDS),
    primacy: z.enum(SOURCE_PRIMACY),
    locator: z.string().min(1).max(500),
    publisher: textSchema(160).nullable(),
    published_at: IsoDateSchema.nullable(),
    retrieved_at: IsoDateTimeSchema,
    checksum_sha256: Sha256HexSchema,
    quarantine_ref: IdSchema.nullable(),
    evidence_class: EvidenceClassSchema,
    origin_ref: RefSchema.nullable(),
    /** Eksplisitt MC cross-org-deling som gjoer en intern kilde til `internal_empire_shared`. Paakrevd for den klassen, forbudt ellers. */
    share_ref: RefSchema.nullable(),
    rights: SourceRightsSchema
  })
  .strict()
  .superRefine((s, ctx) => {
    const issue = (path: string, message: string): void => {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
    };
    const expected = EXPECTED_ORIGIN_KIND[s.evidence_class];
    const kind = s.origin_ref === null ? null : refKind(s.origin_ref);
    if (expected === null && s.origin_ref !== null) issue("origin_ref", "origin_ref_not_allowed_for_class");
    if (expected !== null && kind !== expected) issue("origin_ref", `origin_ref_must_be_${expected}`);
    if (s.evidence_class === "internal_empire_shared" && s.share_ref === null) issue("share_ref", "empire_shared_requires_share_ref");
    if (s.evidence_class !== "internal_empire_shared" && s.share_ref !== null) issue("share_ref", "share_ref_only_for_empire_shared");
    if (s.evidence_class === "licensed_restricted" && s.rights.license_id === null) issue("rights", "licensed_restricted_requires_license_id");
    if (s.kind === "company_internal" && !isInternalClass(s.evidence_class)) issue("evidence_class", "company_internal_kind_requires_internal_class");
    if (isInternalClass(s.evidence_class) && s.kind !== "company_internal" && s.kind !== "user_provided") issue("kind", "internal_class_requires_internal_kind");
    const locator = locatorIssue(s.locator);
    if (locator !== null) issue("locator", locator);
  });
export type Source = z.infer<typeof SourceSchema>;

/** Felles proveniensfelt for alt som baerer innhold (claims har i tillegg `derived_from`). */
const provenanceShape = {
  claim_refs: stringSet(IdSchema, { max: 100 }),
  evidence_refs: stringSet(IdSchema, { max: 100 }),
  taint: TaintLabelSchema,
  evidence_scope: PackScopeSchema
};

export const CLAIM_KINDS = Object.freeze(["fact", "rule", "definition", "heuristic", "summary", "metric"] as const);

/** knowledge/: typede claims. Ingen selvrapportert konfidens (konfidens er metrikk-utledet, plan kap. 15). */
export const ClaimSchema = z
  .object({
    claim_id: IdSchema,
    kind: z.enum(CLAIM_KINDS),
    statement: textSchema(2000),
    jurisdictions: stringSet(JurisdictionSchema, { min: 1, max: 30 }),
    as_of: IsoDateSchema,
    valid_from: IsoDateSchema.nullable(),
    valid_until: IsoDateSchema.nullable(),
    evidence_refs: stringSet(IdSchema, { max: 100 }),
    derived_from: stringSet(IdSchema, { max: 100 }),
    taint: TaintLabelSchema,
    evidence_scope: PackScopeSchema,
    tags: stringSet(IdSchema, { max: 30 })
  })
  .strict()
  .superRefine((c, ctx) => {
    if (c.evidence_refs.length + c.derived_from.length === 0) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["evidence_refs"], message: "claim_without_provenance" });
    if (c.valid_from !== null && c.valid_until !== null) {
      const a = isoToMs(c.valid_from);
      const b = isoToMs(c.valid_until);
      if (a !== null && b !== null && a > b) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["valid_until"], message: "valid_until_before_valid_from" });
    }
  });
export type Claim = z.infer<typeof ClaimSchema>;

/** procedures/: strukturerte prosedyrer som DATA - aldri system-/utvikler-/verktoyinstruksjoner. Stegrekkefoelgen er signifikant og bevares. */
export const ProcedureStepSchema = z.object({ step_id: IdSchema, text: textSchema(600), claim_refs: stringSet(IdSchema, { max: 50 }) }).strict();
export const ProcedureSchema = z
  .object({
    procedure_id: IdSchema,
    title: textSchema(160),
    purpose: textSchema(500),
    jurisdictions: stringSet(JurisdictionSchema, { min: 1, max: 30 }),
    as_of: IsoDateSchema,
    preconditions: z.array(textSchema(300)).max(20),
    steps: z.array(ProcedureStepSchema).min(1).max(60),
    ...provenanceShape
  })
  .strict()
  .superRefine((p, ctx) => {
    const ids = p.steps.map((s) => s.step_id);
    if (new Set(ids).size !== ids.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["steps"], message: "duplicate_step_id" });
    const refs = new Set([...p.claim_refs, ...p.steps.flatMap((s) => s.claim_refs)]);
    if (refs.size + p.evidence_refs.length === 0) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["claim_refs"], message: "procedure_without_provenance" });
  });
export type Procedure = z.infer<typeof ProcedureSchema>;

export const CONDITION_OPS = Object.freeze(["eq", "neq", "lt", "lte", "gt", "gte", "in", "exists"] as const);
const ScalarSchema = z.union([z.string().max(100), z.number().finite(), z.boolean()]);

/** Typet betingelse - ingen uttrykksstreng og ingen kode. Kjoeretiden avgjoer fortsatt tillatelser/handlinger. */
export const ConditionSchema = z
  .object({
    fact: IdSchema,
    op: z.enum(CONDITION_OPS),
    value: z.union([ScalarSchema, z.array(z.union([z.string().max(100), z.number().finite()])).max(20), z.null()])
  })
  .strict()
  .superRefine((c, ctx) => {
    const isArray = Array.isArray(c.value);
    if (c.op === "in" && !isArray) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["value"], message: "in_requires_array" });
    if (c.op === "exists" && c.value !== null) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["value"], message: "exists_requires_null" });
    if (c.op !== "in" && c.op !== "exists" && (isArray || c.value === null)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["value"], message: "scalar_required" });
  });

export const ESCALATIONS = Object.freeze(["none", "professional_verification", "owner_confirmation"] as const);
export const DecisionNodeSchema = z
  .object({
    node_id: IdSchema,
    kind: z.enum(["question", "outcome"]),
    text: textSchema(400),
    branches: z.array(z.object({ when: ConditionSchema, next_node_id: IdSchema }).strict()).max(20),
    /** Eksplisitt eskalering for utfall (X58): profesjonell verifisering foer bindende handling. Spoersmaal har alltid `none`. */
    escalation: z.enum(ESCALATIONS)
  })
  .strict()
  .superRefine((n, ctx) => {
    if (n.kind === "question" && n.branches.length === 0) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["branches"], message: "question_requires_branches" });
    if (n.kind === "question" && n.escalation !== "none") ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["escalation"], message: "escalation_only_on_outcome" });
    if (n.kind === "outcome" && n.branches.length > 0) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["branches"], message: "outcome_has_no_branches" });
  });

/** Grafintegritet: unike noder, gyldig rot, kun kjente mål, ingen sykluser, alt nåbart fra roten (en uforstaaelig graf er aldri «typed»). */
export function decisionTreeGraphIssues(rootId: string, nodes: ReadonlyArray<z.infer<typeof DecisionNodeSchema>>): string[] {
  const issues: string[] = [];
  const byId = new Map(nodes.map((n) => [n.node_id, n]));
  if (byId.size !== nodes.length) issues.push("duplicate_node_id");
  if (!byId.has(rootId)) issues.push("root_not_found");
  for (const n of nodes) for (const b of n.branches) if (!byId.has(b.next_node_id)) issues.push(`unknown_target:${n.node_id}->${b.next_node_id}`);
  if (issues.length > 0) return issues;
  const state = new Map<string, 1 | 2>();
  const visit = (id: string): void => {
    const s = state.get(id);
    if (s === 2) return;
    if (s === 1) {
      issues.push(`cycle:${id}`);
      return;
    }
    state.set(id, 1);
    for (const b of byId.get(id)?.branches ?? []) visit(b.next_node_id);
    state.set(id, 2);
  };
  visit(rootId);
  for (const n of nodes) if (!state.has(n.node_id)) issues.push(`unreachable:${n.node_id}`);
  if (!nodes.some((n) => n.kind === "outcome")) issues.push("no_outcome");
  return issues;
}

export const DecisionTreeSchema = z
  .object({
    tree_id: IdSchema,
    title: textSchema(160),
    root_node_id: IdSchema,
    jurisdictions: stringSet(JurisdictionSchema, { min: 1, max: 30 }),
    as_of: IsoDateSchema,
    nodes: z.array(DecisionNodeSchema).min(2).max(200),
    ...provenanceShape
  })
  .strict()
  .superRefine((t, ctx) => {
    for (const msg of decisionTreeGraphIssues(t.root_node_id, t.nodes)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["nodes"], message: msg });
    if (t.claim_refs.length + t.evidence_refs.length === 0) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["claim_refs"], message: "tree_without_provenance" });
  })
  .transform((t) => ({ ...t, nodes: [...t.nodes].sort((a, b) => cmp(a.node_id, b.node_id)) }));
export type DecisionTree = z.infer<typeof DecisionTreeSchema>;

export const ExampleSchema = z
  .object({ example_id: IdSchema, title: textSchema(160), text: textSchema(1500), ...provenanceShape })
  .strict()
  .superRefine((e, ctx) => {
    if (e.claim_refs.length + e.evidence_refs.length === 0) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["claim_refs"], message: "example_without_provenance" });
  });
export type Example = z.infer<typeof ExampleSchema>;

export const ChecklistItemSchema = z.object({ item_id: IdSchema, text: textSchema(300), claim_refs: stringSet(IdSchema, { max: 50 }) }).strict();
export const ChecklistSchema = z
  .object({ checklist_id: IdSchema, title: textSchema(160), items: z.array(ChecklistItemSchema).min(1).max(100), ...provenanceShape })
  .strict()
  .superRefine((c, ctx) => {
    const ids = c.items.map((i) => i.item_id);
    if (new Set(ids).size !== ids.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["items"], message: "duplicate_item_id" });
    const refs = new Set([...c.claim_refs, ...c.items.flatMap((i) => i.claim_refs)]);
    if (refs.size + c.evidence_refs.length === 0) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["claim_refs"], message: "checklist_without_provenance" });
  });
export type Checklist = z.infer<typeof ChecklistSchema>;

/** known_unknowns/: hull, omstridte tolkninger og usikkerhet. Har egen proveniens slik at et hull avledet av en begrenset kilde ikke lekker via eksport. */
export const KNOWN_UNKNOWN_KINDS = Object.freeze(["gap", "disputed", "uncertain"] as const);
export const KnownUnknownSchema = z
  .object({
    unknown_id: IdSchema,
    kind: z.enum(KNOWN_UNKNOWN_KINDS),
    description: textSchema(500),
    jurisdictions: stringSet(JurisdictionSchema, { min: 1, max: 30 }),
    ...provenanceShape
  })
  .strict()
  .superRefine((k, ctx) => {
    if (k.claim_refs.length + k.evidence_refs.length === 0) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["claim_refs"], message: "known_unknown_without_provenance" });
  });
export type KnownUnknown = z.infer<typeof KnownUnknownSchema>;

/**
 * tools/requirements.json: DEKLARATIVE krav `(tool_id, action)` - ingen fritekst, ingen direktiver. Policy Gateway er autoritativ; et krav gir aldri en rettighet (K7).
 * Moenstrene speiler identifikatorene i `capabilities`/ToolManifest (`tool_id` med `_`/`-`, `action` snake_case).
 */
export const TOOL_ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
export const TOOL_ACTION_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
export const TOOL_NECESSITY = Object.freeze(["required", "optional"] as const);
export const ToolRequirementSchema = z
  .object({
    tool_id: z.string().regex(TOOL_ID_PATTERN, "invalid_tool_id"),
    action: z.string().regex(TOOL_ACTION_PATTERN, "invalid_tool_action"),
    necessity: z.enum(TOOL_NECESSITY)
  })
  .strict();
export const ToolRequirementsSchema = z
  .object({ requirements: z.array(ToolRequirementSchema).max(50) })
  .strict()
  .superRefine((t, ctx) => {
    const keys = t.requirements.map((r) => `${r.tool_id}.${r.action}`);
    if (new Set(keys).size !== keys.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["requirements"], message: "duplicate_requirement" });
  })
  .transform((t) => ({ requirements: [...t.requirements].sort((a, b) => cmp(`${a.tool_id}.${a.action}`, `${b.tool_id}.${b.action}`)) }));
export type ToolRequirements = z.infer<typeof ToolRequirementsSchema>;

/**
 * evals/: DEKLARASJON av hvilke eval-suiter pakken staar til ansvar for (suite-id, versjon, digest, art) - aldri resultater og aldri holdout-innhold. Resultater peker paa versjons-ID-en og
 * lagres utenfor innholdshashen (ellers ville ID-en vaere sirkulaer og kunne endres etter publisering); holdouts holdes utenfor pakkebygging (plan kap. 15). `suite_digest` binder deklarasjonen
 * til en bestemt suite-definisjon, saa en lettere suite ikke kan byttes inn i etterkant (se `eval-gate.ts`).
 */
export const EVAL_SUITE_KINDS = Object.freeze(["domain_coverage", "factual", "security_injection", "scope_rights", "holdout_anchored"] as const);
export type EvalSuiteKind = (typeof EVAL_SUITE_KINDS)[number];
export const EvalSuiteRefSchema = z
  .object({
    suite_id: IdSchema,
    suite_version: z.number().int().min(1).max(1_000_000),
    suite_digest: Sha256HexSchema,
    kind: z.enum(EVAL_SUITE_KINDS)
  })
  .strict();
export type EvalSuiteRef = z.infer<typeof EvalSuiteRefSchema>;
export const EvalDeclarationSchema = z
  .object({ suites: z.array(EvalSuiteRefSchema).max(50) })
  .strict()
  .superRefine((e, ctx) => {
    const ids = e.suites.map((s) => s.suite_id);
    if (new Set(ids).size !== ids.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["suites"], message: "duplicate_suite_id" });
  })
  .transform((e) => ({ suites: [...e.suites].sort((a, b) => cmp(a.suite_id, b.suite_id)) }));
export type EvalDeclaration = z.infer<typeof EvalDeclarationSchema>;

/** changelog/: STRUKTURERT versjonshistorikk (ingen fritekst: ingenting som kan lekke skjult kildemateriale eller baere instruksjoner). */
export const CHANGE_TYPES = Object.freeze(["created", "claims_added", "claims_changed", "claims_removed", "sources_changed", "procedures_changed", "rights_changed", "scope_changed", "correction", "recall_replacement"] as const);
export const CHANGE_REASONS = Object.freeze(["initial", "source_update", "error_correction", "scope_change", "rights_change", "freshness_refresh", "recall_replacement"] as const);
export const ChangelogEntrySchema = z
  .object({
    change_id: IdSchema,
    at: IsoDateSchema,
    change_type: z.enum(CHANGE_TYPES),
    reason_code: z.enum(CHANGE_REASONS),
    affected_ids: stringSet(IdSchema, { max: 200 }),
    from_version_id: VersionIdSchema.nullable()
  })
  .strict();
export type ChangelogEntry = z.infer<typeof ChangelogEntrySchema>;

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const dupIds = (ids: readonly string[]): string[] => ids.filter((id, i) => ids.indexOf(id) !== i);

/** Kryssreferanse-integritet for hele pakken. Hvert funn blir en zod-issue med sti (strukturert, aldri stille). */
function checkPackIntegrity(pack: PackInput, ctx: z.RefinementCtx): void {
  const issue = (path: (string | number)[], message: string): void => {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
  };
  const collections: Array<[string, string[]]> = [
    ["sources", pack.sources.map((s) => s.source_id)],
    ["claims", pack.claims.map((c) => c.claim_id)],
    ["procedures", pack.procedures.map((p) => p.procedure_id)],
    ["decision_trees", pack.decision_trees.map((t) => t.tree_id)],
    ["examples", pack.examples.map((e) => e.example_id)],
    ["checklists", pack.checklists.map((c) => c.checklist_id)],
    ["known_unknowns", pack.known_unknowns.map((k) => k.unknown_id)],
    ["changelog", pack.changelog.map((c) => c.change_id)]
  ];
  for (const [name, ids] of collections) for (const d of new Set(dupIds(ids))) issue([name], `duplicate_id:${d}`);

  const sourceIds = new Set(pack.sources.map((s) => s.source_id));
  const claimIds = new Set(pack.claims.map((c) => c.claim_id));
  const checkRefs = (path: (string | number)[], claimRefs: readonly string[], evidenceRefs: readonly string[]): void => {
    for (const r of claimRefs) if (!claimIds.has(r)) issue([...path, "claim_refs"], `unknown_claim_ref:${r}`);
    for (const r of evidenceRefs) if (!sourceIds.has(r)) issue([...path, "evidence_refs"], `unknown_source_ref:${r}`);
  };

  pack.claims.forEach((c, i) => {
    for (const r of c.evidence_refs) if (!sourceIds.has(r)) issue(["claims", i, "evidence_refs"], `unknown_source_ref:${r}`);
    for (const r of c.derived_from) {
      if (r === c.claim_id) issue(["claims", i, "derived_from"], `self_derivation:${r}`);
      else if (!claimIds.has(r)) issue(["claims", i, "derived_from"], `unknown_claim_ref:${r}`);
    }
  });
  // Avledningsgrafen maa vaere asyklisk (taint beregnes ved traversering; en syklus er alltid en feil).
  const derivation = new Map(pack.claims.map((c) => [c.claim_id, c.derived_from]));
  const state = new Map<string, 1 | 2>();
  const visit = (id: string): void => {
    const s = state.get(id);
    if (s === 2) return;
    if (s === 1) {
      issue(["claims"], `derivation_cycle:${id}`);
      return;
    }
    state.set(id, 1);
    for (const next of derivation.get(id) ?? []) if (claimIds.has(next)) visit(next);
    state.set(id, 2);
  };
  for (const id of claimIds) visit(id);

  pack.procedures.forEach((p, i) => {
    checkRefs(["procedures", i], p.claim_refs, p.evidence_refs);
    p.steps.forEach((s, j) => {
      for (const r of s.claim_refs) if (!claimIds.has(r)) issue(["procedures", i, "steps", j, "claim_refs"], `unknown_claim_ref:${r}`);
    });
  });
  pack.decision_trees.forEach((t, i) => checkRefs(["decision_trees", i], t.claim_refs, t.evidence_refs));
  pack.examples.forEach((e, i) => checkRefs(["examples", i], e.claim_refs, e.evidence_refs));
  pack.checklists.forEach((c, i) => {
    checkRefs(["checklists", i], c.claim_refs, c.evidence_refs);
    c.items.forEach((it, j) => {
      for (const r of it.claim_refs) if (!claimIds.has(r)) issue(["checklists", i, "items", j, "claim_refs"], `unknown_claim_ref:${r}`);
    });
  });
  pack.known_unknowns.forEach((k, i) => checkRefs(["known_unknowns", i], k.claim_refs, k.evidence_refs));
}

const packObject = z
  .object({
    expert: ExpertManifestSchema,
    sources: z.array(SourceSchema).max(2000),
    claims: z.array(ClaimSchema).min(1).max(5000),
    procedures: z.array(ProcedureSchema).max(500),
    decision_trees: z.array(DecisionTreeSchema).max(200),
    examples: z.array(ExampleSchema).max(500),
    checklists: z.array(ChecklistSchema).max(500),
    tool_requirements: ToolRequirementsSchema,
    known_unknowns: z.array(KnownUnknownSchema).max(500),
    evals: EvalDeclarationSchema,
    changelog: z.array(ChangelogEntrySchema).min(1).max(1000)
  })
  .strict();
type PackInput = z.output<typeof packObject>;

const byKey = <T>(key: (v: T) => string) => (list: readonly T[]): T[] => [...list].sort((a, b) => cmp(key(a), key(b)));

/** Kanonisk rekkefoelge: id-noeklede samlinger sorteres paa id; changelog paa (dato, id). Stegrekkefoelge, sjekklisterekkefoelge og forgreningsrekkefoelge er signifikante og beholdes. */
function canonicalPackOrder(pack: PackInput): PackInput {
  return {
    ...pack,
    sources: byKey<PackInput["sources"][number]>((s) => s.source_id)(pack.sources),
    claims: byKey<PackInput["claims"][number]>((c) => c.claim_id)(pack.claims),
    procedures: byKey<PackInput["procedures"][number]>((p) => p.procedure_id)(pack.procedures),
    decision_trees: byKey<PackInput["decision_trees"][number]>((t) => t.tree_id)(pack.decision_trees),
    examples: byKey<PackInput["examples"][number]>((e) => e.example_id)(pack.examples),
    checklists: byKey<PackInput["checklists"][number]>((c) => c.checklist_id)(pack.checklists),
    known_unknowns: byKey<PackInput["known_unknowns"][number]>((k) => k.unknown_id)(pack.known_unknowns),
    changelog: byKey<PackInput["changelog"][number]>((c) => `${c.at}|${c.change_id}`)(pack.changelog)
  };
}

export const ExpertPackSchema = packObject.superRefine(checkPackIntegrity).transform(canonicalPackOrder);
export type ExpertPack = z.output<typeof ExpertPackSchema>;
