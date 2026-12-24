import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/**
 * WP-EX0b: AST-hjelpere for importgraf- og tripwire-vaktene (samme metode som kapabilitetsregisterets `ast.ts`, tilpasset dette registeret). Importer leses fra et ekte syntakstre (`typescript`), ikke med regex, så en kommentar eller en streng som
 * NEVNER en pakke aldri gir falsk alarm, mens `import`, `export ... from`, dynamisk `import()`, `require()` og `import x = require()` alle fanges (også `import type`, som er strengere enn kjøretidsgrafen).
 *
 * Strengverdier leses ferdig dekodet (escape-sekvenser er allerede tolket av parseren) og bokstavelige biter er slått sammen til ÉN verdi før noe sjekkes (`foldString`): vakten ser dermed verdien, ikke hvordan den er skrevet. Dette er en tripwire, ikke en sikkerhetsgrense.
 */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
export const PKG = join(ROOT, "modules", "expert-registry");

/** `parents`: om hver node skal peke på sin forelder (dobler tiden hele repoet tar å parse; kun `ambientUse` trenger det). */
function parse(text: string, fileName: string, parents = false): ts.SourceFile {
  return ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, parents, fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

/**
 * Verdien av et uttrykk som kun består av bokstavelige strenger: en streng, en mal uten innsetting, `+` mellom slike, en mal der hver innsetting selv har en slik verdi, og alt dette i parentes eller med typepåstand (`as`, `satisfies`, `!`, `<T>`).
 * Alt annet (en variabel, et kall, et tall, en mal med en innsetting som ikke er bokstavelig) gir `null`: verdien er ikke kjent uten å kjøre koden.
 */
export function foldString(node: ts.Node): string | null {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node)) return foldString(node.expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = foldString(node.left);
    if (left === null) return null;
    const right = foldString(node.right);
    return right === null ? null : left + right;
  }
  if (ts.isTemplateExpression(node)) {
    let value = node.head.text;
    for (const span of node.templateSpans) {
      const inner = foldString(span.expression);
      if (inner === null) return null;
      value += inner + span.literal.text;
    }
    return value;
  }
  return null;
}

/** For testene: `foldString` av ett uttrykk gitt som kildetekst (uttrykket står som initialisering i en `const`). */
export function foldExpression(code: string): string | null {
  const statement = parse(`const x = ${code};`, "expression.ts").statements[0];
  if (statement === undefined || !ts.isVariableStatement(statement)) return null;
  const initializer = statement.declarationList.declarations[0]?.initializer;
  return initializer === undefined ? null : foldString(initializer);
}

export type ImportKind = "import" | "export" | "dynamic" | "require" | "import-equals";

export interface ImportRef {
  readonly kind: ImportKind;
  /** `null` når specifieren ikke er en kjent verdi (en beregnet dynamisk import: alltid forbudt i src). En bokstavelig streng og bokstavelige biter slått sammen (`"a" + "b"`) er kjente verdier. */
  readonly specifier: string | null;
  readonly typeOnly: boolean;
  /** Navngitte symboler (importert eller re-eksportert); `*` for `export *`/namespace-import. */
  readonly names: readonly string[];
}

/** Importene som starter i NODEN selv (ikke i barna): én `import`, `export ... from`, `import x = require()`, `import()` eller `require()`. */
function collectImport(node: ts.Node, out: ImportRef[]): void {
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
      out.push({ kind: isDynamic ? "dynamic" : "require", specifier: arg === undefined ? null : foldString(arg), typeOnly: false, names: [] });
    }
  }
}

function importsIn(source: ts.SourceFile): ImportRef[] {
  const out: ImportRef[] = [];
  const visit = (node: ts.Node): void => {
    collectImport(node, out);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

export function importsOf(text: string, fileName = "file.ts"): ImportRef[] {
  return importsIn(parse(text, fileName));
}

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Skjulte veier inn til registeret: alt en kildefil kan gjøre for å nå pakken eller tabellene uten en bokstavelig, synlig `import`
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Pakkenavnet og dets understier (`@jarvis/expert-registry`, `expert-registry/writer`, `modules/expert-registry/src/...`) som del av en strengverdi. Verdien er dekodet og bokstavelige biter er slått sammen FØR den sjekkes (se `foldString`); en verdi som ikke er kjent
 * uten å kjøre koden ses ikke her, men en import av den fanges av `non_literal_import`/`non_literal_require`.
 */
export const PACKAGE_SPELLING = /@jarvis\/expert-registry|expert-registry\//;
/**
 * De åtte tabellnavnene som SQL: `expert_versions` osv. som egne ord, og `experts` kun i en SQL-posisjon (`FROM experts`, `INTO experts`, `UPDATE experts`, `JOIN experts`, `TABLE experts`, også `public.experts` og `"experts"`), fordi «experts» ellers er et vanlig
 * engelsk ord. En streng som SLUTTER på prefikset `expert_` (`"expert_" + kind`, `` `expert_${kind}` ``) teller også: tabellnavnet bygges da av en variabel. En fil som skriver dem rått går utenom modulen. Regulære uttrykk og kommentarer er ikke strenger og
 * telles ikke. Verdien er dekodet og bokstavelige biter er slått sammen før den sjekkes. Dette er en tripwire: det som ikke står i kildeteksten som kjente verdier ses ikke; sperren er databasens rettigheter og RLS.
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

const lineIn = (source: ts.SourceFile, node: ts.Node): number => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

function pushSpelling(node: ts.Node, source: ts.SourceFile, value: string, out: Escape[]): void {
  if (PACKAGE_SPELLING.test(value)) out.push({ kind: "spelling_package", line: lineIn(source, node), what: "package" });
  if (TABLE_SPELLING.test(value)) out.push({ kind: "spelling_table", line: lineIn(source, node), what: "table" });
}

/**
 * Veiene som starter i NODEN selv (ikke i barna). Returnerer om barna skal besøkes: en bokstavelig verdi (eller bokstavelige biter slått sammen til én) sjekkes som ÉN verdi, og bitene telles ikke en gang til.
 */
function collectEscape(node: ts.Node, source: ts.SourceFile, out: Escape[]): boolean {
  const folded = foldString(node);
  if (folded !== null) {
    pushSpelling(node, source, folded, out);
    return false;
  }
  if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) pushSpelling(node, source, node.text, out);
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    const arg = node.arguments[0];
    const known = arg !== undefined && foldString(arg) !== null;
    if (callee.kind === ts.SyntaxKind.ImportKeyword && !known) out.push({ kind: "non_literal_import", line: lineIn(source, node), what: "import()" });
    if (ts.isIdentifier(callee) && callee.text === "require" && !known) out.push({ kind: "non_literal_require", line: lineIn(source, node), what: "require()" });
    if ((ts.isIdentifier(callee) && callee.text === "createRequire") || (ts.isPropertyAccessExpression(callee) && callee.name.text === "createRequire")) out.push({ kind: "create_require", line: lineIn(source, node), what: "createRequire()" });
  }
  if (ts.isImportDeclaration(node) && node.importClause?.namedBindings !== undefined && ts.isNamedImports(node.importClause.namedBindings)) {
    for (const el of node.importClause.namedBindings.elements) if ((el.propertyName ?? el.name).text === "createRequire") out.push({ kind: "create_require", line: lineIn(source, node), what: "import createRequire" });
  }
  return true;
}

function escapesIn(source: ts.SourceFile): Escape[] {
  const out: Escape[] = [];
  const visit = (node: ts.Node): void => {
    if (collectEscape(node, source, out)) ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/**
 * Finner veiene en fil kan bruke for å nå registeret ved siden av en synlig `import` (AST, ikke regex): (1) strengverdier (også maler, og bokstavelige biter slått sammen med `+` eller i en mal) som inneholder en av stavemåtene; (2) `import(x)` og `require(x)`
 * der `x` ikke har en kjent verdi (en beregnet spesifier kan settes sammen av deler som ikke er bokstavelige); (3) `createRequire` (importert eller kalt): resultatet kan kalles med en hvilken som helst streng.
 * Dette er en TRIPWIRE, ikke et bevis og ikke en sikkerhetsgrense; den siste kontrollen er review av enhver ny import og databasens rettigheter og RLS.
 */
export function registryEscapes(text: string, fileName = "file.ts"): Escape[] {
  return escapesIn(parse(text, fileName));
}

export interface FileAnalysis {
  readonly imports: ImportRef[];
  readonly escapes: Escape[];
}

/** Importene og de skjulte veiene i en fil fra ETT syntakstre og ÉN gjennomgang (billigere enn to når hele repoet skannes). Samme resultat som `importsOf` og `registryEscapes` hver for seg. */
export function analyse(text: string, fileName = "file.ts"): FileAnalysis {
  const source = parse(text, fileName);
  const imports: ImportRef[] = [];
  const escapes: Escape[] = [];
  const visit = (node: ts.Node): void => {
    collectImport(node, imports);
    if (collectEscape(node, source, escapes)) ts.forEachChild(node, visit);
  };
  visit(source);
  return { imports, escapes };
}

export interface StringToken {
  readonly value: string;
  readonly line: number;
}

/** Alle strengverdier i en fil: vanlige strenger og maler uten innsetting, bokstavelige biter slått sammen til én verdi, og delene av maler med innsetting som ikke er bokstavelig. Kommentarer og regulære uttrykk er ikke strenger. */
export function stringsOf(text: string, fileName = "file.ts"): StringToken[] {
  const source = parse(text, fileName);
  const out: StringToken[] = [];
  const visit = (node: ts.Node): void => {
    const folded = foldString(node);
    if (folded !== null) {
      out.push({ value: folded, line: lineIn(source, node) });
      return;
    }
    if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) out.push({ value: node.text, line: lineIn(source, node) });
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
  const source = parse(text, fileName, true);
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
