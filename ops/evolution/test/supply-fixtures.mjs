import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** Hjelpere for B4-testene (WP-OPS2b): syntetiske pnpm-filer og midlertidige git-repoer. Ingen ekte hemmeligheter og ingen nettverk. */

/** `{integrity: ..., tarball: ...}` slik pnpm skriver en `resolution:`-linje. */
export const res = (fields) => `{${Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join(", ")}}`;
export const INTEGRITY = (n) => `sha512-${String(n).repeat(8)}AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==`;
const quoteKey = (key) => (key.startsWith("@") || key.includes(":") ? `'${key.replace(/'/g, "''")}'` : key);

/** En liten pnpm-lockfil v9 med `packages` = { nøkkel: resolution-streng }. */
export function lockText(packages, { version = "9.0", extra = "" } = {}) {
  const entries = Object.entries(packages).flatMap(([key, resolution]) => [`  ${quoteKey(key)}:`, `    resolution: ${resolution}`, ...(resolution.includes("deprecated") ? [] : [`    engines: {node: '>=18'}`]), ""]);
  const snaps = Object.keys(packages).flatMap((key) => [`  ${quoteKey(key)}: {}`, ""]);
  return [
    `lockfileVersion: '${version}'`,
    "",
    "settings:",
    "  autoInstallPeers: true",
    "  excludeLinksFromLockfile: false",
    "",
    "importers:",
    "",
    "  .:",
    "    dependencies:",
    "      zod:",
    "        specifier: ^3.25.0",
    "        version: 3.25.76",
    extra,
    "",
    "packages:",
    "",
    ...entries,
    "snapshots:",
    "",
    ...snaps
  ].join("\n");
}

export const WORKSPACE = ["packages:", '  - "apps/*"', '  - "packages/*"', '  - "modules/*"', ""].join("\n");

export const pkg = (deps = {}) => ({ name: "x", dependencies: deps });

export function write(dir, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), typeof content === "string" ? content : JSON.stringify(content));
  }
}

const git = (dir, ...args) => spawnSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });

/** Et git-repo med en basis-commit av `files`; grenen `base` peker på den. */
export function gitRepo(files) {
  const dir = mkdtempSync(join(tmpdir(), "supply-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "config", "user.name", "t");
  write(dir, files);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  git(dir, "branch", "base");
  return dir;
}

export function commitAll(dir, message = "head") {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
}

/** Basisfiler som gir «ingen funn» (en vanlig liten workspace med én lockfil). */
export function baseFiles(over = {}) {
  return {
    "package.json": pkg({ zod: "^3.25.0" }),
    "pnpm-workspace.yaml": WORKSPACE,
    "pnpm-lock.yaml": lockText({ "zod@3.25.76": res({ integrity: INTEGRITY(1) }) }),
    ...over
  };
}
