import {
  CLEAN_TAINT,
  ceilingOfTaint,
  combineAllTaints,
  combineTaint,
  evidenceClassRank,
  makeTaint,
  strictestClass,
  taintOfLabel,
  type Taint
} from "./evidence.ts";
import type { ExpertPack, Source } from "./pack-schema.ts";
import { exportDenied, shareCeilingOfRights } from "./rights.ts";
import { ceilingMeet, fitsCeiling, type PackScope, type ScopeCeiling } from "./scope.ts";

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

/** Taint en kilde bidrar med: klasse, opphav, rettighetsgrensen (paa `now`) og eventuell eksportnekt. Utloept/ukjent lisens gir grense `none`. */
export function taintOfSource(source: Source, now: Date): Taint {
  return makeTaint({
    classes: [source.evidence_class],
    origins: source.origin_ref === null ? [] : [source.origin_ref],
    ceilings: [shareCeilingOfRights(source.rights, now)],
    restrictions: exportDenied(source.rights, now) ? ["export_denied"] : []
  });
}

export function analyzeProvenance(pack: ExpertPack, now: Date): ProvenanceReport {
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
