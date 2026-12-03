import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * WP-MC2 (HF3 MC-2, OS10/PC-2): de fem valgfrie organisasjonsflaggene i `ops/nas/provision-business-tenant.sh` (`--tenant-owner`, `--tenant-owner-name`, `--legal-name`, `--registration-id`, `--jurisdiction`).
 * Samme teknikk som `provision-business-tenant.test.mjs`: en falsk `docker` på PATH logger argumentene. Skriptet validerer FØR docker (exit 2), sender hvert flagg som ÉTT argument videre til CLI-en i `migrate`-tjenesten,
 * og uten MC-flagg er kommandolinjen uendret (den eksisterende testfilen låser det). Det beviser IKKE at CLI-en godtar flaggene - det gjør `wpmc2-provision-cli.test.ts` (apps/api).
 */
const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const SCRIPT = join(ROOT, "ops/nas/provision-business-tenant.sh");
const DEFAULT_COMPOSE = join(ROOT, "infra/local/docker-compose.yml");

function run(args) {
  const dir = mkdtempSync(join(tmpdir(), "provision-mc2-"));
  const log = join(dir, "docker-args.log");
  const envFile = join(dir, "env");
  writeFileSync(envFile, "JARVIS_OWNER_NAME=Eier\n");
  writeFileSync(join(dir, "docker"), `#!/usr/bin/env bash\nprintf '%s\\0' "$@" > "${log}"\nexit 0\n`);
  chmodSync(join(dir, "docker"), 0o755);
  const res = spawnSync("bash", [SCRIPT, ...args], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, JARVIS_ENV_FILE: envFile }, encoding: "utf8", timeout: 30_000 });
  const dockerArgs = existsSync(log) ? readFileSync(log, "utf8").split("\0").slice(0, -1) : null;
  return { ...res, out: res.stdout + res.stderr, dockerArgs, envFile };
}

const BASE = (r, cli) => ["compose", "--env-file", r.envFile, "-f", DEFAULT_COMPOSE, "run", "--rm", "--no-deps", "migrate", "node", "--experimental-transform-types", "apps/api/src/provision-business-tenant-main.ts", ...cli];

describe("ops/nas/provision-business-tenant.sh: organisasjonsflagg (WP-MC2)", () => {
  it("er fortsatt gyldig bash, og alle flaggene sendes videre som egne argumenter i fast rekkefølge (confirm sist)", () => {
    expect(spawnSync("bash", ["-n", SCRIPT]).status).toBe(0);
    const r = run(["Eksempel AS", "eksempel", "--legal-name", "Eksempel Holding AS", "--jurisdiction", "NO", "--registration-id", "999 888 777", "--tenant-owner", "person-ekstern", "--tenant-owner-name", "Ekstern Eier", "--confirm", "tenant-eksempel"]);
    expect(r.status, r.out).toBe(0);
    expect(r.dockerArgs).toEqual(BASE(r, [
      "--name", "Eksempel AS", "--slug", "eksempel", "--tenant-owner", "person-ekstern", "--tenant-owner-name", "Ekstern Eier",
      "--legal-name", "Eksempel Holding AS", "--registration-id", "999 888 777", "--jurisdiction", "NO", "--confirm", "tenant-eksempel"
    ]));
  });

  it("uten MC-flagg er kommandolinjen UENDRET (ingen ekstra argumenter)", () => {
    const r = run(["Eksempel AS", "eksempel"]);
    expect(r.dockerArgs).toEqual(BASE(r, ["--name", "Eksempel AS", "--slug", "eksempel"]));
  });

  it("en enkelt eier uten visningsnavn og uten slug virker, og verdier med skall-tegn kommer som ÉN nøyaktig argumentstreng", () => {
    const r = run(["Eksempel AS", "--tenant-owner", "person-ekstern"]);
    expect(r.status, r.out).toBe(0);
    expect(r.dockerArgs).toEqual(BASE(r, ["--name", "Eksempel AS", "--tenant-owner", "person-ekstern"]));
    for (const legal of ["A; rm -rf /", "Navn $(touch /tmp/x) AS", "Navn `id` AS", "Navn && echo hei", "O'Brien  AS"]) {
      const s = run(["Eksempel AS", "--legal-name", legal]);
      expect(s.status, legal).toBe(0);
      expect(s.dockerArgs?.at(-1), legal).toBe(legal);
      expect(s.dockerArgs?.at(-2)).toBe("--legal-name");
    }
  });

  it("ugyldige MC-argumenter avvises FØR docker kjøres (exit 2)", () => {
    const cases = [
      ["Eksempel AS", "--tenant-owner", "Stor-Bokstav"],
      ["Eksempel AS", "--tenant-owner", "a"],
      ["Eksempel AS", "--tenant-owner", "../x"],
      ["Eksempel AS", "--tenant-owner", "x; y"],
      ["Eksempel AS", "--tenant-owner-name", "Uten Eier"],
      ["Eksempel AS", "--tenant-owner", "person-x", "--tenant-owner-name", "a<b"],
      ["Eksempel AS", "--tenant-owner", "person-x", "--tenant-owner-name", "x".repeat(81)],
      ["Eksempel AS", "--legal-name", "x".repeat(201)],
      ["Eksempel AS", "--legal-name", "a\tb"],
      ["Eksempel AS", "--legal-name", "<b>x</b>"],
      ["Eksempel AS", "--registration-id", "123"],
      ["Eksempel AS", "--registration-id", "-123", "--jurisdiction", "NO"],
      ["Eksempel AS", "--registration-id", "x".repeat(41), "--jurisdiction", "NO"],
      ["Eksempel AS", "--jurisdiction", "no"],
      ["Eksempel AS", "--jurisdiction", "NOR"],
      ["Eksempel AS", "--tenant-owner", "person-x", "--tenant-owner", "person-y"],
      ["Eksempel AS", "--legal-name"],
      ["Eksempel AS", "--ukjent", "x"],
      ["Eksempel AS", "--jurisdiction", "NO", "ekstra"]
    ];
    for (const args of cases) {
      const r = run(args);
      expect(r.status, JSON.stringify(args)).toBe(2);
      expect(r.dockerArgs, JSON.stringify(args)).toBeNull();
    }
  });

  it("skriptet leser ikke hemmeligheter og har ingen skjult skriving (statisk vakt, som for de øvrige flaggene)", () => {
    const code = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
    expect(code).not.toMatch(/PASSWORD|SECRET|TOKEN/);
    expect(code).not.toMatch(/\btee\b|>>/);
    expect(code).not.toMatch(/\beval\b/);
  });
});
