import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * WP-MC5a: vertsskriptet for plattformens hemmelighetsregister. Testes uten ekte docker: en falsk `docker` på PATH logger argumentene den fikk, så kommandolinjen (kun `migrate`-tjenesten, aldri api/worker,
 * ingen TTY, kommandoen på en fast liste), avvisning av ukjente kommandoer/kontrolltegn FØR docker kjøres, og at ingenting fra env-filen følger med som argument er bevist.
 * Det beviser IKKE at kommandoen virker mot den ekte NAS-en (NOT VERIFIED).
 */
const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const SCRIPT = join(ROOT, "ops/nas/platform-secrets.sh");
const DEFAULT_COMPOSE = join(ROOT, "infra/local/docker-compose.yml");
// Markør som IKKE skal dukke opp i docker-argumentene eller utdataene (bygget ved kjøring: ingen bokstavelig verdi etter «PASSWORD=» i filen).
const SENTINEL = ["ikke", "i", "args", "eller", "utdata"].join("_");

function setup(envContent = `JARVIS_PLATFORM_DB_PASSWORD=${SENTINEL}\nJARVIS_PLATFORM_VAULT=on\n`) {
  const dir = mkdtempSync(join(tmpdir(), "platform-secrets-test-"));
  const log = join(dir, "docker-args.log");
  const envFile = join(dir, "env");
  writeFileSync(envFile, envContent);
  writeFileSync(join(dir, "docker"), `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${log}"\nexit "\${FAKE_DOCKER_EXIT:-0}"\n`);
  chmodSync(join(dir, "docker"), 0o755);
  return { dir, log, envFile };
}

function run(args, { env = {}, envContent } = {}) {
  const s = setup(envContent);
  const res = spawnSync("bash", [SCRIPT, ...args], {
    env: { ...process.env, PATH: `${s.dir}:${process.env.PATH}`, JARVIS_ENV_FILE: s.envFile, ...env },
    encoding: "utf8",
    timeout: 30_000
  });
  const dockerArgs = existsSync(s.log) ? readFileSync(s.log, "utf8").trim().split("\n") : null;
  return { ...res, out: res.stdout + res.stderr, dockerArgs, envFile: s.envFile };
}

const PREFIX = (envFile) => ["compose", "--env-file", envFile, "-f", DEFAULT_COMPOSE, "run", "--rm", "--no-deps", "-T", "migrate", "node", "--experimental-transform-types", "apps/api/src/platform-secrets-main.ts"];

describe("ops/nas/platform-secrets.sh", () => {
  it("er gyldig bash og er kjørbar", () => {
    expect(spawnSync("bash", ["-n", SCRIPT]).status).toBe(0);
    expect(spawnSync("test", ["-x", SCRIPT]).status).toBe(0);
  });

  it("kjører CLI-en i migrate-tjenesten (kun den får plattformnøklene), uten TTY, med kommandoen og argumentene uendret - aldri api/worker", () => {
    const r = run(["seed", "--environment", "prod", "--confirm", "prod"]);
    expect(r.status, r.out).toBe(0);
    expect(r.dockerArgs).toEqual([...PREFIX(r.envFile), "seed", "--environment", "prod", "--confirm", "prod"]);
    for (const service of ["api", "worker", "voice-gateway", "browser-gateway"]) expect(r.dockerArgs).not.toContain(service);
  });

  it("hver kommando på listen slipper gjennom; alt annet (ukjent, tom, flagg først, verdi-kommandoer) avvises med kode 2 FØR docker", () => {
    for (const cmd of ["status", "verify-vault", "reconcile", "seed", "list", "show", "audit", "stale", "ev17", "sync-rotation", "register", "update", "mark-migrated", "confirm-legacy-removed", "mark-rotated", "require-rotation", "retire"]) {
      const r = run([cmd]);
      expect(r.status, cmd).toBe(0);
      expect(r.dockerArgs?.at(-1), cmd).toBe(cmd);
    }
    for (const bad of ["write", "read", "get", "put-secret", "delete", "rotate", "rm", "", "--help", "-h", "STATUS", "status;rm"]) {
      const r = run([bad]);
      expect(r.status, bad).toBe(2);
      expect(r.dockerArgs, bad).toBeNull();
    }
    const none = run([]);
    expect(none.status).toBe(2);
    expect(none.dockerArgs).toBeNull();
    expect(none.out).toMatch(/kommandoer:/);
  });

  it("kontrolltegn i et argument avvises FØR docker kjøres", () => {
    for (const bad of ["a\u0001b", "id\nnylinje", "x\ty"]) {
      const r = run(["show", bad]);
      expect(r.status, JSON.stringify(bad)).toBe(2);
      expect(r.dockerArgs, JSON.stringify(bad)).toBeNull();
    }
  });

  it("ingenting fra env-filen (verken passord eller bryter) følger med som argument eller i utdata; manglende compose/env-fil stopper med kode 2", () => {
    const r = run(["status"]);
    expect(r.dockerArgs?.join("\n")).not.toContain(SENTINEL);
    expect(r.out).not.toContain(SENTINEL);
    const noEnv = spawnSync("bash", [SCRIPT, "status"], { env: { ...process.env, PATH: `${setup().dir}:${process.env.PATH}`, JARVIS_ENV_FILE: "/finnes/ikke/env" }, encoding: "utf8" });
    expect(noEnv.status).toBe(2);
    expect(noEnv.stderr).toMatch(/finner ikke env-filen/);
    const noCompose = spawnSync("bash", [SCRIPT, "status"], { env: { ...process.env, PATH: `${setup().dir}:${process.env.PATH}`, JARVIS_COMPOSE_FILE: "/finnes/ikke/compose.yml" }, encoding: "utf8" });
    expect(noCompose.status).toBe(2);
    expect(noCompose.stderr).toMatch(/finner ikke/);
  });

  it("exit-koden fra containeren sendes videre (dormant = 5 når bryteren er av)", () => {
    const r = run(["status"], { env: { FAKE_DOCKER_EXIT: "5" } });
    expect(r.status).toBe(5);
  });

  it("skriptet har ingen kommando som skriver en verdi: ingen `--value`/`--secret`/stdin-lesing, og docker kjøres med -T men uten -i", () => {
    const text = readFileSync(SCRIPT, "utf8");
    expect(text).not.toMatch(/--value|--secret|\bread -|<<|\/dev\/stdin/);
    expect(text).toMatch(/run --rm --no-deps -T/);
    expect(text).not.toMatch(/\s-i\s/);
  });
});
