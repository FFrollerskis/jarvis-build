import { basename } from "node:path";
import { describe, expect, it } from "vitest";
import { ExpertPackSchema } from "../src/pack-schema.ts";
import { rel, srcFiles } from "./ast-helpers.ts";
import { analyzeSchemas, read } from "./guard-lib.ts";
import { clone, getAt, leafPaths, objectPaths, setAt, validPack } from "./fixtures.ts";

/**
 * K10 / X57 / N08 (kildevakt): pakkeskjemaene kan ikke vokse en autoritets-, budsjett-, legitimasjons- eller policynoekkel, og kan ikke miste `.strict()` eller sine grenser. Dette er en STATISK vakt over
 * ALLE kildefiler som definerer zod-skjema (ikke en fast liste: fiks-runde 1, A-M6/B-M7 viste at EX0c-skjemaene i eval-gate/funding/recall/cache-key/dependency-contract laa utenfor den gamle listen),
 * i tillegg til de dynamiske negative testene i `authority-keys.test.ts`: en senere endring som aapner for en slik noekkel feiler CI selv om ingen kjoeretidstest ble oppdatert.
 */
const files = srcFiles();
const sources = new Map(files.map((f) => [f, read(f)]));
const analyses = files.map((f) => ({ file: f, ...analyzeSchemas(sources.get(f)!, f) }));

const wrap = (body: string): string => `import { z } from "zod";\n${body}\n`;

describe("K10 / X57 / N08: kildevakt for ALLE skjemaer i pakken", () => {
  it("vakten ser alle skjemafilene (ogsaa EX0c-filene) og mange z.object og egenskapsnavn", () => {
    const withSchemas = analyses.filter((a) => a.schemas > 0).map((a) => basename(a.file));
    for (const must of ["pack-schema.ts", "evidence.ts", "rights.ts", "eval-gate.ts", "funding.ts", "recall.ts", "cache-key.ts", "dependency-contract.ts", "router.ts", "freshness.ts"]) expect(withSchemas, must).toContain(must);
    expect(analyses.reduce((n, a) => n + a.schemas, 0)).toBeGreaterThan(40);
    expect(analyses.reduce((n, a) => n + a.names, 0)).toBeGreaterThan(400);
  });

  it("ingen skjemafil har funn: hvert z.object er .strict(), ingen hullstoppere/svekkende metoder, ingen autoritetsnoekkel (tools_granted, budget, credentials, authority, policy_override ...)", () => {
    expect(analyses.flatMap((a) => a.findings.map((f) => `${rel(a.file)}:${f}`))).toEqual([]);
  });

  it("positiv kontroll: HVER forbudt form felles (uten strict, alias, namespace-import, .passthrough/.strip/.catchall/.extend/.merge/.partial, z.record/any/unknown/custom, autoritetsnoekler i objekt/interface/type/beregnet noekkel)", () => {
    const forbidden: Array<[string, string]> = [
      ["z.object uten strict", wrap("export const A = z.object({ a: z.string() });")],
      ["z.object med superRefine men uten strict", wrap("export const A = z.object({ a: z.string() }).superRefine(() => undefined);")],
      ["alias zod", 'import { z as zod } from "zod";\nexport const A = zod.object({ a: zod.string() });'],
      ["namespace-import", 'import * as zz from "zod";\nexport const A = zz.object({ a: zz.string() });'],
      ["default-import", 'import zd from "zod";\nexport const A = zd.object({ a: zd.string() });'],
      ["importert object-funksjon", 'import { object, string } from "zod";\nexport const A = object({ a: string() });'],
      ["importert object under alias", 'import { object as obj } from "zod";\nexport const A = obj({});'],
      [".passthrough()", wrap("export const A = z.object({ a: z.string() }).passthrough();")],
      [".strip()", wrap("export const A = z.object({ a: z.string() }).strip();")],
      [".catchall()", wrap("export const A = z.object({ a: z.string() }).strict().catchall(z.string());")],
      [".extend()", wrap("export const B = z.object({ a: z.string() }).strict();\nexport const A = B.extend({ b: z.string() });")],
      [".merge()", wrap("export const B = z.object({ a: z.string() }).strict();\nexport const A = B.merge(B);")],
      [".partial()", wrap("export const B = z.object({ a: z.string() }).strict();\nexport const A = B.partial();")],
      ["z.record", wrap("export const A = z.record(z.string());")],
      ["z.any", wrap("export const A = z.any();")],
      ["z.unknown", wrap("export const A = z.unknown();")],
      ["z.custom", wrap("export const A = z.custom(() => true);")],
      ["z.lazy", wrap("export const A = z.lazy(() => z.string().max(5));")],
      ["z.array uten .max()", wrap("export const A = z.array(z.string().max(5));")],
      ["z.array med kun .min()", wrap("export const A = z.array(z.string().max(5)).min(1);")],
      ["z.string helt uten grense", wrap("export const A = z.object({ a: z.string() }).strict();")],
      ["z.string med kun .min()", wrap("export const A = z.object({ a: z.string().min(1) }).strict();")],
      ['z["record"]', wrap('export const A = z["record"](z.string());')],
      ["tools_granted", wrap("export const A = z.object({ tools_granted: z.array(z.string()) }).strict();")],
      ["budget", wrap("export const A = z.object({ budget: z.number() }).strict();")],
      ["credentials", wrap("export const A = z.object({ credentials: z.string() }).strict();")],
      ["authority", wrap("export const A = z.object({ authority: z.string() }).strict();")],
      ["policy_override", wrap("export const A = z.object({ policy_override: z.string() }).strict();")],
      ["camelCase toolsGranted", wrap("export const A = z.object({ toolsGranted: z.string() }).strict();")],
      ["kebab-case som streng", wrap('export const A = z.object({ "tools-granted": z.string() }).strict();')],
      ['beregnet noekkel ["tools_granted"]', wrap('export const A = z.object({ ["tools_granted"]: z.string() }).strict();')],
      ["autoritetsnoekkel i typeliteral", wrap("export type T = { budget: number };")],
      ["autoritetsnoekkel i interface", wrap("export interface I { tools_granted: string[]; ok: number }")],
      ["autoritetsnoekkel som klassefelt", wrap("export class C { budget = 1; }")],
      ["autoritetsnoekkel som metode", wrap("export interface M { grants(): void }")],
      ["autoritetsnoekkel shorthand", wrap("const budget = 1;\nexport const o = { budget };")],
      ["autoritetsnoekkel destrukturert", wrap("export const f = ({ credentials: c }: { credentials: string }): string => c;")]
    ];
    for (const [name, code] of forbidden) expect(analyzeSchemas(code).findings, name).not.toEqual([]);
    const clean: Array<[string, string, string?]> = [
      ["strict objekt", wrap("export const A = z.object({ a: z.string().max(5), policy_ref: z.string().max(5) }).strict();")],
      ["strict med superRefine", wrap("export const A = z.object({ a: z.string().max(5) }).strict().superRefine(() => undefined);")],
      ["strictObject", wrap("export const A = z.strictObject({ a: z.string().max(5) });")],
      ["alias med strict", 'import { z as zod } from "zod";\nexport const A = zod.object({ a: zod.string().max(5) }).strict();'],
      ["begrenset liste og tekst", wrap("export const A = z.object({ a: z.array(z.string().regex(/^a$/)).max(3), b: z.array(z.string().max(2)).length(2), c: z.string().min(1).max(5) }).strict();")],
      ["policy_ref og approved_by_ref er ikke autoritet", wrap("export const A = z.object({ policy_ref: z.string().max(5), approved_by_ref: z.string().max(5) }).strict();")],
      ["fil uten zod: egenskapsnavn skannes ikke", "export interface Anything { budget: number }"],
      // Allowlisten er per fil (A-D6/H13): `policy` er kun lov i freshness.ts; i alle andre filer felles den (se guards-fix2.test.ts).
      ["allowlistet benignt navn i freshness.ts (policy = freshness-policyens resultat)", wrap("export interface R { policy: { not_blocked: boolean } }"), "freshness.ts"]
    ];
    for (const [name, code, file] of clean) expect(analyzeSchemas(code, file).findings, name).toEqual([]);
    expect(analyzeSchemas(wrap("export const A = z.object({ a: z.string().max(5) }).strict();\nexport const B = z.object({ b: z.string().max(5) }).strict();")).schemas).toBe(2);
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
