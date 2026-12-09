import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * WP-MC13a K6: `ops/nas/security-channel-selftest.sh`. Samme teknikk som `wpmc2-org-admin.test.mjs`: en falsk `docker` på PATH logger argumentene (ingen ekte docker, ingen leverandør, ingen melding). Skriptet kjører selvtesten i
 * `api`-tjenesten (den har kanalens miljø; ingen databasetilgang trengs), godtar bare `status` og `send`, validerer FØR docker (exit 2), og sender hvert argument videre som ÉN streng (aldri tolket av skallet). Selve logikken og
 * verdiene valideres av CLI-en (`apps/api/test/wpmc13a-security-channel.test.ts`).
 */
const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const SCRIPT = join(ROOT, "ops/nas/security-channel-selftest.sh");
const DEFAULT_COMPOSE = join(ROOT, "infra/local/docker-compose.yml");
const SENTINEL = ["ikke", "i", "args", "eller", "utdata"].join("_");

function run(args, { env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "secchannel-test-"));
  const log = join(dir, "docker-args.log");
  const envFile = join(dir, "env");
  writeFileSync(envFile, `JARVIS_SECEVENTS_CREDENTIAL=${SENTINEL}\nJARVIS_SECEVENTS_RECIPIENT=${SENTINEL}\n`);
  writeFileSync(join(dir, "docker"), `#!/usr/bin/env bash\nprintf '%s\\0' "$@" > "${log}"\nexit "\${FAKE_DOCKER_EXIT:-0}"\n`);
  chmodSync(join(dir, "docker"), 0o755);
  const res = spawnSync("bash", [SCRIPT, ...args], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, JARVIS_ENV_FILE: envFile, ...env }, encoding: "utf8", timeout: 30_000 });
  const dockerArgs = existsSync(log) ? readFileSync(log, "utf8").split("\0").slice(0, -1) : null;
  return { ...res, out: res.stdout + res.stderr, dockerArgs, envFile };
}

const BASE = (r, cli) => ["compose", "--env-file", r.envFile, "-f", DEFAULT_COMPOSE, "run", "--rm", "--no-deps", "api", "node", "--experimental-transform-types", "apps/api/src/security-channel-selftest-main.ts", ...cli];

describe("ops/nas/security-channel-selftest.sh", () => {
  it("er gyldig bash og kjørbart (eksekveringsbit satt)", () => {
    expect(spawnSync("bash", ["-n", SCRIPT]).status).toBe(0);
    expect(statSync(SCRIPT).mode & 0o111).not.toBe(0);
  });

  it("status og send kjører selvtesten i api-tjenesten (som har kanalens miljø) med argumentene uendret - aldri migrate eller worker", () => {
    for (const args of [["status"], ["send"], ["send", "--confirm", "send-test"]]) {
      const r = run(args);
      expect(r.status, `${args.join(" ")}: ${r.out}`).toBe(0);
      expect(r.dockerArgs, args.join(" ")).toEqual(BASE(r, args));
      expect(r.dockerArgs).not.toContain("migrate");
      expect(r.dockerArgs).not.toContain("worker");
    }
  });

  it("argumenter med skall-tegn kommer som ÉN nøyaktig streng hver (aldri tolket av skallet)", () => {
    for (const word of ["A; rm -rf /", "x $(touch /tmp/x) y", "x `id`", "x && echo hei"]) {
      const r = run(["send", "--confirm", word]);
      expect(r.status, word).toBe(0);
      expect(r.dockerArgs, word).toEqual(BASE(r, ["send", "--confirm", word]));
    }
  });

  it("ukjent eller manglende kommando avvises FØR docker kjøres (exit 2)", () => {
    for (const args of [[], ["slett"], ["STATUS"], ["status;ls"], ["--confirm", "send-test"], [""], ["selftest"]]) {
      const r = run(args);
      expect(r.status, JSON.stringify(args)).toBe(2);
      expect(r.dockerArgs, JSON.stringify(args)).toBeNull();
    }
  });

  it("feil fra docker/compose gir samme avslutningskode videre (ingen stille suksess)", () => {
    expect(run(["status"], { env: { FAKE_DOCKER_EXIT: "3" } }).status).toBe(3);
    expect(run(["send", "--confirm", "send-test"], { env: { FAKE_DOCKER_EXIT: "1" } }).status).toBe(1);
  });

  it("ingen verdier fra env-filen følger med argumenter eller utdata, og skriptet leser ikke env-filens innhold (statisk vakt)", () => {
    const r = run(["send", "--confirm", "send-test"]);
    expect(r.dockerArgs?.join("\n")).not.toContain(SENTINEL);
    expect(r.out).not.toContain(SENTINEL);
    const code = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
    expect(code).not.toMatch(/PASSWORD|SECRET|TOKEN|CREDENTIAL|RECIPIENT/);
    expect(code).not.toMatch(/grep .*"\$ENV_FILE"/);
    expect(code).not.toMatch(/\btee\b|>>|\beval\b/);
  });
});
