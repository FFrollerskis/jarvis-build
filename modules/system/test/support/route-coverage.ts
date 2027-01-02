import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../src/paths.ts";
import { PREFIX_MODULES, extractRouteLiterals, moduleMethod, pathLiterals, type ApiSourceFile } from "../../src/routes.ts";

/**
 * WP-UI1 (L11): rutedekning som skralle. `config/owner-ui/route-coverage.json` klassifiserer HVER rute i `server.ts` og i de delegerte rutemodulene; `coverageViolations` er den rene
 * sjekken vakten (`guard/owner-ui-route-coverage.guard.test.ts`) kjører mot den ekte filen og mot bevisste brudd (negative kontroller). Ruteuttrekket gjenbruker `extractRouteLiterals`
 * og `PREFIX_MODULES` fra harnessen (`src/routes.ts`); modulrutene tas fra modulenes egne stier (prefiks), og en delegert modul uten prefiks er oppført i `CONSTANT_ROUTES`.
 */
export const COVERAGE_PATH = join(REPO_ROOT, "config", "owner-ui", "route-coverage.json");
export const COVERAGE_CATEGORIES = ["owner_ui", "client", "webhook", "edge_agent", "idp", "dev", "deferred"] as const;
export type CoverageCategory = (typeof COVERAGE_CATEGORIES)[number];
/** Økt-id for `deferred`: UI1b-UI1h (denne pakkens økter), MC<n> (multi-tenant-pakken) eller UNASSIGNED (ingen økt tildelt ennå: leder tildeler). */
export const SESSION_ID = /^(UI1[b-h]|MC\d{1,3}|UNASSIGNED)$/;
const KEY = /^(GET|POST) \/[A-Za-z0-9_./-]*$/;
const MIN_REASON = 12;

export interface CoverageRow {
  readonly key: string;
  readonly category: CoverageCategory;
  // (`| undefined`: en test kan eksplisitt fjerne et felt for å lage et brudd)
  readonly surface?: string | undefined;
  readonly evidence?: readonly string[] | undefined;
  readonly session?: string | undefined;
  readonly reason?: string | undefined;
}

export interface CoverageFamily {
  readonly prefix: string;
  readonly category: CoverageCategory;
  readonly session?: string | undefined;
  readonly reason?: string | undefined;
}

export interface CoverageFile {
  readonly schema_version: string;
  readonly routes: readonly CoverageRow[];
  readonly families: readonly CoverageFamily[];
}

export function readCoverage(): CoverageFile {
  return JSON.parse(readFileSync(COVERAGE_PATH, "utf8")) as CoverageFile;
}

/** Delegerte rutemoduler som velger sti på annen måte enn et prefiks (`handleXRoute(req, url.pathname, ...)`): konstanten som bærer stien. */
const CONSTANT_ROUTES: ReadonlyArray<{ readonly file: string; readonly constant: string; readonly method: "GET" | "POST" }> = [
  { file: "memory-data.ts", constant: "MEMORY_DATA_PATH", method: "POST" },
  { file: "experience-ledger-routes.ts", constant: "EXPERIENCE_LEDGER_PATH", method: "POST" },
  { file: "experience-ledger-routes.ts", constant: "EXPERIENCE_LEDGER_CORRECT_PATH", method: "POST" },
  { file: "experience-ledger-routes.ts", constant: "EXPERIENCE_LEDGER_FORGET_PATH", method: "POST" },
  { file: "identity-profile-routes.ts", constant: "IDENTITY_PROFILE_PATH", method: "POST" },
  { file: "identity-profile-routes.ts", constant: "IDENTITY_PROFILE_WRITE_PATH", method: "POST" },
  { file: "knowledge-gap-routes.ts", constant: "KNOWLEDGE_GAPS_PATH", method: "POST" },
  { file: "knowledge-gap-routes.ts", constant: "KNOWLEDGE_GAP_DISMISS_PATH", method: "POST" },
  { file: "empire-routes.ts", constant: "EMPIRE_TIER_PATH", method: "POST" },
  { file: "empire-routes.ts", constant: "EMPIRE_TIER_CHANGE_PATH", method: "POST" }
];

/** Delegerte håndterere `server.ts` kaller. En ny, ukjent håndterer er en ny rutemodul som MÅ få sin rutetabell inn i `routeInventory` (og rader i dekningsfilen) før den er kjent her. */
export const KNOWN_DELEGATES: readonly string[] = [
  "handleAiEgressRoute", "handleEmpireRoute", "handleExperienceLedgerRoute", "handleIdentityProfileRoute", "handleKnowledgeGapRoute", "handleMemoryDataRoute", "handleOidcRoute", "handleOrgSessionRoute", "handleOwnerUiCatalogRoute", "handlePersonalRoute", "handleRecoveryRoute", "handleSituationSignalRoute", "handleToolLedgerRoute", "handleVisionRoute"
];

export interface RouteInventory {
  /** `METHOD /sti`, sortert. */
  readonly keys: readonly string[];
  /** Alle `url.pathname.startsWith("/...")` i api-kildene (rutefamilier under et prefiks). */
  readonly prefixes: readonly string[];
  /** Navnene på `handle...Route(...)`-kallene i `server.ts`. */
  readonly delegates: readonly string[];
}

export function routeInventory(files: readonly ApiSourceFile[]): RouteInventory {
  const byName = new Map(files.map((f) => [f.file, f.text]));
  const read = (file: string): string => {
    const text = byName.get(file);
    if (text === undefined) throw new Error(`route_inventory_file_missing:${file}`);
    return text;
  };
  const server = read("server.ts");
  const keys = new Set<string>();
  for (const route of extractRouteLiterals(server, read)) if (route.kind === "exact") keys.add(`${route.method} ${route.path}`);
  for (const [prefix, file] of Object.entries(PREFIX_MODULES)) {
    const source = read(file);
    for (const path of new Set(pathLiterals(source))) {
      // Et prefiks (`/personal/dav/`) er en familie, ikke en rute; en sti som ikke starter med modulens prefiks tilhører ikke tabellen.
      if (path.startsWith(prefix) && !path.endsWith("/")) keys.add(`${moduleMethod(source, path)} ${path}`);
    }
  }
  for (const entry of CONSTANT_ROUTES) {
    const found = new RegExp(`export const ${entry.constant}\\s*=\\s*"(/[^"]+)"`).exec(read(entry.file));
    if (found?.[1] === undefined) throw new Error(`route_inventory_constant_missing:${entry.constant}`);
    keys.add(`${entry.method} ${found[1]}`);
  }
  const prefixes = new Set<string>();
  for (const file of files) for (const match of file.text.matchAll(/url\.pathname\.startsWith\("(\/[^"]+)"\)/g)) prefixes.add(match[1] as string);
  const delegates = new Set<string>();
  for (const match of server.matchAll(/\b(handle[A-Za-z]*Route)\(/g)) delegates.add(match[1] as string);
  return { keys: [...keys].sort(), prefixes: [...prefixes].sort(), delegates: [...delegates].sort() };
}

export interface CoverageInput {
  readonly inventory: RouteInventory;
  readonly coverage: CoverageFile;
  /** `OWNER_UI_ENDPOINTS`: den lukkede allowlisten flater kan kalle (kontrakten). */
  readonly ownerUiEndpoints: readonly string[];
  readonly catalogEndpoint: string;
  readonly pagePath: string;
  /** Ratchet-pinnen: antall `deferred`-rader (ruter + familier). Kan bare senkes. */
  readonly deferredMax: number;
  /** Innholdet i en klientfil (relativt til repoet), eller `undefined` hvis den ikke finnes. */
  readonly readClientFile: (relative: string) => string | undefined;
}

export function readRepoFile(relative: string): string | undefined {
  const full = join(REPO_ROOT, relative);
  return existsSync(full) ? readFileSync(full, "utf8") : undefined;
}

const hasText = (value: unknown, min: number): boolean => typeof value === "string" && value.trim().length >= min;

/** Alle brudd på dekningsreglene; tom liste = grønn. Hver kode står i en negativ kontroll i vakten. */
export function coverageViolations(input: CoverageInput): string[] {
  const out: string[] = [];
  const { coverage, inventory } = input;
  if (coverage.schema_version !== "1.0.0") out.push(`schema_version:${coverage.schema_version}`);
  const rowKeys = new Set<string>();
  for (const row of coverage.routes) {
    if (typeof row.key !== "string" || !KEY.test(row.key)) {
      out.push(`bad_key:${String(row.key)}`);
      continue;
    }
    if (rowKeys.has(row.key)) out.push(`duplicate_row:${row.key}`);
    rowKeys.add(row.key);
    const path = row.key.slice(row.key.indexOf(" ") + 1);
    const method = row.key.slice(0, row.key.indexOf(" "));
    if (!(COVERAGE_CATEGORIES as readonly string[]).includes(row.category)) {
      out.push(`bad_category:${row.key}`);
      continue;
    }
    if (row.category === "deferred") {
      if (typeof row.session !== "string" || !SESSION_ID.test(row.session)) out.push(`deferred_session:${row.key}`);
      if (!hasText(row.reason, MIN_REASON)) out.push(`deferred_reason:${row.key}`);
    } else if (row.session !== undefined) {
      out.push(`session_on_non_deferred:${row.key}`);
    }
    if (row.category === "client") {
      if (!Array.isArray(row.evidence) || row.evidence.length === 0) out.push(`client_evidence_missing:${row.key}`);
      for (const file of row.evidence ?? []) {
        const text = input.readClientFile(file);
        if (text === undefined) {
          out.push(`client_file_missing:${row.key}:${file}`);
          continue;
        }
        // En POST-rute har en klient når filen kaller stien; en GET-rute er en side som klientfilen selv er (filen finnes er beviset).
        if (method === "POST" && !(text.includes(`"${path}"`) || text.includes(`'${path}'`) || text.includes(`\`${path}\``))) out.push(`client_does_not_call:${row.key}:${file}`);
      }
    }
    if (row.category === "webhook" && !path.startsWith("/webhooks/")) out.push(`webhook_path:${row.key}`);
    if (["webhook", "edge_agent", "idp", "dev"].includes(row.category) && !hasText(row.reason, MIN_REASON)) out.push(`reason_missing:${row.key}`);
    if (row.category === "owner_ui") {
      if (!hasText(row.surface, 3)) out.push(`owner_ui_surface:${row.key}`);
      // (d): en owner_ui-rad må stå i kontrakten (flatens handlinger, katalogen eller siden selv).
      if (!input.ownerUiEndpoints.includes(path) && path !== input.catalogEndpoint && path !== input.pagePath) out.push(`owner_ui_not_in_contract:${row.key}`);
    }
  }
  const ownerUiPaths = new Set(coverage.routes.filter((r) => r.category === "owner_ui").map((r) => r.key.slice(r.key.indexOf(" ") + 1)));
  // Motsatt retning av (d): alt kontrakten lar en flate kalle MÅ være klassifisert owner_ui (ellers viser dekningen en rute som «deferred» som UI-en allerede kaller).
  for (const path of [...input.ownerUiEndpoints, input.catalogEndpoint, input.pagePath]) if (!ownerUiPaths.has(path)) out.push(`contract_endpoint_not_owner_ui:${path}`);
  for (const key of inventory.keys) if (!rowKeys.has(key)) out.push(`uncovered_route:${key}`); // (a)
  const inventoryKeys = new Set(inventory.keys);
  for (const key of rowKeys) if (!inventoryKeys.has(key)) out.push(`orphan_row:${key}`); // (b)
  const familyPrefixes = new Set<string>();
  for (const family of coverage.families) {
    familyPrefixes.add(family.prefix);
    if (!inventory.prefixes.includes(family.prefix)) out.push(`orphan_family:${family.prefix}`);
    if (!(COVERAGE_CATEGORIES as readonly string[]).includes(family.category)) out.push(`bad_category:${family.prefix}`);
    else if (family.category === "deferred") {
      if (typeof family.session !== "string" || !SESSION_ID.test(family.session)) out.push(`deferred_session:${family.prefix}`);
      if (!hasText(family.reason, MIN_REASON)) out.push(`deferred_reason:${family.prefix}`);
    } else if (!hasText(family.reason, MIN_REASON)) out.push(`reason_missing:${family.prefix}`);
  }
  const moduleRoots = Object.keys(PREFIX_MODULES);
  const paths = inventory.keys.map((k) => k.slice(k.indexOf(" ") + 1));
  for (const prefix of inventory.prefixes) {
    // Dekket: modulens egen rotprefiks (tabellen er opplistet), et underprefiks med opplistede ruter under seg, eller en oppført familie.
    const covered = moduleRoots.includes(prefix) || paths.some((p) => p.startsWith(prefix)) || familyPrefixes.has(prefix);
    if (!covered) out.push(`uncovered_prefix:${prefix}`);
  }
  for (const name of inventory.delegates) if (!KNOWN_DELEGATES.includes(name)) out.push(`unknown_delegate:${name}`);
  // (c): ratchet. Økt tall feller; et lavere tall feller også (pinnen skal senkes i samme commit, så ingen forbedring står upinnet).
  const deferred = coverage.routes.filter((r) => r.category === "deferred").length + coverage.families.filter((f) => f.category === "deferred").length;
  if (deferred > input.deferredMax) out.push(`deferred_increased:${deferred}>${input.deferredMax}`);
  if (deferred < input.deferredMax) out.push(`deferred_pin_stale:${deferred}<${input.deferredMax}`);
  return out;
}
