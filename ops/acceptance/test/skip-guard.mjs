// WP-JX0 (L11): META-VAKT mot stille deaktivering av testene som bærer JX-0. En vakt som er `describe.skip`-et gir en GRØNN kjøring uten å ha sjekket noe. `findSkips` leser kilden som et SYNTAKSTRE (typescript, en
// rot-avhengighet): kommentarer, strenger og regulære uttrykk som nevner `describe.skip` er ingen funn, og `describe["skip"]`, `const d = describe; d.skip(...)`, `it.skipIf(...)` og `describe.each(...).skip(...)` er det.
// Testfilene under vokter hverandre (hver av dem kaller `guardedSkipFindings`): en fil kan ikke vokte seg selv alene, så kjør alltid alle.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

export const GUARDED_TEST_FILES = [
  "modules/core/test/wpjx0-matrix.test.ts",
  "modules/core/test/wpjx0-single-owner.test.ts",
  "modules/core/test/wpjx0-activation-guard.test.ts",
  "modules/core/test/wpjx0-nas-sql.test.ts",
  "ops/acceptance/test/nas-jx-baseline.test.mjs",
  "ops/acceptance/test/jx-matrix-report.test.mjs",
  "ops/acceptance/test/skip-guard.test.mjs"
];

const TEST_FNS = new Set(["describe", "it", "test", "suite", "bench", "specify"]);
/** Modifikatorer som slår av, venter på eller betinger en test (`concurrent`, `sequential`, `each` og `shuffle` er lov). */
const BAD_MODIFIERS = new Set(["skip", "todo", "only", "fails", "failing", "skipIf", "runIf"]);
const X_FUNCTIONS = new Set(["xit", "xtest", "xdescribe", "xspecify", "fit", "fdescribe", "ftest"]);

const chainRoot = (expr) => {
  let e = expr;
  for (;;) {
    if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e) || ts.isCallExpression(e) || ts.isNonNullExpression(e) || ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isTypeAssertionExpression(e)) e = e.expression;
    else return e;
  }
};

/** Alle steder i `source` som skrur av, utsetter eller betinger en test: «linje N: tekst». Tom liste = ingen. */
export function findSkips(source, fileName = "x.mjs") {
  const kind = /\.(?:m|c)?js$/.test(fileName) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind);
  const aliases = new Set(TEST_FNS);
  const collect = (node) => {
    if (ts.isVariableDeclaration(node) && node.initializer !== undefined && ts.isIdentifier(node.name)) {
      const root = chainRoot(node.initializer);
      if (ts.isIdentifier(root) && aliases.has(root.text)) aliases.add(node.name.text);
    }
    if (ts.isImportSpecifier(node) && node.propertyName !== undefined && TEST_FNS.has(node.propertyName.text)) aliases.add(node.name.text);
    ts.forEachChild(node, collect);
  };
  collect(sf);
  const out = [];
  const add = (node, what) => out.push(`linje ${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}: ${what}`);
  const visit = (node) => {
    if (ts.isPropertyAccessExpression(node)) {
      const root = chainRoot(node.expression);
      if (ts.isIdentifier(root) && aliases.has(root.text) && BAD_MODIFIERS.has(node.name.text)) add(node, `${root.text}...${node.name.text}`);
    } else if (ts.isElementAccessExpression(node)) {
      const root = chainRoot(node.expression);
      if (ts.isIdentifier(root) && aliases.has(root.text)) add(node, `${root.text}[...] (beregnet tilgang kan skjule skip/only)`);
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && X_FUNCTIONS.has(node.expression.text)) {
      add(node, `${node.expression.text}(...)`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** Skanner alle de vaktede testfilene under `root`; en fil som mangler er selv et funn. */
export function guardedSkipFindings(root) {
  const out = [];
  for (const rel of GUARDED_TEST_FILES) {
    const abs = join(root, rel);
    if (!existsSync(abs)) {
      out.push(`${rel}: filen finnes ikke (vaktlisten er foreldet)`);
      continue;
    }
    for (const f of findSkips(readFileSync(abs, "utf8"), rel)) out.push(`${rel}: ${f}`);
  }
  return out;
}
