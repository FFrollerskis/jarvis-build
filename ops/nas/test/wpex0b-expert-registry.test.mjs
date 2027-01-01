import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * WP-EX0b: `ops/nas/expert-registry.sh`. Samme teknikk som `wpmc7-authority-policy.test.mjs`: en falsk `docker` på PATH logger argumentene. Skriptet kjører CLI-en i `migrate`-tjenesten (runtime-rollens påloggingsopplysninger), godtar bare de tolv
 * kommandoene, validerer FØR docker (exit 2), sender hvert argument videre som ÉN streng (aldri tolket av skallet) og kobler terminalen fra (`-T`) KUN når innholdet leses fra stdin eller skrives til stdout. Valideringen av verdiene gjør CLI-en
 * selv (`apps/api/test/wpex0b-expert-registry-cli.test.ts`).
 */
const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const SCRIPT = join(ROOT, "ops/nas/expert-registry.sh");
const DEFAULT_COMPOSE = join(ROOT, "infra/local/docker-compose.yml");
const SENTINEL = ["ikke", "i", "args", "eller", "utdata"].join("_");
const COMMANDS = ["status", "list", "show", "verify", "route", "import", "export", "eval-register", "request-publish", "publish", "record-check", "recall"];
const VERSION = `exv1_${"a".repeat(64)}`;

const shellQuote = (s) => `'${s.replaceAll("'", `'\\''`)}'`;
/** `script` fra util-linux gir kommandoen en pseudo-terminal (stdin er da en terminal); uten verktøyet kan en terminal ikke etterlignes. */
const HAS_SCRIPT = spawnSync("script", ["--version"], { encoding: "utf8" }).status === 0;

function run(args, { env = {}, tty = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "expertregistry-test-"));
  const log = join(dir, "docker-args.log");
  const envFile = join(dir, "env");
  writeFileSync(envFile, `JARVIS_DB_PASSWORD=${SENTINEL}\nJARVIS_OWNER_NAME=Eier\n`);
  writeFileSync(join(dir, "docker"), `#!/usr/bin/env bash\nprintf '%s\\0' "$@" > "${log}"\nexit "\${FAKE_DOCKER_EXIT:-0}"\n`);
  chmodSync(join(dir, "docker"), 0o755);
  const childEnv = { ...process.env, PATH: `${dir}:${process.env.PATH}`, JARVIS_ENV_FILE: envFile, ...env };
  const res = tty
    ? spawnSync("script", ["-qec", ["bash", SCRIPT, ...args].map(shellQuote).join(" "), "/dev/null"], { env: childEnv, encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] })
    : spawnSync("bash", [SCRIPT, ...args], { env: childEnv, encoding: "utf8", timeout: 30_000 });
  const dockerArgs = existsSync(log) ? readFileSync(log, "utf8").split("\0").slice(0, -1) : null;
  return { ...res, out: res.stdout + res.stderr, dockerArgs, envFile };
}

const BASE = (r, cli, flags = []) => ["compose", "--env-file", r.envFile, "-f", DEFAULT_COMPOSE, "run", "--rm", "--no-deps", ...flags, "migrate", "node", "--experimental-transform-types", "apps/api/src/expert-registry-main.ts", ...cli];

describe("ops/nas/expert-registry.sh", () => {
  it("er gyldig bash og kjørbart (eksekveringsbit satt)", () => {
    expect(spawnSync("bash", ["-n", SCRIPT]).status).toBe(0);
    expect(statSync(SCRIPT).mode & 0o111).not.toBe(0);
  });

  it("alle tolv kommandoer kjører CLI-en i migrate-tjenesten med argumentene uendret - aldri api/worker, og uten -T", () => {
    for (const command of COMMANDS) {
      const cli = [command, "--tenant", "tenant-eksempel"];
      const r = run(cli);
      expect(r.status, `${command}: ${r.out}`).toBe(0);
      expect(r.dockerArgs, command).toEqual(BASE(r, cli));
      expect(r.dockerArgs).not.toContain("api");
      expect(r.dockerArgs).not.toContain("worker");
      expect(r.dockerArgs).not.toContain("-T");
    }
  });

  it("--stdin kobler terminalen fra (-T) FØR tjenestenavnet, og argumentene er ellers uendret", () => {
    const cli = ["import", "--tenant", "tenant-eksempel", "--stdin", "--confirm", "tenant-eksempel"];
    const r = run(cli);
    expect(r.status, r.out).toBe(0);
    expect(r.dockerArgs).toEqual(BASE(r, cli, ["-T"]));
  });

  it("--stdout kobler terminalen fra (-T) slik at stdout kun er pakken eller forespørselen, og argumentene er ellers uendret", () => {
    for (const cli of [
      ["export", "--tenant", "tenant-eksempel", "--version", VERSION, "--stdout", "--audience", "company"],
      ["request-publish", "--tenant", "tenant-eksempel", "--version", VERSION, "--stdout"]
    ]) {
      const r = run(cli);
      expect(r.status, r.out).toBe(0);
      expect(r.dockerArgs).toEqual(BASE(r, cli, ["-T"]));
    }
  });

  it("eval-register --stdin og publish --approval-stdin kobler også terminalen fra (-T)", () => {
    for (const cli of [
      ["eval-register", "--tenant", "tenant-eksempel", "--version", VERSION, "--stdin", "--confirm", "tenant-eksempel"],
      ["publish", "--tenant", "tenant-eksempel", "--version", VERSION, "--approval-stdin", "--confirm", "tenant-eksempel"]
    ]) {
      const r = run(cli);
      expect(r.status, r.out).toBe(0);
      expect(r.dockerArgs).toEqual(BASE(r, cli, ["-T"]));
    }
  });

  it("--bundle-stdin (råkilder og godkjenning i én konvolutt) kobler også terminalen fra (-T)", () => {
    for (const cli of [
      ["request-publish", "--tenant", "tenant-eksempel", "--version", VERSION, "--out", "/data/forespørsel.json", "--bundle-stdin"],
      ["publish", "--tenant", "tenant-eksempel", "--version", VERSION, "--bundle-stdin", "--confirm", "tenant-eksempel"]
    ]) {
      const r = run(cli);
      expect(r.status, r.out).toBe(0);
      expect(r.dockerArgs).toEqual(BASE(r, cli, ["-T"]));
    }
  });

  it("--file, --out og --quarantine (stier inne i containeren) gir IKKE -T", () => {
    for (const cli of [
      ["import", "--tenant", "tenant-eksempel", "--file", "/data/utkast.json", "--quarantine", "kilde-1=/data/kilde.txt"],
      ["export", "--tenant", "tenant-eksempel", "--version", VERSION, "--out", "/data/pakke.json"]
    ]) {
      const r = run(cli);
      expect(r.status, r.out).toBe(0);
      expect(r.dockerArgs).toEqual(BASE(r, cli));
      expect(r.dockerArgs).not.toContain("-T");
    }
  });

  it("argumenter med skall-tegn kommer som ÉN nøyaktig streng hver (aldri tolket av skallet), og rekkefølgen er bevart", () => {
    for (const path of ["a; rm -rf /", "x $(touch /tmp/x) y", "x `id`", "x && echo hei", "O'Brien  sa nei"]) {
      const cli = ["import", "--tenant", "tenant-eksempel", "--file", path, "--confirm", "tenant-eksempel"];
      const r = run(cli);
      expect(r.status, path).toBe(0);
      expect(r.dockerArgs, path).toEqual(BASE(r, cli));
    }
  });

  it("ukjent eller manglende kommando avvises FØR docker kjøres (exit 2)", () => {
    for (const args of [[], ["slett"], ["STATUS"], ["status;ls"], ["--tenant", "tenant-x"], ["approve"], ["quarantine"], ["set"], ["publish|recall"], [""]]) {
      const r = run(args);
      expect(r.status, JSON.stringify(args)).toBe(2);
      expect(r.dockerArgs, JSON.stringify(args)).toBeNull();
    }
  });

  it.skipIf(!HAS_SCRIPT)("--stdin og --approval-stdin med en terminal som stdin avvises FØR docker (exit 2, med bruksmelding), mens en omdirigert stdin slipper gjennom", () => {
    for (const cli of [
      ["import", "--tenant", "tenant-eksempel", "--stdin"],
      ["publish", "--tenant", "tenant-eksempel", "--version", VERSION, "--approval-stdin"],
      ["publish", "--tenant", "tenant-eksempel", "--version", VERSION, "--bundle-stdin"]
    ]) {
      const flag = cli.at(-1);
      const onTerminal = run(cli, { tty: true });
      expect(onTerminal.status, onTerminal.out).toBe(2);
      expect(onTerminal.out).toContain(`${flag} leser innholdet fra stdin`);
      expect(onTerminal.dockerArgs).toBeNull();
      const redirected = run(cli);
      expect(redirected.status, redirected.out).toBe(0);
      expect(redirected.dockerArgs).toEqual(BASE(redirected, cli, ["-T"]));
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
    // skallets `eval` (kommandoen `eval-register` er en annen ting: ordet er fulgt av en bindestrek)
    expect(code).not.toMatch(/\btee\b|>>|\beval(?![-\w])/);
  });

  it("skriptet kjører kun CLI-en i migrate-tjenesten: ingen annen tjeneste, ingen volummontering og ingen miljøvariabler satt (flagget JARVIS_EXPERTISE kommer fra compose, aldri fra skriptet)", () => {
    // utenom kommentarer og hjelpetekster (echo): kun kjørbar kode
    const code = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => !l.trim().startsWith("#") && !l.trim().startsWith("echo")).join("\n");
    expect(code).toContain("migrate node --experimental-transform-types apps/api/src/expert-registry-main.ts");
    const dockerCommand = code.slice(code.indexOf("docker compose"));
    expect(dockerCommand).not.toMatch(/\s-v\s|--volume|--mount|\s-e\s|--env\s/);
    expect(code).not.toContain("JARVIS_EXPERTISE");
    expect(code).not.toMatch(/worker-main|server\.ts|\/main\.ts|tool-gateway/);
  });
});
