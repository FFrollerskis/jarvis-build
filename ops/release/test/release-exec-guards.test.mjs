/**
 * WP-EV8 del b: hva en commit får endre uten å gå manuell vei. Compose-vaktene er en TILLATELISTE (bare `environment` i bygde tjenester), begge sider rendres med variablene utrullingen bruker og sammenlignes
 * uinterpolert, og filene oppsettet viser til (Dockerfile, seccomp, env-filer, monterte filer) må være uendret. Ekte git-repo og ekte utfører, falsk `docker` (Linux/macOS).
 */
import { afterEach, describe, expect, it } from "vitest";
import { TENANT, composeDoc, createWorld } from "./fixtures/test-repo.mjs";

const worlds = [];
afterEach(() => {
  for (const world of worlds.splice(0)) world.cleanup();
});

const APPLY = ["--apply", "--confirm", TENANT];

/** Vert med grunnoppsettet (`base`) kjørende og registrert som grunnlinje. */
async function host(base = {}) {
  const world = createWorld();
  worlds.push(world);
  if (Object.keys(base).length > 0) world.commit(base, "grunnoppsett");
  world.startHost();
  const baseline = await world.run(["baseline", ...APPLY]);
  expect(baseline.code, baseline.all).toBe(0);
  return world;
}

const compose = (patch, doc = composeDoc()) => {
  patch(doc.services, doc);
  return { "infra/local/docker-compose.yml": doc };
};

async function tryRelease(world, files, args = APPLY) {
  const sha = world.commit(files, "kandidat");
  const release = world.addRelease({ sha });
  return { sha, result: await world.run(["deploy", "--release", release, "--stage", "canary", ...args]) };
}

const builds = (world) => world.docker().log.filter((a) => a[0] === "compose" && a.includes("build")).length;

describe.skipIf(process.platform === "win32")("release-exec: compose-vaktene er en tillatelsesliste", () => {
  it("endringer utover miljøverdier i en bygd tjeneste går manuell vei før noe bygges", async () => {
    const world = await host();
    const built = builds(world);
    const cases = [
      ["interpolert image", (s) => { s.api.image = "${JARVIS_BUILD_SHA:+registry.example.invalid/x/api}"; }, "privilege_change_requires_manual_update", "api.image"],
      ["pull_policy", (s) => { s.api.pull_policy = "always"; }, "privilege_change_requires_manual_update", "api.pull_policy"],
      ["command", (s) => { s.api.command = ["node", "server.js"]; }, "privilege_change_requires_manual_update", "api.command"],
      ["entrypoint", (s) => { s.api.entrypoint = ["sh", "-c"]; }, "privilege_change_requires_manual_update", "api.entrypoint"],
      ["ekstra vertsnavn", (s) => { s.api.extra_hosts = ["postgres:203.0.113.7"]; }, "privilege_change_requires_manual_update", "api.extra_hosts"],
      ["logging", (s) => { s.api.logging = { driver: "syslog" }; }, "privilege_change_requires_manual_update", "api.logging"],
      ["helsesjekk som alltid er frisk", (s) => { s.api.healthcheck = { test: ["CMD", "true"] }; }, "privilege_change_requires_manual_update", "api.healthcheck"],
      ["navneoppslag", (s) => { s.api.dns = ["203.0.113.7"]; }, "privilege_change_requires_manual_update", "api.dns"],
      ["minnegrense", (s) => { s.worker.mem_limit = "64g"; }, "privilege_change_requires_manual_update", "worker.mem_limit"],
      ["migrate-tjenestens brukerrettigheter", (s) => { s.migrate.user = "0:0"; }, "privilege_change_requires_manual_update", "migrate.user"],
      ["lastevariabel", (s) => { s.api.environment.NODE_OPTIONS = "--max-old-space-size=9"; }, "privilege_change_requires_manual_update", "api.environment.NODE_OPTIONS"],
      ["mellomtjener", (s) => { s.api.environment.https_proxy = "http://203.0.113.7:3128"; }, "privilege_change_requires_manual_update", "api.environment.https_proxy"],
      ["reservert imagenavn", (s) => { s.worker.image = "localhost/jarvis-release/migrate:trusted"; }, "reserved_image_reference", "worker"],
      ["utgivelsesplanets bryter (samme verdi som i env-filen)", (s) => { s.migrate.environment.JARVIS_EV_RELEASE_PLANE = "on"; }, "release_plane_change_requires_manual_update", "migrate.environment.JARVIS_EV_RELEASE_PLANE"],
      ["konstitusjonspinne", (s) => { s.api.environment.JARVIS_CONSTITUTION_MIN_VERSION = "1"; }, "release_plane_change_requires_manual_update", "api.environment.JARVIS_CONSTITUTION_MIN_VERSION"],
      ["ny vertsvariabel i miljøet", (s) => { s.api.environment.NY_NOKKEL = "${CANARY_SECRET:-}"; }, "new_host_variable_requires_manual_update", "services.api.environment.NY_NOKKEL"],
      ["ny vertsvariabel gjennom passthrough", (s) => { s.api.environment.ANNEN_VERTSVARIABEL = null; }, "new_host_variable_requires_manual_update", "services.api.environment.ANNEN_VERTSVARIABEL"],
      ["ny vertsvariabel i en annen form", (s) => { s.worker.environment.NY = "prefiks-$CANARY_SECRET"; }, "new_host_variable_requires_manual_update", "services.worker.environment.NY"],
      ["en kjent vertsvariabel på et nytt sted", (s) => { s.worker.environment.KOPI = "${CANARY_SECRET:?}"; }, "new_host_variable_requires_manual_update", "services.worker.environment.KOPI"],
      ["endret volum på toppnivå", (s, doc) => { doc.volumes["jarvis-pgdata"] = { external: true }; }, "infra_change_requires_manual_update", "seksjonen volumes"],
      ["reservert tagg i bygget", (s) => { s.api.build = { ...s.api.build, tags: ["localhost/jarvis-release/migrate:trusted"] }; }, "reserved_image_reference", "api"]
    ];
    for (const [label, patch, reason, detail] of cases) {
      const { result } = await tryRelease(world, compose(patch));
      expect(result.code, `${label}: ${result.all}`).toBe(3);
      expect(result.stderr, label).toContain(reason);
      expect(result.stderr, label).toContain(detail);
    }
    expect(builds(world)).toBe(built);
    expect(world.docker().register.events.filter((e) => e.type === "deploy")).toEqual([]);
  });

  it("en env-fil som legges til går manuell vei, selv om den i rendringen bare ser ut som miljøverdier", async () => {
    const world = await host({ "config/local/extra.env": "EKSTRA=1\n" });
    const { result } = await tryRelease(world, { ...compose((s) => { s.api.env_file = ["../../config/local/extra.env"]; }), "config/local/extra.env": "EKSTRA=1\n" });
    expect(result.code, result.all).toBe(3);
    expect(result.stderr).toContain("privilege_change_requires_manual_update");
    expect(result.stderr).toContain("api.env_file");
  });

  it("endret innhold i Dockerfile, seccomp-profil, env-fil eller montert fil går manuell vei, også når compose-strengene er like", async () => {
    const doc = composeDoc();
    doc.services.api.security_opt = ["seccomp=./api.seccomp.json"];
    doc.services.api.volumes = ["../../config/local/app.conf:/app/app.conf:ro"];
    doc.services.worker.env_file = ["../../config/local/flags.env"];
    doc.services.worker.security_opt = ["seccomp=../../config/local/worker-seccomp.json"];
    doc.services.worker.build = { context: "../..", dockerfile: "docker/worker.Dockerfile" };
    doc.services.worker.label_file = ["../../config/local/labels.env"];
    doc.configs = { app: { file: "../../config/local/app-config.txt" } };
    doc.secrets = { token: { file: "../../config/local/secret-file.txt" } };
    const base = {
      "infra/local/docker-compose.yml": doc,
      "infra/local/api.seccomp.json": { defaultAction: "SCMP_ACT_ERRNO" },
      "config/local/app.conf": "a=1\n",
      "config/local/flags.env": "FLAG=1\n",
      "config/local/worker-seccomp.json": { defaultAction: "SCMP_ACT_ERRNO" },
      "docker/worker.Dockerfile": "FROM scratch\n",
      "config/local/labels.env": "a=1\n",
      "config/local/app-config.txt": "x=1\n",
      "config/local/secret-file.txt": "a\n"
    };
    const world = await host(base);
    const built = builds(world);
    for (const [path, changed] of [
      ["infra/local/api.Dockerfile", "FROM scratch\nUSER root\n"],
      ["infra/local/api.seccomp.json", { defaultAction: "SCMP_ACT_ALLOW" }],
      ["config/local/app.conf", "a=2\n"],
      ["config/local/flags.env", "FLAG=2\n"],
      ["config/local/worker-seccomp.json", { defaultAction: "SCMP_ACT_ALLOW" }],
      ["docker/worker.Dockerfile", "FROM scratch\nUSER root\n"],
      ["config/local/labels.env", "a=2\n"],
      ["config/local/app-config.txt", "x=2\n"],
      ["config/local/secret-file.txt", "b\n"]
    ]) {
      const original = base[path] ?? "FROM scratch\n";
      const { result } = await tryRelease(world, { ...base, [path]: changed });
      expect(result.code, `${path}: ${result.all}`).toBe(3);
      expect(result.stderr, path).toContain("infra_change_requires_manual_update");
      expect(result.stderr, path).toContain(path);
      world.commit({ [path]: original });
    }
    expect(builds(world)).toBe(built);
  });

  it("en tjeneste bak en profil syns bare uinterpolert, og en ny slik går manuell vei", async () => {
    const world = await host();
    const built = builds(world);
    const { result } = await tryRelease(world, compose((s) => { s.debug = { image: "registry.example.invalid/x/debug:1", profiles: ["ops"] }; }));
    expect(result.code, result.all).toBe(3);
    expect(result.stderr).toContain("infra_change_requires_manual_update");
    expect(result.stderr).toContain("tjeneste debug");
    expect(builds(world)).toBe(built);
  });

  it("endret innhold i en fil montert gjennom en variabel går også manuell vei", async () => {
    const doc = composeDoc();
    doc.services.api.volumes = ["${APP_CONF:-../../config/local/app.conf}:/app/app.conf:ro"];
    const world = await host({ "infra/local/docker-compose.yml": doc, "config/local/app.conf": "a=1\n" });
    const { result } = await tryRelease(world, { "config/local/app.conf": "a=2\n" });
    expect(result.code, result.all).toBe(3);
    expect(result.stderr).toContain("infra_change_requires_manual_update");
    expect(result.stderr).toContain("config/local/app.conf");
  });

  it("en bokstavelig miljøverdi i en bygd tjeneste slipper gjennom vaktene", async () => {
    const world = await host();
    const { result } = await tryRelease(world, compose((s) => { s.api.environment.JARVIS_NEW_FLAG = "on"; }), []);
    expect(result.code, result.all).toBe(0);
    expect(result.stdout).toContain("klar for utrulling");
  });

  it("vaktene rendrer begge sider med commiten som rulles ut i JARVIS_BUILD_SHA, og dessuten uinterpolert", async () => {
    const world = await host();
    const { sha, result } = await tryRelease(world, compose((s) => { s.api.image = "${JARVIS_BUILD_SHA:+registry.example.invalid/x/api}"; }));
    expect(result.code).toBe(3);
    const calls = world.docker().configCalls ?? [];
    for (const tree of [world.firstSha, sha]) {
      const ofTree = calls.filter((c) => c.files[0].includes(`/trees/${tree}-`));
      expect(ofTree.some((c) => !c.raw && c.buildSha === sha), `rendret LKG/kandidat ${tree}`).toBe(true);
      expect(ofTree.some((c) => c.raw), `uinterpolert ${tree}`).toBe(true);
    }
  });
});
