import type { ExpertPack, KnownUnknown } from "./pack-schema.ts";

/**
 * Et omstridt punkt (`disputed`) er forbeholdet til claim-ene det peker på, og en claim skal aldri leveres uten det. Faller punktet selv (`caveatLost`), eller ÉN av claim-ene i punktet, faller de andre også,
 * sammen med alt som er utledet av dem, til ingenting mer endres. Gir KUN claim-ene som kommer i TILLEGG til `gone`, hver med grunnen (kun id-er).
 */
export function lostWithCaveats(pack: Pick<ExpertPack, "claims" | "known_unknowns">, gone: ReadonlySet<string>, caveatLost: (unknown: KnownUnknown) => boolean): ReadonlyMap<string, string> {
  const added = new Map<string, string>();
  const lost = (id: string): boolean => gone.has(id) || added.has(id);
  for (let grew = true; grew; ) {
    grew = false;
    for (const claim of pack.claims) {
      const parent = lost(claim.claim_id) ? undefined : claim.derived_from.find(lost);
      if (parent === undefined) continue;
      added.set(claim.claim_id, `derived_from_excluded:${parent}`);
      grew = true;
    }
    for (const unknown of pack.known_unknowns) {
      if (unknown.kind !== "disputed" || !(caveatLost(unknown) || unknown.claim_refs.some(lost))) continue;
      for (const id of unknown.claim_refs) {
        if (lost(id)) continue;
        added.set(id, `caveat_excluded:${unknown.unknown_id}`);
        grew = true;
      }
    }
  }
  return added;
}
