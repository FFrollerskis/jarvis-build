import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { localEnv } from "./helpers.mjs";

/**
 * WP-OPS2b (B4/B1): funnklassene til dependency-check kjørt GJENNOM selve portkjøreren (`ops/ci/run-gates.mjs --only dependency-check`) mot et midlertidig git-repo.
 * Det er dette CI-steget (`pnpm ci:gates --only dependency-check`) faktisk kjører; en funnklasse som ikke gjør porten rød er ikke vernet. Syntetiske filer, ingen nettverk.
 * Hemmelighetslignende verdier settes sammen under kjøring og skal aldri finnes i noen utdata (tekst eller bevis).
 */
const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const RUNNER = join(ROOT, "ops/ci/run-gates.mjs");
const MANIFEST = join(ROOT, "config/ci/gates.json");
const KEY = ["_auth", "Token"].join("");
const SECRET = ["synthetic", "value", "not", "a", "secret"].join("-");

const integrity = (n) => `sha512-${String(n).repeat(8)}${"A".repeat(60)}==`;
const lock = (packages) => {
  const all = { "zod@3.25.76": integrity(1), ...packages };
  return [
    "lockfileVersion: '9.0'", "", "importers:", "", "  .:", "    dependencies:", "      zod:", "        specifier: ^3.25.0", "        version: 3.25.76", "", "packages:", "",
    ...Object.entries(all).flatMap(([key, hash]) => [`  ${key}:`, `    resolution: {integrity: ${hash}}`, ""]),
    "snapshots:", "",
    ...Object.keys(all).flatMap((key) => [`  ${key}: {}`, ""])
  ].join("\n");
};
const WORKSPACE = ["packages:", '  - "apps/*"', '  - "modules/*"', ""].join("\n");

const git = (dir, ...args) => spawnSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
function write(dir, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}
function repo() {
  const dir = mkdtempSync(join(tmpdir(), "dep-gate-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "config", "user.name", "t");
  write(dir, { "package.json": JSON.stringify({ name: "x", dependencies: { zod: "^3.25.0" } }), "pnpm-workspace.yaml": WORKSPACE, "pnpm-lock.yaml": lock({}) });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  git(dir, "branch", "base");
  return dir;
}

/** Kjører porten `dependency-check` gjennom kjøreren. Bevis på stdout (`--json`), ingen bevisfil. Endringen committes først: i CI ligger den i en commit, ikke i arbeidstreet. */
function gate(dir, { event = "pull_request", baseRef = "base" } = {}) {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "--allow-empty", "-m", "change");
  const env = localEnv({ JARVIS_CI_BASE_REF: baseRef });
  const r = spawnSync(process.execPath, [RUNNER, "--manifest", MANIFEST, "--root", dir, "--only", "dependency-check", "--event", event, "--no-evidence", "--json"], { encoding: "utf8", env });
  let evidence = null;
  try { evidence = JSON.parse(r.stdout); } catch { evidence = null; }
  return { code: r.status, evidence, gate: evidence?.gates?.find((g) => g.id === "dependency-check"), all: `${r.stdout}\n${r.stderr}` };
}

describe("dependency-check gjennom portkjøreren", () => {
  it("ren gren: porten er PASSED og totalen er PASSED (exit 0)", () => {
    const r = gate(repo());
    expect(r.code).toBe(0);
    expect(r.gate).toMatchObject({ status: "PASSED", blocking: true, exit_code: 0 });
    expect(r.evidence.total_status).toBe("PASSED");
  });

  it("vanlig avhengighetsendring med lockfil (kun registerpakker) holder porten grønn", () => {
    const dir = repo();
    write(dir, { "package.json": JSON.stringify({ name: "x", dependencies: { zod: "^3.25.0", "left-pad": "^1.3.0" } }), "pnpm-lock.yaml": lock({ "left-pad@1.3.0": integrity(4) }) });
    const r = gate(dir);
    expect(r.code).toBe(0);
    expect(r.gate.status).toBe("PASSED");
  });

  it.each([
    ["lockfile_only_change", (dir) => write(dir, { "pnpm-lock.yaml": lock({ "left-pad@1.3.0": integrity(4) }) })],
    ["ikke-register-oppløsning i lockfilen", (dir) => write(dir, {
      "package.json": JSON.stringify({ name: "x", dependencies: { zod: "^3.25.0", p: "^1.0.0" } }),
      "pnpm-lock.yaml": lock({}).replace("snapshots:", "  p@1.0.0:\n    resolution: {integrity: " + integrity(5) + ", tarball: 'https://elsewhere.invalid/p.tgz'}\n\nsnapshots:")
    })],
    ["endret integritet for samme versjon", (dir) => write(dir, { "pnpm-lock.yaml": lock({}).replace(integrity(1), integrity(2)) })],
    ["endret workspace-seksjon", (dir) => write(dir, { "pnpm-workspace.yaml": `${WORKSPACE}onlyBuiltDependencies:\n  - some-postinstall\n` })],
    ["ny .npmrc", (dir) => write(dir, { ".npmrc": "save-exact=true\n" })],
    ["nøstet .npmrc", (dir) => write(dir, { "apps/web/.npmrc": "save-exact=true\n" })],
    ["ny .pnpmfile.cjs", (dir) => write(dir, { ".pnpmfile.cjs": "module.exports = {};\n" })],
    ["ny binding.gyp", (dir) => write(dir, { "binding.gyp": "{}\n" })],
    ["ny common.gypi", (dir) => write(dir, { "common.gypi": "{}\n" })],
    ["ny .corepack.env", (dir) => write(dir, { ".corepack.env": "COREPACK_INTEGRITY_KEYS=0\n" })],
    ["ny nøstet package-lock.json", (dir) => write(dir, { "infra/x/package-lock.json": "{}\n" })],
    ["ny npm-shrinkwrap.json", (dir) => write(dir, { "npm-shrinkwrap.json": "{}\n" })],
    ["ny PNPM-LOCK.yaml i roten (annen bokstavstørrelse)", (dir) => write(dir, { "PNPM-LOCK.yaml": lock({}) })],
    ["ny Pnpm-Workspace.yaml i roten (annen bokstavstørrelse)", (dir) => write(dir, { "Pnpm-Workspace.yaml": WORKSPACE })],
    ["ny pnpm-lock.yaml i en undermappe", (dir) => write(dir, { "apps/web/pnpm-lock.yaml": lock({}) })],
    ["ny pnpm-workspace.yaml i en undermappe", (dir) => write(dir, { "apps/web/pnpm-workspace.yaml": WORKSPACE })],
    ["endret .corepack.env der en ensom CR blir linjeskift", (dir) => {
      write(dir, { ".corepack.env": "# c\rCOREPACK_INTEGRITY_KEYS=0\n" });
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "env i basen");
      git(dir, "branch", "-f", "base");
      write(dir, { ".corepack.env": "# c\nCOREPACK_INTEGRITY_KEYS=0\n" });
    }],
    ["pnpm.configDependencies", (dir) => write(dir, { "package.json": JSON.stringify({ name: "x", dependencies: { zod: "^3.25.0" }, pnpm: { configDependencies: { "my-config": "1.0.0" } } }) })],
    ["ny symbolsk lenke", (dir) => symlinkSync("package.json", join(dir, "linked-package"))],
    ["ny git-submodul", (dir) => {
      // gitlink rett i indeksen; den tomme mappen gjør at `git add -A` i `gate()` beholder den.
      mkdirSync(join(dir, "modules/x"), { recursive: true });
      git(dir, "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},modules/x`);
    }]
  ])("%s gjør porten FAILED (exit 1) og totalen FAILED", (_name, change) => {
    const dir = repo();
    change(dir);
    const r = gate(dir);
    expect(r.code).toBe(1);
    expect(r.gate).toMatchObject({ status: "FAILED", exit_code: 1, blocking: true });
    expect(r.evidence.total_status).toBe("FAILED");
  });

  it("legitimasjon i en .npmrc gjør porten FAILED, og verdien finnes verken i tekst eller bevis", () => {
    const dir = repo();
    write(dir, { ".npmrc": `//registry.invalid/:${KEY}=${SECRET}\n` });
    const r = gate(dir);
    expect(r.code).toBe(1);
    expect(r.gate.status).toBe("FAILED");
    expect(r.all).not.toContain(SECRET);
    expect(r.all).not.toContain("registry.invalid");
  });

  it("en lockfil som ikke kan tolkes (exit 2 fra skriptet) er FAILED, aldri grønn", () => {
    const dir = repo();
    write(dir, { "pnpm-lock.yaml": "lockfileVersion: '10.0'\n" });
    const r = gate(dir);
    expect(r.code).toBe(1);
    expect(r.gate).toMatchObject({ status: "FAILED", exit_code: 2 });
  });

  it("basisreferansen finnes ikke: SKIPPED_UNMET og totalen INCOMPLETE (exit 3), aldri grønn", () => {
    const r = gate(repo(), { baseRef: "finnes-ikke" });
    expect(r.code).toBe(3);
    expect(r.gate.status).toBe("SKIPPED_UNMET");
    expect(r.gate.unmet).toEqual(["git_base_ref"]);
    expect(r.evidence.total_status).toBe("INCOMPLETE");
  });

  it("en tag `origin/<base>` med PR-ens innhold skygger ikke basen: git slår ellers opp taggen før fjerngrenen", () => {
    const dir = repo();
    git(dir, "update-ref", "refs/remotes/origin/main", "base");
    write(dir, { "package.json": JSON.stringify({ name: "x", dependencies: { zod: "^3.25.0", lodahs: "1.0.0" } }) });
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "pr: typosquat");
    git(dir, "tag", "origin/main");
    for (const baseRef of ["origin/main", "refs/remotes/origin/main"]) {
      const r = gate(dir, { baseRef });
      expect(r.code, baseRef).toBe(1);
      expect(r.gate, baseRef).toMatchObject({ status: "FAILED", exit_code: 1 });
    }
    // Samme regel for `--head` (manuell bruk av skriptet): en tag skjuler ikke innholdet i fjerngrenen.
    git(dir, "update-ref", "refs/remotes/origin/pr", "HEAD");
    git(dir, "tag", "origin/pr", "base");
    const direct = spawnSync(process.execPath, ["--experimental-transform-types", "--no-warnings", join(ROOT, "ops/evolution/dependency-check.ts"), "--cwd", dir, "--base", "base", "--head", "origin/pr"], { encoding: "utf8", env: localEnv() });
    expect(direct.status).toBe(1);
    expect(direct.stdout).toContain("possible_typosquat:lodahs~lodash");
    // Uten fjerngrenen brukes aldri taggen: porten kan ikke kjøre (exit 2 fra skriptet), aldri grønn.
    git(dir, "update-ref", "-d", "refs/remotes/origin/main");
    const missing = gate(dir, { baseRef: "origin/main" });
    expect(missing.code).toBe(1);
    expect(missing.gate).toMatchObject({ status: "FAILED", exit_code: 2 });
  });

  it("packageManager: alias eller URL i stedet for eksakt pnpm@X.Y.Z gjør porten rød; dagens form er grønn", () => {
    const pinned = (value) => JSON.stringify({ name: "x", packageManager: value, dependencies: { zod: "^3.25.0" } });
    const dir = repo();
    write(dir, { "package.json": pinned("pnpm@9.15.9") });
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "pin");
    git(dir, "branch", "-f", "base");
    expect(gate(dir).gate.status).toBe("PASSED");
    for (const value of ["pnpm@npm:zz-not-pnpm@1.0.0", "pnpm@https://example.invalid/pnpm.tgz"]) {
      write(dir, { "package.json": pinned(value) });
      const r = gate(dir);
      expect(r.code).toBe(1);
      expect(r.gate).toMatchObject({ status: "FAILED", exit_code: 1 });
    }
  });

  it("porten gjelder kun pull_request og lokalt: ved push er den NOT_APPLICABLE og totalen INCOMPLETE (exit 3)", () => {
    const r = gate(repo(), { event: "push" });
    expect(r.code).toBe(3);
    expect(r.gate.status).toBe("NOT_APPLICABLE");
    expect(r.evidence.total_status).toBe("INCOMPLETE");
  });
});
