#!/usr/bin/env node
/**
 * Remediation part 1 - structural containment invariants (JARVIS-001/002/008/009/010/035/042/080/089).
 *
 * This is a STRUCTURAL guard against re-opening the dangerous surfaces: it reads compose files,
 * Dockerfiles and a few entrypoints and fails when a database / vault / browser / API port is
 * published on all interfaces, an image is floating, or an entrypoint wires the full tool mesh,
 * self-modification or the dev routes back in. It does NOT replace behavioural tests - those are the
 * remediation-1 test files under apps/api/test, modules/core/test, modules/model-gateway/test,
 * apps/voice-gateway/test and ops/claude-worker/test.
 *
 *   node ops/security/check-containment.mjs        # exit 0 = clean, 1 = violations (listed)
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const LOOPBACK = /^(127\.0\.0\.1|\[::1\]|localhost)$/;
const IP_PREFIX = /^(\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-fA-F:]+\]):/;

/** Strip comment-only lines and trailing `# comments` (compose/Dockerfile/TS single-line). */
function stripYamlComments(text) {
  return text
    .split("\n")
    .filter((l) => !l.trim().startsWith("#"))
    .map((l) => l.replace(/\s+#\s.*$/, ""));
}

export function parseComposeServices(text) {
  const lines = stripYamlComments(text);
  const servicesIdx = lines.findIndex((l) => /^services:\s*$/.test(l));
  if (servicesIdx === -1) return {};
  const services = {};
  let current;
  for (let i = servicesIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^\S/.test(line) && line.trim() !== "") break; // next top-level key (volumes:, etc.)
    const m = /^ {2}([A-Za-z0-9_.-]+):\s*$/.exec(line);
    if (m) {
      current = m[1];
      services[current] = [];
    } else if (current) {
      services[current].push(line);
    }
  }
  return services;
}

/** Published-port entries for one service block: [{raw, ip}] (ip undefined = all interfaces). */
export function publishedPorts(blockLines) {
  const entries = [];
  const portsIdx = blockLines.findIndex((l) => /^ {4}ports:\s*$/.test(l));
  if (portsIdx === -1) return entries;
  let item;
  const flush = () => {
    if (!item) return;
    if (item.long) {
      const hostIp = /host_ip:\s*["']?([^"'\s]+)["']?/.exec(item.text)?.[1];
      entries.push({ raw: item.text.replace(/\s+/g, " ").trim(), ip: hostIp });
    } else {
      const value = item.text.replace(/^["']|["']$/g, "");
      entries.push({ raw: value, ip: IP_PREFIX.exec(value)?.[1] });
    }
    item = undefined;
  };
  for (let i = portsIdx + 1; i < blockLines.length; i++) {
    const line = blockLines[i];
    if (/^ {4}\S/.test(line) || (line.trim() !== "" && !/^ {6}/.test(line))) break;
    const m = /^ {6}-\s*(.*)$/.exec(line);
    if (m) {
      flush();
      const body = m[1].trim();
      item = { long: /^[A-Za-z_]+:\s/.test(body) || /^[A-Za-z_]+:$/.test(body), text: body };
    } else if (item && line.trim() !== "") {
      item.long = true;
      item.text += ` ${line.trim()}`;
    }
  }
  flush();
  return entries;
}

function pinned(imageRef) {
  return /@sha256:[0-9a-f]{64}$/.test(imageRef.trim());
}

/** Navn i `cap_add` (flow-liste `[A, B]` eller blokkliste `- A`), uten anførselstegn. */
function capAddNames(block) {
  const names = [];
  for (let i = 0; i < block.length; i++) {
    const m = /^\s{4}cap_add:\s*(.*)$/.exec(block[i] ?? "");
    if (!m) continue;
    const inline = (m[1] ?? "").replace(/#.*$/, "");
    for (const t of inline.match(/[A-Za-z_]+/g) ?? []) names.push(t.toUpperCase());
    for (let j = i + 1; j < block.length && /^\s{6}-\s*/.test(block[j] ?? ""); j++) {
      for (const t of (block[j] ?? "").replace(/#.*$/, "").match(/[A-Za-z_]+/g) ?? []) names.push(t.toUpperCase());
    }
  }
  return names;
}

export function checkCompose(text, label = "docker-compose.yml") {
  const violations = [];
  const services = parseComposeServices(text);
  for (const [name, block] of Object.entries(services)) {
    for (const p of publishedPorts(block)) {
      if (!p.ip || !LOOPBACK.test(p.ip)) {
        violations.push(`${label}: service '${name}' publishes '${p.raw}' on ${p.ip ?? "ALL interfaces"} - bind to 127.0.0.1 or remove host publishing`);
      }
    }
    const body = block.join("\n");
    if (/^\s{4}network_mode:\s*["']?host/m.test(body)) violations.push(`${label}: service '${name}' uses network_mode: host`);
    if (/^\s{4}privileged:\s*true/m.test(body)) violations.push(`${label}: service '${name}' is privileged`);
    if (/docker\.sock/.test(body)) violations.push(`${label}: service '${name}' mounts the Docker socket`);
    // Del 2 (JARVIS-009/010): ingen tjeneste får hele .env-settet; capabilities legges aldri til; ingen sandbox-av.
    if (/^\s{4}env_file:/m.test(body)) violations.push(`${label}: service '${name}' uses env_file (whole .env set) - list per-service variables explicitly`);
    // D-365: eneste tillatte unntak er `SYS_CHROOT` på browser-gateway (Chromium-sandboxens chroot under `cap_drop: ALL`).
    if (/^\s{4}cap_add:/m.test(body)) {
      const added = capAddNames(block);
      const allowed = name === "browser-gateway" && added.length === 1 && added[0] === "SYS_CHROOT";
      if (!allowed) violations.push(`${label}: service '${name}' adds Linux capabilities (cap_add: ${added.join(",") || "?"}) - only SYS_CHROOT on browser-gateway is allowed (D-365)`);
    }
    if (/seccomp[=:]\s*unconfined/.test(body) || /apparmor[=:]\s*unconfined/.test(body)) violations.push(`${label}: service '${name}' disables seccomp/apparmor (unconfined)`);
    if (/^\s{4}user:\s*["']?(root|0)\b/m.test(body)) violations.push(`${label}: service '${name}' runs as root`);
    const image = /^\s{4}image:\s*(\S+)/m.exec(body)?.[1];
    if (image && !pinned(image)) violations.push(`${label}: service '${name}' image '${image}' is not pinned to a @sha256 digest`);
    if (/JARVIS_VOICE_DEBUG_DUMP_DIR/.test(body)) violations.push(`${label}: service '${name}' forwards JARVIS_VOICE_DEBUG_DUMP_DIR (raw audio dump must not be wired in compose)`);
  }
  // Del 2: Node-/Chromium-tjenestene skal være herdet (cap_drop ALL + no-new-privileges + read-only rootfs).
  for (const name of ["api", "worker", "migrate", "voice-gateway", "browser-gateway"]) {
    const block = services[name];
    if (!block) continue;
    const body = block.join("\n");
    const hardened = /<<:\s*\*hardening/.test(body);
    if (!hardened && !/cap_drop:\s*\[\s*["']?ALL/.test(body)) violations.push(`${label}: service '${name}' must drop all capabilities (cap_drop: [ALL] / <<: *hardening)`);
    if (!hardened && !/no-new-privileges:true/.test(body)) violations.push(`${label}: service '${name}' must set no-new-privileges`);
    if (!hardened && !/^\s{4}read_only:\s*true/m.test(body)) violations.push(`${label}: service '${name}' must have a read-only root filesystem`);
  }
  // Del 2: Chromium-tjenesten er aldri på `core`-nettverket (ville gitt vei til DB/vault) og har kun egen seccomp-profil.
  const browser = services["browser-gateway"];
  if (browser) {
    const body = browser.join("\n");
    if (!/^\s{4}networks:\s*\[\s*browser\s*\]/m.test(body)) violations.push(`${label}: service 'browser-gateway' must be attached ONLY to the 'browser' network`);
  }
  // Del 2: hemmeligheter som kun hører hjemme hos vault/DB-bootstrap må ikke lekke inn i app-/worker-/browser-/voice-tjenester.
  const VAULT_ONLY = ["INFISICAL_ENCRYPTION_KEY", "INFISICAL_AUTH_SECRET", "JARVIS_DB_ADMIN_PASSWORD", "INFISICAL_DB_PASSWORD", "LANGFUSE_DB_PASSWORD", "NEXTAUTH_SECRET"];
  for (const name of ["api", "worker", "voice-gateway", "browser-gateway"]) {
    const body = (services[name] ?? []).join("\n");
    for (const key of VAULT_ONLY) {
      if (new RegExp(`\\b${key}\\b`).test(body)) violations.push(`${label}: service '${name}' receives ${key} (vault/DB-admin secret must not reach this service)`);
    }
  }
  // services that must never publish a host port at all
  for (const name of ["browser-gateway", "infisical-redis", "db-bootstrap", "migrate", "worker"]) {
    if (services[name] && publishedPorts(services[name]).length > 0) {
      violations.push(`${label}: service '${name}' must not publish any host port`);
    }
  }
  return violations;
}

/**
 * WP-OPS2b (B5): kun baseimage-regelen (hver `FROM` mot en ekstern image er pinnet på @sha256). Brukes alene for Dockerfilene under `ops/`
 * (`opsDockerfiles`), der en engangs-container uten USER er et dokumentert valg; `checkDockerfile` legger USER-regelen til for `infra/local`.
 */
export function checkDockerfilePins(text, label) {
  const violations = [];
  const stages = new Set();
  for (const line of stripYamlComments(text)) {
    const m = /^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/i.exec(line.trim());
    if (!m) continue;
    const ref = m[1];
    if (ref !== "scratch" && !stages.has(ref) && !pinned(ref)) violations.push(`${label}: FROM ${ref} is not pinned to a @sha256 digest`);
    if (m[2]) stages.add(m[2]);
  }
  return violations;
}

export function checkDockerfile(text, label) {
  const violations = checkDockerfilePins(text, label);
  // Del 2: den SISTE (kjørende) stage skal ha en ikke-root USER.
  const users = stripYamlComments(text).filter((l) => /^USER\s+/i.test(l.trim())).map((l) => l.trim().split(/\s+/)[1]);
  const last = users[users.length - 1];
  if (!last || last === "root" || last === "0" || last.startsWith("0:")) {
    violations.push(`${label}: final stage must set a non-root USER (found ${last ?? "none"})`);
  }
  return violations;
}

/** Linjen uten kommentarer i BEGYNNELSEN: kode etter at en blokkommentar er lukket beholdes (ellers kunne en kommentar foran koden skjule den). En ulukket blokkommentar og en `//`-linje gir tom linje. */
const withoutLeadingComments = (line) => {
  let t = line.trim();
  while (t.startsWith("/*") || t.startsWith("*")) {
    const end = t.indexOf("*/");
    if (end === -1) return "";
    t = t.slice(end + 2).trimStart();
  }
  return t.startsWith("//") ? "" : t;
};
const codeOnly = (text) => text.split("\n").map(withoutLeadingComments).join("\n");

/** The balanced-parenthesis text of the first call starting at `needle` (e.g. "executiveHandler("). */
export function extractCall(src, needle) {
  const start = src.indexOf(needle);
  if (start === -1) return "";
  let depth = 0;
  for (let i = start + needle.length - 1; i < src.length; i++) {
    if (src[i] === "(") depth++;
    else if (src[i] === ")" && --depth === 0) return src.slice(start, i + 1);
  }
  return src.slice(start);
}

export function checkEntrypoints(files) {
  const violations = [];
  for (const label of ["apps/api/src/main.ts", "apps/api/src/worker-main.ts"]) {
    const src = codeOnly(files[label] ?? "");
    for (const forbidden of ["allMeshTools(", "fullMeshTools", "SPECIALIST_DELEGATION_TOOLS", "createSpecialistDelegationExecutor", "SelfModificationService", "selfModificationToolDefinitions", "sweepPendingRequests", "sweepPendingJobs", "sweepApprovedRequests"]) {
      if (src.includes(forbidden)) violations.push(`${label}: references '${forbidden}' (full tool mesh / delegation / self-modification must stay out of the active surface)`);
    }
    if (!src.includes("resolveModelToolSurface(")) violations.push(`${label}: does not build the model tool surface via resolveModelToolSurface()`);
  }
  const main = codeOnly(files["apps/api/src/main.ts"] ?? "");
  if (/enableDevRoutes/.test(main)) violations.push("apps/api/src/main.ts: sets enableDevRoutes (dev routes must be test-only)");
  const server = codeOnly(files["apps/api/src/server.ts"] ?? "");
  for (const route of ["/worker/tick", "/tools/critical-demo"]) {
    const line = server.split("\n").find((l) => l.includes(`url.pathname === "${route}"`));
    if (!line) continue;
    if (!line.includes("deps.enableDevRoutes === true")) violations.push(`apps/api/src/server.ts: route ${route} is not gated by enableDevRoutes`);
  }
  const exec = codeOnly(files["apps/api/src/executive.ts"] ?? "");
  if (/sandbox\.(create|exec)|opts\.sandbox/.test(exec)) violations.push("apps/api/src/executive.ts: the executive command/sandbox branch is back");
  const wm = codeOnly(files["apps/api/src/worker-main.ts"] ?? "");
  if (/sandbox\s*:/.test(extractCall(wm, "executiveHandler("))) violations.push("apps/api/src/worker-main.ts: passes a sandbox to executiveHandler");
  return violations;
}

/**
 * WP-EV8 del a (HF2 §15, D-397): utgivelsesregisteret skrives KUN av eierens CLI. Skriveren (`release-writer`) importeres bare av `release-cli.ts`, CLI-logikken bare av prosess-inngangen `release-main.ts`, og
 * api-/worker-prosessen (main, worker-main, server) kan verken navngi skriving eller en utrullingsutfører (`ops/release/`). Testfiler er unntatt (de må kunne prøve skriveren). Kun skjerpe, aldri en ny unntaksvei.
 */
export const RELEASE_WRITER_IMPORTERS = ["apps/api/src/release-cli.ts"];
export const RELEASE_CLI_IMPORTERS = ["apps/api/src/release-main.ts"];
const RELEASE_SOURCE = /^(?:apps|modules|packages|ops)\/.*\.[cm]?[jt]sx?$/;
const TEST_PATH = /(?:^|\/)test\/|\.test\.[cm]?[jt]sx?$/;
const importOf = (name) => new RegExp(`(?:\\bfrom\\s*|\\bimport\\s*\\(?\\s*|\\brequire\\(\\s*)["'\`][^"'\`]*\\b${name}(?:\\.[cm]?[jt]s)?["'\`]`);
const RELEASE_FORBIDDEN_IN_PROCESSES = ["release-writer", "release-cli", "release-main", "ops/release", "runReleaseCli", "writeAdvance", "writePlan", "writeRefusedPlan", "writeDeploy", "writeRollback", "writeManifest", "writeAbandon"];

/**
 * WP-EV8 del b: utføreren (`ops/release/`) startes KUN av eieren for hånd på verten. Ingen kode, compose-fil, workflow, cron-/systemd-fil eller rotfil utenfor mappen kan navngi den - dermed kan verken
 * api, worker eller en planlagt jobb starte en utrulling. Unntatt: selve mappen, dokumentasjon (`docs/`, `.md`), programindeksen (`config/program/`), tester og denne vakten. Kun skjerpe.
 */
const EXECUTOR_REFERENCE = /ops[\\/]+release\b|release-exec|(?:\.{1,2}[\\/])+release[\\/]lib[\\/]|release[\\/]+lib[\\/]+(?:compose-guard|docker|engine|exec|git|migration-scan|register|state)\.mjs/;
const EXECUTOR_EXEMPT = /^(?:ops\/release\/|config\/program\/|ops\/security\/check-containment\.mjs$)|\.mdx?$/;
/** Stier satt sammen av biter (`"ops/" + "release"`, `join(root, "ops", "release")`) leses også som én sti. Mønstrene prøves på BÅDE råteksten og den sammensatte: kun skjerping. */
const joinPieces = (text) => text.replace(/["'`]\s*\+\s*["'`]/g, "").replace(/["'`]\s*,\s*["'`]/g, "/");
const asWritten = (text) => [text, joinPieces(text)];
const HASH_COMMENT_FILE = /\.(?:sh|bash|ps1|ya?ml|service|timer|cron|conf|toml|ini|env)$|(?:^|\/)(?:[^/]*[.])?(?:Dockerfile|Containerfile|crontab)$/i;
const stripHashComments = (text) => text.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");

export function checkReleasePlane(files) {
  const violations = [];
  const writer = importOf("release-writer");
  const cli = importOf("release-cli");
  for (const [label, raw] of Object.entries(files)) {
    if (!RELEASE_SOURCE.test(label) || TEST_PATH.test(label)) continue;
    const sources = asWritten(codeOnly(raw));
    if (!RELEASE_WRITER_IMPORTERS.includes(label) && sources.some((src) => writer.test(src))) violations.push(`${label}: imports the release register writer (only ${RELEASE_WRITER_IMPORTERS[0]} may)`);
    if (!RELEASE_CLI_IMPORTERS.includes(label) && sources.some((src) => cli.test(src))) violations.push(`${label}: imports the release CLI (only ${RELEASE_CLI_IMPORTERS[0]} may)`);
  }
  for (const label of ["apps/api/src/main.ts", "apps/api/src/worker-main.ts", "apps/api/src/server.ts"]) {
    const sources = asWritten(codeOnly(files[label] ?? ""));
    for (const forbidden of RELEASE_FORBIDDEN_IN_PROCESSES) {
      if (sources.some((src) => src.includes(forbidden))) violations.push(`${label}: references '${forbidden}' (release writing/execution stays out of the api and worker processes)`);
    }
  }
  for (const [label, raw] of Object.entries(files)) {
    if (EXECUTOR_EXEMPT.test(label) || TEST_PATH.test(label)) continue;
    const sources = asWritten(HASH_COMMENT_FILE.test(label) ? stripHashComments(raw) : codeOnly(raw));
    if (sources.some((src) => EXECUTOR_REFERENCE.test(src))) violations.push(`${label}: references the release executor (ops/release is run by the owner by hand, never wired into code, compose, workflows or scheduled jobs)`);
  }
  return violations;
}

export function checkEnvExample(text) {
  const violations = [];
  for (const line of text.split("\n")) {
    if (/^\s*JARVIS_VOICE_DEBUG_DUMP_DIR\s*=\s*\S+/.test(line)) violations.push(".env.example: sets JARVIS_VOICE_DEBUG_DUMP_DIR to a value");
    if (/^\s*JARVIS_VOICE_DEBUG_DUMP_CONSENT\s*=\s*\S+/.test(line)) violations.push(".env.example: sets JARVIS_VOICE_DEBUG_DUMP_CONSENT to a value");
  }
  return violations;
}

/** SYS1a: den ene preloaden i repoet (`node --import`, kun i de spawnede testprosessene). Containment kjenner filen og at den bærer sin test-only-merknad. */
export const SYSTEM_PRELOAD_FILE = "modules/system/src/preload/sys-preload.mjs";
/**
 * The files that MAY name the harness because they define or exercise this very rule (the preload itself, this guard and its test, which plant
 * references on purpose). Exact paths only: a new file that names the harness anywhere else on the surface is a violation.
 */
export const HARNESS_AWARE_FILES = [SYSTEM_PRELOAD_FILE, "ops/security/check-containment.mjs", "ops/security/test/check-containment.test.mjs"];
/**
 * Root/program configuration that MAY name the harness package by path (lint override, vitest include/exclude of its tests, the program-index
 * component for the harness) without wiring it into anything, and the repo-wide source guards and fixtures that pin the harness's exact
 * exemptions (each is a test or a test fixture and must name the harness path to classify it): the structure guard
 * (`wpmc13a-structure-guard`: three exact hits, compared as an equal list so any new entry fails), the fake-export baseline (`d396`: the one
 * `FakeWorld`), the key-material surfaces (`wpmc4a-fix1-surfaces`: role `HARNESS` for `owner-device.ts`, which calls no key primitive), the
 * secret-sink baseline (`secret-sink-baseline.json`: the write sites of `system-db.ts`), the runtime-dependency guard (`d423`: the two
 * pinned test-only imports, and that the harness package is private with no dependents) and the MC8b cache-register scanner with its test
 * (`mc8b-cache-scan.ts`: the pinned, exact list `TEST_ONLY_PACKAGES` of test-only packages whose sources the scan does not count as production
 * code; `mc8b-cache-register.test.ts`: the test that locks that list) and the device-challenge caller guard (`secfix2-client-guard`: its exact
 * list of files that may call the challenge endpoint names the harness's device helper, which signs through the shared proof function and is
 * covered by the same no-raw-signing scan) and the expert-registry import-graph guard (`importgraph.test.ts`: its exact, pinned list of the
 * two computed loads in the harness names the two harness files; the guard fails on a third) and the Drive source guard
 * (`wpauth2b-fix3-drive-shared-drives.test.ts`: its exact, pinned exception list names the harness's in-memory Google fake, which never calls
 * Google). Exact paths; these files are still checked for a NODE_OPTIONS preload.
 */
export const HARNESS_CONFIG_FILES = [
  "eslint.config.mjs",
  "vitest.config.ts",
  "vitest.system.config.ts",
  "config/program/components/sys.flows.json",
  "modules/core/test/wpmc13a-structure-guard.test.ts",
  "modules/core/test/d396-fake-export-guard.test.ts",
  "modules/core/test/wpmc4a-fix1-surfaces.test.ts",
  "modules/core/test/fixtures/secret-sink-baseline.json",
  "packages/contracts/test/d423-runtime-deps-guard.test.ts",
  "modules/core/test/support/mc8b-cache-scan.ts",
  "modules/core/test/mc8b-cache-register.test.ts",
  "apps/api/test/secfix2-client-guard.test.ts",
  "modules/expert-registry/test/importgraph.test.ts",
  "modules/tool-gateway/test/wpauth2b-fix3-drive-shared-drives.test.ts"
];
/** The harness is named by its preload, its package, its directory, or a relative sibling path from another package (`../../system/src/...`). */
const HARNESS_REFERENCE = /sys-preload|@jarvis\/system|modules\/system(?![\w-])|(?<![\w.-])(?:\.\.\/)+system\/(?:src|test)\//;
/**
 * A node preload (`--import`, `--require`, `-r`, `--loader`, `--experimental-loader`) inside a NODE_OPTIONS value. The value ends at a newline or a
 * shell separator, so `NODE_OPTIONS=--max-old-space-size=2048 && rm -r x` is not a preload.
 */
const NODE_PRELOAD_FLAG = /NODE_OPTIONS[^\n;&|]*?(?:--(?:import|require|loader|experimental-loader)(?![\w-])|(?<![\w-])-r(?=\s))/;

/**
 * Joins continuation lines before matching, so a flag moved to the next line does not hide it: a backslash-newline (Dockerfile, shell) and, in
 * YAML, an indented line that is neither a key, a list item nor a comment (folded `>`/`>-` values and wrapped quoted scalars).
 */
export function joinContinuations(label, text) {
  const joined = text.replace(/\\\r?\n[ \t]*/g, " ");
  if (!/\.ya?ml$/i.test(label)) return joined;
  const out = [];
  for (const line of joined.split(/\r?\n/)) {
    const previous = out.length > 0 ? out[out.length - 1] : "";
    const continuation = previous.trim() !== "" && /^\s+\S/.test(line) && !/^\s*(?:#|-(?:\s|$))/.test(line) && !/^\s*["']?[\w./-]+["']?\s*:(?:\s|$)/.test(line);
    if (continuation) out[out.length - 1] = `${previous} ${line.trim()}`;
    else out.push(line);
  }
  return out.join("\n");
}

/**
 * Systemharnessen (`modules/system`) og preloaden er KUN testmiljø. `files` = produksjonsflaten (label -> tekst): compose, Dockerfiler, appenes
 * startskript og produksjonskildene. Ingen av dem refererer harnessen/preloaden eller laster en preload via NODE_OPTIONS; preloaden selv må finnes og bære merknaden.
 * Teksten matches etter at fortsettelseslinjer er slått sammen (`joinContinuations`).
 */
export function checkSystemHarness(files) {
  const violations = [];
  for (const [label, raw] of Object.entries(files)) {
    if (HARNESS_AWARE_FILES.includes(label)) continue;
    const text = joinContinuations(label, raw);
    if (!HARNESS_CONFIG_FILES.includes(label) && HARNESS_REFERENCE.test(text)) {
      violations.push(`${label}: references the SYS1a system harness/preload (test-only - it must never be wired into compose, Dockerfiles, start scripts or production sources)`);
    }
    if (NODE_PRELOAD_FLAG.test(text)) {
      violations.push(`${label}: loads a node preload via NODE_OPTIONS (--import/--require/-r/--loader) - the only preload in the repo is the test-only SYS1a preload, passed on the command line of spawned test processes only`);
    }
  }
  const preload = files[SYSTEM_PRELOAD_FILE];
  if (!preload) violations.push(`${SYSTEM_PRELOAD_FILE}: missing (containment must know the test-only SYS1a preload)`);
  else if (!/never wired into compose, Dockerfiles or any start script/.test(preload)) {
    violations.push(`${SYSTEM_PRELOAD_FILE}: lost its test-only header (it must state that it is never wired into compose, Dockerfiles or any start script)`);
  }
  return violations;
}

/** Build output and caches only: nothing hand-written lives here. */
const SURFACE_SKIP_DIRS = new Set(["node_modules", "dist", ".next", ".turbo", ".git", ".pnpm-store", "coverage"]);
/**
 * The whole exempt list (repo-relative directory prefixes): the documentation (it describes the harness by name), the harness package itself, and
 * nested worktree checkouts (a second copy of the repo, not part of this tree). Everything else is scanned: a new directory, root file or file type
 * is on the surface from the day it is added, with no list to remember to extend.
 */
const SURFACE_EXEMPT_PREFIXES = ["docs/", "modules/system/", ".claude/worktrees/"];
/** Binary assets and lockfiles: no text a start command or preload flag can hide in. */
const BINARY_FILE = /\.(?:png|jpe?g|gif|ico|webp|woff2?|ttf|otf|eot|pdf|zip|gz|tgz|tar|bin|wasm|mp3|mp4|wav)$/i;
const LOCKFILE = /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/;

const isTextFile = (rel) => !BINARY_FILE.test(rel) && !LOCKFILE.test(rel);

function collectFiles(repoRoot, out, dir) {
  const abs = dir === "" ? repoRoot : join(repoRoot, dir);
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    if (SURFACE_SKIP_DIRS.has(entry.name)) continue;
    const rel = dir === "" ? entry.name : `${dir}/${entry.name}`;
    if (SURFACE_EXEMPT_PREFIXES.some((prefix) => `${rel}/`.startsWith(prefix))) continue;
    if (entry.isDirectory()) collectFiles(repoRoot, out, rel);
    else if (entry.isFile() && isTextFile(rel)) out[rel] = readFileSync(join(repoRoot, rel), "utf8");
  }
}

/**
 * The production surface the harness must never be wired into (label -> text): EVERY text file in the tree except the short exempt list above
 * (`docs/`, `modules/system/`, nested worktrees, build output, binaries, lockfiles). That covers per-package Dockerfiles and root files, `.npmrc`,
 * `.devcontainer/`, `.husky/`, `docker/`, `deploy/`, `tools/`, `config/`, and the md/py/toml/ini files under `ops/`. The preload file itself is
 * read separately so the rule can require its header.
 */
export function harnessSurface(repoRoot) {
  const out = {};
  collectFiles(repoRoot, out, "");
  if (existsSync(join(repoRoot, SYSTEM_PRELOAD_FILE))) out[SYSTEM_PRELOAD_FILE] = readFileSync(join(repoRoot, SYSTEM_PRELOAD_FILE), "utf8");
  return out;
}

/**
 * WP-OPS2b (B5): alle Dockerfiler under `ops/` (`Dockerfile`/`Containerfile` med eller uten `.*`, og `*.Dockerfile`/`*.containerfile`; rekursivt, repo-relative stier, sortert). I dag kun `ops/backup/age.Dockerfile`; en ny engangs-image under `ops/` er på flaten fra første dag.
 * Flaten under `infra/local` har sin egen, strengere regel (`checkDockerfile`: pin + USER).
 */
export function opsDockerfiles(repoRoot) {
  const found = [];
  const walk = (dir) => {
    const abs = join(repoRoot, dir);
    if (!existsSync(abs)) return;
    for (const entry of readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (SURFACE_SKIP_DIRS.has(entry.name)) continue;
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if ((entry.isFile() || entry.isSymbolicLink()) && /^(?:Docker|Container)file(?:\..+)?$|\.(?:[Dd]ocker|[Cc]ontainer)file$/.test(entry.name)) found.push(rel);
    }
  };
  walk("ops");
  return found;
}

export function checkScratchImageMatchesCompose(composeText, scriptText) {
  const compose = /image:\s*(pgvector\/pgvector:\S+)/.exec(composeText)?.[1];
  const script = /^IMAGE="([^"]+)"/m.exec(scriptText)?.[1];
  if (!compose || !script) return ["ops/backup/nas-restore-verify.sh: could not compare the scratch image with the compose pgvector image"];
  return compose === script ? [] : [`ops/backup/nas-restore-verify.sh: scratch image '${script}' differs from compose pgvector image '${compose}'`];
}

export function runChecks(repoRoot) {
  const read = (rel) => (existsSync(join(repoRoot, rel)) ? readFileSync(join(repoRoot, rel), "utf8") : "");
  const violations = [];
  const compose = read("infra/local/docker-compose.yml");
  if (!compose) violations.push("infra/local/docker-compose.yml: missing");
  violations.push(...checkCompose(compose, "infra/local/docker-compose.yml"));
  const dockerDir = join(repoRoot, "infra/local");
  if (existsSync(dockerDir)) {
    for (const f of readdirSync(dockerDir).filter((n) => n.endsWith(".Dockerfile"))) {
      violations.push(...checkDockerfile(read(`infra/local/${f}`), `infra/local/${f}`));
    }
  }
  for (const rel of opsDockerfiles(repoRoot)) violations.push(...checkDockerfilePins(read(rel), rel));
  const files = Object.fromEntries(
    ["apps/api/src/main.ts", "apps/api/src/worker-main.ts", "apps/api/src/server.ts", "apps/api/src/executive.ts"].map((p) => [p, read(p)])
  );
  violations.push(...checkEntrypoints(files));
  violations.push(...checkEnvExample(read(".env.example")));
  violations.push(...checkScratchImageMatchesCompose(compose, read("ops/backup/nas-restore-verify.sh")));
  const surface = harnessSurface(repoRoot);
  violations.push(...checkSystemHarness(surface));
  violations.push(...checkReleasePlane(surface));
  return violations;
}

const here = dirname(fileURLToPath(import.meta.url));
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const root = resolve(here, "..", "..");
  const violations = runChecks(root);
  if (violations.length > 0) {
    console.error(`containment invariants VIOLATED (${violations.length}):\n- ${violations.join("\n- ")}`);
    process.exitCode = 1;
  } else {
    console.log(`containment invariants hold (${relative(process.cwd(), root) || "."})`);
  }
}
