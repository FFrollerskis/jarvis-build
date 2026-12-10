import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/**
 * WP-EV18: AST-hjelpere for import-graf- og tripwire-vaktene. Importer leses fra et ekte syntakstre (`typescript`), ikke med regex, så en kommentar eller en streng som NEVNER en pakke aldri gir falsk alarm, mens
 * `import`, `export ... from`, dynamisk `import()`, `require()` og `import x = require()` alle fanges (også `import type`, som er strengere enn kjøretidsgrafen).
 */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
export const PKG = join(ROOT, "modules", "capability-registry");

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
// Skjulte veier inn til registeret (A-L6): alt en kildefil kan gjøre for å nå pakken uten en bokstavelig, synlig `import`
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Pakkenavnet og dets understier (`@jarvis/capability-registry`, `capability-registry/writer`), også som DEL av en sammensatt streng (`"@jarvis/capability" + "-registry"` gir `@jarvis/capability` som en av delene). */
export const PACKAGE_SPELLING = /@jarvis\/capability|capability-registry\//;
/** Tabell- og revisjonsnavnene (`capability_registry_skills`, `capability_registry.transition`): en fil som skriver dem rått går utenom modulen. (`capability-registry.ts` med bindestrek og punktum er modellgatewayens EGEN fil og er ikke dette.) */
export const TABLE_SPELLING = /capability_registry/;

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

const SKIPPED = new Set(["node_modules", "dist", ".git", "var", "coverage"]);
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

/** Eksporterte navn på toppnivå i en fil (funksjoner, klasser, konstanter, typer, grensesnitt; også medlemmene i et eksportert grensesnitt som `Interface.member`). */
export function exportedNames(text: string, fileName = "file.ts"): { names: string[]; members: Record<string, string[]> } {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const names: string[] = [];
  const members: Record<string, string[]> = {};
  const exported = (node: ts.Node): boolean => (ts.canHaveModifiers(node) ? (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword) : false);
  for (const node of source.statements) {
    if (ts.isInterfaceDeclaration(node) && exported(node)) {
      names.push(node.name.text);
      members[node.name.text] = node.members.map((m) => (m.name !== undefined && (ts.isIdentifier(m.name) || ts.isStringLiteralLike(m.name)) ? m.name.text : "?")).sort();
    } else if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node)) && exported(node) && node.name !== undefined) {
      names.push(node.name.text);
    } else if (ts.isVariableStatement(node) && exported(node)) {
      for (const d of node.declarationList.declarations) if (ts.isIdentifier(d.name)) names.push(d.name.text);
    }
  }
  return { names: names.sort(), members };
}
