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
  "writeFile", "writeFileSync", "process", "console", "setTimeout", "setInterval", "setImmediate", "queueMicrotask", "randomUUID", "randomBytes", "randomInt", "AbortController", "Promise", "Proxy", "Reflect",
  // NF-4: verktøy for å BYGGE en streng (et forbudt navn, en SQL-setning, en modulsti) av biter: ingen av dem brukes i kjernen
  "atob", "btoa", "Buffer", "TextDecoder",
  // NF-13 (delta-review 2): `Intl.DateTimeFormat().format()` gir klokken uten at `Date` står skrevet (GR08), og `createRequire` gir en `require` som vakten ikke ser (GR11)
  "Intl", "createRequire"
]);
/**
 * NF-4: metodekall som setter sammen eller bygger tekst (`["con", "structor"].join("")`, `"a".concat("b")`, `String.fromCharCode(...)`): ingen av dem finnes i kjernen, og en SQL-setning eller et forbudt navn kan ikke bygges med dem uten at vakten feller.
 * NF-13 (GR19): også `.replace(...)` og `.replaceAll(...)` (`"UPDAXX ...".replace("XX", "TE")` bygger en SQL-setning som ingen tekstblad viser); ingen av dem finnes i kjernen i dag.
 */
const WATCHED_CALLS: ReadonlySet<string> = new Set(["join", "concat", "repeat", "fromCharCode", "fromCodePoint", "replace", "replaceAll"]);
/** NF-4: `Math.<navn>` som ikke teller som alias: de rene funksjonene, og `random` (som har sitt EGET, filbestemte token `Math.random`). `Math` som VERDI (`const M = Math`) er alltid et alias. */
const SAFE_MATH_MEMBERS: ReadonlySet<string> = new Set(["abs", "ceil", "floor", "max", "min", "round", "trunc", "pow", "sign", "sqrt", "imul", "clz32", "log", "log2", "log10", "exp", "hypot", "fround", "cbrt", "random"]);
/** NF-4: `Date.<navn>` som ikke teller som alias: å tolke en tekst eller bygge fra deler, og `now` (som har sitt EGET, filbestemte token `Date.now`: recorderen og kanalen har lov til veggklokken som standard). */
const SAFE_DATE_MEMBERS: ReadonlySet<string> = new Set(["parse", "UTC", "now"]);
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

const unwrap = (n: ts.Node): ts.Node => {
  let cur = n;
  while (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isNonNullExpression(cur) || ts.isTypeAssertionExpression(cur) || ts.isSatisfiesExpression(cur)) cur = cur.expression;
  return cur;
};
/** `new Date(<minst ett argument>)` der det FØRSTE argumentet ikke er en spredning: `new Date(...[])` er `new Date()`, altså klokken (NF-13, GR06). */
const hasPlainFirstArgument = (n: ts.NewExpression): boolean => n.arguments !== undefined && n.arguments.length >= 1 && !ts.isSpreadElement(n.arguments[0] as ts.Expression);
/** Er `Date` brukt på en måte som ikke gir klokke (`Date.parse(...)`, `new Date(arg)`, `x instanceof Date`, en type)? Alt annet (en alias, et argument, en destrukturering, en subklasse) er en verdi som kan gi `Date.now`. */
function isAllowedDateUse(n: ts.Identifier): boolean {
  const p = n.parent;
  if (ts.isPropertyAccessExpression(p) && p.expression === n) return SAFE_DATE_MEMBERS.has(p.name.text);
  if (ts.isNewExpression(p) && p.expression === n) return hasPlainFirstArgument(p);
  if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword && p.right === n) return true;
  // NF-13 (GR07): `class X extends Date` gir klokken via `new X()`; `interface X extends Date` og `implements Date` er typer og er greit
  if (ts.isExpressionWithTypeArguments(p)) return !(ts.isHeritageClause(p.parent) && p.parent.token === ts.SyntaxKind.ExtendsKeyword && ts.isClassLike(p.parent.parent));
  if (ts.isTypeReferenceNode(p)) return true;
  return false;
}
/** Er `Math` brukt som `Math.<trygg funksjon>` (aldri `Math.random`, aldri som verdi)? */
function isAllowedMathUse(n: ts.Identifier): boolean {
  const p = n.parent;
  return ts.isPropertyAccessExpression(p) && p.expression === n && SAFE_MATH_MEMBERS.has(p.name.text);
}
/** Tekstmetoder som lager en NY tekst av en annen (et nøkkel bygget med dem er bygget, ikke slått opp): ikke `get`, `indexOf` eller andre kall som gir et tall. */
const TEXT_METHODS: ReadonlySet<string> = new Set(["toString", "slice", "substring", "substr", "replace", "replaceAll", "toLowerCase", "toUpperCase", "trim", "trimStart", "trimEnd", "padStart", "padEnd", "charAt", "normalize"]);
/** Et oppslagsnøkkel som er BYGGET (ikke en enkel verdi): en `+`-kjede med tekst, en malstreng med innsetting, `String(...)` eller en tekstmetode. Et vanlig kall som gir et tall (`list[map.get(id) as number]`) er et oppslag, ikke en bygging. */
function isBuiltKey(key: ts.Node): boolean {
  const k = unwrap(key);
  if (ts.isTemplateExpression(k)) return true;
  if (ts.isCallExpression(k)) {
    const callee = k.expression;
    if (ts.isIdentifier(callee)) return callee.text === "String";
    return ts.isPropertyAccessExpression(callee) && TEXT_METHODS.has(callee.name.text);
  }
  if (ts.isBinaryExpression(k) && k.operatorToken.kind === ts.SyntaxKind.PlusToken) return hasStringLeaf(k);
  return false;
}

/**
 * Alle «tokens» i en fil som vakten kjenner til, som en sortert liste av `token@linje`: frie referanser til overvåkede identifikatorer (`eval`, `globalThis`, `performance` ...), punktformene `Date.now`, `Math.random`, `process.env`,
 * `process.hrtime`, `new Date()` uten argument (også `new Date(...spredning)`) og `Date()`, `import()`, `import.meta`, `.constructor`, overvåkede strengliteraler, samt `async`/`await`, `for await` og `await using` (NF-13).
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
      // NF-4: ALLE `process.<navn>` (ikke bare listen over): rate-limit.ts har lov til `process.hrtime` og ingenting annet (`process.getBuiltinModule(...)` ga en underprosess), og `process[...]` merkes under
      if (n.expression.text === "process" && !["env", "hrtime", "nextTick", "binding"].includes(n.name.text)) out.push(`process.${n.name.text}@${at}`);
    }
    if (ts.isElementAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "process") out.push(`process[]@${at}`);
    // NF-4: `Date` og `Math` som VERDI (alias: `const D = Date; D.now()`, `const M = Math; M.random()`, `Reflect.get(Date, ...)`) merkes; tillatte former er `Date.parse`/`Date.UTC`, `new Date(<minst ett argument>)`, `x instanceof Date`, typer og `Math.<trygg funksjon>`
    if (ts.isIdentifier(n) && n.text === "Date" && !isPropertyName(n) && !isAllowedDateUse(n)) out.push(`Date(alias)@${at}`);
    if (ts.isIdentifier(n) && n.text === "Math" && !isPropertyName(n) && !isAllowedMathUse(n)) out.push(`Math(alias)@${at}`);
    // NF-4: metodekall som bygger tekst av biter (`.join("")`, `.concat(...)`, `String.fromCharCode(...)`)
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && WATCHED_CALLS.has(n.expression.name.text)) out.push(`.${n.expression.name.text}()@${at}`);
    // NF-4: et BEREGNET oppslagsnøkkel bygget av tekst (`x["con" + "structor"]`, `x[`${a}${b}`]`, `x[f()]`): en vanlig variabel, en egenskap eller et tall som nøkkel er greit
    if (ts.isElementAccessExpression(n) && isBuiltKey(n.argumentExpression)) out.push(`[computed]@${at}`);
    if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "Date" && !hasPlainFirstArgument(n)) out.push(`new Date()@${at}`);
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "Date") out.push(`Date()@${at}`);
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) out.push(`import()@${at}`);
    if (ts.isMetaProperty(n) && n.keywordToken === ts.SyntaxKind.ImportKeyword) out.push(`import.meta@${at}`);
    if (ts.isAwaitExpression(n)) out.push(`await@${at}`);
    // NF-13 (GR09): `for await (...)` og `await using` er verken et `await`-uttrykk eller en `async`-modifikator, men venter likevel
    if (ts.isForOfStatement(n) && n.awaitModifier !== undefined) out.push(`for-await@${at}`);
    if (ts.isVariableDeclarationList(n) && (n.flags & ts.NodeFlags.AwaitUsing) === ts.NodeFlags.AwaitUsing) out.push(`await-using@${at}`);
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
/** NF-4: `["UPD", "ATE ..."].join("")`: en tekst satt sammen av en tabell med minst én tekstbit (en SQL-setning kan ikke skjules ved å dele den opp i en liste). */
const isStringJoin = (n: ts.Node): n is ts.CallExpression => {
  if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression) || n.expression.name.text !== "join") return false;
  const arr = unwrap(n.expression.expression);
  return ts.isArrayLiteralExpression(arr) && arr.elements.some((e) => hasStringLeaf(e));
};

/** Alle (maksimale) strenguttrykk i en fil: hver enkelt streng, hver malstreng, hver `+`-kjede og hver `[...].join(...)` av en tekstliste, hver én gang. */
export function stringExprs(sf: ts.SourceFile): StringExpr[] {
  const out: StringExpr[] = [];
  const consumed = new Set<ts.Node>();
  const textOf = (n: ts.Node): string => {
    if (isStringJoin(n)) {
      consumed.add(n);
      const arr = unwrap((n.expression as ts.PropertyAccessExpression).expression) as ts.ArrayLiteralExpression;
      const sepArg = n.arguments[0];
      const sep = sepArg === undefined ? "," : ts.isStringLiteral(sepArg) || ts.isNoSubstitutionTemplateLiteral(sepArg) ? sepArg.text : "";
      if (sepArg !== undefined) consumed.add(sepArg);
      return arr.elements.map((e) => textOf(e)).join(sep);
    }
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
    if (!consumed.has(n) && (isStringLeaf(n) || (isPlus(n) && hasStringLeaf(n)) || isStringJoin(n))) out.push({ text: textOf(n), fn: enclosingFunctionName(n), line: lineOf(sf, n) });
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

/**
 * NF-10: steder der en `SecurityEventRecorder` lages, eller en autoritet for å anerkjenne/løse varsler gis til en konstruksjon: `new SecurityEventRecorder(...)` (også via importalias eller namespace-import), `createSecurityEventRecorder(...)`,
 * `class X extends SecurityEventRecorder` og enhver objektegenskap `triageAuthority` (også som streng eller beregnet streng-nøkkel). Hvert funn er `form@linje`. En annen modul med en pool kunne ellers lage en recorder med en allow-all-autoritet.
 */
export function recorderConstructionSites(sf: ts.SourceFile): string[] {
  const recorderNames = new Set<string>(["SecurityEventRecorder"]);
  const factoryNames = new Set<string>(["createSecurityEventRecorder"]);
  const namespaces = new Set<string>();
  walk(sf, (n) => {
    if (!ts.isImportDeclaration(n)) return;
    const bindings = n.importClause?.namedBindings;
    if (bindings === undefined) return;
    if (ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
    else {
      for (const e of bindings.elements) {
        const imported = e.propertyName?.text ?? e.name.text;
        if (imported === "SecurityEventRecorder") recorderNames.add(e.name.text);
        if (imported === "createSecurityEventRecorder") factoryNames.add(e.name.text);
      }
    }
  });
  const refersTo = (expr: ts.Expression, names: ReadonlySet<string>, member: string): boolean => {
    const e = unwrap(expr);
    if (ts.isIdentifier(e)) return names.has(e.text);
    if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression)) return namespaces.has(e.expression.text) && e.name.text === member;
    if (ts.isElementAccessExpression(e) && ts.isIdentifier(e.expression) && ts.isStringLiteralLike(e.argumentExpression)) return namespaces.has(e.expression.text) && e.argumentExpression.text === member;
    return false;
  };
  const keyName = (name: ts.PropertyName): string | undefined => (ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : ts.isComputedPropertyName(name) && ts.isStringLiteralLike(name.expression) ? name.expression.text : undefined);
  const out: string[] = [];
  walk(sf, (n) => {
    const at = lineOf(sf, n);
    if (ts.isNewExpression(n) && refersTo(n.expression, recorderNames, "SecurityEventRecorder")) out.push(`new@${at}`);
    if (ts.isCallExpression(n) && refersTo(n.expression, factoryNames, "createSecurityEventRecorder")) out.push(`factory@${at}`);
    if (ts.isHeritageClause(n) && n.token === ts.SyntaxKind.ExtendsKeyword && n.types.some((t) => refersTo(t.expression, recorderNames, "SecurityEventRecorder"))) out.push(`extends@${at}`);
    if ((ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) && keyName(n.name) === "triageAuthority") out.push(`triageAuthority@${at}`);
    if (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression) && n.argumentExpression.text === "triageAuthority") out.push(`triageAuthority[]@${at}`);
  });
  return out.sort();
}

/**
 * NF-13 (NF-10 skjerpet; GR12, GR13, GR16, GR17): ALLE referanser til recorder-klassen og fabrikken, i enhver posisjon: importspesifikator (`import`), eksportspesifikator (`export`: `export { createSecurityEventRecorder as x } from ...`), `new` (`new` direkte på navnet),
 * og alt annet (`ref`: `Reflect.construct(core.SecurityEventRecorder, ...)`, `mixin(SecurityEventRecorder)`, `const { SecurityEventRecorder: R } = await import(...)`, et egenskapsnavn, en typereferanse) samt strengliteraler med navnet (`string`). Hvert funn er `form:navn@linje`.
 * `NoopSecurityEventRecorder` og `SecurityEventRecorderPort` er andre navn og telles ikke. Kun en bygget tekst (`"Security" + "EventRecorder"`) slipper unna (kjent grense: `[computed]`-regelen feller den i kjernen, ikke utenfor).
 */
export function recorderReferenceSites(sf: ts.SourceFile): string[] {
  const watched: ReadonlySet<string> = new Set(["SecurityEventRecorder", "createSecurityEventRecorder"]);
  const out: string[] = [];
  walk(sf, (n) => {
    if (ts.isIdentifier(n) && watched.has(n.text)) {
      const p = n.parent;
      const form = ts.isImportSpecifier(p) ? "import" : ts.isExportSpecifier(p) ? "export" : ts.isNewExpression(p) && p.expression === n ? "new" : "ref";
      out.push(`${form}:${n.text}@${lineOf(sf, n)}`);
    } else if (ts.isStringLiteralLike(n) && watched.has(n.text) && !ts.isImportDeclaration(n.parent) && !ts.isExportDeclaration(n.parent)) out.push(`string:${n.text}@${lineOf(sf, n)}`);
  });
  return out.sort();
}

/**
 * NF-13 (GR01, GR02, GR03, GR04b, GR05): navnene en fil eksporterer som VERDI (funksjon, klasse, variabel og destrukturerte variabler, enum, namespace, `export { a, b as c }`, `export default`, `export * as ns`), sortert; `export * from "x"` gir `*:x`. Typer (`interface`, `type`,
 * `export type { ... }`) er ikke med: de finnes ikke ved kjøring. En ny eksportert verdi (en innpakning, en bundet kopi, et objekt som bærer en rå skriver, en getter) endrer listen og feller testen som pinner den, også når kjøretidskontrollen (identitet to nivåer dypt) ikke ser den.
 */
export function exportedValueNames(sf: ts.SourceFile): string[] {
  const names: string[] = [];
  const hasModifier = (n: ts.Node, kind: ts.SyntaxKind): boolean => ts.canHaveModifiers(n) && ts.getModifiers(n)?.some((m) => m.kind === kind) === true;
  const bindingNames = (name: ts.BindingName, out: string[]): void => {
    if (ts.isIdentifier(name)) out.push(name.text);
    else for (const el of name.elements) if (!ts.isOmittedExpression(el)) bindingNames(el.name, out);
  };
  for (const stmt of sf.statements) {
    if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) names.push(hasModifier(stmt, ts.SyntaxKind.DefaultKeyword) ? "default" : (stmt.name?.text ?? "default"));
    else if (ts.isEnumDeclaration(stmt) && hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) names.push(stmt.name.text);
    else if (ts.isModuleDeclaration(stmt) && hasModifier(stmt, ts.SyntaxKind.ExportKeyword) && ts.isIdentifier(stmt.name)) names.push(stmt.name.text);
    else if (ts.isVariableStatement(stmt) && hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) for (const d of stmt.declarationList.declarations) bindingNames(d.name, names);
    else if (ts.isExportAssignment(stmt)) names.push("default");
    else if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly) {
      const clause = stmt.exportClause;
      if (clause === undefined) names.push(`*:${stmt.moduleSpecifier !== undefined && ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : "?"}`);
      else if (ts.isNamespaceExport(clause)) names.push(clause.name.text);
      else for (const e of clause.elements) if (!e.isTypeOnly) names.push(e.name.text);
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
