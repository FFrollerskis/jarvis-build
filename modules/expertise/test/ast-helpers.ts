import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/**
 * Hjelpere for vakttestene (K10): ekte AST (TypeScript-kompilatoren fra rotens devDependencies - ingen ny avhengighet), saa kommentarer og strenger aldri gir falske treff og
 * en import ikke kan skjules bak formatering. Kun lesing av filer.
 */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const PKG = join(ROOT, "modules", "expertise");

export function walkFiles(dir: string, pattern: RegExp, skip: ReadonlySet<string> = new Set(["node_modules", "dist", ".git"])): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    if (skip.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walkFiles(full, pattern, skip));
    else if (pattern.test(entry) && !entry.endsWith(".d.ts")) out.push(full);
  }
  return out.sort();
}

/** ALLE kildefiler under `src/` (`.ts/.mts/.cts/.js/.mjs/.cjs`), ikke en fast liste og ikke bare `.ts`: en `.mjs` i `src/` ville ellers ligget utenfor alle vakter. */
export const CODE_FILE = /\.(?:c|m)?[jt]s$/;
export const srcFiles = (): string[] => walkFiles(join(PKG, "src"), CODE_FILE);
export const testFiles = (): string[] => walkFiles(join(PKG, "test"), CODE_FILE);
export const rel = (file: string): string => relative(ROOT, file).split("\\").join("/");

export function parse(file: string): ts.SourceFile {
  return ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
}

export interface ImportRef {
  file: string;
  specifier: string;
  kind: "import" | "export" | "dynamic" | "require";
  /** Navngitte importer (`import { a, b }`); `*` for namespace/`export *`; `default` for default; tom liste for sideeffekt-import. */
  names: string[];
  typeOnly: boolean;
}

/** ALLE modulreferanser i en fil (statiske import/export-from, `import()`, `require()`, `import x = require()`), uavhengig av formatering og uten treff i kommentarer/strenger. */
export function importsOf(file: string): ImportRef[] {
  const out: ImportRef[] = [];
  const sf = parse(file);
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const names: string[] = [];
      const clause = node.importClause;
      if (clause?.name !== undefined) names.push("default");
      const bindings = clause?.namedBindings;
      if (bindings !== undefined) {
        if (ts.isNamespaceImport(bindings)) names.push("*");
        else for (const el of bindings.elements) names.push((el.propertyName ?? el.name).text);
      }
      out.push({ file, specifier: node.moduleSpecifier.text, kind: "import", names, typeOnly: clause?.isTypeOnly === true });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
      const names: string[] = [];
      const clause = node.exportClause;
      if (clause === undefined) names.push("*");
      else if (ts.isNamespaceExport(clause)) names.push("*");
      else for (const el of clause.elements) names.push((el.propertyName ?? el.name).text);
      out.push({ file, specifier: node.moduleSpecifier.text, kind: "export", names, typeOnly: node.isTypeOnly });
    } else if (ts.isCallExpression(node)) {
      const arg = node.arguments[0];
      if (arg !== undefined && ts.isStringLiteralLike(arg)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) out.push({ file, specifier: arg.text, kind: "dynamic", names: ["*"], typeOnly: false });
        else if (ts.isIdentifier(node.expression) && node.expression.text === "require") out.push({ file, specifier: arg.text, kind: "require", names: ["*"], typeOnly: false });
      }
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteral(node.moduleReference.expression)) {
      out.push({ file, specifier: node.moduleReference.expression.text, kind: "require", names: ["*"], typeOnly: false });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** Relativ = `./` eller `../`. En absolutt sti (`/x`) er IKKE relativ (den ville ellers sluppet gjennom «relativ eller paa listen»-kontrollen). */
export const isRelative = (specifier: string): boolean => specifier.startsWith("./") || specifier.startsWith("../");

/** Navn paa alt en fil eksporterer paa toppnivaa (funksjoner, klasser, variabler, typer, `export { a as b }`). */
export function exportedNames(file: string): Array<{ name: string; kind: "function" | "class" | "variable" | "type" | "other" }> {
  const out: Array<{ name: string; kind: "function" | "class" | "variable" | "type" | "other" }> = [];
  const sf = parse(file);
  const isExported = (node: ts.Node): boolean => (ts.getCombinedModifierFlags(node as ts.Declaration) & ts.ModifierFlags.Export) !== 0;
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined && isExported(stmt)) out.push({ name: stmt.name.text, kind: "function" });
    else if (ts.isClassDeclaration(stmt) && stmt.name !== undefined && isExported(stmt)) out.push({ name: stmt.name.text, kind: "class" });
    else if (ts.isVariableStatement(stmt) && isExported(stmt)) {
      for (const d of stmt.declarationList.declarations) if (ts.isIdentifier(d.name)) out.push({ name: d.name.text, kind: "variable" });
    } else if ((ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt) || ts.isEnumDeclaration(stmt)) && isExported(stmt)) out.push({ name: stmt.name.text, kind: "type" });
    else if (ts.isExportDeclaration(stmt) && stmt.exportClause !== undefined && ts.isNamedExports(stmt.exportClause) && stmt.moduleSpecifier === undefined) {
      for (const el of stmt.exportClause.elements) out.push({ name: el.name.text, kind: "other" });
    }
  }
  return out;
}

/** Alle identifikatorer (ikke i kommentarer/strenger) i en fil. */
export function identifiersOf(file: string): Set<string> {
  const out = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) out.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(parse(file));
  return out;
}

/** Alle `a.b`-tilgangsuttrykk (f.eks. `Date.now`, `Math.random`, `process.env`) og `new X(...)`-kall med antall argumenter. */
export function memberAccesses(file: string): Set<string> {
  const out = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) out.add(`${node.expression.text}.${node.name.text}`);
    ts.forEachChild(node, visit);
  };
  visit(parse(file));
  return out;
}

export function newExpressions(file: string): Array<{ name: string; args: number }> {
  const out: Array<{ name: string; args: number }> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) out.push({ name: node.expression.text, args: node.arguments?.length ?? 0 });
    ts.forEachChild(node, visit);
  };
  visit(parse(file));
  return out;
}

export function callsTo(file: string, names: ReadonlySet<string>): string[] {
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && names.has(node.expression.text)) out.push(node.expression.text);
    ts.forEachChild(node, visit);
  };
  visit(parse(file));
  return out;
}

/** Stringlitteraler (ikke kommentarer) i en fil. */
export function stringLiterals(file: string): string[] {
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node)) out.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(parse(file));
  return out;
}
