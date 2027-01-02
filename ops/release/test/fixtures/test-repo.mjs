/**
 * Testmiljø for utførerens flyttester: et ekte git-repo med compose (JSON, gyldig YAML), migrasjoner og en env-fil med en kanari-hemmelighet, en falsk `docker` på PATH (`fake-docker.mjs`) og en kjørende «vert»
 * satt opp slik eieren ville gjort det (bygg, start, migrer). Alt ligger i en midlertidig mappe. Kun for tester (Linux/macOS).
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const CLI = join(HERE, "..", "..", "release-exec.mjs");
const FAKE = join(HERE, "fake-docker.mjs");
export const TENANT = "tenant-test";
export const MIGRATIONS = "modules/core/src/db/migrations";

const build = (dockerfile) => ({ context: "../..", dockerfile });
const forwarded = (names) => Object.fromEntries(names.map((name) => [name, `\${${name}:-}`]));
export const composeDoc = (extra = {}, migrateEnv = []) => ({
  name: "jarvis",
  services: {
    postgres: { image: "pgvector/pgvector:pg16", restart: "unless-stopped", healthcheck: { test: "pg_isready" } },
    migrate: { build: build("infra/local/api.Dockerfile"), restart: "no", environment: { JARVIS_ENV: "${JARVIS_ENV:-dev}", JARVIS_EV_RELEASE_PLANE: "${JARVIS_EV_RELEASE_PLANE:-}", DB_PASSWORD: "${CANARY_SECRET:?}", ...forwarded(migrateEnv) } },
    api: { build: build("infra/local/api.Dockerfile"), restart: "unless-stopped", healthcheck: { test: "wget" }, environment: { JARVIS_BUILD_SHA: "${JARVIS_BUILD_SHA:-}", ANTHROPIC_API_KEY: "${CANARY_SECRET:?}" } },
    worker: { build: build("infra/local/api.Dockerfile"), restart: "unless-stopped", environment: { JARVIS_BUILD_SHA: "${JARVIS_BUILD_SHA:-}" } },
    ...extra
  },
  volumes: { "jarvis-pgdata": {} }
});

const write = (root, rel, text) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};

export function createWorld({ releaseEnv = { JARVIS_EV_RELEASE_PLANE: "on" }, migrateEnv = [], registerEntry } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-ev8b-"));
  const repo = join(dir, "repo");
  const stateDir = join(dir, "state");
  const dockerState = join(dir, "docker.json");
  const canary = ["canary", randomBytes(12).toString("hex")].join("-");
  const bin = join(dir, "bin");
  mkdirSync(repo, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "docker"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
  chmodSync(join(bin, "docker"), 0o755);

  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: process.env.HOME ?? dir,
    FAKE_DOCKER_STATE: dockerState,
    GIT_CONFIG_NOSYSTEM: "1",
    ...(registerEntry ? { FAKE_DOCKER_REGISTER_ENTRY: registerEntry.entry, EV8B_CONFIG_DIR: registerEntry.configDir ?? "" } : {})
  };
  const sh = (command, args, options = {}) => {
    const result = spawnSync(command, args, { encoding: "utf8", env: { ...env, ...(options.env ?? {}) }, cwd: options.cwd ?? repo, timeout: 120_000 });
    if (options.check !== false && result.status !== 0) throw new Error(`${command} ${args.join(" ")} -> ${result.status}: ${result.stderr}`);
    return result;
  };
  const git = (...args) => sh("git", ["-c", "user.name=ev8b-test", "-c", "user.email=ev8b@example.invalid", "-c", "commit.gpgsign=false", ...args]).stdout.trim();

  const envFile = join(repo, ".env");
  const envValues = { JARVIS_ENV: "dev", CANARY_SECRET: canary, ...releaseEnv };
  const writeEnv = (values) => writeFileSync(envFile, Object.entries(values).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
  writeEnv(envValues);

  const world = {
    dir, repo, stateDir, envFile, canary, env, sh, git, envValues,
    setEnv(extra) {
      Object.assign(envValues, extra);
      writeEnv(envValues);
    },
    commit(files, message = "change") {
      for (const [rel, text] of Object.entries(files)) {
        if (text === null) rmSync(join(repo, rel), { force: true });
        else write(repo, rel, typeof text === "string" ? text : `${JSON.stringify(text, null, 2)}\n`);
      }
      git("add", "-A");
      git("commit", "-q", "--allow-empty", "-m", message);
      return git("rev-parse", "HEAD");
    },
    docker: () => JSON.parse(readFileSync(dockerState, "utf8")),
    setDocker(mutate) {
      const state = world.docker();
      mutate(state);
      writeFileSync(dockerState, JSON.stringify(state));
    },
    inject: (inject) => world.setDocker((state) => { state.inject = { ...state.inject, ...inject }; }),
    /** Utgivelse i registerattrappen (den ekte CLI-en brukes i DB-testen). */
    addRelease({ sha, stage = "canary", changeClass = "E1" }) {
      const id = randomUUID();
      world.setDocker((state) => { state.register.releases[id] = { release_id: id, git_sha: sha, stage, change_class: changeClass }; });
      return id;
    },
    setStage: (id, stage) => world.setDocker((state) => { state.register.releases[id].stage = stage; }),
    /** Kjører utføreren som en ekte prosess (som eieren gjør). Asynkron, så testarbeiderens hendelsesløkke ikke blokkeres. */
    run(args, options = {}) {
      const common = ["--repo", repo, "--state-dir", stateDir, "--health-timeout", "2", "--settle", "0.1", "--poll-ms", "20"];
      return new Promise((resolve) => {
        const child = spawn(process.execPath, [CLI, args[0], ...common, ...args.slice(1)], { env: { ...env, ...(options.env ?? {}) }, cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
        child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
        const timer = setTimeout(() => child.kill("SIGKILL"), 110_000);
        child.on("close", (code, signal) => {
          clearTimeout(timer);
          world.outputs.push(stdout, stderr);
          resolve({ code, signal, stdout, stderr, all: `${stdout}${stderr}` });
        });
      });
    },
    outputs: [],
    /** Det eieren ser kjøre: image-id-en per byggede tjeneste (første container). */
    running() {
      const containers = world.docker().containers;
      return Object.fromEntries(["api", "worker"].map((name) => [name, containers[name]?.[0]?.image ?? null]));
    },
    containerIds() {
      const containers = world.docker().containers;
      return Object.fromEntries(["api", "worker"].map((name) => [name, containers[name]?.[0]?.id ?? null]));
    },
    tagged(ref) {
      return world.docker().images[ref] ?? null;
    },
    journal: () => (existsSync(join(stateDir, "journal.json")) ? JSON.parse(readFileSync(join(stateDir, "journal.json"), "utf8")) : null),
    localLkg: () => (existsSync(join(stateDir, "lkg.json")) ? JSON.parse(readFileSync(join(stateDir, "lkg.json"), "utf8")) : null),
    /** Alt utføreren og «registeret» har skrevet: skal aldri inneholde kanarien. */
    writtenEverywhere() {
      const texts = [...world.outputs];
      const walk = (path) => {
        if (!existsSync(path)) return;
        for (const name of readdirSync(path)) {
          const full = join(path, name);
          if (statSync(full).isDirectory()) walk(full);
          else texts.push(readFileSync(full, "utf8"));
        }
      };
      walk(stateDir);
      const state = world.docker();
      texts.push(JSON.stringify(state.register), JSON.stringify(state.log), JSON.stringify(state.registerCalls));
      return texts.join("\n");
    },
    /** Slik eieren startet verten før utgivelsesplanet: bygg, start og migrer med compose. */
    startHost() {
      const compose = ["compose", "-f", join(repo, "infra/local/docker-compose.yml"), "-p", "jarvis", "--env-file", envFile];
      sh("docker", [...compose, "build", "migrate", "api", "worker"]);
      sh("docker", [...compose, "up", "-d", "--no-build", "postgres", "api", "worker"]);
      sh("docker", [...compose, "run", "--rm", "--no-deps", "-T", "migrate"]);
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true })
  };

  writeFileSync(dockerState, JSON.stringify({
    images: {}, records: {}, containers: {}, applied: [], log: [], registerCalls: [], inject: {},
    register: { flag: releaseEnv.JARVIS_EV_RELEASE_PLANE ?? "", tenant: TENANT, releases: {}, manifests: [], events: [], rolled_back: [], chain_ok: true, deny_gate: [], deny_preflight: [] }
  }));

  write(repo, ".gitignore", ".env\n");
  write(repo, "infra/local/docker-compose.yml", `${JSON.stringify(composeDoc({}, migrateEnv), null, 2)}\n`);
  write(repo, "infra/local/api.Dockerfile", "FROM scratch\n");
  write(repo, "infra/local/bootstrap-databases.sql", "SELECT 1;\n");
  write(repo, "apps/api/behaviour.json", "{}\n");
  write(repo, "apps/api/src/version.txt", "v1\n");
  write(repo, `${MIGRATIONS}/001_init.sql`, "CREATE TABLE things (id bigint PRIMARY KEY, name text);\n");
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "first");
  world.firstSha = git("rev-parse", "HEAD");
  return world;
}
