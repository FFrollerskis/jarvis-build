import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error - ren .mjs uten typer (genererer compose-blokkene)
import { SERVICE_ENV } from "../../../infra/local/service-env.mjs";
import { CONTROL_CENTER_FLAGS, CONTROL_FEATURE_FLAGS } from "../src/control-center/shared.ts";

/**
 * WP-H3 (JARVIS-060): KOBLINGEN av eierens eksport/slettplan/sletting er flagget og er ikke et modellverktøy. Kildevakter (filene leses som tekst) som låser at:
 *  - flagget `JARVIS_CONTROL_CENTER_MEMORY_ERASURE` er et enkeltfunksjonsflagg (ikke et senterflagg), står kun i api sitt manifest, i compose og i `.env.example` - og leses KUN i `main.ts` (via `flagOn`, eksakt `on`);
 *  - `main.ts` bygger tjenesten KUN under flagget og gir den til serveren og kontrollsentrene KUN via en betinget spredning (AV = ingen nøkkel = identisk med main);
 *  - `server.ts` har ÉN rutegren, bak `deps.memoryData`, kun for POST, og gir ruten de EKSISTERENDE portene (`authedRequest`, `requireOwner`, `stepUpDenial`) - ingen egen eier- eller step-up-logikk;
 *  - ruten er aldri et verktøy: ingen modul under `modules/` kjenner den, ingen verktøydefinisjon bruker den, og ingen av de nye filene skriver filer, starter prosesser eller kaller ut på nettet;
 *  - eier-porten i main.ts er uendret (to `ownerGate:`, låst av `e1-review-m3-owner-gate.test.ts`): H3 la ikke til en tredje. (Predikatet brukes i tillegg av «ny samtale», WP-SECFIX5b.)
 * Kjøretidsbeviset (ekte HTTP, ekte grants, ekte Postgres) er `wph3-memory-data-routes-db.test.ts`; hele sammensetningen (ekte main.ts) er flyttesten.
 */
const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
/** Kildekode uten kommentarer: vaktene gjelder KODEN, ikke forklaringene i filhodene (samme grep som `e1-review-m3-owner-gate.test.ts`). */
const raw = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const code = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1");
const read = (path: string): string => code(readFileSync(join(ROOT, path), "utf8"));
const MAIN = read("apps/api/src/main.ts");
const SERVER = read("apps/api/src/server.ts");
const ROUTES = read("apps/api/src/memory-data-routes.ts");
const SERVICE = read("apps/api/src/memory-data.ts");
const EXPORTER = read("modules/memory/src/export-json.ts");
const MARKDOWN = read("modules/memory/src/export-markdown.ts");
const PLAN = read("modules/erasure/src/memory-data-plan.ts");
const REGISTER = read("apps/api/src/control-center/register.ts");
const FLAG = "JARVIS_CONTROL_CENTER_MEMORY_ERASURE";

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name === ".git") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (name.endsWith(".ts") || name.endsWith(".mjs")) out.push(path);
  }
  return out;
}

describe("flagget: ett enkeltfunksjonsflagg, kun i api, kun lest i main.ts", () => {
  it("`CONTROL_FEATURE_FLAGS.memoryErasure` er flagget og ikke et senterflagg; det står i api sitt manifest, compose og `.env.example`, og `.env.example` har det TOMT (AV)", () => {
    expect(CONTROL_FEATURE_FLAGS.memoryErasure).toBe(FLAG);
    expect(Object.values(CONTROL_CENTER_FLAGS)).not.toContain(FLAG);
    expect(SERVICE_ENV.api).toContain(FLAG);
    for (const service of ["worker", "voice", "browser", "migrate"] as const) expect(SERVICE_ENV[service], service).not.toContain(FLAG);
    expect(raw("infra/local/docker-compose.yml").split("\n").filter((l) => l.trim().startsWith(`${FLAG}:`))).toHaveLength(1);
    const example = raw(".env.example").split("\n").filter((l) => l.includes(FLAG));
    expect(example.length).toBeGreaterThan(0);
    for (const line of example) expect(line, line).not.toMatch(new RegExp(`^${FLAG}=\\S`));
  });

  it("flagget leses KUN i main.ts (som `flagOn(process.env, CONTROL_FEATURE_FLAGS.memoryErasure)`) og dobbeltsjekkes av registeret - ingen annen kildefil leser miljøet for det", () => {
    const sources = walk(join(ROOT, "apps")).concat(walk(join(ROOT, "modules"))).filter((f) => !f.includes("/test/") && !f.includes("/node_modules/"));
    // den bokstavelige miljøvariabelen finnes i KODE kun der flagget defineres
    expect(sources.filter((f) => code(readFileSync(f, "utf8")).includes(FLAG)).map((f) => f.slice(ROOT.length)).sort()).toEqual(["apps/api/src/control-center/shared.ts"]);
    // og flaggobjektets felt brukes kun av main.ts (bygger tjenesten) og registeret (dobbeltsjekk) - ellers kun definisjonen
    expect(sources.filter((f) => code(readFileSync(f, "utf8")).includes("CONTROL_FEATURE_FLAGS.memoryErasure")).map((f) => f.slice(ROOT.length)).sort()).toEqual(["apps/api/src/control-center/register.ts", "apps/api/src/main.ts"]);
    expect(MAIN.match(/flagOn\(process\.env, CONTROL_FEATURE_FLAGS\.memoryErasure\)/g)).toHaveLength(1);
    expect(REGISTER).toMatch(/flagOn\(wiring\.env, CONTROL_FEATURE_FLAGS\.memoryErasure\) && wiring\.memoryDataRoute === true/);
  });
});

describe("main.ts: tjenesten og koblingen bygges KUN under flagget, og AV er identisk med main", () => {
  it("`memoryData` er `undefined` uten flagget; tjenesten bygges med ekte ErasureService (samme policy og embedding som resten), og spres betinget til server og kontrollsentre", () => {
    // WP-WIRE1a: Markdown-visningen gis ruten KUN under sitt eget flagg (eksakt «on»), i den samme byggingen - uten det er objektet som før.
    expect(MAIN).toMatch(/const memoryData = flagOn\(process\.env, CONTROL_FEATURE_FLAGS\.memoryErasure\)\s*\n\s*\? \{ service: new MemoryDataService\(\{ pool, exporter: new MemoryJsonExporter\(pool\), erasure: new ErasureService\(pool, policy, memoryEmbedding\) \}\), \.\.\.\(flagOn\(process\.env, MEMORY_EXPORT_MARKDOWN_FLAG\) \? \{ renderMarkdown: renderMemoryExportMarkdown \} : \{\}\) \}\s*\n\s*: undefined;/);
    expect(MAIN.match(/\.\.\.\(memoryData \? \{ memoryData \} : \{\}\)/g)).toHaveLength(1);
    expect(MAIN.match(/\.\.\.\(memoryData \? \{ memoryDataRoute: true as const \} : \{\}\)/g)).toHaveLength(1);
    expect(MAIN.match(/\bmemoryData\b/g)?.length).toBe(4);
    expect(MAIN.match(/\bMEMORY_EXPORT_MARKDOWN_FLAG\b/g)?.length).toBe(2);
    expect(MAIN.match(/\brenderMemoryExportMarkdown\b/g)?.length).toBe(2);
    expect(MAIN).toContain('import { MEMORY_EXPORT_MARKDOWN_FLAG, MemoryDataService } from "./memory-data.ts";');
    expect(MAIN).toContain('import { ErasureService } from "@jarvis/erasure";');
  });

  it("H3 la IKKE til en ny eier-port i main.ts: fortsatt nøyaktig to `ownerGate:`, predikatet brukes ellers bare av jobblesingen, «ny samtale» og kostbeløp til eieren, og ingen egen eier- eller step-up-sammenligning i de nye filene", () => {
    expect(MAIN.match(/\bownerGate\s*:/g)).toHaveLength(2);
    // WP-SECFIX6 (R10), WP-SECFIX5b og WP-VIS1: de andre bruksstedene er `TaskService`-lesingen (`mayReadAllTasks`), kontekstgrensens `newConversationAllowed` (låst av `e1-review-m3-owner-gate.test.ts`) og `isCostOwner`; ingen av dem er en port for minnerutene.
    expect(MAIN.match(/ownerPredicate\(/g)).toHaveLength(5);
    expect(MAIN.match(/newConversationAllowed: ownerPredicate\(ownerAuthority\),/g)).toHaveLength(1);
    for (const [name, source] of [["memory-data-routes.ts", ROUTES], ["memory-data.ts", SERVICE]] as const) {
      expect(source, name).not.toMatch(/ownerPredicate|resolveAuthorityMode|"SOVEREIGN"|owner_person_id|ownerGate/);
      expect(source, name).not.toMatch(/OWNER_STEP_UP_CHANNELS|auth_strength\s*[!=]==/);
    }
  });
});

describe("server.ts: ÉN rutegren bak `deps.memoryData`, kun POST, med de EKSISTERENDE portene", () => {
  it("rutegrenen finnes én gang, er betinget av `deps.memoryData` og POST, og gir ruten `authedRequest`, `requireOwner` og `stepUpDenial`", () => {
    expect(SERVER.match(/handleMemoryDataRoute\(/g)).toHaveLength(1);
    const start = SERVER.indexOf("if (deps.memoryData && req.method === \"POST\") {");
    expect(start).toBeGreaterThan(-1);
    const block = SERVER.slice(start, SERVER.indexOf("if (handled) return;", start) + 30);
    expect(block).toContain("handleMemoryDataRoute(req, url.pathname, deps.memoryData, {");
    expect(block).toContain("authed: (keys, maxBytes) => authedRequest(req, res, deps, keys, maxBytes)");
    expect(block).toContain("requireOwner: (identity, subject) => requireOwner(res, deps, identity, subject)");
    expect(block).toContain("stepUp: (identity, action) => stepUpDenial(identity, action)");
    expect(SERVER).toContain('import { handleMemoryDataRoute, type MemoryDataApiDeps } from "./memory-data-routes.ts";');
    expect(SERVER).toMatch(/memoryData\?: MemoryDataApiDeps;/);
    // serveren kjenner verken tjenesten, slettetjenesten eller eksportøren direkte
    expect(SERVER).not.toMatch(/MemoryDataService|ErasureService|MemoryJsonExporter/);
  });

  it("rutefilen importerer kun typer fra node:http og de to egne modulene - ingen database, ingen filsystem, ingen verktøyport", () => {
    const imports = [...ROUTES.matchAll(/^import (?:type )?[^"]* from "([^"]+)"/gm)].map((m) => m[1]);
    expect(imports.sort()).toEqual(["./memory-data.ts", "@jarvis/contracts", "node:http"]);
    expect(ROUTES).not.toMatch(/\bpg\b|ToolGateway|fetch\(/);
  });
});

describe("ikke et modellverktøy, ingen fil, ingen utgående kall", () => {
  it("ingen modul under modules/ kjenner ruten eller tjenesten, og ingen verktøydefinisjon bruker verktøy-id-en `memory_data` (kun eier-porten og revisjonen gjør det)", () => {
    const modulesFiles = walk(join(ROOT, "modules")).filter((f) => !f.includes("/test/"));
    for (const file of modulesFiles) {
      const raw = code(readFileSync(file, "utf8"));
      // WP-E3PP: `constitution.ts` nevner tjenestefilen kun som beskyttet sonde (en tekststreng i listen over filer selvendring ikke får røre, ingen import og intet kall); nøyaktig den ene strengen tas bort.
      const isProtectedPathList = file.endsWith("/modules/self-modification/src/constitution.ts");
      const probe = '"apps/api/src/memory-data.ts"';
      if (isProtectedPathList) expect(raw.split(probe).length - 1, "kun selve sonden").toBe(1);
      const text = isProtectedPathList ? raw.replace(probe, '""') : raw;
      expect(text, file.slice(ROOT.length)).not.toMatch(/memory-data\.ts|MemoryDataService|MEMORY_DATA_PATH|MEMORY_DATA_TOOL_ID|\/owner\/memory-data/);
      expect(text, file.slice(ROOT.length)).not.toMatch(/tool_id:\s*"memory_data"/);
    }
    const apiSrc = walk(join(ROOT, "apps/api/src"));
    const toolDefinitionFiles = apiSrc.filter((f) => /tool-definitions|toolDefinitions|ToolDefinition/.test(code(readFileSync(f, "utf8"))) && /memory_data|MEMORY_DATA/.test(code(readFileSync(f, "utf8"))));
    expect(toolDefinitionFiles).toEqual([]);
  });

  it("eksportør, visning, plan, tjeneste og rute skriver ingen fil, starter ingen prosess og kaller ikke ut på nettet - eksporten finnes kun i svaret", () => {
    for (const [name, source] of [["export-json.ts", EXPORTER], ["export-markdown.ts", MARKDOWN], ["memory-data-plan.ts", PLAN], ["memory-data.ts", SERVICE], ["memory-data-routes.ts", ROUTES]] as const) {
      expect(source, name).not.toMatch(/node:fs|node:child_process|node:net|node:dgram|node:worker_threads|writeFile|createWriteStream|appendFile|process\.stdout\.write/);
      expect(source, name).not.toMatch(/\bfetch\(|XMLHttpRequest|https?\.request|new WebSocket/);
      expect(source, name).not.toMatch(/process\.env/);
    }
  });

  it("de eneste loggene er `console.error` med fast melding og tenant-id (aldri innhold, feilmelding eller person)", () => {
    for (const [name, source] of [["export-json.ts", EXPORTER], ["memory-data-plan.ts", PLAN], ["memory-data.ts", SERVICE], ["memory-data-routes.ts", ROUTES]] as const) {
      const logs = [...source.matchAll(/console\.[a-z]+\(([^\n]*)\)/g)].map((m) => m[1] as string);
      for (const line of logs) {
        expect(line, `${name}: ${line}`).toMatch(/^JSON\.stringify\(\{ msg: "memory_data_[a-z_]+"(?:, type)?(?:, tenant_id: identity\.tenant_id)? \}\)$/);
        expect(line, `${name}: ${line}`).not.toMatch(/\.message|\.stack|content|person_id|body/);
      }
    }
  });

  it("nye filer finnes og er TypeScript uten kommentar-avsluttere i strenger (kildevakter i server.ts/main.ts er naive)", () => {
    for (const path of ["apps/api/src/memory-data.ts", "apps/api/src/memory-data-routes.ts", "modules/memory/src/export-json.ts", "modules/erasure/src/memory-data-plan.ts"]) expect(existsSync(join(ROOT, path)), path).toBe(true);
    const mainNew = MAIN.split("\n").filter((l) => /memoryData|MemoryDataService|ErasureService|MemoryJsonExporter/.test(l));
    const serverNew = SERVER.split("\n").filter((l) => /memoryData|MemoryDataApiDeps|handleMemoryDataRoute|WP-H3 \(JARVIS-060\)/.test(l));
    for (const line of [...mainNew, ...serverNew]) {
      expect(line, line).not.toContain("*/");
      expect(line, line).not.toMatch(/\/\*/);
    }
  });
});
