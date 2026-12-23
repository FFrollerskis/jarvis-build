import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import { ConfigError } from "./errors.mjs";
import { ENV_NAME, JobContainerConfigError, isHostRunnerEnvNameAllowed, validateJobContainerPolicy } from "./spec.mjs";

/**
 * WP-C1: policy-konfigurasjon for vertstjenestene. Filen (`/etc/jarvis/job-runner.json`) EIES AV VERTSADMIN (root) og leses
 * ved oppstart. Den kan ALDRI overstyres via API-et, og strenge regler gjelder:
 *   - ukjente nøkler avvises på hvert nivå (en skrivefeil blir aldri en stille standardverdi),
 *   - eid av root og ikke skrivbar for gruppe/andre (tjenesten kan ikke endre sin egen policy),
 *   - test-flagg (file://-remote, hopp over uid-sjekk, falsk remote) finnes IKKE i skjemaet: de kan kun settes av testkode
 *     som konstruerer tjenesten direkte, aldri fra denne filen.
 * Alle verdier valideres; feil gir `ConfigError` og tjenesten nekter å starte.
 */

const ABS_PATH = /^\/[A-Za-z0-9._/@+-]{1,198}$/;
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,38})\/[a-z0-9._][a-z0-9._-]{0,99}$/; // repo-navn kan aldri starte med «-» (ville blitt tolket som et git-flagg)
const GROUP_NAME = /^[a-z_][a-z0-9_-]{0,31}$/;
const PREFIX = /^[a-z0-9][a-z0-9-]{0,30}\/$/;
const DENY_PATH = /^[A-Za-z0-9._/-]{1,200}$/;
const ALLOW_ENTRY = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+:[0-9]{1,5}$/;
const IDENT = /^[A-Za-z0-9 ._@+-]{1,100}$/;
/**
 * Standard allowlist for jobb-containerens egress: KUN Claude Code mot api.anthropic.com. github.com/api.github.com er IKKE med (B-M3): klone og push skjer på VERTEN med runnerens credential, så containeren
 * trenger dem ikke, og med dem åpne kunne en prompt-injisert agent (eller repo-kode i `test_command`) bruke en angriper-PAT fra injisert tekst til å pushe hele det private repoet til en angriper-eid
 * GitHub-repo. Vil eieren åpne dem likevel, må det legges til eksplisitt i `egress_proxy.allow` (runbook, kapittel 16 punkt 8, beskriver risikoen).
 */
const DEFAULT_ALLOW = ["api.anthropic.com:443"];
/** Standard nekteliste for publish. Oppføringer med ÉN komponent gjelder på ALLE nivåer (som i `.gitignore`), oppføringer med sti er forankret i roten - se `compileDenyPaths` i git.mjs (A-F1). `.lfsconfig` kan peke Git LFS mot en fremmed server. */
const DEFAULT_DENY_PATHS = [".github/", ".gitmodules", ".gitattributes", ".lfsconfig"];
/** Eneste env-navn en jobb får som standard: Anthropic-nøkkelen worker leverer til Claude Code. Alt annet må vertsadmin åpne eksplisitt (`runner.env_allow`). */
const DEFAULT_ENV_ALLOW = ["ANTHROPIC_API_KEY"];

/** Standardplasseringen av vaktfilen (SECFIX11 N2). Samme standard står i `infra/job-runner/setup-network.sh` (`DEFAULT_GUARD_FILE`); `infra.test.mjs` låser dem sammen. */
const DEFAULT_NETWORK_GUARD_FILE = "/run/jarvis-network-guard/job-network.ok";
/**
 * SECFIX11-fix1 F5.3 (A-L8): sekunder mellom hver kjøring av vaktfil-sjekken. MÅ være lik `OnUnitActiveSec` i `infra/job-runner/jarvis-job-network-check.timer`:
 * `infra.test.mjs` leser enheten og krever likhet, så en endring i bare én av dem feiler testene (tallet er aldri gjettet).
 */
export const NETWORK_GUARD_CHECK_INTERVAL_S = 120;
/**
 * Gulvet for `runner.network_guard_max_age_s`: tre timerintervaller. En vaktfil som er yngre enn ett intervall er alltid fersk; at EN kjøring uteblir eller
 * går tregt (docker som henger til `TimeoutStartSec`, timerjitter) skal ikke i seg selv gjøre en frisk fil utgått, så grensen må tåle minst to tapte kjøringer
 * i tillegg til den siste. Under dette ville jobber nektes (`job_network_guard_stale`) uten at noe er galt med brannmuren.
 */
export const NETWORK_GUARD_MAX_AGE_FLOOR_S = 3 * NETWORK_GUARD_CHECK_INTERVAL_S;
/** Taket: en høyere verdi forlenger vinduet der en tømt brannmur ikke merkes (runbook, kapittel 10). */
export const NETWORK_GUARD_MAX_AGE_CEILING_S = 3_600;
export const NETWORK_GUARD_MAX_AGE_DEFAULT_S = 600;

const GUARD_FILE_PATH = /^\/[A-Za-z0-9._/-]{1,200}$/;
/**
 * SECFIX11-fix1 F5.2 (A-L7): regelen for `runner.network_guard_file`. NØYAKTIG den samme som `guard_path_valid` i `infra/job-runner/setup-network.sh` (to implementasjoner
 * av én tekst; `infra.test.mjs` kjører begge mot samme tabell, `test/support/guard-path-cases.mjs`): absolutt sti, kun tegnene `A-Za-z0-9._/-`, 1-200 tegn
 * etter første «/», ingen «//», ingen «..», ingen «.»-komponent og ingen avsluttende «/».
 * @param {unknown} value
 * @returns {"absolute_safe_path" | "trailing_slash" | "not_normalized" | undefined} årsaken til at stien nektes, eller `undefined` når den er gyldig
 */
export function networkGuardPathProblem(value) {
  if (typeof value !== "string" || !GUARD_FILE_PATH.test(value)) return "absolute_safe_path";
  if (value.endsWith("/")) return "trailing_slash";
  if (value.includes("//") || value.includes("..") || /\/\.(?:\/|$)/.test(value)) return "not_normalized";
  return undefined;
}

/** @param {unknown} value @param {string} path */
function plainObject(value, path) {
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new ConfigError("config_invalid", `${path}:not_an_object`);
  }
  return /** @type {Record<string, unknown>} */ (value);
}

/** @param {Record<string, unknown>} obj @param {readonly string[]} allowed @param {string} path */
function onlyKeys(obj, allowed, path) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw new ConfigError("config_unknown_key", `${path}.${key}`);
  }
}

/** @param {Record<string, unknown>} obj @param {string} key @param {string} path */
function requireString(obj, key, path) {
  const value = obj[key];
  if (typeof value !== "string" || value.length === 0) throw new ConfigError("config_invalid", `${path}.${key}:required_string`);
  return value;
}

/** @param {Record<string, unknown>} obj @param {string} key @param {string} path @param {number} min @param {number} max @param {number} def */
function intField(obj, key, path, min, max, def) {
  const value = obj[key];
  if (value === undefined) return def;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError("config_invalid", `${path}.${key}:integer_${min}_${max}`);
  }
  return value;
}

/** @param {Record<string, unknown>} obj @param {string} key @param {string} path @param {string | undefined} def */
function absPathField(obj, key, path, def) {
  const value = obj[key] ?? def;
  if (typeof value !== "string" || !ABS_PATH.test(value) || value.includes("..") || value.includes("//")) {
    throw new ConfigError("config_invalid", `${path}.${key}:absolute_safe_path`);
  }
  return value;
}

/** `runner.network_guard_file` (SECFIX11-fix1 F5.2): egen regel, se `networkGuardPathProblem`. `null`/utelatt gir standarden, som i setup-network.sh. @param {Record<string, unknown>} obj @param {string} key @param {string} path */
function guardFileField(obj, key, path) {
  const value = obj[key] ?? DEFAULT_NETWORK_GUARD_FILE;
  const problem = networkGuardPathProblem(value);
  if (problem !== undefined) throw new ConfigError("config_invalid", `${path}.${key}:${problem}`);
  return /** @type {string} */ (value);
}

/** @param {Record<string, unknown>} obj @param {string} key @param {string} path @param {readonly string[]} def @param {RegExp} pattern @param {number} max */
function stringList(obj, key, path, def, pattern, max) {
  const value = obj[key] ?? def;
  if (!Array.isArray(value) || value.length > max) throw new ConfigError("config_invalid", `${path}.${key}:list`);
  for (const item of value) {
    if (typeof item !== "string" || !pattern.test(item)) throw new ConfigError("config_invalid", `${path}.${key}:entry_invalid`);
  }
  return [...new Set(/** @type {string[]} */ (value))];
}

/** `base_dir` ender som bind-mount-kilde i `docker create --mount`: samme smale tegnsett som den delte builderen (ingen komma/mellomrom). */
function safeMountPath(value) {
  if (!/^\/[A-Za-z0-9._/-]+$/.test(value)) throw new ConfigError("config_invalid", "runner.base_dir:mount_safe_path");
  return value;
}

/** Validerer og normaliserer runner-seksjonen. */
function parseRunner(raw) {
  const r = plainObject(raw, "runner");
  onlyKeys(r, [
    "socket_path", "socket_group", "token_file", "base_dir", "docker_bin", "docker_host", "git_bin", "image", "network",
    "egress_proxy_url", "user", "memory", "cpus", "pids_limit", "tmpfs_size", "max_concurrent_jobs", "max_job_lifetime_s",
    "default_exec_timeout_ms", "max_exec_timeout_ms", "max_output_bytes", "max_body_bytes", "allowed_repos", "git_credentials",
    "branch_prefix", "clone_depth", "clone_timeout_ms", "publish", "git_identity", "sweep_interval_s", "env_allow", "git_memory_limit_mb", "prlimit_bin",
    "network_guard_file", "network_guard_max_age_s", "min_docker_version"
  ], "runner");

  // SECFIX11 N4: valgfri nedre grense for Docker-daemonens versjon, håndheves ved oppstart (fail-closed). Eieren velger verdien ut fra Dockers egen
  // dokumentasjon/sikkerhetsmeldinger; koden inneholder ingen versjonsfakta (NOT VERIFIED). Plassholderen 0.0.0 fra eksempelkonfigen avvises, som image-plassholderen.
  const minDockerRaw = r["min_docker_version"];
  if (minDockerRaw !== undefined) {
    if (typeof minDockerRaw !== "string" || !/^[0-9]{1,3}\.[0-9]{1,3}(?:\.[0-9]{1,3})?$/.test(minDockerRaw)) throw new ConfigError("config_invalid", "runner.min_docker_version:major.minor[.patch]");
    // SECFIX11-fix1 F5.1 (A-L6): en komponent med ledende null (`00.0.0`, `0.00.0`, `01.2.3`) tolkes som tallet uten null av sammenligningen (00.0.0 = 0.0.0 = ingen nedre grense) og slapp
    // forbi plassholdersjekken under: nektes først, med egen årsak. Deretter er `0.0`/`0.0.0` de eneste null-versjonene som er igjen.
    if (/(?:^|\.)0[0-9]/.test(minDockerRaw)) throw new ConfigError("config_invalid", "runner.min_docker_version:leading_zero");
    if (/^0\.0(?:\.0)?$/.test(minDockerRaw)) throw new ConfigError("config_invalid", "runner.min_docker_version:placeholder_not_replaced");
  }

  const socketGroup = r["socket_group"];
  if (socketGroup !== undefined && !(typeof socketGroup === "string" && (GROUP_NAME.test(socketGroup) || /^[0-9]{1,9}$/.test(socketGroup)))) {
    throw new ConfigError("config_invalid", "runner.socket_group");
  }
  const dockerHost = r["docker_host"];
  if (dockerHost !== undefined && !(typeof dockerHost === "string" && /^unix:\/\/\/[A-Za-z0-9._/-]{1,150}$/.test(dockerHost))) {
    throw new ConfigError("config_invalid", "runner.docker_host");
  }

  const allowedRepos = stringList(r, "allowed_repos", "runner", [], SLUG, 50);
  if (allowedRepos.length === 0) throw new ConfigError("config_invalid", "runner.allowed_repos:empty_means_nothing_allowed");

  const credsRaw = plainObject(r["git_credentials"], "runner.git_credentials");
  /**
   * Hvor git-credentialen for et repo kommer fra, bestemt AV VERTSADMIN per repo (aldri av klienten):
   *  - `file` (standard når `token_file` står): PAT i en fil bare runneren kan lese. Et `git_token` i en forespørsel for repoet nektes.
   *  - `request`: worker sender et kortlevd, repo-scopet token (WP-C3) i HVER klone-/publish-forespørsel; mangler det, nektes forespørselen. Ingen fil.
   * Nøyaktig ÉN kilde per repo: `source: request` sammen med `token_file` er en konfigfeil (tvetydig = nektet, aldri en stille fallback).
   * @type {Record<string, Readonly<{ source: "file", tokenFile: string } | { source: "request" }>>}
   */
  const gitCredentials = {};
  for (const [slug, entry] of Object.entries(credsRaw)) {
    if (!SLUG.test(slug)) throw new ConfigError("config_invalid", "runner.git_credentials:slug_invalid");
    if (!allowedRepos.includes(slug)) throw new ConfigError("config_invalid", `runner.git_credentials.${slug}:not_in_allowed_repos`);
    const path = `runner.git_credentials.${slug}`;
    const e = plainObject(entry, path);
    onlyKeys(e, ["token_file", "source"], path);
    const source = e["source"] === undefined ? "file" : e["source"]; // null/tom streng/andre typer er ugyldige, aldri en stille standard
    if (source !== "file" && source !== "request") throw new ConfigError("config_invalid", `${path}.source:file_or_request`);
    if (source === "request") {
      if (e["token_file"] !== undefined) throw new ConfigError("config_invalid", `${path}:token_file_not_allowed_with_source_request`);
      gitCredentials[slug] = Object.freeze({ source: /** @type {const} */ ("request") });
    } else {
      gitCredentials[slug] = Object.freeze({ source: /** @type {const} */ ("file"), tokenFile: absPathField(e, "token_file", path, undefined) });
    }
  }
  for (const slug of allowedRepos) {
    if (!gitCredentials[slug]) throw new ConfigError("config_invalid", `runner.git_credentials.${slug}:missing_credential_for_allowed_repo`);
  }

  // Allow-listen over env-NAVN en jobb kan få (create og exec). Jobb-env settes i miljøet til den vertsside docker-klienten (`-e NAVN` leser verdien derfra), så et navn
  // klienten eller libc tolker kunne påvirket en prosess med docker-gruppe (= effektivt root). Deny-listen i den delte spesifikasjonen er derfor kun andre lag: standarden er
  // «bare ANTHROPIC_API_KEY», og hvert navn her må i tillegg bestå deny-listen (en admin kan ikke ved en feil åpne for PATH/LD_PRELOAD/DOCKER_*/credentials).
  const envAllow = stringList(r, "env_allow", "runner", DEFAULT_ENV_ALLOW, ENV_NAME, 16);
  for (const name of envAllow) {
    if (name.length > 100 || !isHostRunnerEnvNameAllowed(name)) throw new ConfigError("config_invalid", `runner.env_allow:name_forbidden`);
  }

  const branchPrefix = r["branch_prefix"] ?? "jarvis/";
  if (typeof branchPrefix !== "string" || !PREFIX.test(branchPrefix)) throw new ConfigError("config_invalid", "runner.branch_prefix");

  const publishRaw = r["publish"] === undefined ? {} : plainObject(r["publish"], "runner.publish");
  onlyKeys(publishRaw, ["max_bundle_bytes", "max_commits", "max_files", "deny_paths", "timeout_ms"], "runner.publish");
  const denyPaths = stringList(publishRaw, "deny_paths", "runner.publish", DEFAULT_DENY_PATHS, DENY_PATH, 100);
  for (const entry of denyPaths) {
    // «.» som komponent normaliseres bort og ville blitt en oppføring som ikke treffer noe (en stille no-op som ser ut som en regel): avvises høyt.
    if (entry.startsWith("/") || entry.includes("..") || entry.includes("//") || entry.split("/").includes(".")) throw new ConfigError("config_invalid", "runner.publish.deny_paths:entry_unsafe");
  }

  // A-F3: vertsside git som PARSER agentens pakke (fetch av bundle = index-pack, fsck, rev-list, diff-tree, push) kjøres under `prlimit --as=<byte>`. En delta-bombe (16 kB pakke -> 1,5 GiB) kan
  // ellers ta all vertens minne; med grensen feiler git rent («Out of memory, malloc failed») FØR det allokeres. Grensen må rekke over bundle-taket + arbeidsminne, ellers feiler legitime publish.
  const gitMemoryLimitMb = intField(r, "git_memory_limit_mb", "runner", 256, 65_536, 1_024);
  const maxBundleBytes = intField(publishRaw, "max_bundle_bytes", "runner.publish", 1_024, 512 * 1024 * 1024, 64 * 1024 * 1024);
  if (gitMemoryLimitMb < Math.ceil(maxBundleBytes / (1024 * 1024)) + 256) throw new ConfigError("config_invalid", "runner.git_memory_limit_mb:must_cover_max_bundle_bytes_plus_256_mb");

  const identityRaw = r["git_identity"] === undefined ? {} : plainObject(r["git_identity"], "runner.git_identity");
  onlyKeys(identityRaw, ["name", "email"], "runner.git_identity");
  const identityName = identityRaw["name"] ?? "jarvis-worker";
  const identityEmail = identityRaw["email"] ?? "worker@jarvis.local";
  if (typeof identityName !== "string" || !IDENT.test(identityName) || typeof identityEmail !== "string" || !/^[A-Za-z0-9._+-]{1,64}@[A-Za-z0-9.-]{1,100}$/.test(identityEmail)) {
    throw new ConfigError("config_invalid", "runner.git_identity");
  }

  const policy = {
    image: requireString(r, "image", "runner"),
    network: requireString(r, "network", "runner"),
    egressProxyUrl: requireString(r, "egress_proxy_url", "runner"),
    user: typeof r["user"] === "string" ? r["user"] : "10001:10001",
    memory: typeof r["memory"] === "string" ? r["memory"] : "1g",
    cpus: typeof r["cpus"] === "string" ? r["cpus"] : "1.0",
    pidsLimit: intField(r, "pids_limit", "runner", 16, 32768, 256),
    tmpfsSize: typeof r["tmpfs_size"] === "string" ? r["tmpfs_size"] : "256m",
    pull: /** @type {"never"} */ ("never")
  };
  for (const key of ["user", "memory", "cpus", "tmpfs_size"]) {
    if (r[key] !== undefined && typeof r[key] !== "string") throw new ConfigError("config_invalid", `runner.${key}:string`);
  }
  try {
    validateJobContainerPolicy(policy);
  } catch (error) {
    if (error instanceof JobContainerConfigError) throw new ConfigError("config_invalid", `runner.policy:${error.reason}`);
    throw error;
  }
  // Eksempelkonfigen har en nullet plassholder-image-ID: en uendret kopi skal aldri kunne starte tjenesten (feil lukket, med tydelig årsak).
  if (/(?:^|@)sha256:0{64}$/.test(policy.image)) throw new ConfigError("config_invalid", "runner.image:placeholder_not_replaced");
  // Den vertsside runneren kan ikke fungere med en HTTPS-proxy-URL uten vert-literal: containeren har ingen DNS på det interne nettet.
  const proxyUrl = new URL(policy.egressProxyUrl);
  if (isIP(proxyUrl.hostname.replace(/^\[|\]$/g, "")) === 0) {
    throw new ConfigError("config_invalid", "runner.egress_proxy_url:host_must_be_an_ip_literal");
  }

  const maxExec = intField(r, "max_exec_timeout_ms", "runner", 1_000, 3_600_000, 900_000);
  const defaultExec = intField(r, "default_exec_timeout_ms", "runner", 1_000, 3_600_000, 60_000);
  if (defaultExec > maxExec) throw new ConfigError("config_invalid", "runner.default_exec_timeout_ms:above_max");

  return Object.freeze({
    socketPath: absPathField(r, "socket_path", "runner", "/var/lib/jarvis-job-runner/sock/runner.sock"),
    ...(socketGroup !== undefined ? { socketGroup: /** @type {string} */ (socketGroup) } : {}),
    tokenFile: absPathField(r, "token_file", "runner", undefined),
    baseDir: safeMountPath(absPathField(r, "base_dir", "runner", "/var/lib/jarvis-job-runner/jobs")),
    dockerBin: absPathField(r, "docker_bin", "runner", "/usr/bin/docker"),
    ...(dockerHost !== undefined ? { dockerHost: /** @type {string} */ (dockerHost) } : {}),
    gitBin: absPathField(r, "git_bin", "runner", "/usr/bin/git"),
    prlimitBin: absPathField(r, "prlimit_bin", "runner", "/usr/bin/prlimit"),
    gitMemoryLimitMb,
    policy: Object.freeze(policy),
    maxConcurrentJobs: intField(r, "max_concurrent_jobs", "runner", 1, 16, 2),
    maxJobLifetimeS: intField(r, "max_job_lifetime_s", "runner", 60, 86_400, 3_600),
    defaultExecTimeoutMs: defaultExec,
    maxExecTimeoutMs: maxExec,
    maxOutputBytes: intField(r, "max_output_bytes", "runner", 1_024, 16 * 1024 * 1024, 2 * 1024 * 1024),
    maxBodyBytes: intField(r, "max_body_bytes", "runner", 4_096, 4 * 1024 * 1024, 256 * 1024),
    allowedRepos: Object.freeze(allowedRepos),
    envAllow: Object.freeze(envAllow),
    gitCredentials: Object.freeze(gitCredentials),
    branchPrefix,
    cloneDepth: intField(r, "clone_depth", "runner", 0, 1_000, 50),
    cloneTimeoutMs: intField(r, "clone_timeout_ms", "runner", 10_000, 1_800_000, 300_000),
    publish: Object.freeze({
      maxBundleBytes,
      maxCommits: intField(publishRaw, "max_commits", "runner.publish", 1, 500, 20),
      maxFiles: intField(publishRaw, "max_files", "runner.publish", 1, 20_000, 500),
      denyPaths: Object.freeze(denyPaths),
      timeoutMs: intField(publishRaw, "timeout_ms", "runner.publish", 10_000, 1_800_000, 180_000)
    }),
    gitIdentity: Object.freeze({ name: identityName, email: identityEmail }),
    sweepIntervalS: intField(r, "sweep_interval_s", "runner", 1, 600, 15),
    // SECFIX11 N2: vaktfilen for jobbnettverket. Ingen av disse kan slå kravet AV: filen kreves alltid, bare plassering og maksalder velges.
    networkGuardFile: guardFileField(r, "network_guard_file", "runner"),
    networkGuardMaxAgeS: intField(r, "network_guard_max_age_s", "runner", NETWORK_GUARD_MAX_AGE_FLOOR_S, NETWORK_GUARD_MAX_AGE_CEILING_S, NETWORK_GUARD_MAX_AGE_DEFAULT_S),
    ...(minDockerRaw !== undefined ? { minDockerVersion: /** @type {string} */ (minDockerRaw) } : {})
  });
}

/** IPv4 som uten fortegn 32-bits heltall. @param {string} ip */
function ipv4ToInt(ip) {
  return ip.split(".").reduce((n, octet) => n * 256 + Number(octet), 0);
}

/** Private IPv4-blokker (RFC 1918): jobbnettverket er et privat Docker-nett, aldri et offentlig eller «alle». [nettverk, prefiks] */
const PRIVATE_BLOCKS = /** @type {const} */ ([["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16]]);

/**
 * Klient-CIDR for proxyen = jobbnettverkets subnett. Strengt (B-L7): prefiks 16-32, nettverksadressen (ingen vertbiter satt, ellers nekter Docker subnettet senere) og HELE området innenfor et
 * privat nett (RFC 1918). Tidligere ble `0.0.0.0/8`, `8.0.0.0/8` og `10.0.0.0/8` godtatt selv om kommentaren sa «hele nettet er forbudt»: klientene er jobbnettverket, ikke «noen».
 * @param {string} entry
 */
function parseCidr(entry) {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(entry);
  if (!m || isIP(m[1]) !== 4) throw new ConfigError("config_invalid", "egress_proxy.allowed_client_cidrs:entry_invalid");
  const network = /** @type {string} */ (m[1]);
  const prefix = Number(m[2]);
  if (prefix < 16 || prefix > 32) throw new ConfigError("config_invalid", "egress_proxy.allowed_client_cidrs:prefix_16_32");
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  const first = ipv4ToInt(network);
  if (((first & mask) >>> 0) !== first) throw new ConfigError("config_invalid", "egress_proxy.allowed_client_cidrs:host_bits_set");
  const last = (first | (~mask >>> 0)) >>> 0;
  const insidePrivate = PRIVATE_BLOCKS.some(([block, blockPrefix]) => {
    const blockMask = (0xffffffff << (32 - blockPrefix)) >>> 0;
    const base = ipv4ToInt(block);
    return ((first & blockMask) >>> 0) === base && ((last & blockMask) >>> 0) === base;
  });
  if (!insidePrivate) throw new ConfigError("config_invalid", "egress_proxy.allowed_client_cidrs:must_be_private_network");
  return { network, prefix };
}

/** Validerer og normaliserer egress-proxy-seksjonen. */
function parseEgressProxy(raw) {
  const p = plainObject(raw, "egress_proxy");
  onlyKeys(p, [
    "listen_host", "listen_port", "allow", "allowed_client_cidrs", "max_connections", "max_connections_per_client",
    "idle_timeout_ms", "connect_timeout_ms", "max_tunnel_ms"
  ], "egress_proxy");

  const listenHost = requireString(p, "listen_host", "egress_proxy");
  if (isIP(listenHost) !== 4 || listenHost === "0.0.0.0") {
    // Aldri jokertegn: proxyen skal kun høre på jobbnettverkets gateway-adresse (og loopback i utvikling).
    throw new ConfigError("config_invalid", "egress_proxy.listen_host:must_be_a_specific_ipv4_address");
  }
  const allow = stringList(p, "allow", "egress_proxy", DEFAULT_ALLOW, ALLOW_ENTRY, 100);
  for (const entry of allow) {
    const host = entry.slice(0, entry.lastIndexOf(":"));
    const port = Number(entry.slice(entry.lastIndexOf(":") + 1));
    if (port < 1 || port > 65_535) throw new ConfigError("config_invalid", "egress_proxy.allow:port_range");
    // Kun DNS-NAVN: IP-literaler (også «1.2.3.4») og navn uten bokstav i siste etikett (numerisk TLD) er aldri gyldige vertsnavn.
    if (isIP(host) !== 0 || !/[a-z]/.test(host.slice(host.lastIndexOf(".") + 1))) throw new ConfigError("config_invalid", "egress_proxy.allow:dns_name_required");
  }
  const cidrs = stringList(p, "allowed_client_cidrs", "egress_proxy", [], /^[0-9./]{7,18}$/, 16);
  if (cidrs.length === 0) throw new ConfigError("config_invalid", "egress_proxy.allowed_client_cidrs:required");
  const clientCidrs = cidrs.map(parseCidr);

  return Object.freeze({
    listenHost,
    listenPort: intField(p, "listen_port", "egress_proxy", 1_024, 65_535, 3_128),
    allow: Object.freeze(allow.map((e) => e.toLowerCase())),
    allowedClientCidrs: Object.freeze(clientCidrs),
    maxConnections: intField(p, "max_connections", "egress_proxy", 1, 1_024, 64),
    maxConnectionsPerClient: intField(p, "max_connections_per_client", "egress_proxy", 1, 256, 16),
    idleTimeoutMs: intField(p, "idle_timeout_ms", "egress_proxy", 1_000, 3_600_000, 120_000),
    connectTimeoutMs: intField(p, "connect_timeout_ms", "egress_proxy", 500, 120_000, 10_000),
    maxTunnelMs: intField(p, "max_tunnel_ms", "egress_proxy", 1_000, 86_400_000, 3_600_000)
  });
}

/**
 * WP-SECFIX7: modellreléet for kodejobber (valgfri rot-seksjon `model_relay`, root-eid som resten). ÉN kilde for runner og egress-proxy: satt = jobb-containeren får `ANTHROPIC_BASE_URL` mot reléet, en ekte
 * nøkkel når aldri inn, proxyen videresender de to stiene til `127.0.0.1:upstream_port` og nekter direkte tunnel til leverandøren. Utelatt = alt er som før.
 * @param {unknown} value
 */
function parseModelRelay(value) {
  const relay = plainObject(value, "model_relay");
  onlyKeys(relay, ["upstream_port", "max_body_bytes"], "model_relay");
  return Object.freeze({
    upstreamPort: intField(relay, "upstream_port", "model_relay", 1024, 65_535, 8_790),
    maxBodyBytes: intField(relay, "max_body_bytes", "model_relay", 1_024, 16_777_216, 8_388_608)
  });
}

/**
 * Validerer en allerede parset konfig. `sections` angir hvilke seksjoner som er påkrevd (runner-tjenesten krever `runner`,
 * proxy-tjenesten krever `egress_proxy`); den andre seksjonen valideres også hvis den finnes, men mangler den er det ikke en feil.
 *
 * @param {unknown} raw
 * @param {{ require: Array<"runner" | "egress_proxy"> }} options
 */
export function validateConfig(raw, options) {
  const root = plainObject(raw, "config");
  onlyKeys(root, ["version", "runner", "egress_proxy", "model_relay"], "config");
  if (root["version"] !== 1) throw new ConfigError("config_invalid", "version:must_be_1");
  for (const section of options.require) {
    if (root[section] === undefined) throw new ConfigError("config_invalid", `${section}:section_required`);
  }
  const modelRelay = root["model_relay"] !== undefined ? parseModelRelay(root["model_relay"]) : undefined;
  const egressProxy = root["egress_proxy"] !== undefined ? parseEgressProxy(root["egress_proxy"]) : undefined;
  if (modelRelay !== undefined && egressProxy !== undefined && modelRelay.upstreamPort === egressProxy.listenPort) {
    throw new ConfigError("config_invalid", "model_relay.upstream_port:must_differ_from_listen_port");
  }
  // Seksjonen deles med begge tjenestene: de leser hver sin del, og må aldri kunne være uenige.
  const shared = modelRelay !== undefined ? { modelRelay } : {};
  return Object.freeze({
    ...(root["runner"] !== undefined ? { runner: Object.freeze({ ...parseRunner(root["runner"]), ...shared }) } : {}),
    ...(egressProxy !== undefined ? { egressProxy: Object.freeze({ ...egressProxy, ...shared }) } : {})
  });
}

/**
 * Leser og validerer konfigfilen. Krever (med mindre `allowNonRootOwner`, KUN for tester) at filen er eid av root og ikke
 * skrivbar for gruppe/andre: tjenesten kan ikke endre sin egen policy, og en annen bruker kan ikke gjøre det heller.
 *
 * @param {string} path
 * @param {{ require: Array<"runner" | "egress_proxy">, allowNonRootOwner?: boolean }} options
 */
export async function loadConfigFile(path, options) {
  if (typeof path !== "string" || !isAbsolute(path)) throw new ConfigError("config_path_not_absolute");
  let handle;
  try {
    handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch {
    throw new ConfigError("config_unreadable");
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) throw new ConfigError("config_not_a_regular_file");
    if (st.size > 64 * 1024) throw new ConfigError("config_too_large");
    if ((st.mode & 0o022) !== 0) throw new ConfigError("config_writable_by_group_or_others");
    if (options.allowNonRootOwner !== true && st.uid !== 0) throw new ConfigError("config_must_be_owned_by_root");
    const text = (await handle.readFile({ encoding: "utf8" }));
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ConfigError("config_not_valid_json");
    }
    return validateConfig(parsed, { require: options.require });
  } finally {
    await handle.close();
  }
}
