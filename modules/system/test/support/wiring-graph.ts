import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import ts from "typescript";
import { REPO_ROOT } from "../../src/paths.ts";

/**
 * WP-CRIT1: import-graf over produksjonskoden, lest med TypeScript-parseren. Brukes av `unwired.guard` (AC1) og av de andre koblingsvaktene til å avgjøre hva som er «kjørende kode».
 *
 * Nåbarheten er symbolnivå gjennom tønner (`index.ts`): `import { X } from "@jarvis/pakke"` gjør bare filen som FAKTISK definerer `X` (og mellomleddene) nådd, ikke alt tønnen re-eksporterer.
 * Uten dette ville hver ubrukt modul bak en tønne sett koblet ut. Et navneromsimport (`import * as x`), et sideeffekt-import, `import()`/`require()` med literal spesifikator og
 * `new URL("./fil", import.meta.url)` tar hele målmodulen. Type-imports og type-eksporter teller aldri (kjøretiden sletter dem).
 *
 * GRENSER (ærlig): «nådd» betyr importert av en sammensetning, ikke at funksjonen faktisk kalles; en modul som registrerer seg selv kun via en tønne-`export *` teller ikke;
 * innebygde CJS-mønstre følges ikke. Ikke-literale dynamiske imports kan ikke følges og meldes som problem.
 */

const GROUPS = ["apps", "modules", "packages"] as const;
const SOURCE = /\.(?:ts|tsx|mts|mjs|js|cjs)$/;
const DECLARATION = /\.d\.(?:ts|mts|cts)$/;
/** Testharnessen er test-infrastruktur, ikke produksjonskode (`pnpm check:containment` sørger for at produksjonen aldri refererer den). */
const HARNESS_DIR = "modules/system/";

export interface ModuleInfo {
  /** `sideEffect` = `import "x"` uten bindinger (kjører modulen, men gir ingen navn). */
  readonly imports: ReadonlyArray<{ readonly spec: string; readonly names: readonly string[]; readonly whole: boolean; readonly sideEffect?: boolean }>;
  readonly reexports: ReadonlyArray<{ readonly exported: string; readonly imported: string; readonly spec: string }>;
  readonly starExports: readonly string[];
  readonly starAs: ReadonlyArray<{ readonly name: string; readonly spec: string }>;
  /** Navnene modulen selv eksporterer (verdier og typer), uten videre-eksporter. */
  readonly exports: ReadonlySet<string>;
  readonly dynamic: readonly string[];
  readonly computed: readonly string[];
  /** Har filen kjørende kode (noe annet enn typer, type-imports og `declare`)? */
  readonly hasRuntime: boolean;
}

export interface RepoView {
  /** Produksjonsfiler `{apps,modules,packages}/<x>/src/**` (uten `.d.ts` og testharnessen), sortert. */
  readonly files: readonly string[];
  has(rel: string): boolean;
  read(rel: string): string;
  module(rel: string): ModuleInfo;
  /** `undefined` = ekstern pakke (ikke fulgt), `null` = intern spesifikator som ikke løses (et problem). */
  resolve(from: string, spec: string): string | null | undefined;
}

const exists = new Map<string, boolean>();
const isFile = (rel: string): boolean => {
  let known = exists.get(rel);
  if (known === undefined) {
    const full = join(REPO_ROOT, rel);
    known = existsSync(full) && statSync(full).isFile();
    exists.set(rel, known);
  }
  return known;
};

let listedCache: readonly string[] | undefined;
function listProductionFiles(): readonly string[] {
  if (listedCache !== undefined) return listedCache;
  const out: string[] = [];
  const walk = (rel: string): void => {
    for (const entry of readdirSync(join(REPO_ROOT, rel), { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else if (SOURCE.test(entry.name) && !DECLARATION.test(entry.name)) out.push(child);
    }
  };
  for (const group of GROUPS) {
    for (const entry of readdirSync(join(REPO_ROOT, group), { withFileTypes: true })) {
      const src = `${group}/${entry.name}/src`;
      if (entry.isDirectory() && existsSync(join(REPO_ROOT, src)) && `${group}/${entry.name}/` !== HARNESS_DIR) walk(src);
    }
  }
  listedCache = out.sort();
  return listedCache;
}

interface Workspace {
  readonly dir: string;
  readonly exports: Readonly<Record<string, unknown>>;
}
let workspaceCache: ReadonlyMap<string, Workspace> | undefined;
function workspaces(): ReadonlyMap<string, Workspace> {
  if (workspaceCache !== undefined) return workspaceCache;
  const out = new Map<string, Workspace>();
  for (const group of GROUPS) {
    for (const entry of readdirSync(join(REPO_ROOT, group), { withFileTypes: true })) {
      const file = `${group}/${entry.name}/package.json`;
      if (!entry.isDirectory() || !isFile(file)) continue;
      const pkg = JSON.parse(readFileSync(join(REPO_ROOT, file), "utf8")) as { name?: string; exports?: Record<string, unknown> };
      if (pkg.name !== undefined) out.set(pkg.name, { dir: `${group}/${entry.name}`, exports: pkg.exports ?? {} });
    }
  }
  workspaceCache = out;
  return out;
}

const isTypeOnlyImport = (clause: ts.ImportClause): boolean => {
  if (clause.isTypeOnly) return true;
  const named = clause.namedBindings;
  return clause.name === undefined && named !== undefined && ts.isNamedImports(named) && named.elements.length > 0 && named.elements.every((e) => e.isTypeOnly);
};

/** `new URL("./x.ts", import.meta.url)`: en fil i koden som pekes på uten å importeres. */
const metaUrlTarget = (node: ts.NewExpression, sf: ts.SourceFile): string | undefined => {
  const [first, second] = node.arguments ?? [];
  if (node.expression.getText(sf) !== "URL" || first === undefined || second === undefined || !ts.isStringLiteralLike(first)) return undefined;
  return second.getText(sf) === "import.meta.url" && /^\.\.?\/.*\.(?:ts|mts|mjs|js|cjs)$/.test(first.text) ? first.text : undefined;
};

export function parseModule(rel: string, text: string): ModuleInfo {
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, rel.endsWith(".ts") || rel.endsWith(".mts") ? ts.ScriptKind.TS : ts.ScriptKind.JS);
  const imports: Array<{ spec: string; names: string[]; whole: boolean; sideEffect?: boolean }> = [];
  const reexports: Array<{ exported: string; imported: string; spec: string }> = [];
  const starExports: string[] = [];
  const starAs: Array<{ name: string; spec: string }> = [];
  const exportsSet = new Set<string>();
  const dynamic: string[] = [];
  const computed: string[] = [];
  let hasRuntime = false;

  for (const statement of sf.statements) {
    if (ts.isImportDeclaration(statement)) {
      const spec = (statement.moduleSpecifier as ts.StringLiteral).text;
      const clause = statement.importClause;
      if (clause === undefined) {
        imports.push({ spec, names: [], whole: true, sideEffect: true });
        hasRuntime = true;
        continue;
      }
      if (isTypeOnlyImport(clause)) continue;
      const names: string[] = [];
      let whole = false;
      if (clause.name !== undefined) names.push("default");
      const named = clause.namedBindings;
      if (named !== undefined) {
        if (ts.isNamespaceImport(named)) whole = true;
        else for (const element of named.elements) if (!element.isTypeOnly) names.push((element.propertyName ?? element.name).text);
      }
      imports.push({ spec, names, whole });
      continue;
    }
    if (ts.isExportDeclaration(statement)) {
      if (statement.isTypeOnly) continue;
      const spec = statement.moduleSpecifier === undefined ? undefined : (statement.moduleSpecifier as ts.StringLiteral).text;
      const clause = statement.exportClause;
      if (clause === undefined) {
        if (spec !== undefined) starExports.push(spec);
        hasRuntime = true;
        continue;
      }
      if (ts.isNamespaceExport(clause)) {
        if (spec !== undefined) starAs.push({ name: clause.name.text, spec });
        hasRuntime = true;
        continue;
      }
      for (const element of clause.elements) {
        if (element.isTypeOnly) continue;
        const exported = element.name.text;
        if (spec === undefined) {
          exportsSet.add(exported);
          continue;
        }
        reexports.push({ exported, imported: (element.propertyName ?? element.name).text, spec });
        hasRuntime = true;
      }
      continue;
    }
    if (ts.isExportAssignment(statement)) {
      exportsSet.add("default");
      hasRuntime = true;
      continue;
    }
    const modifiers = ts.canHaveModifiers(statement) ? (ts.getModifiers(statement) ?? []) : [];
    const exported = modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    const declared = modifiers.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword);
    if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement) || declared) {
      if (exported && (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement))) exportsSet.add(statement.name.text);
      continue;
    }
    hasRuntime = true;
    if (!exported) continue;
    if (ts.isVariableStatement(statement)) {
      const collect = (name: ts.BindingName): void => {
        if (ts.isIdentifier(name)) exportsSet.add(name.text);
        else for (const element of name.elements) if (!ts.isOmittedExpression(element)) collect(element.name);
      };
      for (const declaration of statement.declarationList.declarations) collect(declaration.name);
    } else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement) || ts.isModuleDeclaration(statement)) && statement.name !== undefined) {
      exportsSet.add(statement.name.text);
    }
    if (modifiers.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) exportsSet.add("default");
  }

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const isImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
      if (isImport || isRequire) {
        const argument = node.arguments[0];
        if (argument !== undefined && ts.isStringLiteralLike(argument)) dynamic.push(argument.text);
        else computed.push(argument === undefined ? "?" : argument.getText(sf));
      }
    }
    if (ts.isNewExpression(node)) {
      const target = metaUrlTarget(node, sf);
      if (target !== undefined) dynamic.push(target);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { imports, reexports, starExports, starAs, exports: exportsSet, dynamic, computed, hasRuntime };
}

const baseModules = new Map<string, ModuleInfo>();

const PRODUCTION = /^(?:apps|modules|packages)\/[^/]+\/src\//;
const isProduction = (rel: string): boolean => PRODUCTION.test(rel) && !rel.startsWith(HARNESS_DIR) && SOURCE.test(rel) && !DECLARATION.test(rel);

/**
 * Repoet slik grafen leser det. `overlay` endrer KUN det vakten ser (ingenting skrives): en tekst legger til eller erstatter en fil, `null` sletter den.
 * Slik bevises hver regel rød mot en bevisst brutt kopi av de ekte kildene. `isolated` = KUN overlay-filene finnes (ingen disk).
 */
export function repoView(overlay: Readonly<Record<string, string | null>> = {}, isolated = false): RepoView {
  const touched = new Map(Object.entries(overlay));
  const overlayModules = new Map<string, ModuleInfo>();
  const has = (rel: string): boolean => (touched.has(rel) ? touched.get(rel) !== null : !isolated && isFile(rel));
  const read = (rel: string): string => {
    const changed = touched.get(rel);
    if (changed === null || (changed === undefined && isolated)) throw new Error(`wiring_file_removed:${rel}`);
    return changed ?? readFileSync(join(REPO_ROOT, rel), "utf8");
  };
  const listed = isolated ? [] : listProductionFiles();
  const added = [...touched.keys()].filter((rel) => touched.get(rel) !== null && !listed.includes(rel) && isProduction(rel));
  const files = touched.size === 0 ? listed : [...listed.filter((rel) => touched.get(rel) !== null), ...added].sort();
  const tryFile = (rel: string): string | undefined => [rel, `${rel}.ts`, `${rel}.mts`, `${rel}.mjs`, `${rel}.js`, `${rel}/index.ts`].find(has);

  return {
    files,
    has,
    read,
    module(rel) {
      const cache = touched.has(rel) ? overlayModules : baseModules;
      let info = cache.get(rel);
      if (info === undefined) {
        info = parseModule(rel, read(rel));
        cache.set(rel, info);
      }
      return info;
    },
    resolve(from, spec) {
      if (spec.startsWith(".")) return tryFile(posix.normalize(posix.join(posix.dirname(from), spec))) ?? null;
      if (!spec.startsWith("@jarvis/")) return undefined;
      const [scope, name, ...rest] = spec.split("/");
      const workspace = workspaces().get(`${scope}/${name}`);
      if (workspace === undefined) return null;
      const target = workspace.exports[rest.length === 0 ? "." : `./${rest.join("/")}`];
      return typeof target === "string" ? (tryFile(posix.join(workspace.dir, target)) ?? null) : null;
    }
  };
}

/**
 * Et helt syntetisk repo for selvtestene: KUN de gitte filene finnes, så et rødbevis aldri avhenger av hvilke filer, rader eller datoer de ekte kildene har i dag.
 */
export const syntheticView = (files: Readonly<Record<string, string>>): RepoView => repoView(files, true);

export interface Reach {
  /** Filer som er nådd fra minst én inngang. */
  readonly reached: ReadonlySet<string>;
  /** Spesifikatorer, navn og beregnede imports grafen ikke kunne følge (grafen er da ikke komplett). Sortert. */
  readonly problems: readonly string[];
}

/** Nåbarhet fra `entries` (hver inngang tas i sin helhet). Se filhodet for reglene. */
export function reach(view: RepoView, entries: readonly string[]): Reach {
  const state = new Map<string, boolean>();
  const queue: Array<[string, boolean]> = [];
  const problems = new Set<string>();
  const take = (file: string, whole: boolean): void => {
    const current = state.get(file);
    if (current === undefined || (whole && !current)) {
      state.set(file, whole);
      queue.push([file, whole]);
    }
  };
  const target = (from: string, spec: string): string | undefined => {
    const found = view.resolve(from, spec);
    if (found === null) problems.add(`unresolved:${from}:${spec}`);
    return found ?? undefined;
  };
  /** Følger navnet til filen som definerer det; hvert mellomledd tas. `false` = navnet finnes ikke i denne grenen. */
  const follow = (file: string, name: string, seen: Set<string>): boolean => {
    const key = `${file}#${name}`;
    if (seen.has(key)) return false;
    seen.add(key);
    const info = view.module(file);
    if (info.exports.has(name)) {
      take(file, false);
      return true;
    }
    const reexport = info.reexports.find((r) => r.exported === name);
    if (reexport !== undefined) {
      take(file, false);
      const next = target(file, reexport.spec);
      if (next !== undefined && !follow(next, reexport.imported, seen)) take(next, false);
      return true;
    }
    const namespace = info.starAs.find((s) => s.name === name);
    if (namespace !== undefined) {
      take(file, false);
      const next = target(file, namespace.spec);
      if (next !== undefined) take(next, true);
      return true;
    }
    for (const spec of info.starExports) {
      const next = target(file, spec);
      if (next !== undefined && follow(next, name, seen)) {
        take(file, false);
        return true;
      }
    }
    return false;
  };

  for (const entry of entries) take(entry, true);
  while (queue.length > 0) {
    const [file, whole] = queue.shift() as [string, boolean];
    const info = view.module(file);
    for (const expression of info.computed) problems.add(`computed_import:${file}:${expression}`);
    for (const item of info.imports) {
      const next = target(file, item.spec);
      if (next === undefined) continue;
      take(next, item.whole);
      if (item.whole) continue;
      for (const name of item.names) if (!follow(next, name, new Set())) problems.add(`unresolved_name:${file}:${name}<-${next}`);
    }
    for (const spec of info.dynamic) {
      const next = target(file, spec);
      if (next !== undefined) take(next, true);
    }
    if (!whole) continue;
    for (const reexport of info.reexports) {
      const next = target(file, reexport.spec);
      if (next === undefined) continue;
      take(next, false);
      if (!follow(next, reexport.imported, new Set())) problems.add(`unresolved_name:${file}:${reexport.imported}<-${next}`);
    }
    for (const spec of [...info.starExports, ...info.starAs.map((s) => s.spec)]) {
      const next = target(file, spec);
      if (next !== undefined) take(next, true);
    }
  }
  return { reached: new Set(state.keys()), problems: [...problems].sort() };
}
