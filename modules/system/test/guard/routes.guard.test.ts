import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SERVICE_ENV } from "../../src/profile.ts";
import { SYSTEM_PKG_DIR } from "../../src/paths.ts";
import { PREFIX_MODULES, extractRouteLiterals, routeKey } from "../../src/routes.ts";

/**
 * Rutetrekkeren (XX-01 bygger rutetabellen på den): prøvd mot syntetisk kildetekst, så en endret kodestil i server.ts gir en HØY feil
 * (aldri en stille tom tabell). At trekkeren treffer den ekte server.ts, og at tabellen stemmer med fixturen, bevises av XX-01 mot ekte prosess.
 */

const SERVER = `
  if (req.method === "GET" && url.pathname === "/live") {}
  if (deps.chat && req.method === "POST" && url.pathname === "/chat") {}
  if (deps.org && ((req.method === "POST" && url.pathname === SWITCH_PATH) || (req.method === "GET" && url.pathname === "/orgs"))) {}
  if (deps.recovery && req.method === "POST" && (url.pathname === RECOVERY_REQUEST_PATH || url.pathname === RECOVERY_CONFIRM_PATH)) {}
  const single = url.pathname === "/control/center";
  if (url.pathname.startsWith("/vision/")) {}
  if (url.pathname.startsWith("/auth/oidc/") || url.pathname === LINKS_PATH) {}
  const COMMS_WEBHOOK_ROUTES = new Map<string, Handler>([
    ["/webhooks/aa", handlerA],
    ["/webhooks/bb", handlerB]
  ]);
`;

const MODULES: Record<string, string> = {
  "org-session-routes.ts": 'export const SWITCH_PATH = "/session/switch-org";\n',
  "recovery-routes.ts": 'export const RECOVERY_REQUEST_PATH = "/recovery/request";\nexport const RECOVERY_CONFIRM_PATH = "/recovery/confirm";\n',
  "oidc-routes.ts": 'export const LINKS_PATH = "/auth/oidc/links";\nconst x = path === LINKS_PATH && req.method === "POST";\n',
  "vision-routes.ts": 'if (path === "/vision/frames" && req.method === "GET") {}\n'
};
const read = (file: string): string => {
  const text = MODULES[file];
  if (text === undefined) throw new Error(`stub_missing:${file}`);
  return text;
};

describe("extractRouteLiterals", () => {
  it("trekker ut metode+sti i begge rekkefølger, løser konstanter, tar med webhook-kartet og ett eksempel per delegert modul", () => {
    const keys = extractRouteLiterals(SERVER, read).map(routeKey);
    expect(keys).toEqual(
      [
        "GET /live",
        "POST /chat",
        "POST /session/switch-org",
        "GET /orgs",
        "POST /recovery/request",
        "POST /recovery/confirm",
        "POST /auth/oidc/links",
        "GET /vision/frames",
        "POST /webhooks/aa",
        "POST /webhooks/bb"
      ].sort((a, b) => {
        const [am, ap] = a.split(" ") as [string, string];
        const [bm, bp] = b.split(" ") as [string, string];
        return ap === bp ? am.localeCompare(bm) : ap.localeCompare(bp);
      })
    );
  });

  it("hopper over avledede sannhetsverdier (const x = url.pathname === ...) og merker modulprøver", () => {
    const routes = extractRouteLiterals(SERVER, read);
    expect(routes.map((r) => r.path)).not.toContain("/control/center");
    expect(routes.find((r) => r.path === "/vision/frames")?.kind).toBe("module_sample");
    expect(routes.find((r) => r.path === "/chat")?.kind).toBe("exact");
  });

  it("KASTER når en rutelinje mangler metode (endret kodestil gir aldri en stille tom tabell)", () => {
    expect(() => extractRouteLiterals(SERVER.replace('req.method === "GET" && url.pathname === "/live"', 'url.pathname === "/live"'), read)).toThrow(/^route_extract_no_method:server\.ts:\d+$/);
  });

  it("KASTER når stien står før metoden på linjen (rekkefølgen trekkeren kan lese er metode først, som i server.ts)", () => {
    expect(() => extractRouteLiterals(SERVER.replace('req.method === "GET" && url.pathname === "/live"', 'url.pathname === "/live" && req.method === "GET"'), read)).toThrow(/^route_extract_path_before_method:server\.ts:\d+$/);
  });

  it("KASTER for et delegert prefiks harnessen ikke kjenner, en konstant den ikke finner og et manglende webhook-kart", () => {
    expect(() => extractRouteLiterals(`${SERVER}\n  if (url.pathname.startsWith("/ny-modul/")) {}\n`, read)).toThrow("route_prefix_unmapped:/ny-modul/");
    expect(() => extractRouteLiterals(SERVER.replace("SWITCH_PATH", "UKJENT_PATH"), read)).toThrow("route_constant_unresolved:UKJENT_PATH");
    expect(() => extractRouteLiterals(SERVER.replace("COMMS_WEBHOOK_ROUTES", "ANNET_KART"), read)).toThrow("route_extract_comms_webhook_map_missing");
  });

  it("ingen modulprøve funnet for et kjent prefiks er en feil, ikke en stille utelatelse", () => {
    const empty: Record<string, string> = { ...MODULES, "vision-routes.ts": "// ingen ruter\n" };
    expect(() => extractRouteLiterals(SERVER, (file) => empty[file] ?? "")).toThrow("route_prefix_no_sample:/vision/:vision-routes.ts");
  });

  it("alle prefiksene harnessen kjenner peker på en rutemodul som finnes i api-kildene", () => {
    for (const [prefix, file] of Object.entries(PREFIX_MODULES)) {
      expect(() => readFileSync(join(SYSTEM_PKG_DIR, "..", "..", "apps", "api", "src", file), "utf8"), `${prefix} -> ${file}`).not.toThrow();
    }
  });
});

describe("rutefixturen (test/fixtures/baseline-routes.json) er internt konsistent", () => {
  interface FixtureRoute {
    method: "GET" | "POST";
    path: string;
    status: number;
    error?: string;
    gate?: string;
  }
  const fixture = JSON.parse(readFileSync(join(SYSTEM_PKG_DIR, "test", "fixtures", "baseline-routes.json"), "utf8")) as { routes: FixtureRoute[] };

  it("ingen duplikater, og hver 404-rute har en grunn: et flagg som finnes i SERVICE_ENV for api, eller dev_only", () => {
    const keys = fixture.routes.map(routeKey);
    expect(new Set(keys).size).toBe(keys.length);
    const known = new Set(SERVICE_ENV.api);
    for (const route of fixture.routes.filter((r) => r.status === 404)) {
      expect(route.gate, `${routeKey(route)} er 404 uten gate`).toBeDefined();
      expect(route.gate === "dev_only" || known.has(route.gate as string), `${routeKey(route)}: gate ${String(route.gate)} står ikke i SERVICE_ENV.api`).toBe(true);
    }
  });

  it("de monterte rutene svarer aldri 5xx uten identitet (unntatt «ikke konfigurert» 503 med feilkode)", () => {
    for (const route of fixture.routes.filter((r) => r.status !== 404)) {
      expect([200, 400, 401, 403, 503], routeKey(route)).toContain(route.status);
      if (route.status === 503) expect(route.error, routeKey(route)).toBe("not_configured");
    }
  });
});
