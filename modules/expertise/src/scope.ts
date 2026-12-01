/**
 * WP-EX0a (K4/K5): pakke-scope som et begrenset GITTER (plan kap. 14/18). `a <= b` betyr «a er hoeyst like bredt som b».
 *
 *   global
 *     |
 *   empire
 *     |
 *   company
 *    /    \
 *  business_unit   restricted     (uten innbyrdes rekkefoelge: ulik akse - team vs. navngitte roller + step-up)
 *    \    /
 *    private
 *
 * `business_unit` og `restricted` er med vilje USAMMENLIGNBARE: et innhold som kun er lisensiert for ett produktteam kan ikke legges i en pakke for navngitte roller, og omvendt.
 * Meet (strengeste felles) av de to er `private`. En grense (`ScopeCeiling`) kan i tillegg vaere `none`: ingen pakke-scope er tillatt (kilden kan ikke lagres varig).
 * Scopene er kun navn: hvem som faktisk tilhoerer scopet avgjoeres av MC (tenancy/Policy Gateway), aldri her (ingen parallell ACL-modell).
 */
import { deepFreeze } from "./primitives.ts";

export const PACK_SCOPES = Object.freeze(["global", "empire", "company", "business_unit", "restricted", "private"] as const);
export type PackScope = (typeof PACK_SCOPES)[number];
export type ScopeCeiling = PackScope | "none";

/** Scopene som er hoeyst like brede som nokkelen (inkludert seg selv). */
const AT_MOST: Readonly<Record<PackScope, ReadonlySet<PackScope>>> = {
  global: new Set<PackScope>(["global", "empire", "company", "business_unit", "restricted", "private"]),
  empire: new Set<PackScope>(["empire", "company", "business_unit", "restricted", "private"]),
  company: new Set<PackScope>(["company", "business_unit", "restricted", "private"]),
  business_unit: new Set<PackScope>(["business_unit", "private"]),
  restricted: new Set<PackScope>(["restricted", "private"]),
  private: new Set<PackScope>(["private"])
};

export function isPackScope(value: unknown): value is PackScope {
  return typeof value === "string" && (PACK_SCOPES as readonly string[]).includes(value);
}

/** `a <= b`: a er hoeyst like bredt som b. */
export function scopeLeq(a: PackScope, b: PackScope): boolean {
  return AT_MOST[b].has(a);
}

/** Strengeste felles scope (stoerste nedre skranke). Alltid definert fordi `private` er bunn. */
export function scopeMeet(a: PackScope, b: PackScope): PackScope {
  const lower = PACK_SCOPES.filter((s) => scopeLeq(s, a) && scopeLeq(s, b));
  for (const c of lower) if (lower.every((o) => scopeLeq(o, c))) return c;
  throw new Error("scope_lattice_broken");
}

export function ceilingLeq(a: ScopeCeiling, b: ScopeCeiling): boolean {
  if (a === "none") return true;
  if (b === "none") return false;
  return scopeLeq(a, b);
}

export function ceilingMeet(a: ScopeCeiling, b: ScopeCeiling): ScopeCeiling {
  if (a === "none" || b === "none") return "none";
  return scopeMeet(a, b);
}

/** Er en deklarert pakke-scope tillatt under grensen? `none` tillater ingenting. */
export function fitsCeiling(scope: PackScope, ceiling: ScopeCeiling): boolean {
  return ceiling !== "none" && scopeLeq(scope, ceiling);
}

/** Bredde-rang kun til sortering (smalest foerst = mest spesifikk). Dette er IKKE gitterordenen. */
export const SCOPE_BREADTH: Readonly<Record<PackScope, number>> = deepFreeze({ private: 0, restricted: 1, business_unit: 2, company: 3, empire: 4, global: 5 });
