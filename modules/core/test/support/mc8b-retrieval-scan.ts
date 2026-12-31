import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/**
 * WP-MC8b (DA2): AST-skanner bak retrieval-vakten. Leser kildefiler med TypeScript-kompilatoren (ikke regex over tekst), slik at en kommentar eller en variabel ikke gir falske treff, og finner
 *  - hvert SYMBOL (klassemetode, funksjon, SQL-konstant) hvis strengliteraler inneholder en lesing (`SELECT ... FROM`), uansett synlighet (en privat hjelper kan ikke skjule en ny lesing), og
 *  - hver RETRIEVAL-INNGANG skrevet som bokstavstreng (`modul:Klasse.metode`, valgfritt `#ledd`), slik koblingen til vakten står i kilden.
 * Skanneren er ren (ingen skriving, ingen nettverk). Den er case-insensitiv, slår sammen `+`-konkatenering og `[...].join()` av bokstavelige deler, og tar `TABLE x` og `UPDATE/DELETE/INSERT ... RETURNING <innhold>`.
 * Gjenstående begrensninger (fiksrunde 1, F9): SQL bygget av tekst som ikke står som bokstavelig streng i kilden (tegnkoder, tekst fra variabler/filer/miljø, funksjonskall som returnerer SQL) leses ikke; `WITH ... DELETE ... RETURNING` i flere ledd
 * og kolonner med andre navn enn de kjente innholdskolonnene i RETURNING leses ikke; modules/comms/src er IKKE skannet (DEFERRED, 29 symboler uten register). Det er en snubletråd for en utilsiktet ny lesing, ikke et sandkassebevis.
 * Fiksrunde 2 (F7): `COPY <tabell> TO ...` (tabellformen) leses nå. Fortsatt IKKE sett: en lesing der teksten ikke har `SELECT ... FROM`, `TABLE <navn>`, `COPY <tabell> TO` eller `RETURNING <innhold>` (f.eks. et rent funksjonskall), og psql-metakommandoer.
 * Skanneomfanget er `register.scan.roots`/`scan.files`; IKKE skannet (DEFERRED, tall fra fiksrunde 2: symboler med lesing): modules/comms/src (29), modules/tasks/src (5), modules/finance/src (120) og resten av modules/core/src/services
 * (124 totalt, inkludert de to registrerte filene), i tillegg til moduler som ikke står i registeret.
 */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

/** Navneformen på en retrieval-inngang: `modul:Klasse.metode` eller `modul:fil.funksjon`, valgfritt `#ledd` for en delspørring. `app` = en lagringsklasse i `apps/api/src` (WP-JX6a: identitetsprofilen). */
export const ENTRY_LITERAL = /^(memory|knowledge|vision|conversation-graph|core|context|commitments|telephony|app):[A-Za-z][A-Za-z0-9_-]*\.[A-Za-z][A-Za-z0-9_]*(#[A-Za-z0-9_]+)?$/;
/** Case-insensitiv (fiksrunde 1, F9, A-LOW-1/B-L1): `select ... from` i små bokstaver er like mye en lesing som `SELECT ... FROM`. */
const SELECT_SQL = /\bSELECT\b[\s\S]{0,6000}?\bFROM\b/i;
/** `TABLE <navn>` som selvstendig setning er en lesing av hele tabellen (`SELECT * FROM`). `CREATE/ALTER/DROP TABLE` har noe foran og treffer ikke. */
const TABLE_READ = /(?:^|[;(])\s*TABLE\s+"?[a-z_][\w.]*"?\s*(?:;|\)|$)/i;
/** `UPDATE/DELETE/INSERT ... RETURNING <innhold>`: en skriving som GIR TILBAKE rader (`*` eller en innholdskolonne) er også en lesing. `RETURNING <id>` alene er det ikke. */
const RETURNING_READ = /\b(?:UPDATE|DELETE\s+FROM|INSERT\s+INTO)\b[\s\S]{0,6000}?\bRETURNING\b\s+([^;)`]*)/i;
const CONTENT_COLUMNS = /(^|[\s,.(])(?:\*|content|body|text|summary|subject|title|payload|transcript|excerpt|snippet|description|notes?|data|value|raw|embedding|blob)(?=$|[\s,)])/i;
/**
 * `COPY <tabell> [(kolonner)] TO STDOUT | PROGRAM | '<fil>'` (fiksrunde 2, F7): tabellformen av COPY leser hele tabellen. Spørringsformen `COPY (SELECT ... FROM ...) TO` har SELECT ... FROM og treffes allerede; `COPY ... FROM` er en
 * innlasting og er ikke en lesing. Formen kreves HEL (navn, valgfri kolonneliste, `TO` og ett av målene), slik at vanlig tekst som «copy settings to the clipboard» ikke treffer. KJENT FALSK POSITIV (fiksrunde 3, F6): prosa i en strengliteral
 * som har HELE formen (`copy <ord> to program`, `copy <ord> to '...'`) treffer også; den må klassifiseres eller omformuleres (snubletråden feiler mot den trygge siden). Et innsatt tabellnavn i en malstreng
 * (`COPY ${t} TO STDOUT`) har bare linjeskiftet mellom delene igjen (delene settes sammen med `\n`), og godtas derfor som navn.
 */
const COPY_READ = /(?:^|[;(\s])COPY(?:\s+"?[a-z_]\w*"?(?:\s*\.\s*"?[a-z_]\w*"?)?|[ \t]*\n\s*)\s*(?:\([^)]*\)\s*)?TO\s+(?:STDOUT\b|PROGRAM\b|')/i;

/** Er teksten (etter sammenslåing av streng-deler) en lesing av rader? */
export function isReadSql(text: string): boolean {
  if (SELECT_SQL.test(text) || TABLE_READ.test(text) || COPY_READ.test(text)) return true;
  const returning = RETURNING_READ.exec(text);
  return returning !== null && CONTENT_COLUMNS.test(returning[1] ?? "");
}

export interface SelectSymbol {
  file: string;
  /** `Klasse.metode`, `funksjon` eller `KONSTANT` (SQL-konstant på modulnivå). */
  symbol: string;
  line: number;
}
export interface EntryLiteral {
  file: string;
  literal: string;
  line: number;
}
export interface ScanResult {
  selects: SelectSymbol[];
  literals: EntryLiteral[];
  /** Alle deklarerte symboler (metoder, funksjoner, konstanter) i filen, med eller uten SQL: en registrert inngang må peke på et symbol som finnes. */
  declared: Set<string>;
}

/** Alle `.ts`-kildefiler (ikke `.d.ts`, ikke tester) under en sti relativt til repo-roten: en fil gir seg selv, en mappe skannes rekursivt. */
export function sourceFilesUnder(rel: string): string[] {
  const abs = join(ROOT, rel);
  if (!existsSync(abs)) return [];
  if (statSync(abs).isFile()) return [rel];
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (name === "node_modules" || name === "dist" || name === "test") continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) out.push(relative(ROOT, path).split(sep).join("/"));
    }
  };
  walk(abs);
  return out;
}

function memberName(node: ts.Node, source: ts.SourceFile): string | undefined {
  const name = (node as { name?: ts.Node }).name;
  return name === undefined ? undefined : name.getText(source);
}

/** Skanner én fil (sti relativt til repo-roten). */
export function scanFile(rel: string, text?: string): ScanResult {
  const content = text ?? readFileSync(join(ROOT, rel), "utf8");
  const source = ts.createSourceFile(rel, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const selects = new Map<string, SelectSymbol>();
  const literals: EntryLiteral[] = [];
  const declared = new Set<string>();

  const lineOf = (node: ts.Node): number => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const record = (container: string, node: ts.Node, literal: string): void => {
    if (ENTRY_LITERAL.test(literal)) literals.push({ file: rel, literal, line: lineOf(node) });
    if (isReadSql(literal) && !selects.has(container)) selects.set(container, { file: rel, symbol: container, line: lineOf(node) });
  };

  /**
   * SAMMENSLÅING (F9, B-L1): SQL satt sammen av flere strenger leses som EN tekst: `"SELECT a " + "FROM t"` og `["SELECT a", "FROM t"].join(" ")`. Ikke-bokstavelige ledd erstattes av et mellomrom
   * (en variabel i midten bryter ikke sammenhengen mellom `SELECT` og `FROM`). Hvert bokstavelig ledd registreres fortsatt for seg i tillegg (guard-literalene).
   */
  const literalText = (n: ts.Node): string | undefined => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text;
    if (ts.isTemplateExpression(n)) return [n.head.text, ...n.templateSpans.map((span) => span.literal.text)].join(" ");
    return undefined;
  };
  const mergedConcat = (n: ts.BinaryExpression): string | undefined => {
    const parts: string[] = [];
    let seen = false;
    const flatten = (x: ts.Expression): void => {
      if (ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        flatten(x.left);
        flatten(x.right);
      } else if (ts.isParenthesizedExpression(x)) flatten(x.expression);
      else {
        const text = literalText(x);
        if (text === undefined) parts.push(" ");
        else {
          parts.push(text);
          seen = true;
        }
      }
    };
    flatten(n);
    return seen ? parts.join("") : undefined;
  };
  const mergedJoin = (n: ts.CallExpression): string | undefined => {
    if (!ts.isPropertyAccessExpression(n.expression) || n.expression.name.text !== "join" || !ts.isArrayLiteralExpression(n.expression.expression)) return undefined;
    const parts = n.expression.expression.elements.map((el) => literalText(el) ?? " ");
    return n.expression.expression.elements.some((el) => literalText(el) !== undefined) ? parts.join(" ") : undefined;
  };

  const visit = (node: ts.Node, container: string, klass: string | undefined): void => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const merged = mergedConcat(node);
      if (merged !== undefined) record(container, node, merged);
    } else if (ts.isCallExpression(node)) {
      const merged = mergedJoin(node);
      if (merged !== undefined) record(container, node, merged);
    }
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const name = node.name?.text ?? "<anonym>";
      node.members.forEach((member) => visit(member, container, name));
      return;
    }
    if (klass !== undefined && (ts.isMethodDeclaration(node) || ts.isGetAccessor(node) || ts.isSetAccessor(node) || ts.isConstructorDeclaration(node))) {
      const name = ts.isConstructorDeclaration(node) ? "constructor" : (memberName(node, source) ?? "<anonym>");
      const symbol = `${klass}.${name}`;
      declared.add(symbol);
      ts.forEachChild(node, (child) => visit(child, symbol, klass));
      return;
    }
    if (klass !== undefined && ts.isPropertyDeclaration(node)) {
      const symbol = `${klass}.${memberName(node, source) ?? "<anonym>"}`;
      declared.add(symbol);
      ts.forEachChild(node, (child) => visit(child, symbol, klass));
      return;
    }
    if (klass === undefined && container === "<module>" && ts.isFunctionDeclaration(node) && node.name !== undefined) {
      declared.add(node.name.text);
      ts.forEachChild(node, (child) => visit(child, node.name?.text ?? "<module>", undefined));
      return;
    }
    if (klass === undefined && container === "<module>" && ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      declared.add(node.name.text);
      if (node.initializer !== undefined) ts.forEachChild(node, (child) => visit(child, (node.name as ts.Identifier).text, undefined));
      return;
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      record(container, node, node.text);
      return;
    }
    if (ts.isTemplateExpression(node)) {
      const joined = [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join("\n");
      record(container, node, joined);
      node.templateSpans.forEach((span) => visit(span.expression, container, klass));
      return;
    }
    ts.forEachChild(node, (child) => visit(child, container, klass));
  };
  visit(source, "<module>", undefined);
  return { selects: [...selects.values()], literals, declared };
}

export function scanFiles(files: readonly string[]): ScanResult {
  const all: ScanResult = { selects: [], literals: [], declared: new Set() };
  for (const file of files) {
    const one = scanFile(file);
    all.selects.push(...one.selects);
    all.literals.push(...one.literals);
    for (const symbol of one.declared) all.declared.add(`${file}::${symbol}`);
  }
  return all;
}
