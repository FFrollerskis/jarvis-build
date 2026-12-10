import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as barrel from "../src/index.ts";
import * as writer from "../src/writer.ts";
import { importsOf, PKG, readFiles, registryEscapes, ROOT, rel, walk, type EscapeKind } from "./support/ast.ts";

/**
 * WP-EV18 K6: IMPORTGRAF-VAKT (AST). Skrive-API-et (`CapabilityLifecycleService`, seeding, SQL-skrivelaget) eksporteres ikke fra lese-flaten; bare LISTEDE kallere kan importere `@jarvis/capability-registry/writer`, og
 * `modules/{tool-gateway,policy,core}` importerer aldri pakken. Registeret er DORMANT: utenfor pakken selv finnes INGEN importør (heller ikke i `apps/*`); en ny importør er en bevisst, synlig endring i listene under.
 */

/** De ENESTE filene utenfor pakken som får importere skrive-flaten. Tom: registeret er ikke koblet (EV18b/EV18c legger til sine kallere HER, med begrunnelse i PR-en). */
const ALLOWED_WRITER_IMPORTERS: readonly string[] = [];
/** De ENESTE filene utenfor pakken som får importere lese-flaten (`@jarvis/capability-registry`). Tom av samme grunn. */
const ALLOWED_READER_IMPORTERS: readonly string[] = [];
/** Aldri, uansett liste: disse delene kan ikke avhenge av registeret (syklus og beslutningsvei). */
const NEVER_IMPORT_ROOTS = ["modules/tool-gateway", "modules/policy", "modules/core", "packages/contracts"];

const PACKAGE_NAME = "@jarvis/capability-registry";
const isPackageSpecifier = (s: string): boolean => s === PACKAGE_NAME || s.startsWith(`${PACKAGE_NAME}/`);
/** En relativ sti som peker inn i pakkens kildekode (`../../capability-registry/src/...`). */
const isInternalPath = (s: string): boolean => /(^|\/)capability-registry\/src\//.test(s) || /(^|\/)capability-registry$/.test(s);

const SCOPE = ["apps", "modules", "packages", "ops", "infra"] as const;
const everything = readFiles(SCOPE).filter((f) => !f.path.startsWith("modules/capability-registry/"));
const outside = everything.filter((f) => f.text.includes("capability-registry"));

interface Hit {
  readonly file: string;
  readonly specifier: string;
  readonly typeOnly: boolean;
}

const hits: Hit[] = [];
for (const f of outside) {
  for (const ref of importsOf(f.text, f.path)) {
    if (ref.specifier !== null && (isPackageSpecifier(ref.specifier) || isInternalPath(ref.specifier))) hits.push({ file: f.path, specifier: ref.specifier, typeOnly: ref.typeOnly });
  }
}

describe("pakkens inngangspunkter", () => {
  it("er nøyaktig `.` (lese-flaten) og `./writer` (skrive-flaten)", () => {
    const pkg = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")) as { exports: Record<string, string> };
    expect(pkg.exports).toEqual({ ".": "./src/index.ts", "./writer": "./src/writer.ts" });
  });

  it("lese-flaten (`src/index.ts`) re-eksporterer kun de lese-trygge filene, aldri service/store/writer", () => {
    const refs = importsOf(readFileSync(join(PKG, "src", "index.ts"), "utf8"), "index.ts");
    const specifiers = refs.map((r) => r.specifier).sort();
    expect(specifiers).toEqual(["./drift.ts", "./errors.ts", "./lifecycle.ts", "./ports.ts", "./reader.ts", "./risk.ts", "./skill.ts"]);
    for (const r of refs) expect(r.kind).toBe("export");
  });

  it("lese-flaten eksporterer ingen skrive-symboler (kjøretidsnavn)", () => {
    const names = Object.keys(barrel);
    for (const forbidden of ["CapabilityLifecycleService", "EventWriterPublisher", "baselineDigest", "supersedeKey", "chainIsIntact", "seedBaseline", "canonicalJson", "plainCopy", "mapDatabaseError"]) expect(names).not.toContain(forbidden);
    for (const name of names) {
      expect(name).not.toMatch(/Lifecycle|Writer|Publisher|^seed|^insert|^lock|^activate|^approve|^promote/i);
    }
  });

  it("skrive-flaten eksporterer kun tjenesten, utsenderen og digest-funksjonen", () => {
    expect(Object.keys(writer).sort()).toEqual(["CapabilityLifecycleService", "EventWriterPublisher", "baselineDigest", "supersedeKey"]);
  });

  it("leseren importerer kun lese-funksjoner (pluss forespørselsinnsettingen) fra SQL-laget", () => {
    const refs = importsOf(readFileSync(join(PKG, "src", "reader.ts"), "utf8"), "reader.ts").filter((r) => r.specifier === "./store.ts");
    expect(refs).toHaveLength(1);
    // `inTenant` er transaksjonsgrensen som fører hver databasefeil gjennom `mapDatabaseError` (A-L3): ingen skriving i seg selv
    const allowed = new Set(["findSkillById", "inTenant", "insertReviewRequest", "listSkills", "readHead", "readTransitionsSince", "versionHeads", "SkillRow", "VersionHead"]);
    expect([...refs[0]!.names].sort()).toEqual([...allowed].sort());
  });

  it("internt: service.ts importeres kun av writer.ts, store.ts kun av service.ts og reader.ts", () => {
    const importers = (target: string): string[] => {
      const out: string[] = [];
      for (const file of walk(join(PKG, "src"))) {
        const refs = importsOf(readFileSync(file, "utf8"), file);
        if (refs.some((r) => r.specifier === target)) out.push(rel(file).replace("modules/capability-registry/src/", ""));
      }
      return out.sort();
    };
    expect(importers("./service.ts")).toEqual(["writer.ts"]);
    expect(importers("./store.ts")).toEqual(["reader.ts", "service.ts"]);
    expect(importers("./writer.ts")).toEqual([]);
  });
});

describe("hvem importerer registeret", () => {
  const importersOf = (pred: (h: Hit) => boolean): string[] => [...new Set(hits.filter(pred).map((h) => h.file))].sort();

  it("bare listede kallere importerer skrive-flaten (`/writer`, service, store)", () => {
    const writerImporters = importersOf((h) => h.specifier.startsWith(`${PACKAGE_NAME}/writer`) || /\/src\/(writer|service|store)(\.ts)?$/.test(h.specifier));
    expect(writerImporters).toEqual([...ALLOWED_WRITER_IMPORTERS].sort());
  });

  it("bare listede kallere importerer lese-flaten (pakken er DORMANT: ingen importør i apps/*)", () => {
    const readerImporters = importersOf((h) => h.specifier === PACKAGE_NAME || /\/src\/(index|reader|drift|risk|skill|lifecycle|errors|ports)(\.ts)?$/.test(h.specifier));
    expect(readerImporters).toEqual([...ALLOWED_READER_IMPORTERS].sort());
    expect(hits.filter((h) => h.file.startsWith("apps/"))).toEqual([]);
  });

  it("tool-gateway, policy, core og contracts importerer ALDRI pakken (ingen syklus, ingen beslutningsvei)", () => {
    for (const root of NEVER_IMPORT_ROOTS) expect(hits.filter((h) => h.file.startsWith(`${root}/`)), root).toEqual([]);
  });

  it("ingen annen pakke deklarerer pakken som avhengighet (package.json)", () => {
    const manifests = readFiles(["apps", "modules", "packages", "ops"], /^package\.json$/).filter((f) => !f.path.startsWith("modules/capability-registry/"));
    expect(manifests.length).toBeGreaterThan(10);
    for (const m of manifests) {
      const json = JSON.parse(m.text) as Record<string, Record<string, string> | undefined>;
      for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) expect(Object.keys(json[section] ?? {}), `${m.path} ${section}`).not.toContain(PACKAGE_NAME);
    }
  });

  it("ingen beregnet (ikke-bokstavelig) dynamisk import i pakkens kildekode", () => {
    for (const file of walk(join(PKG, "src"))) {
      for (const ref of importsOf(readFileSync(file, "utf8"), file)) expect(ref.specifier, `${rel(file)} ${ref.kind}`).not.toBeNull();
    }
  });
});

// ---------------------------------------------------------------------------------------------------- skjulte veier inn (A-L6)

/**
 * Filene utenfor pakken som får ha registerets TABELLNAVN som strengliteral: fiksturer i program-indeksens og CI0s navnevakter (`single-capability-registry`: ingen ANNEN komponent kan planlegge et register med dette navnet), og NTB-03-vakten. Ingen av dem leser
 * eller skriver tabellene. Hver har en begrunnelse; en ny fil her er en bevisst, synlig endring (en fil som kommer til tabellene rått går utenom modulen).
 */
const TABLE_NAME_MENTIONS: Readonly<Record<string, string>> = {
  "modules/core/test/wpjx0-single-owner.test.ts": "NTB-03-vakten: `capability_registry` er et forbudt tabellnavn for en JX-skjerv (fikstur)",
  "packages/contracts/test/program-index-fix1-rules.test.ts": "navnevakten `single-capability-registry`: fikstur for konkurrerende registre",
  "packages/contracts/test/program-index-scan.test.ts": "navnevakten `single-capability-registry`: fiksturer for konkurrerende registre og kolonnenavn",
  "packages/contracts/test/wpci0-ownership-guards.test.ts": "CI0s eierskapsvakt: selvtest av navnevakten `single-capability-registry`"
};
/** Produksjonskode (`src`) der beregnet dynamisk lasting (`import(x)`, `require(x)`, `createRequire`) aldri er tillatt, fil -> begrunnelse. TOM: ingen produksjonskode i appene eller i de delene som aldri kan avhenge av registeret laster noe beregnet. */
const DYNAMIC_LOAD_EXCEPTIONS: Readonly<Record<string, string>> = {};
const inProductionScope = (path: string): boolean => /^apps\/[^/]+\/src\//.test(path) || NEVER_IMPORT_ROOTS.some((root) => path.startsWith(`${root}/src/`));

const importerFiles = new Set([...ALLOWED_WRITER_IMPORTERS, ...ALLOWED_READER_IMPORTERS]);
const escapesIn = (kinds: readonly EscapeKind[], files: ReadonlyArray<{ path: string; text: string }>, prefilter: RegExp): string[] => {
  const out: string[] = [];
  for (const f of files) {
    if (!prefilter.test(f.text)) continue;
    for (const e of registryEscapes(f.text, f.path)) if (kinds.includes(e.kind)) out.push(`${f.path}:${e.line}:${e.kind}`);
  }
  return out;
};

describe("skjulte veier inn: strengliteraler med registerets navn og beregnet lasting (A-L6)", () => {
  it("ingen fil utenfor pakken har pakkenavnet (eller en del av det) som strengliteral, med unntak av de listede importørene", () => {
    const files = everything.filter((f) => !importerFiles.has(f.path));
    expect(escapesIn(["spelling_package"], files, /capab/)).toEqual([]);
  }, 60_000);

  it("ingen fil utenfor pakken har tabell- eller revisjonsnavnene (`capability_registry`) som strengliteral, med unntak av de listede fiksturene", () => {
    const files = everything.filter((f) => TABLE_NAME_MENTIONS[f.path] === undefined);
    expect(escapesIn(["spelling_table"], files, /capability_registry/)).toEqual([]);
  }, 60_000);

  it("skanningen er ikke vakuøs: uten unntak finner den NØYAKTIG de listede fiksturene (og ingen andre) med tabellnavnet som strengliteral", () => {
    const hits = escapesIn(["spelling_table"], everything, /capability_registry/);
    expect([...new Set(hits.map((h) => h.split(":")[0]))].sort()).toEqual(Object.keys(TABLE_NAME_MENTIONS).sort());
  }, 60_000);

  it("unntakslisten råtner ikke: hver listet fil finnes og har faktisk treffet den er unntatt for", () => {
    for (const path of Object.keys(TABLE_NAME_MENTIONS)) {
      const file = everything.find((f) => f.path === path);
      expect(file, path).toBeDefined();
      expect(registryEscapes(file?.text ?? "", path).some((e) => e.kind === "spelling_table"), path).toBe(true);
      expect(TABLE_NAME_MENTIONS[path]?.length ?? 0, path).toBeGreaterThan(20);
    }
    for (const path of Object.keys(DYNAMIC_LOAD_EXCEPTIONS)) expect(everything.some((f) => f.path === path), path).toBe(true);
  });

  it("ingen produksjonskode i appene og i tool-gateway, policy, core og contracts laster noe beregnet (`import(x)`, `require(x)`, `createRequire`), med unntak av de listede", () => {
    const files = everything.filter((f) => inProductionScope(f.path) && DYNAMIC_LOAD_EXCEPTIONS[f.path] === undefined);
    // vakten leser faktisk en bred mengde produksjonsfiler (ikke en tom mengde som alltid består)
    expect(files.length).toBeGreaterThan(150);
    expect(files.some((f) => f.path.startsWith("apps/api/src/"))).toBe(true);
    expect(files.some((f) => f.path.startsWith("modules/core/src/"))).toBe(true);
    expect(escapesIn(["non_literal_import", "non_literal_require", "create_require"], files, /import\s*\(|require|createRequire/)).toEqual([]);
  }, 60_000);
});

/** Mutantfilene fra delta-reviewen (A-L6): fire veier som vakten alltid fanget og tre den ikke fanget. Hver må felle vakten (som en importør, en stavemåte eller en beregnet lasting). */
const VARIANTS: ReadonlyArray<{ name: string; text: string; needs: readonly EscapeKind[] }> = [
  { name: "statisk import", text: 'import { PgCapabilityRegistryReader } from "@jarvis/capability-registry";\nexport const v1 = PgCapabilityRegistryReader;', needs: ["spelling_package"] },
  { name: "dynamisk import med bokstavelig spesifier", text: 'export async function v2(): Promise<unknown> {\n  return import("@jarvis/capability-registry/writer");\n}', needs: ["spelling_package"] },
  { name: "dynamisk import av en sammensatt spesifier (join)", text: 'export async function v3(): Promise<unknown> {\n  return import(["@jarvis", "capability-registry/writer"].join("/"));\n}', needs: ["spelling_package", "non_literal_import"] },
  {
    name: "dynamisk import av en variabel satt sammen av to deler",
    text: 'export async function v4(): Promise<unknown> {\n  const name = "@jarvis/capability" + "-registry/writer";\n  return import(name);\n}',
    needs: ["spelling_package", "non_literal_import"]
  },
  {
    name: "createRequire",
    text: 'import { createRequire } from "node:module";\n\nconst req = createRequire(import.meta.url);\nexport const v5 = req("@jarvis/capability-registry/writer") as unknown;',
    needs: ["spelling_package", "create_require"]
  },
  { name: "relativ sti inn i kildekoden", text: 'export * from "../../../modules/capability-registry/src/service.ts";', needs: ["spelling_package"] },
  { name: "re-eksport", text: 'export * from "@jarvis/capability-registry/writer";', needs: ["spelling_package"] }
];

/** Fiksturer der KUN ÉN vei er til stede (ingen annen vakt kan felle dem): hver detektor må stå på egne ben. */
const SINGLES: ReadonlyArray<{ name: string; text: string; kinds: readonly EscapeKind[] }> = [
  { name: "bare beregnet import (delene ligner ikke pakken)", text: 'const part = ["@jarvis", "capab" + "ility-regis" + "try/writer"].join("/");\nexport const f = () => import(part);', kinds: ["non_literal_import"] },
  { name: "bare beregnet require", text: 'declare const require: (name: string) => unknown;\nconst name = "a" + "b";\nexport const r = require(name);', kinds: ["non_literal_require"] },
  { name: "bare createRequire (importert og kalt, ingen bokstavelig pakke)", text: 'import { createRequire } from "node:module";\nconst load = createRequire(import.meta.url);\nexport const z = load(String(Date.now()));', kinds: ["create_require", "create_require"] },
  { name: "createRequire som medlem (`module.createRequire`)", text: 'import * as m from "node:module";\nexport const load = m.createRequire(import.meta.url);', kinds: ["create_require"] },
  { name: "bare pakkenavn som streng", text: 'export const name = "@jarvis/capability-registry";', kinds: ["spelling_package"] },
  { name: "bare tabellnavn i en SQL-streng", text: 'export const sql = "SELECT 1 FROM capability_registry_skills";', kinds: ["spelling_table"] },
  { name: "tabellnavn i hodet av en mal", text: "export const t = (x: string) => `capability_registry_${x}`;", kinds: ["spelling_table"] },
  { name: "pakkenavn i en mal uten innsetting", text: "export const p = `@jarvis/capability-registry/writer`;", kinds: ["spelling_package"] },
  { name: "tabellnavn i halen av en mal", text: "export const t = (x: string) => `${x}_capability_registry`;", kinds: ["spelling_table"] },
  { name: "tabellnavn i midten av en mal", text: "export const t = (x: string, y: string) => `a${x}capability_registry${y}b`;", kinds: ["spelling_table"] },
  { name: "pakkenavn i midten av en mal", text: "export const p = (x: string, y: string) => `a${x}@jarvis/capability-registry${y}b`;", kinds: ["spelling_package"] }
];

/** Ting som IKKE er en vei inn og ikke skal felle vakten (modellgatewayens egen `capability-registry.ts`, kommentarer, bokstavelige imports og typeimporter). */
const HARMLESS: ReadonlyArray<{ name: string; text: string }> = [
  { name: "en kommentar som nevner pakken og tabellene", text: '// se @jarvis/capability-registry/writer og capability_registry_skills\n/* capability_registry */\nexport const x = 1;' },
  { name: "modellgatewayens egen registerfil (relativ sti med .ts)", text: 'import { ModelCapabilityRegistry } from "./capability-registry.ts";\nexport const y = ModelCapabilityRegistry;' },
  { name: "bokstavelig dynamisk import og typeimport av en annen pakke", text: 'export async function z(): Promise<unknown> {\n  const { chromium } = await import("playwright");\n  return chromium;\n}\nexport type B = import("playwright").Browser;' },
  { name: "bokstavelig require", text: 'declare const require: (name: string) => unknown;\nexport const fs = require("node:fs");' }
];

describe("vakten fanger de skjulte veiene (delta-reviewens mutantfiler) og kun dem", () => {
  const importerHit = (text: string): boolean => importsOf(text, "variant.ts").some((r) => r.specifier !== null && (isPackageSpecifier(r.specifier) || isInternalPath(r.specifier)));

  it.each(VARIANTS.map((v) => ({ ...v })))("$name: felles av vakten", ({ text, needs }) => {
    const kinds = new Set(registryEscapes(text, "variant.ts").map((e) => e.kind));
    for (const kind of needs) expect(kinds.has(kind), kind).toBe(true);
    // og de som alltid ble fanget av importørlisten er det fortsatt
    if (needs.length === 1 && needs[0] === "spelling_package") expect(importerHit(text)).toBe(true);
  });

  it.each(SINGLES.map((v) => ({ ...v })))("$name: gir nøyaktig den ene veien", ({ text, kinds }) => {
    expect(registryEscapes(text, "single.ts").map((e) => e.kind)).toEqual([...kinds]);
  });

  it.each(HARMLESS.map((v) => ({ ...v })))("$name: gir ingen treff", ({ text }) => {
    expect(registryEscapes(text, "harmless.ts")).toEqual([]);
    expect(importerHit(text)).toBe(false);
  });

  it("treffene bærer linjenummer og slags, aldri selve strengen", () => {
    const hits = registryEscapes('const a = 1;\nexport const sql = "SELECT 1 FROM capability_registry_skills";\n', "line.ts");
    expect(hits).toEqual([{ kind: "spelling_table", line: 2, what: "table" }]);
    expect(JSON.stringify(hits)).not.toContain("SELECT");
  });
});

describe("vitest-aliasene (rotens vitest.config.ts)", () => {
  const config = readFileSync(join(ROOT, "vitest.config.ts"), "utf8");

  it("har begge aliasene, med subpath-en FØR hovedinngangen (ellers sluker prefikset subpath-en)", () => {
    const writerAt = config.indexOf('"@jarvis/capability-registry/writer"');
    const mainAt = config.indexOf('"@jarvis/capability-registry"');
    expect(writerAt).toBeGreaterThan(-1);
    expect(mainAt).toBeGreaterThan(-1);
    expect(writerAt).toBeLessThan(mainAt);
    expect(config).toContain("modules/capability-registry/src/writer.ts");
    expect(config).toContain("modules/capability-registry/src/index.ts");
  });
});
