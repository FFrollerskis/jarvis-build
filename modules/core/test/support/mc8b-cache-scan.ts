import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";
import { ROOT, sourceFilesUnder } from "./mc8b-retrieval-scan.ts";

/**
 * WP-MC8b (DA4): AST-skanner bak cache-registeret. Finner hver PROSESS-/MODULLOKAL lagring som muteres i produksjonskoden (`src/` i `modules/*`, `apps/*` og `packages/*`):
 *  - klasse-felt og modulvariabler initialisert med `new Map/WeakMap/Set/WeakSet(...)`, `{}` eller en `*Cache`/`*LRU`-klasse,
 *  - `this.felt = new Map(...)` tildelt i konstruktør eller metode,
 * og for hver lagring NØKKELUTTRYKKENE til alle skrivinger (`.set(`/`.add(`), løst ett ledd: en lokal `const key = ...` (eller en `this.metode(...)` på samme klasse) byttes ut med uttrykkets tekst, slik at
 * kontrollen kan se om nøkkelen faktisk bærer org/person. Konstante oppslagstabeller (aldri skrevet etter opprettelse) er ikke cacher og tas ikke med.
 *
 * Begrensning (dokumentert i runbooken): lagringer som kun lever i en lukning (`const cache = new Map()` inne i en fabrikkfunksjon) og enkelt-plass-minner (`let cached: X`) skannes ikke; de er en snubletråd for
 * en senere, bredere kontroll. Skanneren er ren (ingen skriving, ingen nettverk).
 */
export interface CacheStore {
  /** `fil::Eier.navn` (`Eier` er klassen eller `<module>`). */
  id: string;
  file: string;
  line: number;
  owner: string;
  name: string;
  /** `Map`, `WeakMap`, `Set`, `WeakSet`, `{}` eller navnet på en cache-klasse. */
  kind: string;
  /** Nøkkeluttrykk til hver skriving, løst ett ledd (se over). */
  writes: string[];
}

const STORE_CONSTRUCTORS = /^(Map|WeakMap|Set|WeakSet)$/;
const CACHE_CLASS = /(Cache|LRU)$/;
const WRITE_METHODS = new Set(["set", "add"]);
const MUTATING_METHODS = new Set(["set", "add", "delete", "clear"]);

/**
 * Test-harness-pakker er IKKE produksjonskode og skannes ikke: `modules/system` (SYS1a) holder prosessminne i testprosessene, er `private`, ingen annen pakke avhenger av den, og ingen produksjonskode importerer eller starter den
 * (imagene kopierer `modules/` men installerer ikke dens devDependencies, jf. d423). Skanneromfanget er dermed innsnevret med denne ene, pinnede pakken.
 * EKSAKT liste, pinnet av `mc8b-cache-register.test.ts` (en ny pakke her er en synlig, bevisst endring; testen krever også `private` og at ingen annen workspace-pakke avhenger av den).
 */
export const TEST_ONLY_PACKAGES: readonly string[] = ["modules/system"];

/** Alle produksjonsmapper som skannes: `src` under hver pakke i `modules`, `apps` og `packages`, unntatt de pinnede test-harness-pakkene (`TEST_ONLY_PACKAGES`). */
export function productionSourceRoots(): string[] {
  const roots: string[] = [];
  for (const base of ["modules", "apps", "packages"]) {
    const dir = join(ROOT, base);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).sort()) {
      if (TEST_ONLY_PACKAGES.includes(`${base}/${name}`)) continue;
      const src = join(dir, name, "src");
      if (existsSync(src) && statSync(src).isDirectory()) roots.push(relative(ROOT, src).split(sep).join("/"));
    }
  }
  return roots;
}

function strip(expression: ts.Expression | undefined): ts.Expression | undefined {
  let current = expression;
  while (current !== undefined && (ts.isAsExpression(current) || ts.isParenthesizedExpression(current) || ts.isNonNullExpression(current) || ts.isSatisfiesExpression(current))) current = current.expression;
  return current;
}

/** Hva slags lagring et initialiseringsuttrykk lager (eller `undefined`). */
function storeKind(initializer: ts.Expression | undefined): string | undefined {
  const expression = strip(initializer);
  if (expression === undefined) return undefined;
  if (ts.isNewExpression(expression) && ts.isIdentifier(expression.expression)) {
    const name = expression.expression.text;
    if (STORE_CONSTRUCTORS.test(name) || CACHE_CLASS.test(name)) return name;
  }
  if (ts.isObjectLiteralExpression(expression) && expression.properties.length === 0) return "{}";
  return undefined;
}

function receiverName(expression: ts.Expression): string | undefined {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (ts.isNonNullExpression(expression)) return receiverName(expression.expression);
  return undefined;
}

function isFunctionLike(node: ts.Node): node is ts.FunctionLikeDeclaration {
  return ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isConstructorDeclaration(node) || ts.isGetAccessor(node) || ts.isSetAccessor(node);
}

/** Tekst som forklarer hva et nøkkeluttrykk er: selve uttrykket pluss initialiseringen til en lokal variabel og kroppen til en `this.metode(...)` på samme klasse. */
function resolveKey(argument: ts.Expression, source: ts.SourceFile): string {
  const parts: string[] = [argument.getText(source)];
  const expression = strip(argument) ?? argument;
  if (ts.isIdentifier(expression)) {
    let scope: ts.Node | undefined = argument.parent;
    while (scope !== undefined && !isFunctionLike(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
    if (scope !== undefined) {
      const visit = (node: ts.Node): void => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === expression.text && node.initializer !== undefined && node.getStart(source) < argument.getStart(source)) {
          parts.push(node.initializer.getText(source));
        }
        ts.forEachChild(node, visit);
      };
      visit(scope);
    }
  }
  if (ts.isCallExpression(expression) && ts.isPropertyAccessExpression(expression.expression) && expression.expression.expression.kind === ts.SyntaxKind.ThisKeyword) {
    const wanted = expression.expression.name.text;
    let owner: ts.Node | undefined = argument.parent;
    while (owner !== undefined && !ts.isClassDeclaration(owner) && !ts.isClassExpression(owner)) owner = owner.parent;
    if (owner !== undefined) {
      for (const member of (owner as ts.ClassLikeDeclaration).members) {
        if (ts.isMethodDeclaration(member) && member.name.getText(source) === wanted && member.body !== undefined) parts.push(member.body.getText(source));
      }
    }
  }
  return parts.join(" ::: ");
}

interface Declared {
  owner: string;
  name: string;
  kind: string;
  line: number;
}

/** Skanner én fil (sti relativt til repo-roten). `text` er valgfri (selvtester mater en mutert kilde). */
export function scanCacheStoresInSource(rel: string, text?: string): CacheStore[] {
  const content = text ?? readFileSync(join(ROOT, rel), "utf8");
  const source = ts.createSourceFile(rel, content, ts.ScriptTarget.Latest, true);
  const declared: Declared[] = [];
  const seen = new Set<string>();
  const add = (owner: string, name: string, kind: string, node: ts.Node): void => {
    const key = `${owner}.${name}`;
    if (seen.has(key)) return;
    seen.add(key);
    declared.push({ owner, name, kind, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 });
  };

  const visit = (node: ts.Node, owner: string): void => {
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const className = node.name?.text ?? "<anonymous>";
      for (const member of node.members) {
        if (ts.isPropertyDeclaration(member)) {
          const kind = storeKind(member.initializer);
          if (kind !== undefined) add(className, member.name.getText(source), kind, member);
        }
      }
      ts.forEachChild(node, (child) => visit(child, className));
      return;
    }
    if (ts.isVariableStatement(node) && ts.isSourceFile(node.parent)) {
      for (const declaration of node.declarationList.declarations) {
        const kind = storeKind(declaration.initializer);
        if (kind !== undefined && ts.isIdentifier(declaration.name)) add("<module>", declaration.name.text, kind, declaration);
      }
    }
    // `this.felt = new Map()` tildelt i konstruktør eller metode (feltet er deklarert uten initialisering)
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left) && node.left.expression.kind === ts.SyntaxKind.ThisKeyword && owner !== "<module>") {
      const kind = storeKind(node.right);
      if (kind !== undefined) add(owner, node.left.name.text, kind, node);
    }
    ts.forEachChild(node, (child) => visit(child, owner));
  };
  visit(source, "<module>");

  const writes = new Map<string, string[]>();
  const mutated = new Set<string>();
  for (const d of declared) writes.set(d.name, []);
  const collect = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const target = receiverName(node.expression.expression);
      const method = node.expression.name.text;
      if (target !== undefined && writes.has(target) && MUTATING_METHODS.has(method)) {
        mutated.add(target);
        const first = node.arguments[0];
        if (WRITE_METHODS.has(method) && first !== undefined) writes.get(target)?.push(resolveKey(first, source));
      }
    }
    // `felt[nøkkel] = verdi` for `{}`-lagringer
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isElementAccessExpression(node.left)) {
      const target = receiverName(node.left.expression);
      if (target !== undefined && writes.has(target)) {
        mutated.add(target);
        writes.get(target)?.push(resolveKey(node.left.argumentExpression, source));
      }
    }
    ts.forEachChild(node, collect);
  };
  collect(source);

  return declared
    .filter((d) => mutated.has(d.name) || CACHE_CLASS.test(d.kind))
    .map((d) => ({ id: `${rel}::${d.owner}.${d.name}`, file: rel, line: d.line, owner: d.owner, name: d.name, kind: d.kind, writes: writes.get(d.name) ?? [] }));
}

/** Alle lagringer i de gitte mappene (utelatt = alle produksjonsmapper). */
export function scanCacheStores(roots: readonly string[] = productionSourceRoots()): CacheStore[] {
  const files = [...new Set(roots.flatMap((r) => sourceFilesUnder(r)))].sort();
  return files.flatMap((file) => scanCacheStoresInSource(file));
}
