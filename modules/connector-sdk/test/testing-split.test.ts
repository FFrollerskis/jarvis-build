import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterAll, describe, expect, it } from "vitest";
import * as main from "../src/index.ts";
import * as testing from "../src/testing.ts";
// @ts-expect-error -- harness-typer finnes kun i testing-inngangen: typecheck feiler hvis hovedinngangen begynner å eksportere dem (og `ContractAdapter` mangler da feilen her)
import type { ContractAdapter } from "../src/index.ts";

/**
 * WP-I (D-472), review M1 (D-396/JARVIS-096): hovedinngangen til `@jarvis/connector-sdk` eksporterer INGEN fake-/harness-symboler. Harnessen bærer med vilje brutale defekter (`leaks_credential`,
 * `cross_tenant_allowed` ...) og skal ikke kunne dra inn i en produksjons-API-modulgraf hvis `apps/api` en dag importerer pakken (connector-gjeld, runbook §8). Den nås kun via `./testing`.
 *
 * Merk: D-396-vakten (`modules/core/test/d396-fake-export-guard.test.ts`) matcher kun `export class Fake*|Scripted*|InMemory*|Mock*` i src/ og er UENDRET; denne testen er en NY, strengere vakt
 * for akkurat denne pakkens hovedinngang (funksjoner og konstanter, ikke bare klasser, og import-grafen).
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = resolve(HERE, "..");
const SRC = join(PKG, "src");
const ROOT = resolve(PKG, "..", "..");

/** De åtte harness-symbolene review M1 fant i hovedbarrelen. */
const HARNESS_SYMBOLS = ["FAKE_DEFECTS", "createFakeConnector", "VirtualClock", "FAKE_TENANT", "FAKE_CREDENTIAL_CANARY", "secretShapes", "INJECTION_PAYLOAD", "settle"] as const;

/** Mønstre for test-doubles: Fake*, create*Fake*, FAKE_*, Virtual*, Scripted*, InMemory*, Mock*, Canary. */
const DOUBLE_PATTERNS: readonly RegExp[] = [/^Fake/, /Fake/, /^FAKE_/, /^Virtual/, /^Scripted/, /^InMemory/, /^Mock/, /Canary/i, /^create.*Fake/];

/** Hva en grafvandring fant: filene som nås, hver fils literale spesifikatorer, uavgjørbare innlastinger og relative spesifikatorer som ikke løste seg til en kildefil. */
export interface ImportWalk {
  readonly files: Set<string>;
  readonly specs: Array<{ readonly file: string; readonly spec: string }>;
  readonly opaque: Array<{ readonly file: string; readonly load: OpaqueLoad }>;
  readonly unresolved: Array<{ readonly file: string; readonly spec: string }>;
}

/** Den kildefilen en relativ spesifikator peker på (med eller uten filendelse, mappe-`index.ts`, `.js` -> `.ts`), eller `null` når ingen slik fil finnes. */
function resolveRelative(from: string, spec: string): string | null {
  const target = resolve(dirname(from), spec);
  for (const candidate of [target, `${target}.ts`, join(target, "index.ts"), target.replace(/\.m?js$/, ".ts")]) {
    if (/\.(ts|mts|cts)$/.test(candidate) && existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Alle kildefiler som nås fra en inngang via relative modulreferanser av ALLE former, funnet med TypeScript-parseren (`scanModuleReferences`, ikke en regex): `import`/`export ... from` (også `import type`: strengere enn kjøretidsgrafen),
 * side-effekt-import, literal `import()`, `require()`, `import x = require()` og `createRequire(...)()`. En relativ spesifikator som ikke løser seg til en fil står i `unresolved` (aldri stille hoppet over). Bare spesifikatorer
 * som peker ut av pakken (pakkenavn, `node:`) følges ikke, men står i `specs` så de kan sjekkes. Uavgjørbare innlastinger (beregnet spesifikator, alias, lagret `createRequire`, `eval`/`new Function`) samles i `opaque`.
 */
export function walkImports(entry: string): ImportWalk {
  const files = new Set<string>();
  const specs: Array<{ file: string; spec: string }> = [];
  const opaque: Array<{ file: string; load: OpaqueLoad }> = [];
  const unresolved: Array<{ file: string; spec: string }> = [];
  const stack = [entry];
  while (stack.length > 0) {
    const file = stack.pop()!;
    if (files.has(file)) continue;
    files.add(file);
    const scan = scanModuleReferences(file, readFileSync(file, "utf8"));
    for (const load of scan.opaque) opaque.push({ file, load });
    for (const spec of scan.literal) {
      specs.push({ file, spec });
      if (!spec.startsWith(".")) continue;
      const next = resolveRelative(file, spec);
      if (next === null) unresolved.push({ file, spec });
      else stack.push(next);
    }
  }
  return { files, specs, opaque, unresolved };
}

/** Alle kildefiler som nås fra en inngang (se `walkImports`). */
function importGraph(entry: string): Set<string> {
  return walkImports(entry).files;
}

const rel = (p: string): string => relative(PKG, p).split(sep).join("/");

describe("hovedinngangen har ingen fake-/harness-symboler (D-396)", () => {
  const mainNames = Object.keys(main);
  const testingNames = Object.keys(testing);

  it("ingen av de åtte harness-symbolene eksporteres fra hovedinngangen", () => {
    for (const name of HARNESS_SYMBOLS) expect(mainNames, name).not.toContain(name);
  });

  it("ingen eksport i hovedinngangen matcher Fake*/create*Fake*/FAKE_*/Virtual*/Canary-mønstrene", () => {
    const hits = mainNames.filter((n) => DOUBLE_PATTERNS.some((re) => re.test(n)));
    expect(hits).toEqual([]);
  });

  it("flyttingen er reell: alle åtte symbolene finnes i testing-inngangen (de er flyttet, ikke slettet), og testing-inngangen eksporterer ikke noe fra hovedinngangen på nytt", () => {
    for (const name of HARNESS_SYMBOLS) expect(testingNames, name).toContain(name);
    for (const name of ["runConnectorContract", "scoreAcceptance", "CONTRACT_CHECK_IDS"]) expect(testingNames, name).toContain(name);
    const overlap = testingNames.filter((n) => mainNames.includes(n));
    expect(overlap).toEqual([]);
  });

  it("review N3: proveniens-branden (brandRealTransportAdapter/adapterKindOf) er modul-privat - ikke eksportert fra noen inngang, og ikke nådd via barrel-eksporter", () => {
    for (const name of ["brandRealTransportAdapter", "adapterKindOf"]) {
      expect(mainNames, name).not.toContain(name);
      expect(testingNames, name).not.toContain(name);
    }
    const barrels = [join(SRC, "index.ts"), join(SRC, "testing.ts"), join(SRC, "contract", "index.ts")].map((f) => readFileSync(f, "utf8"));
    for (const text of barrels) expect(/provenance/.test(text)).toBe(false);
  });

  it("hovedinngangen er uendret i det den skal gi: validator, avledning, katalog, vakt, gjeld og referansemanifestene", () => {
    for (const name of ["validateConnectorManifest", "deriveSkeletonManifests", "buildManifestCatalogue", "runManifestGuard", "computeConnectorDebt", "FULL_MANIFESTS", "productionConnectorDefinitions", "ConnectorManifestSchema"]) {
      expect(mainNames, name).toContain(name);
    }
  });
});

describe("import-grafen: hovedinngangen når aldri contract/ eller testing.ts, uansett importform", () => {
  const walk = walkImports(join(SRC, "index.ts"));
  const graph = [...walk.files].map(rel);

  it("ingen fil som nås fra src/index.ts (statisk, `export ... from`, side-effekt, literal `import()`/`require()`/`createRequire()()`) ligger i src/contract/ eller er src/testing.ts", () => {
    expect(graph.filter((f) => f.startsWith("src/contract/") || f === "src/testing.ts")).toEqual([]);
  });

  it("ingen fil som nås fra src/index.ts har en spesifikator som peker til test-/harness-koden, heller ikke via pakkens eget navn (`@jarvis/connector-sdk/testing`) eller en relativ sti til contract/, test/ eller scripts/", () => {
    const offenders = walk.specs.filter(({ file, spec }) => reachesSdkTesting(spec, file)).map(({ file, spec }) => `${rel(file)}: ${spec}`);
    expect(offenders).toEqual([]);
  });

  it("hver relative spesifikator i grafen løser seg til en kildefil (ingen blir stille hoppet over)", () => {
    expect(walk.unresolved.map(({ file, spec }) => `${rel(file)}: ${spec}`)).toEqual([]);
  });

  it("ingen fil som nås fra src/index.ts har en innlasting statisk analyse ikke kan avgjøre (beregnet spesifikator, require-alias, lagret createRequire, eval/new Function)", () => {
    expect(walk.opaque.map(({ file, load }) => `${rel(file)}:${load.line}: ${load.form}: ${load.code}`)).toEqual([]);
  });

  it("grafen er ikke tom (testen er ikke vakuøs): manifest, validator, vakt og gjeld er med, og hver fil er faktisk skannet", () => {
    for (const f of ["src/manifest.ts", "src/validate.ts", "src/guard.ts", "src/debt.ts", "src/health-state.ts", "src/manifests/github.ts"]) expect(graph, f).toContain(f);
    expect(graph.length).toBeGreaterThanOrEqual(10);
    expect(walk.specs.length).toBeGreaterThanOrEqual(graph.length - 1); // hver fil unntatt inngangen er nådd via minst én spesifikator
  });

  it("testing-inngangen når kittet, harnessen og klokken, og de når ikke tilbake til hovedbarrelen (src/index.ts)", () => {
    const t = [...importGraph(join(SRC, "testing.ts"))].map(rel);
    for (const f of ["src/contract/kit.ts", "src/contract/fake.ts", "src/contract/clock.ts", "src/contract/scoring.ts"]) expect(t, f).toContain(f);
    expect(t).not.toContain("src/index.ts");
  });
});

describe("grafvandreren følger hver importform og melder det den ikke kan avgjøre (selvtest på en konstruert filtre)", () => {
  const dir = mkdtempSync(join(tmpdir(), "connector-sdk-walk-"));
  afterAll(() => { rmSync(dir, { recursive: true, force: true }); });
  const write = (name: string, code: string): string => {
    const file = join(dir, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, code);
    return file;
  };
  const leaf = (name: string): string => write(name, "export const leaf = 1;\n");
  const names = (walk: ImportWalk): string[] => [...walk.files].map((f) => relative(dir, f).split(sep).join("/")).sort();

  it("hver literal form fører til målfilen: import, import type, side-effekt, export *, export { } from, import(), require(), import x = require(), createRequire()(), mal-literal, uten filendelse og mappe-index", () => {
    leaf("t/a.ts"); leaf("t/b.ts"); leaf("t/c.ts"); leaf("t/d.ts"); leaf("t/e.ts"); leaf("t/f.ts"); leaf("t/g.ts"); leaf("t/h.ts"); leaf("t/i.ts"); leaf("t/j.ts"); leaf("t/k/index.ts");
    const entry = write("entry.ts", [
      'import { leaf } from "./t/a.ts";', 'import type { X } from "./t/b.ts";', 'import "./t/c.ts";', 'export * from "./t/d.ts";', 'export { leaf as other } from "./t/e.ts";',
      'const lazy = () => import("./t/f.ts");', 'const eager = require("./t/g.ts");', 'import h = require("./t/h.ts");', 'const made = createRequire(import.meta.url)("./t/i.ts");',
      "const tpl = () => import(`./t/j.ts`);", 'import "./t/k";', "void [leaf, lazy, eager, h, made, tpl];"
    ].join("\n"));
    const walk = walkImports(entry);
    expect(names(walk)).toEqual(["entry.ts", "t/a.ts", "t/b.ts", "t/c.ts", "t/d.ts", "t/e.ts", "t/f.ts", "t/g.ts", "t/h.ts", "t/i.ts", "t/j.ts", "t/k/index.ts"]);
    expect(walk.unresolved).toEqual([]);
    expect(walk.opaque).toEqual([]);
  });

  it("flere nivåer følges (en fil nådd via en annen), og en syklus gir ingen uendelig løkke", () => {
    write("deep/a.ts", 'import "./b.ts";\n');
    write("deep/b.ts", 'export * from "./c.ts";\n');
    write("deep/c.ts", 'import "./a.ts";\nimport "./d.ts";\n');
    leaf("deep/d.ts");
    expect(names(walkImports(join(dir, "deep", "a.ts")))).toEqual(["deep/a.ts", "deep/b.ts", "deep/c.ts", "deep/d.ts"]);
  });

  it("en `../`-spesifikator følges også (opp i treet fra filen som importerer), ikke bare `./`", () => {
    leaf("up/target.ts");
    const walk = walkImports(write("up/sub/entry.ts", 'import "../target.ts";\n'));
    expect(names(walk)).toEqual(["up/sub/entry.ts", "up/target.ts"]);
    expect(walk.unresolved).toEqual([]);
  });

  it("en relativ spesifikator uten fil er `unresolved` (ikke hoppet over), og pakkespesifikatorer følges ikke men står i `specs`", () => {
    const entry = write("odd.ts", 'import "./missing.ts";\nimport "node:fs";\nimport "@jarvis/connector-sdk/testing";\n');
    const walk = walkImports(entry);
    expect(walk.unresolved.map((u) => u.spec)).toEqual(["./missing.ts"]);
    expect(walk.specs.map((s) => s.spec).sort()).toEqual(["./missing.ts", "@jarvis/connector-sdk/testing", "node:fs"]);
    expect(names(walk)).toEqual(["odd.ts"]);
    expect(reachesSdkTesting("@jarvis/connector-sdk/testing", entry)).toBe(true);
  });

  it("uavgjørbare innlastinger i en fil som nås meldes (beregnet spesifikator, alias, lagret createRequire, eval, new Function), også to nivåer ned", () => {
    const forms: Array<[string, string, OpaqueForm]> = [
      ["computed", 'export const f = () => import(("./contract/" + "kit") + ".ts");', "computed_specifier"],
      ["alias", "export const r = require;", "require_alias"],
      ["stored", 'import { createRequire as make } from "node:module";\nexport const m = make;', "stored_require_factory"],
      ["evaluated", 'export const e = () => eval("1");', "dynamic_code"],
      ["constructed", 'export const c = () => new Function("return 1");', "dynamic_code"]
    ];
    for (const [name, code, form] of forms) {
      write(`op/${name}.ts`, code);
      const entry = write(`op/${name}-entry.ts`, `import "./${name}.ts";\n`);
      const walk = walkImports(entry);
      expect(walk.opaque.map((o) => o.load.form), name).toContain(form);
      expect(names(walk), name).toContain(`op/${name}.ts`);
    }
  });
});

describe("pakkens exports-kart", () => {
  const pkg = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")) as { exports: Record<string, string> };

  it("har nøyaktig «.» -> src/index.ts og «./testing» -> src/testing.ts, og filene finnes", () => {
    expect(pkg.exports).toEqual({ ".": "./src/index.ts", "./testing": "./src/testing.ts" });
    for (const target of Object.values(pkg.exports)) expect(existsSync(join(PKG, target)), target).toBe(true);
  });

  it("hovedbarrelen re-eksporterer ikke testing eller contract (kildeskanning av export-linjene)", () => {
    const index = readFileSync(join(SRC, "index.ts"), "utf8");
    const exportLines = index.split("\n").filter((l) => /^\s*export\b/.test(l));
    expect(exportLines.filter((l) => /testing|contract/.test(l))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Review N7: INGEN produksjonskilde importerer `@jarvis/connector-sdk/testing`. Før var det bare prosa; en regex-test over import-grafen (over) dekker pakkens EGEN graf, ikke de andre pakkene.
// ---------------------------------------------------------------------------------------------------------------------

/**
 * WP-I2a (vakt 3c): former for modulinnlasting som statisk analyse IKKE kan avgjøre. En beregnet spesifikator kan peke hvor som helst (også til test-inngangen), og et alias for `require`, et lagret `createRequire`-resultat,
 * `eval` og `new Function` skjuler selve innlastingen - også når de brukes som VERDI (`const e = eval`, `Reflect.construct(Function, ...)`), hentes med en literal nøkkel (`obj["require"]`, `globalThis["eval"]`), hentes fra det globale objektet
 * (`globalThis.Function`/`globalThis.eval`, også `global.`/`window.`/`self.`: kall, `new` eller verdi), eller når `module.require` brukes som verdi.
 * Før var slike former ikke-funn (de passerte skanningen stille); nå er de funn som må begrunnes en for en (`REVIEWED_OPAQUE_LOADS`).
 */
export type OpaqueForm = "computed_specifier" | "require_alias" | "stored_require_factory" | "dynamic_code";

/** Ett uavgjørbart funn: linje, form og kallteksten (blanke normalisert, klippet). */
export interface OpaqueLoad {
  readonly line: number;
  readonly form: OpaqueForm;
  readonly code: string;
}

export interface ModuleScan {
  /** Literale spesifikatorer: det en statisk analyse kan sjekke. */
  readonly literal: string[];
  /** Innlastinger parseren ser men ikke kan avgjøre hva peker på. */
  readonly opaque: OpaqueLoad[];
}

/** En identifikator i en deklarasjonsposisjon (`const require = ...`, parameter, felt- eller metodenavn): navnet, ikke en bruk av verdien. */
const isDeclaredName = (id: ts.Identifier): boolean => {
  const p = id.parent;
  return (ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p) || ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p) || ts.isClassDeclaration(p)
    || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p) || ts.isPropertySignature(p) || ts.isMethodDeclaration(p) || ts.isMethodSignature(p) || ts.isEnumMember(p)) && p.name === id;
};

/** Uttrykket uten parenteser og type-pynt (`(globalThis as any)`, `globalThis!`). */
const bare = (e: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isSatisfiesExpression(e) || ts.isTypeAssertionExpression(e) ? bare(e.expression) : e);
const GLOBAL_OBJECTS: readonly string[] = ["globalThis", "global", "window", "self"];
const isNamed = (e: ts.Expression, names: readonly string[]): boolean => { const inner = bare(e); return ts.isIdentifier(inner) && names.includes(inner.text); };
/** `globalThis.eval`/`globalThis.Function` (også `global.`/`window.`/`self.`): det globale `eval`/`Function` hentet som medlem. */
const isGlobalDynamicMember = (e: ts.Expression): boolean => ts.isPropertyAccessExpression(e) && (e.name.text === "eval" || e.name.text === "Function") && isNamed(e.expression, GLOBAL_OBJECTS);
/** Medlemmet brukt som annet enn det som kalles eller `new`-es (de har egne grener). */
const isUsedAsValue = (e: ts.Expression): boolean => !((ts.isCallExpression(e.parent) || ts.isNewExpression(e.parent)) && e.parent.expression === e);

/** `createRequire(...)` eller `x.createRequire(...)`. */
const isCreateRequireCall = (n: ts.Node): n is ts.CallExpression =>
  ts.isCallExpression(n) && ((ts.isIdentifier(n.expression) && n.expression.text === "createRequire") || (ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "createRequire"));

/** `eval` eller `Function` brukt som VERDI (alias `const e = eval`, `(0, eval)(c)`, `Reflect.construct(Function, ...)`, `{ eval }`) - ikke som kall eller `new` (egne grener), deklarert navn, medlem (`signals.eval` er data) eller type (`f: Function`, `typeof eval`). */
const isDynamicCodeValue = (id: ts.Identifier): boolean => {
  const p = id.parent;
  if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression === id) return false;
  if (ts.isPropertyAccessExpression(p) && p.name === id) return false;
  if (ts.isTypeReferenceNode(p) || ts.isTypeQueryNode(p)) return false;
  return !isDeclaredName(id);
};

/** Alle modulreferanser en kildefil har, funnet med TypeScript-parseren (ikke regex). Literale: `import`, `export ... from`, `import x = require()`, `import()`, `require()`, `require.resolve()`, `createRequire(...)()`, `import.meta.resolve()`, `import("x").T`. Uavgjørbare: se `OpaqueForm`. */
export function scanModuleReferences(fileName: string, text: string): ModuleScan {
  const kind = /\.(tsx|jsx)$/.test(fileName) ? ts.ScriptKind.TSX : /\.(js|mjs|cjs)$/.test(fileName) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind);
  const literal: string[] = [];
  const opaque: OpaqueLoad[] = [];
  const isLiteral = (n: ts.Node | undefined): n is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral => n !== undefined && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n));
  const note = (n: ts.Node, form: OpaqueForm): void => {
    opaque.push({ line: source.getLineAndCharacterOfPosition(n.getStart(source)).line + 1, form, code: n.getText(source).replace(/\s+/g, " ").slice(0, 200) });
  };
  /** Første argument til et require-lignende kall: literal = sjekkbar, alt annet (variabel, mal med innsetting, sammenslåing, spread, manglende) = uavgjørbart. */
  const specifier = (arg: ts.Node | undefined, whole: ts.Node): void => {
    if (isLiteral(arg)) literal.push(arg.text);
    else note(whole, "computed_specifier");
  };
  /** `require` brukt som VERDI (alias: `const r = require`, `load(require)`, `{ require }`) - ikke som kall, medlemsoppslag eller deklarert navn. */
  const isRequireValue = (id: ts.Identifier): boolean => {
    const p = id.parent;
    if (ts.isCallExpression(p) && p.expression === id) return false;
    if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === id) return false;
    if (ts.isPropertyAccessExpression(p) && p.name === id) return false;
    return !isDeclaredName(id);
  };
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
      if (isLiteral(n.moduleSpecifier)) literal.push(n.moduleSpecifier.text);
    } else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) specifier(n.moduleReference.expression, n);
    else if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument)) {
      if (isLiteral(n.argument.literal)) literal.push(n.argument.literal.text);
    } else if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const isRequireLike =
        callee.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(callee) && callee.text === "require")
        || (ts.isPropertyAccessExpression(callee) && ((ts.isIdentifier(callee.expression) && callee.expression.text === "require") || ts.isMetaProperty(callee.expression) || callee.name.text === "require"))
        || isCreateRequireCall(callee);
      if (isRequireLike) specifier(n.arguments[0], n);
      if ((ts.isIdentifier(callee) && (callee.text === "eval" || callee.text === "Function")) || (ts.isPropertyAccessExpression(callee) && callee.name.text === "eval") || isGlobalDynamicMember(callee)) note(n, "dynamic_code");
      if (isCreateRequireCall(n)) {
        // `createRequire(...)("x")` leses som et require-kall; `const require = createRequire(...)` gir et kall som leses ved navn. Alt annet (lagret under et annet navn, sendt videre) skjuler kallene.
        const outer = n.parent;
        const calledAtOnce = ts.isCallExpression(outer) && outer.expression === n;
        const namedRequire = ts.isVariableDeclaration(outer) && outer.initializer === n && ts.isIdentifier(outer.name) && outer.name.text === "require";
        if (!calledAtOnce && !namedRequire) note(n, "stored_require_factory");
      }
    } else if (ts.isNewExpression(n) && ((ts.isIdentifier(n.expression) && n.expression.text === "Function") || isGlobalDynamicMember(n.expression))) note(n, "dynamic_code");
    else if (ts.isPropertyAccessExpression(n) && isUsedAsValue(n) && isGlobalDynamicMember(n)) note(n.parent, "dynamic_code");
    else if (ts.isPropertyAccessExpression(n) && isUsedAsValue(n) && n.name.text === "require" && isNamed(n.expression, ["module"])) note(n.parent, "require_alias");
    else if (ts.isIdentifier(n)) {
      if (n.text === "require" && isRequireValue(n)) note(n.parent, "require_alias");
      else if (n.text === "createRequire" && !(ts.isCallExpression(n.parent) && n.parent.expression === n) && !(ts.isImportSpecifier(n.parent) && n.parent.propertyName === undefined) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !isDeclaredName(n)) note(n.parent, "stored_require_factory");
      else if ((n.text === "eval" || n.text === "Function") && isDynamicCodeValue(n)) note(n.parent, "dynamic_code");
    } else if (ts.isElementAccessExpression(n) && isLiteral(n.argumentExpression)) {
      // `obj["require"]`, `obj["createRequire"]`, `globalThis["eval"]`: samme verdier som over, hentet med en literal nøkkel (en beregnet nøkkel er en kjent grense).
      const key = n.argumentExpression.text;
      if (key === "require") note(n, "require_alias");
      else if (key === "createRequire") note(n, "stored_require_factory");
      else if (key === "eval" || key === "Function") note(n, "dynamic_code");
    }
    ts.forEachChild(n, visit);
  };
  visit(source);
  return { literal, opaque };
}

/** Alle literale modulspesifikatorer en kildefil refererer (det en statisk analyse kan sjekke). */
export function moduleSpecifiers(fileName: string, text: string): string[] {
  return scanModuleReferences(fileName, text).literal;
}

/** Alle modulinnlastinger i kildefilen som statisk analyse ikke kan avgjøre (vakt 3c). */
export function opaqueModuleLoads(fileName: string, text: string): OpaqueLoad[] {
  return scanModuleReferences(fileName, text).opaque;
}

/**
 * Gjennomgåtte, lovlige beregnede innlastinger i produksjonskilder. Skanningen (WP-I2a) av alle produksjonskilder fant nøyaktig to: begge laster en lokal drifts-/oppsettsmodul (`.mjs`) via fil-URL fra en KONSTANT sti
 * (repo-rot + faste segmenter eller en sti-konstant), aldri fra en pakkespesifikator, og ingen av stiene peker inn i connector-sdk. Nøkkelen er den EKSAKTE kallteksten (ikke filnavnet): en endret tekst er et nytt funn, en kopi
 * i en annen fil gir to forekomster (feiler), og en foreldet oppføring (koden er borte) feiler også. En ny oppføring er en bevisst, begrunnet endring av denne listen.
 */
export const REVIEWED_OPAQUE_LOADS: ReadonlyArray<{ readonly form: OpaqueForm; readonly code: string; readonly reason: string }> = [
  { form: "computed_specifier", code: "import(pathToFileURL(join(REPO_ROOT, \"ops\", \"acceptance\", \"record-evidence.mjs\")).href)", reason: "lokal evidens-modul (ops/acceptance) via fil-URL fra repo-rot + faste segmenter; ingen pakkespesifikator" },
  { form: "computed_specifier", code: "import(pathToFileURL(SERVICE_ENV_PATH).href)", reason: "lokal oppsettsmodul (infra/local) via fil-URL fra en sti-konstant; ingen pakkespesifikator" }
];

/** Revisjon av uavgjørbare funn mot den gjennomgåtte listen: ikke-gjennomgåtte funn, og oppføringer som ikke forekommer NØYAKTIG én gang (foreldet eller kopiert). Tom liste = OK. */
export function auditOpaqueLoads(found: ReadonlyArray<{ readonly where: string; readonly load: OpaqueLoad }>, reviewed: typeof REVIEWED_OPAQUE_LOADS = REVIEWED_OPAQUE_LOADS): string[] {
  const matches = (load: OpaqueLoad, r: (typeof REVIEWED_OPAQUE_LOADS)[number]): boolean => r.form === load.form && r.code === load.code;
  const problems: string[] = [];
  for (const f of found) if (!reviewed.some((r) => matches(f.load, r))) problems.push(`${f.where}: ${f.load.form}: ${f.load.code}`);
  for (const r of reviewed) {
    const n = found.filter((f) => matches(f.load, r)).length;
    if (n !== 1) problems.push(`gjennomgått oppføring forekommer ${n} ganger (må være nøyaktig 1): ${r.code}`);
  }
  return problems;
}

/** Er spesifikatoren (fra `fromFile`) en vei til SDK-ets test-/harness-kode? Pakkens eneste lovlige produksjonsinngang er `@jarvis/connector-sdk` (hovedinngangen); ALT under den (`/testing` er den eneste som finnes) og alle relative stier inn i `src/testing`, `src/contract/`, `test/` eller `scripts/` er brudd. */
export function reachesSdkTesting(spec: string, fromFile: string): boolean {
  if (spec === "@jarvis/connector-sdk") return false;
  if (spec.startsWith("@jarvis/connector-sdk/")) return true;
  if (!spec.startsWith(".") && !spec.startsWith("/")) return false;
  const target = resolve(dirname(fromFile), spec).split(sep).join("/");
  const sdk = PKG.split(sep).join("/");
  return target.startsWith(`${sdk}/`) && /^\/(src\/(testing|contract)|test|scripts)(\/|\.|$)/.test(target.slice(sdk.length));
}

/** Produksjonskilder: `src/`-mappen i hver pakke under apps, modules (unntatt connector-sdk selv) og packages, uten tester (filer med `.test.` eller `.spec.` i navnet), `node_modules` og `dist`. */
function productionSources(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === "node_modules" || e.name === "dist") continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(e.name) && !/\.(test|spec)\./.test(e.name)) out.push(full);
    }
  };
  for (const group of ["apps", "modules", "packages"]) {
    const base = join(ROOT, group);
    if (!existsSync(base)) continue;
    for (const pkg of readdirSync(base, { withFileTypes: true })) {
      if (!pkg.isDirectory() || join(base, pkg.name) === PKG) continue;
      const src = join(base, pkg.name, "src");
      if (existsSync(src)) walk(src);
    }
  }
  return out;
}

describe("review N7: ingen produksjonskilde importerer @jarvis/connector-sdk/testing (harnessen med FAKE_DEFECTS hører ikke hjemme i en produksjonsmodulgraf)", () => {
  const files = productionSources();

  it("skanningen er ikke vakuøs (mange kilder i apps/modules/packages, connector-sdk selv holdt utenfor) og ingen kilde refererer test-inngangen - uansett import-form", () => {
    expect(files.length).toBeGreaterThan(300);
    expect(files.some((f) => f.startsWith(`${PKG}${sep}`))).toBe(false);
    expect(files.some((f) => f.includes(`${sep}apps${sep}api${sep}src${sep}`))).toBe(true);
    const offenders: string[] = [];
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      if (!text.includes("connector-sdk")) continue; // hver relevant spesifikator inneholder «connector-sdk»; parseren kjøres bare der det er noe å finne
      for (const spec of moduleSpecifiers(f, text)) if (reachesSdkTesting(spec, f)) offenders.push(`${relative(ROOT, f)}: ${spec}`);
    }
    expect(offenders).toEqual([]);
  });

  it("detektoren fanger hver import-form (selvtest: import, import type, side-effekt-import, export * / { } / type from, import(), require(), import x = require(), import(\"x\").T, mal-literal, createRequire, require.resolve, import.meta.resolve, flerlinjers med kommentarer, relativ dypimport)", () => {
    const T = "@jarvis/connector-sdk/testing";
    const from = join(ROOT, "apps", "api", "src", "x.ts");
    const hits = (code: string, file = from): string[] => moduleSpecifiers(file, code).filter((s) => reachesSdkTesting(s, file));
    const forms: Array<[string, string]> = [
      ["import", `import { runConnectorContract } from "${T}";`], ["import type", `import type { FakeDefect } from "${T}";`], ["side-effekt", `import "${T}";`],
      ["export *", `export * from "${T}";`], ["export { }", `export { createFakeConnector } from "${T}";`], ["export type", `export type { FakeDefect } from '${T}';`],
      ["import()", `const m = await import("${T}");`], ["require()", `const m = require("${T}");`], ["import x = require()", `import m = require("${T}");`],
      ["import type-node", `type D = import("${T}").FakeDefect;`], ["mal-literal", `const m = await import(\`${T}\`);`], ["createRequire", `createRequire(import.meta.url)("${T}");`],
      ["require.resolve", `require.resolve("${T}");`], ["import.meta.resolve", `import.meta.resolve("${T}");`], ["module.require", `module.require("${T}");`],
      ["flerlinjers", `import {\n  // kommentar\n  a,\n  b /* mer */,\n} from\n  "${T}";`],
      ["relativ dypimport", `import { runConnectorContract } from "../../../modules/connector-sdk/src/testing.ts";`], ["relativ dypimport contract", `import { x } from "../../../modules/connector-sdk/src/contract/kit.ts";`]
    ];
    for (const [label, code] of forms) expect(hits(code).length, label).toBeGreaterThan(0);
    expect(hits(`const m = require("${T}");`, join(ROOT, "apps", "api", "src", "y.cjs")).length, "cjs").toBeGreaterThan(0);
    expect(hits(`import { x } from "${T}"; export const C = () => <div />;`, join(ROOT, "apps", "web", "src", "z.tsx")).length, "tsx").toBeGreaterThan(0);
    // ...og flagger IKKE det som er lovlig eller ikke en import:
    const fine: Array<[string, string]> = [
      ["hovedinngangen", `import { validateConnectorManifest } from "@jarvis/connector-sdk";`], ["kommentar", `// import "${T}";\n/* import x from "${T}" */`],
      ["vanlig streng", `const s = "${T}"; console.log(\`${T}\`);`], ["annen pakkes /testing", `import { x } from "@jarvis/core/testing";`],
      ["relativ til hovedbarrelen", `import { x } from "../../../modules/connector-sdk/src/index.ts";`]
    ];
    for (const [label, code] of fine) expect(hits(code), label).toEqual([]);
  });

  it("en relativ sti inn i pakkens src/testing, src/contract/, test/ eller scripts/ er et brudd (selvtest), andre stier i pakken er det ikke", () => {
    const from = join(ROOT, "apps", "api", "src", "x.ts");
    const into = (sub: string): boolean => reachesSdkTesting(`../../../modules/connector-sdk/${sub}`, from);
    for (const sub of ["src/testing.ts", "src/testing", "src/contract/kit.ts", "test/real-transport/support.ts", "test", "scripts/connector-debt.ts", "scripts"]) expect(into(sub), sub).toBe(true);
    for (const sub of ["src/index.ts", "src/manifest.ts", "src/manifests/github.ts", "src/contracts-list.ts", "testing-notes.md"]) expect(into(sub), sub).toBe(false);
    // også fra en fil inne i pakken
    expect(reachesSdkTesting("../scripts/tool.ts", join(SRC, "index.ts")), "fra src/").toBe(true);
    // en sti som bare ligner (en annen pakke med en scripts/-mappe) er ikke et brudd
    expect(reachesSdkTesting("../../core/scripts/tool.ts", join(SRC, "index.ts")), "annen pakke").toBe(false);
  });

  // WP-I2a (vakt 3c): en beregnet spesifikator ble før stille godtatt («kjente grenser»). Nå er den, og aliasene som skjuler innlastingen, et FUNN som må være gjennomgått en for en.
  it("ingen produksjonskilde har en modulinnlasting statisk analyse ikke kan avgjøre (beregnet spesifikator, require-alias, lagret createRequire, eval/new Function), unntatt de to gjennomgåtte - hver forekommer nøyaktig én gang", () => {
    const found: Array<{ where: string; load: OpaqueLoad }> = [];
    for (const f of files) for (const load of opaqueModuleLoads(f, readFileSync(f, "utf8"))) found.push({ where: `${relative(ROOT, f)}:${load.line}`, load });
    expect(auditOpaqueLoads(found)).toEqual([]);
    expect(found.length).toBe(REVIEWED_OPAQUE_LOADS.length);
    expect(REVIEWED_OPAQUE_LOADS.every((r) => r.reason.length > 20)).toBe(true);
  });

  const asScan = (code: string, file = join(ROOT, "apps", "api", "src", "x.ts")): OpaqueLoad[] => opaqueModuleLoads(file, code);

  it("vakten avviser hver konstruert uavgjørbar form (beregnet mal, variabel, sammenslåing, spread, manglende argument, alias, lagret createRequire, eval, new Function, eval/Function som verdi, element-tilgang med literal nøkkel)", () => {
    const violations: Array<[string, string, OpaqueForm]> = [
      ["mal med innsetting", "await import(`@jarvis/connector-sdk/${n}`);", "computed_specifier"],
      ["variabel", "const spec = pick(); await import(spec);", "computed_specifier"],
      ["sammenslåing", 'const m = require("@jarvis/connector-sdk/" + n);', "computed_specifier"],
      ["require.resolve beregnet", "require.resolve(name);", "computed_specifier"],
      ["import.meta.resolve beregnet", "import.meta.resolve(name);", "computed_specifier"],
      ["module.require beregnet", "module.require(name);", "computed_specifier"],
      ["createRequire(...)(beregnet)", "createRequire(import.meta.url)(name);", "computed_specifier"],
      ["spread", "await import(...args);", "computed_specifier"],
      ["manglende argument", "require();", "computed_specifier"],
      ["fil-URL-import fra variabel", "await import(pathToFileURL(somePath).href);", "computed_specifier"],
      ["alias: const r = require", 'const r = require; r("x");', "require_alias"],
      ["alias: sendt videre", "load(require);", "require_alias"],
      ["alias: kortform i objekt", "const o = { require };", "require_alias"],
      ["alias: tilordning", "let r; r = require;", "require_alias"],
      ["lagret createRequire under annet navn", "const make = createRequire(import.meta.url);", "stored_require_factory"],
      ["createRequire sendt videre", "register(createRequire(import.meta.url));", "stored_require_factory"],
      ["createRequire brukt som verdi", "const f = createRequire;", "stored_require_factory"],
      ["createRequire omdøpt ved import", 'import { createRequire as cr } from "node:module";', "stored_require_factory"],
      ["eval", 'eval("1 + 1");', "dynamic_code"],
      ["globalThis.eval", 'globalThis.eval("1 + 1");', "dynamic_code"],
      ["new Function", 'const f = new Function("return 1");', "dynamic_code"],
      ["Function uten new", 'const f = Function("return 1");', "dynamic_code"],
      ["eval som verdi: alias", 'const e = eval; e("1 + 1");', "dynamic_code"],
      ["eval som verdi: kommaoperator", '(0, eval)("1 + 1");', "dynamic_code"],
      ["eval som verdi: sendt videre", "run(eval);", "dynamic_code"],
      ["eval som verdi: kortform i objekt", "const o = { eval };", "dynamic_code"],
      ["Function som verdi: alias", 'const F = Function; F("return 1")();', "dynamic_code"],
      ["Function som verdi: Reflect.construct", 'Reflect.construct(Function, ["return 1"]);', "dynamic_code"],
      ["element-tilgang: eval", 'globalThis["eval"]("1 + 1");', "dynamic_code"],
      ["element-tilgang: Function", 'globalThis["Function"]("return 1")();', "dynamic_code"],
      ["element-tilgang: mal-literal uten innsetting", 'globalThis[`eval`]("1 + 1");', "dynamic_code"],
      ["element-tilgang: require", 'module["require"]("node:fs");', "require_alias"],
      ["element-tilgang: createRequire", 'mod["createRequire"](import.meta.url)("node:fs");', "stored_require_factory"],
      ["globalThis.Function med new", 'const f = new globalThis.Function("return 1");', "dynamic_code"],
      ["globalThis.Function uten new", 'globalThis.Function("return 1")();', "dynamic_code"],
      ["globalThis.eval med new", 'new globalThis.eval("1");', "dynamic_code"],
      ["globalThis.eval som verdi: alias", 'const e = globalThis.eval; e("1");', "dynamic_code"],
      ["globalThis.Function som verdi: alias", "const F = globalThis.Function;", "dynamic_code"],
      ["globalThis.Function som verdi: sendt videre", 'Reflect.construct(globalThis.Function, ["return 1"]);', "dynamic_code"],
      ["global.eval som verdi", "run(global.eval);", "dynamic_code"],
      ["window.Function med new", 'new window.Function("return 1");', "dynamic_code"],
      ["globalThis bak en typepåstand", '(globalThis as any).Function("return 1")();', "dynamic_code"],
      ["module.require som verdi: alias", 'const r = module.require; r("x");', "require_alias"],
      ["module.require som verdi: sendt videre", "load(module.require);", "require_alias"],
      ["module.require som verdi: bundet", "const r = module.require.bind(module);", "require_alias"]
    ];
    for (const [label, code, form] of violations) {
      const forms = asScan(code).map((l) => l.form);
      expect(forms, label).toContain(form);
    }
    // Ett funn per konstruksjon: kall-, new- og verdigrenene teller aldri samme uttrykk to ganger.
    for (const code of ['eval("1");', 'Function("return 1");', 'new Function("return 1");', 'globalThis.eval("1");', 'globalThis["eval"];', 'const e = eval;', 'new globalThis.Function("1");', 'globalThis.Function("1");', "const e = globalThis.eval;", "const r = module.require;"]) expect(asScan(code), code).toHaveLength(1);
  });

  it("vakten flagger IKKE det som er analyserbart: literale spesifikatorer, `const require = createRequire(...)`, createRequire(...)(literal), og navn som bare ligner (require som felt/parameter/metode, evaluate, Function som type, eval som datafelt)", () => {
    const fine: Array<[string, string]> = [
      ["literal import()", 'await import("node:fs");'], ["literal mal uten innsetting", "await import(`node:fs`);"], ["literal require", 'const m = require("node:fs");'],
      ["require.resolve literal", 'require.resolve("node:fs");'], ["import.meta.resolve literal", 'import.meta.resolve("node:fs");'], ["createRequire(...)(literal)", 'createRequire(import.meta.url)("node:fs");'],
      ["const require = createRequire", 'import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\nrequire("node:fs");'],
      ["member.createRequire kalt med en gang", 'Module.createRequire(import.meta.url)("node:fs");'],
      ["require som feltnavn", "const o = { require: 1 }; o.require;"], ["require som parameternavn (deklarasjon)", "function f(require: number) { return 1; }"],
      ["require som metodenavn", "class A { require() { return 1; } }"], ["require.cache (medlemsoppslag)", "const c = require.cache;"],
      ["createRequire som egen funksjon (deklarasjon, ikke bruk)", "function createRequire(x: number) { return x; }"], ["createRequire som feltnavn", "const o = { createRequire: 1 };"],
      ["createRequire som parameternavn", "function f(createRequire: number) { return 1; }"], ["createRequire som metodenavn", "class B { createRequire() { return 1; } }"],
      ["evaluate er ikke eval", "evaluate(x); const evalResult = 1;"], ["Function som type", "const f: Function = () => 1; type G = Function;"], ["import type", 'import type { X } from "node:fs";'],
      ["export uten kilde", "export { a };\nexport const b = 1;"], ["import.meta.url (ikke et kall)", "const u = import.meta.url;"],
      ["eval som datafelt (medlem, ikke det globale eval)", "const o = { eval: 1 }; o.eval; signals.eval = 2;"],
      ["eval og Function i typeposisjon", "type A = typeof eval; type B = typeof Function; const f: Function = () => 1;"],
      ["element-tilgang med andre literaler og tall", 'const v = o["evaluate"] + o["requires"] + o["create"] + arr[0];'],
      ["andre globalThis-medlemmer", 'const f = globalThis.fetch; globalThis.setTimeout(() => 1, 0); new globalThis.URL("https://a.invalid");'],
      ["Function og require som medlem på andre objekter", "const F = factory.Function; const r = app.require; handlers.require;"],
      ["module.require kalt med literal", 'module.require("node:fs");'], ["module.exports (ikke require)", "module.exports = { a: 1 };"]
    ];
    for (const [label, code] of fine) expect(asScan(code), label).toEqual([]);
  });

  it("revisjonen mot den gjennomgåtte listen: en endret tekst, en annen form og en kopi gir funn, og en foreldet oppføring feiler (selvtest på konstruerte funn)", () => {
    const [a, b] = REVIEWED_OPAQUE_LOADS as readonly [(typeof REVIEWED_OPAQUE_LOADS)[number], (typeof REVIEWED_OPAQUE_LOADS)[number]];
    const at = (where: string, form: OpaqueForm, code: string): { where: string; load: OpaqueLoad } => ({ where, load: { line: 1, form, code } });
    const clean = [at("a.ts:1", a.form, a.code), at("b.ts:1", b.form, b.code)];
    expect(auditOpaqueLoads(clean)).toEqual([]);
    expect(auditOpaqueLoads([...clean, at("c.ts:3", "computed_specifier", "import(spec)")]).length, "nytt funn").toBe(1);
    expect(auditOpaqueLoads([clean[0]!, at("b.ts:1", b.form, `${b.code} `)]).length, "endret tekst: nytt funn + foreldet oppføring").toBe(2);
    expect(auditOpaqueLoads([...clean, at("kopi.ts:9", a.form, a.code)]).length, "kopi i en annen fil").toBe(1);
    expect(auditOpaqueLoads([clean[0]!]).length, "foreldet oppføring (koden er borte)").toBe(1);
    expect(auditOpaqueLoads([clean[0]!, at("b.ts:1", "dynamic_code", b.code)]).length, "samme tekst, annen form").toBe(2);
  });

  it("kjente grenser (ærlig): det statisk analyse fortsatt ikke ser - en beregnet nøkkel (`globalThis[...]` med et sammensatt navn), `process.binding`, `vm`, barnprosesser - dekkes ikke; vakten er en regresjonssperre, ikke et sandkassebevis", () => {
    expect(asScan("const e = globalThis['ev' + 'al']; e('1');")).toEqual([]);
    // Et alias av selve det globale objektet ser vi heller ikke (`g.eval(...)` som KALL fanges av navnet, `g.Function` som verdi ikke):
    expect(asScan("const g = globalThis; const F = g.Function;")).toEqual([]);
    // Et alias av et allerede flagget uttrykk er flagget ved opphavet (verdien `Function`), ikke ved hvert senere kall:
    expect(asScan("const F = Function; const f = new F('return 1');").map((l) => l.code)).toEqual(["F = Function"]);
  });
});

/** Type-låsen over (`@ts-expect-error`) trenger en bruk for at lint ikke skal klage på en ubrukt import. */
export type HarnessTypeNotInMain = ContractAdapter;
