import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error - ren .mjs uten typer (genererer compose-blokkene)
import { SERVICE_ENV } from "../../../infra/local/service-env.mjs";

/**
 * WP-WIRE1b: de nye flaggene står i riktig container (`SERVICE_ENV`), er AV som standard (compose tom, `.env.example` kun kommentert) og leses kun med eksakt «on». Kjøretidsbeviset er flyttestene
 * (`wpwire1b-memory-links-flow.test.ts`).
 */
const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const raw = (path: string): string => readFileSync(join(ROOT, path), "utf8");
/** Kildekode uten kommentarer: vaktene gjelder KODEN, ikke forklaringene. */
const code = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1");
const FLAGS: Array<{ name: string; services: string[]; readIn: string[] }> = [
  { name: "JARVIS_MEMORY_LINKS", services: ["api", "worker"], readIn: ["apps/api/src/main.ts", "apps/api/src/worker-main.ts"] },
  { name: "JARVIS_SITUATION_OWNER_TENANT", services: ["api"], readIn: ["apps/api/src/main.ts"] },
  { name: "JARVIS_SITUATION_ANOMALY", services: ["api"], readIn: ["apps/api/src/main.ts"] }
];

describe("de nye flaggene: riktig container, compose (tom = av) og `.env.example` (kommentert, AV)", () => {
  it.each(FLAGS)("$name står kun i $services", ({ name, services }) => {
    for (const service of ["api", "worker", "voice", "browser", "migrate"] as const) {
      if (services.includes(service)) expect(SERVICE_ENV[service], `${service}:${name}`).toContain(name);
      else expect(SERVICE_ENV[service], `${service}:${name}`).not.toContain(name);
    }
  });

  it.each(FLAGS)("$name: compose har én tom linje pr. tjeneste og `.env.example` har kun en kommentert AV-linje", ({ name, services }) => {
    const lines = raw("infra/local/docker-compose.yml").split("\n").filter((l) => l.trim().startsWith(`${name}:`)).map((l) => l.trim());
    expect(lines).toEqual(services.map(() => `${name}: "\${${name}:-}"`));
    expect(raw(".env.example").split("\n").filter((l) => l.startsWith(`${name}=`))).toEqual([]);
    expect(raw(".env.example").split("\n").filter((l) => l === `# ${name}=off`)).toHaveLength(1);
  });

  it.each(FLAGS)("$name leses kun i sammensetningene $readIn og kun med eksakt «on» (ingen modul leser env)", ({ name, readIn }) => {
    const walk = (dir: string, out: string[] = []): string[] => {
      for (const entry of readdirSync(dir)) {
        if (["node_modules", "dist", ".git", "test"].includes(entry)) continue;
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) walk(path, out);
        else if (entry.endsWith(".ts")) out.push(path);
      }
      return out;
    };
    const hits = ["apps", "modules", "packages"].flatMap((r) => walk(join(ROOT, r)))
      .filter((f) => new RegExp(`["'\`]${name}["'\`]`).test(code(readFileSync(f, "utf8"))))
      .map((f) => f.slice(ROOT.length).replace(/^\//, ""));
    expect(hits.sort()).toEqual([...readIn].sort());
    for (const file of readIn) {
      // Samme lesing som flagOn i kontrollsenteret: eksakt «on», aldri `!== "off"`.
      expect(code(raw(file)), file).toMatch(new RegExp(`(?:flagOn\\(process\\.env, "${name}"\\)|process\\.env\\["${name}"\\] === "on")`));
    }
  });
});
