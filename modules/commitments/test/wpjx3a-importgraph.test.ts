import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * WP-JX3a: the module is BUILT_UNWIRED and owns its tables. Nothing outside it imports it (a new importer is a deliberate, visible change to this list), its sources use only the listed dependencies, and
 * the service is the only caller of the store.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const PKG = join(ROOT, "modules", "commitments");
const SCOPE = ["apps", "modules", "packages", "ops", "infra"];
/** Files outside the package that may import it. Empty: a1 wires nothing (a3 adds its composition root here). */
const ALLOWED_IMPORTERS: readonly string[] = [];

const rel = (path: string): string => relative(ROOT, path).split(sep).join("/");
function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.(?:ts|tsx|mts|cts|mjs|cjs|js|jsx)$/.test(name) && !name.endsWith(".d.ts")) out.push(path);
  }
  return out;
}
const importsOf = (path: string): string[] => ts.preProcessFile(readFileSync(path, "utf8"), true, true).importedFiles.map((f) => f.fileName);
const pointsAtPackage = (specifier: string): boolean => specifier === "@jarvis/commitments" || specifier.startsWith("@jarvis/commitments/") || /(^|\/)commitments\/src(\/|$)/.test(specifier) || /(^|\/)modules\/commitments$/.test(specifier);

describe("BUILT_UNWIRED: ingen utenfor pakken importerer forpliktelsesmotoren", () => {
  it("hele repoet (apps, modules, packages, ops, infra) har kun de listede importørene", () => {
    const importers: string[] = [];
    let scanned = 0;
    for (const file of SCOPE.flatMap((dir) => walk(join(ROOT, dir)))) {
      if (file.startsWith(`${PKG}${sep}`)) continue;
      scanned += 1;
      if (!readFileSync(file, "utf8").includes("commitments")) continue;
      if (importsOf(file).some(pointsAtPackage)) importers.push(rel(file));
    }
    expect(scanned).toBeGreaterThan(500);
    expect(importers.sort()).toEqual([...ALLOWED_IMPORTERS]);
  });

  it("kontrollen ser en importør (alle importformene)", () => {
    for (const source of ['import { CommitmentService } from "@jarvis/commitments";', 'export * from "../../modules/commitments/src/index.ts";', 'const m = await import("@jarvis/commitments");', 'const c = require("../commitments/src/service.ts");']) {
      expect(ts.preProcessFile(source, true, true).importedFiles.map((f) => f.fileName).some(pointsAtPackage), source).toBe(true);
    }
    expect(["@jarvis/core", "./commitments.ts", "../src/commitments-view.ts"].some(pointsAtPackage)).toBe(false);
  });
});

describe("pakkens egne grenser", () => {
  const sources = walk(join(PKG, "src")).sort();

  it("kildefilene og inngangen", () => {
    expect(sources.map(rel)).toEqual(["contract", "index", "machine", "ports", "service", "store"].map((n) => `modules/commitments/src/${n}.ts`));
    const pkg = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")) as { exports: Record<string, string>; dependencies: Record<string, string> };
    expect(pkg.exports).toEqual({ ".": "./src/index.ts" });
    expect(Object.keys(pkg.dependencies).sort()).toEqual(["@jarvis/contracts", "@jarvis/core", "@jarvis/memory", "pg", "zod"]);
  });

  it("kildene importerer bare node, zod, pg (type), kontraktene, core, memory og hverandre: ingen leverandør-SDK", () => {
    const allowed = new Set(["node:crypto", "zod", "pg", "@jarvis/contracts", "@jarvis/core", "@jarvis/memory"]);
    for (const file of sources) {
      for (const specifier of importsOf(file)) expect(allowed.has(specifier) || /^\.\/[a-z]+\.ts$/.test(specifier), `${rel(file)}: ${specifier}`).toBe(true);
    }
  });

  it("kun service.ts bruker store.ts, og kun store.ts kjører SQL mot tabellene", () => {
    expect(sources.filter((f) => importsOf(f).includes("./store.ts")).map((f) => rel(f)).sort()).toEqual(["modules/commitments/src/index.ts", "modules/commitments/src/service.ts"]);
    const sqlFiles = sources.filter((f) => /\b(?:FROM|INTO|UPDATE)\s+commitment_(?:items|events|source_links)\b/.test(readFileSync(f, "utf8")));
    expect(sqlFiles.map(rel)).toEqual(["modules/commitments/src/store.ts"]);
  });

  it("ingen ikke-kontekstuell tilkobling: store.ts bruker bare withMemoryTransaction", () => {
    const store = readFileSync(join(PKG, "src", "store.ts"), "utf8");
    expect(store).toContain("withMemoryTransaction(this.pool, tenantId, spaces, fn)");
    expect(store).not.toMatch(/this\.pool\.(?:query|connect)\(/);
  });
});
