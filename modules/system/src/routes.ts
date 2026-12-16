import { readFileSync } from "node:fs";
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
  /** `exact` = literalen står i server.ts (eller en konstant den bruker); `module_sample` = første rute i en delegert rutemodul for et prefiks. */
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
function moduleMethod(source: string, samplePath: string): RouteMethod {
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
    const sample = new RegExp(`"(${escapeRegExp(prefix)}[A-Za-z0-9_/-]*[A-Za-z0-9_])"`).exec(source);
    if (sample?.[1] === undefined) throw new Error(`route_prefix_no_sample:${prefix}:${file}`);
    add(moduleMethod(source, sample[1]), sample[1], "module_sample");
  }
  return [...found.values()].sort((a, b) => (a.path === b.path ? a.method.localeCompare(b.method) : a.path.localeCompare(b.path)));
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
