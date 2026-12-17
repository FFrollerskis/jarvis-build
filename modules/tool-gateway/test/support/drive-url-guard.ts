import ts from "typescript";

/**
 * Kildevakten for Drive-URL-er (fiksrunde 4, L-B): en SYNTAKSTRE-basert skanner, ikke en linje-regex. Delta-review 3 viste at den gamle linjevakten kunne omgås på fem måter: en base-URL uten avsluttende skråstrek,
 * et kall via variabelen, en URL satt sammen av segmenter, `allDrives(` bare i en kommentar på linjen og `allDrives(` som et ubrukt hjelpekall. Tre regler lukker dem:
 *   - `literal`: hver tekststreng (også en del av en mal-streng) som peker på `/drive/v3` (også `upload/drive/v3` og et segment `drive/v3/...` uten ledende skråstrek) må være en DIREKTE del av FØRSTE argument til et
 *     `allDrives(`-kall: ikke i en kommentar, ikke i en tekststreng, ikke i et annet argument og ikke inni en lukket funksjon i kallet.
 *   - `consumer`: i en klasse `GoogleDrive*` må første argument til `fetch`/`guardedFetch` være et `allDrives(`-kall eller en `const`-variabel (i samme eller en omsluttende funksjon, aldri i en søskenfunksjon) som er
 *     satt til et `allDrives(`-kall; en basevariabel, en parameter, en `let` eller en `const` med samme navn i en annen metode slipper ikke gjennom.
 *   - `segments`: to tekststrenger «drive» og «v3» etter hverandre i en liste eller en argumentliste (en URL satt sammen av segmenter).
 * Et unntak gis kun av testens eksplisitte unntaksliste (fil og tekst på den FYSISKE linjen), aldri av noe skanneren selv godtar.
 */
export type DriveUrlRule = "literal" | "consumer" | "segments";

export interface DriveUrlViolation {
  /** 1-basert linje der den første feilende noden starter. */
  line: number;
  /** Alle reglene som felte noe på denne linjen. */
  rules: DriveUrlRule[];
  /** Den fysiske kildelinjen (ikke trimmet). */
  text: string;
}

export interface DriveUrlScan {
  /** Hver tekststreng som peker på `/drive/v3`, med om den er en direkte del av et `allDrives(`-kall. */
  hits: Array<{ line: number; wrapped: boolean }>;
  violations: DriveUrlViolation[];
}

const DRIVE_V3 = /(?:^|\/)drive\/v3\b/;
const FETCH_NAMES: ReadonlySet<string> = new Set(["fetch", "guardedFetch"]);
const DRIVE_CLASS = /^GoogleDrive/;

type PlainString = ts.StringLiteral | ts.NoSubstitutionTemplateLiteral;
type LiteralPiece = PlainString | ts.TemplateHead | ts.TemplateMiddle | ts.TemplateTail;

function isPlainString(node: ts.Node): node is PlainString {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
}

function isLiteralPiece(node: ts.Node): node is LiteralPiece {
  return isPlainString(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node);
}

function isAllDrivesCall(node: ts.Node | undefined): node is ts.CallExpression {
  return node !== undefined && ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "allDrives";
}

/** Strengen er en direkte del av FØRSTE argument til et `allDrives(`-kall, uten å krysse en funksjonsgrense på veien opp (en strengen i en lukket funksjon går ikke gjennom kallet). */
function wrappedByAllDrives(node: ts.Node): boolean {
  let child: ts.Node = node;
  for (let current: ts.Node | undefined = node.parent; current !== undefined; child = current, current = current.parent) {
    if (ts.isFunctionLike(current)) return false;
    if (isAllDrivesCall(current) && current.arguments[0] === child) return true;
  }
  return false;
}

/**
 * Variabelen er en `const` som er satt direkte til et `allDrives(`-kall i funksjonen den brukes i, eller i en omsluttende funksjon. Søket går aldri INN i en annen (søsken- eller indre) funksjon enn den som gjennomsøkes
 * (delta-review 4, LOW-1): en `const url = allDrives(...)` i en annen metode i samme fil binder ikke en `url` som er satt på en annen måte her.
 */
function boundToAllDrivesConst(identifier: ts.Identifier): boolean {
  let found = false;
  const search = (node: ts.Node, scope: ts.Node): void => {
    if (found) return;
    if (node !== scope && ts.isFunctionLike(node)) return;
    if (
      ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === identifier.text && ts.isVariableDeclarationList(node.parent) &&
      (node.parent.flags & ts.NodeFlags.Const) !== 0 && isAllDrivesCall(node.initializer)
    ) found = true;
    ts.forEachChild(node, (child) => search(child, scope));
  };
  for (let scope: ts.Node | undefined = identifier.parent; scope !== undefined && !found; scope = scope.parent) {
    if (ts.isFunctionLike(scope) || ts.isSourceFile(scope)) search(scope, scope);
  }
  return found;
}

/** Skanner én kildefil. `fileName` styrer kun skriptart (`.ts`, `.mjs`, ...). */
export function scanDriveUrls(source: string, fileName = "probe.ts"): DriveUrlScan {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const sourceLines = source.split("\n");
  const hits: DriveUrlScan["hits"] = [];
  const found = new Map<number, DriveUrlViolation>();
  const lineOf = (node: ts.Node): number => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
  const flag = (node: ts.Node, rule: DriveUrlRule): void => {
    const line = lineOf(node);
    const existing = found.get(line);
    if (existing === undefined) found.set(line, { line, rules: [rule], text: sourceLines[line - 1] ?? "" });
    else if (!existing.rules.includes(rule)) existing.rules.push(rule);
  };
  const checkAdjacentSegments = (items: readonly ts.Node[]): void => {
    for (let index = 0; index + 1 < items.length; index += 1) {
      const first = items[index];
      const second = items[index + 1];
      if (first !== undefined && second !== undefined && isPlainString(first) && isPlainString(second) && first.text === "drive" && second.text === "v3") flag(first, "segments");
    }
  };
  const visit = (node: ts.Node, inDriveClass: boolean): void => {
    if (isLiteralPiece(node) && DRIVE_V3.test(node.text)) {
      const wrapped = wrappedByAllDrives(node);
      hits.push({ line: lineOf(node), wrapped });
      if (!wrapped) flag(node, "literal");
    }
    if (ts.isArrayLiteralExpression(node)) checkAdjacentSegments(node.elements);
    if (ts.isCallExpression(node)) {
      checkAdjacentSegments(node.arguments);
      if (inDriveClass && ts.isIdentifier(node.expression) && FETCH_NAMES.has(node.expression.text)) {
        const first = node.arguments[0];
        if (first !== undefined && !isAllDrivesCall(first) && !(ts.isIdentifier(first) && boundToAllDrivesConst(first))) flag(first, "consumer");
      }
    }
    const enteringDriveClass = ts.isClassLike(node) && node.name !== undefined && DRIVE_CLASS.test(node.name.text);
    ts.forEachChild(node, (child) => visit(child, inDriveClass || enteringDriveClass));
  };
  visit(file, false);
  return { hits, violations: [...found.values()].sort((a, b) => a.line - b.line) };
}
