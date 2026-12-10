import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * WP-MC5b (K7): `ops/nas/sanitized-export.sh`. Samme teknikk som `wpmc5b-vault-refs.test.mjs`: en falsk `docker` pa PATH logger argumentene og stdin og kan skrive til stdout. Skriptet kjorer CLI-en i `migrate`-tjenesten (kun den har admin-DB), tar ut vertens `--out`/`--in` selv (filen
 * skrives med modus 0600, overskriver ALDRI og fjernes hvis kjoringen feiler; importfilen gis pa stdin), og sender alt annet videre som EN streng hver. Valideringen av verdiene og alle miljoregler gjor CLI-en (`apps/api/test/wpmc5b-sanitized-export-cli.test.ts`).
 */
const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const SCRIPT = join(ROOT, "ops/nas/sanitized-export.sh");
const DEFAULT_COMPOSE = join(ROOT, "infra/local/docker-compose.yml");
const SENTINEL = ["ikke", "i", "args", "eller", "utdata"].join("_");
const ARTIFACT = '{"schema":"sanitized-export/v1","export_id":"exp_test"}\n';

function makeWorld() {
  const dir = mkdtempSync(join(tmpdir(), "sanexp-test-"));
  const log = join(dir, "docker-args.log");
  const envFile = join(dir, "env");
  writeFileSync(envFile, `JARVIS_DB_ADMIN_PASSWORD=${SENTINEL}\nJARVIS_OWNER_NAME=Eier\n`);
  writeFileSync(join(dir, "docker"), `#!/usr/bin/env bash\nprintf '%s\\0' "$@" > "${log}"\ncat > "${log}.stdin"\nif [ -n "\${FAKE_DOCKER_STDERR:-}" ]; then printf '%s' "$FAKE_DOCKER_STDERR" >&2; fi\nif [ -n "\${FAKE_DOCKER_STDOUT:-}" ]; then printf '%s' "$FAKE_DOCKER_STDOUT"; fi\nexit "\${FAKE_DOCKER_EXIT:-0}"\n`);
  chmodSync(join(dir, "docker"), 0o755);
  return { dir, log, envFile };
}

function run(args, { env = {}, world = makeWorld() } = {}) {
  const res = spawnSync("bash", [SCRIPT, ...args], { env: { ...process.env, PATH: `${world.dir}:${process.env.PATH}`, JARVIS_ENV_FILE: world.envFile, ...env }, encoding: "utf8", timeout: 30_000 });
  const dockerArgs = existsSync(world.log) ? readFileSync(world.log, "utf8").split("\0").slice(0, -1) : null;
  const dockerStdin = existsSync(`${world.log}.stdin`) ? readFileSync(`${world.log}.stdin`, "utf8") : null;
  return { ...res, out: res.stdout + res.stderr, dockerArgs, dockerStdin, world };
}

const BASE = (r, cmd, cli) => ["compose", "--env-file", r.world.envFile, "-f", DEFAULT_COMPOSE, "run", "--rm", "--no-deps", "-T", "migrate", "node", "--experimental-transform-types", "apps/api/src/sanitized-export-main.ts", cmd, ...cli];

describe("ops/nas/sanitized-export.sh", () => {
  it("er gyldig bash og kjorbart (eksekveringsbit satt)", () => {
    expect(spawnSync("bash", ["-n", SCRIPT]).status).toBe(0);
    expect(statSync(SCRIPT).mode & 0o111).not.toBe(0);
  });

  it("allowlist kjorer CLI-en i migrate-tjenesten uten flagg; aldri api/worker; ingen fil", () => {
    const r = run(["allowlist"]);
    expect(r.status, r.out).toBe(0);
    expect(r.dockerArgs).toEqual(BASE(r, "allowlist", []));
    expect(r.dockerArgs).not.toContain("api");
    expect(r.dockerArgs).not.toContain("worker");
  });

  it("export uten --confirm er en torrkjoring: ingen fil, argumentene uendret, stdin er tomt", () => {
    const cli = ["--tenant", "tenant-eksempel", "--target-environment", "staging"];
    const r = run(["export", ...cli]);
    expect(r.status, r.out).toBe(0);
    expect(r.dockerArgs).toEqual(BASE(r, "export", cli));
    expect(r.dockerStdin).toBe("");
  });

  it("export --confirm KREVER --out (filen er resultatet), og --out uten --confirm avvises: begge FOER docker", () => {
    const base = ["export", "--tenant", "tenant-eksempel", "--target-environment", "staging"];
    const noOut = run([...base, "--confirm", "tenant-eksempel"]);
    expect(noOut.status).toBe(2);
    expect(noOut.dockerArgs).toBeNull();
    expect(noOut.out).toContain("krever --out");
    const dir = mkdtempSync(join(tmpdir(), "sanexp-out-"));
    const noConfirm = run([...base, "--out", join(dir, "f.json")]);
    expect(noConfirm.status).toBe(2);
    expect(noConfirm.dockerArgs).toBeNull();
    expect(existsSync(join(dir, "f.json"))).toBe(false);
  });

  it("export --confirm --out: filen far selve eksporten (stdout), modus 0600; --out og stien sendes ALDRI til containeren; stdin er tomt", () => {
    const dir = mkdtempSync(join(tmpdir(), "sanexp-out-"));
    const out = join(dir, "eksport.json");
    const cli = ["--tenant", "tenant-eksempel", "--target-environment", "staging", "--confirm", "tenant-eksempel"];
    const r = run(["export", ...cli, "--out", out], { env: { FAKE_DOCKER_STDOUT: ARTIFACT } });
    expect(r.status, r.out).toBe(0);
    expect(readFileSync(out, "utf8")).toBe(ARTIFACT);
    expect(statSync(out).mode & 0o777).toBe(0o600);
    expect(r.dockerArgs).toEqual(BASE(r, "export", cli));
    expect(r.dockerArgs.join("\n")).not.toContain(out);
    expect(r.dockerStdin).toBe("");
    expect(r.stderr).toContain("eksportfilen er skrevet til");
    expect(r.stdout).toBe(""); // terminalen far aldri filen
  });

  it("H09: stderr fra docker/compose (advarsler, containerlogg) havner ALDRI i eksportfilen: filen er noyaktig stdout, og stderr gar til terminalen", () => {
    const dir = mkdtempSync(join(tmpdir(), "sanexp-out-"));
    const out = join(dir, "kun-stdout.json");
    const warning = "WARN[0000] noe fra docker compose som ikke hører hjemme i en fil";
    const cli = ["--tenant", "tenant-eksempel", "--target-environment", "staging", "--confirm", "tenant-eksempel"];
    const r = run(["export", ...cli, "--out", out], { env: { FAKE_DOCKER_STDOUT: ARTIFACT, FAKE_DOCKER_STDERR: warning } });
    expect(r.status, r.out).toBe(0);
    expect(readFileSync(out, "utf8")).toBe(ARTIFACT);
    expect(readFileSync(out, "utf8")).not.toContain("WARN");
    expect(r.stderr).toContain(warning);
    expect(r.stdout).toBe("");
  });

  it("en eksisterende fil overskrives ALDRI (avvist FOER docker, filen er uendret); manglende mappe avvises", () => {
    const dir = mkdtempSync(join(tmpdir(), "sanexp-out-"));
    const out = join(dir, "finnes.json");
    writeFileSync(out, "ORIGINAL");
    const cli = ["--tenant", "tenant-eksempel", "--target-environment", "staging", "--confirm", "tenant-eksempel"];
    const r = run(["export", ...cli, "--out", out], { env: { FAKE_DOCKER_STDOUT: ARTIFACT } });
    expect(r.status).toBe(2);
    expect(r.dockerArgs).toBeNull();
    expect(readFileSync(out, "utf8")).toBe("ORIGINAL");
    const missing = run(["export", ...cli, "--out", join(dir, "finnes-ikke", "f.json")]);
    expect(missing.status).toBe(2);
    expect(missing.dockerArgs).toBeNull();
  });

  it("feiler containeren, fjernes den halvferdige filen og samme avslutningskode gis videre (aldri en fil som ser ekte ut)", () => {
    const dir = mkdtempSync(join(tmpdir(), "sanexp-out-"));
    const out = join(dir, "feil.json");
    const cli = ["--tenant", "tenant-eksempel", "--target-environment", "staging", "--confirm", "tenant-eksempel"];
    const r = run(["export", ...cli, "--out", out], { env: { FAKE_DOCKER_EXIT: "3", FAKE_DOCKER_STDOUT: "halv" } });
    expect(r.status).toBe(3);
    expect(existsSync(out)).toBe(false);
    const other = run(["export", ...cli, "--out", join(dir, "f2.json")], { env: { FAKE_DOCKER_EXIT: "2" } });
    expect(other.status).toBe(2);
    expect(existsSync(join(dir, "f2.json"))).toBe(false);
  });

  it("import --in: filen gis pa stdin (uendret), --in sendes aldri til containeren, og --confirm passerer", () => {
    const dir = mkdtempSync(join(tmpdir(), "sanexp-in-"));
    const file = join(dir, "eksport.json");
    writeFileSync(file, ARTIFACT);
    const r = run(["import", "--in", file, "--confirm", `exp_${"ab".repeat(16)}`]);
    expect(r.status, r.out).toBe(0);
    expect(r.dockerArgs).toEqual(BASE(r, "import", ["--confirm", `exp_${"ab".repeat(16)}`]));
    expect(r.dockerArgs.join("\n")).not.toContain(file);
    expect(r.dockerStdin).toBe(ARTIFACT);
    const dry = run(["import", "--in", file]);
    expect(dry.dockerArgs).toEqual(BASE(dry, "import", []));
  });

  it("import uten --in, med en fil som ikke finnes, eller med --out avvises FOER docker (exit 2)", () => {
    const dir = mkdtempSync(join(tmpdir(), "sanexp-in-"));
    for (const args of [["import"], ["import", "--in", join(dir, "finnes-ikke.json")], ["import", "--in", dir], ["import", "--in", join(dir, "a.json"), "--out", join(dir, "b.json")], ["import", "--in"]]) {
      const r = run(args);
      expect(r.status, JSON.stringify(args)).toBe(2);
      expect(r.dockerArgs, JSON.stringify(args)).toBeNull();
    }
  });

  it("--in hører til import, --out til export, og allowlist tar ingen av dem (exit 2 FOER docker)", () => {
    const dir = mkdtempSync(join(tmpdir(), "sanexp-x-"));
    const file = join(dir, "a.json");
    writeFileSync(file, ARTIFACT);
    for (const args of [["export", "--tenant", "t", "--target-environment", "staging", "--in", file], ["allowlist", "--out", join(dir, "o.json")], ["allowlist", "--in", file], ["export", "--out", "a", "--out", "b"]]) {
      const r = run(args);
      expect(r.status, JSON.stringify(args)).toBe(2);
      expect(r.dockerArgs, JSON.stringify(args)).toBeNull();
    }
  });

  it("argumenter med skall-tegn kommer som EN noyaktig streng hver (aldri tolket av skallet), og rekkefolgen er bevart", () => {
    for (const odd of ["A; rm -rf /", "Grunn $(touch /tmp/x) AS", "Grunn `id`", "Grunn && echo hei", "O'Brien  sa nei"]) {
      const cli = ["--tenant", odd, "--target-environment", "staging"];
      const r = run(["export", ...cli]);
      expect(r.status, odd).toBe(0);
      expect(r.dockerArgs, odd).toEqual(BASE(r, "export", cli));
    }
  });

  it("ukjent eller manglende kommando avvises FOER docker (exit 2); kontrolltegn i et argument likedan", () => {
    for (const args of [[], ["dump"], ["EXPORT"], ["export;ls"], ["--tenant", "t"], [""], ["import-all"]]) {
      const r = run(args);
      expect(r.status, JSON.stringify(args)).toBe(2);
      expect(r.dockerArgs, JSON.stringify(args)).toBeNull();
    }
    for (const bad of ["a\nb", `a${String.fromCharCode(27)}b`, "a\tb", `a${String.fromCharCode(7)}b`]) {
      const r = run(["export", "--tenant", bad, "--target-environment", "staging"]);
      expect(r.status, JSON.stringify(bad)).toBe(2);
      expect(r.out).toContain("ugyldig argument (kontrolltegn)");
      expect(r.dockerArgs).toBeNull();
    }
  });

  it("manglende compose- eller env-fil avvises FOER docker; feil fra docker gir samme avslutningskode (ingen stille suksess)", () => {
    expect(run(["allowlist"], { env: { JARVIS_COMPOSE_FILE: join(tmpdir(), "finnes-ikke.yml") } }).status).toBe(2);
    expect(run(["allowlist"], { env: { JARVIS_ENV_FILE: join(tmpdir(), "finnes-ikke.env") } }).status).toBe(2);
    expect(run(["allowlist"], { env: { FAKE_DOCKER_EXIT: "3" } }).status).toBe(3);
  });

  it("ingen hemmeligheter fra env-filen folger med argumenter eller utdata, og skriptet leser ikke env-filens innhold, monterer ingen vertskatalog og har ingen eval/tee (statisk vakt)", () => {
    const r = run(["allowlist"]);
    expect(r.dockerArgs?.join("\n")).not.toContain(SENTINEL);
    expect(r.out).not.toContain(SENTINEL);
    const code = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
    expect(code).not.toMatch(/PASSWORD|SECRET|TOKEN/);
    expect(code).not.toMatch(/grep .*"\$ENV_FILE"/);
    expect(code).not.toMatch(/\btee\b|\beval\b/);
    expect(code).not.toMatch(/--volume|--mount|\s-v\s+\S+:\S+/); // ingen vertskatalog inn i containeren: filen gar via stdin/stdout (`command -v docker` er en kommandosjekk, ikke et volum)
    expect(code).toContain("umask 077");
    expect(code).toContain("set -o noclobber");
    expect(code).toContain("sanitized-export-main.ts");
  });
});
