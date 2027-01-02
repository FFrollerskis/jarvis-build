import { describe, expect, it } from "vitest";
import { OWNER_UI_CATALOG_ENDPOINT, OWNER_UI_ENDPOINTS } from "../../../../apps/api/src/owner-ui/contract.ts";
import { readApiSources, type ApiSourceFile } from "../../src/routes.ts";
import {
  COVERAGE_CATEGORIES, SESSION_ID, coverageViolations, readCoverage, readRepoFile, routeInventory, type CoverageFile, type CoverageInput, type CoverageRow
} from "../support/route-coverage.ts";

/**
 * WP-UI1 (L11): rutedekningen er en skralle. `config/owner-ui/route-coverage.json` klassifiserer HVER rute i `server.ts` og i de delegerte rutemodulene (`owner_ui`, `client`, `webhook`,
 * `edge_agent`, `idp`, `dev`, `deferred` med økt-id og begrunnelse). Vakten feller (a) en ny rute uten rad, (b) en rad uten rute, (c) et økt `deferred`-tall, (d) en `owner_ui`-rad som ikke
 * står i `OWNER_UI_ENDPOINTS`, og hver av dem har en negativ kontroll under (en bevisst brutt kopi av ekte kilde eller ekte fil, aldri en tom stubb).
 *
 * Ratchetene er eksakte (som `flows.guard`): `DEFERRED_MAX` er pinnen. Når en flate-økt bygger sin flate (en rad går fra `deferred` til `owner_ui`) MÅ den senke pinnen i samme commit.
 */
const DEFERRED_MAX = 84; // WP-UI1b: de 12 syn- og ledger-rutene er owner_ui (87 -> 75); WP-EV4: POST /evals/query og /evals/mutate (ingen klient ennå): 75 -> 77; WP-CI1a: de to erfaringsregister-rutene (skjermflaten er WP-CI1b): 77 -> 79; WP-JX5a: POST /telephony/action (ingen klient ennå; kun falsk leverandør): 79 -> 80; WP-JX6a: de to identitetsprofil-rutene (ingen skjermflate ennå) og WP-JX7a: de to kunnskapshull-rutene (sovende; skjermflaten er WP-JX7b): 80 -> 84; WP-MCE1: POST /empire/tier og /empire/tier/change (ingen klient ennå; klasse D-signering finnes ikke i web; flettet inn etter de over): 84 -> 86; WP-CI1b: erfaringsflaten (list/get/stats, rett og glem) er owner_ui: 86 -> 84
const PAGE_PATH = "/owner";

const files: readonly ApiSourceFile[] = readApiSources();
const inventory = routeInventory(files);
const coverage = readCoverage();

function input(overrides: Partial<CoverageInput> = {}): CoverageInput {
  return {
    inventory, coverage, ownerUiEndpoints: OWNER_UI_ENDPOINTS, catalogEndpoint: OWNER_UI_CATALOG_ENDPOINT, pagePath: PAGE_PATH, deferredMax: DEFERRED_MAX, readClientFile: readRepoFile, ...overrides
  };
}

/** Samme kilder med ÉN fil endret (en bevisst brutt kopi; ingenting skrives til disk). */
function withFile(name: string, edit: (text: string) => string): ApiSourceFile[] {
  const found = files.find((f) => f.file === name);
  if (found === undefined) throw new Error(`test_file_missing:${name}`);
  return files.map((f) => (f.file === name ? { file: f.file, text: edit(f.text) } : f));
}

function withRows(edit: (rows: CoverageRow[]) => CoverageRow[]): CoverageFile {
  return { ...coverage, routes: edit([...coverage.routes]) };
}

const replaceRow = (key: string, row: Partial<CoverageRow> & { key?: string }): ((rows: CoverageRow[]) => CoverageRow[]) => (rows) =>
  rows.map((r) => (r.key === key ? ({ ...r, ...row } as CoverageRow) : r));

describe("rutedekning: den ekte filen mot de ekte kildene", () => {
  it("ingen brudd: hver rute har nøyaktig én rad, hver rad har en rute, og alle regler holder", () => {
    expect(coverageViolations(input())).toEqual([]);
  });

  it("uttrekket ser de kjente rutene (ingen tom kontroll): server.ts-ruter, alle fem modultabellene og den prefiksløse minnemodulen", () => {
    for (const key of [
      "POST /session/authorize", "GET /chat", "POST /webhooks/stripe", "POST /owner/surfaces", "GET /owner", "POST /situations/signals/status", "POST /vision/cameras/list", "GET /auth/oidc/callback",
      "POST /tool-ledger/queue", "POST /personal/family/topology", "POST /personal/actions/mutate", "POST /owner/memory-data"
    ]) expect(inventory.keys, key).toContain(key);
    expect(inventory.keys.length).toBeGreaterThan(130);
    expect(inventory.prefixes).toContain("/personal/dav/");
    expect(inventory.delegates).toContain("handleSituationSignalRoute");
  });

  it("kategoriene er de syv lukkede, og alle tall står i filen: deferred-tallet er pinnet eksakt", () => {
    expect([...COVERAGE_CATEGORIES]).toEqual(["owner_ui", "client", "webhook", "edge_agent", "idp", "dev", "deferred"]);
    const count = (category: string): number => coverage.routes.filter((r) => r.category === category).length;
    expect(count("deferred") + coverage.families.filter((f) => f.category === "deferred").length).toBe(DEFERRED_MAX);
    // Flaten som er bygget (UI1a): situasjonsrutene + siden og katalogen. Alt annet er ikke bygget ennå.
    expect(count("owner_ui")).toBe(OWNER_UI_ENDPOINTS.length + 2);
  });

  it("hver owner_ui-rad står i kontrakten og hver kontraktrute er owner_ui (begge retninger av regel d)", () => {
    const ownerUi = coverage.routes.filter((r) => r.category === "owner_ui").map((r) => r.key.slice(r.key.indexOf(" ") + 1)).sort();
    expect(ownerUi).toEqual([...OWNER_UI_ENDPOINTS, OWNER_UI_CATALOG_ENDPOINT, PAGE_PATH].sort());
    expect(SESSION_ID.test("UI1b") && SESSION_ID.test("MC11") && SESSION_ID.test("UNASSIGNED")).toBe(true);
    expect(SESSION_ID.test("UI1a")).toBe(false);
  });
});

describe("rutedekning: negative kontroller (hver regel biter mot en bevisst brutt kopi)", () => {
  it("(a) en ny rute i server.ts uten rad feller vakten", () => {
    const broken = routeInventory(withFile("server.ts", (text) => `${text}\n  if (req.method === "POST" && url.pathname === "/zz-ny-rute") { return; }\n`));
    expect(coverageViolations(input({ inventory: broken }))).toEqual(["uncovered_route:POST /zz-ny-rute"]);
  });

  it("(a) en ny rute i en delegert modultabell uten rad feller vakten (også prefiksløse moduler)", () => {
    const brokenVision = routeInventory(withFile("vision-routes.ts", (text) => `${text}\nconst EKSTRA = "/vision/zz-ny";\n`));
    expect(coverageViolations(input({ inventory: brokenVision }))).toEqual(["uncovered_route:POST /vision/zz-ny"]);
    const brokenMemory = routeInventory(withFile("memory-data.ts", (text) => text.replace('"/owner/memory-data"', '"/owner/memory-data-v2"')));
    expect(coverageViolations(input({ inventory: brokenMemory })).sort()).toEqual(["orphan_row:POST /owner/memory-data", "uncovered_route:POST /owner/memory-data-v2"]);
  });

  it("(a) en ny delegert håndterer og et nytt prefiks uten oppføring feller vakten", () => {
    const delegate = routeInventory(withFile("server.ts", (text) => `${text}\n  const zz = await handleZzRoute(req);\n`));
    expect(coverageViolations(input({ inventory: delegate }))).toEqual(["unknown_delegate:handleZzRoute"]);
    const prefix = routeInventory(withFile("personal-routes.ts", (text) => `${text}\nconst zz = url.pathname.startsWith("/personal/zz/");\n`));
    expect(coverageViolations(input({ inventory: prefix }))).toEqual(["uncovered_prefix:/personal/zz/"]);
  });

  it("(b) en rad uten rute, en duplikatrad og en ugyldig nøkkel feller vakten", () => {
    const extra: CoverageRow = { key: "POST /finnes-ikke", category: "dev", reason: "ingen rute med dette navnet" };
    expect(coverageViolations(input({ coverage: withRows((rows) => [...rows, extra]) }))).toEqual(["orphan_row:POST /finnes-ikke"]);
    const duplicate = coverage.routes[0] as CoverageRow;
    expect(coverageViolations(input({ coverage: withRows((rows) => [...rows, duplicate]) }))).toEqual([`duplicate_row:${duplicate.key}`]);
    expect(coverageViolations(input({ coverage: withRows((rows) => [...rows, { key: "PUT /x", category: "dev", reason: "ugyldig metode i nøkkelen" }]) }))).toEqual(["bad_key:PUT /x"]);
  });

  it("(b) en rutefamilie uten prefiks i koden og en rute som forsvinner fra koden feller vakten", () => {
    const family = { prefix: "/zz/", category: "deferred" as const, session: "UI1e", reason: "finnes ikke i koden lenger" };
    expect(coverageViolations(input({ coverage: { ...coverage, families: [...coverage.families, family] }, deferredMax: DEFERRED_MAX + 1 }))).toEqual(["orphan_family:/zz/"]);
    const gone = routeInventory(withFile("tool-ledger-routes.ts", (text) => text.replaceAll('"/tool-ledger/queue"', '"/tool-ledger/ko"')));
    expect(coverageViolations(input({ inventory: gone })).sort()).toEqual(["orphan_row:POST /tool-ledger/queue", "uncovered_route:POST /tool-ledger/ko"]);
  });

  it("(c) et økt deferred-tall feller vakten, og et senket tall feller også til pinnen er senket (eksakt skralle)", () => {
    const moreDeferred = withRows(replaceRow("POST /chat/jobs", { category: "deferred", session: "UI1c", reason: "flyttet til deferred i en test", evidence: undefined }));
    expect(coverageViolations(input({ coverage: moreDeferred }))).toEqual([`deferred_increased:${DEFERRED_MAX + 1}>${DEFERRED_MAX}`]);
    const fewerDeferred = withRows(replaceRow("POST /brief", { category: "dev", session: undefined, reason: "flyttet ut av deferred i en test" }));
    expect(coverageViolations(input({ coverage: fewerDeferred }))).toEqual([`deferred_pin_stale:${DEFERRED_MAX - 1}<${DEFERRED_MAX}`]);
  });

  it("(d) en owner_ui-rad utenfor kontrakten feller vakten, og en kontraktrute som ikke er owner_ui feller også", () => {
    const outside = withRows(replaceRow("POST /brief", { category: "owner_ui", surface: "situations", session: undefined, reason: undefined }));
    expect(coverageViolations(input({ coverage: outside })).sort()).toEqual([`deferred_pin_stale:${DEFERRED_MAX - 1}<${DEFERRED_MAX}`, "owner_ui_not_in_contract:POST /brief"]);
    const demoted = withRows(replaceRow("POST /situations/signals/status", { category: "client", surface: undefined, evidence: ["apps/web/owner.html"] }));
    expect(coverageViolations(input({ coverage: demoted }))).toEqual(["contract_endpoint_not_owner_ui:/situations/signals/status"]);
    const noSurface = withRows(replaceRow("POST /situations/signals/status", { surface: undefined }));
    expect(coverageViolations(input({ coverage: noSurface }))).toEqual(["owner_ui_surface:POST /situations/signals/status"]);
  });

  it("deferred uten gyldig økt eller begrunnelse, og en økt-id på en ikke-deferred rad, feller vakten", () => {
    expect(coverageViolations(input({ coverage: withRows(replaceRow("POST /brief", { session: "UI1a" })) }))).toEqual(["deferred_session:POST /brief"]);
    expect(coverageViolations(input({ coverage: withRows(replaceRow("POST /brief", { reason: "kort" })) }))).toEqual(["deferred_reason:POST /brief"]);
    expect(coverageViolations(input({ coverage: withRows(replaceRow("GET /health", { session: "UI1b" })) }))).toEqual(["session_on_non_deferred:GET /health"]);
    expect(coverageViolations(input({ coverage: withRows(replaceRow("GET /health", { reason: undefined })) }))).toEqual(["reason_missing:GET /health"]);
    expect(coverageViolations(input({ coverage: withRows(replaceRow("GET /health", { category: "ukjent" as never })) }))).toEqual(["bad_category:GET /health"]);
  });

  it("client uten bevis feller vakten: manglende fil, en fil som ikke kaller ruten, og tom evidens", () => {
    expect(coverageViolations(input({ coverage: withRows(replaceRow("POST /value/query", { evidence: ["apps/web/finnes-ikke.html"] })) }))).toEqual(["client_file_missing:POST /value/query:apps/web/finnes-ikke.html"]);
    expect(coverageViolations(input({ coverage: withRows(replaceRow("POST /value/query", { evidence: ["apps/web/voice.html"] })) }))).toEqual(["client_does_not_call:POST /value/query:apps/web/voice.html"]);
    expect(coverageViolations(input({ coverage: withRows(replaceRow("POST /value/query", { evidence: [] })) }))).toEqual(["client_evidence_missing:POST /value/query"]);
  });

  it("en webhook-rad utenfor /webhooks/ feller vakten", () => {
    expect(coverageViolations(input({ coverage: withRows(replaceRow("POST /brief", { category: "webhook", session: undefined, reason: "påstått webhook uten /webhooks/-sti" })) })).sort()).toEqual([`deferred_pin_stale:${DEFERRED_MAX - 1}<${DEFERRED_MAX}`, "webhook_path:POST /brief"]);
  });

  it("en feil metode i en rad gir både en rute uten rad og en rad uten rute", () => {
    const wrongMethod = withRows(replaceRow("POST /chat", { key: "GET /chat" } as Partial<CoverageRow>));
    const violations = coverageViolations(input({ coverage: wrongMethod })).sort();
    expect(violations).toEqual(["duplicate_row:GET /chat", "uncovered_route:POST /chat"]);
  });
});
