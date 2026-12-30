import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { DiagnosticProjectionResult } from "@jarvis/diagnostics";
// @ts-expect-error - ren .mjs uten typer (genererer compose-blokkene)
import { SERVICE_ENV } from "../../../infra/local/service-env.mjs";
import {
  createDiagnosticIndexLoop, parseDiagnosticIndexConfig, DIAGNOSTIC_INDEX_BATCH_DEFAULT, DIAGNOSTIC_INDEX_DRAIN_DEADLINE_MS, DIAGNOSTIC_INDEX_INTERVAL_MS_DEFAULT,
  DIAGNOSTIC_INDEX_INTERVAL_MS_MAX, DIAGNOSTIC_INDEX_INTERVAL_MS_MIN, DIAGNOSTIC_INDEX_MEMORY_SPACE
} from "../src/diagnostic-index-wiring.ts";

/**
 * WP-DX3a: flagg, konfigurasjon og kjøre-løkke for diagnoseindeksen, og KOBLINGEN av variablene til riktig container. Kjøretidsbeviset (ekte Postgres, ekte komposisjon) er
 * `dx3a-diagnostic-index-flight.test.ts`.
 */
const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const raw = (path: string): string => readFileSync(join(ROOT, path), "utf8");
/** Kildekode uten kommentarer: vaktene gjelder KODEN, ikke forklaringene. */
const code = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1");
const FLAG = "JARVIS_DIAGNOSTIC_INDEX_ENABLED";
const INTERVAL = "JARVIS_DIAGNOSTIC_INDEX_INTERVAL_MS";
const BATCH = "JARVIS_DIAGNOSTIC_INDEX_BATCH";
const NAMES = [FLAG, INTERVAL, BATCH];
const EMPTY: DiagnosticProjectionResult = { examined: 0, matched: 0, insufficient: 0, edges: 0, failed: 0 };

describe("variablene: kun api, compose og `.env.example` (kommentert, AV)", () => {
  it("alle tre står i api sitt manifest og ingen annen tjeneste får dem", () => {
    for (const name of NAMES) {
      expect(SERVICE_ENV.api, name).toContain(name);
      for (const service of ["worker", "voice", "browser", "migrate"] as const) expect(SERVICE_ENV[service], `${service} ${name}`).not.toContain(name);
    }
  });

  it("compose har nøyaktig én linje per variabel, tom som standard", () => {
    const compose = raw("infra/local/docker-compose.yml").split("\n");
    for (const name of NAMES) {
      const lines = compose.filter((l) => l.trim().startsWith(`${name}:`));
      expect(lines, name).toHaveLength(1);
      expect(lines[0]?.trim(), name).toBe(`${name}: "\${${name}:-}"`);
    }
  });

  it("`.env.example` dokumenterer alle, kun som kommentar, med AV som oppgitt standard", () => {
    const example = raw(".env.example").split("\n");
    for (const name of NAMES) for (const line of example.filter((l) => l.includes(name))) expect(line, line).not.toMatch(new RegExp(`^\\s*${name}=\\S`));
    expect(example).toContain(`# ${FLAG}=false`);
    expect(example).toContain(`# ${INTERVAL}=30000`);
    expect(example).toContain(`# ${BATCH}=50`);
  });

  it("de bokstavelige variabelnavnene leses kun i koblingen (ikke i main.ts, worker-main.ts eller en annen kildefil)", () => {
    const walk = (dir: string, out: string[] = []): string[] => {
      for (const name of readdirSync(dir)) {
        if (name === "node_modules" || name === "dist" || name === ".git" || name === "test") continue;
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path, out);
        else if (/\.ts$/.test(name)) out.push(path);
      }
      return out;
    };
    const files = ["apps", "modules", "packages"].flatMap((r) => walk(join(ROOT, r)));
    for (const name of NAMES) {
      const hits = files.filter((f) => code(readFileSync(f, "utf8")).includes(`"${name}"`)).map((f) => f.slice(ROOT.length).replace(/^\//, ""));
      expect(hits, name).toEqual(["apps/api/src/diagnostic-index-wiring.ts"]);
    }
  });

  it("main.ts starter prosjektoren nøyaktig én gang, etter incident-produsentene, med eierens tenant og prosessmiljøet (kjøretidsbeviset er `dx3a-diagnostic-index-boot.test.ts`)", () => {
    const main = code(raw("apps/api/src/main.ts"));
    const calls = [...main.matchAll(/startDiagnosticIndexProjector\(([^;]*)\);/g)].map((m) => m[1]!.replace(/\s+/g, " ").trim());
    expect(calls).toEqual(["{ pool, env: process.env, tenantId: owner.tenant_id }"]);
    expect(main.indexOf("startDiagnosticIndexProjector({")).toBeGreaterThan(main.indexOf("startApiIncidentProducers({"));
  });

  it("koblingsfilen har ingen SQL og ingen leverandør-SDK: all datatilgang går gjennom `@jarvis/diagnostics`", () => {
    const wiring = code(raw("apps/api/src/diagnostic-index-wiring.ts"));
    expect(wiring).not.toMatch(/\b(SELECT|INSERT|UPDATE|DELETE)\b/);
    expect([...wiring.matchAll(/from "([^"]+)"/g)].map((m) => m[1]).sort()).toEqual(["@jarvis/core", "@jarvis/diagnostics", "pg"]);
  });
});

describe("konfigurasjonen: AV som standard og fail-closed", () => {
  it("kun eksakt «true» slår på; alt annet er av og leser ingenting annet (også ugyldige verdier)", () => {
    for (const value of [undefined, "", "false", "TRUE", "True", "1", "yes", "on", " true", "true "]) {
      expect(parseDiagnosticIndexConfig({ [FLAG]: value, [INTERVAL]: "tull", [BATCH]: "-3" }), String(value)).toEqual({ enabled: false, intervalMs: DIAGNOSTIC_INDEX_INTERVAL_MS_DEFAULT, batch: DIAGNOSTIC_INDEX_BATCH_DEFAULT });
    }
  });

  it("påslått: standardverdier (30 000 ms, 50) når de andre mangler eller er tomme; grensene (5000 og 600000 ms, 1 og 500) godtas", () => {
    expect([DIAGNOSTIC_INDEX_INTERVAL_MS_DEFAULT, DIAGNOSTIC_INDEX_BATCH_DEFAULT, DIAGNOSTIC_INDEX_INTERVAL_MS_MIN, DIAGNOSTIC_INDEX_INTERVAL_MS_MAX]).toEqual([30_000, 50, 5_000, 600_000]);
    expect(parseDiagnosticIndexConfig({ [FLAG]: "true" })).toEqual({ enabled: true, intervalMs: 30_000, batch: 50 });
    expect(parseDiagnosticIndexConfig({ [FLAG]: "true", [INTERVAL]: "", [BATCH]: "  " })).toEqual({ enabled: true, intervalMs: 30_000, batch: 50 });
    expect(parseDiagnosticIndexConfig({ [FLAG]: "true", [INTERVAL]: "5000", [BATCH]: "1" })).toEqual({ enabled: true, intervalMs: 5_000, batch: 1 });
    expect(parseDiagnosticIndexConfig({ [FLAG]: "true", [INTERVAL]: "600000", [BATCH]: "500" })).toEqual({ enabled: true, intervalMs: 600_000, batch: 500 });
  });

  it("påslått med en ugyldig verdi KASTER (oppstartsfeil), aldri en stille NaN-timer; feilteksten er avkortet", () => {
    for (const value of ["4999", "600001", "abc", "1.5", "-1", "Infinity", "30s"]) {
      expect(() => parseDiagnosticIndexConfig({ [FLAG]: "true", [INTERVAL]: value }), value).toThrow(/JARVIS_DIAGNOSTIC_INDEX_INTERVAL_MS ugyldig/);
    }
    for (const value of ["0", "501", "x", "2.5", "-1"]) {
      expect(() => parseDiagnosticIndexConfig({ [FLAG]: "true", [BATCH]: value }), value).toThrow(/JARVIS_DIAGNOSTIC_INDEX_BATCH ugyldig/);
    }
    let message = "";
    try {
      parseDiagnosticIndexConfig({ [FLAG]: "true", [INTERVAL]: "z".repeat(500) });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("ugyldig");
    expect(message.length).toBeLessThan(200);
  });

  it("hendelsene leses i det samme rommet produsentene skriver til", () => {
    expect(DIAGNOSTIC_INDEX_MEMORY_SPACE).toBe("business");
  });
});

describe("kjøre-løkken", () => {
  it("aldri to runder samtidig; en rolig runde er stille, en runde med arbeid logger kun tall; `stop` venter på den pågående runden og starter aldri en ny", async () => {
    const lines: Array<Record<string, unknown>> = [];
    let release: (r: DiagnosticProjectionResult) => void = () => undefined;
    let calls = 0;
    const loop = createDiagnosticIndexLoop({ intervalMs: 5_000, log: (l) => lines.push(l), run: () => { calls += 1; return new Promise((resolve) => { release = resolve; }); } });
    const first = loop.tick();
    expect(await loop.tick()).toBeNull();
    expect(lines).toEqual([{ msg: "diagnostic_index_skipped_overlap" }]);
    let stopped = false;
    const stopping = loop.stop().then(() => { stopped = true; });
    await new Promise((r) => setTimeout(r, 20));
    expect(stopped).toBe(false);
    release({ examined: 2, matched: 1, insufficient: 1, edges: 3, failed: 0 });
    await stopping;
    expect(await first).toMatchObject({ examined: 2 });
    expect(lines.at(-1)).toEqual({ msg: "diagnostic_index_run", examined: 2, matched: 1, insufficient: 1, edges: 3, failed: 0 });
    expect(await loop.tick()).toBeNull();
    expect(calls).toBe(1);

    const quiet: Array<Record<string, unknown>> = [];
    const idle = createDiagnosticIndexLoop({ intervalMs: 5_000, log: (l) => quiet.push(l), run: async () => EMPTY });
    expect(await idle.tick()).toEqual(EMPTY);
    expect(quiet).toEqual([]);
    for (const partial of [{ edges: 1 }, { failed: 1 }, { examined: 1 }]) {
      const one = createDiagnosticIndexLoop({ intervalMs: 5_000, log: (l) => quiet.push(l), run: async () => ({ ...EMPTY, ...partial }) });
      await one.tick();
    }
    expect(quiet).toHaveLength(3);
  });

  it("en feil i en runde kastes aldri ut, logger kun feilklasse og SQLSTATE (aldri meldingen), og løkken virker videre", async () => {
    const lines: Array<Record<string, unknown>> = [];
    let fail = true;
    const marker = ["hemmelig", "tekst", "fra", "databasen"].join(" ");
    const loop = createDiagnosticIndexLoop({
      intervalMs: 5_000, log: (l) => lines.push(l),
      run: async () => { if (fail) throw Object.assign(new Error(marker), { code: "42P01" }); return { ...EMPTY, examined: 1 }; }
    });
    expect(await loop.tick()).toBeNull();
    expect(lines).toEqual([{ msg: "diagnostic_index_error", error: "Error", code: "42P01" }]);
    expect(JSON.stringify(lines)).not.toContain("databasen");
    const odd = createDiagnosticIndexLoop({ intervalMs: 5_000, log: (l) => lines.push(l), run: async () => { throw Object.assign(new TypeError(marker), { code: marker }); } });
    await odd.tick();
    expect(lines.at(-1)).toEqual({ msg: "diagnostic_index_error", error: "TypeError" });
    fail = false;
    expect(await loop.tick()).toMatchObject({ examined: 1 });
  });

  it("nedstengingsfristen er begrenset og positiv", () => {
    expect(DIAGNOSTIC_INDEX_DRAIN_DEADLINE_MS).toBeGreaterThanOrEqual(1_000);
    expect(DIAGNOSTIC_INDEX_DRAIN_DEADLINE_MS).toBeLessThanOrEqual(10_000);
  });
});
