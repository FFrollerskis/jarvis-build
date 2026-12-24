import { canonicalPackJson, compileDraftPack, parseExpertPack, versionIdOf, type ExpertPack } from "../../src/expertise-adapter.ts";
import { NOW, type Raw } from "./fixtures.ts";

/** Kompilerer og parser et utkast gjennom bibliotekets egne porter (via adapteren) og gir pakken, den kanoniske teksten og versjons-ID-en. Kaster hvis utkastet ikke kompilerer: kun for gyldige fixturer. */
export function compiled(draft: Raw): { pack: ExpertPack; canonical: string; version_id: string } {
  const c = compileDraftPack(draft, { now: NOW });
  if (!c.ok) throw new Error("compile failed");
  const p = parseExpertPack(c.pack);
  if (!p.ok) throw new Error("parse failed");
  return { pack: p.pack, canonical: canonicalPackJson(p.pack), version_id: versionIdOf(p.pack) };
}
