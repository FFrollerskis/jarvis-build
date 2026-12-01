import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { isAuthorityKey } from "../src/authority-keys.ts";
import { ExpertPackSchema } from "../src/pack-schema.ts";
import { PKG, parse, rel } from "./ast-helpers.ts";
import { clone, getAt, leafPaths, objectPaths, setAt, validPack } from "./fixtures.ts";

/**
 * K10 / X57 / N08 (kildevakt): pakkeskjemaet kan ikke vokse en autoritets-, budsjett-, legitimasjons- eller policynoekkel, og kan ikke miste `.strict()` eller sine grenser. Dette er en
 * STATISK vakt over kildekoden til skjemaene (i tillegg til de dynamiske negative testene i `authority-keys.test.ts`): en senere endring som aapner for en slik noekkel feiler CI selv om
 * ingen kjoeretidstest ble oppdatert.
 */
const SCHEMA_FILES = ["pack-schema.ts", "evidence.ts", "rights.ts", "primitives.ts"].map((f) => join(PKG, "src", f));

function visitAll(sf: ts.SourceFile, fn: (node: ts.Node) => void): void {
  const visit = (node: ts.Node): void => {
    fn(node);
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

const lineOf = (sf: ts.SourceFile, node: ts.Node): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

describe("K10 / X57 / N08: kildevakt for pakkeskjemaet", () => {
  it("ingen egenskapsnavn i noe skjema-objekt er en autoritetsnoekkel (tools_granted, budget, credentials, authority, policy_override ...)", () => {
    const flagged: string[] = [];
    let names = 0;
    for (const file of SCHEMA_FILES) {
      const sf = parse(file);
      visitAll(sf, (node) => {
        if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
          const n = node.name;
          const text = ts.isIdentifier(n) || ts.isStringLiteralLike(n) ? n.text : null;
          if (text !== null) {
            names += 1;
            if (isAuthorityKey(text)) flagged.push(`${rel(file)}:${lineOf(sf, node)} ${text}`);
          }
        }
      });
    }
    expect(names).toBeGreaterThan(150);
    expect(flagged).toEqual([]);
  });

  it("hvert `z.object(...)` er `.strict()` (ukjente noekler avvises overalt)", () => {
    const loose: string[] = [];
    let objects = 0;
    for (const file of SCHEMA_FILES) {
      const sf = parse(file);
      visitAll(sf, (node) => {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "z" && node.expression.name.text === "object") {
          objects += 1;
          const access = node.parent;
          const strictCall = ts.isPropertyAccessExpression(access) && access.name.text === "strict" && ts.isCallExpression(access.parent);
          if (!strictCall) loose.push(`${rel(file)}:${lineOf(sf, node)}`);
        }
      });
    }
    expect(objects).toBeGreaterThan(20);
    expect(loose).toEqual([]);
  });

  it("ingen hullstoppere i skjemaene: passthrough/strip/catchall/any/unknown/record/map/set/custom/function", () => {
    const FORBIDDEN_Z = new Set(["any", "unknown", "record", "map", "set", "function", "custom", "lazy", "promise", "instanceof", "nan"]);
    const FORBIDDEN_METHOD = new Set(["passthrough", "strip", "catchall", "nonstrict", "deepPartial", "partial"]);
    const found: string[] = [];
    for (const file of SCHEMA_FILES) {
      const sf = parse(file);
      visitAll(sf, (node) => {
        if (ts.isPropertyAccessExpression(node)) {
          if (ts.isIdentifier(node.expression) && node.expression.text === "z" && FORBIDDEN_Z.has(node.name.text)) found.push(`${rel(file)}:${lineOf(sf, node)} z.${node.name.text}`);
          if (FORBIDDEN_METHOD.has(node.name.text)) found.push(`${rel(file)}:${lineOf(sf, node)} .${node.name.text}`);
        }
      });
    }
    expect(found).toEqual([]);
  });

  it("de ti seksjonene i pakken er NOEYAKTIG de planen definerer (en ny seksjon krever en bevisst endring her)", () => {
    const parsed = ExpertPackSchema.parse(validPack());
    expect(Object.keys(parsed).sort()).toEqual(["changelog", "checklists", "claims", "decision_trees", "evals", "examples", "expert", "known_unknowns", "procedures", "sources", "tool_requirements"]);
  });

  it("`ExpertPackSchema` er et .strict()-objekt: en ekstra seksjon avvises", () => {
    expect(ExpertPackSchema.safeParse({ ...validPack(), extra_section: [] }).success).toBe(false);
  });
});

describe("K10: ingen ubegrensede felt (mot oppblaasing/DoS) - hver streng og hver liste i pakken har en grense", () => {
  const base = validPack();

  const stringPaths = leafPaths(base).filter((p) => typeof getAt(base, p) === "string");
  it("hvert strengfelt avviser en 100 000 tegn lang verdi", () => {
    const accepted: string[] = [];
    for (const path of stringPaths) {
      const raw = clone(base);
      setAt(raw, path, "a".repeat(100_000));
      if (ExpertPackSchema.safeParse(raw).success) accepted.push(path.join("."));
    }
    expect(stringPaths.length).toBeGreaterThan(100);
    expect(accepted).toEqual([]);
  });

  it("hvert strengfelt avviser ogsaa en lang verdi bygget av moenster-tegn (`a-a-a-...`, `A.A.A...`) - ingen regex uten lengdegrense", () => {
    const accepted: string[] = [];
    for (const path of stringPaths) {
      for (const filler of ["en-aa".repeat(20_000), "a-".repeat(50_000), "x:y".repeat(30_000)]) {
        const raw = clone(base);
        setAt(raw, path, filler);
        if (ExpertPackSchema.safeParse(raw).success) accepted.push(`${path.join(".")}:${filler.slice(0, 6)}`);
      }
    }
    expect(accepted).toEqual([]);
  });

  it("hver liste avviser en altfor stor lengde (too_big paa listen selv)", () => {
    const arrays = objectPaths(base)
      .flatMap((p) => Object.entries(getAt(base, p) as Record<string, unknown>).map(([k, v]) => [[...p, k], v] as const))
      .filter(([, v]) => Array.isArray(v) && v.length > 0);
    // Paa toppnivaa er kun noen av listene objektlister; ogsaa nestede (steg, noder, grener, punkter, krav) og mengdefelt dekkes via sti-gjennomgang under.
    const nested: Array<Array<string | number>> = arrays.map(([p]) => [...p]);
    for (const p of objectPaths(base)) for (const [k, v] of Object.entries(getAt(base, p) as Record<string, unknown>)) if (Array.isArray(v) && v.length > 0 && !nested.some((x) => x.join(".") === [...p, k].join("."))) nested.push([...p, k]);
    const unbounded: string[] = [];
    for (const path of nested) {
      const raw = clone(base);
      const original = getAt(raw, path) as unknown[];
      setAt(raw, path, Array.from({ length: 6_000 }, () => structuredClone(original[0])));
      const result = ExpertPackSchema.safeParse(raw);
      const tooBig = !result.success && result.error.issues.some((i) => i.code === "too_big" && i.path.join(".") === path.join("."));
      if (!tooBig) unbounded.push(path.join("."));
    }
    expect(nested.length).toBeGreaterThan(20);
    expect(unbounded).toEqual([]);
  });
});
