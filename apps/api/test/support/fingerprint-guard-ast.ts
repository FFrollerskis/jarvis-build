import ts from "typescript";

/**
 * WP-AUTH2b fiksrunde 1 (B-F2): VAKT mot usaltede avtrykk av personopplysninger i klasse C-adaptere. Finner kall til det USALTEDE avtrykket (`textFingerprint` / `classCTextFingerprint`, og lokale hjelpere som i sin tur kaller dem,
 * også hjelper-av-hjelper) der argumentene eller den nærmeste navngitte konteksten (egenskapsnavn, variabelnavn, funksjonsnavn) ligner et personopplysningsfelt (e-post, telefon, navn, organisasjon, adresse, kontakt ...), samt
 * direkte import av `createHash`/`createHmac` fra `node:crypto` (adaptere skal bruke de delte avtrykkerne, aldri hashe selv). Personopplysninger SKAL bruke det nøklede avtrykket (`classCKeyedFingerprint`).
 *
 * Dette er en STRUKTURELL, navnebasert sjekk (en heuristikk): den fanger et NYTT usaltet avtrykk over et felt som heter noe personlig, ikke en personopplysning under et nøytralt navn. Det er derfor en uttrykkelig, begrunnet
 * ALLOWLIST per fil i testen (høy-entropi fritekst som filnavn og titler beholder det vanlige avtrykket), og hver allowlist-linje må faktisk brukes. Rene funksjoner over kildetekst (ingen filtilgang): vakten selvtestes med syntetiske kilder.
 */
export interface PlainFingerprintCall { line: number; callee: string; context: string; pii: boolean }
export interface FingerprintScan { calls: PlainFingerprintCall[]; forbiddenImports: string[]; keyedCalls: Array<{ line: number; method: string; field: string | null }>; constructedKeyedFingerprinter: number[] }

/** Importerte/lokale navn som er det usaltede avtrykket. */
const PLAIN_EXPORTS = new Set(["textFingerprint", "classCTextFingerprint"]);
const CRYPTO_HASHERS = new Set(["createHash", "createHmac"]);
const PII_TOKENS = /(e[-_]?mail|epost|phone|telefon|mobil|\btlf\b|name|navn|given|family|\borg\b|organi[sz]ation|company|firma|address|adresse|contact|kontakt|recipient|mottaker|sender|person|birth|ssn)/i;

const parse = (text: string, fileName: string): ts.SourceFile => ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

const nameOf = (name: ts.Node | undefined): string | null => (name !== undefined && (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) ? name.text : null);

/** Navnet til funksjonen/variabelen en node er den nærmeste beholderen for (arrow/funksjon-uttrykk tas med navnet til variabelen/egenskapen den er tilordnet). */
function enclosingName(node: ts.Node): string | null {
  for (let current: ts.Node | undefined = node.parent; current !== undefined; current = current.parent) {
    if (ts.isPropertyAssignment(current) || ts.isPropertyDeclaration(current)) return nameOf(current.name);
    if (ts.isVariableDeclaration(current)) return nameOf(current.name);
    if (ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current)) return nameOf(current.name);
    if (ts.isShorthandPropertyAssignment(current)) return current.name.text;
    if (ts.isSourceFile(current)) return null;
  }
  return null;
}

/** Fjerner parenteser, `as`, `satisfies` og `!` rundt et uttrykk (`(x as Obj)` er fortsatt `x`). */
function strip(node: ts.Node): ts.Node {
  let current = node;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current) || ts.isNonNullExpression(current) || ts.isTypeAssertionExpression(current)) current = current.expression;
  return current;
}

/** Er `node` (etter `strip`) et kall til en kjent hjelper, eller selve hjelperen (alias: `const fp = textFingerprint`)? */
const isKnownCallOrAlias = (node: ts.Node, known: ReadonlySet<string>): boolean => {
  const inner = strip(node);
  return (ts.isCallExpression(inner) && ts.isIdentifier(strip(inner.expression)) && known.has((strip(inner.expression) as ts.Identifier).text)) || (ts.isIdentifier(inner) && known.has(inner.text));
};

/** Returnerer funksjonen verdien av et kall til en kjent hjelper DIREKTE (uttrykkskropp eller `return <kall>`)? Da er den selv en hjelper (hjelper-av-hjelper). En stor funksjon som bare INNEHOLDER et kall er IKKE en hjelper. */
function returnsKnown(body: ts.Node, known: ReadonlySet<string>): boolean {
  if (!ts.isBlock(body)) return isKnownCallOrAlias(body, known);
  let found = false;
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node)) return; // ikke inn i nøstede funksjoner (kroppen selv er en blokk, ikke en funksjon)
    if (ts.isReturnStatement(node) && node.expression !== undefined && isKnownCallOrAlias(node.expression, known)) found = true;
    ts.forEachChild(node, visit);
  };
  visit(body);
  return found;
}

/** Alle lokale hjelpere (variabel med arrow/funksjonsuttrykk eller alias, eller funksjonsdeklarasjon) som returnerer et kall til noe i `known`; gjentas til ingen nye (hjelper-av-hjelper). */
function wrappersOf(sf: ts.SourceFile, known: Set<string>): Set<string> {
  const all = new Set(known);
  let changed = true;
  while (changed) {
    changed = false;
    walk(sf, (node) => {
      let name: string | null = null;
      let isWrapper = false;
      if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
        name = nameOf(node.name);
        const init = strip(node.initializer);
        isWrapper = ts.isArrowFunction(init) || ts.isFunctionExpression(init) ? returnsKnown(init.body, all) : isKnownCallOrAlias(init, all) && ts.isIdentifier(init);
      } else if (ts.isFunctionDeclaration(node) && node.body !== undefined) { name = nameOf(node.name); isWrapper = returnsKnown(node.body, all); }
      if (name !== null && isWrapper && !all.has(name)) { all.add(name); changed = true; }
    });
  }
  return all;
}

export function scanFingerprints(source: string, fileName: string): FingerprintScan {
  const sf = parse(source, fileName);
  const plain = new Set<string>();
  const keyedNames = new Set<string>();
  const forbiddenImports: string[] = [];
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const module = statement.moduleSpecifier.text;
    const bindings = statement.importClause?.namedBindings;
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      const imported = (element.propertyName ?? element.name).text;
      if (PLAIN_EXPORTS.has(imported)) plain.add(element.name.text);
      if (imported === "classCKeyedFingerprint") keyedNames.add(element.name.text);
      if ((module === "node:crypto" || module === "crypto") && CRYPTO_HASHERS.has(imported)) forbiddenImports.push(`${imported}@${sf.getLineAndCharacterOfPosition(element.getStart(sf)).line + 1}`);
    }
  }
  // lokale definisjoner med samme navn som det usaltede avtrykket (f.eks. `function textFingerprint`) regnes også med
  for (const name of PLAIN_EXPORTS) walk(sf, (node) => { if (ts.isFunctionDeclaration(node) && node.name?.text === name) plain.add(name); });
  const wrappers = wrappersOf(sf, plain);
  const calls: PlainFingerprintCall[] = [];
  const keyedCalls: FingerprintScan["keyedCalls"] = [];
  const constructedKeyedFingerprinter: number[] = [];
  walk(sf, (node) => {
    if (!ts.isCallExpression(node)) return;
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    if (ts.isIdentifier(node.expression) && wrappers.has(node.expression.text)) {
      const args = node.arguments.map((a) => a.getText(sf)).join(" ");
      const context = `${enclosingName(node) ?? ""} ${args}`.trim();
      calls.push({ line, callee: node.expression.text, context, pii: PII_TOKENS.test(context) });
    }
    if (ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && keyedNames.has(node.expression.expression.text)) {
      const first = node.arguments[0];
      keyedCalls.push({ line, method: node.expression.name.text, field: first !== undefined && ts.isStringLiteral(first) ? first.text : null });
    }
    if (ts.isIdentifier(node.expression) && node.expression.text === "createClassCKeyedFingerprinter") constructedKeyedFingerprinter.push(line);
  });
  return { calls, forbiddenImports, keyedCalls, constructedKeyedFingerprinter };
}

export { PII_TOKENS };
