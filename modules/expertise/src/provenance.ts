import {
  CLEAN_TAINT,
  ceilingOfTaint,
  classCeiling,
  combineAllTaints,
  combineTaint,
  evidenceClassRank,
  isInternalClass,
  makeTaint,
  strictestClass,
  taintOfLabel,
  type Taint,
  type TaintLabel
} from "./evidence.ts";
import type { Claim, ExpertPack, PackScopeRef, Source } from "./pack-schema.ts";
import { assertValidNow, refKind, sortedUnique } from "./primitives.ts";
import { exportDenied, shareCeilingOfRights } from "./rights.ts";
import { ceilingMeet, fitsCeiling, scopeLeq, scopeMeet, type PackScope, type ScopeCeiling } from "./scope.ts";

/**
 * WP-EX0a (K4, X34, D-EX-07): proveniensgrafen for en pakke. Taint beregnes fra DREIE KILDER og kan bare stramme inn:
 *   effektiv taint(claim) = deklarert etikett  UNION  taint(kilder den siterer)  UNION  effektiv taint(claims den er avledet fra).
 * En omskrevet eller sammenfattet claim beholder dermed taint fra kildene (`derived_from`/`evidence_refs`), uansett hva forfatteren deklarerer. Alt som baerer innhold
 * (prosedyrer, traer, eksempler, sjekklister, kjente ukjente) arver taint fra claims/kilder det refererer til.
 */
export type ItemKind = "source" | "claim" | "procedure" | "decision_tree" | "example" | "checklist" | "known_unknown";

export interface ItemKey {
  kind: ItemKind;
  id: string;
}

export const itemKeyString = (k: ItemKey): string => `${k.kind}:${k.id}`;

export interface ItemProvenance {
  key: ItemKey;
  declared: Taint;
  effective: Taint;
  /** Alle kilder (transitivt) innholdet hviler paa, sortert. */
  source_ids: string[];
  /** Alle claims (transitivt) innholdet hviler paa, sortert. */
  claim_ids: string[];
  /** Bredeste scope effektiv taint tillater. */
  ceiling: ScopeCeiling;
  /** Deklarert klasse er svakere enn den strengeste effektive klassen (forsoek paa aa «vaske» taint). */
  understated: boolean;
  /** Forfatterens deklarerte scope for innholdet. */
  evidence_scope: PackScope;
}

export interface ProvenanceReport {
  /** Taint per kilde (fra klasse, opphav og rettigheter paa `now`). */
  sources: ReadonlyMap<string, Taint>;
  /** Alle innholdselementer (claims, prosedyrer, ...) i stabil rekkefoelge. */
  items: readonly ItemProvenance[];
  byKey: ReadonlyMap<string, ItemProvenance>;
}

/** Taint en kilde bidrar med: klasse, opphav, rettighetsgrensen (paa `now`) og eventuell eksportnekt. Utloept/ukjent lisens gir grense `none`. Ugyldig `now` kaster `RangeError("invalid_now")`. */
export function taintOfSource(source: Source, now: Date): Taint {
  assertValidNow(now);
  return makeTaint({
    classes: [source.evidence_class],
    origins: source.origin_ref === null ? [] : [source.origin_ref],
    ceilings: [shareCeilingOfRights(source.rights, now)],
    restrictions: exportDenied(source.rights, now) ? ["export_denied"] : []
  });
}

export function analyzeProvenance(pack: ExpertPack, now: Date): ProvenanceReport {
  assertValidNow(now);
  const sourceTaint = new Map<string, Taint>(pack.sources.map((s) => [s.source_id, taintOfSource(s, now)]));
  const claimById = new Map(pack.claims.map((c) => [c.claim_id, c]));

  interface Closure {
    taint: Taint;
    sources: Set<string>;
    claims: Set<string>;
  }
  const memo = new Map<string, Closure>();
  const resolving = new Set<string>();

  const closureOfClaim = (claimId: string): Closure => {
    const hit = memo.get(claimId);
    if (hit !== undefined) return hit;
    const claim = claimById.get(claimId);
    // Skjemaet garanterer at referansen finnes og at grafen er asyklisk; tom closure er kun en forsvarslinje (kaster ikke i en ren funksjon).
    if (claim === undefined || resolving.has(claimId)) return { taint: CLEAN_TAINT, sources: new Set(), claims: new Set([claimId]) };
    resolving.add(claimId);
    const sources = new Set<string>(claim.evidence_refs);
    const claims = new Set<string>([claimId]);
    const parts: Taint[] = [taintOfLabel(claim.taint)];
    for (const s of claim.evidence_refs) parts.push(sourceTaint.get(s) ?? CLEAN_TAINT);
    for (const parent of claim.derived_from) {
      const p = closureOfClaim(parent);
      parts.push(p.taint);
      for (const s of p.sources) sources.add(s);
      for (const c of p.claims) claims.add(c);
    }
    resolving.delete(claimId);
    const out: Closure = { taint: combineAllTaints(parts), sources, claims };
    memo.set(claimId, out);
    return out;
  };

  const closureOfRefs = (declared: Taint, claimRefs: readonly string[], evidenceRefs: readonly string[]): Closure => {
    const sources = new Set<string>(evidenceRefs);
    const claims = new Set<string>();
    let taint = declared;
    for (const s of evidenceRefs) taint = combineTaint(taint, sourceTaint.get(s) ?? CLEAN_TAINT);
    for (const c of claimRefs) {
      const cl = closureOfClaim(c);
      taint = combineTaint(taint, cl.taint);
      for (const s of cl.sources) sources.add(s);
      for (const x of cl.claims) claims.add(x);
    }
    return { taint, sources, claims };
  };

  const items: ItemProvenance[] = [];
  const push = (kind: ItemKind, id: string, declared: Taint, closure: Closure, scope: PackScope): void => {
    const strictest = strictestClass(closure.taint.classes);
    const declaredStrictest = strictestClass(declared.classes);
    const understated = strictest !== null && (declaredStrictest === null || evidenceClassRank(declaredStrictest) < evidenceClassRank(strictest));
    items.push({
      key: { kind, id },
      declared,
      effective: closure.taint,
      source_ids: [...closure.sources].sort(),
      claim_ids: [...closure.claims].sort(),
      ceiling: ceilingOfTaint(closure.taint),
      understated,
      evidence_scope: scope
    });
  };

  for (const c of pack.claims) {
    const declared = taintOfLabel(c.taint);
    push("claim", c.claim_id, declared, closureOfClaim(c.claim_id), c.evidence_scope);
  }
  for (const p of pack.procedures) {
    const declared = taintOfLabel(p.taint);
    push("procedure", p.procedure_id, declared, closureOfRefs(declared, [...p.claim_refs, ...p.steps.flatMap((s) => s.claim_refs)], p.evidence_refs), p.evidence_scope);
  }
  for (const t of pack.decision_trees) {
    const declared = taintOfLabel(t.taint);
    push("decision_tree", t.tree_id, declared, closureOfRefs(declared, t.claim_refs, t.evidence_refs), t.evidence_scope);
  }
  for (const e of pack.examples) {
    const declared = taintOfLabel(e.taint);
    push("example", e.example_id, declared, closureOfRefs(declared, e.claim_refs, e.evidence_refs), e.evidence_scope);
  }
  for (const c of pack.checklists) {
    const declared = taintOfLabel(c.taint);
    push("checklist", c.checklist_id, declared, closureOfRefs(declared, [...c.claim_refs, ...c.items.flatMap((i) => i.claim_refs)], c.evidence_refs), c.evidence_scope);
  }
  for (const k of pack.known_unknowns) {
    const declared = taintOfLabel(k.taint);
    push("known_unknown", k.unknown_id, declared, closureOfRefs(declared, k.claim_refs, k.evidence_refs), k.evidence_scope);
  }
  return { sources: sourceTaint, items, byKey: new Map(items.map((i) => [itemKeyString(i.key), i])) };
}

/**
 * K4: pakkens bredeste tillatte scope = STRENGESTE av alle elementene (meet over hvert elements grense og forfatterens deklarerte scope for det).
 * Sources bidrar ogsaa: en kilde som ikke kan lagres varig (`none`) gjoer at ingen scope er tillatt for pakken som lister den.
 */
export function deriveMaxPackScope(pack: ExpertPack, now: Date): ScopeCeiling {
  assertValidNow(now);
  const report = analyzeProvenance(pack, now);
  let ceiling: ScopeCeiling = "global";
  for (const item of report.items) ceiling = ceilingMeet(ceiling, ceilingMeet(item.ceiling, item.evidence_scope));
  for (const taint of report.sources.values()) ceiling = ceilingMeet(ceiling, ceilingOfTaint(taint));
  return ceiling;
}

/** Hjelper: er en deklarert pakke-scope innenfor det provenansen tillater? */
export function packScopeAllowed(pack: ExpertPack, scope: PackScope, now: Date): boolean {
  return fitsCeiling(scope, deriveMaxPackScope(pack, now));
}

/**
 * Hvem innholdet vises/lagres/deles med: et scope pluss opake MC-referanser for organisasjonene det gjelder. Referansene brukes KUN til aa sammenligne opphav (org-isolasjon);
 * hvem som faktisk tilhoerer en Empire/et selskap avgjoeres av MC, aldri her (ingen parallell ACL).
 */
export interface AudienceRef {
  scope: PackScope;
  company_ref: string | null;
  empire_ref: string | null;
  user_ref: string | null;
}

/** Publikum slik pakkens eget scope definerer det (standard for deling, eksport og porten). */
export function audienceOfScope(scope: PackScopeRef): AudienceRef {
  return {
    scope: scope.kind,
    company_ref: scope.company_ref,
    empire_ref: scope.kind === "empire" ? scope.owner_ref : null,
    user_ref: scope.kind === "private" ? scope.owner_ref : null
  };
}

/** Organisasjonsreferansene en kaller kan oppgi for et publikum som avviker fra pakkens eget. ALDRI `scope` (det kommer fra `target_scope`/`audience_scope`, ikke fra et referanseobjekt). */
export interface AudienceRefsInput {
  company_ref?: string | null;
  empire_ref?: string | null;
  user_ref?: string | null;
}

const AUDIENCE_REF_KEYS = Object.freeze(["company_ref", "empire_ref", "user_ref"] as const);

/**
 * Publikum for et gitt scope: pakkens egne referanser, overstyrt KUN av de tre navngitte referansene i `refs` (ukjente noekler som `scope` eller `taint` plukkes aldri inn: et uvalidert objekt kan ikke
 * endre publikumsscopet eller maalingen). `undefined` betyr «ikke oppgitt» (pakkens egen referanse beholdes); alt annet enn tekst eller `null` regnes som `null` (ingen referanse = fail-closed). A-L7.
 * EN implementasjon for porten og eksportfilteret.
 */
export function audienceFor(scopeRef: PackScopeRef, scope: PackScope, refs: AudienceRefsInput | undefined): AudienceRef {
  const out: AudienceRef = { ...audienceOfScope(scopeRef), scope };
  if (refs === undefined || refs === null || typeof refs !== "object") return out;
  for (const key of AUDIENCE_REF_KEYS) {
    if (!Object.hasOwn(refs, key)) continue;
    const value = (refs as Record<string, unknown>)[key];
    if (value === undefined) continue;
    out[key] = typeof value === "string" ? value : null;
  }
  return out;
}

/**
 * Er innholdets DEKLARERTE scope smalere enn publikumsscopet (`audience > evidence_scope`)? Da kan det ikke vises for publikummet. EN regel for porten (`pack_scope_exceeds_item_scope`) og eksportfilteret
 * (`audience:item_scope_below_audience`), saa de to aldri driver fra hverandre (A-M3).
 */
export function itemScopeBelowAudience(evidenceScope: PackScope, audience: AudienceRef): boolean {
  return !scopeLeq(audience.scope, evidenceScope);
}

export type AudienceViolationCode = "class_exceeds_audience" | "foreign_company" | "foreign_empire" | "foreign_user";

export interface AudienceViolation {
  code: AudienceViolationCode;
  detail: string;
}

/**
 * Er et innhold med denne taint-en tillatt for dette publikummet? EN implementasjon for porten (K5) og eksportfilteret (K6), saa de to aldri driver fra hverandre:
 *  - intern klasse som ikke kan ligge i publikumsscopet (`class_exceeds_audience`),
 *  - selskapsopphav som ikke er publikumsselskapet (`foreign_company`; manglende publikumsselskap = fail-closed),
 *  - Empire-opphav som ikke er publikums-Empire naar publikumsscopet er `empire` (`foreign_empire`; for smalere scope avgjoer MC medlemskap, men er en Empire oppgitt, maa den vaere lik),
 *  - privat opphav som ikke er publikumsbrukeren naar publikumsscopet er `private` (`foreign_user`).
 */
export function audienceViolations(taint: Taint, audience: AudienceRef): AudienceViolation[] {
  const out: AudienceViolation[] = [];
  const internal = taint.classes.filter((c) => isInternalClass(c) && !fitsCeiling(audience.scope, classCeiling(c)));
  if (internal.length > 0) out.push({ code: "class_exceeds_audience", detail: `classes=${internal.join(",")};audience=${audience.scope}` });
  for (const origin of taint.origins) {
    const kind = refKind(origin);
    if (kind === "company" && taint.classes.includes("internal_company")) {
      if (audience.company_ref === null || origin !== audience.company_ref) out.push({ code: "foreign_company", detail: origin });
    } else if (kind === "empire" && taint.classes.includes("internal_empire_shared")) {
      if (audience.scope === "empire" ? origin !== audience.empire_ref : audience.empire_ref !== null && origin !== audience.empire_ref) out.push({ code: "foreign_empire", detail: origin });
    } else if (kind === "user" && taint.classes.includes("private") && audience.scope === "private") {
      if (origin !== audience.user_ref) out.push({ code: "foreign_user", detail: origin });
    }
  }
  return out;
}

/** Strengeste deklarerte etikett blant foreldre-claims (klasse + opphav). Likt strenghet: leksikalsk minste opphav (deterministisk). */
function strictestLabel(parents: readonly Claim[]): TaintLabel {
  let best: TaintLabel | null = null;
  for (const p of parents) {
    const cand = p.taint;
    if (best === null) best = cand;
    else {
      const a = evidenceClassRank(cand.evidence_class);
      const b = evidenceClassRank(best.evidence_class);
      if (a > b || (a === b && (cand.origin_ref ?? "") < (best.origin_ref ?? ""))) best = cand;
    }
  }
  return best ?? { evidence_class: "public_shareable", origin_ref: null };
}

export interface DeriveClaimInput {
  claim_id: string;
  kind: Claim["kind"];
  statement: string;
  as_of: string;
  parents: readonly Claim[];
  tags?: readonly string[];
}

/**
 * Bygger en SYNTETISERT/OMSKREVET claim fra foreldre-claims slik at taint foelger med (K4, plan kap. 14: taint slettes aldri av omskriving). Den nye claimen siterer ingen kilder selv:
 * den peker paa foreldrene (`derived_from`), faar den strengeste deklarerte etiketten og det SMALESTE evidensscopet blant foreldrene, og unionen av jurisdiksjonene. Effektiv taint
 * beregnes uansett fra grafen (`analyzeProvenance`); denne hjelperen gjoer bare at den deklarerte etiketten er konsistent, saa en ærlig bygger ikke trigger `taint_understated`.
 */
export function deriveClaim(input: DeriveClaimInput): Claim {
  if (input.parents.length === 0) throw new Error("derive_claim_requires_parents");
  const scope = input.parents.map((p) => p.evidence_scope).reduce<PackScope>((acc, s) => scopeMeet(acc, s), "global");
  return {
    claim_id: input.claim_id,
    kind: input.kind,
    statement: input.statement,
    jurisdictions: sortedUnique(input.parents.flatMap((p) => [...p.jurisdictions])),
    as_of: input.as_of,
    valid_from: null,
    valid_until: null,
    evidence_refs: [],
    derived_from: sortedUnique(input.parents.map((p) => p.claim_id)),
    taint: strictestLabel(input.parents),
    evidence_scope: scope,
    tags: sortedUnique([...(input.tags ?? [])])
  };
}
