import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { productionSourceRoots } from "./mc8b-cache-scan.ts";
import { ROOT, sourceFilesUnder } from "./mc8b-retrieval-scan.ts";

/**
 * WP-MC8b (DA5): statisk skanner for `console.*`-kall i produksjonskoden (`src` i `modules/*`, `apps/*` og `packages/*`) og en grov risikoklassifisering av hvert kall. Loggen er en sink uten tabellvern (SEC2-baselinen dekker kun
 * `INSERT`/`UPDATE`), så hva et kall skriver ut må vurderes for seg:
 *  - `SAFE`      alle argumenter er litteraler, tall/boolske verdier eller felt uten feilobjekter/feiltekst (kun koder, tellere, navn),
 *  - `REDACTED`  kallet sender feiltekst eller verdier gjennom en kjent redigerer (`redactLogText`, `redactForLog`, `clipRedacted`, `scanForSecrets` m.fl.),
 *  - `RAW`       kallet skriver ut et feilobjekt, en `.message`/`.stack`, `String(feil)` eller en interpolert feilvariabel UTEN redigerer: tekst fra en leverandør, en bruker eller en forespørsel kan da havne i loggen urørt.
 * Klassifiseringen er en snubletråd, ikke et bevis: den ser formen på uttrykkene, ikke hvilken verdi som flyter inn. Kun feilbærende uttrykk regnes (en `JSON.stringify({ msg: "kode", count })` er `SAFE`).
 * Begrensning (dokumentert i runbooken): kall via en lokal logger-variabel (`const log = console.error`), `process.stderr.write` og loggbiblioteker ses ikke.
 */
export type ConsoleRisk = "SAFE" | "REDACTED" | "RAW";

export interface ConsoleSite {
  file: string;
  line: number;
  level: string;
  risk: ConsoleRisk;
}

const LEVELS = new Set(["log", "info", "warn", "error", "debug", "trace"]);
/** Funksjoner som regnes som redigering av tekst som skrives til loggen (SEC2-skanneren og dens innpakninger). */
export const REDACTORS = /^(redactLogText|redactForLog|clipRedacted|scanForSecrets|redactSecrets|redactVendorText|vendorText|safeErrorText|sanitizeLogText|errorClass|describeSecretFindings)$/;
/** Variabelnavn som vanligvis holder et feilobjekt. */
const ERROR_NAMES = /^(err|error|e|ex|exception|cause|caught|thrown|[a-z]+Error)$/i;
/** Egenskaper på et feilobjekt som bærer tekst eller leverandørdata (`name`, `code`, `status` er klasse/kode og regnes ikke). */
const RAW_PROPS = new Set(["message", "stack", "cause", "response", "body", "data", "detail", "details", "text", "original", "errors", "where", "hint", "cmd"]);
/** Kall som skriver et feilobjekt ut som tekst (alt annet som tar feilen som argument er en hjelper som returnerer en trygg etikett). */
const RAW_SERIALIZERS = new Set(["String", "stringify", "inspect", "format", "toString", "Error", "concat", "join"]);

export function consoleSourceRoots(): string[] {
  return productionSourceRoots();
}

function calleeName(call: ts.CallExpression): string | undefined {
  const expression = call.expression;
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return undefined;
}

const isWrapper = (n: ts.Node): boolean => ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) || ts.isSatisfiesExpression(n);

/**
 * Flyter verdien til en feilvariabel (`node`) ut i teksten som skrives? Vi følger verdien oppover gjennom innpakninger (`as`, parentes, `??`, `||`, `? :`) til første bruker:
 *  - `err.message`/`err.stack`/`err.detail` ... (RAW_PROPS) og `err` som mal-interpolasjon, spredning, feltverdi eller direkte argument til `console` skriver teksten/objektet ut;
 *  - `String(err)`/`JSON.stringify(err)` (RAW_SERIALIZERS) også, mens en hjelper (`safeLabel(err)`, `codeOf(err)`, `errorText(err, 80)`) tar feilen og gir tilbake en etikett;
 *  - `err.name`/`err.code`, `err instanceof X`, sammenligninger og `typeof` skriver ikke ut feilteksten.
 */
function errorValueFlowsOut(node: ts.Node, consoleCall: ts.CallExpression): boolean {
  let outer: ts.Node = node;
  for (;;) {
    const parent: ts.Node | undefined = outer.parent;
    if (parent === undefined) return false;
    if (isWrapper(parent)) { outer = parent; continue; }
    if (ts.isConditionalExpression(parent)) {
      if (parent.condition === outer) return false;
      outer = parent;
      continue;
    }
    if (ts.isBinaryExpression(parent)) {
      const op = parent.operatorToken.kind;
      if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.CommaToken) {
        if (op === ts.SyntaxKind.AmpersandAmpersandToken && parent.left === outer) return false; // venstre side av && er en betingelse
        outer = parent;
        continue;
      }
      return op === ts.SyntaxKind.PlusToken; // streng-sammenslåing skriver feilen ut; instanceof/sammenligning gjør det ikke
    }
    if (ts.isPropertyAccessExpression(parent) && parent.expression === outer) return RAW_PROPS.has(parent.name.text);
    if (ts.isElementAccessExpression(parent) && parent.expression === outer) return false;
    if (ts.isTemplateSpan(parent) || ts.isSpreadElement(parent) || ts.isSpreadAssignment(parent) || ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent)) return true;
    if (ts.isCallExpression(parent)) {
      if (parent === consoleCall) return true; // console.error("tekst", err)
      const name = calleeName(parent);
      return parent.arguments.includes(outer as ts.Expression) && name !== undefined && RAW_SERIALIZERS.has(name);
    }
    if (ts.isArrayLiteralExpression(parent)) return true;
    return false;
  }
}

/** Klassifiserer ÉN `console.*`-kalling. */
function classify(call: ts.CallExpression): ConsoleRisk {
  let raw = false;
  let redacted = false;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node);
      if (name !== undefined && REDACTORS.test(name)) {
        redacted = true;
        return; // innholdet i en redigerer er allerede redigert
      }
    }
    // `.message`/`.stack` på HVA SOM HELST er feiltekst (`(err as Error).message`, `result.error.message`)
    if (ts.isPropertyAccessExpression(node) && (node.name.text === "message" || node.name.text === "stack")) {
      raw = true;
      return;
    }
    if (ts.isIdentifier(node) && ERROR_NAMES.test(node.text)) {
      const parent = node.parent;
      const isMemberName = ts.isPropertyAccessExpression(parent) && parent.name === node;
      const isPropertyKey = (ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent)) && parent.name === node && !ts.isShorthandPropertyAssignment(parent);
      if (!isMemberName && !isPropertyKey && errorValueFlowsOut(node, call)) raw = true;
    }
    ts.forEachChild(node, visit);
  };
  for (const argument of call.arguments) visit(argument);
  if (raw) return "RAW";
  if (redacted) return "REDACTED";
  return "SAFE";
}

export function scanConsoleInSource(rel: string, text?: string): ConsoleSite[] {
  const content = text ?? readFileSync(join(ROOT, rel), "utf8");
  const source = ts.createSourceFile(rel, content, ts.ScriptTarget.Latest, true);
  const sites: ConsoleSite[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "console" && LEVELS.has(node.expression.name.text)) {
      sites.push({ file: rel, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, level: node.expression.name.text, risk: classify(node) });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return sites;
}

export function scanConsoleSites(roots: readonly string[] = consoleSourceRoots()): ConsoleSite[] {
  const files = [...new Set(roots.flatMap((r) => sourceFilesUnder(r)))].sort();
  return files.flatMap((file) => scanConsoleInSource(file));
}

/** Antall RAW-kall per fil. */
export function rawCountsByFile(sites: readonly ConsoleSite[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const s of sites) if (s.risk === "RAW") counts.set(s.file, (counts.get(s.file) ?? 0) + 1);
  return counts;
}
