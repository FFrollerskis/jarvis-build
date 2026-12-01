import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * WP-AUTH2a fiks-runde 2 (N-2): kildevakt for den betrodde kontekstverdien `classCPipeline`. Den bæres av gatewayens mutasjonskall når klasse C-pipelinen kjører handlingen, og skal leses av NØYAKTIG én transport:
 * `GithubTransport.create_pr` (B-L3-oppslaget). Leser en ny transport den, har flagg AV (og alle kall utenfor pipelinen) en pipeline-avhengig oppførsel som differensialtestene (§9 i runbooken) ikke dekker - da må den
 * få sin egen differensial mot main og stå på listen under bevisst.
 */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    const path = join(dir, name);
    const info = statSync(path);
    if (info.isDirectory()) sourceFiles(path, out);
    else if (/\.(ts|mts|mjs|js)$/.test(name)) out.push(path);
  }
  return out;
}

function allSrcFiles(): string[] {
  const files: string[] = [];
  for (const group of ["modules", "packages", "apps"]) {
    for (const pkg of readdirSync(join(ROOT, group))) {
      const src = join(ROOT, group, pkg, "src");
      try { if (statSync(src).isDirectory()) sourceFiles(src, files); } catch { /* pakken har ingen src */ }
    }
  }
  return files;
}

const rel = (path: string): string => relative(ROOT, path).split(sep).join("/");
/** Kodelinjer (uten hele linjekommentarer og linjer inne i blokkommentarer/JSDoc) som nevner identifikatoren. */
function codeLinesMentioning(text: string, identifier: string): string[] {
  const out: string[] = [];
  let inBlock = false;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (inBlock) { if (trimmed.includes("*/")) inBlock = false; continue; }
    if (trimmed.startsWith("/*")) { if (!trimmed.includes("*/")) inBlock = true; continue; }
    if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue;
    if (line.includes(identifier)) out.push(trimmed);
  }
  return out;
}

describe("N-2: `classCPipeline` i kontekstverdien leses av nøyaktig én transport", () => {
  const files = allSrcFiles();

  it("kun gatewayen (setter), GitHub-transporten (leser) og koblingen (flagget `classCPipeline`-option) nevner identifikatoren i kildekoden", () => {
    const mentioning = files.filter((f) => readFileSync(f, "utf8").includes("classCPipeline")).map(rel).sort();
    expect(mentioning).toEqual(["apps/api/src/class-c-wiring.ts", "modules/tool-gateway/src/gateway.ts", "modules/tool-gateway/src/live-transports.ts"]);
  });

  it("i live-transports.ts finnes identifikatoren i NØYAKTIG én kodelinje, inne i `GithubTransport`: `context?.classCPipeline !== undefined`", () => {
    const file = join(ROOT, "modules/tool-gateway/src/live-transports.ts");
    const text = readFileSync(file, "utf8");
    expect(codeLinesMentioning(text, "classCPipeline")).toEqual(["const pipeline = context?.classCPipeline !== undefined;"]);
    const at = text.indexOf("context?.classCPipeline");
    const start = text.indexOf("export class GithubTransport");
    expect(start).toBeGreaterThan(-1);
    expect(at).toBeGreaterThan(start);
    expect(text.slice(start, at)).not.toMatch(/export class (?!GithubTransport)\w+/); // ingen annen klasse mellom starten av GithubTransport og lesingen
  });

  it("gatewayen setter feltet på nøyaktig ett sted, og bare fra pipelinens modus: `{ ...invocationContext, classCPipeline: classCRun.mode }` bak `classCRun === null ? invocationContext : ...`", () => {
    const text = readFileSync(join(ROOT, "modules/tool-gateway/src/gateway.ts"), "utf8");
    const setters = codeLinesMentioning(text, "classCPipeline: ").filter((line) => line.includes("classCPipeline: classCRun.mode"));
    expect(setters).toEqual(["const mutationContext: ToolInvocationContext = classCRun === null ? invocationContext : { ...invocationContext, classCPipeline: classCRun.mode };"]);
    // mutasjonskallet bruker `mutationContext`; lesingene (`invokeRead`/`classCRead`) bruker den vanlige konteksten
    expect(text).toContain("invokeWithCallSignal(definition.transport, request.action, request.parameters, credential, mutationContext, signal)");
    const readCalls = text.split("\n").filter((line) => line.includes("invokeRead(definition"));
    expect(readCalls.length).toBeGreaterThan(0);
    for (const line of readCalls) { expect(line).toContain("invocationContext"); expect(line).not.toContain("mutationContext"); }
  });
});
