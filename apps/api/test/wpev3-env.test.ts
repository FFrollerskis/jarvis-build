import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error - ren .mjs uten typer (genererer compose-blokkene)
import { SERVICE_ENV } from "../../../infra/local/service-env.mjs";
import { RADAR_PERSIST_FLAG, radarPersistProblems } from "../src/evolution-radar-wiring.ts";

/**
 * WP-EV3 punkt 9: KOBLINGEN er flagget og er minst mulig. Kildevakter (filene leses som tekst) som låser at:
 *  - `JARVIS_EV_RADAR_PERSIST` står kun i api sitt manifest, i compose og i `.env.example` (kommentert, AV), og leses KUN i koblingen;
 *  - `main.ts` har ett tillegg (koblingen gis til `createRadarState`) og importerer aldri pakken;
 *  - `apps/worker` kjenner verken flagget, koblingen eller pakken, og bare api er avhengig av den.
 * Kjøretidsbeviset (ekte Postgres, hele kjeden) er `wpev3-flow-db.test.ts`.
 */
const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const raw = (path: string): string => readFileSync(join(ROOT, path), "utf8");
/** Kildekode uten kommentarer: vaktene gjelder KODEN, ikke forklaringene. */
const code = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1");
const read = (path: string): string => code(raw(path));
const MAIN = read("apps/api/src/main.ts");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name === ".git" || name === "var") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.(ts|mjs|js)$/.test(name)) out.push(path);
  }
  return out;
}
const sources = (...roots: string[]): string[] => roots.flatMap((r) => walk(join(ROOT, r))).filter((f) => !f.includes("/test/"));
const rel = (file: string): string => file.slice(ROOT.length);

describe("variabelen: kun api, compose og `.env.example` (kommentert, AV)", () => {
  it("står i api sitt manifest og ingen annen tjeneste får den", () => {
    expect(SERVICE_ENV.api).toContain(RADAR_PERSIST_FLAG);
    for (const service of ["worker", "voice", "browser", "migrate"] as const) expect(SERVICE_ENV[service], service).not.toContain(RADAR_PERSIST_FLAG);
  });

  it("compose har nøyaktig én linje med tom standardverdi, og `.env.example` dokumenterer den kun som kommentar", () => {
    const compose = raw("infra/local/docker-compose.yml").split("\n").filter((l) => l.trim().startsWith(`${RADAR_PERSIST_FLAG}:`));
    expect(compose.map((l) => l.trim())).toEqual([`${RADAR_PERSIST_FLAG}: "\${${RADAR_PERSIST_FLAG}:-}"`]);
    const example = raw(".env.example").split("\n").filter((l) => l.includes(RADAR_PERSIST_FLAG));
    expect(example).toEqual([`# ${RADAR_PERSIST_FLAG}=off`]);
  });

  it("den bokstavelige variabelen står i kode KUN i koblingen (aldri i `main.ts`, `worker` eller en annen kildefil)", () => {
    const users = sources("apps", "modules", "packages", "ops").filter((f) => read(rel(f)).includes(`"${RADAR_PERSIST_FLAG}"`));
    expect(users.map(rel)).toEqual(["apps/api/src/evolution-radar-wiring.ts"]);
    expect(MAIN).not.toContain(RADAR_PERSIST_FLAG);
  });
});

describe("main.ts, worker og avhengigheter", () => {
  it("`main.ts` gir koblingen til `createRadarState` med eier-tenanten, én gang, og importerer aldri pakken", () => {
    expect(MAIN.match(/radarPersistenceOrExit\(/g)).toHaveLength(1);
    expect(MAIN).toContain("const evolutionRadar = createRadarState(process.env, {}, radarPersistenceOrExit(process.env, pool, owner.tenant_id));");
    expect(MAIN).not.toMatch(/@jarvis\/evolution-radar/);
  });

  it("bakgrunnsprosessen (`worker-main.ts`) kjenner verken flagget, koblingen eller pakken: sveip og lagring finnes kun i api-prosessen", () => {
    const worker = read("apps/api/src/worker-main.ts");
    expect(worker.length).toBeGreaterThan(1000);
    expect(worker).not.toMatch(/evolution-radar|JARVIS_EV_RADAR|radarPersistence/);
  });

  it("bare api er avhengig av pakken", () => {
    const api = JSON.parse(raw("apps/api/package.json")) as { dependencies: Record<string, string> };
    expect(api.dependencies["@jarvis/evolution-radar"]).toBe("workspace:*");
    for (const app of readdirSync(join(ROOT, "apps")).filter((a) => a !== "api")) {
      let manifest: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> } = {};
      try {
        manifest = JSON.parse(raw(`apps/${app}/package.json`)) as typeof manifest;
      } catch {
        continue; // en app uten package.json har ingen avhengigheter
      }
      expect(Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }), app).not.toContain("@jarvis/evolution-radar");
    }
  });
});

describe("radarPersistProblems: kun eksakt `on` er PÅ", () => {
  it("usatt, tom og `off` = AV uten problemer (også uten tenant); `on` krever tenant; alt annet er en feil", () => {
    for (const value of [undefined, "", "off"]) expect(radarPersistProblems({ [RADAR_PERSIST_FLAG]: value }, undefined), String(value)).toEqual([]);
    expect(radarPersistProblems({ [RADAR_PERSIST_FLAG]: "on" }, "t-eier")).toEqual([]);
    expect(radarPersistProblems({ [RADAR_PERSIST_FLAG]: "on" }, undefined)).toEqual(["ev3_radar_tenant_missing"]);
    expect(radarPersistProblems({ [RADAR_PERSIST_FLAG]: "on" }, "   ")).toEqual(["ev3_radar_tenant_missing"]);
    for (const value of ["On", "ON", "Off", "true", "false", "1", "0", "on ", " on", "enforce", "observe", "yes"]) {
      expect(radarPersistProblems({ [RADAR_PERSIST_FLAG]: value }, "t-eier"), JSON.stringify(value)).toEqual(["ev3_radar_flag_invalid"]);
    }
  });
});
