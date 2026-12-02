import { describe, expect, it } from "vitest";
import { PKG, rel, srcFiles } from "./ast-helpers.ts";
import { ALLOWED_EXTERNAL, AUTHORITY_NAME_ALLOWLIST, analyzeExportedNames, analyzeImports, analyzePurity, analyzeSchemas, analyzeSql, analyzeTableName, exportedNamesOf, read, sqlRelations } from "./guard-lib.ts";

/**
 * Fiks-runde 2, A-D6: K10-vaktene hadde omgaaelser (reviewer A: H01-H08 + H13). Hver regel her har en POSITIV kontroll (varianter som MAA felles) og en NEGATIV kontroll (lovlige varianter som ikke skal felles),
 * og de nye varianten av de ekte filvaktene (relative stier ut av pakken, allowlist per fil) kjoeres over de faktiske kildefilene. T13 (`credential_pool` uten ekspert-ord) er fortsatt bevisst utenfor.
 */
const FILE = `${PKG}/src/zz-synthetic.ts`;
const ROOT_SRC = `${PKG}/src`;
const wrap = (body: string): string => `import { z } from "zod";\n${body}\n`;
const importsAt = (code: string, file = FILE): string[] => analyzeImports(code, ALLOWED_EXTERNAL, { file, root: ROOT_SRC });

describe("A-D6 H01: tilgang til `.constructor` (kan naa Function/AsyncFunction = dynamisk kode uten at navnet `Function` forekommer) felles", () => {
  const forbidden: Array<[string, string]> = [
    ["funksjonsuttrykk", 'export const x = (function () { return 1; }).constructor("return 1")();'],
    ["async-pil", 'export const x = (async () => 1).constructor("return 1");'],
    ["element-tilgang med literal", 'export const x = ((): number => 1)["constructor"]("return 1")();'],
    ["valgfri kjede", "export const x = Reflect.getPrototypeOf(() => 1)?.constructor;"],
    ["via prototypekjeden", "export const x = Object.getPrototypeOf(function* () { return 1; }).constructor;"],
    ["destrukturering med nytt navn", "const { constructor: C } = (() => 1) as never;\nexport const x = C;"],
    ["destrukturering shorthand", "const { constructor } = (() => 1) as never;\nexport const x = constructor;"],
    ["streng-literal i hakeparentes med enkle anforselstegn", "export const x = (() => 1)['constructor'];"]
  ];
  const clean: Array<[string, string]> = [
    ["klassekonstruktoer", "export class A {\n  constructor(readonly a: number) {}\n}"],
    ["objektliteral med egenskap kalt constructor (deklarasjon, ikke tilgang)", "export const o = { constructor: 1 };"],
    ["streng og kommentar", "// x.constructor('code')\nexport const s = 'x.constructor(1)';"],
    ["egenskap som begynner likt", "export const o = { constructorName: 1 };\nexport const y = o.constructorName;"],
    ["oppslag med variabel (ikke literal)", "export const f = (o: Record<string, unknown>, k: string): unknown => o[k];"],
    ["hasOwn med streng-argument", "export const f = (o: object): boolean => Object.hasOwn(o, 'constructor');"]
  ];
  it.each(forbidden)("%s felles", (_name, code) => {
    expect(analyzePurity(code).some((f) => /constructor/.test(f)), code).toBe(true);
  });
  it.each(clean)("%s felles IKKE", (_name, code) => {
    expect(analyzePurity(code), code).toEqual([]);
  });
});

describe("A-D6 H02: `Intl` er en klokke (Intl.DateTimeFormat().format() uten argument)", () => {
  it.each([
    ["new Intl.DateTimeFormat(...).format()", 'export const x = (): string => new Intl.DateTimeFormat("en").format();'],
    ["Intl uten ny", 'export const x = (): string => Intl.DateTimeFormat("en").format();'],
    ["alias av Intl", "const I = Intl;\nexport const x = I;"],
    ['element-tilgang Intl["DateTimeFormat"]', 'export const x = Intl["DateTimeFormat"];'],
    ["Intl.RelativeTimeFormat", 'export const x = new Intl.RelativeTimeFormat("en");']
  ])("%s felles", (_name, code) => {
    expect(analyzePurity(code).some((f) => /Intl/.test(f)), code).toBe(true);
  });
  it.each([
    ["streng", "export const x = 'Intl.DateTimeFormat';"],
    ["kommentar", "// new Intl.DateTimeFormat().format()\nexport const x = 1;"],
    ["egenskap med samme navn", "export const o = { Intl: 1 };\nexport const y = o.Intl;"]
  ])("%s felles IKKE", (_name, code) => {
    expect(analyzePurity(code), code).toEqual([]);
  });
});

describe("A-D6 H03: `new Date(...spredning)` kan vaere `new Date()` (klokke) og felles; minst ett vanlig argument er greit", () => {
  it.each([
    ["tom spredning", "export const x = new Date(...[]);"],
    ["spredning av variabel", "declare const args: number[];\nexport const x = new Date(...args);"],
    ["kun spredninger", "declare const a: number[];\nexport const x = new Date(...a, ...a);"],
    ["spredning av udefinert", "export const x = new Date(...(undefined as unknown as number[]));"]
  ])("%s felles", (_name, code) => {
    expect(analyzePurity(code).some((f) => /Date/.test(f)), code).toBe(true);
  });
  it.each([
    ["ett argument", "export const x = new Date(5);"],
    ["variabel som argument", "export const x = (ms: number): Date => new Date(ms);"],
    ["vanlig argument foer spredning", "declare const a: number[];\nexport const x = new Date(2026, ...a);"],
    ["spredning foer vanlig argument", "export const x = new Date(...[], 5);"]
  ])("%s felles IKKE", (_name, code) => {
    expect(analyzePurity(code), code).toEqual([]);
  });
});

describe("A-D6 H04: `export * as NS from` er et navngitt eksport (NamespaceExport) og sjekkes mot testdobler", () => {
  it("exportedNamesOf gir navnet paa namespace-eksporten", () => {
    expect(exportedNamesOf('export * as Util from "./util.ts";')).toEqual(["Util"]);
    expect(exportedNamesOf('export * from "./util.ts";')).toEqual([]);
    expect(exportedNamesOf('export * as A from "./a.ts";\nexport { b } from "./b.ts";\nexport const c = 1;')).toEqual(["A", "b", "c"]);
  });
  it.each([
    ["Mock", 'export * as MockNs from "./x.ts";'],
    ["Fake", 'export * as fakeStore from "./x.ts";'],
    ["InMemory", 'export * as InMemoryThing from "./x.ts";'],
    ["Scripted", 'export * as ScriptedModel from "./x.ts";'],
    ["ProcessLocal", 'export * as ProcessLocalCache from "./x.ts";']
  ])("D-396: %s-navn paa en namespace-eksport felles", (_name, code) => {
    expect(analyzeExportedNames(code), code).not.toEqual([]);
  });
  it("D-396: et rent namespace-navn felles ikke", () => {
    expect(analyzeExportedNames('export * as Util from "./util.ts";')).toEqual([]);
  });
});

describe("A-D6 H05: mellomrom rundt punktum i skjemaprefikset skjuler ikke tabellnavnet", () => {
  it.each([
    ["mellomrom paa begge sider", "CREATE TABLE public . expert_acl (id int);"],
    ["mellomrom foer punktum", "CREATE TABLE public .expert_acl (id int);"],
    ["mellomrom etter punktum", "CREATE TABLE public. expert_acl (id int);"],
    ["anforselstegn og mellomrom", 'CREATE TABLE "public" . "expert_acl" (id int);'],
    ["linjeskift rundt punktum", "CREATE TABLE public\n.\nexpert_acl (id int);"],
    ["visning", "CREATE VIEW public . ex_pack_grants AS SELECT 1;"],
    ["RENAME TO med mellomrom", "ALTER TABLE a . zz_tmp RENAME TO b . expert_acl;"]
  ])("%s felles", (_name, sql) => {
    expect(analyzeSql(sql), sql).not.toEqual([]);
  });
  it("navnene tolkes riktig (tabellnavnet, ikke skjemaet)", () => {
    expect(sqlRelations("CREATE TABLE public . experts (id int);")).toEqual(["experts"]);
    expect(sqlRelations('CREATE TABLE "public" . "expert_versions" (id int);')).toEqual(["expert_versions"]);
    expect(analyzeSql("CREATE TABLE public . experts (id int);")).toEqual([]);
  });
});

describe("A-D6 H08: dynamisk SQL som skjuler tabellnavnet (format-plassholder eller sammenkjedning) felles som `dynamisk`", () => {
  it.each([
    ["format %I", "DO $$ BEGIN EXECUTE format('CREATE TABLE %I (id int)', 'expert_acl'); END $$;"],
    ["format %s med skjemaprefiks", "DO $$ BEGIN EXECUTE format('CREATE TABLE IF NOT EXISTS public.%s (id int)', 'expert_acl'); END $$;"],
    ["format %L-plassholder", "DO $$ BEGIN EXECUTE format('CREATE TABLE %L (id int)', 'x'); END $$;"],
    ["nummerert plassholder %1$I", "DO $$ BEGIN EXECUTE format('CREATE TABLE %1$I (id int)', 'expert_acl'); END $$;"],
    ["visning", "DO $$ BEGIN EXECUTE format('CREATE VIEW %I AS SELECT 1', 'expert_acl_view'); END $$;"],
    ["materialisert visning", "DO $$ BEGIN EXECUTE format('CREATE MATERIALIZED VIEW %I AS SELECT 1', 'x'); END $$;"],
    ["sammenkjedning", "DO $$ BEGIN EXECUTE 'CREATE TABLE ' || quote_ident('expert_acl') || ' (id int)'; END $$;"],
    ["UNLOGGED med plassholder", "DO $$ BEGIN EXECUTE format('CREATE UNLOGGED TABLE %I (id int)', 'x'); END $$;"]
  ])("%s felles", (_name, sql) => {
    expect(analyzeSql(sql), sql).not.toEqual([]);
  });
  it.each([
    ["format som ikke oppretter tabell/visning (slik repoets egne migrasjoner bruker det)", "DO $$ BEGIN EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', 't'); END $$;"],
    ["format med indeks", "DO $$ BEGIN EXECUTE format('CREATE INDEX %I ON %I (id)', 'i', 't'); END $$;"],
    ["format med DROP", "DO $$ BEGIN EXECUTE format('DROP TABLE IF EXISTS %I', 't'); END $$;"],
    ["en ordinaer, planlagt tabell", "CREATE TABLE experts (id int);"],
    ["kommentar med plassholder", "-- CREATE TABLE %I (id int)\nSELECT 1;"]
  ])("%s felles IKKE", (_name, sql) => {
    expect(analyzeSql(sql), sql).toEqual([]);
  });
  it("analyzeTableName gir et eget funn for det dynamiske navnet", () => {
    const f = analyzeSql("DO $$ BEGIN EXECUTE format('CREATE TABLE %I (id int)', 'x'); END $$;");
    expect(f.length).toBe(1);
    expect(f[0]).toMatch(/dynamisk/);
    expect(analyzeTableName("experts")).toEqual([]);
  });
});

describe("A-D6 H06/H07: en relativ import som lander UTENFOR pakkens kilde felles (path.resolve), og node_modules-stier felles uansett", () => {
  it.each([
    ["ut av pakken til en annen modul", 'import { x } from "../../tool-gateway/src/index.ts";\nexport const y = x;'],
    ["ut av pakken til roten node_modules", 'import { x } from "../../../node_modules/openai/index.js";\nexport const y = x;'],
    ["en mappe opp fra src (pakkens egen test/ eller rot)", 'import { x } from "../package.json";\nexport const y = x;'],
    ["relativ sti gjennom pakkens egen node_modules", 'import { x } from "./../node_modules/zod/index.js";\nexport const y = x;'],
    ["node_modules inni src", 'import { x } from "./node_modules/zod/index.js";\nexport const y = x;'],
    ["node_modules som siste ledd (mappeimport)", 'import { x } from "./node_modules";\nexport const y = x;'],
    ["node_modules med store bokstaver (samme mappe paa et filsystem som ikke skiller paa store/smaa bokstaver)", 'import { x } from "./Node_Modules/zod/index.js";\nexport const y = x;'],
    ["export * ut av pakken", 'export * from "../../policy/src/index.ts";'],
    ["omveier som lander utenfor: ./a/../../x.ts", 'import { x } from "./a/../../x.ts";\nexport const y = x;'],
    ["side-effect-import", 'import "../../tool-gateway/src/index.ts";'],
    ["soesken-mappe med felles prefiks (src-other ligger utenfor src, men starter likt)", 'import { x } from "../src-other/x.ts";\nexport const y = x;']
  ])("%s felles", (_name, code) => {
    expect(importsAt(code), code).not.toEqual([]);
  });
  it.each([
    ["naboer i src", 'import { a } from "./b.ts";\nexport const x = a;'],
    ["undermappe", 'import { a } from "./sub/b.ts";\nexport const x = a;'],
    ["omvei som lander i src", 'import { a } from "./sub/../b.ts";\nexport const x = a;'],
    ["opp og ned igjen til src", 'import { a } from "../src/b.ts";\nexport const x = a;'],
    ["opp og ned til src-mappen selv (roten er innenfor roten)", 'import { a } from "../src";\nexport const x = a;'],
    ["lukket ekstern liste", 'import { z } from "zod";\nexport const x = z;'],
    ["type-only relativ", 'import type { T } from "./b.ts";\nexport type X = T;']
  ])("%s felles IKKE", (_name, code) => {
    expect(importsAt(code), code).toEqual([]);
  });
  it("en fil i en undermappe av src tolkes fra SIN mappe (../ gaar til src, ikke ut av pakken)", () => {
    const deep = `${ROOT_SRC}/sub/zz.ts`;
    expect(importsAt('import { a } from "../b.ts";\nexport const x = a;', deep)).toEqual([]);
    expect(importsAt('import { a } from "../../b.ts";\nexport const x = a;', deep)).not.toEqual([]);
  });
  it("uten sti-opplysning er oppfoerselen som foer (kun de gamle reglene)", () => {
    expect(analyzeImports('import { x } from "../../tool-gateway/src/index.ts";\nexport const y = x;')).toEqual([]);
  });
  it("hver ekte kildefil i src/ har ingen relativ import ut av pakkens kilde", () => {
    const files = srcFiles();
    expect(files.length).toBeGreaterThan(20);
    const findings = files.flatMap((f) => analyzeImports(read(f), ALLOWED_EXTERNAL, { file: f, root: ROOT_SRC }).map((x) => `${rel(f)}:${x}`));
    expect(findings).toEqual([]);
  });
});

describe("A-D6 H13: allowlisten over autoritetsnavn gjelder KUN freshness.ts og eval-gate.ts (en `policy`-noekkel i andre skjemaer felles)", () => {
  const asInterface = wrap("export interface R { policy: { not_blocked: boolean } }");
  const asSchema = wrap("export const ExpertManifestSchema = z.object({ policy: z.string().max(5) }).strict();");

  it("allowlisten er avgrenset til to navngitte filer og navnet `policy`", () => {
    expect([...AUTHORITY_NAME_ALLOWLIST.keys()].sort()).toEqual(["eval-gate.ts", "freshness.ts"]);
    for (const file of AUTHORITY_NAME_ALLOWLIST.keys()) expect([...(AUTHORITY_NAME_ALLOWLIST.get(file) ?? [])], file).toEqual(["policy"]);
  });
  it("`policy` i freshness.ts og eval-gate.ts (interface og skjema) er lov", () => {
    for (const file of ["freshness.ts", "eval-gate.ts"]) {
      expect(analyzeSchemas(asInterface, `${ROOT_SRC}/${file}`).findings, file).toEqual([]);
      expect(analyzeSchemas(asInterface, file).findings, file).toEqual([]);
      expect(analyzeSchemas(asSchema, `${ROOT_SRC}/${file}`).findings, file).toEqual([]);
    }
  });
  it("de ekte kildefilene deklarerer `policy` KUN i de to allowlistede filene (uten allowlist faar akkurat disse funn: ingen foreldet oppfoering, ingen tredje fil)", () => {
    const declaring = srcFiles()
      .filter((f) => analyzeSchemas(read(f)).findings.some((x) => /autoritetsnoekkel policy/.test(x)))
      .map((f) => rel(f).split("/").pop());
    expect(declaring.sort()).toEqual(["eval-gate.ts", "freshness.ts"]);
  });
  it("`policy` i en annen fil (eller uten filnavn) felles som autoritetsnoekkel", () => {
    for (const file of [`${ROOT_SRC}/pack-schema.ts`, `${ROOT_SRC}/router.ts`, "pack-schema.ts", "not-freshness.ts", "freshness.ts.bak", "eval-gate.ts.bak", "my-eval-gate.ts", `${ROOT_SRC}/freshness/x.ts`, undefined, ""]) {
      for (const code of [asInterface, asSchema]) expect(analyzeSchemas(code, file).findings.some((f) => /autoritetsnoekkel policy/.test(f)), `${String(file)}: ${code}`).toBe(true);
    }
  });
  it("andre autoritetsnavn felles fortsatt ogsaa i freshness.ts (allowlisten er ikke en generell dispensasjon)", () => {
    for (const name of ["tools_granted", "budget", "credentials", "authority", "policy_override"]) {
      expect(analyzeSchemas(wrap(`export interface R { ${name}: string }`), `${ROOT_SRC}/freshness.ts`).findings.length, name).toBeGreaterThan(0);
    }
  });
});
