import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * WP-EV8 del a: `ops/nas/release.sh`. Samme teknikk som de andre NAS-skriptene: en falsk `docker` på PATH logger argumentene (ingen ekte docker-kjøring). Skriptet kjører CLI-en i `migrate`-tjenesten (kun den har
 * begge rollene), godtar bare de seks kommandoene, legger til `-T` KUN for `--manifest-stdin`, og sender hvert argument videre som ÉN streng (aldri tolket av skallet). Verdiene valideres av CLI-en selv.
 */
const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const SCRIPT = join(ROOT, "ops/nas/release.sh");
const DEFAULT_COMPOSE = join(ROOT, "infra/local/docker-compose.yml");
const SENTINEL = ["ikke", "i", "args", "eller", "utdata"].join("_");

function run(args, { env = {}, input } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "release-sh-test-"));
  const log = join(dir, "docker-args.log");
  const stdinLog = join(dir, "docker-stdin.log");
  const envFile = join(dir, "env");
  writeFileSync(envFile, `JARVIS_DB_ADMIN_PASSWORD=${SENTINEL}\n`);
  writeFileSync(join(dir, "docker"), `#!/usr/bin/env bash\nprintf '%s\\0' "$@" > "${log}"\ncat > "${stdinLog}"\nexit "\${FAKE_DOCKER_EXIT:-0}"\n`);
  chmodSync(join(dir, "docker"), 0o755);
  const res = spawnSync("bash", [SCRIPT, ...args], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, JARVIS_ENV_FILE: envFile, ...env }, encoding: "utf8", input: input ?? "", timeout: 30_000 });
  const dockerArgs = existsSync(log) ? readFileSync(log, "utf8").split("\0").slice(0, -1) : null;
  return { ...res, out: res.stdout + res.stderr, dockerArgs, envFile, dockerStdin: existsSync(stdinLog) ? readFileSync(stdinLog, "utf8") : null };
}

const base = (r, cli, tty = []) => ["compose", "--env-file", r.envFile, "-f", DEFAULT_COMPOSE, "run", "--rm", "--no-deps", ...tty, "migrate", "node", "--experimental-transform-types", "apps/api/src/release-main.ts", ...cli];

describe("ops/nas/release.sh", () => {
  it("er gyldig bash og kjørbart (eksekveringsbit satt)", () => {
    expect(spawnSync("bash", ["-n", SCRIPT]).status).toBe(0);
    expect(statSync(SCRIPT).mode & 0o111).not.toBe(0);
  });

  it("alle kommandoene kjører CLI-en i migrate-tjenesten med argumentene uendret, uten -T", () => {
    for (const cli of [["status"], ["lkg"], ["lkg", "--release", "x"], ["preflight", "--release", "x", "--stage", "canary"], ["plan", "--sha", "a".repeat(40), "--class", "E0", "--kind", "config"], ["advance", "--release", "x", "--to", "canary"], ["record", "rollback", "--release", "x", "--reason", "owner_decision"], ["record", "abandon", "--release", "x"]]) {
      const r = run(cli);
      expect(r.status, `${cli[0]}: ${r.out}`).toBe(0);
      expect(r.dockerArgs, cli[0]).toEqual(base(r, cli));
      expect(r.dockerArgs).not.toContain("api");
      expect(r.dockerArgs).not.toContain("worker");
    }
  });

  it("--manifest-stdin gir -T og sender manifestet videre uendret", () => {
    const manifest = '{"images":{},"config_hash":"x","migration_head":"y"}\n';
    const cli = ["record", "manifest", "--sha", "a".repeat(40), "--health", "healthy", "--manifest-stdin"];
    const r = run(cli, { input: manifest });
    expect(r.status, r.out).toBe(0);
    expect(r.dockerArgs).toEqual(base(r, cli, ["-T"]));
    expect(r.dockerStdin).toBe(manifest);
  });

  it("argumenter med skall-tegn kommer som ÉN nøyaktig streng hver", () => {
    for (const value of ["pr 1; rm -rf /", "$(touch /tmp/x)", "`id`", "a && echo hei"]) {
      const r = run(["advance", "--release", "x", "--review", value]);
      expect(r.status, value).toBe(0);
      expect(r.dockerArgs, value).toEqual(base(r, ["advance", "--release", "x", "--review", value]));
    }
  });

  it("ukjent eller manglende kommando avvises FØR docker kjøres (exit 2)", () => {
    for (const args of [[], ["deploy"], ["STATUS"], ["status;ls"], ["--confirm", "tenant-x"], ["rollback"], [""]]) {
      const r = run(args);
      expect(r.status, JSON.stringify(args)).toBe(2);
      expect(r.dockerArgs, JSON.stringify(args)).toBeNull();
    }
  });

  it("feil fra docker/compose gir samme avslutningskode videre, og manglende env-fil stopper før docker", () => {
    expect(run(["status"], { env: { FAKE_DOCKER_EXIT: "3" } }).status).toBe(3);
    const missing = run(["status"], { env: { JARVIS_ENV_FILE: "/nonexistent/env" } });
    expect(missing.status).toBe(2);
    expect(missing.dockerArgs).toBeNull();
  });

  it("ingen hemmeligheter fra env-filen følger med argumenter eller utdata, og skriptet leser ikke env-filens innhold", () => {
    const r = run(["status"]);
    expect(r.dockerArgs?.join("\n")).not.toContain(SENTINEL);
    expect(r.out).not.toContain(SENTINEL);
    const code = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
    expect(code).not.toMatch(/PASSWORD|SECRET|TOKEN/);
    expect(code).not.toMatch(/grep .*"\$ENV_FILE"/);
    expect(code).not.toMatch(/\btee\b|>>|\beval\b/);
  });
});
