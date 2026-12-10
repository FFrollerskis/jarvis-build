import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * WP-MC7 (HF3 MC-7): `ops/nas/authority-policy.sh`. Samme teknikk som `wpmc4a-device-trust.test.mjs`: en falsk `docker` på PATH logger argumentene. Skriptet kjører CLI-en i `migrate`-tjenesten (kun den har admin-DB), godtar bare de fem
 * kommandoene, validerer FØR docker (exit 2), sender hvert argument videre som ÉN streng (aldri tolket av skallet) og kobler terminalen fra (`-T`) KUN når policyen leses fra stdin. Valideringen av verdiene gjør CLI-en selv (`wpmc7-authority-policy-cli.test.ts`).
 */
const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const SCRIPT = join(ROOT, "ops/nas/authority-policy.sh");
const DEFAULT_COMPOSE = join(ROOT, "infra/local/docker-compose.yml");
const SENTINEL = ["ikke", "i", "args", "eller", "utdata"].join("_");
const COMMANDS = ["status", "verify", "template", "seed", "publish"];

function run(args, { env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "authoritypolicy-test-"));
  const log = join(dir, "docker-args.log");
  const envFile = join(dir, "env");
  writeFileSync(envFile, `JARVIS_DB_ADMIN_PASSWORD=${SENTINEL}\nJARVIS_OWNER_NAME=Eier\n`);
  writeFileSync(join(dir, "docker"), `#!/usr/bin/env bash\nprintf '%s\\0' "$@" > "${log}"\nexit "\${FAKE_DOCKER_EXIT:-0}"\n`);
  chmodSync(join(dir, "docker"), 0o755);
  const res = spawnSync("bash", [SCRIPT, ...args], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, JARVIS_ENV_FILE: envFile, ...env }, encoding: "utf8", timeout: 30_000 });
  const dockerArgs = existsSync(log) ? readFileSync(log, "utf8").split("\0").slice(0, -1) : null;
  return { ...res, out: res.stdout + res.stderr, dockerArgs, envFile };
}

const BASE = (r, cli, flags = []) => ["compose", "--env-file", r.envFile, "-f", DEFAULT_COMPOSE, "run", "--rm", "--no-deps", ...flags, "migrate", "node", "--experimental-transform-types", "apps/api/src/authority-policy-main.ts", ...cli];

describe("ops/nas/authority-policy.sh", () => {
  it("er gyldig bash og kjørbart (eksekveringsbit satt)", () => {
    expect(spawnSync("bash", ["-n", SCRIPT]).status).toBe(0);
    expect(statSync(SCRIPT).mode & 0o111).not.toBe(0);
  });

  it("alle fem kommandoer kjører CLI-en i migrate-tjenesten (kun den har admin-DB) med argumentene uendret - aldri api/worker, og uten -T", () => {
    for (const command of COMMANDS) {
      const r = run([command, "--tenant", "tenant-eksempel"]);
      expect(r.status, `${command}: ${r.out}`).toBe(0);
      expect(r.dockerArgs, command).toEqual(BASE(r, [command, "--tenant", "tenant-eksempel"]));
      expect(r.dockerArgs).not.toContain("api");
      expect(r.dockerArgs).not.toContain("worker");
      expect(r.dockerArgs).not.toContain("-T");
    }
  });

  it("--stdin kobler terminalen fra (-T) FØR tjenestenavnet, og argumentene er ellers uendret", () => {
    const cli = ["publish", "--tenant", "tenant-eksempel", "--stdin", "--reason", "ny policy", "--confirm", "tenant-eksempel"];
    const r = run(cli);
    expect(r.status, r.out).toBe(0);
    expect(r.dockerArgs).toEqual(BASE(r, cli, ["-T"]));
  });

  it("argumenter med skall-tegn kommer som ÉN nøyaktig streng hver (aldri tolket av skallet), og rekkefølgen er bevart", () => {
    for (const reason of ["A; rm -rf /", "Grunn $(touch /tmp/x) AS", "Grunn `id`", "Grunn && echo hei", "O'Brien  sa nei"]) {
      const cli = ["seed", "--tenant", "tenant-eksempel", "--kind", "external", "--reason", reason, "--confirm", "tenant-eksempel"];
      const r = run(cli);
      expect(r.status, reason).toBe(0);
      expect(r.dockerArgs, reason).toEqual(BASE(r, cli));
    }
  });

  it("ukjent eller manglende kommando avvises FØR docker kjøres (exit 2)", () => {
    for (const args of [[], ["slett"], ["STATUS"], ["status;ls"], ["--tenant", "tenant-x"], ["publish_all"], ["set"], [""]]) {
      const r = run(args);
      expect(r.status, JSON.stringify(args)).toBe(2);
      expect(r.dockerArgs, JSON.stringify(args)).toBeNull();
    }
  });

  it("feil fra docker/compose gir samme avslutningskode videre (ingen stille suksess)", () => {
    expect(run(["status", "--tenant", "tenant-eksempel"], { env: { FAKE_DOCKER_EXIT: "3" } }).status).toBe(3);
  });

  it("ingen hemmeligheter fra env-filen følger med argumenter eller utdata, og skriptet leser ikke env-filens innhold (statisk vakt)", () => {
    const r = run(["status", "--tenant", "tenant-eksempel"]);
    expect(r.dockerArgs?.join("\n")).not.toContain(SENTINEL);
    expect(r.out).not.toContain(SENTINEL);
    const code = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
    expect(code).not.toMatch(/PASSWORD|SECRET|TOKEN/);
    expect(code).not.toMatch(/grep .*"\$ENV_FILE"/);
    expect(code).not.toMatch(/\btee\b|>>|\beval\b/);
  });
});
