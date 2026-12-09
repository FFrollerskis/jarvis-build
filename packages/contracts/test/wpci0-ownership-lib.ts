import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { join, posix } from "node:path";
import ts from "typescript";
import type { ComponentShard } from "../src/program/schema.ts";

/**
 * WP-CI0 K7: verktøyene bak de negative eierskaps- og autoritetsvaktene (`wpci0-ownership-guards.test.ts`). Rene funksjoner (unntatt filuttrekket i `ciCodeFiles`/`evCapabilityFiles`): importgrafen leses med TypeScript-PARSEREN (aldri tekstsøk),
 * tabell- og kolonnenavn sjekkes mot navnelister, og `shardProblems` samler skjervreglene. Alt har selvtester; uten dem ville «ingen funn» vært sant også med en ødelagt regel.
 *
 * K7b (importgrensen) er en ALLOW-LISTE (fiks-runde 1, F4): læringskode kan bare importere `zod`, `@jarvis/contracts` (rot, kun rene typer og hjelpere), et navngitt, lukket sett fra `@jarvis/core` (`CI_ALLOWED_CORE_NAMES`), et lukket sett
 * Node-moduler uten prosess, nettverk eller filsystem (`CI_ALLOWED_NODE_BUILTINS`) og relative filer i SAMME pakke. Alt annet er et brudd (lukket feil), også pakker ingen har tenkt på ennå. Utgangs- og kjøringsflater uten import er også brudd:
 * global `fetch`, `WebSocket`, `XMLHttpRequest`, `EventSource`, `eval`, `new Function`, `createRequire` (og enhver bruk av resultatet), `process.getBuiltinModule`/`binding`/`dlopen` og indirekte `require`.
 * Vaktene gjelder ALL kode under en `ci.*`-komponent som ikke er `planned` (`built_unwired`, `dormant`, `active` ...); en planlagt komponent har ingen kodestier (PGA-skjemaet forbyr det), så den har ingenting å skanne.
 */

// ------------------------------------------------------------------ importgraf (K7b)

export type ImportKind = "static" | "type" | "side_effect" | "export" | "dynamic" | "require" | "import_equals" | "import_type" | "reference";

export interface ImportRef {
  /** Den literale spesifikatoren, eller null når den er beregnet (mal med innsetting, variabel, sammenslåing). */
  specifier: string | null;
  kind: ImportKind;
  /** Navnene som hentes (default = «default»); tom for navneromsimport og former der navnene ikke kan ses. */
  names: readonly string[];
  /** `import * as x`, `export *`, standardimport, `import()`, `require()`: navnene kan ikke kontrolleres. */
  namespace: boolean;
  line: number;
}

const scriptKindOf = (file: string): ts.ScriptKind => (/\.(?:tsx|jsx)$/.test(file) ? ts.ScriptKind.TSX : /\.(?:js|mjs|cjs)$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS);

/** Det venstre-ytterste navnet i en entitetsreferanse (`A.B.C` gir `A`). */
const leftmost = (name: ts.EntityName): string => (ts.isIdentifier(name) ? name.text : leftmost(name.left));

/**
 * Alle modulreferanser i en kildefil, funnet med TypeScript-parseren: `import`, `import type`, `import "x"`, `export ... from`, `import x = require()`, `import()`, `require()`, `require.resolve()`, `createRequire(...)()`, et kall på en variabel som
 * er satt fra `createRequire(...)`, `import.meta.resolve()`, `import("x").T` og trippel-skråstrek-direktivene (`/// <reference types="x" />`, `/// <reference path="x" />`).
 */
export function importRefs(fileName: string, text: string): ImportRef[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKindOf(fileName));
  const out: ImportRef[] = [];
  const lineOf = (n: ts.Node): number => source.getLineAndCharacterOfPosition(n.getStart(source)).line + 1;
  const literal = (n: ts.Node | undefined): string | null => (n !== undefined && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) ? n.text : null);
  const isCreateRequireCall = (e: ts.Expression): boolean => ts.isCallExpression(e) && ((ts.isIdentifier(e.expression) && e.expression.text === "createRequire") || (ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === "createRequire"));
  // En variabel satt fra `createRequire(...)` er en `require`-funksjon under et annet navn: kall på den er require-kall (med literal eller beregnet spesifikator).
  const requireAliases = new Set<string>();
  const collect = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer !== undefined && isCreateRequireCall(n.initializer)) requireAliases.add(n.name.text);
    ts.forEachChild(n, collect);
  };
  collect(source);
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n)) {
      const clause = n.importClause;
      const names: string[] = [];
      let namespace = false;
      if (clause?.name !== undefined) names.push("default");
      const bindings = clause?.namedBindings;
      if (bindings !== undefined) {
        if (ts.isNamespaceImport(bindings)) namespace = true;
        else for (const el of bindings.elements) names.push((el.propertyName ?? el.name).text);
      }
      out.push({ specifier: literal(n.moduleSpecifier), kind: clause === undefined ? "side_effect" : clause.isTypeOnly ? "type" : "static", names, namespace, line: lineOf(n) });
    } else if (ts.isExportDeclaration(n) && n.moduleSpecifier !== undefined) {
      const clause = n.exportClause;
      const names = clause !== undefined && ts.isNamedExports(clause) ? clause.elements.map((el) => (el.propertyName ?? el.name).text) : [];
      out.push({ specifier: literal(n.moduleSpecifier), kind: "export", names, namespace: clause === undefined || ts.isNamespaceExport(clause), line: lineOf(n) });
    } else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) {
      out.push({ specifier: literal(n.moduleReference.expression), kind: "import_equals", names: [], namespace: true, line: lineOf(n) });
    } else if (ts.isImportTypeNode(n)) {
      const qualifier = n.qualifier;
      out.push({ specifier: ts.isLiteralTypeNode(n.argument) ? literal(n.argument.literal) : null, kind: "import_type", names: qualifier === undefined ? [] : [leftmost(qualifier)], namespace: qualifier === undefined, line: lineOf(n) });
    } else if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const isImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      const isRequireLike =
        isImport ||
        (ts.isIdentifier(callee) && (callee.text === "require" || requireAliases.has(callee.text))) ||
        (ts.isPropertyAccessExpression(callee) && ((ts.isIdentifier(callee.expression) && callee.expression.text === "require") || ts.isMetaProperty(callee.expression) || callee.name.text === "require")) ||
        isCreateRequireCall(callee);
      if (isRequireLike) out.push({ specifier: literal(n.arguments[0]), kind: isImport ? "dynamic" : "require", names: [], namespace: true, line: lineOf(n) });
    }
    ts.forEachChild(n, visit);
  };
  visit(source);
  for (const directive of [...source.typeReferenceDirectives, ...source.referencedFiles]) {
    out.push({ specifier: directive.fileName, kind: "reference", names: [], namespace: true, line: source.getLineAndCharacterOfPosition(directive.pos).line + 1 });
  }
  return out;
}

export interface Allowance {
  file: string;
  specifier: string;
  /** En begrunnelse (navngitt beslutning) fra en eier: en tom begrunnelse gjelder ikke. */
  reason: string;
}
/** Den ENE måten å slippe en forbudt import igjennom. Tom i dag; en oppføring er en synlig, begrunnet endring (og en test fester at listen er tom). */
export const CI_IMPORT_ALLOWANCES: readonly Allowance[] = Object.freeze([]);

export interface BoundaryViolation {
  file: string;
  line: number;
  rule: string;
  specifier: string;
}

/** De fem autoritets- og leverandørpakkene som har egne, navngitte regler (alle andre `@jarvis/*`-pakker utenfor allow-listen er `package_not_allowed`). */
const FORBIDDEN_PACKAGES: Readonly<Record<string, string>> = Object.freeze({
  "@jarvis/policy": "policy",
  "@jarvis/owner-controls": "owner_controls",
  "@jarvis/tool-gateway": "tool_gateway",
  "@jarvis/self-modification": "self_modification",
  "@jarvis/provider-adapters": "provider_adapters"
});
/** Kataloger (repo-relative, små bokstaver, med avsluttende skråstrek) læringskode aldri importerer fra. Rekkefølgen er prioriteten (en hvelvfil inni tool-gateway er likevel «tool_gateway»). Programindeksen (`src/program/`) er egen og kobles aldri til læringskode (BUILT_UNWIRED-regelen). */
const FORBIDDEN_DIRS: ReadonlyArray<readonly [string, string]> = Object.freeze([
  ["modules/policy/", "policy"],
  ["modules/owner-controls/", "owner_controls"],
  ["modules/tool-gateway/", "tool_gateway"],
  ["modules/self-modification/", "self_modification"],
  ["packages/provider-adapters/", "provider_adapters"],
  ["modules/core/src/platform-secrets/", "vault_credentials"],
  ["packages/contracts/src/program/", "program_index"]
]);
/** Et stisegment som røper hvelv, credential eller hemmelighetsleverandør. */
const VAULT_PATH = /(?:^|\/)[^/]*(?:vault|credential|infisical|secret-provider|keychain|token-provider)[^/]*(?:\/|$)/i;
/** Navn importert fra kjernen som røper hvelv, credential eller hemmelighetsleverandør. */
const VAULT_NAME = /(?:Vault|Credential|SecretProvider|Infisical|PlatformSecret|KeyRing|SigningKey)/;

/** Eksterne pakker læringskode kan importere (regel 3: leverandører ligger bak adaptere, så ingen SDK og ingen DB-driver direkte). */
export const CI_ALLOWED_EXTERNAL_PACKAGES: readonly string[] = Object.freeze(["zod"]);
/** `@jarvis/*`-pakkene læringskode kan importere: kontraktene (kun roten) og kjernen (kun de navngitte navnene under). Ingen annen modul, uansett hva den heter. */
export const CI_ALLOWED_JARVIS_PACKAGES: readonly string[] = Object.freeze(["@jarvis/contracts", "@jarvis/core"]);
/** Det LUKKEDE settet navn læringskode kan hente fra `@jarvis/core` (hemmelighetsskanneren er den ene kilden for redaksjon; databasetilgang går via kjernens transaksjonshjelper). Alt annet i kjernens barrel (økter, godkjenninger, enheter, autoritetsbro, tenant-oppsett ...) er et brudd. */
export const CI_ALLOWED_CORE_NAMES: readonly string[] = Object.freeze(["clipRedacted", "createPool", "redactForLog", "scanForSecrets", "scanStructuredForSecrets", "withTenantTransaction"]);
/** Node-moduler læringskode kan importere: rene hjelpere uten prosess, nettverk, filsystem, kodekjøring eller modulinnlasting. Utvidelse er en synlig, begrunnet endring her (eller en tillatelse i `CI_IMPORT_ALLOWANCES`). */
export const CI_ALLOWED_NODE_BUILTINS: readonly string[] = Object.freeze([
  "assert",
  "assert/strict",
  "buffer",
  "crypto",
  "events",
  "path",
  "path/posix",
  "perf_hooks",
  "string_decoder",
  "timers",
  "timers/promises",
  "url",
  "util"
]);
/** Node-moduler som starter prosesser, åpner nettverk eller laster kode: egen regel (`process_or_egress_builtin`) så en melding sier hvorfor. Alt annet utenfor allow-listen er `node_builtin_not_allowed`. */
const PROCESS_OR_EGRESS_BUILTINS: ReadonlySet<string> = new Set(["child_process", "worker_threads", "cluster", "net", "dgram", "http", "https", "http2", "tls", "dns", "inspector", "repl", "vm", "module"]);
const BUILTINS: ReadonlySet<string> = new Set(builtinModules);

/** Pakkerotens katalog (`modules/x`, `packages/x`, `apps/x`, ellers toppkatalogen): relative importer må holde seg innenfor den. */
export const packageRootOf = (path: string): string => {
  const parts = path.split("/");
  return ["modules", "packages", "apps"].includes(parts[0] as string) ? parts.slice(0, 2).join("/") : (parts[0] as string);
};

function builtinRule(spec: string): string | null {
  const name = spec.startsWith("node:") ? spec.slice(5) : spec;
  if (CI_ALLOWED_NODE_BUILTINS.includes(name)) return null;
  return PROCESS_OR_EGRESS_BUILTINS.has(name.split("/")[0] as string) ? "process_or_egress_builtin" : "node_builtin_not_allowed";
}

function classifySpecifier(file: string, ref: ImportRef): string | null {
  const spec = ref.specifier;
  if (spec === null) return "computed_specifier";
  if (spec.startsWith("/")) return "absolute_path";
  if (spec.includes("\\")) return "invalid_path";
  if (spec.startsWith(".")) {
    const resolved = posix.normalize(posix.join(posix.dirname(file), spec));
    if (resolved.startsWith("..")) return "relative_cross_package";
    const lower = `${resolved.toLowerCase()}/`;
    const dir = FORBIDDEN_DIRS.find(([prefix]) => lower.startsWith(prefix));
    if (dir !== undefined) return dir[1];
    if (VAULT_PATH.test(resolved)) return "vault_credentials";
    // ALLOW-LISTE: en relativ import må ligge i SAMME pakke (ellers omgår den pakke-allow-listen med en sti).
    return packageRootOf(resolved) === packageRootOf(file) ? null : "relative_cross_package";
  }
  // Skjema (`file:`, `data:`, `https:`) er en lastbar adresse, ikke et pakkenavn: Node laster `data:` og `file:` som moduler.
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(spec) && !spec.startsWith("node:")) return "url_specifier";
  if (spec.startsWith("node:") || BUILTINS.has(spec.split("/")[0] as string)) return builtinRule(spec);
  if (spec.startsWith("@jarvis/")) {
    const [scope, name, ...rest] = spec.split("/");
    const pkg = `${scope}/${name}`;
    const forbidden = FORBIDDEN_PACKAGES[pkg];
    if (forbidden !== undefined) return forbidden;
    const sub = rest.join("/");
    if (pkg === "@jarvis/core") {
      if (sub === "testing" || sub.startsWith("testing/")) return "core_testing";
      if (sub !== "" && VAULT_PATH.test(sub)) return "vault_credentials";
      // Kun barrelen har et navngitt, lukket sett; en dypimport kan ikke kontrolleres.
      if (sub !== "") return "core_subpath";
      // Navneromsimport, `export *`, standardimport, sideeffekt-import, `import()` og `require()`: navnene kan ikke kontrolleres, så det er selv et brudd.
      if (ref.namespace || ref.names.length === 0 || ref.names.includes("default")) return "core_namespace";
      if (ref.names.some((n) => VAULT_NAME.test(n))) return "vault_credentials";
      return ref.names.every((n) => CI_ALLOWED_CORE_NAMES.includes(n)) ? null : "core_name_not_allowed";
    }
    if (pkg === "@jarvis/contracts") return sub === "" ? null : VAULT_PATH.test(sub) ? "vault_credentials" : "contracts_subpath";
    return sub !== "" && VAULT_PATH.test(sub) ? "vault_credentials" : "package_not_allowed";
  }
  const base = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : (spec.split("/")[0] as string);
  // `/// <reference types="node" />` er ambiente typer uten kjøretidsflate.
  if (ref.kind === "reference" && base === "node") return null;
  return CI_ALLOWED_EXTERNAL_PACKAGES.includes(base) ? null : "vendor_sdk";
}

// ------------------------------------------------------------------ utgangs- og kjøringsflater uten import (K7b)

/** Globale navn læringskode aldri bruker: nettverk (`fetch`, `WebSocket`, `XMLHttpRequest`, `EventSource`), kodekjøring (`eval`, `Function`, `importScripts`) og modulinnlasting (`createRequire`). */
export const CI_FORBIDDEN_GLOBALS: readonly string[] = Object.freeze(["EventSource", "Function", "WebSocket", "XMLHttpRequest", "createRequire", "eval", "fetch", "importScripts"]);
/** Navn på globalobjektet: `globalThis.fetch`, `window.fetch`, `self.fetch`, `global.fetch` og beregnet tilgang (`globalThis[navn]`) er brudd. */
const GLOBAL_OBJECTS: ReadonlySet<string> = new Set(["globalThis", "global", "window", "self"]);
/** Medlemmer av `process` som gir tilgang til Node-moduler eller innfødt kode uten import. */
export const CI_FORBIDDEN_PROCESS_MEMBERS: readonly string[] = Object.freeze(["_linkedBinding", "binding", "dlopen", "getBuiltinModule", "mainModule"]);

/** Er identifikatoren en BRUK (verdireferanse), ikke en deklarasjon, en egenskapsnøkkel, en typeposisjon eller et importnavn (importer klassifiseres for seg)? */
function isValueReference(n: ts.Identifier): boolean {
  const p = n.parent as ts.Node | undefined;
  if (p === undefined) return true;
  if (ts.isPropertyAccessExpression(p) && p.name === n) return false;
  if (ts.isQualifiedName(p) || ts.isTypeReferenceNode(p) || ts.isTypeQueryNode(p) || ts.isTypeParameterDeclaration(p)) return false;
  if (ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p) || ts.isNamespaceExport(p) || ts.isImportEqualsDeclaration(p)) return false;
  if (ts.isLabeledStatement(p) || ts.isBreakStatement(p) || ts.isContinueStatement(p)) return false;
  if (ts.isBindingElement(p) && p.propertyName === n) return false;
  const declaring =
    ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p) || ts.isPropertySignature(p) || ts.isMethodDeclaration(p) || ts.isMethodSignature(p) || ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p) ||
    ts.isEnumMember(p) || ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p) || ts.isFunctionExpression(p) || ts.isClassExpression(p) ||
    ts.isBindingElement(p) || ts.isInterfaceDeclaration(p) || ts.isTypeAliasDeclaration(p) || ts.isEnumDeclaration(p) || ts.isModuleDeclaration(p);
  return !(declaring && (p as ts.NamedDeclaration).name === n);
}

/**
 * Flater læringskode ikke kan nå uten en import: globale utgangs- og kjøringsnavn (`CI_FORBIDDEN_GLOBALS`), `globalThis.fetch` og beregnet tilgang til globalobjektet eller `process`, `process.getBuiltinModule`/`binding`/`dlopen`/`mainModule`,
 * og en INDIREKTE `require` (`(0, require)(x)`, `const r = require`, `module.require`). Et direkte `require("x")` er en importreferanse og klassifiseres som den. Kan ikke slippes igjennom med en tillatelse (ingen modul i læringskode har noe med nettverk eller kodekjøring å gjøre).
 */
export function forbiddenUsages(file: string, text: string): BoundaryViolation[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKindOf(file));
  const out: BoundaryViolation[] = [];
  const add = (n: ts.Node, rule: string, specifier: string): void => {
    out.push({ file, line: source.getLineAndCharacterOfPosition(n.getStart(source)).line + 1, rule, specifier });
  };
  const visit = (n: ts.Node): void => {
    if (ts.isIdentifier(n)) {
      if (CI_FORBIDDEN_GLOBALS.includes(n.text) && isValueReference(n)) add(n, "forbidden_global", n.text);
      else if (n.text === "require" && isValueReference(n)) {
        const p = n.parent;
        const directCall = ts.isCallExpression(p) && p.expression === n;
        const resolveCall = ts.isPropertyAccessExpression(p) && p.expression === n && p.name.text === "resolve";
        if (!directCall && !resolveCall) add(n, "computed_specifier", "(indirekte require)");
      }
    } else if (ts.isPropertyAccessExpression(n)) {
      const object = n.expression;
      if (ts.isIdentifier(object) && GLOBAL_OBJECTS.has(object.text) && CI_FORBIDDEN_GLOBALS.includes(n.name.text)) add(n, "forbidden_global", `${object.text}.${n.name.text}`);
      else if (ts.isIdentifier(object) && object.text === "process" && CI_FORBIDDEN_PROCESS_MEMBERS.includes(n.name.text)) add(n, "forbidden_global", `process.${n.name.text}`);
      else if (n.name.text === "require" && !(ts.isCallExpression(n.parent) && n.parent.expression === n)) add(n, "computed_specifier", "(indirekte require)");
    } else if (ts.isElementAccessExpression(n)) {
      const object = n.expression;
      if (ts.isIdentifier(object) && (GLOBAL_OBJECTS.has(object.text) || object.text === "process")) {
        const key = ts.isStringLiteral(n.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(n.argumentExpression) ? n.argumentExpression.text : null;
        if (key === null) add(n, "forbidden_global", `${object.text}[(beregnet)]`);
        else if ((GLOBAL_OBJECTS.has(object.text) && CI_FORBIDDEN_GLOBALS.includes(key)) || (object.text === "process" && CI_FORBIDDEN_PROCESS_MEMBERS.includes(key))) add(n, "forbidden_global", `${object.text}.${key}`);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(source);
  return out;
}

/** Brudd på importgrensen i én kildefil (`file` = repo-relativ sti, `/`-adskilt): importene mot allow-listen, og utgangs-/kjøringsflater uten import. En eksplisitt tillatelse med begrunnelse slipper en IMPORT-spesifikator igjennom for akkurat den filen (aldri en utgangs-/kjøringsflate). */
export function boundaryViolations(file: string, text: string, allow: readonly Allowance[] = CI_IMPORT_ALLOWANCES): BoundaryViolation[] {
  const out: BoundaryViolation[] = [];
  for (const ref of importRefs(file, text)) {
    const rule = classifySpecifier(file, ref);
    if (rule === null) continue;
    if (ref.specifier !== null && allow.some((a) => a.file === file && a.specifier === ref.specifier && a.reason.trim().length > 0)) continue;
    out.push({ file, line: ref.line, rule, specifier: ref.specifier ?? "(beregnet)" });
  }
  out.push(...forbiddenUsages(file, text));
  return out.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
}

/**
 * Navnene en modul eksporterer (verdier og typer), funnet med parseren: `export` på deklarasjoner, `export { a, b as c }`, `export * from "./x"` (rekursivt, bare relative), `export * as ns from`. `read` gir kildeteksten for en repo-relativ sti.
 * En `export *` fra en pakke kan ikke utvides her og gir markøren `(*) pakke`. Brukes for å vise at HVER eksport fra kjernens barrel utenom det lukkede settet er et brudd.
 */
export function exportedNames(entry: string, read: (path: string) => string, seen: Set<string> = new Set()): Set<string> {
  const names = new Set<string>();
  if (seen.has(entry)) return names;
  seen.add(entry);
  const source = ts.createSourceFile(entry, read(entry), ts.ScriptTarget.Latest, true, scriptKindOf(entry));
  const hasExport = (n: ts.Node): boolean => ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  const hasDefault = (n: ts.Node): boolean => ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
  const bindingNames = (name: ts.BindingName): string[] => (ts.isIdentifier(name) ? [name.text] : name.elements.flatMap((el) => (ts.isOmittedExpression(el) ? [] : bindingNames(el.name))));
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement)) {
      const spec = statement.moduleSpecifier !== undefined && ts.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : null;
      const clause = statement.exportClause;
      if (clause !== undefined && ts.isNamedExports(clause)) for (const el of clause.elements) names.add(el.name.text);
      else if (clause !== undefined && ts.isNamespaceExport(clause)) names.add(clause.name.text);
      else if (spec !== null && spec.startsWith(".")) for (const n of exportedNames(posix.normalize(posix.join(posix.dirname(entry), spec)), read, seen)) names.add(n);
      else if (spec !== null) names.add(`(*) ${spec}`);
    } else if (ts.isVariableStatement(statement)) {
      if (hasExport(statement)) for (const d of statement.declarationList.declarations) for (const n of bindingNames(d.name)) names.add(n);
    } else if (
      (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement) || ts.isEnumDeclaration(statement) || ts.isModuleDeclaration(statement)) &&
      hasExport(statement)
    ) {
      if (hasDefault(statement)) names.add("default");
      else if (statement.name !== undefined && ts.isIdentifier(statement.name)) names.add(statement.name.text);
    }
  }
  return names;
}

// ------------------------------------------------------------------ kodefiler under ci.*-komponenter

/** Konvensjonsrøtter læringskode vil bo i. Finnes en av dem, MÅ en ci.*-skjerv ha den som kodesti (ellers er læringskode utenfor vaktene). */
export const CI_CONVENTION_ROOTS: readonly string[] = Object.freeze(["modules/learning", "modules/ci", "modules/continuous-intelligence", "packages/learning"]);

/** Konvensjonsrøttene som FINNES (`pathExists`) men som ingen `ci.*`-skjerv har som kodesti (eller i en kodesti): læringskode utenfor vaktene. Tom liste = alt er dekket. Ren; filsystemet kommer inn som en funksjon så selvtesten kan prøve en syntetisk verden. */
export function unclaimedConventionRoots(shards: readonly ComponentShard[], pathExists: (path: string) => boolean, roots: readonly string[] = CI_CONVENTION_ROOTS): string[] {
  const claimed = shards.filter((c) => c.component_id.startsWith("ci.")).flatMap((c) => c.code_paths.map((p) => p.replace(/\/+$/, "")));
  return roots.filter((root) => pathExists(root) && !claimed.some((p) => root === p || root.startsWith(`${p}/`) || p.startsWith(`${root}/`)));
}

const SOURCE_FILE = /\.(?:ts|mts|cts|tsx|js|mjs|cjs|jsx)$/;
const TEST_PATH = /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\./;

function walk(root: string, rel: string, out: string[]): void {
  const abs = join(root, rel);
  if (!existsSync(abs)) return;
  const st = statSync(abs);
  if (st.isFile()) {
    if (SOURCE_FILE.test(rel) && !/\.d\.[a-z]+$/.test(rel) && !TEST_PATH.test(rel)) out.push(rel);
    return;
  }
  for (const name of readdirSync(abs)) {
    if (name === "node_modules" || name === "dist" || name === ".git" || name === "coverage") continue;
    walk(root, posix.join(rel, name), out);
  }
}

/** Kodefilene (repo-relative) under alle BYGDE ci.*-komponenters kodestier, uten tester. En planlagt komponent har ingen kode. */
export function ciCodeFiles(root: string, components: readonly ComponentShard[]): string[] {
  const out: string[] = [];
  for (const c of components) {
    if (!c.component_id.startsWith("ci.") || c.runtime_state === "planned") continue;
    for (const p of c.code_paths) walk(root, p.replace(/\/+$/, ""), out);
  }
  return [...new Set(out)].sort();
}

// ------------------------------------------------------------------ tabell- og kolonnenavn (K7c)

const COLUMN_RULES: ReadonlyArray<readonly [string, RegExp]> = Object.freeze([
  ["credential", /credential/i],
  ["secret", /secret/i],
  ["password", /pass(?:word|phrase)/i],
  ["api_key", /api_?key/i],
  ["private_key", /(?:private|signing|encryption)_?key/i],
  ["token_value", /^(?:auth|access|refresh|bearer|session|id|api)_?token$|^token$|token_(?:value|secret|hash)$/i],
  ["vault", /vault|keychain|keyring/i],
  ["policy_state", /^policy$|^policies$|^policy_(?:rules?|json|body|config|override|decision|allow|deny|state|text)$/i],
  ["authority_state", /^authority$|^authority_(?:class|level|grants?|json|state|policy|scope)$|^permissions?$|^grants?$|^allow_?list$|^deny_?list$/i],
  ["caps", /^caps?$|^(?:spend|tenant|authority|class_[a-d])_caps?$|^caps_(?:json|map|config)$/i],
  ["kill_switch", /kill_?switch/i]
]);

/**
 * Hvorfor et kolonnenavn i en ci_-tabell er forbudt (null = lov). Navnene er en HEURISTIKK (et navn kan ikke bevise hva en kolonne bærer): referanser (som `policy_version`) og læringens egne tak (`budget_cap`) er lov; selve
 * credential-, policy-, autoritets-, tak- og kill-switch-TILSTANDEN er det ikke. Den virkelige beskyttelsen er importgrensen og eierskapsvaktene.
 */
export function columnProblem(column: string): string | null {
  for (const [reason, pattern] of COLUMN_RULES) if (pattern.test(column)) return reason;
  return null;
}

const JX_STORE = /^ci_(?:commitments?|reminders?|impacts?|impact_[a-z0-9_]+|knowledge_gaps?|workspaces?|crm_[a-z0-9_]+|calls?)(?:_|$)/;
const CAPABILITY_REGISTRY = /(?:^|_)(?:skills?|capabilit(?:y|ies))_(?:registry|registries|register)(?:$|_)/;

/** Hvorfor et tabellnavn ikke kan eies av læringslaget (null = lov): må ligge under ci_, og kan ikke ligne en JX-sannhetskilde eller et konkurrerende evneregister. */
export function ciTableNameProblem(name: string): string | null {
  if (!/^ci_[a-z0-9_]+$/.test(name)) return `«${name}» ligger ikke under det reserverte prefikset ci_`;
  if (JX_STORE.test(name)) return `«${name}» ligner en JX-eid sannhetskilde (forpliktelse, effekt, kunnskapshull, arbeidsområde, CRM, samtale)`;
  if (CAPABILITY_REGISTRY.test(name)) return `«${name}» ligner et konkurrerende evneregister (EV-18 er det eneste)`;
  return null;
}

// ------------------------------------------------------------------ ev_capability_id og skjervreglene (K7d-K7f)

/** Hendelsene læringslaget selv eier (alt annet en ci.*-komponent sender ut er en fremmed hendelse). */
export const CI_PRODUCED_EVENTS: readonly string[] = Object.freeze(["EvalRequested", "KnowledgeNeeded"]);
/** Planlagte tabeller som (planen) bærer `ev_capability_id`: eieren MÅ avhenge av evneregisteret. */
export const EV_CAPABILITY_TABLES: readonly string[] = Object.freeze(["ci_skill_evidence", "ci_skill_learning"]);

export interface EvCapabilityIo {
  listFiles: (root: string, shard: ComponentShard) => string[];
  read: (path: string) => string;
}

/**
 * Kodefilene under skjervens kodestier som BRUKER `ev_capability_id` (identifikator, egenskap eller streng; parseren ignorerer kommentarer), uten skjervens egne kontraktfiler: en kontrakt NAVNGIR feltet den leser (konsument-minimum)
 * og slår aldri opp noe, så den er unntatt (ellers ville en bygd kontrakt måtte avhenge av det planlagte registeret).
 */
export function evCapabilityFiles(root: string, shard: ComponentShard, io?: EvCapabilityIo): string[] {
  const list = io?.listFiles ?? ((r: string, s: ComponentShard) => ciCodeFiles(r, [s]));
  const read = io?.read ?? ((p: string) => readFileSync(join(root, p), "utf8"));
  const out: string[] = [];
  for (const file of list(root, shard)) {
    if (shard.contract.files.includes(file)) continue;
    const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, scriptKindOf(file));
    let found = false;
    const visit = (n: ts.Node): void => {
      if (found) return;
      if ((ts.isIdentifier(n) && n.text === "ev_capability_id") || ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && n.text === "ev_capability_id")) found = true;
      else ts.forEachChild(n, visit);
    };
    visit(source);
    if (found) out.push(file);
  }
  return out.sort();
}

/** Skjervreglene for en ci.*-komponent. `evCapabilityUsers` = komponent-ider som bruker `ev_capability_id` i kode eller en ci_-tabell. Tom liste = ok. */
export function shardProblems(shard: ComponentShard, evCapabilityUsers: ReadonlySet<string>): string[] {
  const out: string[] = [];
  const id = shard.component_id;
  if (shard.canonical_owner.plan !== "HF6") out.push(`${id}: en ci.*-komponent eies av HF6 (er ${shard.canonical_owner.plan})`);
  if (shard.risk.max_action_class !== "none" && shard.risk.max_action_class !== "A") out.push(`${id}: max_action_class «${shard.risk.max_action_class}» er over A: læringslaget utfører ingen handlinger`);
  if (shard.risk.authority_domain !== "learning") out.push(`${id}: authority_domain «${shard.risk.authority_domain}» skal være learning (læringslaget eier ingen annen autoritet)`);
  if (shard.state_store.services.length > 0) out.push(`${id}: eier compose-tjenesten ${shard.state_store.services.join(", ")}: en ny prosess er ikke lov (ingen ny prosess for læringslaget)`);
  for (const table of [...shard.state_store.tables, ...shard.state_store.planned_tables, ...shard.state_store.runtime_tables]) {
    const problem = ciTableNameProblem(table);
    if (problem !== null) out.push(`${id}: tabell ${problem}`);
  }
  for (const e of shard.events_out) if (!CI_PRODUCED_EVENTS.includes(e.type)) out.push(`${id}: sender ut hendelsen ${e.type}, som andre planer eier (læringslaget eier kun ${CI_PRODUCED_EVENTS.join(" og ")})`);
  for (const f of shard.state_store.files) if (!f.startsWith("config/learning/")) out.push(`${id}: eier filen ${f} utenfor config/learning/`);
  const ownsEvTable = [...shard.state_store.tables, ...shard.state_store.planned_tables].some((t) => EV_CAPABILITY_TABLES.includes(t));
  if ((evCapabilityUsers.has(id) || ownsEvTable) && !shard.dependencies.some((d) => d.component_id === "ev.capability-registry")) out.push(`${id}: bruker ev_capability_id men har ingen avhengighet til ev.capability-registry`);
  return out;
}
