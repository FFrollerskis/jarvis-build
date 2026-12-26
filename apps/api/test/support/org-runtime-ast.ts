import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/**
 * WP-MC9 del a (A3, A7): STRUKTURELLE (AST-baserte, ren I/O-fri kjerne: hver skanner tar kildeteksten) skannere bak vaktene i `wpmc9-guards.test.ts`. En tekstsøk (regex over kildefilen) ville latt kommentarer, strenger og aliaser lure vakten; AST-en ser faktiske kall og referanser.
 *
 * Skannerne er selv testet mot syntetiske kilder (omgåelser: alias, egenskapskall, rå SQL, kommentar, import), så en vakt som «består» fordi skanneren er blind, ikke kan oppstå uten at skannertestene feller det.
 * Alle stier er relative til repo-roten med `/` som skilletegn (samme på alle plattformer).
 */

export const FANOUT_FN_PATTERN = /^run\w*ForAllTenants$/;
const CATALOG_FNS: ReadonlySet<string> = new Set(["listBusinessTenantIds", "listAllTenantIds", "listAuditTenantIds"]);
/** Et KALL av en katalogfunksjon i SQL (`jarvis_list_..._tenant_..._ids(`): en omtale i en meldingstekst (uten parentes) er ikke en spørring. */
const CATALOG_SQL = /jarvis_list_[a-z_]*tenant[a-z_]*(?=\s*\()/i;

/** Hver fil parses ÉN gang selv om flere skannere leser den (produksjonskoden er ~1000 filer); en annen tekst under samme filnavn (de syntetiske kildene) parses på nytt. */
const parsed = new Map<string, { readonly text: string; readonly sf: ts.SourceFile }>();
function sourceOf(file: string, text: string): ts.SourceFile {
  const hit = parsed.get(file);
  if (hit !== undefined && hit.text === text) return hit.sf;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  parsed.set(file, { text, sf });
  return sf;
}
const lineOf = (sf: ts.SourceFile, node: ts.Node): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

function unwrap(node: ts.Node): ts.Node {
  let cur = node;
  while (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isNonNullExpression(cur) || ts.isSatisfiesExpression(cur) || ts.isAwaitExpression(cur)) cur = cur.expression;
  return cur;
}

/** Den bokstavelige strengen (også i parentes/`as`), ellers `undefined`. */
function literalOf(node: ts.Node | undefined): string | undefined {
  if (node === undefined) return undefined;
  const cur = unwrap(node);
  return ts.isStringLiteral(cur) || ts.isNoSubstitutionTemplateLiteral(cur) ? cur.text : undefined;
}

/** Navnet på en kallemottaker: `f(` gir `f`, `x.f(` og `x?.f(` gir `f`; alt annet `undefined`. */
function calleeName(call: ts.CallExpression): string | undefined {
  const callee = unwrap(call.expression);
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return undefined;
}

function containerName(node: ts.Node): string {
  for (let cur: ts.Node | undefined = node.parent; cur !== undefined; cur = cur.parent) {
    if ((ts.isFunctionDeclaration(cur) || ts.isMethodDeclaration(cur)) && cur.name !== undefined) return cur.name.getText();
    if (ts.isVariableDeclaration(cur) && cur.initializer !== undefined && (ts.isArrowFunction(cur.initializer) || ts.isFunctionExpression(cur.initializer))) return cur.name.getText();
  }
  return "<toppnivå>";
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Tenant-oppramsing: hvert sted en tenant-katalog leses, og om det skjer inne i `sweepTargets(...)`
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface TenantEnumeration {
  readonly file: string;
  readonly line: number;
  /** `listBusinessTenantIds`, `listAllTenantIds` eller navnet på SQL-funksjonen (`jarvis_list_..._tenant_ids`, kun når den KALLES i en SQL-tekst). */
  readonly symbol: string;
  /** `call` = kall, `reference` = brukt som verdi (alias, standardverdi, argument), `sql` = rå SQL-tekst som kaller katalogfunksjonen. */
  readonly kind: "call" | "reference" | "sql";
  /** Inne i argumentene til et `sweepTargets(...)`-kall: sveipets liste går da gjennom planleggeren. */
  readonly covered: boolean;
  readonly container: string;
}

function insideSweepTargets(node: ts.Node): boolean {
  let child: ts.Node = node;
  for (let cur: ts.Node | undefined = node.parent; cur !== undefined; child = cur, cur = cur.parent) {
    if (ts.isCallExpression(cur) && calleeName(cur) === "sweepTargets" && cur.arguments.some((arg) => arg === child)) return true;
  }
  return false;
}

export function scanTenantEnumerations(file: string, text: string): TenantEnumeration[] {
  const sf = sourceOf(file, text);
  const out: TenantEnumeration[] = [];
  const add = (node: ts.Node, symbol: string, kind: TenantEnumeration["kind"]): void => {
    out.push({ file, line: lineOf(sf, node), symbol, kind, covered: insideSweepTargets(node), container: containerName(node) });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && CATALOG_FNS.has(node.text)) {
      const parent = node.parent;
      const isDeclarationName = ts.isFunctionDeclaration(parent) && parent.name === node;
      const isImportOrExport = ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent);
      const isKey = (ts.isPropertyAssignment(parent) && parent.name === node) || (ts.isPropertySignature(parent) && parent.name === node) || (ts.isBindingElement(parent) && parent.propertyName === node);
      const isTypeRef = ts.isTypeReferenceNode(parent) || ts.isTypeQueryNode(parent);
      if (!isDeclarationName && !isImportOrExport && !isKey && !isTypeRef) {
        const asCallee = (ts.isCallExpression(parent) && parent.expression === node) || (ts.isPropertyAccessExpression(parent) && parent.name === node && ts.isCallExpression(parent.parent) && parent.parent.expression === parent);
        add(node, node.text, asCallee ? "call" : "reference");
      }
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      const match = CATALOG_SQL.exec(node.text);
      if (match !== null) add(node, match[0], "sql");
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Fan-out-funksjonene: `export function run*ForAllTenants` og hvilke sveipnavn de selv oppgir
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface HookCall {
  /** Det første argumentet når det er en bokstavelig streng, ellers `null` (vakten feller det: navnet må kunne leses). */
  readonly name: string | null;
  readonly line: number;
}

export interface FanoutFunction {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly sweepTargets: readonly HookCall[];
  readonly inOrgRuntime: readonly HookCall[];
}

function hookCalls(sf: ts.SourceFile, body: ts.Node, hook: string): HookCall[] {
  const calls: HookCall[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && calleeName(node) === hook) calls.push({ name: literalOf(node.arguments[0]) ?? null, line: lineOf(sf, node) });
    ts.forEachChild(node, visit);
  };
  visit(body);
  return calls;
}

export function scanFanoutFunctions(file: string, text: string): FanoutFunction[] {
  const sf = sourceOf(file, text);
  const out: FanoutFunction[] = [];
  for (const statement of sf.statements) {
    if (!ts.isFunctionDeclaration(statement) || statement.name === undefined || !FANOUT_FN_PATTERN.test(statement.name.text)) continue;
    const exported = statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) === true;
    if (!exported || statement.body === undefined) continue;
    out.push({ file, name: statement.name.text, line: lineOf(sf, statement), sweepTargets: hookCalls(sf, statement.body, "sweepTargets"), inOrgRuntime: hookCalls(sf, statement.body, "inOrgRuntime") });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Planlagte jobber: `new DailyScheduler(...)`-blokkene
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface SchedulerBlock {
  readonly file: string;
  readonly line: number;
  /** Jobbnavnet (andre argument; `defaultName` når det mangler; `<ikke-bokstavelig>` når det ikke kan leses). */
  readonly job_name: string;
  /** `run*ForAllTenants`-funksjonene blokken kaller (direkte, navnet på mottakeren). */
  readonly runs: readonly string[];
  /** Kildeteksten til hele setningen (for den indirekte koblingen). */
  readonly text: string;
}

function enclosingStatement(node: ts.Node): ts.Node {
  for (let cur: ts.Node | undefined = node.parent; cur !== undefined; cur = cur.parent) {
    if (ts.isExpressionStatement(cur) || ts.isVariableStatement(cur) || ts.isReturnStatement(cur)) return cur;
  }
  return node;
}

export function scanSchedulerBlocks(file: string, text: string, defaultName = "daily-brief"): SchedulerBlock[] {
  const sf = sourceOf(file, text);
  const out: SchedulerBlock[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "DailyScheduler") {
      const args = node.arguments ?? [];
      const job = args.length < 2 ? defaultName : literalOf(args[1]) ?? "<ikke-bokstavelig>";
      const statement = enclosingStatement(node);
      const runs: string[] = [];
      const collect = (inner: ts.Node): void => {
        if (ts.isCallExpression(inner)) {
          const name = calleeName(inner);
          if (name !== undefined && FANOUT_FN_PATTERN.test(name)) runs.push(name);
        }
        ts.forEachChild(inner, collect);
      };
      collect(statement);
      out.push({ file, line: lineOf(sf, node), job_name: job, runs, text: statement.getText(sf) });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Installasjonen: hvem som kaller `installOrgRuntime(`
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface InstallCall {
  readonly file: string;
  readonly line: number;
}

export function scanInstallCalls(file: string, text: string): InstallCall[] {
  const sf = sourceOf(file, text);
  const out: InstallCall[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && calleeName(node) === "installOrgRuntime") out.push({ file, line: lineOf(sf, node) });
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Kontekstinngangen: hver bruk av et navn (fiksrunde 1, F4: `runInOrgRuntime`)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface NamedUse {
  readonly file: string;
  readonly line: number;
  /**
   * `call` = kall (`f(`, `x.f(`, `x?.f(`, `x["f"](`, også i parentes eller med `as`), `declaration` = funksjonsdeklarasjonen, `module` = import- eller eksportspesifikasjon (navnet flyttes mellom moduler),
   * `reference` = alt annet som leser navnet (alias, argument, `.call`/`.apply`/`.bind`, kommauttrykk, objektverdi, destrukturering, elementtilgang uten kall).
   */
  readonly kind: "call" | "declaration" | "module" | "reference";
  readonly container: string;
}

/** Pakker oppover: `(f)(`, `(f as X)(` og `(f!)(` er fortsatt et kall av `f`. */
function outermostWrapper(node: ts.Node): ts.Node {
  let cur = node;
  while (cur.parent !== undefined && (ts.isParenthesizedExpression(cur.parent) || ts.isAsExpression(cur.parent) || ts.isNonNullExpression(cur.parent) || ts.isSatisfiesExpression(cur.parent))) cur = cur.parent;
  return cur;
}

/**
 * Hver bruk av identifikatoren `name` i en kilde: kall, referanse eller flytting mellom moduler. Kommentarer og tekststrenger er ikke bruk (AST ser dem ikke som identifikatorer); en NØKKEL i et objektliteral eller en typesignatur (`{ name: 1 }`) og en typereferanse er det heller ikke.
 * Skanneren er en navnebasert snublewire: en dynamisk oppslagsstreng (`core["run" + "In"]`) ser den ikke. Den feller likevel de naturlige omgåelsene (alias, `.call`, destrukturering, reeksport), så en ny inngang må velges åpent i stedet for å glippe forbi.
 */
export function scanNamedUses(file: string, text: string, name: string): NamedUse[] {
  const sf = sourceOf(file, text);
  const out: NamedUse[] = [];
  const add = (node: ts.Node, kind: NamedUse["kind"]): void => {
    out.push({ file, line: lineOf(sf, node), kind, container: containerName(node) });
  };
  const isCalled = (node: ts.Node): boolean => {
    const wrapped = outermostWrapper(node);
    return ts.isCallExpression(wrapped.parent) && wrapped.parent.expression === wrapped;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === name) {
      const parent = node.parent;
      const isKeyOrType = (ts.isPropertyAssignment(parent) && parent.name === node) || (ts.isPropertySignature(parent) && parent.name === node) || ts.isTypeReferenceNode(parent) || ts.isTypeQueryNode(parent);
      // `x.f(`: det er egenskapskallet (`x.f`) som er kalleuttrykket, ikke identifikatoren alene.
      const callee = ts.isPropertyAccessExpression(parent) && parent.name === node ? parent : node;
      if (ts.isFunctionDeclaration(parent) && parent.name === node) add(node, "declaration");
      else if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent)) add(node, "module");
      else if (!isKeyOrType) add(node, isCalled(callee) ? "call" : "reference");
    }
    if (ts.isElementAccessExpression(node) && literalOf(node.argumentExpression) === name) add(node, isCalled(node) ? "call" : "reference");
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Produksjonskoden
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

function walk(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts") && !entry.name.endsWith(".test.ts")) out.push(path);
  }
}

/** Alle produksjonsfiler (`apps/<x>/src`, `modules/<x>/src`, `packages/<x>/src`; ikke tester og ikke `scripts/`), som repo-relative stier med `/`. */
export function productionSourceFiles(): string[] {
  const files: string[] = [];
  for (const group of ["apps", "modules", "packages"]) {
    let packages: string[];
    try {
      packages = readdirSync(join(REPO_ROOT, group), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      continue;
    }
    for (const pkg of packages) {
      try {
        walk(join(REPO_ROOT, group, pkg, "src"), files);
      } catch {
        /* pakken har ingen src-mappe */
      }
    }
  }
  return files.map((f) => relative(REPO_ROOT, f).split(sep).join("/")).sort();
}

export const readRepoFile = (repoRelative: string): string => readFileSync(join(REPO_ROOT, repoRelative), "utf8");
