import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { posix } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { buildConstitution, classifySelfModification, protectionKey, type ConstitutionManifest } from "../src/index.ts";
import { checkedInManifest } from "./ev0-draft-fixture.ts";

/**
 * Barrels: en fil som re-eksporterer VERDIER fra en E3-fil bestemmer hva importørene får. En ny eksportlinje (et lokalt navn som skygger `export *`) kan erstatte en kontroll uten å røre den beskyttede filen, så den som re-eksporterer MÅ
 * selv være E3 i begge lag. Testen beregner kravet av kildekoden, så en ny barrel (eller en ny re-eksport) av en E3-fil fanges uten at noen lister den. Rene typeeksporter teller ikke (de forsvinner ved kjøring).
 * Pakkene løses av `exports` i hver `package.json` (ingen `paths` i noen `tsconfig`): derfor MÅ også oppløsningskonfigen være E3. Ren logikk (ingen DB).
 */
const ROOT = new URL("../../../", import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, ROOT), "utf8");
const manifest = checkedInManifest() as unknown as ConstitutionManifest;
const constitution = buildConstitution(manifest);
const isE3 = (path: string): boolean => constitution.classify([path]) === "E3";
/** Manifestet alene (samme semantikk som konstitusjonen, skrevet her så testen ikke deler en feil med koden). */
const byManifest = (path: string): boolean => {
  const key = protectionKey(path);
  return manifest.protected_paths.some((r) => {
    const v = protectionKey(r.value);
    if (r.kind === "prefix") return key.startsWith(v) || (v.endsWith("/") && key === v.slice(0, -1));
    return r.kind === "exact" ? key === v : r.kind === "suffix" ? key.endsWith(v) : key === v || key.endsWith(`/${v}`);
  });
};
const protectedInBoth = (path: string): boolean => classifySelfModification([path]) === "forbidden" && byManifest(path);

const SOURCE = /\.(ts|mts|cts|tsx|js|mjs|cjs)$/;
const SKIP = new Set(["node_modules", ".git", "test", "tests", "fixtures", "dist", "coverage"]);
const walk = (dir: string): string[] =>
  readdirSync(new URL(`${dir}/`, ROOT), { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return SKIP.has(e.name) ? [] : walk(`${dir}/${e.name}`);
    return SOURCE.test(e.name) && !/\.test\.[a-z]+$/.test(e.name) ? [`${dir}/${e.name}`] : [];
  });
const sources = ["apps", "modules", "packages", "ops", "infra"].flatMap(walk);
const packageFiles = ["apps", "modules", "packages"].flatMap((top) => readdirSync(new URL(`${top}/`, ROOT)).map((n) => `${top}/${n}/package.json`)).filter((p) => existsSync(new URL(p, ROOT)));
const packages = new Map(packageFiles.map((file) => {
  const json = JSON.parse(read(file)) as { name: string; exports?: Record<string, string> };
  return [json.name, { dir: posix.dirname(file), exports: json.exports ?? {} }] as const;
}));

const isFile = (path: string): boolean => existsSync(new URL(path, ROOT)) && statSync(new URL(path, ROOT)).isFile();
/** Repo-stien en spesifikasjon peker på; `null` = tredjepart/Node, `undefined` = skulle vært løst, men ble det ikke. */
const resolve = (from: string, spec: string): string | null | undefined => {
  if (spec.startsWith(".")) {
    const base = posix.join(posix.dirname(from), spec);
    return [base, base.replace(/\.js$/, ".ts"), `${base}.ts`, `${base}.mjs`, `${base}.js`, `${base}/index.ts`].find(isFile);
  }
  if (!spec.startsWith("@jarvis/")) return null;
  const [scope, name, ...rest] = spec.split("/");
  const pkg = packages.get(`${scope}/${name}`);
  const target = pkg?.exports[rest.length === 0 ? "." : `./${rest.join("/")}`];
  return pkg === undefined || target === undefined ? undefined : posix.join(pkg.dir, target);
};

/**
 * Spesifikasjonene `file` re-eksporterer verdier fra: `export ... from`, `export { importert }`, `export default importert` og `export const navn = importert`. Den siste teller når `navn` er det SAMME som det importerte (en gjennomlevering som
 * kan byttes ut), eller i en `index.ts` (barrel, uansett navn). En avledet konstant med et nytt navn i en annen fil er en egen definisjon i den filen, ikke en re-eksport.
 */
const reexportedSpecs = (file: string, source: string): string[] => {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.ES2022, true);
  const imported = new Map<string, { spec: string; name: string }>(); // lokalt navn (kun verdi-importer) -> spesifikasjon og eksportert navn
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier) || st.importClause === undefined || st.importClause.isTypeOnly) continue;
    const spec = st.moduleSpecifier.text;
    const { name, namedBindings } = st.importClause;
    if (name) imported.set(name.text, { spec, name: name.text });
    if (namedBindings && ts.isNamespaceImport(namedBindings)) imported.set(namedBindings.name.text, { spec, name: namedBindings.name.text });
    if (namedBindings && ts.isNamedImports(namedBindings)) for (const el of namedBindings.elements) if (!el.isTypeOnly) imported.set(el.name.text, { spec, name: (el.propertyName ?? el.name).text });
  }
  const specs: string[] = [];
  const passOn = (local: string): void => {
    const hit = imported.get(local);
    if (hit !== undefined) specs.push(hit.spec);
  };
  const barrel = posix.basename(file) === "index.ts";
  for (const st of sf.statements) {
    if (ts.isExportDeclaration(st)) {
      const named = st.exportClause && ts.isNamedExports(st.exportClause) ? st.exportClause.elements : undefined;
      if (st.isTypeOnly) continue;
      if (st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
        if (named === undefined || named.some((el) => !el.isTypeOnly)) specs.push(st.moduleSpecifier.text);
      } else for (const el of named ?? []) if (!el.isTypeOnly) passOn((el.propertyName ?? el.name).text);
    } else if (ts.isExportAssignment(st) && ts.isIdentifier(st.expression)) passOn(st.expression.text);
    else if (ts.isVariableStatement(st) && st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
      for (const d of st.declarationList.declarations) {
        if (d.initializer === undefined || !ts.isIdentifier(d.initializer)) continue;
        if (barrel || (ts.isIdentifier(d.name) && imported.get(d.initializer.text)?.name === d.name.text)) passOn(d.initializer.text);
      }
    }
  }
  return [...new Set(specs)];
};

interface Finding { readonly file: string; readonly target: string }
/** Brudd (re-eksport av en E3-fil fra en fil som ikke er E3 i begge lag) og spesifikasjoner som ikke lot seg løse. */
const check = (file: string, source: string): { findings: Finding[]; unresolved: string[] } => {
  const findings: Finding[] = [];
  const unresolved: string[] = [];
  for (const spec of reexportedSpecs(file, source)) {
    const target = resolve(file, spec);
    if (target === undefined) unresolved.push(`${file} -> ${spec}`);
    else if (target !== null && isE3(target) && !protectedInBoth(file)) findings.push({ file, target });
  }
  return { findings, unresolved };
};

describe("barrel-invarianten: den som re-eksporterer en E3-fil, er E3", () => {
  const results = sources.map((file) => check(file, read(file)));

  it("hver re-eksport i kildekoden lar seg løse, og ingen fil re-eksporterer en E3-fil uten selv å være E3 i begge lag", () => {
    expect(sources.length).toBeGreaterThan(500);
    expect(results.flatMap((r) => r.unresolved)).toEqual([]);
    expect(results.flatMap((r) => r.findings.map((f) => `${f.file} re-eksporterer ${f.target}`))).toEqual([]);
  });

  it("invarianten ser faktisk barrels: dagens pakke-barrels med E3-innhold finnes og er E3", () => {
    const barrels = sources.filter((file) => reexportedSpecs(file, read(file)).some((spec) => {
      const target = resolve(file, spec);
      return typeof target === "string" && isE3(target);
    }));
    for (const expected of ["modules/core/src/index.ts", "packages/contracts/src/index.ts", "modules/tool-gateway/src/index.ts", "modules/expertise/src/injection-port.ts", "modules/core/src/testing/index.ts"]) {
      expect(barrels).toContain(expected);
    }
    expect(barrels.length).toBeGreaterThan(20);
  });

  it("en ny barrel fanges, i hver re-eksportform; rene typeeksporter gjør ikke", () => {
    const at = "modules/zz-new/src/index.ts";
    const from = "../../core/src/index.ts";
    for (const source of [
      `export * from "${from}";`, `export * as core from "${from}";`, `export { withTenantTransaction } from "${from}";`,
      `export { withTenantTransaction } from "@jarvis/core";`, `import { withTenantTransaction } from "${from}";\nexport { withTenantTransaction };`,
      `import { withTenantTransaction as tx } from "${from}";\nexport const wrapped = tx;`, `import * as core from "${from}";\nexport default core;`
    ]) expect(check(at, source).findings.length, source).toBe(1);
    for (const source of [
      `export type * from "${from}";`, `export type { Database } from "${from}";`, `export { type Database } from "${from}";`,
      `import type { Database } from "${from}";\nexport { Database };`, `import { withTenantTransaction } from "${from}";\nexport const n = 1;`
    ]) expect(check(at, source).findings, source).toEqual([]);
    // Utenfor en `index.ts`: gjennomlevering under samme navn teller, en avledet konstant med nytt navn gjør ikke.
    const outside = "modules/zz-new/src/wiring.ts";
    expect(check(outside, `import { withTenantTransaction as base } from "${from}";\nexport const withTenantTransaction = base;`).findings).toHaveLength(1);
    expect(check(outside, `import { withTenantTransaction } from "${from}";\nexport const wrapped = withTenantTransaction;`).findings).toEqual([]);
  });

  it("en barrel som står i begge lag er lovlig (samme kilde som en E3-barrel gir ingen funn)", () => {
    expect(check("modules/core/src/index.ts", read("modules/core/src/index.ts")).findings).toEqual([]);
  });

  it("oppløsningskonfigen er E3: hver `package.json` (på alle nivåer), `tsconfig.base.json`, pnpm-filene og `.npmrc`", () => {
    for (const path of [...packageFiles, "package.json", "tsconfig.base.json", "pnpm-workspace.yaml", "pnpm-lock.yaml", ".npmrc", "modules/zz-new/package.json"]) {
      expect(protectedInBoth(path), path).toBe(true);
    }
  });
});
