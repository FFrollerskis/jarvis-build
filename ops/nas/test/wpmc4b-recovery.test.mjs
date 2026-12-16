import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * WP-MC4b (HF3 MC-4 del b): `ops/nas/company-lock.sh` (kjører i `migrate`: kun admin-DB, ingen hemmeligheter) og `ops/nas/recovery.sh` (kjører i `api`: varslene sendes over samme kanal og kontaktverdiene leses fra samme hemmelighetsleverandør; admin-legitimasjonen
 * gis KUN til denne ene kjøringen via `-e NAVN`, aldri som verdi i argumentene). Samme teknikk som `wpmc7-authority-policy.test.mjs`: en falsk `docker` på PATH logger argumentene og miljøet. Valideringen av verdiene gjøres av CLI-ene (egne tester).
 */
const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const LOCK = join(ROOT, "ops/nas/company-lock.sh");
const RECOVERY = join(ROOT, "ops/nas/recovery.sh");
const DEFAULT_COMPOSE = join(ROOT, "infra/local/docker-compose.yml");
const SENTINEL = ["ikke", "i", "args", "eller", "utdata"].join("_");
const LOCK_COMMANDS = ["status", "list-invalid-tiers", "template", "set-tier", "publish"];
const RECOVERY_COMMANDS = [
  "status", "request", "approve", "approve-signed", "deny", "cancel", "complete", "contact-add", "contact-test", "contact-confirm", "contact-remove", "contact-cancel-change", "succession-enable", "succession-disable", "succession-custodian-add",
  "succession-custodian-remove", "succession-start", "succession-complete", "succession-revoke", "succession-simulate", "succession-status"
];

function run(script, args, { env = {}, envFileText } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mc4b-nas-test-"));
  const log = join(dir, "docker-args.log");
  const envLog = join(dir, "docker-env.log");
  const envFile = join(dir, "env");
  writeFileSync(envFile, envFileText ?? `JARVIS_DB_ADMIN_USER=admin\nJARVIS_DB_ADMIN_PASSWORD=${SENTINEL}\nJARVIS_OWNER_NAME=Eier\n`);
  writeFileSync(join(dir, "docker"), `#!/usr/bin/env bash\nprintf '%s\\0' "$@" > "${log}"\nprintf '%s|%s' "\${JARVIS_DB_ADMIN_USER-UNSET}" "\${JARVIS_DB_ADMIN_PASSWORD-UNSET}" > "${envLog}"\nexit "\${FAKE_DOCKER_EXIT:-0}"\n`);
  chmodSync(join(dir, "docker"), 0o755);
  const baseEnv = { ...process.env, PATH: `${dir}:${process.env.PATH}`, JARVIS_ENV_FILE: envFile, ...env };
  if (!("JARVIS_DB_ADMIN_USER" in env)) delete baseEnv.JARVIS_DB_ADMIN_USER;
  if (!("JARVIS_DB_ADMIN_PASSWORD" in env)) delete baseEnv.JARVIS_DB_ADMIN_PASSWORD;
  const res = spawnSync("bash", [script, ...args], { env: baseEnv, encoding: "utf8", timeout: 30_000 });
  const dockerArgs = existsSync(log) ? readFileSync(log, "utf8").split("\0").slice(0, -1) : null;
  const dockerEnv = existsSync(envLog) ? readFileSync(envLog, "utf8") : null;
  return { ...res, out: res.stdout + res.stderr, dockerArgs, dockerEnv, envFile };
}

const LOCK_BASE = (r, cli, flags = []) => ["compose", "--env-file", r.envFile, "-f", DEFAULT_COMPOSE, "run", "--rm", "--no-deps", ...flags, "migrate", "node", "--experimental-transform-types", "apps/api/src/company-lock-main.ts", ...cli];
const RECOVERY_BASE = (r, cli, flags = []) => [
  "compose", "--env-file", r.envFile, "-f", DEFAULT_COMPOSE, "run", "--rm", "--no-deps", ...flags, "-e", "JARVIS_DB_ADMIN_USER", "-e", "JARVIS_DB_ADMIN_PASSWORD", "api", "node", "--experimental-transform-types", "apps/api/src/recovery-main.ts", ...cli
];

describe("ops/nas/company-lock.sh", () => {
  it("er gyldig bash og kjørbart (eksekveringsbit satt)", () => {
    expect(spawnSync("bash", ["-n", LOCK]).status).toBe(0);
    expect(statSync(LOCK).mode & 0o111).not.toBe(0);
  });

  it("alle fire kommandoer kjører CLI-en i migrate-tjenesten (admin-DB, ingen hemmeligheter) med argumentene uendret - aldri api/worker", () => {
    for (const command of LOCK_COMMANDS) {
      const r = run(LOCK, [command, "--tenant", "tenant-eksempel"]);
      expect(r.status, `${command}: ${r.out}`).toBe(0);
      expect(r.dockerArgs, command).toEqual(LOCK_BASE(r, [command, "--tenant", "tenant-eksempel"]));
      expect(r.dockerArgs).not.toContain("api");
      expect(r.dockerArgs).not.toContain("-T");
    }
  });

  it("--stdin kobler terminalen fra (-T) FØR tjenestenavnet; argumenter med skall-tegn kommer som ÉN streng hver; ukjent eller manglende kommando avvises FØR docker (exit 2)", () => {
    const cli = ["publish", "--tenant", "tenant-eksempel", "--stdin", "--reason", "Grunn $(touch /tmp/x) `id` && echo", "--confirm", "tenant-eksempel"];
    const r = run(LOCK, cli);
    expect(r.status, r.out).toBe(0);
    expect(r.dockerArgs).toEqual(LOCK_BASE(r, cli, ["-T"]));
    for (const args of [[], ["slett"], ["STATUS"], ["status;ls"], ["--tenant", "tenant-x"], [""]]) {
      const bad = run(LOCK, args);
      expect(bad.status, JSON.stringify(args)).toBe(2);
      expect(bad.dockerArgs, JSON.stringify(args)).toBeNull();
    }
  });

  it("docker-kodens exit-kode forplanter seg, og en manglende env-fil avvises før docker", () => {
    expect(run(LOCK, ["status", "--tenant", "tenant-eksempel"], { env: { FAKE_DOCKER_EXIT: "3" } }).status).toBe(3);
    const missing = run(LOCK, ["status", "--tenant", "tenant-eksempel"], { env: { JARVIS_ENV_FILE: "/finnes/ikke" } });
    expect(missing.status).toBe(2);
    expect(missing.dockerArgs).toBeNull();
  });
});

describe("ops/nas/recovery.sh", () => {
  it("er gyldig bash og kjørbart (eksekveringsbit satt)", () => {
    expect(spawnSync("bash", ["-n", RECOVERY]).status).toBe(0);
    expect(statSync(RECOVERY).mode & 0o111).not.toBe(0);
  });

  it("alle kommandoer kjører CLI-en i api-tjenesten (kanal og kontaktverdier) med `-e NAVN` for admin-legitimasjonen (ALDRI verdien i argumentene) og argumentene uendret - aldri migrate/worker", () => {
    for (const command of RECOVERY_COMMANDS) {
      const r = run(RECOVERY, [command, "--tenant", "tenant-eksempel"]);
      expect(r.status, `${command}: ${r.out}`).toBe(0);
      expect(r.dockerArgs, command).toEqual(RECOVERY_BASE(r, [command, "--tenant", "tenant-eksempel"]));
      expect(r.dockerArgs).not.toContain("migrate");
      expect(r.dockerArgs).not.toContain("worker");
      expect(r.dockerArgs.join(" ")).not.toContain(SENTINEL);
      expect(r.out).not.toContain(SENTINEL);
      expect(r.dockerEnv).toBe(`admin|${SENTINEL}`);
    }
  });

  it("admin-legitimasjonen fra skallets miljø har forrang, og leses ellers fra env-filen med en STRENG parser: sitert verdi går, skallsyntaks og mellomrom avvises FØR docker (exit 2) uten å gjengi verdien", () => {
    const fromShell = run(RECOVERY, ["status"], { env: { JARVIS_DB_ADMIN_USER: "skall", JARVIS_DB_ADMIN_PASSWORD: "fra-skallet" } });
    expect(fromShell.status, fromShell.out).toBe(0);
    expect(fromShell.dockerEnv).toBe("skall|fra-skallet");
    const quoted = run(RECOVERY, ["status"], { envFileText: `JARVIS_DB_ADMIN_USER="admin"\nJARVIS_DB_ADMIN_PASSWORD='${SENTINEL}'\n` });
    expect(quoted.status, quoted.out).toBe(0);
    expect(quoted.dockerEnv).toBe(`admin|${SENTINEL}`);
    for (const bad of ["$(touch /tmp/x)", "`id`", "a b", "a;b", "a$b", "x".repeat(200), ""]) {
      const r = run(RECOVERY, ["status"], { envFileText: `JARVIS_DB_ADMIN_USER=admin\nJARVIS_DB_ADMIN_PASSWORD=${bad}\n` });
      expect(r.status, JSON.stringify(bad)).toBe(2);
      expect(r.dockerArgs, JSON.stringify(bad)).toBeNull();
      if (bad.length > 3) expect(r.out).not.toContain(bad);
    }
    const missing = run(RECOVERY, ["status"], { envFileText: "JARVIS_OWNER_NAME=Eier\n" });
    expect(missing.status).toBe(2);
    expect(missing.dockerArgs).toBeNull();
  });

  it("--stdin kobler terminalen fra (-T) FØR -e og tjenestenavnet; argumenter med skall-tegn kommer som ÉN streng hver; ukjent eller manglende kommando avvises FØR docker (exit 2)", () => {
    const cli = ["approve-signed", "--tenant", "tenant-eksempel", "--recovery", "rec-00000000-0000-0000-0000-000000000000", "--stdin", "--confirm", "tenant-eksempel"];
    const r = run(RECOVERY, cli);
    expect(r.status, r.out).toBe(0);
    expect(r.dockerArgs).toEqual(RECOVERY_BASE(r, cli, ["-T"]));
    for (const args of [[], ["slett"], ["STATUS"], ["status;ls"], ["--tenant", "tenant-x"], ["succession"], [""]]) {
      const bad = run(RECOVERY, args);
      expect(bad.status, JSON.stringify(args)).toBe(2);
      expect(bad.dockerArgs, JSON.stringify(args)).toBeNull();
    }
  });
});
