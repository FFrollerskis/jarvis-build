import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/**
 * WP-EX0b: AST-hjelpere for importgraf- og tripwire-vaktene (samme metode som kapabilitetsregisterets `ast.ts`, tilpasset dette registeret). Importer leses fra et ekte syntakstre (`typescript`), ikke med regex, så en kommentar eller en streng som
 * NEVNER en pakke aldri gir falsk alarm, mens `import`, `export ... from`, dynamisk `import()`, `require()` og `import x = require()` alle fanges (også `import type`, som er strengere enn kjøretidsgrafen).
 */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
export const PKG = join(ROOT, "modules", "expert-registry");

export type ImportKind = "import" | "export" | "dynamic" | "require" | "import-equals";

export interface ImportRef {
  readonly kind: ImportKind;
  /** `null` når specifieren ikke er en bokstavelig streng (en beregnet dynamisk import: alltid forbudt i src). */
  readonly specifier: string | null;
  readonly typeOnly: boolean;
  /** Navngitte symboler (importert eller re-eksportert); `*` for `export *`/namespace-import. */
  readonly names: readonly string[];
}

export function importsOf(text: string, fileName = "file.ts"): ImportRef[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: ImportRef[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const clause = node.importClause;
      const names: string[] = [];
      let allTypeOnly = clause?.isTypeOnly === true;
      if (clause !== undefined) {
        if (clause.name !== undefined) names.push("default");
        const bindings = clause.namedBindings;
        if (bindings !== undefined && ts.isNamespaceImport(bindings)) names.push("*");
        if (bindings !== undefined && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) names.push((el.propertyName ?? el.name).text);
          if (!allTypeOnly && clause.name === undefined && bindings.elements.length > 0 && bindings.elements.every((el) => el.isTypeOnly)) allTypeOnly = true;
        }
      }
      out.push({ kind: "import", specifier: node.moduleSpecifier.text, typeOnly: allTypeOnly, names });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const names: string[] = [];
      let allTypeOnly = node.isTypeOnly;
      if (node.exportClause === undefined) names.push("*");
      else if (ts.isNamespaceExport(node.exportClause)) names.push("*");
      else {
        for (const el of node.exportClause.elements) names.push((el.propertyName ?? el.name).text);
        if (!allTypeOnly && node.exportClause.elements.length > 0 && node.exportClause.elements.every((el) => el.isTypeOnly)) allTypeOnly = true;
      }
      out.push({ kind: "export", specifier: node.moduleSpecifier.text, typeOnly: allTypeOnly, names });
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteralLike(node.moduleReference.expression)) {
      out.push({ kind: "import-equals", specifier: node.moduleReference.expression.text, typeOnly: node.isTypeOnly, names: [] });
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const isDynamic = callee.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(callee) && callee.text === "require";
      if (isDynamic || isRequire) {
        const arg = node.arguments[0];
        out.push({ kind: isDynamic ? "dynamic" : "require", specifier: arg !== undefined && ts.isStringLiteralLike(arg) ? arg.text : null, typeOnly: false, names: [] });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Skjulte veier inn til registeret: alt en kildefil kan gjøre for å nå pakken eller tabellene uten en bokstavelig, synlig `import`
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Pakkenavnet og dets understier (`@jarvis/expert-registry`, `expert-registry/writer`, `modules/expert-registry/src/...`) som del av en streng. Et navn som er delt i biter (`"@jarvis/expert" + "-registry"`) fanges IKKE her: det ender som en beregnet
 * `import(x)`/`require(x)`, og den fanges av `non_literal_import`/`non_literal_require`.
 */
export const PACKAGE_SPELLING = /@jarvis\/expert-registry|expert-registry\//;
/**
 * De åtte tabellnavnene som SQL: `expert_versions` osv. som egne ord, og `experts` kun i en SQL-posisjon (`FROM experts`, `INTO experts`, `UPDATE experts`, `JOIN experts`, `TABLE experts`, også `public.experts` og `"experts"`), fordi «experts» ellers er et vanlig
 * engelsk ord. En streng som SLUTTER på prefikset `expert_` (`"expert_" + kind`, `` `expert_${kind}` ``) teller også: tabellnavnet bygges da av en variabel. En fil som skriver dem rått går utenom modulen. Regulære uttrykk og kommentarer er ikke strenger og
 * telles ikke. SQL delt på andre steder (`"expert" + "_versions"`) kan ikke sees statisk; det er en kjent rest (databasens RLS og tilgangsrettigheter er sperren).
 */
export const TABLE_SPELLING =
  /\bexpert_(?:versions|claims|sources|evals|recall_events|usage_events|version_transitions)\b|\b(?:from|into|update|join|table|truncate)\s+(?:only\s+)?(?:"?public"?\s*\.\s*)?"?experts\b"?|\bexpert_$/i;

export type EscapeKind = "spelling_package" | "spelling_table" | "non_literal_import" | "non_literal_require" | "create_require";

export interface Escape {
  readonly kind: EscapeKind;
  readonly line: number;
  /** Aldri selve strengen (kun hva slags treff det var). */
  readonly what: string;
}

/**
 * Finner veiene en fil kan bruke for å nå registeret ved siden av en synlig `import` (AST, ikke regex): (1) strengliteral (også `NoSubstitutionTemplateLiteral` og delene av en mal) som inneholder en av stavemåtene; (2) `import(x)` og `require(x)`
 * der `x` ikke er en bokstavelig streng (en beregnet spesifier kan settes sammen av deler som ingen av hver for seg ser ut som pakken); (3) `createRequire` (importert eller kalt): resultatet kan kalles med en hvilken som helst streng.
 * Dette er en TRIPWIRE, ikke et bevis: en fil kan alltid gjøre noe jeg ikke har tenkt på; den siste kontrollen er review av enhver ny import.
 */
export function registryEscapes(text: string, fileName = "file.ts"): Escape[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: Escape[] = [];
  const lineOf = (node: ts.Node): number => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      if (PACKAGE_SPELLING.test(node.text)) out.push({ kind: "spelling_package", line: lineOf(node), what: "package" });
      if (TABLE_SPELLING.test(node.text)) out.push({ kind: "spelling_table", line: lineOf(node), what: "table" });
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const arg = node.arguments[0];
      const literal = arg !== undefined && ts.isStringLiteralLike(arg);
      if (callee.kind === ts.SyntaxKind.ImportKeyword && !literal) out.push({ kind: "non_literal_import", line: lineOf(node), what: "import()" });
      if (ts.isIdentifier(callee) && callee.text === "require" && !literal) out.push({ kind: "non_literal_require", line: lineOf(node), what: "require()" });
      if ((ts.isIdentifier(callee) && callee.text === "createRequire") || (ts.isPropertyAccessExpression(callee) && callee.name.text === "createRequire")) out.push({ kind: "create_require", line: lineOf(node), what: "createRequire()" });
    }
    if (ts.isImportDeclaration(node) && node.importClause?.namedBindings !== undefined && ts.isNamedImports(node.importClause.namedBindings)) {
      for (const el of node.importClause.namedBindings.elements) if ((el.propertyName ?? el.name).text === "createRequire") out.push({ kind: "create_require", line: lineOf(node), what: "import createRequire" });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

export interface StringToken {
  readonly value: string;
  readonly line: number;
}

/** Alle strengtokener i en fil (vanlige strenger, maler uten innsetting og delene av maler med innsetting). Kommentarer og regulære uttrykk er ikke strenger. */
export function stringsOf(text: string, fileName = "file.ts"): StringToken[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: StringToken[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      out.push({ value: node.text, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

export type AmbientKind = "process" | "global_this" | "fetch" | "eval" | "function_ctor" | "require";

/** Navnet på en egenskap eller et medlem (`x.globalThis`, `{ globalThis: 1 }`, `class { globalThis = 1 }`, `{ globalThis() {} }`): en etikett, ikke en referanse til den globale. */
function isMemberName(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent)) return parent.name === node;
  if (ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent) || ts.isPropertySignature(parent) || ts.isMethodDeclaration(parent) || ts.isMethodSignature(parent) || ts.isEnumMember(parent)) return parent.name === node;
  return false;
}

export interface AmbientUse {
  readonly kind: AmbientKind;
  readonly line: number;
}

/**
 * Omgivelsesautoritet i en fil (AST): `process.x`/`process["x"]` (miljø, signaler, avslutning), enhver `globalThis`, kall til `fetch`, `eval`, `require` og `Function(...)`/`new Function(...)`. Registerpakken får ikke bruke noen av dem: miljøet leses ett sted (eier-inngangen),
 * og pakken har verken nett, filsystem eller beregnet kode. En lokal variabel som heter noe annet, en egenskap som heter `process` eller en funksjon som heter `fetchRows` er ikke omgivelsesautoritet og telles ikke.
 */
export function ambientUse(text: string, fileName = "file.ts"): AmbientUse[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: AmbientUse[] = [];
  const lineOf = (node: ts.Node): number => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const visit = (node: ts.Node): void => {
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && ts.isIdentifier(node.expression) && node.expression.text === "process") out.push({ kind: "process", line: lineOf(node) });
    if (ts.isIdentifier(node) && node.text === "globalThis" && !isMemberName(node)) out.push({ kind: "global_this", line: lineOf(node) });
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const name = node.expression.text;
      if (name === "fetch") out.push({ kind: "fetch", line: lineOf(node) });
      if (name === "eval") out.push({ kind: "eval", line: lineOf(node) });
      if (name === "require") out.push({ kind: "require", line: lineOf(node) });
      if (name === "Function") out.push({ kind: "function_ctor", line: lineOf(node) });
    }
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Function") out.push({ kind: "function_ctor", line: lineOf(node) });
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

const SKIPPED = new Set(["node_modules", "dist", ".git", "var", "coverage", ".claude"]);
const TS_FILE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

export function walk(directory: string, accept: RegExp = TS_FILE): string[] {
  const out: string[] = [];
  const go = (dir: string): void => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (SKIPPED.has(name)) continue;
      const full = join(dir, name);
      const info = statSync(full);
      if (info.isDirectory()) go(full);
      else if (info.isFile() && accept.test(name)) out.push(full);
    }
  };
  go(directory);
  return out.sort();
}

export const rel = (file: string): string => relative(ROOT, file).split(sep).join("/");

export interface RepoFile {
  readonly path: string;
  readonly text: string;
}

export function readFiles(directories: readonly string[], accept: RegExp = TS_FILE): RepoFile[] {
  const out: RepoFile[] = [];
  for (const d of directories) for (const file of walk(join(ROOT, d), accept)) out.push({ path: rel(file), text: readFileSync(file, "utf8") });
  return out;
}
