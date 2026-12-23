import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import ts from "typescript";
import { isAuthorityKey } from "../src/authority-keys.ts";

/**
 * Analysatorer for vakttestene (K10). ALLE er REN funksjoner over kildetekst (`analyze*(code)`) saa hver vakt kan faa en POSITIV KONTROLL: en syntetisk forbudt variant som MAA felles, og en
 * syntetisk ren variant som ikke skal felles (MCE0-laerdommen: en vakt uten positiv kontroll kan vaere stille tom). Vaktene selv kjoerer analysatorene over de faktiske filene.
 * Ekte AST (TypeScript-kompilatoren fra rotens devDependencies - ingen ny avhengighet): kommentarer og strenger gir aldri falske treff, og formatering kan ikke skjule noe.
 */

/** Alle kildefilendelser en modul kan lastes fra: `.ts/.mts/.cts/.js/.mjs/.cjs` (ikke deklarasjonsfiler). */
export const CODE_FILE = /\.(?:c|m)?[jt]s$/;

export const parseText = (code: string, name = "synthetic.ts"): ts.SourceFile => ts.createSourceFile(name, code, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);

function visit(node: ts.Node, fn: (n: ts.Node) => void): void {
  fn(node);
  ts.forEachChild(node, (c) => visit(c, fn));
}

const lineOf = (sf: ts.SourceFile, node: ts.Node): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

/** Fil-system: alle filer under `dir` som matcher moensteret (sortert), uten `node_modules`/`dist`/`.git`/`.claude` og uten deklarasjonsfiler. */
export function listFiles(dir: string, pattern: RegExp, skip: ReadonlySet<string> = new Set(["node_modules", "dist", ".git", ".claude"])): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    if (skip.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listFiles(full, pattern, skip));
    else if (pattern.test(entry) && !/\.d\.(?:c|m)?ts$/.test(entry)) out.push(full);
  }
  return out.sort();
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------- moduler (importer)

export interface ModuleRef {
  specifier: string | null;
  kind: "import" | "export" | "dynamic" | "require" | "import_equals";
  names: string[];
  typeOnly: boolean;
  line: number;
}

/** ALLE modulreferanser, ogsaa `import(<uttrykk>)` og `require(<uttrykk>)` med ikke-literal argument (`specifier: null`). */
export function moduleRefs(code: string): ModuleRef[] {
  const sf = parseText(code);
  const out: ModuleRef[] = [];
  visit(sf, (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const names: string[] = [];
      const clause = node.importClause;
      if (clause?.name !== undefined) names.push("default");
      const bindings = clause?.namedBindings;
      if (bindings !== undefined) {
        if (ts.isNamespaceImport(bindings)) names.push("*");
        else for (const el of bindings.elements) names.push((el.propertyName ?? el.name).text);
      }
      out.push({ specifier: node.moduleSpecifier.text, kind: "import", names, typeOnly: clause?.isTypeOnly === true, line: lineOf(sf, node) });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
      const names: string[] = [];
      const clause = node.exportClause;
      if (clause === undefined || ts.isNamespaceExport(clause)) names.push("*");
      else for (const el of clause.elements) names.push((el.propertyName ?? el.name).text);
      out.push({ specifier: node.moduleSpecifier.text, kind: "export", names, typeOnly: node.isTypeOnly, line: lineOf(sf, node) });
    } else if (ts.isCallExpression(node)) {
      const isImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
      if (isImport || isRequire) {
        const arg = node.arguments[0];
        const literal = arg !== undefined && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg));
        out.push({ specifier: literal ? arg.text : null, kind: isImport ? "dynamic" : "require", names: ["*"], typeOnly: false, line: lineOf(sf, node) });
      }
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const e = node.moduleReference.expression;
      out.push({ specifier: ts.isStringLiteral(e) ? e.text : null, kind: "import_equals", names: ["*"], typeOnly: false, line: lineOf(sf, node) });
    }
  });
  return out;
}

/** Relativ = begynner med `./` eller `../`. En ABSOLUTT sti (`/abs/x`) er ALDRI relativ: den maa staa paa listen over tillatte eksterne moduler (og gjoer det aldri). */
export const isRelativeSpecifier = (specifier: string): boolean => specifier.startsWith("./") || specifier.startsWith("../");

/** Lander en importoers spesifikasjon (bar `@jarvis/expertise`, relativ eller absolutt sti) i `modules/expertise`? Sammenligner mot den opploeste stien (uavhengig av store/smaa bokstaver). */
export function targetsExpertise(importerFile: string, specifier: string, pkgDir: string): boolean {
  if (specifier === "@jarvis/expertise" || specifier.startsWith("@jarvis/expertise/")) return true;
  if (!specifier.startsWith(".") && !specifier.startsWith("/")) return false;
  const target = resolve(dirname(importerFile), specifier).toLowerCase();
  const pkg = pkgDir.toLowerCase();
  return target === pkg || target.startsWith(pkg + sep);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------- renhet (ingen I/O)

/** Navn som aldri skal forekomme som identifikator i pakkens kildekode (klokke, tilfeldighet, miljoe, nettverk, filsystem, timere, prosesser, dynamisk kode, globalt objekt). */
export const FORBIDDEN_IDENTIFIERS: ReadonlySet<string> = new Set([
  "process", "globalThis", "global", "self", "window", "document", "navigator", "fetch", "setTimeout", "setInterval", "setImmediate", "clearTimeout", "clearInterval", "clearImmediate",
  "queueMicrotask", "eval", "require", "module", "exports", "__dirname", "__filename", "XMLHttpRequest", "WebSocket", "EventSource", "Worker", "SharedWorker", "Atomics", "SharedArrayBuffer",
  "Function", "performance", "console", "Buffer", "crypto",
  // `Intl.DateTimeFormat(...).format()` uten argument er klokken (A-D6/H02); resten av Intl gir ingen verdi i en ren pakke.
  "Intl"
]);

const isPropertyNamePosition = (n: ts.Identifier): boolean => {
  const p = n.parent;
  if (ts.isPropertyAccessExpression(p) && p.name === n) return true;
  if ((ts.isPropertyAssignment(p) || ts.isPropertySignature(p) || ts.isMethodSignature(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isGetAccessor(p) || ts.isSetAccessor(p) || ts.isEnumMember(p)) && p.name === n) return true;
  if (ts.isBindingElement(p) && p.propertyName === n) return true;
  if (ts.isQualifiedName(p) && p.right === n) return true;
  if (ts.isImportSpecifier(p) || ts.isExportSpecifier(p)) return true;
  return false;
};

/**
 * Funn mot «ren pakke»: forbudte globaler som identifikator (ogsaa som alias/destrukturering/element-tilgang: `globalThis.fetch`, `const {env} = process`, `process["env"]`), `import()` og `import.meta`,
 * `Date` kun som `new Date(x)` MED minst ett vanlig argument (ikke `new Date(...[])`), `Date.parse/UTC`, `instanceof Date` og som type (aldri `Date()`, `new Date()`, `Date.now`, `Date["now"]`, alias eller
 * destrukturering), `Math` kun som `Math.<ikke random>` (aldri alias, destrukturering eller `Math["random"]`), `Intl` (klokke via `Intl.DateTimeFormat().format()`), og `.constructor`-tilgang
 * (`(function () {}).constructor("kode")` er `Function(...)` uten at navnet forekommer). Dette er en snubletraad over kildeteksten, ikke en sandkasse: en noekkel bygget ved kjoering (`o[k]`) fanges ikke.
 */
export function analyzePurity(code: string): string[] {
  const sf = parseText(code);
  const out: string[] = [];
  const add = (node: ts.Node, what: string): void => void out.push(`${lineOf(sf, node)}: ${what}`);
  visit(sf, (node) => {
    if (ts.isIdentifier(node) && !isPropertyNamePosition(node)) {
      const name = node.text;
      if (FORBIDDEN_IDENTIFIERS.has(name)) add(node, `forbudt global: ${name}`);
      if (name === "Date") {
        const p = node.parent;
        const typeUse = ts.isTypeReferenceNode(p) || ts.isExpressionWithTypeArguments(p);
        const instanceOf = ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword && p.right === node;
        const parsed = ts.isPropertyAccessExpression(p) && p.expression === node && (p.name.text === "parse" || p.name.text === "UTC");
        // Minst ett VANLIG argument (A-D6/H03: `new Date(...[])` har ett «argument» i syntaksen, men null verdier og er `new Date()` = klokken).
        const constructedWithArgs = ts.isNewExpression(p) && p.expression === node && (p.arguments ?? []).some((a) => !ts.isSpreadElement(a));
        if (!typeUse && !instanceOf && !parsed && !constructedWithArgs) add(node, "Date brukt som annet enn new Date(x)/Date.parse/Date.UTC/instanceof/type (klokke eller alias)");
      }
      if (name === "Math") {
        const p = node.parent;
        const ok = ts.isPropertyAccessExpression(p) && p.expression === node && p.name.text !== "random";
        if (!ok) add(node, "Math brukt som annet enn Math.<ikke random> (tilfeldighet, alias eller element-tilgang)");
      }
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) add(node, "dynamisk import()");
    if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) add(node, "import.meta");
    // `(function () {}).constructor("kode")()` er `Function("kode")()` uten at navnet `Function` forekommer (A-D6/H01): hver tilgang til `.constructor` (punkt, hakeparentes med literal, valgfri kjede,
    // destrukturering) er et funn. En klassekonstruktoer (`constructor(...) {}`) og en objektliteral med egenskapen er deklarasjoner, ikke tilgang.
    if (ts.isPropertyAccessExpression(node) && node.name.text === "constructor") add(node, "tilgang til .constructor (naar Function/AsyncFunction: dynamisk kode)");
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === "constructor") add(node, 'tilgang til ["constructor"] (naar Function/AsyncFunction: dynamisk kode)');
    if (ts.isBindingElement(node)) {
      const key = node.propertyName ?? node.name;
      const keyText = ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : ts.isComputedPropertyName(key) && ts.isStringLiteralLike(key.expression) ? key.expression.text : null;
      if (keyText === "constructor") add(node, "destrukturering av constructor (naar Function/AsyncFunction: dynamisk kode)");
    }
  });
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------- skjema (K1)

/** zod-medlemmer som aldri skal brukes i pakkens skjemaer (hullstoppere, svekkende eller ukontrollerte former). */
const FORBIDDEN_Z_MEMBERS: ReadonlySet<string> = new Set(["any", "unknown", "record", "map", "set", "function", "custom", "lazy", "promise", "instanceof", "nan"]);
const FORBIDDEN_Z_METHODS: ReadonlySet<string> = new Set(["passthrough", "strip", "catchall", "nonstrict", "loose", "deepPartial", "partial", "extend", "merge", "augment", "setKey"]);

interface ZodNames {
  namespaces: Set<string>;
  functions: Map<string, string>;
}

function zodNames(sf: ts.SourceFile): ZodNames {
  const namespaces = new Set<string>();
  const functions = new Map<string, string>();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier) || stmt.moduleSpecifier.text !== "zod") continue;
    const clause = stmt.importClause;
    if (clause === undefined) continue;
    if (clause.name !== undefined) namespaces.add(clause.name.text);
    const b = clause.namedBindings;
    if (b === undefined) continue;
    if (ts.isNamespaceImport(b)) namespaces.add(b.name.text);
    else {
      for (const el of b.elements) {
        const imported = (el.propertyName ?? el.name).text;
        if (imported === "z") namespaces.add(el.name.text);
        else functions.set(el.name.text, imported);
      }
    }
  }
  return { namespaces, functions };
}

/** Navnet paa en egenskap/medlem i en deklarasjon (objektliteral, interface, typeliteral, klasse, enum, destrukturering), ogsaa som beregnet noekkel `["navn"]`. */
function declaredName(node: ts.Node): { name: string; at: ts.Node } | null {
  let nameNode: ts.PropertyName | undefined;
  if (ts.isPropertyAssignment(node) || ts.isPropertySignature(node) || ts.isMethodSignature(node) || ts.isMethodDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isGetAccessor(node) || ts.isSetAccessor(node) || ts.isEnumMember(node)) nameNode = node.name;
  else if (ts.isShorthandPropertyAssignment(node)) return { name: node.name.text, at: node };
  else if (ts.isBindingElement(node) && node.propertyName !== undefined) nameNode = node.propertyName;
  if (nameNode === undefined) return null;
  if (ts.isIdentifier(nameNode) || ts.isStringLiteralLike(nameNode)) return { name: nameNode.text, at: node };
  if (ts.isComputedPropertyName(nameNode) && ts.isStringLiteralLike(nameNode.expression)) return { name: nameNode.expression.text, at: node };
  return null;
}

/**
 * Benigne navn som ser ut som en autoritetsnoekkel men ikke er det (eksplisitt, med begrunnelse, PER FIL): `policy` staar KUN i
 *  - `freshness.ts`: resultatet av bruks-policyen (`FreshnessAssessment.policy`), og
 *  - `eval-gate.ts`: `EvalGateOptions.policy`, en overstyring som kun kan STRAMME standardpolicyen (`strengthenPolicy`), aldri svekke den.
 * En `policy`-noekkel i et annet skjema (manifest, katalograd, pakke, ...) er en policy-overstyring og felles (A-D6/H13: allowlisten gjaldt tidligere ALLE filer).
 */
export const AUTHORITY_NAME_ALLOWLIST: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["freshness.ts", new Set(["policy"])],
  ["eval-gate.ts", new Set(["policy"])]
]);

/**
 * K1 / X57 / N08: i HVER kildefil som definerer zod-skjema skal (1) hvert `z.object(...)` vaere `.strict()` (ogsaa via alias: `import { z as zod }`, `import * as zz`, `import { object }`), (2) ingen
 * hullstopper (`z.record/any/unknown/custom/lazy...`) eller svekkende metode (`.passthrough/.strip/.catchall/.extend/.merge/.partial ...`) brukes, og (3) ingen egenskap i en objektliteral, et interface
 * eller en typeliteral er en autoritetsnoekkel (`tools_granted`, `budget`, `credentials`, `authority`, `policy_override` ... normalisert: `toolsGranted`, `tools-granted` og beregnet `["tools_granted"]` er det samme).
 * `schemas` i resultatet er antall `z.object`-kall som ble vurdert (for positiv kontroll mot en tom vakt).
 */
export function analyzeSchemas(code: string, file = ""): { findings: string[]; schemas: number; names: number } {
  const sf = parseText(code);
  // Allowlisten gjelder kun fila med noyaktig dette filnavnet (ikke `not-freshness.ts`, `freshness.ts.bak` eller en undermappe med samme navn paa mappenivaa).
  const allowedNames = AUTHORITY_NAME_ALLOWLIST.get(basename(file)) ?? new Set<string>();
  const { namespaces, functions } = zodNames(sf);
  const findings: string[] = [];
  let schemas = 0;
  let names = 0;
  const isZodMember = (n: ts.Node): string | null => {
    if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && namespaces.has(n.expression.text)) return n.name.text;
    if (ts.isElementAccessExpression(n) && ts.isIdentifier(n.expression) && namespaces.has(n.expression.text) && ts.isStringLiteralLike(n.argumentExpression)) return n.argumentExpression.text;
    return null;
  };
  const definesSchemas = namespaces.size > 0 || functions.size > 0;
  /** Metodekjeden som folger et kall (`z.array(x).min(1).max(5)` gir [min, max]). */
  const chainOf = (call: ts.CallExpression): string[] => {
    const names: string[] = [];
    let cur: ts.Node = call;
    for (;;) {
      const access: ts.Node = cur.parent;
      if (!ts.isPropertyAccessExpression(access) || access.expression !== cur || !ts.isCallExpression(access.parent) || access.parent.expression !== access) break;
      names.push(access.name.text);
      cur = access.parent;
    }
    return names;
  };
  visit(sf, (node) => {
    if (ts.isCallExpression(node)) {
      const member = isZodMember(node.expression);
      const fn = ts.isIdentifier(node.expression) ? functions.get(node.expression.text) : undefined;
      const calls = member ?? fn ?? null;
      if (calls === "object") {
        schemas += 1;
        const access = node.parent;
        const strict = ts.isPropertyAccessExpression(access) && access.expression === node && access.name.text === "strict" && ts.isCallExpression(access.parent) && access.parent.expression === access;
        if (!strict) findings.push(`${lineOf(sf, node)}: z.object uten .strict()`);
      }
      if (calls === "array" && !chainOf(node).some((m) => m === "max" || m === "length")) findings.push(`${lineOf(sf, node)}: z.array uten .max()/.length() (ubegrenset liste)`);
      if (calls === "string" && !chainOf(node).some((m) => ["max", "length", "regex", "refine", "datetime"].includes(m))) findings.push(`${lineOf(sf, node)}: z.string uten lengdegrense/moenster (ubegrenset tekst)`);
      if (member === null && ts.isPropertyAccessExpression(node.expression) && FORBIDDEN_Z_METHODS.has(node.expression.name.text)) findings.push(`${lineOf(sf, node)}: .${node.expression.name.text}()`);
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const member = isZodMember(node);
      if (member !== null && FORBIDDEN_Z_MEMBERS.has(member)) findings.push(`${lineOf(sf, node)}: z.${member}`);
    }
    if (ts.isIdentifier(node) && functions.has(node.text) && FORBIDDEN_Z_MEMBERS.has(functions.get(node.text)!) && !isPropertyNamePosition(node) && !ts.isImportSpecifier(node.parent)) findings.push(`${lineOf(sf, node)}: ${functions.get(node.text)} (importert fra zod)`);
    const d = declaredName(node);
    if (d !== null && definesSchemas) {
      names += 1;
      if (isAuthorityKey(d.name) && !allowedNames.has(d.name)) findings.push(`${lineOf(sf, d.at)}: autoritetsnoekkel ${d.name}`);
    }
  });
  return { findings, schemas, names };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------- eksporterte navn (D-396/K10e)

/** Navn paa alt en fil eksporterer paa toppnivaa (funksjon, klasse, variabel, type, enum, `export default`, `export { a as b }`). */
export function exportedNamesOf(code: string): string[] {
  const sf = parseText(code);
  const out: string[] = [];
  const has = (node: ts.Node, flag: ts.ModifierFlags): boolean => (ts.getCombinedModifierFlags(node as ts.Declaration) & flag) !== 0;
  for (const stmt of sf.statements) {
    const exported = has(stmt, ts.ModifierFlags.Export);
    if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && exported) {
      out.push(stmt.name?.text ?? (has(stmt, ts.ModifierFlags.Default) ? "default" : ""));
    } else if (ts.isVariableStatement(stmt) && exported) {
      for (const d of stmt.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) out.push(d.name.text);
      }
    } else if ((ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt) || ts.isEnumDeclaration(stmt)) && exported) {
      out.push(stmt.name.text);
    } else if (ts.isExportDeclaration(stmt) && stmt.exportClause !== undefined && ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) out.push(el.name.text);
    } else if (ts.isExportDeclaration(stmt) && stmt.exportClause !== undefined && ts.isNamespaceExport(stmt.exportClause)) {
      // `export * as NS from "..."` (A-D6/H04): et navngitt eksport som ogsaa maa kunne felles mot testdobler (D-396).
      out.push(stmt.exportClause.name.text);
    } else if (ts.isExportAssignment(stmt)) {
      out.push("default");
    }
  }
  return out.filter((n) => n !== "");
}

/** D-396: ingen eksporterte testdobler (`Fake*`, `Scripted*`, `InMemory*`, `Mock*`, `ProcessLocal*`) i produksjonskoden, uansett art (klasse, konstant, funksjon) og uansett hvor i navnet. */
export const TEST_DOUBLE_NAME = /(?:fake|scripted|inmemory|mock|processlocal)/i;

export const analyzeExportedNames = (code: string): string[] => exportedNamesOf(code).filter((n) => TEST_DOUBLE_NAME.test(n));

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------- SQL (K10b)

/**
 * Tabellene (og visningene) planen kap. 19 navngir for ekspertlaget. Enhver ANNEN `expert*`-tabell maa vurderes bevisst.
 * `expert_version_transitions` (EX-0b, migrasjon 190, LB3) er den ENE bevisste tilleggstabellen: versjonstilstanden er aldri en kolonne, den utledes av en hash-kjedet, kun-tillegg overgangslogg per (tenant, ekspert). Det er kunnskapsendringsregisteret
 * (PCF-4-05) og den eneste kilden til `registered/published/recalled/freshness_checked`. Den har ingen ACL-, credential- eller identitetsmodell (kun tenant og en opak aktoerreferanse); vakten for parallell identitetsmodell gjelder den uendret.
 */
export const PLANNED_EXPERT_TABLES: ReadonlySet<string> = new Set([
  "experts", "expert_versions", "expert_claims", "expert_sources", "expert_evals", "expert_jobs", "expert_job_costs", "expert_recall_events", "expert_usage_events", "expert_version_transitions"
]);

const ACL_TOKENS: ReadonlySet<string> = new Set(["acl", "acls", "grant", "grants", "credential", "credentials", "secret", "secrets", "role", "roles", "permission", "permissions"]);
const EXPERT_TOKENS: ReadonlySet<string> = new Set(["expert", "experts", "expertise", "pack", "packs", "ex"]);
const PARALLEL_MODEL_WORD = /(?:^|_)(?:acl|acls|credential|credentials|secret|secrets|identity|identities|principal|principals|role|roles|member|members|membership|memberships|permission|permissions|grant|grants|policy|policies|session|sessions|token|tokens|apikey|apikeys|key|keys|vault|tenant|tenants|org|orgs|organization|organizations)(?:_|$)/;

const stripSqlComments = (sql: string): string => sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");

/** Navnet `sqlRelations` gir naar tabell-/visningsnavnet ikke star som tekst i SQL-en (format-plassholder `%I`/`%s`/`%L` eller sammenkjedning): navnet kan ikke vurderes, og er alltid et funn (A-D6/H08). */
export const DYNAMIC_RELATION = "<dynamisk>";

/**
 * Slaar sammen strengliteraler som er satt sammen med `||` (ogsaa med kommentar eller linjeskift mellom) eller delt over linjeskift (standard-SQL), saa en kommando som er delt midt i et ord (`'CRE' || 'ATE TABLE ...'`) leses som EN tekst (A-E3).
 * Enkle og dollar-siterte literaler. Et navn eller en kommando satt sammen av variabler eller funksjonskall (`concat(...)`, `format(...)` med navn som argument) kan fortsatt ikke vurderes statisk: kun den delen som ender rett etter TABLE/INTO felles som `DYNAMIC_RELATION`.
 */
export function joinSqlLiterals(sql: string): string {
  let text = sql;
  for (let round = 0; round < 32; round += 1) {
    const next = text
      .replace(/'\s*\|\|\s*(?:[eE])?'/g, "")
      .replace(/'\s*\n\s*'/g, "")
      .replace(/(\$[A-Za-z0-9_]*\$)\s*\|\|\s*\$[A-Za-z0-9_]*\$/g, "");
    if (next === text) break;
    text = next;
  }
  return text;
}

/**
 * Alle tabell-/visningsnavn en SQL-tekst oppretter eller gir nytt navn (ogsaa inne i dynamisk SQL: strenger og DO-blokker skannes som tekst, og strengliteraler satt sammen med `||` slaas sammen foerst).
 * Dekker `CREATE [GLOBAL|LOCAL] [TEMP|UNLOGGED|FOREIGN|MATERIALIZED|RECURSIVE] TABLE|VIEW`, `ALTER [FOREIGN] TABLE|[MATERIALIZED] VIEW ... RENAME TO` og `SELECT ... INTO [TEMP|UNLOGGED] [TABLE] navn` (A-E3).
 */
export function sqlRelations(sql: string): string[] {
  const text = joinSqlLiterals(stripSqlComments(sql));
  const out: string[] = [];
  // Skjemaprefiks med valgfritt mellomrom rundt punktum (`public . expert_acl`; A-D6/H05).
  const ident = `(?:"?[a-z_][a-z0-9_]*"?\\s*\\.\\s*)?"?([a-z_][a-z0-9_]*)"?`;
  const schemaPrefix = `(?:"?[a-z_][a-z0-9_]*"?\\s*\\.\\s*)?`;
  // Modifikatorene mellom CREATE og TABLE/VIEW i vilkaarlig rekkefoelge og antall (`GLOBAL TEMPORARY`, `FOREIGN`, `OR REPLACE RECURSIVE`; A-E3).
  const create = "\\bCREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:(?:GLOBAL|LOCAL|UNLOGGED|TEMP(?:ORARY)?|MATERIALIZED|FOREIGN|RECURSIVE)\\s+)*(?:TABLE|VIEW)\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?";
  for (const m of text.matchAll(new RegExp(`${create}${ident}`, "gi"))) out.push(m[1]!.toLowerCase());
  // Navnet staar IKKE som tekst: `format('CREATE TABLE %I', ...)` (plassholder) eller `'CREATE TABLE ' || navn` (strengen slutter rett etter TABLE).
  const dynamicName = `${schemaPrefix}(?:%(?:\\d+\\$)?[IsL]|')`;
  if (new RegExp(`${create}${dynamicName}`, "i").test(text)) out.push(DYNAMIC_RELATION);
  for (const m of text.matchAll(new RegExp(`\\bALTER\\s+(?:FOREIGN\\s+TABLE|MATERIALIZED\\s+VIEW|TABLE|VIEW)\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?${ident}\\s+RENAME\\s+TO\\s+${ident}`, "gi"))) out.push(m[2]!.toLowerCase());
  // `SELECT ... INTO [TEMP|UNLOGGED] [TABLE] navn` oppretter en tabell. `INSERT INTO` og `MERGE INTO` oppretter ingenting, og `INTO STRICT` er alltid en PL/pgSQL-variabel. Uten TABLE-ordet kan `INTO navn` inne i en PL/pgSQL-kropp ogsaa vaere en
  // variabel: kun et navn vakten uansett ville felt som tabellnavn gir et funn (et variabelnavn som ser ut som en ekspert-/ACL-tabell maa gis et annet navn).
  const into = "(?<!\\b(?:INSERT|MERGE)\\s+)\\bINTO\\s+(?!STRICT\\b)(?:(?:GLOBAL|LOCAL)\\s+)?(?:(?:TEMP(?:ORARY)?|UNLOGGED)\\s+)?(?:TABLE\\s+)?";
  for (const m of text.matchAll(new RegExp(`\\bSELECT\\b[^;]*?${into}${ident}`, "gi"))) out.push(m[1]!.toLowerCase());
  if (new RegExp(`\\bSELECT\\b[^;]*?${into}${dynamicName}`, "i").test(text)) out.push(DYNAMIC_RELATION);
  return [...new Set(out)];
}

/**
 * Funn for et tabellnavn: (1) en `expert*`-tabell som ikke er planlagt, (2) en `expert*`-tabell som ser ut som en ACL-/credential-/identitetsmodell, (3) HVILKET SOM HELST navn som har et ekspert-/pakke-/`ex`-ord
 * sammen med et acl/grant/credential/secret/role/permission-ord (`ex_pack_grants`, `pack_acl_entries`, `credential_pool_expert`), (4) en ekspert-/empire-tabell med parallell identitetsmodell
 * (`empire_sessions` er den eneste tillatte: MC-E2 sitt grant-register, ikke EX).
 */
export function analyzeTableName(name: string): string[] {
  const out: string[] = [];
  if (name === DYNAMIC_RELATION) return ["dynamisk tabell-/visningsnavn (format-plassholder eller sammenkjedning) kan ikke vurderes"];
  const tokens = name.split("_").filter((t) => t !== "");
  if (/^expert/.test(name)) {
    if (!PLANNED_EXPERT_TABLES.has(name)) out.push(`expert-tabell som ikke er planlagt: ${name}`);
    if (PARALLEL_MODEL_WORD.test(name.replace(/^expert(?:s|ise)?_?/, ""))) out.push(`expert-tabell med parallell ACL-/identitetsmodell: ${name}`);
  }
  if (tokens.some((t) => EXPERT_TOKENS.has(t)) && tokens.some((t) => ACL_TOKENS.has(t))) out.push(`ekspert-/pakketabell med ACL-/credential-ord: ${name}`);
  if (/(?:^|_)(?:expert|experts|expertise|empire)(?:_|$)/.test(name) && PARALLEL_MODEL_WORD.test(name.replace(/^(?:expert|experts|expertise|empire)_?/, "")) && name !== "empire_sessions") out.push(`ekspert-/empire-tabell med parallell identitetsmodell: ${name}`);
  return [...new Set(out)];
}

export const analyzeSql = (sql: string): string[] => sqlRelations(sql).flatMap((name) => analyzeTableName(name).map((f) => `${name}: ${f}`));

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------- pakkeoppsett

/** Tillatte oppfoeringer i pakkeroten: kun manifest, tsconfig, kilde, tester og installerte avhengigheter. Alt annet (en `.mjs`, en `lib/`, en `README`) er et funn: ingen kode utenfor `src/`. */
export const ALLOWED_PACKAGE_ROOT: ReadonlySet<string> = new Set(["package.json", "tsconfig.json", "src", "test", "node_modules"]);

export function analyzePackageLayout(root: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(root)) if (!ALLOWED_PACKAGE_ROOT.has(entry)) out.push(`uventet oppfoering i pakkeroten: ${entry}`);
  const src = join(root, "src");
  if (existsSync(src)) for (const f of listFiles(src, /./)) if (!/\.ts$/.test(f)) out.push(`src inneholder en annen filtype enn .ts: ${f.slice(root.length + 1)}`);
  return out;
}

/** Hjelper for vakter som leser tekst: les en fil. */
export const read = (file: string): string => readFileSync(file, "utf8");

/** Strengliteraler (ikke kommentarer) i en kildetekst. */
export function stringLiteralsOfText(code: string): string[] {
  const out: string[] = [];
  visit(parseText(code), (n) => {
    if (ts.isStringLiteralLike(n)) out.push(n.text);
  });
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------- importer (K10a/c)

/** Kjente leverandor-SDK-er/-klienter (CLAUDE.md regel 3: ingen modul importerer leverandor-SDK direkte). */
export const VENDOR_SDK: readonly RegExp[] = [
  /^openai(\/|$)/, /^@openai\//, /^@anthropic-ai\//, /^anthropic(\/|$)/, /^@google\/(genai|generative-ai)/, /^@google-cloud\//, /^google-auth-library/, /^googleapis(\/|$)/, /^@aws-sdk\//, /^aws-sdk/,
  /^@azure\//, /^ollama(\/|$)/, /^cohere-ai/, /^@mistralai\//, /^mistralai/, /^langchain(\/|$)/, /^@langchain\//, /^llamaindex/, /^@llamaindex\//, /^ai(\/|$)/, /^@ai-sdk\//, /^groq-sdk/,
  /^replicate(\/|$)/, /^together-ai/, /^@huggingface\//, /^@pinecone-database\//, /^@supabase\//, /^supabase(\/|$)/, /^firebase/, /^stripe(\/|$)/, /^@stripe\//, /^twilio(\/|$)/, /^@slack\//,
  /^@notionhq\//, /^@octokit\//, /^octokit(\/|$)/, /^pg(\/|$)/, /^embedded-postgres/, /^@temporalio\//, /^bullmq/, /^inngest/
];

/** Pakker en ren ekspertise-pakke aldri skal importere direkte (skrivende policy-/runtime-API, DB, orkestrering). */
export const FORBIDDEN_JARVIS: readonly string[] = [
  "@jarvis/policy", "@jarvis/tool-gateway", "@jarvis/core", "@jarvis/owner-controls", "@jarvis/executive", "@jarvis/tasks", "@jarvis/model-gateway", "@jarvis/provider-adapters",
  "@jarvis/memory", "@jarvis/knowledge", "@jarvis/business", "@jarvis/watchdog", "@jarvis/erasure", "@jarvis/conversation-graph"
];

/** Tillatte ikke-relative moduler i pakkens kilde: lukket liste. */
export const ALLOWED_EXTERNAL: ReadonlySet<string> = new Set(["zod", "@jarvis/contracts", "@jarvis/self-modification", "node:crypto"]);

/** Hvor en kildefil ligger og hvilken mappe en relativ import maa holde seg innenfor (for pakkens produksjonskode: `modules/expertise/src`). */
export interface ImportLocation {
  file: string;
  root: string;
}

/** Lander den relative importen innenfor `at.root` (loest med `path.resolve`, uavhengig av store/smaa bokstaver) og uten aa gaa gjennom en `node_modules`-mappe? (A-D6/H06/H07) */
function staysInside(at: ImportLocation, specifier: string): boolean {
  if (/(?:^|[\\/])node_modules(?:[\\/]|$)/.test(specifier)) return false;
  const target = resolve(dirname(at.file), specifier).toLowerCase();
  const root = resolve(at.root).toLowerCase();
  return !/[\\/]node_modules[\\/]/.test(target) && (target === root || target.startsWith(root + sep));
}

/**
 * Funn for importer i en kildefil i pakken: dynamisk `import()`/`require()` (ogsaa med literal; med uttrykk eller mal-streng gis det eget funn), ekstern modul utenfor den lukkede listen (en ABSOLUTT sti er ekstern),
 * kjent leverandor-SDK, og forbudt `@jarvis/*`-pakke (ogsaa `import type`/`export *`/`require`). Med `at` (filsti + rotmappe) maa hver RELATIV import ogsaa lande innenfor rotmappen (`../../tool-gateway/src/index.ts`
 * eller `../../../node_modules/openai/...` er ellers «relative» og slapp gjennom; A-D6/H06/H07).
 */
export function analyzeImports(code: string, allowed: ReadonlySet<string> = ALLOWED_EXTERNAL, at?: ImportLocation): string[] {
  const out: string[] = [];
  for (const r of moduleRefs(code)) {
    const where = `${r.line}: ${r.kind} ${r.specifier ?? "<uttrykk>"}`;
    if (r.kind === "dynamic" || r.kind === "require") out.push(`${where} (dynamisk import()/require() er forbudt)`);
    if (r.specifier === null) {
      if (r.kind !== "dynamic" && r.kind !== "require") out.push(`${where} (ikke-literal modulspesifikasjon)`);
      continue;
    }
    if (!isRelativeSpecifier(r.specifier) && !allowed.has(r.specifier)) out.push(`${where} (utenfor den lukkede listen)`);
    if (at !== undefined && isRelativeSpecifier(r.specifier) && !staysInside(at, r.specifier)) out.push(`${where} (relativ sti utenfor pakkens kilde eller gjennom node_modules)`);
    if (VENDOR_SDK.some((re) => re.test(r.specifier!))) out.push(`${where} (leverandor-SDK)`);
    if (FORBIDDEN_JARVIS.includes(r.specifier) || (r.specifier.startsWith("@jarvis/") && !["@jarvis/contracts", "@jarvis/self-modification"].includes(r.specifier))) out.push(`${where} (forbudt @jarvis-pakke)`);
  }
  return out;
}
