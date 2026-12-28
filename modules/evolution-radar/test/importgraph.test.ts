import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { RADAR_KINDS as contractKinds } from "@jarvis/contracts";
import { RADAR_KINDS as zoneKinds } from "@jarvis/self-modification/radar";

/**
 * WP-EV3 (DoD 7): KILDEVAKT. Lagret radarstoff leses KUN av lese-porten (`reader.ts`, koder og tall), skrivelaget (digest-oppslag) og eier-sletting. Modellgatewayen og verktøygatewayen importerer aldri radarmodulen, og modulen
 * importerer aldri dem: lagret tekst kan aldri nå en prompt eller gi verktøyautoritet. Radartypene har ÉN definisjon (sonen re-eksporterer kontraktens).
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const PKG = join(ROOT, "modules", "evolution-radar");

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (/\.(ts|tsx|mts|cts|mjs|js|sql|sh)$/.test(entry)) out.push(full);
  }
  return out;
}
const rel = (file: string): string => relative(ROOT, file).split("\\").join("/");
const SOURCE_ROOTS = ["apps", "modules", "packages", "ops", "infra"].map((d) => join(ROOT, d));
const sourceFiles = SOURCE_ROOTS.flatMap(walk).filter((f) => !rel(f).includes("/test/"));

function specifiers(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier !== undefined && ts.isStringLiteralLike(node.moduleSpecifier)) out.push(node.moduleSpecifier.text);
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      const arg = node.arguments[0];
      out.push(arg !== undefined && ts.isStringLiteralLike(arg) ? arg.text : "<computed>");
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

const code = (file: string): boolean => /\.(ts|tsx|mts|cts|mjs|js)$/.test(file);

describe("ingen vei fra radarlageret til modell eller verktøy", () => {
  it("modulen importerer bare kontrakter, kjerne, sikkerhetssonen, pg og node", () => {
    const allowed = /^(\.|node:|@jarvis\/contracts$|@jarvis\/core$|@jarvis\/self-modification\/radar$|pg$|zod$)/;
    for (const file of walk(join(PKG, "src"))) {
      for (const specifier of specifiers(file)) expect(specifier, `${rel(file)} -> ${specifier}`).toMatch(allowed);
    }
  });

  it("modellgatewayen, verktøygatewayen, policy og kjernen importerer aldri radarmodulen", () => {
    const forbidden = ["modules/model-gateway", "modules/tool-gateway", "modules/policy", "modules/core", "modules/memory", "modules/context", "modules/self-modification", "packages/contracts"];
    for (const root of forbidden) {
      for (const file of walk(join(ROOT, root)).filter(code)) {
        for (const specifier of specifiers(file)) expect(specifier, `${rel(file)} -> ${specifier}`).not.toMatch(/evolution-radar(\/src|$)|@jarvis\/evolution-radar/);
      }
    }
  });

  it("tabellnavnene forekommer kun i migrasjonen, lese-porten, skrivelaget og eier-slettingen", () => {
    const mentions = sourceFiles.filter((f) => /evolution_radar_(items|opportunities)/.test(readFileSync(f, "utf8"))).map(rel).sort();
    expect(mentions).toEqual([
      "modules/core/src/db/migrations/286_evolution_radar.sql",
      // Slettekatalogen: navnene står der som beholdt ved person-omfang (ren funksjon uten databasetilgang).
      "modules/erasure/src/memory-data-plan.ts",
      "modules/erasure/src/plan.ts",
      "modules/evolution-radar/src/reader.ts",
      "modules/evolution-radar/src/store.ts"
    ]);
  });

  it("lese-porten leser aldri tittel, sammendrag eller fakta", () => {
    const reader = readFileSync(join(PKG, "src", "reader.ts"), "utf8");
    const sql = [...reader.matchAll(/"SELECT[^"]*"|`SELECT[^`]*`/g)].map((m) => m[0]).join(" ");
    expect(sql).toContain("FROM evolution_radar_items");
    expect(sql).not.toMatch(/\b(title|summary|facts|source_url|source_name|subject_key|findings)\b/);
  });

  it("skrivelaget leser kun koder og id-er (digest-oppslag, køens status og varsel-ID/økosystem ved tilbaketrekking)", () => {
    const store = readFileSync(join(PKG, "src", "store.ts"), "utf8");
    const selects = [...store.matchAll(/SELECT [A-Za-z0-9_, ]+ FROM evolution_radar_[a-z]+/g)].map((m) => m[0]);
    expect(selects.sort()).toEqual([
      "SELECT 1 FROM evolution_radar_items",
      "SELECT item_id, opportunity_type, primary_status, status FROM evolution_radar_opportunities",
      "SELECT item_id, trust FROM evolution_radar_items"
    ]);
    expect([...new Set([...store.matchAll(/facts->>'([a-z_]+)'/g)].map((m) => m[1]))].sort()).toEqual(["advisory_id", "ecosystem"]);
    expect(store).not.toMatch(/(SELECT|WHERE|AND|OR)[^\n]*\bi\.(title|summary|source_url|findings)\b/);
  });

  it("apps/ importerer radarmodulen kun i radar-hentingen og koblingen (ingen annen importør; rapporten får tall via `RadarState`)", () => {
    const importers = walk(join(ROOT, "apps"))
      .filter((f) => code(f) && !rel(f).includes("/test/"))
      .filter((f) => specifiers(f).some((s) => s.startsWith("@jarvis/evolution-radar")))
      .map(rel)
      .sort();
    expect(importers).toEqual(["apps/api/src/evolution-radar-wiring.ts", "apps/api/src/evolution-radar.ts"]);
  });

  it("radartypene har ÉN definisjon: sonen re-eksporterer kontraktens", () => {
    expect(zoneKinds).toBe(contractKinds);
    const defines = sourceFiles.filter((f) => code(f) && /const RADAR_KINDS\s*[:=]/.test(readFileSync(f, "utf8"))).map(rel);
    expect(defines).toEqual(["packages/contracts/src/evolution-radar.ts"]);
  });
});
