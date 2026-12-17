#!/usr/bin/env node
import { chmod, chown, lstat, mkdir, readFile, unlink } from "node:fs/promises";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BearerToken, createApiServer } from "./lib/api.mjs";
import { loadConfigFile } from "./lib/config.mjs";
import { FileGitCredentialSource } from "./lib/credentials.mjs";
import { createDockerExec, DockerClient } from "./lib/docker.mjs";
import { ConfigError } from "./lib/errors.mjs";
import { readSecretFile } from "./lib/fsutil.mjs";
import { HostGit } from "./lib/git.mjs";
import { JobManager } from "./lib/jobs.mjs";
import { createNetworkGuard } from "./lib/netguard.mjs";
import { createLogger, SecretRegistry } from "./lib/log.mjs";

/**
 * WP-C1 (D-32 / Q-45a / Q-46 punkt 5): vertsside job-runner for kodejobber. Kjører PÅ VERTEN under tilsyn (systemd), aldri i en
 * container og aldri med Docker-socket i worker-containeren. Lytter KUN på et Unix-domene-socket (modus 0660, aldri TCP).
 *
 * Tillitsgrenser:
 *   worker  --(socket + bearer)-->  DENNE tjenesten  --(docker, argv uten shell)-->  jobb-container (ubetrodd agent)
 *   - policyen (image, nettverk, grenser, repoer, branch-prefiks) kommer fra vertsadmins konfigfil og kan IKKE overstyres via API-et,
 *   - git-credentialen bor KUN her og går aldri til worker eller container,
 *   - git kjøres aldri mot en katalog agenten kontrollerer (publish = bundle laget i containeren, verifisert i et ferskt bare-repo).
 *
 * `createRunnerService` tar testoverstyringer (`testOverrides`) som IKKE kan settes fra konfigfilen: remote (file://, lokal HTTP),
 * hopp over uid-sjekk, ikke-root-eide hemmelighetsfiler. Produksjonsstien (`main`) sender aldri noen av dem.
 */

const VERSION = "1.0.0";

/** Leser gruppe-id fra `/etc/group` (Node har ingen getgrnam). Tall brukes som de er. */
async function resolveGroupId(group) {
  if (/^[0-9]+$/.test(group)) return Number(group);
  const text = await readFile("/etc/group", "utf8");
  for (const line of text.split("\n")) {
    const [name, , gid] = line.split(":");
    if (name === group && /^[0-9]+$/.test(gid ?? "")) return Number(gid);
  }
  throw new ConfigError("socket_group_unknown", group);
}

/**
 * Socket-katalogen er en ekte katalog eid av tjenesten, uten skrivetilgang for gruppe/andre (ellers kunne en annen bruker bytte ut socketen). Opprettes (0750,
 * med socket-gruppen) hvis den mangler - `UMask=0077` i enheten ville ellers gjort den 0700 slik at worker ikke kunne nå socketen. Fjernes ALDRI av runneren:
 * en bind-mount i worker peker på selve katalog-inoden, så en slettet-og-gjenopprettet katalog ville gjort mounten foreldet.
 *
 * @param {string} dir @param {string | undefined} group
 */
async function ensureSocketDir(dir, group) {
  const existed = await lstat(dir).then(() => true, (error) => {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") return false;
    throw error;
  });
  await mkdir(dir, { recursive: true, mode: 0o750 });
  if (!existed) {
    await chmod(dir, 0o750);
    if (group !== undefined) await chown(dir, process.getuid?.() ?? 0, await resolveGroupId(group));
  }
  const st = await lstat(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new ConfigError("socket_dir_not_a_plain_directory");
  if (process.getuid !== undefined && st.uid !== process.getuid()) throw new ConfigError("socket_dir_wrong_owner");
  if ((st.mode & 0o022) !== 0) throw new ConfigError("socket_dir_writable_by_group_or_others");
}

/** Fjerner et gammelt socket HVIS ingen lytter på det; nekter å starte hvis en annen instans kjører eller stien er noe annet enn et socket. */
async function prepareSocketPath(path) {
  let st;
  try {
    st = await lstat(path);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") return;
    throw error;
  }
  if (!st.isSocket()) throw new ConfigError("socket_path_occupied_by_non_socket");
  const alive = await new Promise((resolveAlive) => {
    const client = net.connect(path);
    client.once("connect", () => { client.destroy(); resolveAlive(true); });
    client.once("error", () => resolveAlive(false));
  });
  if (alive) throw new ConfigError("another_instance_is_listening");
  await unlink(path);
}

/**
 * @param {{
 *   config: NonNullable<Awaited<ReturnType<typeof loadConfigFile>>["runner"]>,
 *   logger?: ReturnType<typeof createLogger>,
 *   dockerExec?: import("./lib/docker.mjs").DockerExec,
 *   credentials?: import("./lib/credentials.mjs").GitCredentialSource,
 *   testOverrides?: {
 *     remote?: { protocol: "https" | "http", host: string, urlFor?: (slug: string) => string },
 *     allowFile?: boolean, skipUidCheck?: boolean, allowAnyOwner?: boolean, guardOwnerUid?: number, guardNow?: () => number,
 *     now?: () => number, randomId?: () => string, authFailureDelayMs?: number, tokenTimeoutMs?: number, diffEntryBytes?: number
 *   }
 * }} options
 */
export async function createRunnerService(options) {
  const { config } = options;
  const t = options.testOverrides ?? {};
  const registry = options.logger?.registry ?? new SecretRegistry();
  const logger = options.logger ?? createLogger({ registry });
  const homeDir = join(config.baseDir, ".runner", "home");
  const templateDir = join(config.baseDir, ".runner", "template");

  const dockerExec = options.dockerExec ?? createDockerExec({
    dockerBin: config.dockerBin,
    baseEnv: { PATH: "/usr/bin:/bin:/usr/local/bin", HOME: homeDir, DOCKER_CONFIG: homeDir, ...(config.dockerHost ? { DOCKER_HOST: config.dockerHost } : {}) }
  });
  // Interne stier som aldri skal stå i en feildetalj til worker: jobbkatalogene og installasjonskatalogen (kode + hjelper).
  const installRoot = resolve(fileURLToPath(new URL("../../", import.meta.url)));
  const scrub = /** @type {const} */ ([[config.baseDir, "<jobs>"], [installRoot, "<runner>"]]);
  const docker = new DockerClient({ exec: dockerExec, registry, scrub });
  const secretOptions = (/** @type {{ label?: string }} */ o) => ({ ...o, ...(t.allowAnyOwner === true ? { skipOwnerCheck: true } : {}) });
  const credentials = options.credentials ?? new FileGitCredentialSource({
    files: config.gitCredentials,
    readSecret: (path, o) => readSecretFile(path, secretOptions(o))
  });
  const git = new HostGit({
    gitBin: config.gitBin,
    nodePath: process.execPath,
    helperScript: fileURLToPath(new URL("./credential-helper.mjs", import.meta.url)),
    homeDir, templateDir,
    remote: t.remote ?? { protocol: "https", host: "github.com" },
    allowFile: t.allowFile === true,
    registry, scrub,
    memoryLimit: { prlimitBin: config.prlimitBin, bytes: config.gitMemoryLimitMb * 1024 * 1024 },
    ...(t.diffEntryBytes !== undefined ? { diffEntryBytes: t.diffEntryBytes } : {})
  });
  // N2: vaktfilen eies av root (`ownerUid` 0); testrigg kan bare bytte eier-uid/klokke her, aldri skru kravet av.
  const networkGuard = createNetworkGuard({
    file: config.networkGuardFile, maxAgeMs: config.networkGuardMaxAgeS * 1000, network: config.policy.network,
    ...(t.guardOwnerUid !== undefined ? { ownerUid: t.guardOwnerUid } : {}), ...(t.guardNow ? { now: t.guardNow } : {})
  });
  const manager = new JobManager({
    config, docker, git, credentials, logger, networkGuard,
    ...(t.now ? { now: t.now } : {}), ...(t.randomId ? { randomId: t.randomId } : {}), ...(t.tokenTimeoutMs ? { tokenTimeoutMs: t.tokenTimeoutMs } : {})
  });

  /** @type {BearerToken | undefined} */
  let bearer;
  const loadToken = async () => {
    const token = await readSecretFile(config.tokenFile, secretOptions({ label: "token_file" }));
    registry.add(token);
    if (bearer) bearer.setToken(token);
    else bearer = new BearerToken(token);
  };

  /** @type {import("node:http").Server | undefined} */
  let server;
  /** @type {NodeJS.Timeout | undefined} */
  let sweeper;

  return {
    manager, logger, registry,
    get server() { return server; },

    /** Oppstartssjekker (fail-closed) + avstemming + lytt på socket. Kaster ConfigError/RunnerError hvis noe er galt: tjenesten starter ikke. */
    async start() {
      if (t.skipUidCheck !== true) {
        const uid = Number(config.policy.user.split(":")[0]);
        if (process.getuid?.() !== uid) {
          // Containeren kjører som policy.user (uid) og skriver filer i /work; runneren må EIE disse filene (samme uid) for å kunne rydde dem uten root.
          // Gid trenger ikke være lik (eierskap, ikke gruppe, avgjør sletting).
          throw new ConfigError("container_user_must_equal_service_uid", `uid ${uid} vs ${process.getuid?.()}`);
        }
      }
      const dockerVersion = await docker.version();
      // N4 (I-1): satt = håndheves (fail-closed, som git). Ikke satt = oppstart OK, men en tydelig advarsel i loggen: da er en gammel/sårbar daemon ikke utelukket.
      if (config.minDockerVersion !== undefined) docker.assertMinVersion(dockerVersion, config.minDockerVersion);
      else logger.warn("docker_min_version_not_enforced", { docker: dockerVersion.slice(0, 40), hint: "set_runner.min_docker_version" });
      const gitVersion = await git.assertVersion();
      await git.assertMemoryLimit(); // A-F3: prlimit må virke FØR vi tar imot jobber (ellers ville hver publish feilet)
      await manager.prepare();
      await docker.assertNetworkInternal(config.policy.network);
      // N2: ikke fatalt ved oppstart (timeren kan være litt etter ved boot), men synlig: hver jobb nektes til vaktfilen er fersk.
      await networkGuard.assertFresh().catch((error) => logger.warn("job_network_guard_stale_at_start", { reason: error instanceof Error && "detail" in error ? String(error.detail) : "unknown" }));
      await loadToken();

      // A-F6: socket-sjekken (`another_instance_is_listening`) FØR avstemmingen. Avstemmingen fjerner ALLE containere merket jarvis.role=job og alle jobbkataloger: kjørt av en NEKTET andre instans
      // ville den revet de levende jobbene til den første.
      await ensureSocketDir(dirname(config.socketPath), config.socketGroup);
      await prepareSocketPath(config.socketPath);
      await manager.reconcile();
      server = createApiServer({
        manager, bearer: /** @type {BearerToken} */ (bearer), logger,
        limits: {
          maxBodyBytes: config.maxBodyBytes, defaultExecTimeoutMs: config.defaultExecTimeoutMs, maxExecTimeoutMs: config.maxExecTimeoutMs,
          allowedRepos: config.allowedRepos, branchPrefix: config.branchPrefix, envAllow: config.envAllow
        },
        ...(t.authFailureDelayMs !== undefined ? { authFailureDelayMs: t.authFailureDelayMs } : {})
      });
      const previousUmask = process.umask(0o117); // socket opprettes 0660 fra første øyeblikk
      try {
        await new Promise((resolveListen, rejectListen) => {
          /** @type {import("node:http").Server} */ (server).once("error", rejectListen);
          /** @type {import("node:http").Server} */ (server).listen(config.socketPath, () => resolveListen(undefined));
        });
      } finally {
        process.umask(previousUmask);
      }
      await chmod(config.socketPath, 0o660);
      if (config.socketGroup !== undefined) await chown(config.socketPath, process.getuid?.() ?? 0, await resolveGroupId(config.socketGroup));
      sweeper = setInterval(() => void manager.sweep().catch((error) => logger.error("sweep_failed", { reason: error instanceof Error ? error.message : "unknown" })), config.sweepIntervalS * 1000);
      sweeper.unref();
      logger.info("runner_started", { version: VERSION, docker: dockerVersion, git: gitVersion, max_jobs: config.maxConcurrentJobs, repos: config.allowedRepos.length });
    },

    /**
     * Roter token uten omstart (SIGHUP). FEIL LUKKET (A-F5): feiler lesingen eller formatet (manglende fil, feil modus, ugyldig token), ugyldiggjøres det GAMLE tokenet også - alt gir 401 til et gyldig
     * token er lest med en ny `reload`. Før ble det gamle stående og ga 200 selv om eieren trodde han hadde byttet. Bekreft alltid `token_reloaded` i journalen etter en rotasjon.
     */
    async reloadToken() {
      try {
        await loadToken();
      } catch (error) {
        bearer?.invalidate();
        logger.error("token_reload_failed_all_requests_denied", { reason: error instanceof Error ? error.message : "unknown" });
        throw error;
      }
      logger.info("token_reloaded", {});
    },

    async stop() {
      if (sweeper) clearInterval(sweeper);
      const s = server;
      server = undefined;
      if (s) {
        s.closeAllConnections?.();
        await new Promise((resolveClose) => s.close(() => resolveClose(undefined)));
      }
      await manager.shutdown();
      await unlink(config.socketPath).catch(() => undefined);
      logger.info("runner_stopped", {});
    }
  };
}

async function main() {
  const configPath = process.env["JARVIS_JOB_RUNNER_CONFIG"] ?? "/etc/jarvis/job-runner.json";
  const loaded = await loadConfigFile(configPath, { require: ["runner"] });
  const service = await createRunnerService({ config: /** @type {NonNullable<typeof loaded.runner>} */ (loaded.runner) });
  await service.start();
  let stopping = false;
  const shutdown = (/** @type {string} */ signal) => {
    if (stopping) return;
    stopping = true;
    service.logger.info("shutdown_requested", { signal });
    service.stop().then(() => process.exit(0), () => process.exit(1));
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGHUP", () => void service.reloadToken().catch((error) => service.logger.error("token_reload_failed", { reason: error instanceof Error ? error.message : "unknown" })));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    // Aldri stacktrace/innhold fra konfig: kun stabil kode. systemd viser dette i journalen og restarter (Restart=on-failure).
    console.error(JSON.stringify({ level: "error", component: "job-runner", event: "fatal", code: error?.code ?? "fatal", detail: String(error?.message ?? "").slice(0, 200) }));
    process.exit(1);
  });
}
