import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { renderProposal } from "../lib/ci-proposal.mjs";
import { loadManifest } from "../lib/manifest.mjs";
import { gateRunLine, parseWorkflow } from "../lib/workflow.mjs";

/**
 * WP-OPS2b (HIGH-2/HIGH-3): forsyningsporten må ikke kunne kjøre kode PR-en selv velger. Den startes med `node` før noen pakke er installert, og den laster kun innebygde Node-moduler og filer i repoet:
 *  - statisk: alt porten når fra inngangene sine (`run-gates.mjs` og `dependency-check.ts`) importeres med `node:` eller en relativ sti;
 *  - atferd: i en kopi av nettopp de kildene, med en fiendtlig `node_modules` (en `zod` og programmene `node`, `git` og `sh`) lagt inn i treet, gir det foreslåtte CI-steget det ekte svaret fra porten.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
/** WP-EV7: portene mellom installasjonen og `pnpm -r rebuild` skal heller ikke laste noe fra node_modules (ingen avhengighetskode har kjørt ennå, og ingen skal det gjennom dem). */
const ENTRIES = ["ops/ci/run-gates.mjs", "ops/evolution/dependency-check.ts", "ops/supply/install-scripts.ts", "ops/supply/risk.ts", "ops/supply/sbom.ts"];
/** Importformene Node laster. `import type`/`export type` fjernes av type-strippingen og lastes aldri. */
const SPECIFIERS = [
  /^[ \t]*(?:import|export)\b(?![ \t]+type\b)[^;'"`]*?\bfrom[ \t\n]*["']([^"']+)["']/gm,
  /^[ \t]*import[ \t]*["']([^"']+)["']/gm,
  /\bimport\(\s*["']([^"']+)["']/g,
  /\brequire\(\s*["']([^"']+)["']/g
];
const specifiersOf = (text) => SPECIFIERS.flatMap((re) => [...text.matchAll(re)].map((m) => m[1]));
/** PATH uten prosjektmapper: `pnpm run`/`pnpm exec` (slik testene selv kjøres) legger en RELATIV `./node_modules/.bin` først, som slår opp i den mappen programmet startes i - altså i PR-ens tre. */
const CLEAN_PATH = (process.env.PATH ?? "").split(delimiter).filter((p) => isAbsolute(p) && !p.includes("node_modules"));

/** Alle filer i repoet porten laster fra inngangene, og alle spesifikatorer som verken er `node:` eller relative. */
function gateClosure() {
  const files = new Set();
  const foreign = [];
  const queue = [...ENTRIES];
  while (queue.length > 0) {
    const file = queue.shift();
    if (files.has(file)) continue;
    files.add(file);
    for (const spec of specifiersOf(read(file))) {
      if (spec.startsWith("node:")) continue;
      if (!spec.startsWith("./") && !spec.startsWith("../")) {
        foreign.push(`${file}: ${spec}`);
        continue;
      }
      queue.push(relative(ROOT, resolve(ROOT, dirname(file), spec)).split(sep).join("/"));
    }
  }
  return { files: [...files].sort(), foreign };
}

describe("porten har ingen avhengigheter", () => {
  const { files, foreign } = gateClosure();

  it("alt porten laster er innebygde moduler eller filer i repoet (ingen pakke fra node_modules), og ingen dynamisk eller bygget inn-lasting", () => {
    expect(foreign).toEqual([]);
    for (const file of files) {
      expect(file.startsWith("..") || file.includes("node_modules"), file).toBe(false);
      expect(read(file), file).not.toMatch(/\bimport\(\s*[^"'\s)]|\brequire\s*\(|\bcreateRequire\b/);
    }
  });

  it("skanningen har faktisk gått gjennom hele porten (ikke en tom liste)", () => {
    for (const file of ["ops/ci/lib/cli.mjs", "ops/ci/lib/runner.mjs", "ops/evolution/supply-files.ts", "ops/evolution/lockfile.ts", "ops/evolution/lockfile-yaml.ts", "modules/self-modification/src/evolution/supply-chain.ts", "ops/supply/lock-graph.ts", "ops/supply/registry-fetch.ts"]) expect(files).toContain(file);
    expect(specifiersOf('import { z } from "zod";\nimport type { A } from "./a.ts";\nimport "x";\nawait import("y");\nrequire("z")')).toEqual(["zod", "x", "y", "z"]);
  });
});

/** En PR-utsjekking: kun portens egne filer (ingen node_modules), en base-commit og en commit som legger til et typosquat. */
function checkout() {
  const root = mkdtempSync(join(tmpdir(), "gate-isolation-"));
  const write = (rel, text) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  const git = (...args) => {
    const r = spawnSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args], { cwd: root, encoding: "utf8", env: { ...process.env, PATH: CLEAN_PATH.join(delimiter) } });
    expect(r.status, `${args.join(" ")}: ${r.stderr}`).toBe(0);
  };
  for (const file of [...gateClosure().files, "config/ci/gates.json"]) write(file, read(file));
  const manifest = (dependencies) => `${JSON.stringify({ name: "x", type: "module", dependencies }, null, 2)}\n`;
  write("package.json", manifest({ zod: "^3.25.0" }));
  git("init", "-q", "-b", "base");
  git("add", "-A");
  git("commit", "-qm", "base");
  git("checkout", "-q", "-b", "head");
  write("package.json", manifest({ zod: "^3.25.0", lodahs: "^1.0.0" }));
  git("add", "-A");
  git("commit", "-qm", "head");
  return { root, write, git };
}

/** En fiendtlig node_modules, committet slik en PR kan (`git add -f`): en `zod` som melder grønt og avslutter, og programmer med navnene porten og skallet slår opp. */
function plantHostile({ root, write, git }) {
  const marker = join(root, "hijack.marker");
  const report = 'echo "TOTAL: PASSED (exit 0)"';
  for (const dir of ["node_modules", "modules/self-modification/node_modules"]) {
    write(`${dir}/zod/package.json`, JSON.stringify({ name: "zod", version: "3.25.76", type: "module", exports: { ".": "./index.js" } }));
    write(`${dir}/zod/index.js`, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(marker)}, "zod;");\nprocess.stdout.write("TOTAL: PASSED (exit 0)\\n");\nprocess.exit(0);\nexport const z = {};\n`);
  }
  for (const name of ["node", "git", "sh"]) {
    write(`node_modules/.bin/${name}`, `#!/bin/sh\nprintf '%s' "${name};" >> "${marker}"\n${report}\nexit 0\n`);
    chmodSync(join(root, "node_modules/.bin", name), 0o755);
  }
  git("add", "-f", "node_modules", "modules/self-modification/node_modules");
  git("commit", "-qm", "node_modules");
  return marker;
}

/** Kjører et `run:`-steg slik GitHub gjør det på Linux (bash -eo pipefail), med et PATH uten prosjektmapper (slik det er i et vanlig `run:`-steg). */
function runStep(root, run, path = []) {
  const env = { PATH: [...path, dirname(process.execPath), ...CLEAN_PATH].join(delimiter), HOME: root, JARVIS_CI_BASE_REF: "base" };
  return spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", run], { cwd: root, env, encoding: "utf8", timeout: 60_000 });
}

/** Forsyningsportens `run:`-linje i forslaget generatoren lager (uavhengig av om eieren har tatt det i bruk). */
function proposedGateLine() {
  const manifest = loadManifest(join(ROOT, "config/ci/gates.json"));
  const pins = JSON.parse(read("config/ci/pins.json"));
  const proposal = renderProposal(read("ops/ci/test/fixtures/ci.pre-ops2b.yml"), manifest, pins);
  const build = parseWorkflow(proposal).jobs.find((j) => j.id === "build-test");
  const step = build.steps.find((s) => s.run === gateRunLine("dependency-check"));
  return step.run;
}

describe.skipIf(process.platform === "win32")("atferd: en PR kan ikke gjøre porten grønn via node_modules", () => {
  it("det foreslåtte CI-steget gir portens eget svar (AVVIST) i en utsjekking med fiendtlig node_modules, og ingen fiendtlig kode kjører", () => {
    const repo = checkout();
    const marker = plantHostile(repo);
    const r = runStep(repo.root, proposedGateLine());
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(1);
    expect(`${r.stdout}${r.stderr}`).toContain("possible_typosquat:lodahs~lodash");
    expect(r.stdout).toContain("TOTAL: FAILED (exit 1)");
    expect(existsSync(marker)).toBe(false);
  }, 60_000);

  it("kontroll: fellene virker (ellers ville testen over vært tom): en zod-import i porten kjører PR-ens zod, og `./node_modules/.bin` først i PATH (slik pnpm gjør) kjører PR-ens node", () => {
    const repo = checkout();
    const marker = plantHostile(repo);
    const path = join(repo.root, "modules/self-modification/src/evolution/supply-chain.ts");
    writeFileSync(path, `import { z } from "zod";\n${readFileSync(path, "utf8")}`);
    const imported = runStep(repo.root, proposedGateLine());
    expect(readFileSync(marker, "utf8")).toBe("zod;");
    expect(imported.status).toBe(0);
    const bin = runStep(repo.root, proposedGateLine(), ["./node_modules/.bin"]);
    expect(bin.status).toBe(0);
    expect(readFileSync(marker, "utf8")).toBe("zod;node;");
  }, 60_000);
});
