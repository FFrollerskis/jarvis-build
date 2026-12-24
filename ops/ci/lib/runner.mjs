/**
 * WP-OPS2b del B: kjøreren for porter (`config/ci/gates.json`). Hver port kjøres som `spawn(fil, argv)` UTEN shell, med frist, prosessgruppe-drap og begrenset utskriftshale.
 *
 * Reglene som hindrer falsk grønt (alle har tester + mutanter):
 *  - uoppfylte forutsetninger gir `SKIPPED_UNMET` (porten kjøres ikke) og totalen `INCOMPLETE` (exit 3);
 *  - en reservevariant (`fallback`) som består gir `PASSED_DEGRADED`, som også er `INCOMPLETE`;
 *  - exit != 0 er `FAILED`, bortsett fra en `report_only`-port hvis metrikk er FUNNET i utskriften og ligger innenfor ratchet (da `REPORT_ONLY_RED`: rød, men ikke verre enn kjent);
 *  - en ratchet som ikke kan evalueres (metrikken mangler) er `FAILED`, aldri tolerert;
 *  - totalen er aldri grønn uten at minst én port faktisk ble kjørt.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { argv0Basename, effectiveNeeds } from "./manifest.mjs";
import { summarizeTotal, TOTAL_EXIT } from "./evidence.mjs";
import { unmetNeeds } from "./needs.mjs";

export class SelectionError extends Error {}

/** ANSI-farger (CSI-sekvenser) fjernes før metrikker leses; ESC bygges slik at lint-regelen mot kontrolltegn i regex-literaler ikke slår inn. */
const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "g");
/** Kun halen av utskriften beholdes (metrikklinjene står sist); resten strømmes bare videre. */
export const TAIL_BYTES = 256 * 1024;
export const KILL_GRACE_MS = 10_000;
const HARD_STOP_EXTRA_MS = 5_000;

/**
 * Utvalg i manifestets rekkefølge (aldri kommandolinjens). Ukjent port/jobb og tomt utvalg er feil (exit 2), aldri «ingenting å gjøre = grønt».
 * @param {{ jobs: Record<string, unknown>, gates: { id: string, job: string | null }[] }} manifest
 */
export function selectGates(manifest, { only = [], job = null } = {}) {
  const ids = new Set(manifest.gates.map((g) => g.id));
  for (const id of only) if (!ids.has(id)) throw new SelectionError(`ukjent port: ${id.slice(0, 40)}`);
  if (job !== null && !Object.hasOwn(manifest.jobs, job)) throw new SelectionError(`ukjent jobb: ${job.slice(0, 40)}`);
  let gates = manifest.gates;
  if (only.length > 0) gates = gates.filter((g) => only.includes(g.id));
  if (job !== null) gates = gates.filter((g) => g.job === job);
  if (gates.length === 0) throw new SelectionError("tomt utvalg: ingen port matcher --only/--job");
  return gates;
}

/** Inngangen pnpm selv oppgir i `npm_execpath`: `.../pnpm.cjs|mjs|js|exe` (aldri npm-cli.js, yarn eller en .cmd). */
const PNPM_ENTRY_RE = /(?:^|[\\/])pnpm\.(cjs|mjs|js|exe)$/i;

/**
 * `node` som argv[0] erstattes av den kjørende Node-binæren (samme versjon som kjøreren, uavhengig av PATH). Plassholdere erstattes bokstavelig (ingen shell, ingen evaluering).
 * På Windows er `pnpm` en .cmd-fil som ikke kan startes uten shell: porten startes da via `env.npm_execpath` (satt når kjøreren startes med pnpm), en JavaScript-inngang med Node og en .exe direkte.
 * Finnes ingen brukbar inngang, returneres `error` og porten feiler lukket.
 * @param {readonly string[]} argv
 * @returns {{ file: string | null, args: string[], error?: string }}
 */
export function resolveArgv(argv, { root, toolRoot, baseRef, nodePath = process.execPath, platform = process.platform, env = process.env }) {
  const values = { root, tool_root: toolRoot, base_ref: baseRef };
  const mapped = argv.map((arg) => arg.replace(/\{(root|tool_root|base_ref)\}/g, (_, key) => values[key]));
  const args = mapped.slice(1);
  if (argv[0] === "node") return { file: nodePath, args };
  if (platform === "win32" && argv0Basename(argv[0]) === "pnpm") {
    const entry = env?.npm_execpath;
    const match = typeof entry === "string" ? PNPM_ENTRY_RE.exec(entry) : null;
    if (match === null) return { file: null, args, error: "pnpm_entry_unusable" };
    return match[1].toLowerCase() === "exe" ? { file: entry, args } : { file: nodePath, args: [entry, ...args] };
  }
  return { file: mapped[0], args };
}

/**
 * Metrikker fra utskriften (siste treff vinner: sammendraget står sist). Uten treff brukes `absent_means` (kan være null = ukjent).
 * @returns {{ metrics: Record<string, number | null>, matched: Record<string, boolean> }}
 */
export function extractMetrics(gate, text) {
  const metrics = {};
  const matched = {};
  const clean = text.replace(ANSI_RE, "");
  for (const metric of gate.metrics ?? []) {
    let last = null;
    for (const hit of clean.matchAll(new RegExp(metric.regex, "gm"))) last = hit[1] ?? null;
    const numeric = last !== null && /^\d{1,9}$/.test(last) ? Number(last) : null;
    matched[metric.name] = numeric !== null;
    metrics[metric.name] = numeric !== null ? numeric : metric.absent_means;
  }
  return { metrics, matched };
}

/**
 * Den sentrale avgjørelsen: portstatus fra prosessutfallet. Ren funksjon.
 * @param {{ status: string, ratchet?: { metric: string, max: number } }} gate
 * @param {{ code: number | null, signal?: string | null, timedOut?: boolean, spawnFailed?: boolean, interrupted?: boolean }} run
 * @param {Record<string, number | null>} metrics
 * @param {Record<string, boolean>} matched
 * @param {"primary" | "fallback"} variant
 * @returns {{ status: string, reason: string | null }}
 */
export function decideOutcome(gate, run, metrics, matched, variant) {
  if (run.spawnFailed) return { status: "FAILED", reason: "spawn_failed" };
  if (run.interrupted) return { status: "FAILED", reason: "interrupted" };
  if (run.timedOut) return { status: "FAILED", reason: "timeout" };
  const ratchet = gate.ratchet;
  if (run.code === 0) {
    if (ratchet) {
      const value = metrics[ratchet.metric];
      if (value === null || value === undefined) return { status: "FAILED", reason: "metric_missing" };
      if (value > ratchet.max) return { status: "FAILED", reason: "ratchet_breached" };
    }
    return variant === "fallback" ? { status: "PASSED_DEGRADED", reason: "fallback_used" } : { status: "PASSED", reason: null };
  }
  if (gate.status === "report_only" && ratchet && run.code !== null && variant === "primary") {
    if (matched[ratchet.metric] !== true) return { status: "FAILED", reason: "metric_missing" };
    if (metrics[ratchet.metric] > ratchet.max) return { status: "FAILED", reason: "ratchet_breached" };
    return { status: "REPORT_ONLY_RED", reason: "tolerated_within_ratchet" };
  }
  return { status: "FAILED", reason: "exit_nonzero" };
}

function killGroup(child, signal, platform = process.platform) {
  try {
    if (platform !== "win32" && typeof child.pid === "number") process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // allerede borte
    }
  }
}

/** Delt avbrudd: SIGINT/SIGTERM i kjøreren dreper den aktive prosessgruppen og stopper videre porter. */
export function createAbort() {
  const state = { requested: false, current: null };
  return {
    get requested() { return state.requested; },
    setCurrent(fn) { state.current = fn; },
    trigger(signal = "SIGTERM") {
      state.requested = true;
      if (state.current) state.current(signal);
    }
  };
}

/**
 * Kjører én prosess med frist. Aldri shell. Ved fristen eller et avbrudd: SIGTERM til gruppen, SIGKILL etter nådetid, og en hard stopp så løftet alltid løses. Avsluttes en kjøring slik, får hele
 * gruppen SIGKILL også når barnet selv alt er borte (etterkommere kan ignorere SIGTERM), rørene lukkes og barnet slippes, så kjøreren kan avslutte. En etterkommer som har forlatt prosessgruppen nås ikke.
 * @returns {Promise<{ code: number | null, signal: string | null, timedOut: boolean, spawnFailed: boolean, interrupted: boolean, tail: string }>}
 */
export function execute(file, args, { cwd, env, deadlineMs, relay = null, spawn = nodeSpawn, platform = process.platform, abort = null, killGraceMs = KILL_GRACE_MS, hardStopMs = killGraceMs + HARD_STOP_EXTRA_MS }) {
  return new Promise((resolve) => {
    let child;
    let settled = false;
    let timedOut = false;
    let interrupted = false;
    const chunks = [];
    let size = 0;
    const timers = [];
    const finish = (extra) => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      abort?.setCurrent(null);
      if (timedOut || interrupted) {
        killGroup(child, "SIGKILL", platform);
        child.stdout?.destroy?.();
        child.stderr?.destroy?.();
        child.unref?.();
      }
      resolve({ code: null, signal: null, spawnFailed: false, ...extra, timedOut, interrupted, tail: Buffer.concat(chunks).toString("utf8") });
    };
    try {
      child = spawn(file, args, { cwd, env, shell: false, windowsHide: true, detached: platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      finish({ spawnFailed: true });
      return;
    }
    child.once("error", () => finish({ spawnFailed: true }));
    const onData = (buf) => {
      chunks.push(buf);
      size += buf.length;
      while (size > TAIL_BYTES && chunks.length > 1) size -= chunks.shift().length;
      if (relay) relay(buf);
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("close", (code, signal) => finish({ code, signal }));
    const hardStop = () => timers.push(setTimeout(() => finish({ code: null, signal: "SIGKILL" }), hardStopMs));
    abort?.setCurrent((signal) => {
      interrupted = true;
      killGroup(child, signal, platform);
      timers.push(setTimeout(() => killGroup(child, "SIGKILL", platform), killGraceMs));
      hardStop();
    });
    timers.push(
      setTimeout(() => {
        timedOut = true;
        killGroup(child, "SIGTERM", platform);
        timers.push(setTimeout(() => killGroup(child, "SIGKILL", platform), killGraceMs));
        hardStop();
      }, deadlineMs)
    );
  });
}

/**
 * @typedef {object} Ctx
 * @property {string} root @property {string} toolRoot @property {string} baseRef @property {string} event
 * @property {NodeJS.ProcessEnv} env @property {ReturnType<typeof import("./needs.mjs").defaultProbes>} probes
 * @property {typeof nodeSpawn} [spawn] @property {() => number} [now] @property {((buf: Buffer) => void) | null} [relay]
 * @property {ReturnType<typeof createAbort>} [abort] @property {string} [platform] @property {number} [killGraceMs] @property {number} [hardStopMs] @property {number} [timeoutScale]
 */

/** Argv-elementer som er testfiler (`*.test.*`, `*.spec.*`): testkjøreren hopper i stillhet over en fil den ikke finner, så en port ville ellers bli grønn med halv dekning. */
const TEST_FILE_RE = /\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/;

/**
 * Kjører én port og returnerer et bevisrad.
 * @param {object} gate
 * @param {Ctx} ctx
 */
export async function runGate(gate, ctx) {
  const now = ctx.now ?? (() => performance.now());
  const base = { id: gate.id, status: "NOT_RUN", blocking: gate.status === "active", exit_code: null, duration_ms: 0, variant: null, unmet: [], metrics: {}, reason: null };
  if (!gate.on.includes(ctx.event)) return { ...base, status: "NOT_APPLICABLE", reason: "not_applicable" };
  if (ctx.abort?.requested) return { ...base, status: "NOT_RUN", reason: "not_run" };

  const unmet = unmetNeeds(effectiveNeeds(gate), ctx.probes);
  let variant = "primary";
  let argv = gate.argv;
  if (unmet.length > 0) {
    const fb = gate.fallback;
    if (fb && unmet.every((need) => fb.when_unmet.includes(need))) {
      variant = "fallback";
      argv = fb.argv;
    } else {
      return { ...base, status: "SKIPPED_UNMET", unmet, reason: "unmet_needs" };
    }
  }

  const { file, args, error } = resolveArgv(argv, ctx);
  if (error !== undefined) return { ...base, status: "FAILED", reason: error, variant, unmet: variant === "fallback" ? unmet : [] };
  if (args.some((arg) => TEST_FILE_RE.test(arg) && !existsSync(resolve(ctx.root, arg)))) return { ...base, status: "FAILED", reason: "test_file_missing", variant, unmet: variant === "fallback" ? unmet : [] };
  const started = now();
  const run = await execute(file, args, {
    cwd: ctx.root,
    env: ctx.env,
    deadlineMs: Math.round(gate.timeout_minutes * 60_000 * (ctx.timeoutScale ?? 1)),
    relay: ctx.relay ?? null,
    spawn: ctx.spawn ?? nodeSpawn,
    platform: ctx.platform ?? process.platform,
    abort: ctx.abort ?? null,
    killGraceMs: ctx.killGraceMs ?? KILL_GRACE_MS,
    hardStopMs: ctx.hardStopMs
  });
  const duration = Math.max(0, Math.round(now() - started));
  const { metrics, matched } = extractMetrics(gate, run.tail);
  const outcome = decideOutcome(gate, run, metrics, matched, variant);
  return { ...base, status: outcome.status, reason: outcome.reason, exit_code: run.code, duration_ms: duration, variant, unmet: variant === "fallback" ? unmet : [], metrics };
}

/**
 * Kjører utvalget sekvensielt i manifestets rekkefølge. Etter et avbrudd kjøres ingen flere porter (de får NOT_RUN).
 * @param {object[]} gates
 * @param {Ctx} ctx
 * @param {{ onStart?: (gate: object) => void, onResult?: (result: object, gate: object) => void }} [hooks]
 */
export async function runGates(gates, ctx, hooks = {}) {
  const results = [];
  for (const gate of gates) {
    if (hooks.onStart) hooks.onStart(gate);
    const result = await runGate(gate, ctx);
    results.push(result);
    if (hooks.onResult) hooks.onResult(result, gate);
  }
  const total = summarizeTotal(results);
  return { results, total_status: total, exit_code: TOTAL_EXIT[total] };
}
