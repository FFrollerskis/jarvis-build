#!/usr/bin/env node
/* global AbortController */
import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createDocker, DockerError } from "./lib/docker.mjs";
import { createEngine, EXIT, Refusal } from "./lib/engine.mjs";
import { createGit, GitError } from "./lib/git.mjs";
import { createRegister } from "./lib/register.mjs";
import { assertOutside, createState, StateError } from "./lib/state.mjs";

/**
 * WP-EV8 del b (HF2 §15): eierens utfører for utgivelser på ÉN vert (Windows og Linux). Kjøres KUN av eieren selv i en terminal på verten - aldri av api, worker, CI eller en planlagt jobb, og aldri i en container.
 * Alt er TØRRKJØRING uten `--apply --confirm <tenant_id>`.
 *
 *   node ops/release/release-exec.mjs status
 *   node ops/release/release-exec.mjs baseline [--manual-baseline] [--apply --confirm <tenant_id>]
 *   node ops/release/release-exec.mjs deploy --release <id> --stage canary|full [--with-migrations] [--apply --confirm <tenant_id>]
 *   node ops/release/release-exec.mjs rollback [--release <id>] [--reason <årsak>] [--apply --confirm <tenant_id>]
 *   node ops/release/release-exec.mjs discard-pending --release <id> [--apply --confirm <tenant_id>]   (kun når registeret ikke kjenner utgivelsen)
 *
 * Kjøres fra en egen, gjennomgått utsjekk med --repo <utsjekken med kandidaten>: `deploy` nektes (`tool_in_candidate_checkout`) når verktøyet ligger i utsjekken det vurderer.
 * Felles valg: --repo <mappe> --env-file <fil> --compose-file <fil> (kan gjentas) --state-dir <mappe> --health-timeout <sek> --settle <sek> --poll-ms <ms>
 * Miljø: JARVIS_ENV_FILE, JARVIS_COMPOSE_FILE, JARVIS_RELEASE_STATE_DIR. Se docs/runbooks/WPEV8_RELEASE_PLANE.md.
 * Exit: 0 ok · 1 utført, men ikke registrert · 2 bruksfeil · 3 avvist (eller intern feil), ingenting byttet · 4 rollback feilet, eller intern feil etter bytte · 5 utrulling feilet og er rullet tilbake.
 */
class UsageError extends Error {}

const USAGE = "bruk: release-exec <status|baseline|deploy|rollback|discard-pending> [--release <id>] [--stage canary|full] [--reason <årsak>] [--apply --confirm <tenant_id>] (se toppen av ops/release/release-exec.mjs)";
const COMMON = ["repo", "env-file", "compose-file", "state-dir", "health-timeout", "settle", "poll-ms"];
const SPECS = Object.freeze({
  status: { flags: [], switches: [], required: [] },
  baseline: { flags: ["confirm"], switches: ["apply", "manual-baseline"], required: [] },
  deploy: { flags: ["release", "stage", "confirm"], switches: ["apply", "with-migrations"], required: ["release", "stage"] },
  rollback: { flags: ["release", "reason", "confirm"], switches: ["apply"], required: [] },
  "discard-pending": { flags: ["release", "confirm"], switches: ["apply"], required: ["release"] }
});
const RELEASE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CONTAINER_MARKERS = ["/.dockerenv", "/run/.containerenv"];
/** Registerets lukkede liste (`ROLLBACK_REASONS` i release-register.ts; en test sammenligner dem). Ukjent årsak stoppes FØR noe byttes tilbake. */
export const ROLLBACK_REASONS = Object.freeze(["eval_regression", "error_spike", "latency_breach", "cost_spike", "data_quality_breach", "security_alarm", "health_check_failed", "owner_decision"]);

export function parseArgs(argv) {
  const command = argv[0] ?? "";
  if (!Object.hasOwn(SPECS, command)) throw new UsageError("ukjent kommando");
  const spec = SPECS[command];
  const flags = new Map();
  const switches = new Set();
  const composeFiles = [];
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) throw new UsageError("uventet argument uten flagg");
    const name = token.slice(2);
    if (spec.switches.includes(name)) {
      switches.add(name);
    } else if (spec.flags.includes(name) || COMMON.includes(name)) {
      const value = argv[++i];
      if (value === undefined || value.startsWith("--")) throw new UsageError(`flagget --${name} mangler en verdi`);
      if (name === "compose-file") composeFiles.push(value);
      else if (flags.has(name)) throw new UsageError(`flagget --${name} er oppgitt flere ganger`);
      else flags.set(name, value);
    } else {
      throw new UsageError(`ukjent flagg for ${command}`);
    }
  }
  for (const name of spec.required) if (!flags.has(name)) throw new UsageError(`mangler --${name}`);
  const release = flags.get("release");
  if (release !== undefined && !RELEASE_ID.test(release)) throw new UsageError("--release må være en utgivelses-id (uuid)");
  const stage = flags.get("stage");
  if (stage !== undefined && stage !== "canary" && stage !== "full") throw new UsageError("--stage må være canary eller full");
  const reason = flags.get("reason");
  if (reason !== undefined && !ROLLBACK_REASONS.includes(reason)) throw new UsageError(`--reason må være en av ${ROLLBACK_REASONS.join(", ")}`);
  const confirm = flags.get("confirm");
  if (confirm !== undefined && !/^[A-Za-z0-9_.-]{1,100}$/.test(confirm)) throw new UsageError("--confirm må være tenant-id-en");
  if (switches.has("apply") && confirm === undefined) throw new UsageError("--apply krever --confirm <tenant_id>");
  return { command, flags, switches, composeFiles };
}

const number = (value, fallback, { min, max }, name) => {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) throw new UsageError(`--${name} må være mellom ${min} og ${max}`);
  return parsed;
};

/** Sant når `dir` ligger i (eller er) utsjekken `repoRoot`, uansett symlenker. */
function insideRepo(repoRoot, dir) {
  const rel = relative(realpathSync(repoRoot), existsSync(dir) ? realpathSync(dir) : resolve(dir));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Compose-filene som repo-relative stier (de hentes fra commitene, så de må ligge i repoet). */
function composeRelative(repoRoot, files) {
  return files.map((file) => {
    const absolute = resolve(repoRoot, file);
    const real = existsSync(absolute) ? realpathSync(absolute) : absolute;
    const rel = relative(realpathSync(repoRoot), real);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw new UsageError("compose-filene må ligge i repoet");
    if (!existsSync(absolute)) throw new UsageError(`finner ikke compose-filen ${file}`);
    return rel.split(sep).join("/");
  });
}

/** Filnavn og SQL-navn fra repoet skrives til eierens terminal: styretegn kan aldri skjule eller omskrive en linje. */
const printable = (line) => String(line).replace(/\p{Cc}/gu, "?");

export async function main(argv, options = {}) {
  const env = options.env ?? process.env;
  const write = options.out ?? ((line) => console.log(line));
  const report = options.warn ?? ((line) => console.error(line));
  const out = (line) => write(printable(line));
  const warn = (line) => report(printable(line));
  const controller = options.controller ?? new AbortController();
  let engine = null;
  let lock = null;
  let heartbeat = null;
  try {
    const parsed = parseArgs(argv);
    if ((options.containerMarkers ?? CONTAINER_MARKERS).some((marker) => existsSync(marker))) {
      warn("avslått: running_in_container (utføreren kjøres kun på verten)");
      return EXIT.refused;
    }
    const startDir = resolve(parsed.flags.get("repo") ?? join(dirname(fileURLToPath(import.meta.url)), "..", ".."));
    const repoRoot = resolve(await createGit({ repo: startDir, env }).root());
    // Verktøyet kjøres aldri fra utsjekken det vurderer: da ville kandidatens egen kode vurdert seg selv. Utrulling nektes; de andre kommandoene varsler.
    if (insideRepo(repoRoot, options.toolDir ?? dirname(fileURLToPath(import.meta.url)))) {
      const hint = "kjør utføreren fra en egen, gjennomgått utsjekk: <verktøy>/ops/release/release-exec.sh <kommando> --repo <utsjekken med kandidaten> …";
      if (parsed.command === "deploy") {
        warn("avslått: tool_in_candidate_checkout");
        warn(`  ${hint}`);
        return EXIT.refused;
      }
      warn(`advarsel: tool_in_candidate_checkout (${hint})`);
    }
    const envFile = resolve(parsed.flags.get("env-file") ?? env.JARVIS_ENV_FILE ?? join(repoRoot, ".env"));
    if (!existsSync(envFile)) throw new UsageError(`finner ikke env-filen ${envFile} (compose trenger den)`);
    const composeRel = composeRelative(repoRoot, parsed.composeFiles.length > 0 ? parsed.composeFiles : [env.JARVIS_COMPOSE_FILE || join("infra", "local", "docker-compose.yml")]);
    const stateDir = resolve(parsed.flags.get("state-dir") ?? env.JARVIS_RELEASE_STATE_DIR ?? join(repoRoot, "..", "jarvis-release-state"));
    assertOutside(stateDir, repoRoot);
    const timing = {
      healthTimeoutMs: number(parsed.flags.get("health-timeout"), 300, { min: 1, max: 3600 }, "health-timeout") * 1000,
      settleMs: number(parsed.flags.get("settle"), 30, { min: 0, max: 600 }, "settle") * 1000,
      pollMs: number(parsed.flags.get("poll-ms"), 3000, { min: 10, max: 60_000 }, "poll-ms")
    };

    const state = createState({ dir: stateDir });
    const git = createGit({ repo: repoRoot, env });
    const docker = createDocker({ envFile, env });
    const trusted = { ctx: null };
    const register = createRegister({ docker, trusted: () => trusted.ctx });
    engine = createEngine({
      repoRoot, composeRel, git, docker, register, trusted, state, envFile, env, out, warn,
      now: () => Date.now(), sleep: (ms) => new Promise((done) => setTimeout(done, ms)), abortSignal: controller.signal, timing
    });

    const apply = parsed.switches.has("apply");
    const confirm = parsed.flags.get("confirm");
    if (apply) {
      state.ensure();
      lock = state.lock();
      if (!lock.acquired) {
        warn(`avslått: executor_busy (et annet utførerløp holder låsen: ${lock.reason})`);
        lock = null;
        return EXIT.refused;
      }
      heartbeat = setInterval(() => lock?.touch(), 60_000);
      heartbeat.unref?.();
    }

    switch (parsed.command) {
      case "status":
        return await engine.status();
      case "baseline":
        return await engine.baseline({ apply, confirm, manualBaseline: parsed.switches.has("manual-baseline") });
      case "deploy":
        return await engine.deploy({ releaseId: parsed.flags.get("release"), stage: parsed.flags.get("stage"), withMigrations: parsed.switches.has("with-migrations"), apply, confirm });
      case "discard-pending":
        return await engine.discardPending({ releaseId: parsed.flags.get("release"), apply, confirm });
      default:
        return await engine.rollback({ releaseId: parsed.flags.get("release"), reason: parsed.flags.get("reason"), apply, confirm });
    }
  } catch (error) {
    if (error instanceof UsageError) {
      warn(`bruksfeil: ${error.message}`);
      warn(USAGE);
      return EXIT.usage;
    }
    if (error instanceof Refusal) {
      warn(`avslått: ${error.reasons.join(", ")}`);
      for (const detail of error.details) warn(`  ${detail}`);
      return EXIT.refused;
    }
    if (error instanceof GitError || error instanceof DockerError || error instanceof StateError) {
      warn(`avslått: ${error.code}`);
      if (error.code === "git_unsafe_directory") warn("  git nekter fordi repoet eies av en annen bruker: kjør som eieren av repoet");
      if (error.code === "journal_unreadable" || error.code === "local_lkg_unreadable") warn("  kjør «rollback --apply»: den leser registeret og skriver utførerens tilstandsfiler på nytt");
      if (error.code === "pending_rollback_unreadable") warn("  kjør «rollback --release <utgivelsen som sist ble rullet tilbake> --apply»: den skriver listen på nytt");
      return EXIT.refused;
    }
    // Kun feilklassen: meldingen kan bære verdier fra miljøet.
    warn(`intern feil: ${error?.name ?? "Error"} (meldingen gjengis ikke)`);
    if (engine?.mayHaveSwitched()) {
      warn("noe KAN være byttet: kjør «status», og «rollback --apply» om nødvendig");
      return EXIT.rollbackFailed;
    }
    return EXIT.refused;
  } finally {
    engine?.cleanup();
    clearInterval(heartbeat);
    lock?.release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const controller = new AbortController();
  // SIGHUP: en brutt SSH-økt mot verten skal fullføre trygt (rulle tilbake), ikke drepe utføreren midt i byttet. Skrivefeil mot en borte terminal ignoreres.
  for (const stream of [process.stdout, process.stderr]) stream.on("error", () => undefined);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => {
      if (!controller.signal.aborted) {
        console.error("avbrytes: fullfører trygt (ruller tilbake hvis noe er byttet) ...");
        controller.abort();
      }
    });
  }
  process.exitCode = await main(process.argv.slice(2), { controller });
}
