import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { API_SRC_DIR } from "./paths.ts";

/**
 * Rutetabellen slik `apps/api/src/server.ts` skriver den: hver `url.pathname === "<literal>"` (med metoden på samme linje), konstantene den
 * importerer, komms-webhook-kartet og ett eksempel per delegert rutemodul (`startsWith`-prefiks). Bruken: XX-01 sonderer HVER literal mot den
 * ekte api-prosessen uten identitet og sammenligner med den innsjekkede tabellen (test/fixtures/baseline-routes.json); en ny rute i server.ts uten
 * oppdatert tabell feiler testen (ingen stille drift).
 */

export type RouteMethod = "GET" | "POST";

export interface RouteLiteral {
  readonly method: RouteMethod;
  readonly path: string;
  /** `exact` = literalen står i server.ts (eller en konstant den bruker); `module_sample` = første rute i en delegert rutemodul for et prefiks (hver rute for `MOUNTED_PREFIXES`). */
  readonly kind: "exact" | "module_sample";
}

/** Delegerte rutemoduler: prefikset `server.ts` sender videre (`startsWith`) -> filen som eier rutene bak det. Et ukjent prefiks i server.ts feiler (må føres inn her). */
export const PREFIX_MODULES: Readonly<Record<string, string>> = {
  "/vision/": "vision-routes.ts",
  "/situations/signals/": "situation-signal-routes.ts",
  "/auth/oidc/": "oidc-routes.ts",
  "/tool-ledger/": "tool-ledger-routes.ts",
  "/personal/": "personal-routes.ts"
};

/**
 * Prefiks der rutene er montert i baseline (ikke bak et flagg): HVER rute i modulen tas med, ikke bare ett eksempel, så fixturen og sweepen dekker dem alle.
 * WP-SECFIX32: eierens ledger-kø og -avgjørelse er alltid montert.
 */
export const MOUNTED_PREFIXES: ReadonlySet<string> = new Set(["/tool-ledger/"]);

/** Filene som eksporterer stikonstantene server.ts bruker i `url.pathname === NAVN`. */
const CONSTANT_MODULES: readonly string[] = ["org-session-routes.ts", "oidc-routes.ts", "recovery-routes.ts"];

export type ModuleReader = (file: string) => string;

const readApiSource: ModuleReader = (file) => readFileSync(join(API_SRC_DIR, file), "utf8");

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function constantValue(name: string, read: ModuleReader): string {
  const pattern = new RegExp(`export const ${name}(?:\\s*:\\s*[^=]+)?\\s*=\\s*"(/[^"]*)"`);
  for (const file of CONSTANT_MODULES) {
    const match = pattern.exec(read(file));
    if (match?.[1] !== undefined) return match[1];
  }
  throw new Error(`route_constant_unresolved:${name}`);
}

/** Metoden en delegert modul godtar for en sti (`path === NAVN && req.method === "X"`); POST når modulen velger metode på annen måte (tabellrutene). */
export function moduleMethod(source: string, samplePath: string): RouteMethod {
  const constName = new RegExp(`export const (\\w+)\\s*=\\s*"${escapeRegExp(samplePath)}"`).exec(source)?.[1];
  const ref = constName ?? `"${samplePath}"`;
  const match = new RegExp(`path === ${escapeRegExp(ref)} && req\\.method === "(GET|POST)"`).exec(source);
  return (match?.[1] as RouteMethod | undefined) ?? "POST";
}

/**
 * Trekker ut ruteliteralene. Strengt med vilje: en `url.pathname === "..."`-linje uten metode (og som ikke er en ren `const x = ...`) kaster, så
 * en endret kodestil blir synlig i stedet for å gi en stille tom rutetabell.
 */
export function extractRouteLiterals(serverSource: string, read: ModuleReader = readApiSource): RouteLiteral[] {
  const found = new Map<string, RouteLiteral>();
  const add = (method: RouteMethod, path: string, kind: RouteLiteral["kind"]): void => {
    found.set(`${method} ${path}`, { method, path, kind });
  };
  const lines = serverSource.split("\n");
  for (const [index, line] of lines.entries()) {
    if (!line.includes("url.pathname ===")) continue;
    const trimmed = line.trimStart();
    // Avledede sannhetsverdier (`const single = url.pathname === "/control/center";`) er ikke ruteregistreringer.
    if (/^(const|let)\s/.test(trimmed)) continue;
    // Delegerte moduler (`startsWith(prefiks) || === KONSTANT`) velger metode selv: slå den opp i modulen som eier konstanten.
    const delegated = line.includes("url.pathname.startsWith(");
    if (!delegated && !/req\.method === "(GET|POST)"/.test(line)) throw new Error(`route_extract_no_method:server.ts:${index + 1}`);
    const tokens = [...line.matchAll(/req\.method === "(GET|POST)"|url\.pathname === (?:"(\/[^"]*)"|([A-Z][A-Z0-9_]*))/g)];
    let method: RouteMethod | undefined;
    for (const token of tokens) {
      if (token[1] !== undefined) {
        method = token[1] as RouteMethod;
        continue;
      }
      const path = token[2] ?? constantValue(token[3] as string, read);
      if (method === undefined) {
        if (!delegated) throw new Error(`route_extract_path_before_method:server.ts:${index + 1}`);
        const owner = CONSTANT_MODULES.find((file) => read(file).includes(`"${path}"`));
        if (owner === undefined) throw new Error(`route_extract_delegated_unresolved:${path}`);
        add(moduleMethod(read(owner), path), path, "exact");
        continue;
      }
      add(method, path, "exact");
    }
  }
  const map = /COMMS_WEBHOOK_ROUTES[^=]*=\s*new Map<[^>]*>\(\[([\s\S]*?)\]\);/.exec(serverSource);
  if (map?.[1] === undefined) throw new Error("route_extract_comms_webhook_map_missing");
  const webhookPaths = [...map[1].matchAll(/\[\s*"(\/[^"]+)"\s*,/g)].map((m) => m[1] as string);
  if (webhookPaths.length === 0) throw new Error("route_extract_comms_webhook_map_empty");
  for (const path of webhookPaths) add("POST", path, "exact");
  const prefixes = new Set([...serverSource.matchAll(/url\.pathname\.startsWith\("(\/[^"]+)"\)/g)].map((m) => m[1] as string));
  for (const prefix of prefixes) {
    const file = PREFIX_MODULES[prefix];
    if (file === undefined) throw new Error(`route_prefix_unmapped:${prefix}`);
    const source = read(file);
    const samples = [...source.matchAll(new RegExp(`"(${escapeRegExp(prefix)}[A-Za-z0-9_/-]*[A-Za-z0-9_])"`, "g"))].map((match) => match[1] as string);
    if (samples.length === 0) throw new Error(`route_prefix_no_sample:${prefix}:${file}`);
    for (const path of MOUNTED_PREFIXES.has(prefix) ? samples : samples.slice(0, 1)) add(moduleMethod(source, path), path, "module_sample");
  }
  return [...found.values()].sort((a, b) => (a.path === b.path ? a.method.localeCompare(b.method) : a.path.localeCompare(b.path)));
}

export interface ApiSourceFile {
  /** Sti relativt til api-kildemappen, med `/` som skilletegn. */
  readonly file: string;
  readonly text: string;
}

/** Alle `*.ts`-kilder under api-kildemappen (rekursivt, sortert; testfiler ligger ikke her). */
export function readApiSources(dir: string = API_SRC_DIR): ApiSourceFile[] {
  const out: ApiSourceFile[] = [];
  const walk = (current: string, prefix: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory()) walk(join(current, entry.name), `${prefix}${entry.name}/`);
      else if (entry.isFile() && entry.name.endsWith(".ts")) out.push({ file: `${prefix}${entry.name}`, text: readFileSync(join(current, entry.name), "utf8") });
    }
  };
  walk(dir, "");
  return out;
}

/**
 * Sti-lignende strengliteraler: `/` + tegn som kan stå i en sti + minst én bokstav, i hermetegn av samme slag (utelater «/», tall og regexer). Tas fra
 * ALLE api-kilder, ikke bare filer som nevner `pathname`: en ny rutemodul som ruter på annen måte skal likevel sonderes.
 * Kjent hull: stier med parameter i teksten (`/x/${id}`) og stier bygget av biter er ikke literaler.
 */
const PATH_LITERAL = /(["'`])(\/[A-Za-z0-9_\-./]*[A-Za-z][A-Za-z0-9_\-./]*)\1/g;

export function pathLiterals(text: string): string[] {
  return [...text.matchAll(PATH_LITERAL)].map((match) => match[2] as string);
}

/** Alle sti-literaler i api-kildene, unike og sortert: kandidatene «literal-sweepen» sonderer uten identitet, uavhengig av hvordan en rute er skrevet i koden. */
export function sweepLiterals(files: readonly ApiSourceFile[]): string[] {
  const all = new Set<string>();
  for (const file of files) for (const literal of pathLiterals(file.text)) all.add(literal);
  return [...all].sort();
}

/**
 * Tokenene en rutestil må bruke for å nå en handler i `server.ts` (`pathname`, `req.url`, komms-webhook-kartet). Antall forekomster er pinnet i
 * vakten `routes.guard.test.ts`: en ny rute skrevet i en stil trekkeren ikke forstår (switch, alias, tabell, regex, `endsWith`, `Map.set` etter
 * konstruksjon, ...) flytter minst ett tall og må sees av et menneske, selv om `extractRouteLiterals` gir uendret utdata.
 */
export const ROUTING_TOKENS: readonly string[] = ["pathname", "req.url", "COMMS_WEBHOOK_ROUTES"];

/** Antall forekomster av en tekstbit (ikke overlappende) i en kilde. */
export function countOccurrences(text: string, token: string): number {
  if (token === "") throw new Error("count_occurrences_empty_token");
  return text.split(token).length - 1;
}

export interface RouteProbeResult {
  readonly method: RouteMethod;
  readonly path: string;
  readonly status: number;
  /** Feilkode fra api-et når kroppen er JSON med `error`. */
  readonly error: string | undefined;
}

/** Sonderer en rute UTEN identitet (ingen grant, ingen headers utover innholdstype): POST med `{}`, GET uten kropp. */
export async function probeRoute(baseUrl: string, route: Pick<RouteLiteral, "method" | "path">): Promise<RouteProbeResult> {
  const init: RequestInit =
    route.method === "GET" ? { signal: AbortSignal.timeout(20_000) } : { method: "POST", headers: { "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(20_000) };
  const res = await fetch(`${baseUrl}${route.path}`, init);
  const text = await res.text();
  let error: string | undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && typeof (parsed as { error?: unknown }).error === "string") error = (parsed as { error: string }).error;
  } catch {
    error = undefined;
  }
  return { method: route.method, path: route.path, status: res.status, error };
}

export function routeKey(route: Pick<RouteLiteral, "method" | "path">): string {
  return `${route.method} ${route.path}`;
}
