/**
 * WP-EV8 del b: utføreren som EKTE kommandolinje mot et ekte git-repo og ekte filer, med en falsk `docker` på PATH (ingen Docker i testmiljøet). Registeret er en attrapp med samme utskriftsform som
 * `release-cli.ts`; den ekte CLI-en mot ekte database testes i `apps/api/test/ev8b-release-exec-flow-db.test.ts`. Linux/macOS (attrappen startes via et sh-skript).
 */
import { readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../release-exec.mjs";
import { MIGRATIONS, TENANT, composeDoc, createWorld } from "./fixtures/test-repo.mjs";

const worlds = [];
afterEach(() => {
  for (const world of worlds.splice(0)) world.cleanup();
});

/** Vert med et kjørende system, en grunnlinje registrert og en ny commit med en utgivelse klar for `stage`. */
async function ready({ files = { "apps/api/src/version.txt": "v2\n" }, stage = "canary" } = {}) {
  const world = createWorld();
  worlds.push(world);
  world.startHost();
  expect((await world.run(["baseline", "--apply", "--confirm", TENANT])).code).toBe(0);
  const lkgImages = world.running();
  const sha = world.commit(files, "ny utgivelse");
  // Migrasjoner krever klasse E2 (attrappen har ingen godkjenningsregel; den ekte CLI-en nekter E2 helt).
  const changeClass = Object.keys(files).some((path) => path.startsWith(MIGRATIONS)) ? "E2" : "E1";
  const release = world.addRelease({ sha, stage, changeClass });
  return { world, sha, release, lkgImages };
}
const APPLY = ["--apply", "--confirm", TENANT];
const deploy = (world, release, stage = "canary", extra = []) => world.run(["deploy", "--release", release, "--stage", stage, ...extra]);
const events = (world) => world.docker().register.events;

describe.skipIf(process.platform === "win32")("release-exec: grunnlinje, tørrkjøring og utrulling", () => {
  it("baseline: tørrkjøring registrerer ingenting; --apply registrerer de kjørende imagene som last-known-good", async () => {
    const world = createWorld();
    worlds.push(world);
    world.startHost();
    const dry = await world.run(["baseline"]);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain("tørrkjøring");
    expect(world.docker().register.manifests).toEqual([]);
    expect(world.localLkg()).toBeNull();

    const real = await world.run(["baseline", "--apply", "--confirm", TENANT]);
    expect(real.code, real.all).toBe(0);
    expect(real.stdout).toContain("OFFSITE_NOT_CONFIGURED");
    const [manifest] = world.docker().register.manifests;
    expect(manifest).toMatchObject({ git_sha: world.firstSha, health: "healthy", lkg: true, release_id: null, migration_head: "001_init.sql" });
    expect(manifest.images).toMatchObject(world.running());
    expect(manifest.images.migrate).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(manifest.config_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(world.localLkg().current.git_sha).toBe(world.firstSha);
    for (const name of ["api", "worker", "migrate"]) expect(world.tagged(`localhost/jarvis-release/${name}:lkg`)).toBe(manifest.images[name]);
  });

  it("baseline nekter når tjenestene ikke er friske eller migrasjonene ikke er anvendt", async () => {
    const world = createWorld();
    worlds.push(world);
    world.startHost();
    world.setDocker((state) => { state.applied = []; });
    const behind = await world.run(["baseline", "--apply", "--confirm", TENANT]);
    expect(behind.code).toBe(3);
    expect(behind.stderr).toContain("baseline_database_mismatch");
    world.setDocker((state) => { state.applied = ["001_init.sql"]; state.containers.api[0].health = "unhealthy"; });
    const sick = await world.run(["baseline", "--apply", "--confirm", TENANT]);
    expect(sick.code).toBe(3);
    expect(sick.stderr).toContain("baseline_unhealthy");
    expect(world.docker().register.manifests).toEqual([]);
  });

  it("canary og full: tørrkjøring endrer ingenting; additive migrasjoner krever --with-migrations; full flytter LKG", async () => {
    const { world, sha, release, lkgImages } = await ready({
      files: { "apps/api/src/version.txt": "v2\n", [`${MIGRATIONS}/002_more.sql`]: "CREATE TABLE more (id bigint);\nALTER TABLE things ADD COLUMN note text;\n" }
    });
    const before = world.containerIds();
    const treesBefore = readdirSync(join(world.stateDir, "trees")).sort();
    const dry = await deploy(world, release, "canary", ["--with-migrations"]);
    expect(dry.code, dry.all).toBe(0);
    expect(dry.stdout).toContain("tørrkjøring");
    expect(dry.stdout).toContain("002_more.sql");
    expect(world.containerIds()).toEqual(before);
    expect(events(world).filter((e) => e.type === "deploy")).toEqual([]);
    expect(world.localLkg().current.git_sha).toBe(world.firstSha);
    // Tørrkjøringen skriver ingenting i tilstandsmappen: samme journal og ingen nye eksporter.
    expect(world.journal().op).toBe("baseline");
    expect(readdirSync(join(world.stateDir, "trees")).sort()).toEqual(treesBefore);

    const refused = await deploy(world, release, "canary", APPLY);
    expect(refused.code).toBe(3);
    expect(refused.stderr).toContain("migrations_require_with_migrations_flag");
    expect(world.containerIds()).toEqual(before);

    const canary = await deploy(world, release, "canary", ["--with-migrations", ...APPLY]);
    expect(canary.code, canary.all).toBe(0);
    expect(canary.stdout).toContain("(E2 config), klar for utrulling");
    const running = world.running();
    expect(running.api).not.toBe(lkgImages.api);
    expect(world.tagged("jarvis-api")).toBe(running.api);
    expect(world.docker().applied).toEqual(["001_init.sql", "002_more.sql"]);
    expect(world.localLkg().current.git_sha).toBe(world.firstSha);
    expect(events(world).filter((e) => e.type === "deploy")).toHaveLength(1);
    expect(world.docker().register.manifests.at(-1)).toMatchObject({ git_sha: sha, release_id: release, health: "healthy", lkg: false, migration_head: "002_more.sql" });
    expect(world.journal().phase).toBe("done");

    // `up` startet kun de langtkjørende tjenestene, uten bygging og uten avhengigheter (migrate kjøres for seg), og alltid på nytt.
    const ups = world.docker().log.filter((a) => a[0] === "compose" && a.includes("up") && a.includes("--force-recreate"));
    expect(ups).toHaveLength(1);
    expect(ups[0].slice(ups[0].indexOf("up"))).toEqual(["up", "-d", "--no-build", "--no-deps", "--force-recreate", "api", "worker"]);

    // Register-kallene (porten) kjørte alltid med LKG-imaget, aldri med kandidaten; etter grunnlinjen pinnet til image-ID-en, så ingen tagg kan bytte det.
    const calls = world.docker().registerCalls;
    expect(calls.length).toBeGreaterThan(3);
    for (const call of calls) expect(call.image, call.args.join(" ")).toBe(world.localLkg().current.images.migrate);
    for (const call of calls.slice(1)) expect(call.ref, call.args.join(" ")).toBe(world.localLkg().current.images.migrate);

    world.setStage(release, "full");
    const full = await deploy(world, release, "full", ["--with-migrations", ...APPLY]);
    expect(full.code, full.all).toBe(0);
    expect(world.localLkg().current).toMatchObject({ git_sha: sha, release_id: release });
    expect(world.localLkg().previous[0].git_sha).toBe(world.firstSha);
    expect(world.tagged("localhost/jarvis-release/api:lkg")).toBe(world.running().api);
    expect(world.docker().register.manifests.at(-1)).toMatchObject({ lkg: true, git_sha: sha });
  });

  it("porten avgjør: avslag ved gated-registrering bytter ingenting og migrerer ikke", async () => {
    const { world, release, lkgImages } = await ready({ files: { [`${MIGRATIONS}/002_more.sql`]: "CREATE TABLE more (id bigint);\n" } });
    world.setDocker((state) => { state.register.deny_gate = ["freeze:deploy:global"]; });
    const before = world.containerIds();
    const result = await deploy(world, release, "canary", ["--with-migrations", ...APPLY]);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("freeze:deploy:global");
    expect(world.containerIds()).toEqual(before);
    expect(world.running()).toEqual(lkgImages);
    expect(world.docker().applied).toEqual(["001_init.sql"]);
    expect(world.journal().phase).toBe("failed_before_switch");
  });

  it("forhåndssjekken sier nei før noe bygges (preflight-avslag, brytende migrasjon, infra-endring, skittent arbeidstre, feil HEAD)", async () => {
    const { world, release } = await ready();
    const builds = () => world.docker().log.filter((a) => a.includes("build") && a[0] === "compose").length;
    const built = builds();

    world.setDocker((state) => { state.register.deny_preflight = ["approval_flow_not_wired"]; });
    expect((await deploy(world, release, "canary", APPLY)).stderr).toContain("approval_flow_not_wired");
    world.setDocker((state) => { state.register.deny_preflight = []; });

    const untracked = join(world.repo, "apps/api/src/extra.ts");
    writeFileSync(untracked, "export {};\n");
    expect((await deploy(world, release, "canary", APPLY)).stderr).toContain("worktree_dirty");
    rmSync(untracked);

    world.commit({ "apps/api/src/version.txt": "v3\n" });
    expect((await deploy(world, release, "canary", APPLY)).stderr).toContain("head_is_not_release_commit");

    const dropSha = world.commit({ [`${MIGRATIONS}/002_drop.sql`]: "ALTER TABLE things DROP COLUMN name;\n" });
    const dropped = world.addRelease({ sha: dropSha });
    const breaking = await deploy(world, dropped, "canary", ["--with-migrations", ...APPLY]);
    expect(breaking.code).toBe(3);
    expect(breaking.stderr).toContain("migration_breaking");
    expect(breaking.stderr).toContain("002_drop.sql:1");

    const infraSha = world.commit({ [`${MIGRATIONS}/002_drop.sql`]: null, "infra/local/bootstrap-databases.sql": "SELECT 2;\n" });
    const infra = world.addRelease({ sha: infraSha });
    expect((await deploy(world, infra, "canary", APPLY)).stderr).toContain("infra_change_requires_manual_update");

    const serviceSha = world.commit({
      "infra/local/bootstrap-databases.sql": "SELECT 1;\n",
      "infra/local/docker-compose.yml": composeDoc({ extra: { image: "x:1", restart: "unless-stopped" } })
    });
    expect((await deploy(world, world.addRelease({ sha: serviceSha }), "canary", APPLY)).stderr).toContain("service_set_changed");

    const changedSha = world.commit({
      "infra/local/docker-compose.yml": composeDoc({ postgres: { image: "pgvector/pgvector:pg17", restart: "unless-stopped" } })
    });
    expect((await deploy(world, world.addRelease({ sha: changedSha }), "canary", APPLY)).stderr).toContain("infra_change_requires_manual_update");

    // Rettigheter i en BYGD tjeneste, eller en tjeneste som slutter å kjøre hele tiden, rulles ut for hånd.
    const withApi = (patch) => {
      const doc = composeDoc();
      doc.services.api = { ...doc.services.api, ...patch };
      return doc;
    };
    for (const [patch, reason, detail] of [
      [{ volumes: ["/var/run/docker.sock:/var/run/docker.sock"] }, "privilege_change_requires_manual_update", "api.volumes"],
      [{ privileged: true }, "privilege_change_requires_manual_update", "api.privileged"],
      [{ build: { ...composeDoc().services.api.build, ssh: ["default"] } }, "privilege_change_requires_manual_update", "api.build"],
      [{ post_start: [{ command: "id", user: "root", privileged: true }] }, "privilege_change_requires_manual_update", "api.post_start"],
      [{ deploy: { resources: { reservations: { devices: [{ capabilities: ["gpu"] }] } } } }, "privilege_change_requires_manual_update", "api.deploy"],
      [{ healthcheck: undefined }, "privilege_change_requires_manual_update", "api.healthcheck"],
      [{ healthcheck: { disable: true } }, "privilege_change_requires_manual_update", "api.healthcheck"],
      [{ healthcheck: { test: ["NONE"] } }, "privilege_change_requires_manual_update", "api.healthcheck"],
      [{ restart: "no" }, "service_set_changed", "hvilke som kjører hele tiden"]
    ]) {
      const sha = world.commit({ "infra/local/docker-compose.yml": withApi(patch) });
      const result = await deploy(world, world.addRelease({ sha }), "canary", APPLY);
      expect(result.code, result.all).toBe(3);
      expect(result.stderr).toContain(reason);
      expect(result.stderr).toContain(detail);
    }
    expect(builds()).toBe(built);
    expect(events(world).filter((e) => e.type === "deploy")).toEqual([]);
  });

  it("en endret miljøverdi i en bygd tjeneste er lov (det er slik nye flagg rulles ut)", async () => {
    const doc = composeDoc();
    doc.services.api = { ...doc.services.api, environment: { ...doc.services.api.environment, JARVIS_NEW_FLAG: "on" } };
    const { world, release } = await ready({ files: { "infra/local/docker-compose.yml": doc } });
    const result = await deploy(world, release, "canary");
    expect(result.code, result.all).toBe(0);
    expect(result.stdout).toContain("klar for utrulling");
  });

  it("nekter når kjørende tjenester er laget med en ekstra compose-fil (en override ville ellers forsvunnet stille)", async () => {
    const { world, release } = await ready();
    world.setDocker((state) => { state.containers.api[0].configFiles += ",/srv/jarvis/docker-compose.job-runner.yml"; });
    const result = await deploy(world, release, "canary", APPLY);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("compose_files_mismatch");
  });

  it("byggefeil: ingenting byttes og ingen utrulling registreres", async () => {
    const { world, release, lkgImages } = await ready({ files: { "apps/api/behaviour.json": { build_fails: true } } });
    const before = world.containerIds();
    const result = await deploy(world, release, "canary", APPLY);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("build_failed");
    expect(world.containerIds()).toEqual(before);
    expect(world.running()).toEqual(lkgImages);
    expect(world.tagged("jarvis-api")).toBe(lkgImages.api);
    expect(events(world).filter((e) => e.type === "deploy")).toEqual([]);
    expect(world.journal().phase).toBe("failed_before_switch");
  });
});

describe.skipIf(process.platform === "win32")("release-exec: feil midt i byttet ruller tilbake til NØYAKTIG siste kjente gode tilstand", () => {
  const expectRolledBack = (world, lkgImages, release) => {
    expect(world.running()).toEqual(lkgImages);
    // Rollbacken brukte LKG-commitens EGNE compose-filer (eksporten av den commiten), ikke kandidatens.
    for (const name of ["api", "worker"]) expect(world.docker().containers[name][0].configFiles).toContain(`/trees/${world.firstSha}-`);
    for (const name of ["api", "worker"]) expect(world.tagged(`jarvis-${name}`)).toBe(lkgImages[name]);
    expect(world.tagged("jarvis-migrate")).toBe(world.localLkg().current.images.migrate);
    expect(world.localLkg().current.git_sha).toBe(world.firstSha);
    expect(events(world).find((e) => e.type === "rollback")).toMatchObject({ release_id: release });
    expect(world.journal().phase).toBe("rolled_back");
  };

  it("feil midt i `up` (api byttet, worker ikke) -> rollback, manifest «unhealthy» og rollback registrert", async () => {
    const { world, sha, release, lkgImages } = await ready();
    world.inject({ fail_up_after: 1 });
    const result = await deploy(world, release, "canary", APPLY);
    expect(result.code, result.all).toBe(5);
    expect(result.stderr).toContain("up_failed");
    expectRolledBack(world, lkgImages, release);
    const unhealthy = world.docker().register.manifests.at(-1);
    expect(unhealthy).toMatchObject({ git_sha: sha, health: "unhealthy", lkg: false, release_id: release });
    expect(events(world).find((e) => e.type === "rollback").reason).toBe("health_check_failed");
  });

  it("usunn helsesjekk på kandidaten -> rollback", async () => {
    const { world, release, lkgImages } = await ready({ files: { "apps/api/behaviour.json": { health: { api: "unhealthy" } } } });
    const result = await deploy(world, release, "canary", APPLY);
    expect(result.code, result.all).toBe(5);
    // Nøyaktig «unhealthy» med en gang, ikke helsefristen som går ut en stund senere.
    expect(result.stderr).toContain("utrullingen feilet (unhealthy: api)");
    expectRolledBack(world, lkgImages, release);
  });

  it("krasjløkke (omstarter uten healthcheck) -> helsefristen går ut -> rollback", async () => {
    const { world, release, lkgImages } = await ready({ files: { "apps/api/behaviour.json": { crashloop: ["worker"] } } });
    const result = await deploy(world, release, "canary", APPLY);
    expect(result.code, result.all).toBe(5);
    expect(result.stderr).toContain("health_timeout");
    expectRolledBack(world, lkgImages, release);
  });

  it("migrasjonen feiler -> rollback, og LKG-containerne kjører", async () => {
    const { world, release, lkgImages } = await ready({ files: { [`${MIGRATIONS}/002_more.sql`]: "CREATE TABLE more (id bigint);\n" } });
    world.inject({ migrate_fails: true });
    const result = await deploy(world, release, "canary", ["--with-migrations", ...APPLY]);
    expect(result.code, result.all).toBe(5);
    expect(result.stderr).toContain("migrate_failed");
    expectRolledBack(world, lkgImages, release);
    expect(world.docker().applied).toEqual(["001_init.sql"]);
  });

  it("drept midt i byttet: neste utrulling nektes til «rollback» har satt LKG tilbake", async () => {
    const { world, release, lkgImages } = await ready();
    world.inject({ kill_parent_after: 1 });
    const killed = await deploy(world, release, "canary", APPLY);
    expect(killed.signal).toBe("SIGKILL");
    expect(world.journal().phase).toBe("switching");
    expect(world.running()).not.toEqual(lkgImages);

    const blocked = await deploy(world, release, "canary", APPLY);
    expect(blocked.code).toBe(3);
    expect(blocked.stderr).toContain("unfinished_operation");
    expect((await world.run(["baseline", ...APPLY])).stderr).toContain("unfinished_operation");

    const dry = await world.run(["rollback"]);
    expect(dry.code, dry.all).toBe(0);
    expect(dry.stdout).toContain("tørrkjøring");
    expect(world.running()).not.toEqual(lkgImages);

    const back = await world.run(["rollback", ...APPLY]);
    expect(back.code, back.all).toBe(0);
    expectRolledBack(world, lkgImages, release);
  });

  it("SIGINT midt i byttet: rollback fullføres og registreres som eierens valg", async () => {
    const { world, release, lkgImages } = await ready();
    world.inject({ sigint_parent_after: 1 });
    const result = await deploy(world, release, "canary", APPLY);
    expect(result.code, result.all).toBe(5);
    expectRolledBack(world, lkgImages, release);
    expect(events(world).find((e) => e.type === "rollback").reason).toBe("owner_decision");
    expect(world.docker().register.manifests.every((m) => m.health !== "unhealthy")).toBe(true);
  });

  it("brutt terminal (SIGHUP) midt i byttet: utføreren dør ikke, den ruller tilbake", async () => {
    const { world, release, lkgImages } = await ready();
    world.inject({ sigint_parent_after: 1, parent_signal: "SIGHUP" });
    const result = await deploy(world, release, "canary", APPLY);
    expect(result.signal).toBeNull();
    expect(result.code, result.all).toBe(5);
    expectRolledBack(world, lkgImages, release);
  });

  it("en gammel engangscontainer (`compose run`) for en tjeneste ødelegger verken helsesjekk, utrulling eller rollback", async () => {
    const { world, release, lkgImages } = await ready();
    world.setDocker((state) => {
      state.containers.api.push({ id: "e".repeat(64), image: `sha256:${"f".repeat(64)}`, status: "exited", health: "unhealthy", restarts: 0, oneoff: true, configFiles: "x/docker-compose.yml" });
    });
    // `up` i attrappen erstatter containerlisten, så en ny engangscontainer legges inn etter hvert bytte.
    world.inject({ keep_oneoff: true });
    const result = await deploy(world, release, "canary", APPLY);
    expect(result.code, result.all).toBe(0);
    const back = await world.run(["rollback", ...APPLY]);
    expect(back.code, back.all).toBe(0);
    expect(world.running()).toEqual(lkgImages);
  });

  it("SIGINT under bygget: ingenting byttes", async () => {
    const { world, release, lkgImages } = await ready();
    const before = world.containerIds();
    world.inject({ sigint_parent_on_build: true });
    const result = await deploy(world, release, "canary", APPLY);
    expect(result.code, result.all).toBe(3);
    expect(result.stderr).toContain("aborted");
    expect(world.containerIds()).toEqual(before);
    expect(world.running()).toEqual(lkgImages);
    expect(events(world).filter((e) => e.type === "deploy")).toEqual([]);
  });

  it("manglende migrate-image (f.eks. etter «docker image prune -a») får aldri compose til å BYGGE kandidaten for å lese registeret", async () => {
    const { world, release } = await ready();
    world.setDocker((state) => {
      const migrate = world.localLkg().current.images.migrate;
      delete state.records[migrate];
      for (const [ref, id] of Object.entries(state.images)) if (id === migrate) delete state.images[ref];
    });
    const calls = world.docker().registerCalls.length;
    const dry = await deploy(world, release);
    expect(dry.code, dry.all).toBe(3);
    expect(dry.stderr).toContain("register_image_missing");
    const rollback = await world.run(["rollback"]);
    expect(rollback.code, rollback.all).toBe(3);
    expect(rollback.stderr).toContain("register_image_missing");
    expect(rollback.stderr).toContain("lkg_image_missing");
    const status = await world.run(["status"]);
    expect(status.code, status.all).toBe(0);
    expect(status.stdout).toContain("registeret: ikke lesbart (register_image_missing)");
    expect(world.docker().implicitBuilds ?? []).toEqual([]);
    expect(world.docker().registerCalls.length).toBe(calls);
  });

  it("uten lokal LKG-kopi leser `deploy` aldri registeret med kandidatens compose-filer (som ikke er kontrollert ennå)", async () => {
    const doc = composeDoc();
    doc.services.migrate = { ...doc.services.migrate, volumes: ["/:/host"] };
    const { world, release } = await ready({ files: { "infra/local/docker-compose.yml": doc } });
    rmSync(join(world.stateDir, "lkg.json"));
    const calls = world.docker().registerCalls.length;
    const result = await deploy(world, release, "canary", APPLY);
    expect(result.code, result.all).toBe(3);
    expect(result.stderr).toContain("local_lkg_missing");
    expect(result.stderr).toContain("baseline");
    expect(world.docker().registerCalls.length).toBe(calls);
  });

  it("rollback virker uten register (lokal LKG-kopi) og sier fra om det som ikke ble registrert", async () => {
    const { world, release, lkgImages } = await ready();
    expect((await deploy(world, release, "canary", APPLY)).code).toBe(0);
    world.setDocker((state) => { state.register.unavailable = true; });
    const result = await world.run(["rollback", "--release", release, ...APPLY]);
    expect(result.code, result.all).toBe(1);
    expect(world.running()).toEqual(lkgImages);
    expect(result.stderr).toContain("registeret fikk IKKE hele utfallet");
    expect(result.stderr).toContain("record rollback");
  });

  it("manuell rollback etter en vellykket canary angrer den siste utrullingen (og registrerer den); en gang til er en no-op", async () => {
    const { world, release, lkgImages } = await ready();
    expect((await deploy(world, release, "canary", APPLY)).code).toBe(0);
    const result = await world.run(["rollback", ...APPLY]);
    expect(result.code, result.all).toBe(0);
    expect(world.running()).toEqual(lkgImages);
    expect(events(world).filter((e) => e.type === "rollback")).toMatchObject([{ release_id: release, reason: "owner_decision" }]);
    const again = await world.run(["rollback", ...APPLY]);
    expect(again.code).toBe(0);
    expect(again.stdout).toContain("ingenting å gjøre");
  });

  it("rollback etter en LKG-utrulling (full) går til forrige LKG, og nekter når nyere migrasjoner er brytende", async () => {
    const { world, sha, release, lkgImages } = await ready({ stage: "full" });
    expect((await deploy(world, release, "full", APPLY)).code).toBe(0);
    expect(world.localLkg().current.git_sha).toBe(sha);
    const back = await world.run(["rollback", "--release", release, ...APPLY]);
    expect(back.code, back.all).toBe(0);
    expect(world.running()).toEqual(lkgImages);
    expect(events(world).filter((e) => e.type === "rollback")).toHaveLength(1);
    expect(world.localLkg().current.git_sha).toBe(world.firstSha);

    // En brytende migrasjon anvendt etter LKG (og tjenestene står på noe annet): gammel kode virker ikke, så rollback nektes.
    const dropSha = world.commit({ [`${MIGRATIONS}/002_drop.sql`]: "DROP TABLE things;\n" });
    const dropped = world.addRelease({ sha: dropSha, stage: "full" });
    world.setDocker((state) => {
      state.applied.push("002_drop.sql");
      state.containers.api[0].image = `sha256:${"a".repeat(64)}`;
    });
    const blocked = await world.run(["rollback", "--release", dropped, ...APPLY]);
    expect(blocked.code, blocked.all).toBe(3);
    expect(blocked.stderr).toContain("rollback_blocked_breaking_migration");
    expect(blocked.stderr).toContain("002_drop.sql:1");

    world.setDocker((state) => { state.applied.push("999_unknown.sql"); });
    expect((await world.run(["rollback", "--release", dropped, ...APPLY])).stderr).toContain("applied_migration_unknown");
    expect(events(world).filter((e) => e.type === "rollback")).toHaveLength(1);
  });

  it("feiler selve rollbacken: exit 4, tydelige manuelle steg, og «rollback» kan kjøres på nytt til nøyaktig LKG", async () => {
    const { world, release, lkgImages } = await ready();
    world.inject({ fail_up_times: 3 });
    const first = await deploy(world, release, "canary", APPLY);
    expect(first.code, first.all).toBe(4);
    expect(first.stderr).toContain("ROLLBACK FEILET");
    expect(first.stderr).toContain(`docker image tag ${lkgImages.api} jarvis-api`);
    expect(world.journal().phase).toBe("rollback_failed");
    expect(events(world).filter((e) => e.type === "rollback")).toHaveLength(1);
    expect((await deploy(world, release, "canary", APPLY)).stderr).toContain("unfinished_operation");

    const again = await world.run(["rollback", ...APPLY]);
    expect(again.code, again.all).toBe(0);
    expect(world.running()).toEqual(lkgImages);
    expect(world.journal().phase).toBe("rolled_back");
  });
});

describe.skipIf(process.platform === "win32")("release-exec: forhåndssjekken og helsesjekken slipper ingenting stille gjennom", () => {
  it("migrasjonsfiler som er fjernet eller endret siden LKG, avvikende sjekksum og en database foran utgivelsen: nekt før bygging", async () => {
    const { world, release } = await ready();
    const builds = () => world.docker().log.filter((a) => a.includes("build") && a[0] === "compose").length;
    const built = builds();

    world.inject({ checksum_mismatch: true });
    expect((await deploy(world, release, "canary", APPLY)).stderr).toContain("migration_checksum_mismatch");
    world.inject({ checksum_mismatch: false });
    world.setDocker((state) => { state.applied.push("998_for_haand.sql"); });
    expect((await deploy(world, release, "canary", APPLY)).stderr).toContain("database_ahead_of_release");
    world.setDocker((state) => { state.applied.pop(); });

    const modified = world.commit({ [`${MIGRATIONS}/001_init.sql`]: "CREATE TABLE things (id bigint PRIMARY KEY, name text, extra text);\n" });
    expect((await deploy(world, world.addRelease({ sha: modified }), "canary", APPLY)).stderr).toContain("migration_modified_since_lkg");
    const removed = world.commit({ [`${MIGRATIONS}/001_init.sql`]: null, [`${MIGRATIONS}/002_other.sql`]: "CREATE TABLE other (id bigint);\n" });
    expect((await deploy(world, world.addRelease({ sha: removed }), "canary", APPLY)).stderr).toContain("migration_removed_since_lkg");
    expect(builds()).toBe(built);
    expect(events(world).filter((e) => e.type === "deploy")).toEqual([]);
  });

  it("postgres som ikke kjører og et LKG-image som ikke finnes lokalt: nekt", async () => {
    const { world, release, lkgImages } = await ready();
    world.setDocker((state) => { state.containers.postgres[0].status = "exited"; });
    const down = await deploy(world, release, "canary", APPLY);
    expect(down.code).toBe(3);
    expect(down.stderr).toContain("postgres_not_running");
    world.setDocker((state) => { state.containers.postgres[0].status = "running"; });

    world.setDocker((state) => {
      delete state.records[lkgImages.api];
      for (const [ref, id] of Object.entries(state.images)) if (id === lkgImages.api) delete state.images[ref];
    });
    const gone = await deploy(world, release, "canary", APPLY);
    expect(gone.code).toBe(3);
    expect(gone.stderr).toContain("lkg_image_missing");
    expect(events(world).filter((e) => e.type === "deploy")).toEqual([]);
  });

  it("en container som ikke ble byttet (`up` meldte suksess) oppdages som image-avvik og rulles tilbake", async () => {
    const { world, release, lkgImages } = await ready();
    world.inject({ stale_container: "worker" });
    const result = await deploy(world, release, "canary", APPLY);
    expect(result.code, result.all).toBe(5);
    expect(result.stderr).toContain("image_mismatch");
    expect(world.running()).toEqual(lkgImages);
  });

  it("omstarter mens statusen viser «running» teller som ustabilt: rollback etter helsefristen", async () => {
    const { world, release, lkgImages } = await ready({ files: { "apps/api/behaviour.json": { flapping: ["api"] } } });
    const result = await deploy(world, release, "canary", APPLY);
    expect(result.code, result.all).toBe(5);
    expect(result.stderr).toContain("health_timeout");
    expect(world.running()).toEqual(lkgImages);
  });

  it("rollback etter en LKG-utrulling (full) virker også når registeret er nede: forrige LKG, ikke den utrullede", async () => {
    const { world, release, lkgImages } = await ready({ stage: "full" });
    expect((await deploy(world, release, "full", APPLY)).code).toBe(0);
    world.setDocker((state) => { state.register.unavailable = true; });
    const result = await world.run(["rollback", ...APPLY]);
    // Utført, men registeret fikk den ikke: exit 1 og kommandoen for hånd.
    expect(result.code, result.all).toBe(1);
    expect(result.stderr).toContain("registrer for hånd");
    expect(world.running()).toEqual(lkgImages);
  });

  it("en avbrutt utrulling hopper bare over skjemasjekken når målet er DENS egen LKG", async () => {
    const { world, release, lkgImages } = await ready();
    world.inject({ kill_parent_after: 1 });
    expect((await deploy(world, release, "canary", APPLY)).signal).toBe("SIGKILL");
    const dropSha = world.commit({ [`${MIGRATIONS}/002_drop.sql`]: "DROP TABLE things;\n" });
    const other = world.addRelease({ sha: dropSha });
    world.setDocker((state) => { state.applied.push("002_drop.sql"); });
    const blocked = await world.run(["rollback", "--release", other, ...APPLY]);
    expect(blocked.code, blocked.all).toBe(3);
    expect(blocked.stderr).toContain("rollback_blocked_breaking_migration");
    expect((await world.run(["rollback", ...APPLY])).code).toBe(0);
    expect(world.running()).toEqual(lkgImages);
  });

  it("full disk (journalen kan ikke skrives): rollback gjennomføres likevel", async () => {
    const { world, release, lkgImages } = await ready({ files: { [`${MIGRATIONS}/002_more.sql`]: "CREATE TABLE more (id bigint);\n" } });
    world.inject({ break_journal: { when: "migrate", path: join(world.stateDir, "journal.json") }, migrate_fails: true });
    const result = await deploy(world, release, "canary", ["--with-migrations", ...APPLY]);
    expect(result.code, result.all).toBe(5);
    expect(result.stderr).toContain("journalen kunne ikke skrives");
    expect(world.running()).toEqual(lkgImages);
    expect(events(world).filter((e) => e.type === "rollback")).toHaveLength(1);
  });

  it("en ødelagt journal eller lokal LKG-fil blokkerer aldri rollback eller status (men utrulling nektes)", async () => {
    const { world, release, lkgImages } = await ready();
    world.inject({ kill_parent_after: 1 });
    expect((await deploy(world, release, "canary", APPLY)).signal).toBe("SIGKILL");
    writeFileSync(join(world.stateDir, "journal.json"), "{halv");
    writeFileSync(join(world.stateDir, "lkg.json"), "{halv");
    expect((await deploy(world, release, "canary", APPLY)).stderr).toContain("journal_unreadable");
    const status = await world.run(["status"]);
    expect(status.code, status.all).toBe(0);
    expect(status.stderr).toContain("journal_unreadable");
    const back = await world.run(["rollback", ...APPLY]);
    expect(back.code, back.all).toBe(0);
    expect(back.stderr).toContain("local_lkg_unreadable");
    expect(world.running()).toEqual(lkgImages);
  });

  it("rollback --release som ikke gjør noe sier at utgivelsen fortsatt ikke er merket", async () => {
    const { world, release } = await ready();
    const result = await world.run(["rollback", "--release", release, ...APPLY]);
    expect(result.code, result.all).toBe(0);
    expect(result.stdout).toContain("ingenting å gjøre");
    expect(result.stderr).toContain("IKKE merket som tilbakerullet");
    expect(events(world).filter((e) => e.type === "rollback")).toEqual([]);
  });

  it("grunnlinjen nekter en container hvis image-id ikke lar seg slå opp", async () => {
    const world = createWorld();
    worlds.push(world);
    world.startHost();
    world.setDocker((state) => { state.containers.api[0].image = `sha256:${"b".repeat(64)}`; });
    const result = await world.run(["baseline", ...APPLY]);
    expect(result.code, result.all).toBe(3);
    expect(result.stderr).toContain("baseline_image_missing");
    expect(world.docker().register.manifests).toEqual([]);
  });

  it("styretegn fra argumenter og repoet skrives aldri til terminalen", async () => {
    const { world } = await ready();
    const err = [];
    const code = await main(["status", "--repo", world.repo, "--env-file", join(world.dir, "x\u001b[2J\u009b31m")], { env: world.env, containerMarkers: [], out: () => undefined, warn: (line) => err.push(line) });
    expect(code).toBe(2);
    expect(err.join("\n")).toContain("x?[2J?31m");
    expect(err.join("")).not.toMatch(/\p{Cc}/u);
  });

  it("full disk etter en frisk utrulling: den registreres likevel og exit-koden er 0", async () => {
    const { world, sha, release } = await ready();
    world.inject({ break_journal: { when: "health", path: join(world.stateDir, "journal.json") } });
    const result = await deploy(world, release, "canary", APPLY);
    expect(result.code, result.all).toBe(0);
    expect(result.stderr).toContain("journalen kunne ikke skrives");
    expect(world.docker().register.manifests.at(-1)).toMatchObject({ git_sha: sha, health: "healthy" });
  });

  it("en tilstandsmappe inne i repoet nektes (den ville havnet i byggekonteksten)", async () => {
    const { world } = await ready();
    const err = [];
    const code = await main(["status", "--repo", world.repo, "--state-dir", join(world.repo, "var", "state")], { env: world.env, containerMarkers: [], out: () => undefined, warn: (line) => err.push(line) });
    expect(code).toBe(3);
    expect(err.join()).toContain("state_dir_inside_repo");
  });
});

describe.skipIf(process.platform === "win32")("release-exec: porter, hemmeligheter og bruksfeil", () => {
  it("--apply uten --confirm, ukjent flagg og ukjent stadium gir bruksfeil uten å røre docker", async () => {
    const { world, release } = await ready();
    const calls = world.docker().log.length;
    for (const args of [
      ["deploy", "--release", release, "--stage", "canary", "--apply"],
      ["deploy", "--release", release, "--stage", "shadow", "--apply", "--confirm", TENANT],
      ["deploy", "--release", "ikke-en-uuid", "--stage", "canary"],
      ["deploy", "--release", release, "--stage", "canary", "--force"],
      ["rollback", "--reason", "fordi"],
      ["rollback", "--confirm"],
      ["promote"]
    ]) {
      expect((await world.run(args)).code, args.join(" ")).toBe(2);
    }
    expect(world.docker().log.length).toBe(calls);
    const err = [];
    expect(await main(["status"], { containerMarkers: [world.repo], out: () => undefined, warn: (line) => err.push(line), env: world.env })).toBe(3);
    expect(err.join()).toContain("running_in_container");
  });

  it("en annen utførers lås gir executor_busy uten å røre docker; en foreldet lås fra en død prosess tas over", async () => {
    const { world, release } = await ready();
    const lock = join(world.stateDir, "lock");
    const holder = (pid) => `${JSON.stringify({ token: "x", pid, host: hostname(), started_at: new Date().toISOString() })}\n`;
    writeFileSync(lock, holder(process.pid));
    const calls = world.docker().log.length;
    const busy = await deploy(world, release, "canary", APPLY);
    expect(busy.code, busy.all).toBe(3);
    expect(busy.stderr).toContain("executor_busy");
    expect(world.docker().log.length).toBe(calls);
    writeFileSync(lock, holder(999_999_999));
    expect((await deploy(world, release, "canary", APPLY)).code).toBe(0);
  });

  it("utrulling nektes når utføreren kjøres fra utsjekken den vurderer; de andre kommandoene varsler", async () => {
    const { world, release } = await ready();
    const calls = world.docker().log.length;
    const run = async (args) => {
      const lines = [];
      const code = await main([...args, "--repo", world.repo, "--state-dir", world.stateDir], { env: world.env, containerMarkers: [], toolDir: join(world.repo, "ops", "release"), out: () => undefined, warn: (line) => lines.push(line) });
      return { code, stderr: lines.join("\n") };
    };
    for (const args of [["deploy", "--release", release, "--stage", "canary"], ["deploy", "--release", release, "--stage", "canary", ...APPLY]]) {
      const refused = await run(args);
      expect(refused.code, refused.stderr).toBe(3);
      expect(refused.stderr).toContain("tool_in_candidate_checkout");
    }
    expect(world.docker().log.length).toBe(calls);
    const status = await run(["status"]);
    expect(status.code, status.stderr).toBe(0);
    expect(status.stderr).toContain("advarsel: tool_in_candidate_checkout");
  });

  it("en compose-fil utenfor repoet er en bruksfeil, og docker røres ikke", async () => {
    const { world, release } = await ready();
    const outside = join(world.dir, "utenfor.yml");
    writeFileSync(outside, "{}\n");
    const calls = world.docker().log.length;
    for (const path of [outside, "../utenfor.yml"]) {
      const result = await deploy(world, release, "canary", ["--compose-file", path, ...APPLY]);
      expect(result.code, result.all).toBe(2);
      expect(result.stderr).toContain("må ligge i repoet");
    }
    expect(world.docker().log.length).toBe(calls);
  });

  it("hemmeligheten fra env-filen finnes aldri i utdata, tilstandsmappen eller registerkallene; et endret oppsett meldes som drift", async () => {
    const { world, release } = await ready();
    expect((await deploy(world, release, "canary", APPLY)).code).toBe(0);
    expect((await world.run(["status"])).code).toBe(0);
    const [baseline, deployed] = world.docker().register.manifests;
    expect(deployed.config_hash).toBe(baseline.config_hash);
    world.setEnv({ CANARY_SECRET: `${world.canary}-rotert` });
    const back = await world.run(["rollback", ...APPLY]);
    expect(back.code, back.all).toBe(0);
    expect(back.stderr).toContain("config_drift_since_lkg");
    const written = world.writtenEverywhere();
    expect(written.length).toBeGreaterThan(2000);
    expect(written).not.toContain(world.canary);
  });

  it("status viser journal, LKG (lokal og register), kjørende tjenester og off-site-status", async () => {
    const { world, release } = await ready();
    expect((await deploy(world, release, "canary", APPLY)).code).toBe(0);
    const status = await world.run(["status"]);
    expect(status.code, status.all).toBe(0);
    expect(status.stdout).toContain("fasen done");
    expect(status.stdout).toContain(`lokal LKG: ${world.firstSha}`);
    expect(status.stdout).toContain(`registerets LKG: ${world.firstSha}`);
    expect(status.stdout).toContain("api: running/healthy (ikke LKG)");
    expect(status.stdout).toContain("off-site: OFFSITE_NOT_CONFIGURED");
  });
});

describe.skipIf(process.platform === "win32")("release-exec: uventede feil, ødelagt tilstand og prosjektnavn", () => {
  it("en commit som endrer compose-prosjektnavnet nektes før noe bygges", async () => {
    const { world, release, lkgImages } = await ready({ files: { "infra/local/docker-compose.yml": { ...composeDoc(), name: "jarvis-ny" } } });
    const result = await deploy(world, release, "canary", APPLY);
    expect(result.code, result.all).toBe(3);
    expect(result.stderr).toContain("project_name_changed");
    expect(world.running()).toEqual(lkgImages);
  });

  it("en uventet feil før byttet gir exit 3; etter byttet exit 4 med beskjed om å sjekke status", async () => {
    const { world, release, lkgImages } = await ready();
    const run = async (throwOn) => {
      const lines = [];
      const guard = (line) => {
        lines.push(line);
        if (throwOn.test(line)) throw new Error("uventet");
      };
      const code = await main(["deploy", "--release", release, "--stage", "canary", ...APPLY, "--repo", world.repo, "--state-dir", world.stateDir, "--health-timeout", "2", "--settle", "0.1", "--poll-ms", "20"], {
        env: world.env, containerMarkers: [], out: guard, warn: guard
      });
      return { code, all: lines.join("\n") };
    };
    const early = await run(/bygger kandidatimagene/);
    expect(early.code, early.all).toBe(3);
    expect(early.all).toContain("intern feil");
    expect(early.all).not.toContain("KAN være byttet");

    world.inject({ migrate_fails: true });
    const late = await run(/utrullingen feilet/);
    expect(late.code, late.all).toBe(4);
    expect(late.all).toContain("noe KAN være byttet");
    world.inject({ migrate_fails: false });
    expect((await world.run(["rollback", ...APPLY])).code).toBe(0);
    expect(world.running()).toEqual(lkgImages);
  });

  it("feil på lkg-taggen etter en registrert full utrulling endrer ikke utfallet", async () => {
    const { world, sha, release } = await ready({ stage: "full" });
    world.inject({ lkg_tag_fails: "after_up" });
    const result = await deploy(world, release, "full", APPLY);
    expect(result.code, result.all).toBe(0);
    expect(result.stderr).toContain("fikk ikke lkg-taggen");
    expect(world.docker().register.manifests.at(-1)).toMatchObject({ git_sha: sha, lkg: true });
    expect(world.localLkg().current.git_sha).toBe(sha);
  });

  it("grunnlinjen står selv om lkg-taggen feiler", async () => {
    const world = createWorld();
    worlds.push(world);
    world.startHost();
    world.inject({ lkg_tag_fails: "always" });
    const result = await world.run(["baseline", ...APPLY]);
    expect(result.code, result.all).toBe(0);
    expect(result.stderr).toContain("fikk ikke lkg-taggen");
    expect(world.localLkg().current.git_sha).toBe(world.firstSha);
  });

  it("«ingenting å gjøre» gjelder ikke en usunn LKG: rollback starter den på nytt", async () => {
    const { world, lkgImages } = await ready();
    const before = world.containerIds();
    world.setDocker((state) => { state.containers.api[0].health = "unhealthy"; });
    const result = await world.run(["rollback", ...APPLY]);
    expect(result.code, result.all).toBe(0);
    expect(result.stdout).not.toContain("ingenting å gjøre");
    expect(world.containerIds()).not.toEqual(before);
    expect(world.running()).toEqual(lkgImages);
  });

  it("ødelagte tilstandsfiler skrives på nytt når det ikke er noe å rulle tilbake, og utrulling virker igjen", async () => {
    const { world, release } = await ready();
    writeFileSync(join(world.stateDir, "journal.json"), "{halv");
    writeFileSync(join(world.stateDir, "lkg.json"), "{halv");
    const blocked = await deploy(world, release, "canary");
    expect(blocked.code).toBe(3);
    expect(blocked.stderr).toContain("kjør «rollback --apply»");
    const dry = await world.run(["rollback"]);
    expect(dry.code, dry.all).toBe(0);
    expect((await deploy(world, release, "canary")).code).toBe(3);
    const repaired = await world.run(["rollback", ...APPLY]);
    expect(repaired.code, repaired.all).toBe(0);
    expect(repaired.stdout).toContain("ingenting å gjøre");
    expect(repaired.stdout).toContain("tilstandsfiler er skrevet på nytt");
    expect(world.localLkg().current.git_sha).toBe(world.firstSha);
    expect((await deploy(world, release, "canary")).code).toBe(0);
  });
});
