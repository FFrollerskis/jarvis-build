/**
 * WP-OPS2b del B: kommandolinjen for `pnpm ci:gates` (`ops/ci/run-gates.mjs` er en tynn, ubetinget inngang hit; ingen «kjøres direkte?»-vakt som kan feile stille).
 * Exit: 0 = alle porter bestod; 1 = minst én port feilet; 2 = bruksfeil/ugyldig manifest/ukjent port; 3 = INCOMPLETE (ingen feil, men noe kunne ikke kjøres fullt ut).
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { UsageError, USAGE, parseArgs } from "./args.mjs";
import { EVIDENCE_SCHEMA, TOTAL_EXIT, writeEvidence } from "./evidence.mjs";
import { gitFacts } from "./git.mjs";
import { ManifestError, effectiveNeeds, loadManifest } from "./manifest.mjs";
import { defaultProbes } from "./needs.mjs";
import { SelectionError, createAbort, runGates, selectGates } from "./runner.mjs";
import { isSafeRef } from "./vocab.mjs";

/** Repo-roten der verktøyet bor (`ops/ci/lib/cli.mjs` -> tre nivåer opp). */
export const TOOL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const DEFAULT_MANIFEST = join(TOOL_ROOT, "config/ci/gates.json");
export const DEFAULT_BASE_REF = "origin/main";

/** GitHub Actions oppgir hendelsen; alt utenfor push/pull_request regnes som lokal kjøring (ingen port velges stille ut fra ukjente hendelser). */
export function detectEvent(env) {
  if (env.GITHUB_ACTIONS === "true" && (env.GITHUB_EVENT_NAME === "push" || env.GITHUB_EVENT_NAME === "pull_request")) return env.GITHUB_EVENT_NAME;
  return "local";
}

function listText(manifest) {
  const lines = ["id | jobb | status | blokkerende | forutsetninger | frist(min) | hendelser"];
  for (const g of manifest.gates) {
    lines.push([g.id, g.job ?? "-", g.status, g.blocking ? "ja" : "nei", effectiveNeeds(g).join(",") || "-", g.timeout_minutes, g.on.join(",")].join(" | "));
  }
  return lines.join("\n");
}

const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;

/** Forklaring under en port som ikke kunne kjøres (årsakskoden alene sier for lite). */
const NEED_HINTS = { git_history: "full git-historikk mangler (grunn klone eller ikke et git-tre): hent hele historikken først (git fetch --unshallow; i Actions fetch-depth: 0). Ingenting er talt." };
const REASON_HINTS = {
  pnpm_entry_unusable: "på Windows startes pnpm-porter via inngangen pnpm oppgir (npm_execpath), som mangler eller ikke er pnpm: start kjøreren med `pnpm ci:gates`.",
  test_file_missing: "en testfil i portens argv finnes ikke; testkjøreren ville hoppet over den i stillhet. Rett argv i config/ci/gates.json."
};
/** SIGQUIT kan ikke fanges på Windows. */
const STOP_SIGNALS = process.platform === "win32" ? ["SIGINT", "SIGTERM", "SIGHUP"] : ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"];

/**
 * @param {readonly string[]} argv
 * @param {object} [io] injiserbart for tester: stdout, stderr, env, now, spawn, probes, platform, relay, killGraceMs, hardStopMs, timeoutScale
 * @returns {Promise<number>} exit-kode
 */
export async function main(argv, io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const env = io.env ?? process.env;
  try {
    const args = parseArgs(argv);
    if (args.help) {
      stdout.write(`${USAGE}\n`);
      return 0;
    }
    const toolRoot = io.toolRoot ?? TOOL_ROOT;
    const root = resolve(args.root ?? toolRoot);
    const manifest = loadManifest(args.manifest ? resolve(args.manifest) : join(toolRoot, "config/ci/gates.json"));
    const baseRef = env.JARVIS_CI_BASE_REF ?? DEFAULT_BASE_REF;
    if (!isSafeRef(baseRef)) throw new UsageError("JARVIS_CI_BASE_REF er ikke et trygt git-ref (ingen mellomrom/metategn, ikke ledende bindestrek)");
    const event = args.event ?? detectEvent(env);
    const out = args.json ? stderr : stdout;
    const say = (line) => out.write(`${line}\n`);

    if (args.list) {
      selectGates(manifest, { only: args.only, job: args.job }); // ukjent port/jobb er bruksfeil også her
      if (args.json) stdout.write(`${JSON.stringify({ jobs: manifest.jobs, gates: manifest.gates.map((g) => ({ id: g.id, title: g.title, job: g.job, status: g.status, blocking: g.blocking, needs: effectiveNeeds(g), timeout_minutes: g.timeout_minutes, on: g.on, reason: g.reason ?? null })) }, null, 2)}\n`);
      else stdout.write(`${listText(manifest)}\n`);
      return 0;
    }

    const gates = selectGates(manifest, { only: args.only, job: args.job });
    const environment = env.GITHUB_ACTIONS === "true" ? "github_actions" : "local";
    const facts = io.gitFacts ? io.gitFacts(root) : gitFacts(root);
    say(`ci:gates: ${gates.length} port(er) valgt; hendelse ${event}, miljo ${environment}, git ${facts.sha === null ? "ukjent" : facts.sha.slice(0, 12)}${facts.dirty ? " (endringer ikke committet)" : ""}`);

    const abort = createAbort();
    const stop = () => abort.trigger("SIGTERM");
    if (!io.noSignals) for (const signal of STOP_SIGNALS) process.on(signal, stop);
    let run;
    try {
      run = await runGates(
        gates,
        {
          root,
          toolRoot,
          baseRef,
          event,
          env,
          probes: io.probes ?? defaultProbes({ root, baseRef, env, platform: io.platform ?? process.platform }),
          spawn: io.spawn,
          now: io.now,
          platform: io.platform,
          relay: io.relay === undefined ? (buf) => stderr.write(buf) : io.relay,
          abort,
          killGraceMs: io.killGraceMs,
          hardStopMs: io.hardStopMs,
          timeoutScale: io.timeoutScale
        },
        {
          onStart: (gate) => say(`> ${gate.id}: ${gate.title}`),
          onResult: (r) => {
            const extra = r.status === "SKIPPED_UNMET" ? ` (mangler: ${r.unmet.join(", ")})` : r.reason && r.status !== "PASSED" ? ` (${r.reason})` : "";
            const metrics = Object.entries(r.metrics).map(([k, v]) => `${k}=${v}`).join(" ");
            say(`  [${r.status}] ${r.id} ${seconds(r.duration_ms)}${extra}${metrics ? ` ${metrics}` : ""}`);
            for (const need of r.status === "SKIPPED_UNMET" ? r.unmet : []) if (Object.hasOwn(NEED_HINTS, need)) say(`    ${NEED_HINTS[need]}`);
            if (r.reason !== null && Object.hasOwn(REASON_HINTS, r.reason)) say(`    ${REASON_HINTS[r.reason]}`);
          }
        }
      );
    } finally {
      if (!io.noSignals) for (const signal of STOP_SIGNALS) process.off(signal, stop);
    }

    const evidence = {
      schema: EVIDENCE_SCHEMA,
      generated_at: (io.clock ? io.clock() : new Date()).toISOString(),
      git: { sha: facts.sha, dirty: facts.dirty, base_ref: baseRef },
      environment,
      event,
      selection: { only: args.only, job: args.job },
      total_status: run.total_status,
      exit_code: run.exit_code,
      gates: run.results,
      node_version: process.version,
      platform: io.platform ?? process.platform
    };
    if (!args.noEvidence) {
      try {
        const path = writeEvidence(args.evidenceDir ? resolve(args.evidenceDir) : join(root, "ops/ci/out"), evidence);
        say(`bevis: ${path}`);
      } catch (err) {
        stderr.write(`ADVARSEL: kunne ikke skrive bevisfilen (${err?.code ?? "feil"}); exit-koden er uendret\n`);
      }
    }
    if (args.json) stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
    say(`TOTAL: ${run.total_status} (exit ${TOTAL_EXIT[run.total_status]})`);
    if (run.total_status === "INCOMPLETE") say("INCOMPLETE betyr at noe ikke ble fullt kjørt (forutsetning mangler, reservevariant, eller ingen port aktuell): dette er IKKE grønt.");
    return run.exit_code;
  } catch (err) {
    if (err instanceof UsageError || err instanceof SelectionError || err instanceof ManifestError) {
      stderr.write(`ci:gates: ${err.message}\n${err instanceof UsageError ? `${USAGE}\n` : ""}`);
      return 2;
    }
    throw err;
  }
}
