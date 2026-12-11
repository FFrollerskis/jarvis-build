import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * WP-MC6a (HF3 MC-6 del a): `ops/nas/connections.sh`. Samme teknikk som `wpmc5b-vault-refs.test.mjs`: en falsk `docker` pa PATH logger argumentene. Skriptet kjorer CLI-en i `migrate`-tjenesten (kun den har admin-DB), godtar bare de attten kommandoene, avviser kontrolltegn og
 * ukjente kommandoer FOR docker (exit 2), og sender hvert argument videre som EN streng (aldri tolket av skallet). Valideringen av verdiene gjor CLI-en selv (`apps/api/test/wpmc6a-connections-cli.test.ts`).
 */
const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const SCRIPT = join(ROOT, "ops/nas/connections.sh");
const DEFAULT_COMPOSE = join(ROOT, "infra/local/docker-compose.yml");
const SENTINEL = ["ikke", "i", "args", "eller", "utdata"].join("_");
const COMMANDS = [
  "status", "list", "show", "register", "link", "verify", "activate", "suspend", "resume", "revoke", "retire", "suspend-all", "revoke-all", "sweep", "provider-list", "provider-seed", "provider-set", "provider-rerun"
];

function run(args, { env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "connections-test-"));
  const log = join(dir, "docker-args.log");
  const envFile = join(dir, "env");
  writeFileSync(envFile, `JARVIS_DB_ADMIN_PASSWORD=${SENTINEL}\nJARVIS_OWNER_NAME=Eier\n`);
  writeFileSync(join(dir, "docker"), `#!/usr/bin/env bash\nprintf '%s\\0' "$@" > "${log}"\nexit "\${FAKE_DOCKER_EXIT:-0}"\n`);
  chmodSync(join(dir, "docker"), 0o755);
  const res = spawnSync("bash", [SCRIPT, ...args], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, JARVIS_ENV_FILE: envFile, ...env }, encoding: "utf8", timeout: 30_000 });
  const dockerArgs = existsSync(log) ? readFileSync(log, "utf8").split("\0").slice(0, -1) : null;
  return { ...res, out: res.stdout + res.stderr, dockerArgs, envFile };
}

const BASE = (r, cmd, cli) => ["compose", "--env-file", r.envFile, "-f", DEFAULT_COMPOSE, "run", "--rm", "--no-deps", "-T", "migrate", "node", "--experimental-transform-types", "apps/api/src/connections-main.ts", cmd, ...cli];

describe("ops/nas/connections.sh", () => {
  it("er gyldig bash og kjorbart (eksekveringsbit satt)", () => {
    expect(spawnSync("bash", ["-n", SCRIPT]).status).toBe(0);
    expect(statSync(SCRIPT).mode & 0o111).not.toBe(0);
  });

  it("alle attten kommandoer kjorer CLI-en i migrate-tjenesten (kun den har admin-DB) med argumentene uendret - aldri api/worker", () => {
    for (const command of COMMANDS) {
      const r = run([command, "--tenant", "tenant-eksempel"]);
      expect(r.status, `${command}: ${r.out}`).toBe(0);
      expect(r.dockerArgs, command).toEqual(BASE(r, command, ["--tenant", "tenant-eksempel"]));
      expect(r.dockerArgs).not.toContain("api");
      expect(r.dockerArgs).not.toContain("worker");
    }
  });

  it("argumenter med skall-tegn kommer som EN noyaktig streng hver (aldri tolket av skallet), og rekkefolgen er bevart", () => {
    for (const label of ["A; rm -rf /", "Grunn $(touch /tmp/x) AS", "Grunn `id`", "Grunn && echo hei", "O'Brien  sa nei"]) {
      const cli = ["--tenant", "tenant-eksempel", "--connection", "conn_aaaaaaaaaaaaaaaaaaaaaaaaaa", "--reason", label, "--confirm", "conn_aaaaaaaaaaaaaaaaaaaaaaaaaa"];
      const r = run(["revoke", ...cli]);
      expect(r.status, label).toBe(0);
      expect(r.dockerArgs, label).toEqual(BASE(r, "revoke", cli));
    }
  });

  it("ukjent eller manglende kommando avvises FOR docker kjores (exit 2)", () => {
    for (const args of [[], ["slett"], ["STATUS"], ["status;ls"], ["--tenant", "tenant-x"], ["revoke_all"], ["suspend_all"], [""], ["register-all"], ["provider"], ["provider-rerun-all"]]) {
      const r = run(args);
      expect(r.status, JSON.stringify(args)).toBe(2);
      expect(r.dockerArgs, JSON.stringify(args)).toBeNull();
    }
  });

  it("kontrolltegn i et argument avvises FOR docker (exit 2): linjeskift, ESC og tabulator", () => {
    for (const bad of ["a\nb", `a${String.fromCharCode(27)}b`, "a\tb", `a${String.fromCharCode(7)}b`]) {
      const r = run(["list", "--tenant", bad]);
      expect(r.status, JSON.stringify(bad)).toBe(2);
      expect(r.out).toContain("ugyldig argument (kontrolltegn)");
      expect(r.dockerArgs, JSON.stringify(bad)).toBeNull();
    }
  });

  it("feil fra docker/compose gir samme avslutningskode videre (ingen stille suksess); manglende compose-/env-fil avvises FOR docker", () => {
    expect(run(["status"], { env: { FAKE_DOCKER_EXIT: "3" } }).status).toBe(3);
    expect(run(["status"], { env: { FAKE_DOCKER_EXIT: "2" } }).status).toBe(2);
    const noCompose = run(["status"], { env: { JARVIS_COMPOSE_FILE: join(tmpdir(), "finnes-ikke.yml") } });
    expect(noCompose.status).toBe(2);
    expect(noCompose.dockerArgs).toBeNull();
    const noEnv = run(["status"], { env: { JARVIS_ENV_FILE: join(tmpdir(), "finnes-ikke.env") } });
    expect(noEnv.status).toBe(2);
    expect(noEnv.dockerArgs).toBeNull();
  });

  it("ingen hemmeligheter fra env-filen folger med argumenter eller utdata, og skriptet leser ikke env-filens innhold (statisk vakt)", () => {
    const r = run(["status", "--tenant", "tenant-eksempel"]);
    expect(r.dockerArgs?.join("\n")).not.toContain(SENTINEL);
    expect(r.out).not.toContain(SENTINEL);
    const code = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
    expect(code).not.toMatch(/PASSWORD|SECRET|TOKEN/);
    expect(code).not.toMatch(/grep .*"\$ENV_FILE"/);
    expect(code).not.toMatch(/\btee\b|>>|\beval\b/);
  });

  it("kommandolisten i skriptet og i CLI-en er den samme (ingen kommando bare i den ene), og hver kommando er dokumentert i skriptets hode", () => {
    const script = readFileSync(SCRIPT, "utf8");
    const listed = (script.match(/^COMMANDS="([^"]*)"/m) ?? [])[1]?.trim().split(/\s+/);
    expect(listed).toEqual(COMMANDS);
    const cli = readFileSync(join(ROOT, "apps/api/src/connections-cli.ts"), "utf8");
    const header = script.split("\n").filter((l) => l.startsWith("#")).join("\n");
    for (const command of COMMANDS) {
      expect(cli, command).toContain(command.includes("-") ? `"${command}"` : command);
      expect(header, command).toMatch(new RegExp(`[\\s|]${command}[\\s|]`));
    }
  });
});
