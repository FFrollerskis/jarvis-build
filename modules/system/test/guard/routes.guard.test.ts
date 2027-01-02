import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SERVICE_ENV } from "../../src/profile.ts";
import { SYSTEM_PKG_DIR } from "../../src/paths.ts";
import { PREFIX_MODULES, ROUTING_TOKENS, countOccurrences, extractRouteLiterals, pathLiterals, readApiSources, routeKey, sweepLiterals } from "../../src/routes.ts";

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

  it("KASTER for et webhook-kart uten ett eneste oppslag (tomt kart er en feil, ikke «ingen webhook-ruter»), mens ett oppslag er nok", () => {
    const emptied = SERVER.replace(/\["\/webhooks\/aa", handlerA\],\s*\["\/webhooks\/bb", handlerB\]/, "");
    expect(emptied).not.toBe(SERVER);
    expect(() => extractRouteLiterals(emptied, read)).toThrow("route_extract_comms_webhook_map_empty");
    const one = SERVER.replace(/,\s*\["\/webhooks\/bb", handlerB\]/, "");
    expect(one).not.toBe(SERVER);
    expect(extractRouteLiterals(one, read).some((r) => r.path === "/webhooks/aa")).toBe(true);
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

/**
 * RASK RUTEVAKT (standard-suiten, ingen prosess): den ekte `server.ts` mot fixturen. Før dette kjørte sammenligningen kun i XX-01 (som ikke er
 * i standard-suiten), og en rute skrevet i en stil trekkeren ikke forstår (switch, alias, `endsWith`, tabell, regex, `req.url`, `Map.set` etter
 * konstruksjon) ga uendret trekkerutdata og dermed ingen feil. Vakten har tre ledd som til sammen dekker det: (1) trekkeren gir nøyaktig fixturens
 * ruter, (2) antall forekomster av rutetokenene i `server.ts` er pinnet, (3) stilvarianter prøvd mot den ekte filen viser hva som fanges hvor.
 */
const PINNED_SERVER_TOKENS: Readonly<Record<string, number>> = { pathname: 103, "req.url": 2, COMMS_WEBHOOK_ROUTES: 3 }; // WP-EV4: /evals/query og /evals/mutate (flagg JARVIS_EV_EVAL_RUNS); WP-CI1a: `url.pathname` til den delegerte håndtereren for /owner/experience-ledger (flagg JARVIS_CI_EXPERIENCE); WP-JX5a: /telephony/action og /webhooks/telephony/events (flagg JARVIS_TELEPHONY); WP-JX6a: `url.pathname` til den delegerte håndtereren for /owner/identity-profile (flagg JARVIS_IDENTITY_PROFILE); WP-JX7a: tilsvarende for /owner/knowledge-gaps (flagg JARVIS_KNOWLEDGE_GAP); WP-MCE1: `url.pathname` til den delegerte håndtereren for /empire/tier (av som standard): 101 + 1 (JX6a) + 1 (MCE1) = 103

const ROUTE_ANCHOR = '  if (req.method === "GET" && url.pathname === "/live") {';

describe("rask rutevakt: den ekte server.ts mot rutefixturen", () => {
  const sources = readApiSources();
  const sourceOf = (file: string): string => {
    const found = sources.find((entry) => entry.file === file);
    if (found === undefined) throw new Error(`api_source_missing:${file}`);
    return found.text;
  };
  const serverText = sourceOf("server.ts");
  const fixtureKeys = new Set((JSON.parse(readFileSync(join(SYSTEM_PKG_DIR, "test", "fixtures", "baseline-routes.json"), "utf8")) as { routes: Array<{ method: "GET" | "POST"; path: string }> }).routes.map(routeKey));

  /** Hvorfor den raske vakten ville felt en (endret) server.ts og modulkilder; tom liste = vakten er stille. */
  function fastVerdict(server: string, reader: (file: string) => string): string[] {
    const reasons: string[] = [];
    for (const token of ROUTING_TOKENS) {
      if (countOccurrences(server, token) !== PINNED_SERVER_TOKENS[token]) reasons.push(`token:${token}`);
    }
    try {
      const keys = extractRouteLiterals(server, reader).map(routeKey);
      if (keys.some((key) => !fixtureKeys.has(key)) || [...fixtureKeys].some((key) => !keys.includes(key))) reasons.push("keys");
    } catch (error) {
      reasons.push(`loud:${(error as Error).message.split(":")[0]}`);
    }
    return reasons;
  }

  it("trekkeren gir NØYAKTIG fixturens ruter for den ekte server.ts (ny eller fjernet rute uten oppdatert fixture feiler her, ikke bare i XX-01)", () => {
    const code = extractRouteLiterals(serverText).map(routeKey);
    expect(code.filter((key) => !fixtureKeys.has(key))).toEqual([]);
    expect([...fixtureKeys].filter((key) => !code.includes(key))).toEqual([]);
    expect(code.length).toBe(fixtureKeys.size);
    expect(fixtureKeys.size).toBe(91); // 87 + `/evals/query` og `/evals/mutate` (WP-EV4) + `/telephony/action` og `/webhooks/telephony/events` (WP-JX5a)
  });

  it("antall forekomster av rutetokenene i server.ts er pinnet (en stilendring i rutingen flytter minst ett tall)", () => {
    expect(Object.keys(PINNED_SERVER_TOKENS)).toEqual([...ROUTING_TOKENS]);
    for (const token of ROUTING_TOKENS) {
      expect(
        countOccurrences(serverText, token),
        `server.ts har endret antall «${token}» (pinnet ${PINNED_SERVER_TOKENS[token]}): en rute er lagt til, fjernet eller skrevet i en ny stil. Les endringen, sjekk at rutetrekkeren (src/routes.ts) fortsatt forstår stilen, oppdater test/fixtures/baseline-routes.json og tallet i denne vakten.`
      ).toBe(PINNED_SERVER_TOKENS[token]);
    }
  });

  it("den ekte server.ts og de ekte modulene gir en stille hurtigvakt", () => {
    expect(fastVerdict(serverText, sourceOf)).toEqual([]);
    expect(serverText.includes(ROUTE_ANCHOR), "forankringen for stilvariantene finnes ikke lenger i server.ts").toBe(true);
  });

  interface Variant {
    readonly id: string;
    /** Kode satt inn rett foran forankringen i server.ts. */
    readonly code?: string;
    /** Eller: tekst lagt til i en delegert rutemodul. */
    readonly module?: { readonly file: string; readonly append: string };
    /** Sti-literalen varianten legger til (sweepen skal se den), eller undefined når varianten ikke har en sti-streng. */
    readonly literal: string | undefined;
    /** Fanger den raske vakten (tokentall, nøkler eller høylytt trekkerfeil) varianten? */
    readonly fast: boolean;
    readonly note: string;
  }
  const VARIANTS: readonly Variant[] = [
    { id: "V1", code: '  if (req.method === "GET" && url.pathname == "/sys-probe-v1") { return json(res, 200, { ok: true }); }\n', literal: "/sys-probe-v1", fast: true, note: "løs likhet" },
    { id: "V2", code: '  switch (url.pathname) { case "/sys-probe-v2": return json(res, 200, { ok: true }); default: break; }\n', literal: "/sys-probe-v2", fast: true, note: "switch/case" },
    { id: "V3", code: '  const pAlias = url.pathname;\n  if (req.method === "GET" && pAlias === "/sys-probe-v3") { return json(res, 200, { ok: true }); }\n', literal: "/sys-probe-v3", fast: true, note: "alias" },
    { id: "V4", code: '  const probeV4Path = "/sys-probe-v4";\n  if (req.method === "POST" && url.pathname === probeV4Path) { return json(res, 200, { ok: true }); }\n', literal: "/sys-probe-v4", fast: true, note: "sti i en variabel med små bokstaver" },
    { id: "V5", code: '  if (req.method === "GET" && url.pathname.endsWith("/sys-probe-v5")) { return json(res, 200, { ok: true }); }\n', literal: "/sys-probe-v5", fast: true, note: "endsWith" },
    { id: "V6", code: '  if (req.method === "GET" && ["/sys-probe-v6a", "/sys-probe-v6b"].includes(url.pathname)) { return json(res, 200, { ok: true }); }\n', literal: "/sys-probe-v6a", fast: true, note: "liste med includes" },
    { id: "V7", code: '  const { pathname: pn7 } = url;\n  if (req.method === "GET" && pn7 === "/sys-probe-v7") { return json(res, 200, { ok: true }); }\n', literal: "/sys-probe-v7", fast: true, note: "destrukturert pathname" },
    { id: "V8", code: '  const ROUTE_TABLE_V8: Record<string, () => void> = { "/sys-probe-v8": () => json(res, 200, { ok: true }) };\n  if (ROUTE_TABLE_V8[url.pathname] !== undefined) { return ROUTE_TABLE_V8[url.pathname]!(); }\n', literal: "/sys-probe-v8", fast: true, note: "rutetabell" },
    { id: "V9", code: '  if (req.method === "GET" && /^\\/sys-probe-v9\\/\\d+$/.test(url.pathname)) { return json(res, 200, { ok: true }); }\n', literal: undefined, fast: true, note: "regex (ingen sti-streng: kun den raske vakten ser den)" },
    { id: "V10", code: '  if (req.method === "PUT" && url.pathname === "/sys-probe-v10") { return json(res, 200, { ok: true }); }\n', literal: "/sys-probe-v10", fast: true, note: "kun PUT (høylytt i trekkeren; sweepen sonderer kun GET og POST)" },
    { id: "V11", code: '  if (\n    req.method === "POST" &&\n    url.pathname === "/sys-probe-v11"\n  ) { return json(res, 200, { ok: true }); }\n', literal: "/sys-probe-v11", fast: true, note: "betingelse over flere linjer" },
    { id: "V12", code: '  if (req.method === "GET" && req.url === "/sys-probe-v12") { return json(res, 200, { ok: true }); }\n', literal: "/sys-probe-v12", fast: true, note: "req.url" },
    { id: "V13", code: '  COMMS_WEBHOOK_ROUTES.set("/webhooks/comms/sys-probe-v13", COMMS_WEBHOOK_ROUTES.get("/webhooks/comms/slack")!);\n', literal: "/webhooks/comms/sys-probe-v13", fast: true, note: "Map.set etter konstruksjon" },
    { id: "V14", module: { file: "vision-routes.ts", append: '\n  if (path === "/vision/sys-probe-v14" && req.method === "POST") {}\n' }, literal: "/vision/sys-probe-v14", fast: false, note: "ny rute inne i en delegert modul (kjent hull for den raske vakten; modulene utenfor MOUNTED_PREFIXES er umonterte i baseline)" },
    { id: "V15", module: { file: "personal-routes.ts", append: '\n  if (url.pathname === "/personal/sys-probe-v15") {}\n' }, literal: "/personal/sys-probe-v15", fast: false, note: "som V14, i personal-routes" },
    { id: "V16", code: '  if (url.pathname.startsWith("/sys-new-module/")) { return json(res, 200, { ok: true }); }\n', literal: "/sys-new-module/", fast: true, note: "nytt delegert prefiks (høylytt: ukjent prefiks)" },
    { id: "V17", code: '  if (req.method === "GET" && url.pathname === "/sys-probe-v17") { return json(res, 200, { ok: true }); }\n', literal: "/sys-probe-v17", fast: true, note: "kontroll: den vanlige stilen trekkeren forstår" },
    { id: "V18", module: { file: "tool-ledger-routes.ts", append: '\n  if (path === "/tool-ledger/sys-probe-v18") {}\n' }, literal: "/tool-ledger/sys-probe-v18", fast: true, note: "ny rute inne i en montert delegert modul (MOUNTED_PREFIXES)" }
  ];

  for (const variant of VARIANTS) {
    it(`${variant.id} (${variant.note}): hurtigvakten ${variant.fast ? "feller" : "feller IKKE"} varianten, og sweepen ${variant.literal === undefined ? "ser ingen literal" : "ser literalen"}`, () => {
      const modifiedServer = variant.code === undefined ? serverText : serverText.replace(ROUTE_ANCHOR, `${variant.code}${ROUTE_ANCHOR}`);
      expect(modifiedServer === serverText, "varianten må faktisk endre kilden").toBe(variant.code === undefined);
      const reader = (file: string): string => (variant.module !== undefined && file === variant.module.file ? `${sourceOf(file)}${variant.module.append}` : sourceOf(file));
      expect(fastVerdict(modifiedServer, reader).length > 0).toBe(variant.fast);
      const base = sweepLiterals(sources);
      const changed = sweepLiterals(sources.map((entry) => ({ file: entry.file, text: entry.file === "server.ts" ? modifiedServer : reader(entry.file) })));
      if (variant.literal === undefined) expect(changed).toEqual(base);
      else {
        expect(base, "literalen finnes allerede i den ekte kilden").not.toContain(variant.literal);
        expect(changed).toContain(variant.literal);
      }
    });
  }
});

describe("literal-sweepens hjelpere", () => {
  it("pathLiterals tar sti-lignende strenger i alle tre hermetegn og hopper over alt annet", () => {
    const text = [
      'a("/alpha/beta") b(\'/gamma\') c(`/delta-x.y`)',
      'd("/") e("/1/2") f("relative/path") g("/med ${tom}") h("/blandet\') i("/x" + "/y")'
    ].join("\n");
    expect(pathLiterals(text)).toEqual(["/alpha/beta", "/gamma", "/delta-x.y", "/x", "/y"]);
  });

  it("sweepLiterals gir unike, sorterte literaler på tvers av filer", () => {
    expect(
      sweepLiterals([
        { file: "a.ts", text: 'x("/b") y("/a") z("/b")' },
        { file: "b.ts", text: 'q("/c") r("/a")' }
      ])
    ).toEqual(["/a", "/b", "/c"]);
  });

  it("readApiSources leser alle api-kilder rekursivt (også undermapper), og sweepen dekker hver rute i fixturen unntatt rotstien", () => {
    const sources = readApiSources();
    expect(sources.length).toBeGreaterThan(100);
    expect(sources.some((entry) => entry.file.startsWith("control-center/"))).toBe(true);
    expect(sources.every((entry) => entry.file.endsWith(".ts") && !entry.file.endsWith(".test.ts"))).toBe(true);
    const literals = new Set(sweepLiterals(sources));
    const paths = (JSON.parse(readFileSync(join(SYSTEM_PKG_DIR, "test", "fixtures", "baseline-routes.json"), "utf8")) as { routes: Array<{ path: string }> }).routes.map((route) => route.path);
    expect(paths.filter((path) => path !== "/" && !literals.has(path))).toEqual([]);
    expect(literals.size).toBeGreaterThan(150);
  });

  it("readApiSources tar kun *.ts-FILER (rekursivt, sortert): ikke json/md/txt, og ikke en mappe som heter noe.ts", () => {
    const dir = mkdtempSync(join(tmpdir(), "jarvis-sys-guard-src-"));
    try {
      mkdirSync(join(dir, "sub"));
      mkdirSync(join(dir, "mappe.ts"));
      writeFileSync(join(dir, "b.ts"), 'x("/b")');
      writeFileSync(join(dir, "a.ts"), 'x("/a")');
      writeFileSync(join(dir, "data.json"), '{"p":"/json"}');
      writeFileSync(join(dir, "README.md"), '"/md"');
      writeFileSync(join(dir, "sub", "c.ts"), 'x("/c")');
      writeFileSync(join(dir, "sub", "notat.txt"), '"/txt"');
      writeFileSync(join(dir, "mappe.ts", "d.ts"), 'x("/d")');
      expect(readApiSources(dir)).toEqual([
        { file: "a.ts", text: 'x("/a")' },
        { file: "b.ts", text: 'x("/b")' },
        { file: "mappe.ts/d.ts", text: 'x("/d")' },
        { file: "sub/c.ts", text: 'x("/c")' }
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("countOccurrences teller ikke-overlappende forekomster og avviser et tomt token", () => {
    expect(countOccurrences("pathname x pathname", "pathname")).toBe(2);
    expect(countOccurrences("aaaa", "aa")).toBe(2);
    expect(countOccurrences("ingenting", "pathname")).toBe(0);
    expect(() => countOccurrences("x", "")).toThrow("count_occurrences_empty_token");
  });
});
