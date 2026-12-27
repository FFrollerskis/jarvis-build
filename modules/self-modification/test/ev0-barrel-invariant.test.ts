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
  if (spec.startsWith("#")) return undefined; // pakke-interne `imports`: ikke løst her, så en re-eksport av en slik feiler til den er vurdert
  if (!spec.startsWith("@jarvis/")) return null;
  const [scope, name, ...rest] = spec.split("/");
  const pkg = packages.get(`${scope}/${name}`);
  const target = pkg?.exports[rest.length === 0 ? "." : `./${rest.join("/")}`];
  return pkg === undefined || target === undefined ? undefined : posix.join(pkg.dir, target);
};

/** Hvor en verdi kommer fra: modulen og navnet den har der (`*` = hele modulen). */
interface Origin { readonly spec: string; readonly name: string }
/** Uttrykket uten parenteser, `as`/`satisfies`/`!`/`<T>` og `await` (de endrer ikke hvilken verdi det er). */
const unwrap = (e: ts.Expression): ts.Expression =>
  ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e) || ts.isTypeAssertionExpression(e) || ts.isAwaitExpression(e) ? unwrap(e.expression) : e;
const objectMembers = (object: ts.ObjectLiteralExpression): ts.Expression[] =>
  object.properties.flatMap((p) => ts.isShorthandPropertyAssignment(p) ? [p.name] : ts.isPropertyAssignment(p) ? [p.initializer] : ts.isSpreadAssignment(p) ? [p.expression] : []);

/**
 * Spesifikasjonene `file` re-eksporterer verdier fra. Verdien følges gjennom lokale aliaser (`const a = importert`, `import a = ns.x`), egenskapsoppslag (`ns.x`), destrukturering, `as`/parenteser og `await import(...)`.
 * `export ... from`, `export { ... }`, `export default` (også objekter) og `export import` teller alltid. `export const` teller når `navn` er det SAMME som det importerte (en gjennomlevering som kan byttes ut), når hele modulen gis videre,
 * eller i en `index.ts` (barrel, uansett navn, også objekter). En avledet konstant med et nytt navn i en annen fil er en egen definisjon i den filen, ikke en re-eksport.
 */
const reexportedSpecs = (file: string, source: string): string[] => {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.ES2022, true);
  const known = new Map<string, Origin>(); // lokalt navn (kun verdier) -> opphav
  const originOf = (expr: ts.Expression): Origin | undefined => {
    const e = unwrap(expr);
    if (ts.isIdentifier(e)) return known.get(e.text);
    if (ts.isPropertyAccessExpression(e)) {
      const base = originOf(e.expression);
      return base && { spec: base.spec, name: e.name.text };
    }
    if (ts.isElementAccessExpression(e)) {
      const base = originOf(e.expression);
      return base && { spec: base.spec, name: ts.isStringLiteralLike(e.argumentExpression) ? e.argumentExpression.text : "*" }; // ukjent medlem: som hele modulen
    }
    const module = ts.isCallExpression(e) && e.expression.kind === ts.SyntaxKind.ImportKeyword ? e.arguments[0] : undefined;
    return module !== undefined && ts.isStringLiteralLike(module) ? { spec: module.text, name: "*" } : undefined;
  };
  const originOfEntity = (node: ts.EntityName): Origin | undefined => {
    if (ts.isIdentifier(node)) return known.get(node.text);
    const base = originOfEntity(node.left);
    return base && { spec: base.spec, name: node.right.text };
  };
  const importEquals = (st: ts.ImportEqualsDeclaration): Origin | undefined => {
    if (st.isTypeOnly) return undefined;
    if (!ts.isExternalModuleReference(st.moduleReference)) return originOfEntity(st.moduleReference);
    const module = st.moduleReference.expression;
    return ts.isStringLiteral(module) ? { spec: module.text, name: "*" } : undefined;
  };
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier) || st.importClause === undefined || st.importClause.isTypeOnly) continue;
    const spec = st.moduleSpecifier.text;
    const { name, namedBindings } = st.importClause;
    if (name) known.set(name.text, { spec, name: name.text });
    if (namedBindings && ts.isNamespaceImport(namedBindings)) known.set(namedBindings.name.text, { spec, name: "*" });
    if (namedBindings && ts.isNamedImports(namedBindings)) for (const el of namedBindings.elements) if (!el.isTypeOnly) known.set(el.name.text, { spec, name: (el.propertyName ?? el.name).text });
  }
  // Lokale aliaser (i kildeorden): `const a = importert`, `const { x } = ns`, `import a = ns.x`.
  for (const st of sf.statements) {
    if (ts.isImportEqualsDeclaration(st)) {
      const origin = importEquals(st);
      if (origin !== undefined) known.set(st.name.text, origin);
    } else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        const origin = d.initializer && originOf(d.initializer);
        if (origin === undefined) continue;
        if (ts.isIdentifier(d.name)) known.set(d.name.text, origin);
        else if (ts.isObjectBindingPattern(d.name)) for (const el of d.name.elements) if (ts.isIdentifier(el.name)) known.set(el.name.text, { spec: origin.spec, name: (el.propertyName ?? el.name).getText(sf) });
      }
    }
  }
  const specs: string[] = [];
  const passOn = (origin: Origin | undefined): void => { if (origin !== undefined) specs.push(origin.spec); };
  const barrel = posix.basename(file) === "index.ts";
  const passOnMembers = (expr: ts.Expression): void => {
    const e = unwrap(expr);
    if (ts.isObjectLiteralExpression(e)) for (const member of objectMembers(e)) { passOn(originOf(member)); passOnMembers(member); }
  };
  const exported = (st: ts.HasModifiers): boolean => ts.getModifiers(st)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) === true;
  for (const st of sf.statements) {
    if (ts.isExportDeclaration(st)) {
      const named = st.exportClause && ts.isNamedExports(st.exportClause) ? st.exportClause.elements : undefined;
      if (st.isTypeOnly) continue;
      if (st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
        if (named === undefined || named.some((el) => !el.isTypeOnly)) specs.push(st.moduleSpecifier.text);
      } else for (const el of named ?? []) if (!el.isTypeOnly) passOn(known.get((el.propertyName ?? el.name).text));
    } else if (ts.isExportAssignment(st)) {
      passOn(originOf(st.expression));
      passOnMembers(st.expression);
    } else if (ts.isImportEqualsDeclaration(st) && exported(st)) passOn(importEquals(st));
    else if (ts.isVariableStatement(st) && exported(st)) {
      for (const d of st.declarationList.declarations) {
        if (d.initializer === undefined) continue;
        const origin = originOf(d.initializer);
        const names = ts.isIdentifier(d.name) ? [{ exportedAs: d.name.text, from: origin?.name }]
          : d.name.elements.flatMap((el) => ts.isBindingElement(el) && ts.isIdentifier(el.name) ? [{ exportedAs: el.name.text, from: (el.propertyName ?? el.name).getText(sf) }] : []);
        if (barrel || (origin?.name === "*" && ts.isIdentifier(d.name)) || names.some((n) => n.from === n.exportedAs)) passOn(origin);
        if (barrel) passOnMembers(d.initializer);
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

  it("verdien følges også gjennom lokale aliaser, egenskaper, destrukturering, objekter, `await import` og `export import`", () => {
    const at = "modules/zz-new/src/index.ts";
    const outside = "modules/zz-new/src/wiring.ts";
    const from = "../../core/src/index.ts";
    const named = `import { withTenantTransaction } from "${from}";\n`;
    const ns = `import * as core from "${from}";\n`;
    // teller i enhver fil
    for (const source of [
      `${ns}export default core.withTenantTransaction;`, `${ns}export default core["withTenantTransaction"];`,
      `${ns}export const withTenantTransaction = core.withTenantTransaction;`, `${ns}export const { withTenantTransaction } = core;`,
      `${named}const tx = withTenantTransaction;\nexport { tx };`, `${named}const tx = withTenantTransaction;\nexport default tx;`,
      `${named}const first = withTenantTransaction;\nconst second = first;\nexport { second };`,
      `${ns}export import tx = core.withTenantTransaction;`, `export import core = require("${from}");`,
      `${named}export default { withTenantTransaction };`, `${named}export default { run: { tx: withTenantTransaction as never } };`,
      `export const core = await import("${from}");`, `export default await import("${from}");`
    ]) for (const file of [at, outside]) expect(check(file, source).findings, `${file}: ${source}`).toHaveLength(1);
    // nytt navn: teller i en `index.ts`, ikke ellers
    for (const source of [
      `${named}export const tx = (withTenantTransaction as never);`, `${ns}export const tx = core.withTenantTransaction;`,
      `${ns}export const { withTenantTransaction: tx } = core;`, `${named}export const api = { run: withTenantTransaction };`
    ]) {
      expect(check(at, source).findings, source).toHaveLength(1);
      expect(check(outside, source).findings, source).toEqual([]);
    }
    for (const source of [`${named}const tx = withTenantTransaction;`, `${named}export const n = { total: 1 };`, `${named}export default { total: 1 };`]) {
      expect(check(at, source).findings, source).toEqual([]);
    }
    expect(check(at, `export * from "#internal/policy";`).unresolved).toHaveLength(1);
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
