import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/**
 * WP-MC8b (DA2): AST-skanner bak retrieval-vakten. Leser kildefiler med TypeScript-kompilatoren (ikke regex over tekst), slik at en kommentar eller en variabel ikke gir falske treff, og finner
 *  - hvert SYMBOL (klassemetode, funksjon, SQL-konstant) hvis strengliteraler inneholder en lesing (`SELECT ... FROM`), uansett synlighet (en privat hjelper kan ikke skjule en ny lesing), og
 *  - hver RETRIEVAL-INNGANG skrevet som bokstavstreng (`modul:Klasse.metode`, valgfritt `#ledd`), slik koblingen til vakten står i kilden.
 * Skanneren er ren (ingen skriving, ingen nettverk). Begrensning: SQL bygget av tekst som ikke står som en bokstavelig streng i kilden (f.eks. tegnkoder) leses ikke; det er en snubletråd for en utilsiktet ny lesing, ikke et sandkassebevis.
 */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

/** Navneformen på en retrieval-inngang: `modul:Klasse.metode` eller `modul:fil.funksjon`, valgfritt `#ledd` for en delspørring. */
export const ENTRY_LITERAL = /^(memory|knowledge|vision|conversation-graph|core|context):[A-Za-z][A-Za-z0-9_-]*\.[A-Za-z][A-Za-z0-9_]*(#[A-Za-z0-9_]+)?$/;
const SELECT_SQL = /\bSELECT\b[\s\S]{0,6000}?\bFROM\b/;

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
    if (SELECT_SQL.test(literal) && !selects.has(container)) selects.set(container, { file: rel, symbol: container, line: lineOf(node) });
  };

  const visit = (node: ts.Node, container: string, klass: string | undefined): void => {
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
