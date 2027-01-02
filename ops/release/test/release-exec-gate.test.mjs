/**
 * WP-EV8 del b: det utføreren gir porten (diffen mot LKG), sjekken rett før kandidatkode kjører med nøklene, og avbrudd før migrering. Selve innholdsreglene bor i registeret og prøves mot den ekte CLI-en.
 * Linux/macOS (attrappen startes via et sh-skript).
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { RAW_DIFF_GIT_ARGS } from "../lib/git.mjs";
import { MIGRATIONS, TENANT, createWorld } from "./fixtures/test-repo.mjs";

const worlds = [];
afterEach(() => {
  for (const world of worlds.splice(0)) world.cleanup();
});

const APPLY = ["--apply", "--confirm", TENANT];
const MORE = { [`${MIGRATIONS}/002_more.sql`]: "CREATE TABLE more (id bigint);\n" };

/** Vert med et kjørende system, en grunnlinje og en ny commit med en utgivelse klar for canary. */
async function ready({ files = { "apps/api/src/version.txt": "v2\n" }, changeClass = "E1" } = {}) {
  const world = createWorld();
  worlds.push(world);
  world.startHost();
  expect((await world.run(["baseline", ...APPLY])).code).toBe(0);
  const lkgImages = world.running();
  const sha = world.commit(files, "ny utgivelse");
  const release = world.addRelease({ sha, changeClass });
  return { world, sha, release, lkgImages };
}
const deploy = (world, release, extra = []) => world.run(["deploy", "--release", release, "--stage", "canary", ...extra, ...APPLY]);
const commands = (world) => world.docker().log.map((argv) => argv.join(" "));
const builds = (world) => commands(world).filter((line) => /^compose .* build /.test(line)).length;
const candidatePlans = (world) => commands(world).filter((line) => line.includes("override-candidate.json") && line.includes("migrate-main.ts"));

describe.skipIf(process.platform === "win32")("release-exec: porten får innholdet og sjekkes igjen før kandidatkode kjører", () => {
  it("diffen LKG..HEAD og LKG-en den gjelder følger med forhåndssjekken, sjekken etter byggingen og den atomiske porten", async () => {
    const { world, release } = await ready();
    const result = await deploy(world, release);
    expect(result.code, result.all).toBe(0);
    const inputs = world.docker().register.inputs;
    expect(inputs.map((i) => i.command)).toEqual(["preflight", "preflight", "record deploy"]);
    for (const input of inputs) {
      expect(input.expectLkg).toBe(world.firstSha);
      expect(input.diff).toMatch(/^:100644 100644 [0-9a-f]+ [0-9a-f]+ M\0apps\/api\/src\/version\.txt\0$/);
    }
    // Sjekken etter byggingen kommer før kandidatens `migrate --plan` (kandidatkode med nøklene).
    const log = commands(world);
    const checks = log.flatMap((line, index) => (line.includes("release-main.ts preflight") ? [index] : []));
    expect(checks[1]).toBeLessThan(log.findIndex((line) => line.includes("override-candidate.json") && line.includes("migrate-main.ts")));
    // Forhåndssjekkene bekreftes med samme tenant som porten (feil tenant nektes før noe skjer).
    const preflights = world.docker().registerCalls.filter((c) => c.args[0] === "preflight");
    expect(preflights.map((c) => c.args[c.args.indexOf("--confirm") + 1])).toEqual([TENANT, TENANT]);
  });

  it("portsvar uten registrert autorisasjon (eller uten tillatelse) bytter ingenting", async () => {
    for (const gate_override of [{ recorded: false }, { allowed: false }]) {
      const { world, release, lkgImages } = await ready();
      world.inject({ gate_override });
      const result = await deploy(world, release);
      expect(result.code, result.all).toBe(3);
      expect(result.stderr).toContain("porten sa nei");
      expect(world.running()).toEqual(lkgImages);
      expect(world.journal().phase).toBe("failed_before_switch");
    }
  });

  it("en ventende migrasjon i kandidat-imaget som ikke finnes i diffen stopper utrullingen før porten", async () => {
    const { world, release, lkgImages } = await ready();
    world.setDocker((state) => { state.plans = 0; state.inject.extra_pending_from = 2; });
    const result = await deploy(world, release);
    expect(result.code, result.all).toBe(3);
    expect(result.stderr).toContain("unexpected_pending_migrations");
    expect(result.stderr).toContain("099_hidden.sql");
    expect(world.docker().register.events.filter((e) => e.type === "deploy")).toEqual([]);
    expect(world.running()).toEqual(lkgImages);
  });

  it("frys som inntrer mens det bygges stopper utrullingen før kandidatkode kjører med nøklene", async () => {
    const { world, release, lkgImages } = await ready();
    const before = world.containerIds();
    world.inject({ preflight_deny_from: 2 });
    const result = await deploy(world, release);
    expect(result.code, result.all).toBe(3);
    expect(result.stderr).toContain("freeze:kill_switch_active");
    expect(candidatePlans(world)).toEqual([]);
    expect(world.docker().register.events.filter((e) => e.type !== "manifest")).toEqual([]);
    expect(world.containerIds()).toEqual(before);
    expect(world.running()).toEqual(lkgImages);
    expect(world.journal().phase).toBe("failed_before_switch");
  });

  it("byttes registerets LKG mens det bygges, stoppes utrullingen før kandidatkode kjører med nøklene", async () => {
    const { world, sha, release } = await ready();
    world.setStage(release, "full");
    expect((await world.run(["deploy", "--release", release, "--stage", "full", ...APPLY])).code).toBe(0);
    const running = world.running();
    const next = world.commit({ "apps/api/src/version.txt": "v3\n" });
    const id = world.addRelease({ sha: next, stage: "canary" });
    // LKG-en diffen ble regnet mot (forrige utgivelse) merkes som dårlig mens det bygges: registeret faller tilbake til grunnlinjen.
    world.inject({ rolled_back_on_build: sha });
    const before = candidatePlans(world).length;
    const result = await deploy(world, id);
    expect(result.code, result.all).toBe(3);
    expect(result.stderr).toContain("lkg_changed_since_preflight");
    expect(candidatePlans(world)).toHaveLength(before);
    expect(world.running()).toEqual(running);
  });

  it("avbrudd rett etter byggingen: ingen kandidatkode kjører med nøklene, og ingen utrulling registreres", async () => {
    const { world, release, lkgImages } = await ready();
    world.inject({ sigint_on_candidate_inspect: true });
    const result = await deploy(world, release);
    expect(result.code, result.all).toBe(3);
    expect(result.stderr).toContain("aborted");
    expect(candidatePlans(world)).toEqual([]);
    expect(world.docker().register.inputs.map((i) => i.command)).toEqual(["preflight"]);
    expect(world.running()).toEqual(lkgImages);
  });

  it("avbrudd mens porten svarer: ingenting migreres eller byttes, og ingenting rulles tilbake", async () => {
    const { world, release, lkgImages } = await ready({ files: MORE, changeClass: "E2" });
    const before = world.containerIds();
    world.inject({ sigint_on_gate: true });
    const result = await deploy(world, release, ["--with-migrations"]);
    expect(result.code, result.all).toBe(3);
    expect(result.stderr).toContain("aborted");
    expect(world.docker().applied).toEqual(["001_init.sql"]);
    expect(world.containerIds()).toEqual(before);
    expect(world.running()).toEqual(lkgImages);
    expect(world.docker().register.events.filter((e) => e.type === "rollback")).toEqual([]);
    expect(world.journal().phase).toBe("failed_before_switch");
    // Utrullingen ble registrert som autorisert (teller i budsjettet), men aldri utført: neste forsøk går.
    expect((await deploy(world, release, ["--with-migrations"])).code).toBe(0);
  });

  it("migrasjoner i en utgivelse erklært lavere enn E2 nektes før noe bygges", async () => {
    const { world, release } = await ready({ files: MORE, changeClass: "E1" });
    const built = builds(world);
    const result = await deploy(world, release, ["--with-migrations"]);
    expect(result.code, result.all).toBe(3);
    expect(result.stderr).toContain("migrations_require_class_e2");
    expect(builds(world)).toBe(built);
    expect(world.docker().applied).toEqual(["001_init.sql"]);
  });

  it("utføreren henter diffen med nøyaktig de argumentene registerets klassifisering krever (diff-paths.ts)", () => {
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../../modules/self-modification/src/evolution/diff-paths.ts"), "utf8");
    const args = /RAW_DIFF_GIT_ARGS: readonly string\[\] = Object\.freeze\((\[[^\]]*\])\)/.exec(source)?.[1];
    expect(JSON.parse(args ?? "null")).toEqual([...RAW_DIFF_GIT_ARGS]);
  });
});
