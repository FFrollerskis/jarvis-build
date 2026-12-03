import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { join, posix } from "node:path";
import ts from "typescript";
import type { ComponentShard } from "../src/program/schema.ts";

/**
 * WP-CI0 K7: verktøyene bak de negative eierskaps- og autoritetsvaktene (`wpci0-ownership-guards.test.ts`). Rene funksjoner (unntatt filuttrekket i `ciCodeFiles`/`evCapabilityFiles`): importgrafen leses med TypeScript-PARSEREN (aldri tekstsøk),
 * tabell- og kolonnenavn sjekkes mot navnelister, og `shardProblems` samler skjervreglene. Alt har selvtester; uten dem ville «ingen funn» vært sant også med en ødelagt regel.
 */

// ------------------------------------------------------------------ importgraf (K7b)

export type ImportKind = "static" | "type" | "side_effect" | "export" | "dynamic" | "require" | "import_equals" | "import_type";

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

/** Alle modulreferanser i en kildefil, funnet med TypeScript-parseren: `import`, `import type`, `import "x"`, `export ... from`, `import x = require()`, `import()`, `require()`, `require.resolve()`, `createRequire(...)()`, `import.meta.resolve()`, `import("x").T`. */
export function importRefs(fileName: string, text: string): ImportRef[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKindOf(fileName));
  const out: ImportRef[] = [];
  const lineOf = (n: ts.Node): number => source.getLineAndCharacterOfPosition(n.getStart(source)).line + 1;
  const literal = (n: ts.Node | undefined): string | null => (n !== undefined && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) ? n.text : null);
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
      out.push({ specifier: ts.isLiteralTypeNode(n.argument) ? literal(n.argument.literal) : null, kind: "import_type", names: [], namespace: true, line: lineOf(n) });
    } else if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const isImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      const isRequireLike =
        isImport ||
        (ts.isIdentifier(callee) && callee.text === "require") ||
        (ts.isPropertyAccessExpression(callee) && ((ts.isIdentifier(callee.expression) && callee.expression.text === "require") || ts.isMetaProperty(callee.expression) || callee.name.text === "require")) ||
        (ts.isCallExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "createRequire");
      if (isRequireLike) out.push({ specifier: literal(n.arguments[0]), kind: isImport ? "dynamic" : "require", names: [], namespace: true, line: lineOf(n) });
    }
    ts.forEachChild(n, visit);
  };
  visit(source);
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

const FORBIDDEN_PACKAGES: Readonly<Record<string, string>> = Object.freeze({
  "@jarvis/policy": "policy",
  "@jarvis/owner-controls": "owner_controls",
  "@jarvis/tool-gateway": "tool_gateway",
  "@jarvis/self-modification": "self_modification",
  "@jarvis/provider-adapters": "provider_adapters"
});
/** Kataloger (repo-relative, med avsluttende skråstrek) læringskode aldri importerer fra. Rekkefølgen er prioriteten (en hvelvfil inni tool-gateway er likevel «tool_gateway»). */
const FORBIDDEN_DIRS: ReadonlyArray<readonly [string, string]> = Object.freeze([
  ["modules/policy/", "policy"],
  ["modules/owner-controls/", "owner_controls"],
  ["modules/tool-gateway/", "tool_gateway"],
  ["modules/self-modification/", "self_modification"],
  ["packages/provider-adapters/", "provider_adapters"],
  ["modules/core/src/platform-secrets/", "vault_credentials"]
]);
/** Et stisegment som røper hvelv, credential eller hemmelighetsleverandør. */
const VAULT_PATH = /(?:^|\/)[^/]*(?:vault|credential|infisical|secret-provider|keychain|token-provider)[^/]*(?:\/|$)/i;
/** Navn importert fra kjernen som røper hvelv, credential eller hemmelighetsleverandør. */
const VAULT_NAME = /(?:Vault|Credential|SecretProvider|Infisical|PlatformSecret|KeyRing|SigningKey)/;
/** Eksterne pakker læringskode kan bruke. Alt annet utenfor Node og `@jarvis/*` er en leverandør-SDK (regel 3: leverandører ligger bak adaptere). */
const ALLOWED_EXTERNAL: ReadonlySet<string> = new Set(["zod", "pg"]);
const BUILTINS: ReadonlySet<string> = new Set(builtinModules);

function classifySpecifier(file: string, ref: ImportRef): string | null {
  const spec = ref.specifier;
  if (spec === null) return "computed_specifier";
  if (spec.startsWith("/")) return "absolute_path";
  if (spec.startsWith(".")) {
    const resolved = posix.normalize(posix.join(posix.dirname(file), spec));
    if (resolved.startsWith("..")) return null;
    const dir = FORBIDDEN_DIRS.find(([prefix]) => `${resolved}/`.startsWith(prefix) || resolved.startsWith(prefix));
    if (dir !== undefined) return dir[1];
    return VAULT_PATH.test(resolved) ? "vault_credentials" : null;
  }
  if (spec.startsWith("node:") || BUILTINS.has(spec.split("/")[0] as string)) return null;
  if (spec.startsWith("@jarvis/")) {
    const [scope, name, ...rest] = spec.split("/");
    const pkg = `${scope}/${name}`;
    const forbidden = FORBIDDEN_PACKAGES[pkg];
    if (forbidden !== undefined) return forbidden;
    const sub = rest.join("/");
    if (pkg === "@jarvis/core") {
      if (sub === "testing" || sub.startsWith("testing/")) return "core_testing";
      if (sub !== "" && VAULT_PATH.test(sub)) return "vault_credentials";
      if (sub === "") {
        // Navneromsimport, `export *`, standardimport (kjernens barrel har ingen), `import()` og `require()`: navnene kan ikke kontrolleres, så det er selv et brudd.
        if (ref.namespace || ref.names.includes("default")) return "core_namespace";
        if (ref.names.some((n) => VAULT_NAME.test(n))) return "vault_credentials";
      }
      return null;
    }
    return sub !== "" && VAULT_PATH.test(sub) ? "vault_credentials" : null;
  }
  const base = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : (spec.split("/")[0] as string);
  return ALLOWED_EXTERNAL.has(base) ? null : "vendor_sdk";
}

/** Brudd på importgrensen i én kildefil (`file` = repo-relativ sti, `/`-adskilt). En eksplisitt tillatelse med begrunnelse slipper en spesifikator igjennom for akkurat den filen. */
export function boundaryViolations(file: string, text: string, allow: readonly Allowance[] = CI_IMPORT_ALLOWANCES): BoundaryViolation[] {
  const out: BoundaryViolation[] = [];
  for (const ref of importRefs(file, text)) {
    const rule = classifySpecifier(file, ref);
    if (rule === null) continue;
    if (ref.specifier !== null && allow.some((a) => a.file === file && a.specifier === ref.specifier && a.reason.trim().length > 0)) continue;
    out.push({ file, line: ref.line, rule, specifier: ref.specifier ?? "(beregnet)" });
  }
  return out;
}

// ------------------------------------------------------------------ kodefiler under ci.*-komponenter

/** Konvensjonsrøtter læringskode vil bo i. Finnes en av dem, MÅ en ci.*-skjerv ha den som kodesti (ellers er læringskode utenfor vaktene). */
export const CI_CONVENTION_ROOTS: readonly string[] = Object.freeze(["modules/learning", "modules/ci", "modules/continuous-intelligence", "packages/learning"]);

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
 * Hvorfor et kolonnenavn i en ci_-tabell er forbudt (null = lov). Navnene er en HEURISTIKK (et navn kan ikke bevise hva en kolonne bærer): referanser (`policy_version`, `authority_decision_ref`) og læringens egne tak (`budget_cap`) er lov; selve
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
