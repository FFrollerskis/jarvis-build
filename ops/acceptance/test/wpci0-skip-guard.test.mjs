import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { CI_TEST_FILE, CI_TEST_ROOTS, ciSkipFindings, ciTestFiles } from "./ci-skip-guard.mjs";

/**
 * WP-CI0 fiks-runde 1 (L1): selvtest av META-VAKTEN for CI0-testfilene. En CI0-vakt som er `describe.skip`-et gir en grønn kjøring uten å ha sjekket noe. Vakten OPPDAGER testfilene (`wpci0-<navn>.test.*`) i stedet for å
 * lese en hardkodet liste, så en ny CI0-testfil er vaktet uten at noen husker å føre den inn; et pinnet GULV av filer fanger i stedet en SLETTET testfil. Selve skanningen er JX0s `findSkips` (selvtestet i `skip-guard.test.mjs`).
 */
const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

/** Gulvet: CI0-testfilene som MÅ finnes (en slettet eller omdøpt fil feller her; en NY fil er vaktet uten å stå her). Utvid listen når en ny CI0-testfil lages. */
const REQUIRED_CI_TEST_FILES = [
  "modules/core/test/wpci0-catalog-parity.test.ts",
  "modules/core/test/wpci0-flag-scan.test.ts",
  "modules/core/test/wpci0-phases.test.ts",
  "modules/core/test/wpci0-runbook.test.ts",
  "modules/core/test/wpci0-secret-sink.test.ts",
  "modules/core/test/wpci0-source-map.test.ts",
  "modules/expertise/test/wpci0-ex-conformance.test.ts",
  "modules/tool-gateway/test/wpci0-restricted-tool-parity.test.ts",
  "ops/acceptance/test/wpci0-skip-guard.test.mjs",
  "packages/contracts/test/wpci0-acceptance-map.test.ts",
  "packages/contracts/test/wpci0-building-blocks.test.ts",
  "packages/contracts/test/wpci0-conformance.test.ts",
  "packages/contracts/test/wpci0-events.test.ts",
  "packages/contracts/test/wpci0-ownership-guards.test.ts",
  "packages/contracts/test/wpci0-parse-limits.test.ts",
  "packages/contracts/test/wpci0-phase-readiness.test.ts",
  "packages/contracts/test/wpci0-schema-walk.test.ts",
  "packages/contracts/test/wpci0-task-family.test.ts"
];

/** Bærerne som MÅ kalle vakten og kreve tom funnliste (ett eller flere i hver pakke som har CI0-tester). En fjernet eller svekket bærer feller her; en NY bærer trenger ikke stå her. */
const REQUIRED_CARRIERS = [
  "modules/core/test/wpci0-phases.test.ts",
  "modules/core/test/wpci0-runbook.test.ts",
  "modules/tool-gateway/test/wpci0-restricted-tool-parity.test.ts",
  "ops/acceptance/test/wpci0-skip-guard.test.mjs",
  "packages/contracts/test/wpci0-conformance.test.ts",
  "packages/contracts/test/wpci0-ownership-guards.test.ts"
];

/** `expect(ciSkipFindings(...)).toEqual([])`: kallet må selv stå som argument til expect og kreve en TOM liste (et kall uten påstand, en `.not`-form eller en annen matcher vokter ingenting). */
function isAssertedEmpty(call) {
  const expectCall = call.parent;
  if (!(ts.isCallExpression(expectCall) && ts.isIdentifier(expectCall.expression) && expectCall.expression.text === "expect" && expectCall.arguments[0] === call)) return false;
  const matcher = expectCall.parent;
  if (!(ts.isPropertyAccessExpression(matcher) && matcher.name.text === "toEqual")) return false;
  const matcherCall = matcher.parent;
  return ts.isCallExpression(matcherCall) && matcherCall.arguments.length === 1 && ts.isArrayLiteralExpression(matcherCall.arguments[0]) && matcherCall.arguments[0].elements.length === 0;
}

/** CI0-testfilene som har minst ett kall `expect(ciSkipFindings(...)).toEqual([])` (AST: kommentarer, strenger og importer teller ikke). */
function carrierFiles(root, files) {
  const carriers = new Set();
  for (const rel of files) {
    const sf = ts.createSourceFile(rel, readFileSync(join(root, rel), "utf8"), ts.ScriptTarget.Latest, true, rel.endsWith(".mjs") ? ts.ScriptKind.JS : ts.ScriptKind.TS);
    let asserted = false;
    const visit = (node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "ciSkipFindings" && isAssertedEmpty(node)) asserted = true;
      ts.forEachChild(node, visit);
    };
    visit(sf);
    if (asserted) carriers.add(rel);
  }
  return carriers;
}

function tree(files) {
  const root = mkdtempSync(join(tmpdir(), "ci0-skip-"));
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(root, rel.split("/").slice(0, -1).join("/")), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  return root;
}

describe("CI0 meta-vakt: oppdagelse av testfilene", () => {
  it("filnavnmønsteret tar `wpci0-<navn>.test.(ts|mts|js|mjs)` og ingenting annet (hjelpefiler og feilstavinger er ikke testfiler)", () => {
    for (const ok of ["wpci0-conformance.test.ts", "wpci0-a1-b2.test.mjs", "wpci0-x.test.mts", "wpci0-y.test.js", "wpci0-flag-scan.test.ts"]) expect(CI_TEST_FILE.test(ok), ok).toBe(true);
    for (const bad of ["wpci0-fixtures.ts", "wpci0-ownership-lib.ts", "wpci0.test.ts", "wpci0-.test.ts", "Wpci0-x.test.ts", "xwpci0-x.test.ts", "wpci0-x.test.ts.bak", "wpci0-x.spec.ts", "wpci0-x.test.tsx", "wpci0-x_y.test.ts", "wpjx0-matrix.test.ts", "wpci0-x.test.json"]) expect(CI_TEST_FILE.test(bad), bad).toBe(false);
  });

  it("rotkatalogene er de vitest leser (apps, modules, packages, ops)", () => {
    expect([...CI_TEST_ROOTS]).toEqual(["apps", "modules", "packages", "ops"]);
  });

  it("i en syntetisk rot: filer i alle fire røtter og nøstede kataloger oppdages, sortert; hjelpefiler, node_modules, dist, andre røtter og andre navn gjør det ikke", () => {
    const root = tree({
      "modules/core/test/wpci0-a.test.ts": `it("a", () => {});\n`,
      "modules/core/test/fixtures/wpci0-nested.test.ts": `it("n", () => {});\n`,
      "packages/contracts/test/wpci0-b.test.ts": `it("b", () => {});\n`,
      "ops/acceptance/test/wpci0-c.test.mjs": `it("c", () => {});\n`,
      "apps/web/test/wpci0-d.test.ts": `it("d", () => {});\n`,
      "modules/core/test/wpci0-lib.ts": `describe.skip("hjelper", () => {});\n`,
      "modules/core/test/other.test.ts": `describe.skip("annen", () => {});\n`,
      "modules/core/node_modules/x/wpci0-n.test.ts": `describe.skip("nm", () => {});\n`,
      "modules/core/dist/wpci0-dist.test.js": `describe.skip("dist", () => {});\n`,
      "docs/wpci0-z.test.ts": `describe.skip("utenfor", () => {});\n`,
      "tools/wpci0-t.test.ts": `describe.skip("utenfor", () => {});\n`
    });
    expect(ciTestFiles(root)).toEqual([
      "apps/web/test/wpci0-d.test.ts",
      "modules/core/test/fixtures/wpci0-nested.test.ts",
      "modules/core/test/wpci0-a.test.ts",
      "ops/acceptance/test/wpci0-c.test.mjs",
      "packages/contracts/test/wpci0-b.test.ts"
    ]);
    expect(ciSkipFindings(root)).toEqual([]);
  });

  it("en manglende rotkatalog er ingen feil, og en symbolsk lenke til en katalog følges ikke (ingen løkke)", () => {
    const root = tree({ "modules/core/test/wpci0-a.test.ts": `it("a", () => {});\n` });
    symlinkSync(root, join(root, "modules", "loop"), "dir");
    expect(ciTestFiles(root)).toEqual(["modules/core/test/wpci0-a.test.ts"]);
    expect(ciTestFiles(mkdtempSync(join(tmpdir(), "ci0-skip-tom-")))).toEqual([]);
  });
});

describe("CI0 meta-vakt: funn i de oppdagede filene", () => {
  it("en deaktivert, utsatt eller betinget test i en oppdaget fil meldes med fil og linje (og ikke i en ren fil)", () => {
    const root = tree({
      "modules/core/test/wpci0-clean.test.ts": `describe("a", () => { it("b", () => { expect(sum(1, 2)).toBe(3); }); });\n`,
      "modules/core/test/wpci0-skip.test.ts": `it("a", () => {});\ndescribe.skip("b", () => {});\n`,
      "packages/contracts/test/wpci0-only.test.ts": `it.only("a", () => {});\n`,
      "packages/contracts/test/wpci0-todo.test.ts": `\n\nit.todo("senere");\n`,
      "ops/acceptance/test/wpci0-cond.test.mjs": `it.skipIf(process.env.X)("a", () => {});\n`,
      "apps/web/test/wpci0-x.test.ts": `xdescribe("a", () => {});\n`,
      "modules/tool-gateway/test/wpci0-computed.test.ts": `describe["skip"]("a", () => {});\n`
    });
    expect(ciSkipFindings(root)).toEqual([
      "apps/web/test/wpci0-x.test.ts: linje 1: xdescribe(...)",
      "modules/core/test/wpci0-skip.test.ts: linje 2: describe...skip",
      "modules/tool-gateway/test/wpci0-computed.test.ts: linje 1: describe[...] (beregnet tilgang kan skjule skip/only)",
      "ops/acceptance/test/wpci0-cond.test.mjs: linje 1: it...skipIf",
      "packages/contracts/test/wpci0-only.test.ts: linje 1: it...only",
      "packages/contracts/test/wpci0-todo.test.ts: linje 3: it...todo"
    ]);
  });

  it("TypeScript-syntaks i en .ts-fil (as og vinkelparentes-assertion) og ren JavaScript i en .mjs-fil leses begge (innpakket describe feller)", () => {
    const root = tree({
      "modules/core/test/wpci0-ts.test.ts": `(describe as unknown as { skip: (n: string) => void }).skip("a");\n(<{ skip: Function }>(<unknown>it)).skip("b");\n`,
      "ops/acceptance/test/wpci0-js.test.mjs": `const d = describe;\nd.skip("a", () => {});\n`
    });
    expect(ciSkipFindings(root)).toEqual(["modules/core/test/wpci0-ts.test.ts: linje 1: describe...skip", "modules/core/test/wpci0-ts.test.ts: linje 2: it...skip", "ops/acceptance/test/wpci0-js.test.mjs: linje 2: d...skip"]);
  });

  it("en kommentar, streng eller malstreng som nevner skip er ingen funn", () => {
    const root = tree({ "modules/core/test/wpci0-a.test.ts": "// describe.skip(\"x\")\nconst s = \"it.only(y)\"; const t = `test.todo(z)`;\nit(\"a\", () => { expect(s + t).toBeTruthy(); });\n" });
    expect(ciSkipFindings(root)).toEqual([]);
  });

  it("en oppdaget fil som ikke kan leses (en katalog eller en hengende lenke med testnavn) er selv et funn (fail closed)", () => {
    const root = tree({ "modules/core/test/wpci0-ok.test.ts": `it("a", () => {});\n` });
    mkdirSync(join(root, "modules/core/test/wpci0-dir.test.ts/inni"), { recursive: true });
    symlinkSync(join(root, "finnes-ikke"), join(root, "modules/core/test/wpci0-hengende.test.ts"));
    // Katalogen med testnavn følges som katalog (ingen testfil inni), den hengende lenken er en oppdaget fil som ikke kan leses.
    expect(ciTestFiles(root)).toEqual(["modules/core/test/wpci0-hengende.test.ts", "modules/core/test/wpci0-ok.test.ts"]);
    expect(ciSkipFindings(root)).toEqual(["modules/core/test/wpci0-hengende.test.ts: filen kan ikke leses"]);
    // En eksplisitt liste (også med en fil som mangler) leses på samme måte.
    expect(ciSkipFindings(root, ["modules/core/test/wpci0-ok.test.ts", "modules/core/test/mangler.test.ts"])).toEqual(["modules/core/test/mangler.test.ts: filen kan ikke leses"]);
    expect(ciSkipFindings(root, [])).toEqual([]);
  });
});

describe("CI0 meta-vakt: de virkelige CI0-testfilene", () => {
  it("gulvet av CI0-testfiler finnes og oppdages (en slettet eller omdøpt testfil feller; oppdagelse alene ville ikke merket det)", () => {
    const found = ciTestFiles(ROOT);
    for (const rel of REQUIRED_CI_TEST_FILES) expect(found, rel).toContain(rel);
    expect(found.length).toBeGreaterThanOrEqual(REQUIRED_CI_TEST_FILES.length);
    // Gulvet er selv sortert og uten dubletter (en dublett eller feil rekkefølge er en skrivefeil).
    expect([...REQUIRED_CI_TEST_FILES]).toEqual([...REQUIRED_CI_TEST_FILES].sort());
    expect(new Set(REQUIRED_CI_TEST_FILES).size).toBe(REQUIRED_CI_TEST_FILES.length);
  });

  it("ingen CI0-testfil har en deaktivert, utsatt eller betinget test (en describe.skip på en vakt ville gitt en grønn, tom kjøring)", () => {
    expect(ciSkipFindings(ROOT)).toEqual([]);
  });

  it("de pinnede bærerne (CI0-testfiler i alle fire pakker) kaller vakten selv og krever tom funnliste, så en skippet bærer feller de andre (en fil kan ikke vokte seg selv alene)", () => {
    const carriers = carrierFiles(ROOT, ciTestFiles(ROOT));
    for (const rel of REQUIRED_CARRIERS) expect(carriers.has(rel), rel).toBe(true);
    const packages = new Set([...carriers].map((rel) => rel.split("/").slice(0, 2).join("/")));
    for (const pkg of ["modules/core", "modules/tool-gateway", "packages/contracts", "ops/acceptance"]) expect(packages.has(pkg), pkg).toBe(true);
    expect([...REQUIRED_CARRIERS]).toEqual([...REQUIRED_CARRIERS].sort());
    for (const rel of REQUIRED_CARRIERS) expect(REQUIRED_CI_TEST_FILES, rel).toContain(rel);
  });

  it("selvtest av bærertellingen: bare `expect(ciSkipFindings(...)).toEqual([])` teller (ikke en kommentar, streng, import, et kall uten påstand, en annen matcher eller en ikke-tom forventning)", () => {
    const root = tree({
      "modules/core/test/wpci0-yes.test.ts": `import { ciSkipFindings } from "x";\nit("a", () => { expect(ciSkipFindings(ROOT)).toEqual([]); });\n`,
      "modules/core/test/wpci0-yes-files.test.ts": `it("a", () => { expect(ciSkipFindings(ROOT, files)).toEqual([]); });\n`,
      "modules/core/test/wpci0-no-comment.test.ts": `// expect(ciSkipFindings(ROOT)).toEqual([])\nit("a", () => {});\n`,
      "modules/core/test/wpci0-no-string.test.ts": `const s = "expect(ciSkipFindings(ROOT)).toEqual([])"; it("a", () => { expect(s).toBeTruthy(); });\n`,
      "modules/core/test/wpci0-no-import.test.ts": `import { ciSkipFindings } from "x";\nit("a", () => {});\n`,
      "modules/core/test/wpci0-no-bare.test.ts": `it("a", () => { ciSkipFindings(ROOT); });\n`,
      "modules/core/test/wpci0-no-noassert.test.ts": `it("a", () => { expect(ciSkipFindings(ROOT)); });\n`,
      "modules/core/test/wpci0-no-matcher.test.ts": `it("a", () => { expect(ciSkipFindings(ROOT)).toBeDefined(); });\n`,
      "modules/core/test/wpci0-no-nonempty.test.ts": `it("a", () => { expect(ciSkipFindings(ROOT)).toEqual(["x"]); });\n`,
      "modules/core/test/wpci0-no-not.test.ts": `it("a", () => { expect(ciSkipFindings(ROOT)).not.toEqual([]); });\n`,
      "modules/core/test/wpci0-no-other.test.ts": `it("a", () => { expect(somethingElse(ROOT)).toEqual([]); });\n`,
      "modules/core/test/wpci0-no-check.test.ts": `it("a", () => { check(ciSkipFindings(ROOT)).toEqual([]); });\n`,
      "modules/core/test/wpci0-no-contain.test.ts": `it("a", () => { expect(ciSkipFindings(ROOT)).toContain([]); });\n`,
      "modules/core/test/wpci0-no-arg.test.ts": `it("a", () => { expect(1, ciSkipFindings(ROOT)).toEqual([]); });\n`,
      "modules/core/test/wpci0-no-uncalled.test.ts": `it("a", () => { const m = expect(ciSkipFindings(ROOT)).toEqual; m([]); });\n`,
      "modules/core/test/wpci0-no-twoargs.test.ts": `it("a", () => { expect(ciSkipFindings(ROOT)).toEqual([], "melding"); });\n`,
      "modules/core/test/wpci0-no-variable.test.ts": `it("a", () => { expect(ciSkipFindings(ROOT)).toEqual(expected); });\n`
    });
    expect([...carrierFiles(root, ciTestFiles(root))].sort()).toEqual(["modules/core/test/wpci0-yes-files.test.ts", "modules/core/test/wpci0-yes.test.ts"]);
  });
});
