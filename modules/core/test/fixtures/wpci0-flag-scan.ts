import ts from "typescript";

/**
 * WP-CI0 K6: skannere som finner PÅSLÅTTE læringsflagg (`JARVIS_LEARNING_*`, `JARVIS_RELATIONAL_LEARNING_*`, `JARVIS_CI_*` med en verdi som `true`, `1`, `on` ...) i de tre stedene et flagg kan stå påslått uten at noen ser det:
 * compose-filer (`NAVN: verdi`, listeform `- NAVN=verdi`, standardverdien i `${NAVN:-standard}`), standardverdier i `service-env.mjs` (objektliteraler og to-elements-lister, med TypeScript-parseren) og AKTIVE linjer i `.env.example`
 * (utkommenterte eksempler er dokumentasjonskonvensjonen og er ikke påslått). Rene funksjoner over tekst; selvtestene ligger i `wpci0-phases.test.ts` (uten dem ville vakten vært vakuøs).
 * Numeriske innstillinger under samme prefiks med standardverdi 1 ville blitt meldt: gi dem et annet navn (eller en bevisst, begrunnet endring her).
 */
export const LEARNING_FLAG_NAME = /^(?:JARVIS_LEARNING|JARVIS_RELATIONAL_LEARNING|JARVIS_CI)_[A-Z0-9_]+$/;
export const TRUTHY_FLAG_VALUE = /^(?:true|1|on|yes|y|enabled?)$/i;

export interface FlagAssignment {
  file: string;
  line: number;
  name: string;
  /** Verdien flagget faktisk får: selve verdien, eller standardverdien i en `${NAVN:-standard}`-interpolasjon. */
  value: string;
}

/** Fjerner anførselstegn rundt verdien og en etterfølgende kommentar (` # ...`); en sitert verdi leses til avsluttende anførselstegn. */
function plainValue(raw: string): string {
  const v = raw.trim();
  const quote = v[0];
  if (quote === '"' || quote === "'") {
    const end = v.indexOf(quote, 1);
    return end > 0 ? v.slice(1, end) : v.slice(1);
  }
  return v.replace(/\s+#.*$/, "").trim();
}

/** `${NAVN:-standard}`, `${NAVN-standard}`, `${NAVN:=standard}` gir standarden; `${NAVN}` gir tom; en verdi med nøstet interpolasjon gir tom (ukjent, ikke et literalt påslag). */
function composeDefault(value: string): string {
  const withDefault = /^\$\{[A-Za-z_][A-Za-z0-9_]*(?::?[-=])(.*)\}$/.exec(value);
  if (withDefault !== null) return (withDefault[1] as string).includes("${") ? "" : (withDefault[1] as string);
  if (/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(value)) return "";
  return value;
}

/** Alle `NAVN: verdi`/`- NAVN=verdi`-oppgaver i en compose-fil (linjebasert; utkommenterte linjer er ikke med). */
export function compose(text: string, file: string): FlagAssignment[] {
  const out: FlagAssignment[] = [];
  text.split("\n").forEach((line, index) => {
    const mapping = /^\s*(?:-\s+)?(["']?)([A-Za-z_][A-Za-z0-9_]*)\1\s*[:=]\s*(.*)$/.exec(line);
    const wholeQuoted = /^\s*-\s+(["'])([A-Za-z_][A-Za-z0-9_]*)=(.*)\1\s*$/.exec(line);
    const m = mapping ?? wholeQuoted;
    if (m === null) return;
    out.push({ file, line: index + 1, name: m[2] as string, value: composeDefault(mapping !== null ? plainValue(m[3] as string) : (m[3] as string).trim()) });
  });
  return out;
}

/** Alle AKTIVE `NAVN=verdi`-linjer i en `.env`-fil (`export NAVN=verdi` og mellomrom rundt `=` er med; linjer som starter med `#` er ikke). */
export function dotenv(text: string, file: string): FlagAssignment[] {
  const out: FlagAssignment[] = [];
  text.split("\n").forEach((line, index) => {
    const m = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (m === null) return;
    out.push({ file, line: index + 1, name: m[1] as string, value: plainValue(m[2] as string) });
  });
  return out;
}

function literalValue(node: ts.Node): string | undefined {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isNumericLiteral(node)) return node.text;
  if (node.kind === ts.SyntaxKind.TrueKeyword) return "true";
  if (node.kind === ts.SyntaxKind.FalseKeyword) return "false";
  return undefined;
}

/** Literale verdier i `service-env.mjs`: objekt-egenskaper (`NAVN: "verdi"`, sitert eller beregnet nøkkel) og to-elements-lister (`["NAVN", "verdi"]`). Kommentarer og navnelister uten verdi er ikke med. */
export function serviceEnv(text: string, file: string): FlagAssignment[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const out: FlagAssignment[] = [];
  const lineOf = (node: ts.Node): number => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node)) {
      const key = node.name;
      const name = ts.isIdentifier(key) || ts.isStringLiteral(key) ? key.text : ts.isComputedPropertyName(key) && ts.isStringLiteral(key.expression) ? key.expression.text : undefined;
      const value = literalValue(node.initializer);
      if (name !== undefined && value !== undefined) out.push({ file, line: lineOf(node), name, value });
    } else if (ts.isArrayLiteralExpression(node) && node.elements.length === 2) {
      const [first, second] = node.elements as unknown as [ts.Expression, ts.Expression];
      const value = literalValue(second);
      if (ts.isStringLiteral(first) && value !== undefined) out.push({ file, line: lineOf(node), name: first.text, value });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/** Oppgavene som er læringsflagg med en påslått verdi. */
export function learningHits(assignments: readonly FlagAssignment[]): FlagAssignment[] {
  return assignments.filter((a) => LEARNING_FLAG_NAME.test(a.name) && TRUTHY_FLAG_VALUE.test(a.value));
}
