import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/**
 * WP-MC13a fix-runde 1 (review B MEDIUM-2): hjelpere for strukturvakten. EKTE AST (TypeScript-kompilatoren fra rotens devDependencies: ingen ny avhengighet), så kommentarer og strenger aldri gir falske treff og et import, en skriving eller et forbudt
 * uttrykk ikke kan skjules bak formatering, skjemakvalifisering (`public.security_alerts`), sitering, strengsammensetning eller en alias. Kun lesing av filer. Vakten er en snubletråd for review, ikke et sandkassebevis: den virkelige grensen er databasens
 * triggere, grants og RLS (migrasjon 164).
 */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
export const PLANE_DIR = join(ROOT, "modules/core/src/security-events");

export const parseTs = (file: string): ts.SourceFile => ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
/** Parser en kodebit (kontrolltester av vakten selv). */
export const parseSnippet = (text: string): ts.SourceFile => ts.createSourceFile("snippet.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

export function walk(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

const lineOf = (sf: ts.SourceFile, n: ts.Node): number => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface ImportRecord {
  spec: string;
  form: "import" | "export-from" | "dynamic" | "require" | "import-type" | "import-equals";
  /** Navngitte bindinger i kanonisk form: `Name`, `type Name`, `Orig as Local`, `default as Local`, `* as Local`, `*` (export *), `(side-effect)`. Sortert. */
  bindings: string[];
}

/** ALLE måter en fil kan hente kode fra en annen: statisk import, `export ... from`, `import()`, `require()`, `import("x")` i en type og `import x = require()`. */
export function importRecords(sf: ts.SourceFile): ImportRecord[] {
  const out: ImportRecord[] = [];
  walk(sf, (n) => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
      const clause = n.importClause;
      const bindings: string[] = [];
      if (clause === undefined) bindings.push("(side-effect)");
      else {
        const typeOnly = clause.isTypeOnly;
        if (clause.name !== undefined) bindings.push(`${typeOnly ? "type " : ""}default as ${clause.name.text}`);
        const nb = clause.namedBindings;
        if (nb !== undefined) {
          if (ts.isNamespaceImport(nb)) bindings.push(`${typeOnly ? "type " : ""}* as ${nb.name.text}`);
          else for (const e of nb.elements) bindings.push(`${typeOnly || e.isTypeOnly ? "type " : ""}${e.propertyName !== undefined ? `${e.propertyName.text} as ` : ""}${e.name.text}`);
        }
      }
      out.push({ spec: n.moduleSpecifier.text, form: "import", bindings: bindings.sort() });
    } else if (ts.isExportDeclaration(n) && n.moduleSpecifier !== undefined && ts.isStringLiteral(n.moduleSpecifier)) {
      const bindings: string[] = [];
      const clause = n.exportClause;
      if (clause === undefined) bindings.push("*");
      else if (ts.isNamespaceExport(clause)) bindings.push(`* as ${clause.name.text}`);
      else for (const e of clause.elements) bindings.push(`${n.isTypeOnly || e.isTypeOnly ? "type " : ""}${e.propertyName !== undefined ? `${e.propertyName.text} as ` : ""}${e.name.text}`);
      out.push({ spec: n.moduleSpecifier.text, form: "export-from", bindings: bindings.sort() });
    } else if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = n.arguments[0];
      out.push({ spec: arg !== undefined && ts.isStringLiteralLike(arg) ? arg.text : "<dynamic>", form: "dynamic", bindings: ["(dynamic)"] });
    } else if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "require") {
      const arg = n.arguments[0];
      out.push({ spec: arg !== undefined && ts.isStringLiteralLike(arg) ? arg.text : "<dynamic>", form: "require", bindings: ["(require)"] });
    } else if (ts.isImportTypeNode(n)) {
      const lit = ts.isLiteralTypeNode(n.argument) && ts.isStringLiteral(n.argument.literal) ? n.argument.literal.text : "<dynamic>";
      out.push({ spec: lit, form: "import-type", bindings: ["(import-type)"] });
    } else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference) && ts.isStringLiteral(n.moduleReference.expression)) {
      out.push({ spec: n.moduleReference.expression.text, form: "import-equals", bindings: ["(import-equals)"] });
    }
  });
  return out;
}

/** Import per spesifikator (flere setninger mot samme spesifikator slås sammen), som `{ spec: ["Navn", "type Navn"] }` med sorterte bindinger. */
export function importsBySpecifier(sf: ts.SourceFile): Record<string, string[]> {
  const merged = new Map<string, Set<string>>();
  for (const r of importRecords(sf)) {
    const key = r.form === "import" || r.form === "export-from" ? r.spec : `${r.spec}#${r.form}`;
    const set = merged.get(key) ?? new Set<string>();
    for (const b of r.bindings) set.add(b);
    merged.set(key, set);
  }
  return Object.fromEntries([...merged].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, [...v].sort()]));
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Forbudte uttrykk (tokens)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Identifikatorer vakten leter etter som FRIE referanser (ikke som egenskapsnavn: `x.process` er en egenskap, `process.env` er en referanse). */
const WATCHED_IDENTIFIERS: ReadonlySet<string> = new Set([
  "globalThis", "global", "performance", "eval", "Function", "getRandomValues", "require", "fetch", "guardedFetch", "XMLHttpRequest", "WebSocket", "spawn", "exec", "execFile", "execSync", "readFile", "readFileSync",
  "writeFile", "writeFileSync", "process", "console", "setTimeout", "setInterval", "setImmediate", "queueMicrotask", "randomUUID", "randomBytes", "randomInt", "AbortController", "Promise", "Proxy", "Reflect"
]);
/** Strengliteraler vakten leter etter (en bakdør via oppslag med en streng: `globalThis["Date"]`, `x["constructor"]`). */
const WATCHED_STRINGS: ReadonlySet<string> = new Set(["constructor", "eval", "Function", "globalThis", "child_process", "node:child_process", "node:fs", "fs", "node:vm", "vm", "node:worker_threads", "worker_threads", "__proto__"]);

/** Navn som flagges også som egenskap (`crypto.getRandomValues(...)`, `webcrypto.randomUUID()`): tilfeldighet kommer sjelden som en fri referanse. */
const WATCHED_PROPERTY_NAMES: ReadonlySet<string> = new Set(["getRandomValues", "randomUUID", "randomBytes", "randomInt"]);

const isPropertyName = (n: ts.Identifier): boolean => {
  const p = n.parent;
  if (ts.isPropertyAccessExpression(p) && p.name === n) return true;
  if ((ts.isPropertyAssignment(p) || ts.isPropertySignature(p) || ts.isPropertyDeclaration(p) || ts.isMethodDeclaration(p) || ts.isMethodSignature(p) || ts.isEnumMember(p) || ts.isGetAccessor(p) || ts.isSetAccessor(p)) && p.name === n) return true;
  if (ts.isBindingElement(p) && p.propertyName === n) return true;
  if ((ts.isImportSpecifier(p) || ts.isExportSpecifier(p)) && p.propertyName === n) return true;
  if (ts.isQualifiedName(p) && p.right === n) return true;
  return false;
};

/**
 * Alle «tokens» i en fil som vakten kjenner til, som en sortert liste av `token@linje`: frie referanser til overvåkede identifikatorer (`eval`, `globalThis`, `performance` ...), punktformene `Date.now`, `Math.random`, `process.env`,
 * `process.hrtime`, `new Date()` uten argument og `Date()`, `import()`, `import.meta`, `.constructor`, overvåkede strengliteraler, samt `async`/`await`.
 */
export function tokensOf(sf: ts.SourceFile): string[] {
  const out: string[] = [];
  walk(sf, (n) => {
    const at = lineOf(sf, n);
    if (ts.isIdentifier(n)) {
      if (WATCHED_IDENTIFIERS.has(n.text) && !isPropertyName(n)) out.push(`${n.text}@${at}`);
      else if (WATCHED_PROPERTY_NAMES.has(n.text) && ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) out.push(`${n.text}@${at}`);
      if (n.text === "constructor" && ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) out.push(`.constructor@${at}`);
    }
    if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression)) {
      const dotted = `${n.expression.text}.${n.name.text}`;
      if (["Date.now", "Math.random", "process.env", "process.hrtime", "process.nextTick", "process.binding", "Object.constructor"].includes(dotted)) out.push(`${dotted}@${at}`);
    }
    if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "Date" && (n.arguments === undefined || n.arguments.length === 0)) out.push(`new Date()@${at}`);
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "Date") out.push(`Date()@${at}`);
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) out.push(`import()@${at}`);
    if (ts.isMetaProperty(n) && n.keywordToken === ts.SyntaxKind.ImportKeyword) out.push(`import.meta@${at}`);
    if (ts.isAwaitExpression(n)) out.push(`await@${at}`);
    if (ts.canHaveModifiers(n) && ts.getModifiers(n)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) out.push(`async@${at}`);
    if (ts.isStringLiteralLike(n) && WATCHED_STRINGS.has(n.text) && !ts.isImportDeclaration(n.parent) && !ts.isExportDeclaration(n.parent)) out.push(`"${n.text}"@${at}`);
  });
  return out.sort();
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Strenger og SQL
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface StringExpr {
  /** Sammensatt tekst: strenger, malstrenger og `+`-kjeder slått sammen; en ikke-streng operand eller `${...}` er `${}`. */
  text: string;
  /** Navnet på nærmeste omsluttende funksjon (deklarasjon, metode eller `const f = () =>`), eller `<top>`. */
  fn: string;
  line: number;
}

function enclosingFunctionName(n: ts.Node): string {
  for (let p: ts.Node | undefined = n.parent; p !== undefined; p = p.parent) {
    if (ts.isFunctionDeclaration(p) && p.name !== undefined) return p.name.text;
    if ((ts.isMethodDeclaration(p) || ts.isGetAccessor(p) || ts.isSetAccessor(p)) && ts.isIdentifier(p.name)) return p.name.text;
    if ((ts.isArrowFunction(p) || ts.isFunctionExpression(p)) && ts.isVariableDeclaration(p.parent) && ts.isIdentifier(p.parent.name)) return p.parent.name.text;
  }
  return "<top>";
}

const isPlus = (n: ts.Node): n is ts.BinaryExpression => ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken;
const isStringLeaf = (n: ts.Node): boolean => ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateExpression(n);
const hasStringLeaf = (n: ts.Node): boolean => (ts.isParenthesizedExpression(n) ? hasStringLeaf(n.expression) : isPlus(n) ? hasStringLeaf(n.left) || hasStringLeaf(n.right) : isStringLeaf(n));

/** Alle (maksimale) strenguttrykk i en fil: hver enkelt streng, hver malstreng og hver `+`-kjede, hver én gang. */
export function stringExprs(sf: ts.SourceFile): StringExpr[] {
  const out: StringExpr[] = [];
  const consumed = new Set<ts.Node>();
  const textOf = (n: ts.Node): string => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
      consumed.add(n);
      return n.text;
    }
    if (ts.isTemplateExpression(n)) {
      consumed.add(n);
      return n.head.text + n.templateSpans.map((s) => `\${}${s.literal.text}`).join("");
    }
    if (ts.isParenthesizedExpression(n) && hasStringLeaf(n)) {
      consumed.add(n);
      return textOf(n.expression);
    }
    if (isPlus(n) && hasStringLeaf(n)) {
      consumed.add(n);
      return textOf(n.left) + textOf(n.right);
    }
    return "${}";
  };
  const visit = (n: ts.Node): void => {
    if (!consumed.has(n) && (isStringLeaf(n) || (isPlus(n) && hasStringLeaf(n)))) out.push({ text: textOf(n), fn: enclosingFunctionName(n), line: lineOf(sf, n) });
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** SQL-tekst normalisert for å lese setninger: kommentarer bort, anførselstegn bort, små bokstaver, enkle mellomrom, og skjemakvalifisering av sikkerhetstabellene fjernet (`public.security_alerts` -> `security_alerts`). */
export function normalizeSql(text: string): string {
  return text
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/"/g, "")
    .replace(/\s+/g, " ")
    .toLowerCase()
    .replace(/\b[a-z_][a-z0-9_]*\s*\.\s*(security_(?:events|alerts))\b/g, "$1")
    .trim();
}

export interface SqlWrite {
  verb: "insert" | "update" | "delete" | "truncate" | "copy" | "merge" | "alter" | "drop" | "lock" | "ddl" | "grant";
  table: "security_events" | "security_alerts";
  /** INSERT: kolonnelisten. UPDATE: kolonnene i SET. Ellers tom. */
  columns: string[];
  /** Setningen (normalisert) fra verbet og ~400 tegn fremover. */
  sql: string;
  /** Hele det normaliserte strenguttrykket skrivingen står i (også en CTE foran den), til å lete etter forutsetninger (`state = 'open'`). */
  whole: string;
}

const TABLE = "(security_events|security_alerts)";
const SIMPLE_WRITE = new RegExp(`\\b(insert\\s+into|update|delete\\s+from|truncate|copy|merge\\s+into|alter\\s+table|drop\\s+table|lock\\s+table)\\s+(?:(?:only|table)\\s+){0,2}${TABLE}\\b`, "g");
const DDL_ON = new RegExp(`\\b(create|alter|drop|disable|enable)\\b[^;]{0,200}?\\bon\\s+(?:only\\s+)?${TABLE}\\b`, "g");
const GRANT_ON = new RegExp(`\\b(grant|revoke)\\b[^;]{0,200}?\\bon\\s+(?:table\\s+)?${TABLE}\\b`, "g");

function splitTopLevel(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of list) {
    if (ch === "(") depth += 1;
    if (ch === ")") depth -= 1;
    if (ch === "," && depth === 0) {
      parts.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (cur.trim() !== "") parts.push(cur.trim());
  return parts;
}

/** Alle skrivinger mot sikkerhetstabellene i en (normalisert) SQL-tekst: også med alias, skjemakvalifisering og skriving inne i en CTE. */
export function sqlWrites(normalized: string): SqlWrite[] {
  const out: SqlWrite[] = [];
  for (const m of normalized.matchAll(SIMPLE_WRITE)) {
    const verbText = (m[1] as string).split(/\s+/)[0] as string;
    const table = m[2] as SqlWrite["table"];
    const rest = normalized.slice((m.index ?? 0) + m[0].length);
    const verb = verbText as SqlWrite["verb"];
    let columns: string[] = [];
    if (verb === "update") {
      const set = /^(?:\s+(?:as\s+)?[a-z_][a-z0-9_]*)?\s+set\s+([\s\S]*)$/.exec(rest);
      if (set !== null) {
        const clause = (set[1] as string).split(/\s+(?:where|returning|from)\s+/)[0] as string;
        columns = splitTopLevel(clause).map((assignment) => (/^(?:[a-z_][a-z0-9_]*\.)?([a-z_][a-z0-9_]*)\s*=/.exec(assignment)?.[1] ?? `?${assignment.slice(0, 20)}`));
      }
    } else if (verb === "insert") {
      const list = /^\s*\(([^)]*)\)/.exec(rest);
      columns = list === null ? [] : (list[1] as string).split(",").map((c) => c.trim());
    }
    out.push({ verb, table, columns, sql: normalized.slice(m.index ?? 0, (m.index ?? 0) + 400), whole: normalized });
  }
  for (const m of normalized.matchAll(DDL_ON)) out.push({ verb: "ddl", table: m[2] as SqlWrite["table"], columns: [], sql: m[0], whole: normalized });
  for (const m of normalized.matchAll(GRANT_ON)) out.push({ verb: "grant", table: m[2] as SqlWrite["table"], columns: [], sql: m[0], whole: normalized });
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Eksporter og filer
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Funksjonsnavn -> navnene den kaller direkte (`f(...)`): nok til å finne en skrivefunksjon som skriver via en hjelper i samme fil. */
export function callGraph(sf: ts.SourceFile): Map<string, Set<string>> {
  const graph = new Map<string, Set<string>>();
  walk(sf, (n) => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
      const from = enclosingFunctionName(n);
      const set = graph.get(from) ?? new Set<string>();
      set.add(n.expression.text);
      graph.set(from, set);
    }
  });
  return graph;
}

export function exportedFunctionNames(sf: ts.SourceFile): string[] {
  const names: string[] = [];
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined && ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) names.push(stmt.name.text);
    if (ts.isVariableStatement(stmt) && ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
      for (const d of stmt.declarationList.declarations) if (ts.isIdentifier(d.name) && d.initializer !== undefined && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))) names.push(d.name.text);
    }
  }
  return names.sort();
}

export const tsFilesIn = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts")).sort() : []);

/** Alle kildefiler (`.ts/.mts/.cts/.js/.mjs/.cjs`) under `src/` i hver pakke (`modules`, `apps`, `packages`, `ops`): ikke en fast liste. Tester og node_modules er ikke med. */
export function allSourceFiles(): string[] {
  const out: string[] = [];
  const skip = new Set(["node_modules", "dist", ".git", "coverage"]);
  const walkDir = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walkDir(full);
      else if (/\.(?:c|m)?[jt]s$/.test(entry.name) && !entry.name.endsWith(".d.ts")) out.push(full);
    }
  };
  for (const root of ["apps", "modules", "packages", "ops"]) {
    const base = join(ROOT, root);
    if (!existsSync(base)) continue;
    for (const pkg of readdirSync(base)) {
      const src = join(base, pkg, "src");
      if (existsSync(src) && statSync(src).isDirectory()) walkDir(src);
    }
  }
  return out.sort();
}
