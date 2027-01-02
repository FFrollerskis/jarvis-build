/**
 * Rollbackens sekvenser gjennom utføreren som EKTE kommandolinje (falsk `docker`, ekte git og filer, se `release-exec-flow.test.mjs`): hva som rulles tilbake etter et senere forsøk, uregistrerte
 * tilbakerullinger, ukjent utgivelse, feil `--confirm`, uleselig tilstand og hva registeret leses med.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MIGRATIONS, TENANT, composeDoc, createWorld } from "./fixtures/test-repo.mjs";

const worlds = [];
afterEach(() => {
  for (const world of worlds.splice(0)) world.cleanup();
});

const APPLY = ["--apply", "--confirm", TENANT];
const deploy = (world, release, stage = "canary", extra = []) => world.run(["deploy", "--release", release, "--stage", stage, ...extra]);
const events = (world) => world.docker().register.events;
const rollbacks = (world) => events(world).filter((e) => e.type === "rollback").map((e) => e.release_id);
const readState = (world, name) => (existsSync(join(world.stateDir, name)) ? JSON.parse(readFileSync(join(world.stateDir, name), "utf8")) : null);

async function host({ ignores } = {}) {
  const world = createWorld();
  worlds.push(world);
  // `ignores`: filer utenfor imaget (klassisk image-store gir da IDENTISK image-id for en commit som bare endrer dem).
  if (ignores) world.inject({ context_ignores: ignores });
  world.startHost();
  expect((await world.run(["baseline", ...APPLY])).code).toBe(0);
  return { world, lkgImages: world.running() };
}

/** Ny commit med egen utgivelse i `stage`. */
function next(world, stage = "canary", files = { "apps/api/src/version.txt": `v${Math.random()}\n` }) {
  const sha = world.commit(files, "neste");
  return { sha, release: world.addRelease({ sha, stage }) };
}

async function shipped(world, stage) {
  const release = next(world, stage);
  const result = await deploy(world, release.release, stage, APPLY);
  expect(result.code, result.all).toBe(0);
  return { ...release, images: world.running() };
}

describe.skipIf(process.platform === "win32")("release-exec: skjema og lokal kopi", () => {
  it("uleselig migrasjonsplan: rollback antar at alle nyere migrasjoner er anvendt og nekter ved en brytende", async () => {
    const { world } = await host();
    const b = await shipped(world, "canary");
    world.commit({ [`${MIGRATIONS}/002_drop.sql`]: "DROP TABLE things;\n" }, "brytende, ikke rullet ut");
    world.inject({ plan_unavailable: true });
    const blocked = await world.run(["rollback", ...APPLY]);
    expect(blocked.code, blocked.all).toBe(3);
    expect(blocked.stderr).toContain("migrasjonsplanen kan ikke leses");
    expect(blocked.stderr).toContain("rollback_blocked_breaking_migration");
    expect(world.running()).toEqual(b.images);
    expect(rollbacks(world)).toEqual([]);
  });

  it("den lokale LKG-kopien oppdateres fra registeret før noe bygges, også når utrullingen feiler", async () => {
    const { world } = await host();
    const stale = readFileSync(join(world.stateDir, "lkg.json"), "utf8");
    const b = await shipped(world, "full");
    writeFileSync(join(world.stateDir, "lkg.json"), stale);
    const c = next(world);
    world.inject({ build_fails: "api" });
    const result = await deploy(world, c.release, "canary", APPLY);
    expect(result.code, result.all).not.toBe(0);
    expect(readState(world, "lkg.json").current.git_sha).toBe(b.sha);
  });
});

describe.skipIf(process.platform === "win32")("release-exec: hva rollback angrer", () => {
  it("running-tilstanden skrives kun etter et vellykket bytte, aldri av mislykkede forsøk", async () => {
    const { world } = await host();
    expect(readState(world, "running.json")).toMatchObject({ source: "baseline", git_sha: world.firstSha, release_id: null });
    const b = await shipped(world, "canary");
    expect(readState(world, "running.json")).toMatchObject({ source: "deploy", git_sha: b.sha, release_id: b.release, images: expect.objectContaining({ api: b.images.api }) });

    const c = next(world);
    world.setDocker((state) => { state.register.deny_gate = ["freeze:deploy:global"]; });
    expect((await deploy(world, c.release, "canary", APPLY)).code).toBe(3);
    expect(readState(world, "running.json")).toMatchObject({ git_sha: b.sha, release_id: b.release });

    expect((await world.run(["rollback", ...APPLY])).code).toBe(0);
    expect(readState(world, "running.json")).toMatchObject({ source: "rollback", git_sha: world.firstSha });
    expect(readState(world, "running.json")).not.toHaveProperty("displaced");
  });

  it("en stoppet container med riktig image er ikke «kjører allerede»: rollback starter den igjen", async () => {
    const { world, lkgImages } = await host();
    await shipped(world, "canary");
    expect((await world.run(["rollback", ...APPLY])).code).toBe(0);
    const before = world.containerIds();
    world.setDocker((state) => { state.containers.worker[0].status = "exited"; });
    const again = await world.run(["rollback", ...APPLY]);
    expect(again.code, again.all).toBe(0);
    expect(again.stdout).not.toContain("ingenting å gjøre");
    expect(world.running()).toEqual(lkgImages);
    expect(world.containerIds().worker).not.toEqual(before.worker);
  });

  /** Ny utgivelse der api blir usunn: feiler ETTER byttet, så utføreren ruller automatisk tilbake. */
  const unhealthy = (world) => next(world, "canary", { "apps/api/behaviour.json": { health: { api: "unhealthy" } } });
  const failedDeploy = async (world) => {
    const c = unhealthy(world);
    const result = await deploy(world, c.release, "canary", APPLY);
    expect(result.code, result.all).toBe(5);
    return { ...c, result };
  };

  it("B full, hotfix C feiler etter byttet (auto-rollback gjenoppretter nøyaktig B): «rollback» angrer fortsatt B", async () => {
    const { world, lkgImages } = await host();
    const b = await shipped(world, "full");
    const c = await failedDeploy(world);
    expect(world.running()).toEqual(b.images);
    expect(readState(world, "running.json")).toMatchObject({ source: "deploy", release_id: b.release, git_sha: b.sha });

    const back = await world.run(["rollback", ...APPLY]);
    expect(back.code, back.all).toBe(0);
    expect(world.running()).toEqual(lkgImages);
    expect(rollbacks(world)).toEqual([c.release, b.release]);
  });

  it("canary B, så C feiler: auto-rollbacken går til LKG og husker B; «rollback» sier aldri «ingenting å gjøre» forbi B, og «--release B» merker den", async () => {
    const { world, lkgImages } = await host();
    const b = await shipped(world, "canary");
    const c = await failedDeploy(world);
    expect(c.result.stderr).toContain(`rollback --release ${b.release}`);
    expect(world.running()).toEqual(lkgImages);
    expect(readState(world, "running.json")).toMatchObject({ source: "rollback", release_id: c.release, git_sha: world.firstSha, displaced: { release_id: b.release, git_sha: b.sha } });
    expect((await world.run(["status"])).stdout).toContain(`rollback --release ${b.release}`);

    const before = world.containerIds();
    for (const extra of [[], APPLY]) {
      const refused = await world.run(["rollback", ...extra]);
      expect(refused.code, refused.all).toBe(3);
      expect(refused.stderr).toContain("release_undetermined");
      expect(refused.stderr).toContain(`rollback --release ${b.release}`);
    }
    // Den mislykkede C er alt merket; å nevne den gjør ikke B mindre umerket.
    const failed = await world.run(["rollback", "--release", c.release, ...APPLY]);
    expect(failed.code, failed.all).toBe(0);
    expect(failed.stdout).toContain("allerede registrert som tilbakerullet");
    expect(failed.stderr).not.toContain("IKKE merket");
    expect(failed.stderr).toContain(b.release);
    expect(rollbacks(world)).toEqual([c.release]);

    const dry = await world.run(["rollback", "--release", b.release]);
    expect(dry.code, dry.all).toBe(0);
    expect(dry.stdout).toContain("ville blitt registrert");
    expect(rollbacks(world)).toEqual([c.release]);
    const done = await world.run(["rollback", "--release", b.release, ...APPLY]);
    expect(done.code, done.all).toBe(0);
    expect(done.stdout).toContain("ingen tjenester byttes");
    expect(rollbacks(world)).toEqual([c.release, b.release]);
    expect(world.containerIds()).toEqual(before);
    expect(readState(world, "running.json")).toMatchObject({ source: "rollback", release_id: b.release, git_sha: world.firstSha });
    expect(readState(world, "running.json")).not.toHaveProperty("displaced");

    const idle = await world.run(["rollback", ...APPLY]);
    expect(idle.code, idle.all).toBe(0);
    expect(idle.stdout).toContain("ingenting å gjøre");
  });

  it("den utbyttede utgivelsen kan merkes også når registeret er nede: huskes som ventende med riktig commit (exit 1)", async () => {
    const { world } = await host();
    const b = await shipped(world, "canary");
    await failedDeploy(world);
    world.setDocker((state) => { state.register.unavailable = true; });
    const back = await world.run(["rollback", "--release", b.release, ...APPLY]);
    expect(back.code, back.all).toBe(1);
    expect(back.stderr).not.toContain("release_unverified");
    expect(readState(world, "pending-rollback.json").entries).toMatchObject([{ release_id: b.release, git_sha: b.sha }]);
  });

  it("utrullingen av C avbrytes (prosessen dør) mens canary B kjører: «rollback» går til LKG og husker B; stoppede tjenester startes uten å glemme den", async () => {
    const { world, lkgImages } = await host();
    const b = await shipped(world, "canary");
    const c = next(world);
    world.inject({ kill_parent_after: 1 });
    expect((await deploy(world, c.release, "canary", APPLY)).signal).toBe("SIGKILL");
    const back = await world.run(["rollback", ...APPLY]);
    expect(back.code, back.all).toBe(0);
    expect(back.stderr).toContain(`rollback --release ${b.release}`);
    expect(world.running()).toEqual(lkgImages);
    expect(rollbacks(world)).toEqual([c.release]);
    expect(readState(world, "running.json")).toMatchObject({ release_id: c.release, displaced: { release_id: b.release, git_sha: b.sha } });

    // Stoppede containere: LKG startes igjen (det er ikke «ingenting å gjøre»), og B står fortsatt som umerket.
    world.setDocker((state) => { state.containers.api = []; state.containers.worker = []; });
    const restarted = await world.run(["rollback", ...APPLY]);
    expect(restarted.code, restarted.all).toBe(0);
    expect(restarted.stderr).toContain(`rollback --release ${b.release}`);
    expect(world.running()).toEqual(lkgImages);
    expect(rollbacks(world)).toEqual([c.release]);
    expect(readState(world, "running.json")).toMatchObject({ displaced: { release_id: b.release } });
    expect((await world.run(["rollback", ...APPLY])).code).toBe(3);
  });

  it("registeret kjenner ikke utgivelsen utføreren selv har utledet (gjenopprettet database): rollback virker likevel, exit 1 med vei ut", async () => {
    const { world, lkgImages } = await host();
    const b = await shipped(world, "canary");
    world.setDocker((state) => { delete state.register.releases[b.release]; });
    // Den eieren selv navngir nektes fortsatt.
    const named = await world.run(["rollback", "--release", b.release, ...APPLY]);
    expect(named.code, named.all).toBe(3);
    expect(named.stderr).toContain("release_unknown");
    const wrong = await world.run(["rollback", "--apply", "--confirm", "feil-tenant"]);
    expect(wrong.code, wrong.all).toBe(3);
    expect(wrong.stderr).toContain("confirm_mismatch");
    expect(world.running()).toEqual(b.images);

    const dry = await world.run(["rollback"]);
    expect(dry.code, dry.all).toBe(0);
    expect(dry.stderr).toContain("kjenner ikke utgivelsen");
    const back = await world.run(["rollback", ...APPLY]);
    expect(back.code, back.all).toBe(1);
    expect(world.running()).toEqual(lkgImages);
    expect(back.stderr).toContain(`discard-pending --release ${b.release}`);
    // «record rollback» for hånd ville gitt samme avslag, og foreslås ikke.
    expect(back.stderr).not.toContain("ops/nas/release.sh record rollback");
    expect(readState(world, "pending-rollback.json").entries).toMatchObject([{ release_id: b.release, git_sha: b.sha }]);
  });

  it("etter et nektet hotfix-forsøk (frys) angrer rollback fortsatt den utrullede full-utgivelsen", async () => {
    const { world, lkgImages } = await host();
    const b = await shipped(world, "full");
    const c = next(world);
    world.setDocker((state) => { state.register.deny_gate = ["freeze:change_freeze_active"]; });
    expect((await deploy(world, c.release, "canary", APPLY)).code).toBe(3);

    const back = await world.run(["rollback", ...APPLY]);
    expect(back.code, back.all).toBe(0);
    expect(world.running()).toEqual(lkgImages);
    expect(rollbacks(world)).toEqual([b.release]);
  });

  it("etter en byggefeil registreres tilbakerullingen på utgivelsen som faktisk kjørte", async () => {
    const { world, lkgImages } = await host();
    const b = await shipped(world, "canary");
    const c = next(world);
    world.setDocker((state) => { state.inject.build_fails = "api"; });
    expect((await deploy(world, c.release, "canary", APPLY)).code).toBe(3);
    world.setDocker((state) => { delete state.inject.build_fails; });

    const back = await world.run(["rollback", ...APPLY]);
    expect(back.code, back.all).toBe(0);
    expect(world.running()).toEqual(lkgImages);
    expect(rollbacks(world)).toEqual([b.release]);
  });

  it("stoppede containere (compose down) gjør ikke at den utrullede utgivelsen startes på nytt", async () => {
    const { world, lkgImages } = await host();
    const b = await shipped(world, "full");
    world.setDocker((state) => { state.containers.api = []; state.containers.worker = []; });
    const back = await world.run(["rollback", ...APPLY]);
    expect(back.code, back.all).toBe(0);
    expect(world.running()).toEqual(lkgImages);
    expect(rollbacks(world)).toEqual([b.release]);
  });

  it("samme image-id (utgivelsen endret bare filer utenfor imaget) er ikke «ingenting å gjøre»: containerne lages på nytt", async () => {
    const { world, lkgImages } = await host({ ignores: ["infra"] });
    const doc = composeDoc();
    doc.services.api = { ...doc.services.api, environment: { ...doc.services.api.environment, JARVIS_NEW_FLAG: "on" } };
    const b = next(world, "canary", { "infra/local/docker-compose.yml": doc });
    expect((await deploy(world, b.release, "canary", APPLY)).code).toBe(0);
    expect(world.running()).toEqual(lkgImages);
    const before = world.containerIds();

    const back = await world.run(["rollback", ...APPLY]);
    expect(back.code, back.all).toBe(0);
    expect(back.stdout).not.toContain("ingenting å gjøre");
    expect(world.containerIds()).not.toEqual(before);
    expect(rollbacks(world)).toEqual([b.release]);
  });

  it("kan ikke utgivelsen bestemmes, sies aldri «ingenting å gjøre»: --release kreves (exit 3)", async () => {
    const { world, lkgImages } = await host({ ignores: ["apps"] });
    const b = await shipped(world, "canary");
    expect(world.running()).toEqual(lkgImages);
    rmSync(join(world.stateDir, "running.json"));

    const unclear = await world.run(["rollback", ...APPLY]);
    expect(unclear.code, unclear.all).toBe(3);
    expect(unclear.stderr).toContain("release_undetermined");
    expect(unclear.stderr).toContain("--release");
    const before = world.containerIds();
    const back = await world.run(["rollback", "--release", b.release, ...APPLY]);
    expect(back.code, back.all).toBe(0);
    expect(world.containerIds()).not.toEqual(before);
    expect(rollbacks(world)).toEqual([b.release]);
  });

  it("kjører noe annet enn det utføreren sist satte i drift, kreves --release", async () => {
    const { world } = await host();
    await shipped(world, "canary");
    world.setDocker((state) => { state.containers.api[0].image = `sha256:${"c".repeat(64)}`; });
    const back = await world.run(["rollback", ...APPLY]);
    expect(back.code, back.all).toBe(3);
    expect(back.stderr).toContain("release_undetermined");
    expect(rollbacks(world)).toEqual([]);
  });

  it("ukjent --release nektes, også når registeret er nede, og ingenting byttes", async () => {
    const { world } = await host();
    const b = await shipped(world, "canary");
    const unknown = "00000000-0000-4000-8000-000000000000";
    const first = await world.run(["rollback", "--release", unknown, ...APPLY]);
    expect(first.code, first.all).toBe(3);
    expect(first.stderr).toContain("avslått: release_unknown");
    world.setDocker((state) => { state.register.unavailable = true; });
    const second = await world.run(["rollback", "--release", unknown, ...APPLY]);
    expect(second.code, second.all).toBe(3);
    expect(second.stderr).toContain("release_unverified");
    expect(world.running()).toEqual(b.images);
    expect(rollbacks(world)).toEqual([]);
  });

  it("feil --confirm stopper rollback FØR noe byttes, også når registeret er nede", async () => {
    const { world } = await host();
    const b = await shipped(world, "canary");
    const before = world.containerIds();
    const online = await world.run(["rollback", "--apply", "--confirm", "feil-tenant"]);
    expect(online.code, online.all).toBe(3);
    expect(online.stderr).toContain("confirm_mismatch");
    // Registeret er autoriteten når det kan leses: at tenanten i utførerens egne filer stemmer, er ikke nok.
    world.setDocker((state) => { state.register.tenant = "annen-tenant"; });
    const stale = await world.run(["rollback", "--apply", "--confirm", TENANT]);
    expect(stale.code, stale.all).toBe(3);
    expect(stale.stderr).toContain("confirm_mismatch");
    world.setDocker((state) => { state.register.tenant = TENANT; });
    // Registeret nede: med og uten at CLI-en rekker å se på `--confirm`.
    for (const down of [{ unavailable: true }, { crashed: true }]) {
      world.setDocker((state) => { Object.assign(state.register, { unavailable: false, crashed: false }, down); });
      const offline = await world.run(["rollback", "--apply", "--confirm", "feil-tenant"]);
      expect(offline.code, offline.all).toBe(3);
      expect(offline.stderr).toContain("confirm_mismatch");
    }
    expect(world.containerIds()).toEqual(before);
    expect(world.running()).toEqual(b.images);
  });

  it("ugyldig utgivelsesflagg i vertens env etter en canary: rollback virker (lokal kopi), feil --confirm stoppes fortsatt", async () => {
    const { world, lkgImages } = await host();
    const b = await shipped(world, "canary");
    world.setDocker((state) => { state.register.flag = "false"; });
    const wrong = await world.run(["rollback", "--apply", "--confirm", "feil-tenant"]);
    expect(wrong.code, wrong.all).toBe(3);
    expect(wrong.stderr).toContain("confirm_mismatch");
    expect(world.running()).toEqual(b.images);

    // Tørrkjøringen sier hva som er galt FØR noe byttes: et api som får samme verdi nekter å starte.
    const dry = await world.run(["rollback"]);
    expect(dry.code, dry.all).toBe(0);
    expect(dry.stderr).toContain("release_plane_flag_invalid");
    expect(dry.stderr).toContain("nekter å starte");
    const back = await world.run(["rollback", ...APPLY]);
    expect(back.code, back.all).toBe(1);
    expect(back.stderr).toContain("release_plane_flag_invalid");
    expect(back.stderr).not.toContain("confirm_mismatch");
    expect(world.running()).toEqual(lkgImages);
    // Ikke registrert (flagget stopper skrivingen), men husket: den registreres når verdien er rettet.
    expect(readState(world, "pending-rollback.json").entries).toMatchObject([{ release_id: b.release, git_sha: b.sha }]);
  });

  it("ugyldig utgivelsesflagg i env-filen: utrulling nektes før noe leses, bygges eller byttes; rollback varsler og går tilbake", async () => {
    const { world, lkgImages } = await host();
    const b = await shipped(world, "canary");
    const c = next(world, "canary");
    const builds = () => world.docker().log.filter((a) => a[0] === "compose" && a.includes("build")).length;
    const [calls, built] = [world.docker().registerCalls.length, builds()];
    // Registerattrappen har sitt eget flagg (fortsatt «on»), så det er utføreren selv som må se verdien containerne ville fått.
    world.setEnv({ JARVIS_EV_RELEASE_PLANE: "ja" });
    for (const extra of [[], APPLY]) {
      const refused = await deploy(world, c.release, "canary", extra);
      expect(refused.code, refused.all).toBe(3);
      expect(refused.stderr).toContain("avslått: release_plane_flag_invalid");
      expect(refused.stderr).toContain("nekter å starte");
    }
    expect(world.docker().registerCalls.length).toBe(calls);
    expect(builds()).toBe(built);
    expect(world.running()).toEqual(b.images);

    const back = await world.run(["rollback", ...APPLY]);
    expect(back.code, back.all).toBe(0);
    expect(back.stderr).toContain("release_plane_flag_invalid");
    expect(back.stderr).toContain("nekter å starte");
    expect(world.running()).toEqual(lkgImages);

    // «off» og tom er gyldige verdier: da avgjør registeret, ikke utføreren.
    world.setEnv({ JARVIS_EV_RELEASE_PLANE: "off" });
    const off = await deploy(world, c.release, "canary");
    expect(off.code, off.all).toBe(0);
  });

  it("uten noe om hva som er satt i drift rulles det til LKG, men utfallet meldes som ikke registrert (exit 1)", async () => {
    const { world, lkgImages } = await host();
    await shipped(world, "canary");
    rmSync(join(world.stateDir, "running.json"));
    const back = await world.run(["rollback", ...APPLY]);
    expect(back.code, back.all).toBe(1);
    expect(back.stderr).toContain("ingen utgivelse er merket som tilbakerullet");
    expect(world.running()).toEqual(lkgImages);
    expect(rollbacks(world)).toEqual([]);
  });

  it("varsler når registerkjeden ikke verifiserer", async () => {
    const { world } = await host();
    await shipped(world, "canary");
    world.setDocker((state) => { state.register.chain_ok = false; });
    const back = await world.run(["rollback", ...APPLY]);
    expect(back.code, back.all).toBe(0);
    expect(back.stderr).toContain("kjeden");
  });
});

describe.skipIf(process.platform === "win32")("release-exec: uregistrerte tilbakerullinger", () => {
  /** B (full) rullet ut, deretter rullet tilbake mens registeret var nede. */
  async function unrecorded() {
    const { world, lkgImages } = await host();
    const b = await shipped(world, "full");
    world.setDocker((state) => { state.register.unavailable = true; });
    const back = await world.run(["rollback", ...APPLY]);
    expect(back.code, back.all).toBe(1);
    expect(world.running()).toEqual(lkgImages);
    world.setDocker((state) => { state.register.unavailable = false; });
    return { world, lkgImages, b };
  }

  it("en ventende tilbakerulling omtales aldri som registrert; når den er registrert, sier «--release» at den alt er merket", async () => {
    const { world, b } = await unrecorded();
    const dry = await world.run(["rollback", "--release", b.release]);
    expect(dry.code, dry.all).toBe(0);
    expect(dry.stdout).not.toContain("allerede registrert");
    expect(dry.stderr).toContain("IKKE merket");
    expect(rollbacks(world)).toEqual([]);

    const done = await world.run(["rollback", "--release", b.release, ...APPLY]);
    expect(done.code, done.all).toBe(0);
    expect(done.stdout).toContain("allerede registrert som tilbakerullet");
    expect(done.stderr).not.toContain("IKKE merket");
    expect(rollbacks(world)).toEqual([b.release]);
  });

  it("en ny rollback registrerer den ventende først og går aldri fram til den tilbakerullede versjonen", async () => {
    const { world, lkgImages, b } = await unrecorded();
    expect(readState(world, "pending-rollback.json").entries).toMatchObject([{ release_id: b.release, git_sha: b.sha }]);
    const status = await world.run(["status"]);
    expect(status.all).toContain(b.release);

    const again = await world.run(["rollback", ...APPLY]);
    expect(again.code, again.all).toBe(0);
    expect(world.running()).toEqual(lkgImages);
    expect(rollbacks(world)).toEqual([b.release]);
    expect(readState(world, "pending-rollback.json").entries).toEqual([]);
  });

  it("utrulling registrerer den ventende først, og auto-rollback går aldri til den tilbakerullede versjonen", async () => {
    const { world, lkgImages, b } = await unrecorded();
    const c = next(world, "canary", { "apps/api/behaviour.json": { health: { api: "unhealthy" } } });
    const result = await deploy(world, c.release, "canary", APPLY);
    expect(result.code, result.all).toBe(5);
    expect(world.running()).toEqual(lkgImages);
    expect(rollbacks(world)).toEqual([b.release, c.release]);
  });

  it("kan den ikke registreres, nektes utrulling (rollback_unrecorded); rollback går aldri til den shaen", async () => {
    const { world, lkgImages, b } = await unrecorded();
    world.setDocker((state) => { state.register.fail_record_rollback = true; });
    const c = next(world);
    const builds = () => world.docker().log.filter((a) => a[0] === "compose" && a.includes("build")).length;
    const built = builds();
    for (const extra of [[], APPLY]) {
      const refused = await deploy(world, c.release, "canary", extra);
      expect(refused.code, refused.all).toBe(3);
      expect(refused.stderr).toContain("rollback_unrecorded");
    }
    expect(builds()).toBe(built);

    // Registeret har fortsatt B som LKG; utføreren velger den likevel aldri.
    const again = await world.run(["rollback", ...APPLY]);
    expect(again.code, again.all).toBe(0);
    expect(world.running()).toEqual(lkgImages);
    expect(readState(world, "pending-rollback.json").entries).toMatchObject([{ git_sha: b.sha }]);
  });

  it("automatisk rollback som ikke lot seg registrere: samme utgivelse rulles ikke ut igjen før den er registrert", async () => {
    const { world, lkgImages } = await host();
    const c = next(world, "canary", { "apps/api/behaviour.json": { health: { api: "unhealthy" } } });
    world.setDocker((state) => { state.register.fail_record_rollback = true; });
    const failed = await deploy(world, c.release, "canary", APPLY);
    expect(failed.code, failed.all).toBe(5);
    expect(world.running()).toEqual(lkgImages);
    // Utskriften kan ikke si at utfallet er registrert når det ikke er det.
    expect(failed.stdout).not.toContain("registrert som tilbakerullet");
    expect(failed.stdout).toContain("tilbakerullingen er IKKE registrert");

    const blocked = await deploy(world, c.release, "canary", APPLY);
    expect(blocked.code).toBe(3);
    expect(blocked.stderr).toContain("rollback_unrecorded");
    world.setDocker((state) => { state.register.fail_record_rollback = false; });
    const recorded = await deploy(world, c.release, "canary", APPLY);
    expect(recorded.code).toBe(3);
    expect(recorded.stderr).toContain("release_rolled_back");
    expect(rollbacks(world)).toEqual([c.release]);
  });

  it("baseline registrerer den ventende først og nekter når det ikke går", async () => {
    const { world, b } = await unrecorded();
    world.setDocker((state) => { state.register.fail_record_rollback = true; });
    const refused = await world.run(["baseline", ...APPLY]);
    expect(refused.code, refused.all).toBe(3);
    expect(refused.stderr).toContain("rollback_unrecorded");
    world.setDocker((state) => { state.register.fail_record_rollback = false; });
    world.git("checkout", "-q", world.firstSha);
    const done = await world.run(["baseline", ...APPLY]);
    expect(done.code, done.all).toBe(0);
    expect(rollbacks(world)).toEqual([b.release]);
  });

  it("registeret kjenner ikke utgivelsen i en ventende tilbakerulling: «discard-pending» fjerner NETTOPP den (etter --confirm), og utrulling virker igjen", async () => {
    const { world, b } = await unrecorded();
    // Databasen gjenopprettet fra før utgivelsen: registeret har verken utgivelsen eller manifestene dens.
    world.setDocker((state) => {
      delete state.register.releases[b.release];
      state.register.manifests = state.register.manifests.filter((m) => m.release_id !== b.release);
    });
    const c = next(world);
    const blocked = await deploy(world, c.release, "canary", APPLY);
    expect(blocked.code, blocked.all).toBe(3);
    expect(blocked.stderr).toContain("rollback_unrecorded");
    expect(blocked.stderr).toContain("discard-pending");

    const dry = await world.run(["discard-pending", "--release", b.release]);
    expect(dry.code, dry.all).toBe(0);
    expect(dry.stdout).toContain("tørrkjøring");
    const wrong = await world.run(["discard-pending", "--release", b.release, "--apply", "--confirm", "feil-tenant"]);
    expect(wrong.code, wrong.all).toBe(3);
    expect(wrong.stderr).toContain("confirm_mismatch");
    expect(readState(world, "pending-rollback.json").entries).toHaveLength(1);

    const done = await world.run(["discard-pending", "--release", b.release, ...APPLY]);
    expect(done.code, done.all).toBe(0);
    expect(done.stderr).toContain(b.sha);
    expect(readState(world, "pending-rollback.json").entries).toEqual([]);
    expect(readFileSync(join(world.stateDir, "history.jsonl"), "utf8")).toContain(`"op":"discard-pending","phase":"discarded","release_id":"${b.release}"`);
    const again = await world.run(["discard-pending", "--release", b.release, ...APPLY]);
    expect(again.code, again.all).toBe(3);
    expect(again.stderr).toContain("pending_entry_not_found");
    const out = await deploy(world, c.release, "canary", APPLY);
    expect(out.code, out.all).toBe(0);
  });

  it("«discard-pending» fjerner aldri en post registeret kan ta imot, heller ikke når registeret ikke kan spørres", async () => {
    const { world, b } = await unrecorded();
    const known = await world.run(["discard-pending", "--release", b.release, ...APPLY]);
    expect(known.code, known.all).toBe(3);
    expect(known.stderr).toContain("pending_rollback_recordable");
    for (const down of [{ unavailable: true }, { crashed: true }, { flag: "false" }]) {
      world.setDocker((state) => { Object.assign(state.register, { unavailable: false, crashed: false, flag: "on" }, down); });
      const refused = await world.run(["discard-pending", "--release", b.release, ...APPLY]);
      expect(refused.code, refused.all).toBe(3);
      expect(refused.stderr).toContain("posten beholdes");
    }
    world.setDocker((state) => { Object.assign(state.register, { unavailable: false, crashed: false, flag: "on" }); });
    for (const name of ["lkg.json", "lkg.bak.json"]) rmSync(join(world.stateDir, name));
    const blind = await world.run(["discard-pending", "--release", b.release, ...APPLY]);
    expect(blind.code, blind.all).toBe(3);
    expect(blind.stderr).toContain("register_image_missing");
    expect(readState(world, "pending-rollback.json").entries).toMatchObject([{ release_id: b.release }]);
    expect(rollbacks(world)).toEqual([]);
  });

  it("en mislykket registrering legger til en ny ventende post uten å glemme dem som alt venter", async () => {
    const { world, lkgImages, b } = await unrecorded();
    const other = next(world);
    world.setDocker((state) => {
      state.register.fail_record_rollback = true;
      state.containers.api = [];
    });
    const back = await world.run(["rollback", "--release", other.release, ...APPLY]);
    expect(back.code, back.all).toBe(1);
    expect(world.running()).toEqual(lkgImages);
    expect(readState(world, "pending-rollback.json").entries.map((entry) => entry.release_id)).toEqual([b.release, other.release]);

    // Å gi opp den ukjente rører ikke den andre.
    world.setDocker((state) => {
      state.register.fail_record_rollback = false;
      delete state.register.releases[b.release];
    });
    const dropped = await world.run(["discard-pending", "--release", b.release, ...APPLY]);
    expect(dropped.code, dropped.all).toBe(0);
    expect(readState(world, "pending-rollback.json").entries.map((entry) => entry.release_id)).toEqual([other.release]);
  });

  it("uleselig pending-fil: utrulling nektes, rollback krever --release og skriver filen på nytt", async () => {
    const { world, lkgImages } = await host();
    const b = await shipped(world, "canary");
    writeFileSync(join(world.stateDir, "pending-rollback.json"), "{halv");
    const c = next(world);
    const refused = await deploy(world, c.release, "canary", APPLY);
    expect(refused.code).toBe(3);
    expect(refused.stderr).toContain("pending_rollback_unreadable");
    const vague = await world.run(["rollback", ...APPLY]);
    expect(vague.code, vague.all).toBe(3);
    expect(vague.stderr).toContain("--release");
    const back = await world.run(["rollback", "--release", b.release, ...APPLY]);
    expect(back.code, back.all).toBe(0);
    expect(world.running()).toEqual(lkgImages);
    expect(readState(world, "pending-rollback.json").entries).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("release-exec: register-lesing uten lokal LKG-kopi", () => {
  it("leser aldri registeret med utsjekkens compose-filer (status og rollback)", async () => {
    const { world } = await host();
    await shipped(world, "canary");
    for (const name of ["lkg.json", "lkg.bak.json"]) rmSync(join(world.stateDir, name));
    const calls = world.docker().registerCalls.length;
    const status = await world.run(["status"]);
    expect(status.code, status.all).toBe(0);
    expect(status.stdout).toContain("registeret: ikke lesbart (local_lkg_missing)");
    const back = await world.run(["rollback", ...APPLY]);
    expect(back.code, back.all).toBe(3);
    expect(back.stderr).toContain("no_rollback_target");
    expect(world.docker().registerCalls.length).toBe(calls);
  });

  it("ødelagt lkg.json: kopien lkg.bak.json brukes (rollback virker), utrulling nektes fortsatt", async () => {
    const { world, lkgImages } = await host();
    const b = await shipped(world, "canary");
    writeFileSync(join(world.stateDir, "lkg.json"), "{halv");
    expect((await deploy(world, b.release, "canary", APPLY)).stderr).toContain("local_lkg_unreadable");
    const back = await world.run(["rollback", ...APPLY]);
    expect(back.code, back.all).toBe(0);
    expect(world.running()).toEqual(lkgImages);
  });
});
