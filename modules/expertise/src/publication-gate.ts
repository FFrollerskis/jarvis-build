import { findAuthorityKeys } from "./authority-keys.ts";
import { CLEAN_TAINT, classCeiling, isInternalClass } from "./evidence.ts";
import { ExpertPackSchema, type ExpertPack } from "./pack-schema.ts";
import { assertValidNow, deepFreeze, safeIssueMessage } from "./primitives.ts";
import { analyzeProvenance, audienceFor, audienceViolations, itemScopeBelowAudience, type AudienceRef, type AudienceRefsInput, type ItemKind } from "./provenance.ts";
import { evaluateSourceRights } from "./rights.ts";
import { PACK_SCOPES, fitsCeiling, isPackScope, type PackScope } from "./scope.ts";

/**
 * WP-EX0a (K5, X35, T09, D-EX-07): den globale publiseringsporten - og samme regler for alle andre scope. Global betyr null intern selskapsproveniens i evidensgrafen.
 * Porten er en REN funksjon (ingen I/O, `now` kommer inn): den publiserer ingenting, den sier om en pakke ER BERETTIGET til scopet. Hver feil er strukturert (hvilket element,
 * hvilken regel, hvilke kilder) og porten feiler aldri stille: en pakke som ikke lar seg tolke gir `schema_invalid`, ikke et tomt resultat.
 */
export type GateRule =
  | "schema_invalid"
  | "authority_key_forbidden"
  | "internal_provenance"
  | "restricted_redistribution"
  | "rights_unusable"
  | "scope_exceeds_ceiling"
  | "foreign_origin"
  | "taint_understated"
  | "declared_scope_exceeds_ceiling"
  | "pack_scope_exceeds_item_scope";

/** Hvilken beslutning/regel i planen hver gate-regel haandhever (sporbarhet for review og revisjon). */
export const GATE_RULE_REFERENCE: Readonly<Record<GateRule, string>> = deepFreeze({
  schema_invalid: "D-EX-06 (typet innhold)",
  authority_key_forbidden: "plan kap. 18 (ekspert gir aldri autoritet)",
  internal_provenance: "D-EX-07 (Global = null intern proveniens)",
  restricted_redistribution: "D-EX-09 (redistribusjonsrett)",
  rights_unusable: "D-EX-09 (ukjent/nektet/utloept ==> fail-closed)",
  scope_exceeds_ceiling: "D-EX-07 (pakke-scope = strengeste evidens)",
  foreign_origin: "D-EX-07 (org-isolasjon)",
  taint_understated: "D-EX-07 (taint vaskes ikke av syntese)",
  declared_scope_exceeds_ceiling: "D-EX-07 (claim-scope)",
  pack_scope_exceeds_item_scope: "D-EX-07 (pakke-scope = strengeste claim)"
});

export interface GateViolation {
  rule: GateRule;
  reference: string;
  item_kind: ItemKind | "pack";
  item_id: string | null;
  path: string;
  detail: string;
  /** Kildene (transitivt) som utloeste regelen - for audit. */
  source_ids: string[];
}

export interface PublicationContext {
  now: Date;
  /** Scopet det vurderes mot. Standard: pakkens deklarerte scope. Settes bredere for en scope-utvidelse (f.eks. company -> global). */
  target_scope?: PackScope;
  /**
   * Opake organisasjonsreferanser for MAL-publikummet naar det avviker fra pakkens eget (f.eks. Empire-referansen ved en utvidelse company -> empire). Uten dem er referansene pakkens egne,
   * og en utvidelse feiler lukket (`foreign_origin`) fordi opphavet ikke kan bekreftes.
   */
  audience_refs?: AudienceRefsInput;
}

export interface PublicationDecision {
  ok: boolean;
  target_scope: PackScope | null;
  violations: GateViolation[];
}

const violation = (v: Omit<GateViolation, "reference" | "source_ids"> & { source_ids?: string[] }): GateViolation => ({
  ...v,
  reference: GATE_RULE_REFERENCE[v.rule],
  source_ids: v.source_ids ?? []
});

/** Parser en ukjent pakke: autoritetsnoekler foerst (spesifikk feil), deretter strengt skjema. Aldri stille. */
export function parseExpertPack(raw: unknown): { ok: true; pack: ExpertPack } | { ok: false; violations: GateViolation[] } {
  const keys = findAuthorityKeys(raw);
  if (keys.length > 0) {
    return {
      ok: false,
      violations: keys.map((k) =>
        k.reason === "authority_key"
          ? violation({ rule: "authority_key_forbidden", item_kind: "pack", item_id: null, path: k.path, detail: `forbidden_key:${k.key}` })
          : violation({ rule: "schema_invalid", item_kind: "pack", item_id: null, path: k.path, detail: `structure_${k.reason}` })
      )
    };
  }
  const parsed = ExpertPackSchema.safeParse(raw);
  if (parsed.success) return { ok: true, pack: parsed.data };
  return {
    ok: false,
    violations: parsed.error.issues.map((i) => violation({ rule: "schema_invalid", item_kind: "pack", item_id: null, path: i.path.join("."), detail: safeIssueMessage(i) }))
  };
}

/**
 * Org-isolasjon: intern evidens maa tilhoere den samme eieren som pakken (publikum = pakkens eget scope, men med MAL-scopet som scope naar det er bredere/smalere).
 * Medlemskap (hvem som hoerer til en Empire) avgjoeres av MC, ikke her. Samme funksjon som eksportfilteret bruker (`audienceViolations`).
 */
function foreignOrigins(taint: Parameters<typeof audienceViolations>[0], audience: AudienceRef): string[] {
  return audienceViolations(taint, audience)
    .filter((v) => v.code !== "class_exceeds_audience")
    .map((v) => v.detail);
}

/**
 * Vurderer en (ukjent) pakke mot et mal-scope. `ok` krever NULL feil. Rekkefoelgen paa feilene er stabil (kilder, deretter claims, prosedyrer ...).
 * Ugyldig `now` kaster `RangeError("invalid_now")` (en utloept lisens ville ellers sett gyldig ut). Et ukjent `target_scope` er `schema_invalid` (aldri en stille beslutning mot et scope som ikke finnes).
 */
export function evaluatePublication(input: unknown, ctx: PublicationContext): PublicationDecision {
  assertValidNow(ctx.now);
  const parsed = parseExpertPack(input);
  if (!parsed.ok) return { ok: false, target_scope: ctx.target_scope ?? null, violations: parsed.violations };
  const pack = parsed.pack;
  if (ctx.target_scope !== undefined && !isPackScope(ctx.target_scope)) {
    return { ok: false, target_scope: null, violations: [violation({ rule: "schema_invalid", item_kind: "pack", item_id: null, path: "target_scope", detail: "invalid_target_scope" })] };
  }
  const target = ctx.target_scope ?? pack.expert.scope.kind;
  const audience: AudienceRef = audienceFor(pack.expert.scope, target, ctx.audience_refs);
  const violations: GateViolation[] = [];

  const report = analyzeProvenance(pack, ctx.now);

  // 1. Hver kilde som listes i pakken lagres varig i det scopet: klassen, opphavet og rettighetene maa daekke det (ukjent/nektet/utloept => fail-closed).
  pack.sources.forEach((s, i) => {
    if (isInternalClass(s.evidence_class) && !fitsCeiling(target, classCeiling(s.evidence_class))) {
      violations.push(violation({ rule: "internal_provenance", item_kind: "source", item_id: s.source_id, path: `sources.${i}`, detail: `classes=${s.evidence_class};target=${target}`, source_ids: [s.source_id] }));
    }
    const foreign = foreignOrigins(report.sources.get(s.source_id) ?? CLEAN_TAINT, audience);
    if (foreign.length > 0) {
      violations.push(violation({ rule: "foreign_origin", item_kind: "source", item_id: s.source_id, path: `sources.${i}`, detail: `origins=${foreign.join(",")}`, source_ids: [s.source_id] }));
    }
    const rights = evaluateSourceRights(s.rights, { purpose: "share", now: ctx.now, target_scope: target });
    if (rights.allowed) return;
    const below = rights.reasons.includes("redistribution_below_target");
    const others = rights.reasons.filter((r) => r !== "redistribution_below_target");
    if (below) {
      violations.push(violation({ rule: "restricted_redistribution", item_kind: "source", item_id: s.source_id, path: `sources.${i}.rights`, detail: `redistribution=${s.rights.redistribution};target=${target}`, source_ids: [s.source_id] }));
    }
    if (others.length > 0) {
      violations.push(violation({ rule: "rights_unusable", item_kind: "source", item_id: s.source_id, path: `sources.${i}.rights`, detail: others.join(","), source_ids: [s.source_id] }));
    }
  });

  // 2. Hvert innholdselement (effektiv taint = deklarert + kilder + avledning).
  for (const item of report.items) {
    const path = `${item.key.kind}:${item.key.id}`;
    const base = { item_kind: item.key.kind, item_id: item.key.id, path, source_ids: item.source_ids } as const;

    const internal = item.effective.classes.filter((c) => isInternalClass(c) && !fitsCeiling(target, classCeiling(c)));
    if (internal.length > 0) {
      violations.push(violation({ ...base, rule: "internal_provenance", detail: `classes=${internal.join(",")};target=${target}` }));
    }
    const rightsBelow = item.effective.ceilings.filter((c) => c !== "none" && !fitsCeiling(target, c));
    if (rightsBelow.length > 0) {
      violations.push(violation({ ...base, rule: "restricted_redistribution", detail: `ceilings=${rightsBelow.join(",")};target=${target}` }));
    }
    if (item.effective.ceilings.includes("none")) {
      violations.push(violation({ ...base, rule: "rights_unusable", detail: "a_source_cannot_be_stored_durably" }));
    }
    if (internal.length === 0 && rightsBelow.length === 0 && !item.effective.ceilings.includes("none") && !fitsCeiling(target, item.ceiling)) {
      violations.push(violation({ ...base, rule: "scope_exceeds_ceiling", detail: `ceiling=${item.ceiling};target=${target}` }));
    }
    const foreign = foreignOrigins(item.effective, audience);
    if (foreign.length > 0) {
      violations.push(violation({ ...base, rule: "foreign_origin", detail: `origins=${foreign.join(",")}` }));
    }
    if (item.understated) {
      violations.push(violation({ ...base, rule: "taint_understated", detail: `declared=${item.declared.classes.join(",")};effective=${item.effective.classes.join(",")}` }));
    }
    if (!fitsCeiling(item.evidence_scope, item.ceiling)) {
      violations.push(violation({ ...base, rule: "declared_scope_exceeds_ceiling", detail: `evidence_scope=${item.evidence_scope};ceiling=${item.ceiling}` }));
    }
    if (itemScopeBelowAudience(item.evidence_scope, audience)) {
      violations.push(violation({ ...base, rule: "pack_scope_exceeds_item_scope", detail: `evidence_scope=${item.evidence_scope};target=${target}` }));
    }
  }
  return { ok: violations.length === 0, target_scope: target, violations };
}

/** Bekvemmelighet for den globale porten: er pakken ren nok til aa kalles Global? */
export function evaluateGlobalPublication(input: unknown, ctx: { now: Date }): PublicationDecision {
  return evaluatePublication(input, { now: ctx.now, target_scope: "global" });
}

/** Alle scope en pakke er berettiget til (nyttig for visning og for K9-suiten). Smalest mulig scope (private) er aldri blokkert av proveniens alene. */
export function eligibleScopes(input: unknown, now: Date): PackScope[] {
  assertValidNow(now);
  return PACK_SCOPES.filter((scope) => evaluatePublication(input, { now, target_scope: scope }).ok);
}

