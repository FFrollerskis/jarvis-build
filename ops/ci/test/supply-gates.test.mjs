import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { commitAll, gitRepo, write } from "../../evolution/test/supply-fixtures.mjs";
import { localEnv } from "./helpers.mjs";

/**
 * WP-EV7: portene `install-scripts`, `supply-risk` og `sbom` kjørt GJENNOM selve portkjøreren (`ops/ci/run-gates.mjs --only <id>`) med det innsjekkede manifestet mot et syntetisk git-repo: det CI-steget faktisk kjører.
 * Ingen nettverk: `supply-risk` får bare tilfeller som ikke slår opp noe (ingen ny pakke), siden manifestet starter porten med `--fetch`.
 */
const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const RUNNER = join(ROOT, "ops/ci/run-gates.mjs");
const MANIFEST = join(ROOT, "config/ci/gates.json");
const DIGEST = `sha256:${"a".repeat(64)}`;
const integrity = (n) => `sha512-${String(n).repeat(8)}${"A".repeat(60)}==`;
const lock = (hash = integrity(1)) => [
  "lockfileVersion: '9.0'", "", "importers:", "", "  .:", "    dependencies:", "      dep:", "        specifier: ^1.0.0", "        version: 1.0.0", "",
  "packages:", "", "  dep@1.0.0:", `    resolution: {integrity: ${hash}}`, "", "snapshots:", "", "  dep@1.0.0: {}", ""
].join("\n");

const made = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** Et lite, rent repo med en installert avhengighet uten installasjonsskript og et pinnet basebilde; `base` peker på basiscommiten. */
function repo() {
  const dir = gitRepo({
    "package.json": { name: "x", version: "1.0.0", dependencies: { dep: "^1.0.0" } },
    "pnpm-workspace.yaml": "packages:\n  - \"apps/*\"\n",
    "pnpm-lock.yaml": lock(),
    "app.Dockerfile": `FROM node:22@${DIGEST}\n`,
    "config/ci/install-scripts.json": { schema: "ci-install-scripts/v1", entries: [] },
    ".gitignore": "node_modules/\n",
    "node_modules/.pnpm/dep@1.0.0/node_modules/dep/package.json": { name: "dep", version: "1.0.0" }
  });
  made.push(dir);
  return dir;
}

function gate(dir, id) {
  commitAll(dir, "change");
  const r = spawnSync(process.execPath, [RUNNER, "--manifest", MANIFEST, "--root", dir, "--only", id, "--event", "pull_request", "--no-evidence", "--json"], { encoding: "utf8", env: localEnv({ JARVIS_CI_BASE_REF: "base" }) });
  const evidence = JSON.parse(r.stdout);
  return { code: r.status, status: evidence.gates.find((g) => g.id === id)?.status, out: r.stderr };
}

describe("forsyningsportene gjennom portkjøreren", () => {
  it.each(["install-scripts", "supply-risk", "sbom"])("%s: et rent repo gir PASSED og exit 0", (id) => {
    const r = gate(repo(), id);
    expect([r.code, r.status], r.out).toEqual([0, "PASSED"]);
  }, 60_000);

  it("install-scripts: et installasjonsskript som ikke står i listen gjør porten rød; med oppføringen er den grønn", () => {
    const dir = repo();
    write(dir, { "node_modules/.pnpm/dep@1.0.0/node_modules/dep/package.json": { name: "dep", version: "1.0.0", scripts: { postinstall: "node x.js" } } });
    const red = gate(dir, "install-scripts");
    expect([red.code, red.status], red.out).toEqual([1, "FAILED"]);
    expect(red.out).toContain("script_not_allowed:dep@1.0.0");
    write(dir, { "config/ci/install-scripts.json": { schema: "ci-install-scripts/v1", entries: [{ name: "dep", version: "1.0.0", hooks: ["postinstall"], reason: "syntetisk" }] } });
    expect(gate(dir, "install-scripts").status).toBe("PASSED");
  }, 60_000);

  it("sbom: et upinnet basebilde gjør porten rød", () => {
    const dir = repo();
    write(dir, { "app.Dockerfile": "FROM node:22\n" });
    const r = gate(dir, "sbom");
    expect([r.code, r.status], r.out).toEqual([1, "FAILED"]);
    expect(r.out).toContain("image_unpinned:app.Dockerfile:1");
  }, 60_000);

  it("supply-risk: byttet integritet for samme versjon gjør porten rød (uten registeroppslag)", () => {
    const dir = repo();
    write(dir, { "pnpm-lock.yaml": lock(integrity(2)) });
    const r = gate(dir, "supply-risk");
    expect([r.code, r.status], r.out).toEqual([1, "FAILED"]);
    expect(r.out).toContain("integrity_changed:dep@1.0.0");
  }, 60_000);
});
