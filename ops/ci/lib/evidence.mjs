/**
 * WP-OPS2b del B: bevisformatet `ci-gates-evidence/v1` for `pnpm ci:gates`. LUKKET skjema med en validator (`evidenceProblems`) som BÅDE skriveren og testene bruker.
 * Beviset inneholder aldri portenes utskrift, stier, verter eller hemmeligheter: kun statuskoder, heltall og git-sha. Det skrives til en git-ignorert mappe (`ops/ci/out/`).
 */
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ENVIRONMENTS, EVENTS, GATE_ID_RE, NEED_RE, isSafeRef } from "./vocab.mjs";

export const EVIDENCE_SCHEMA = "ci-gates-evidence/v1";
/** PASSED_DEGRADED = en definert reservevariant (f.eks. `--static` som rot) kjørte og bestod: tryggere enn ingenting, men IKKE fullverdig grønn. */
export const RESULT_STATUSES = ["PASSED", "FAILED", "SKIPPED_UNMET", "PASSED_DEGRADED", "REPORT_ONLY_RED", "NOT_APPLICABLE", "NOT_RUN"];
export const TOTAL_STATUSES = ["PASSED", "FAILED", "INCOMPLETE"];
export const TOTAL_EXIT = { PASSED: 0, FAILED: 1, INCOMPLETE: 3 };
export const REASONS = [
  "exit_nonzero",
  "timeout",
  "spawn_failed",
  "test_file_missing",
  "pnpm_entry_unusable",
  "ratchet_breached",
  "metric_missing",
  "interrupted",
  "unmet_needs",
  "not_applicable",
  "tolerated_within_ratchet",
  "fallback_used",
  "not_run"
];
const SHA_RE = /^[0-9a-f]{40}$/;
const STAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const EXECUTED = ["PASSED", "PASSED_DEGRADED", "REPORT_ONLY_RED", "FAILED"];

const isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v, min = 0) => Number.isInteger(v) && v >= min && v <= Number.MAX_SAFE_INTEGER;

/**
 * Totalstatus av portresultater. ALDRI grønn uten at noe faktisk ble kjørt: tomt/kun «ikke aktuelle» er INCOMPLETE.
 * FAILED dominerer INCOMPLETE (en feil skal aldri skjules av at noe annet ble hoppet over).
 * @param {readonly { status: string }[]} gates
 * @returns {"PASSED" | "FAILED" | "INCOMPLETE"}
 */
export function summarizeTotal(gates) {
  if (gates.some((g) => g.status === "FAILED")) return "FAILED";
  if (gates.some((g) => g.status === "SKIPPED_UNMET" || g.status === "PASSED_DEGRADED" || g.status === "NOT_RUN")) return "INCOMPLETE";
  if (!gates.some((g) => EXECUTED.includes(g.status))) return "INCOMPLETE";
  return "PASSED";
}

/**
 * Skjema- og konsistensfeil (tom liste = gyldig). Kaster aldri.
 * @param {unknown} e
 * @returns {string[]}
 */
export function evidenceProblems(e) {
  const out = [];
  const bad = (m) => { out.push(m); };
  if (!isRecord(e)) return ["beviset må være et objekt"];
  const KEYS = ["schema", "generated_at", "git", "environment", "event", "selection", "total_status", "exit_code", "gates", "node_version", "platform"];
  for (const k of Object.keys(e)) if (!KEYS.includes(k)) bad(`ukjent nøkkel: ${k.slice(0, 40)}`);
  for (const k of KEYS) if (!(k in e)) bad(`mangler: ${k}`);
  if (e.schema !== EVIDENCE_SCHEMA) bad("schema må være ci-gates-evidence/v1");
  if (typeof e.generated_at !== "string" || !STAMP_RE.test(e.generated_at)) bad("generated_at må være UTC ISO-8601");
  if (!ENVIRONMENTS.includes(e.environment)) bad("environment må være local eller github_actions");
  if (!EVENTS.includes(e.event)) bad("event må være local, push eller pull_request");
  if (typeof e.node_version !== "string" || !/^v\d+\.\d+\.\d+/.test(e.node_version)) bad("node_version må være vN.N.N");
  if (typeof e.platform !== "string" || !/^[a-z0-9]{2,16}$/.test(e.platform)) bad("platform må være et kort navn");

  const g = e.git;
  if (!isRecord(g)) bad("git må være et objekt");
  else {
    for (const k of Object.keys(g)) if (!["sha", "dirty", "base_ref"].includes(k)) bad(`git: ukjent nøkkel ${k.slice(0, 40)}`);
    if (!(g.sha === null || (typeof g.sha === "string" && SHA_RE.test(g.sha)))) bad("git.sha må være null eller 40 hex-tegn");
    if (!(g.dirty === null || typeof g.dirty === "boolean")) bad("git.dirty må være null eller boolean");
    if (!(g.base_ref === null || isSafeRef(g.base_ref))) bad("git.base_ref må være null eller et trygt ref-navn");
  }

  const s = e.selection;
  if (!isRecord(s)) bad("selection må være et objekt");
  else {
    for (const k of Object.keys(s)) if (!["only", "job"].includes(k)) bad(`selection: ukjent nøkkel ${k.slice(0, 40)}`);
    if (!Array.isArray(s.only) || !s.only.every((id) => typeof id === "string" && GATE_ID_RE.test(id))) bad("selection.only må være en liste av port-id-er");
    if (!(s.job === null || (typeof s.job === "string" && GATE_ID_RE.test(s.job)))) bad("selection.job må være null eller et jobbnavn");
  }

  const gates = e.gates;
  if (!Array.isArray(gates) || gates.length === 0) bad("gates må være en ikke-tom liste");
  else {
    const seen = new Set();
    for (const [i, gate] of gates.entries()) {
      const label = isRecord(gate) && typeof gate.id === "string" ? `port ${gate.id.slice(0, 40)}` : `port #${i}`;
      if (!isRecord(gate)) { bad(`${label}: må være et objekt`); continue; }
      const GK = ["id", "status", "blocking", "exit_code", "duration_ms", "variant", "unmet", "metrics", "reason"];
      for (const k of Object.keys(gate)) if (!GK.includes(k)) bad(`${label}: ukjent nøkkel ${k.slice(0, 40)}`);
      for (const k of GK) if (!(k in gate)) bad(`${label}: mangler ${k}`);
      if (typeof gate.id !== "string" || !GATE_ID_RE.test(gate.id)) bad(`${label}: ugyldig id`);
      else if (seen.has(gate.id)) bad(`${label}: duplisert id`);
      else seen.add(gate.id);
      if (!RESULT_STATUSES.includes(gate.status)) bad(`${label}: ugyldig status`);
      if (typeof gate.blocking !== "boolean") bad(`${label}: blocking må være boolean`);
      if (!(gate.exit_code === null || (isInt(gate.exit_code, 0) && gate.exit_code <= 255))) bad(`${label}: exit_code må være null eller 0-255`);
      if (!isInt(gate.duration_ms, 0)) bad(`${label}: duration_ms må være et ikke-negativt heltall`);
      if (!(gate.variant === null || gate.variant === "primary" || gate.variant === "fallback")) bad(`${label}: variant må være null, primary eller fallback`);
      if (!Array.isArray(gate.unmet) || !gate.unmet.every((n) => typeof n === "string" && NEED_RE.test(n))) bad(`${label}: unmet må være en liste av kjente forutsetninger`);
      if (!isRecord(gate.metrics) || !Object.entries(gate.metrics).every(([k, v]) => /^[a-z][a-z0-9_]{0,30}$/.test(k) && (v === null || isInt(v, 0)))) bad(`${label}: metrics må være navn -> heltall|null`);
      if (!(gate.reason === null || REASONS.includes(gate.reason))) bad(`${label}: reason må være null eller en kjent kode`);
      if (gate.status === "SKIPPED_UNMET" && !(Array.isArray(gate.unmet) && gate.unmet.length > 0)) bad(`${label}: SKIPPED_UNMET krever minst én uoppfylt forutsetning`);
      if (gate.status === "SKIPPED_UNMET" && gate.exit_code !== null) bad(`${label}: SKIPPED_UNMET kan ikke ha exit_code`);
      if ((gate.status === "PASSED" || gate.status === "PASSED_DEGRADED") && gate.exit_code !== 0) bad(`${label}: ${gate.status} krever exit_code 0`);
      if (gate.status === "PASSED_DEGRADED" && gate.variant !== "fallback") bad(`${label}: PASSED_DEGRADED krever variant fallback`);
      if (gate.status === "PASSED" && gate.variant === "fallback") bad(`${label}: PASSED kan ikke være reservevarianten`);
      if ((gate.status === "NOT_APPLICABLE" || gate.status === "NOT_RUN") && (gate.exit_code !== null || gate.duration_ms !== 0)) bad(`${label}: ${gate.status} kjørte ikke (exit_code null, varighet 0)`);
    }
    if (Array.isArray(s?.only) && s.only.length > 0 && gates.length > 0) {
      const ids = gates.map((x) => (isRecord(x) ? x.id : undefined));
      for (const id of s.only) if (!ids.includes(id)) bad(`selection.only ${id.slice(0, 40)} finnes ikke blant portene`);
    }
    if (TOTAL_STATUSES.includes(e.total_status) && gates.every((x) => isRecord(x) && RESULT_STATUSES.includes(x.status))) {
      const expected = summarizeTotal(gates);
      if (e.total_status !== expected) bad(`total_status ${String(e.total_status).slice(0, 20)} stemmer ikke med portene (forventet ${expected})`);
    }
  }
  if (!TOTAL_STATUSES.includes(e.total_status)) bad("total_status må være PASSED, FAILED eller INCOMPLETE");
  else if (e.exit_code !== TOTAL_EXIT[e.total_status]) bad(`exit_code må være ${TOTAL_EXIT[e.total_status]} for ${e.total_status}`);
  return out;
}

/** Filnavnet er deterministisk fra klokke og sha (ingen sti- eller brukerdata). */
export function evidenceFileName(evidence) {
  const stamp = evidence.generated_at.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const sha = evidence.git.sha === null ? "nogit" : evidence.git.sha.slice(0, 12);
  return `ci-gates-evidence-${stamp}-${sha}.json`;
}

/**
 * Skriver beviset atomisk. Nekter å skrive et ugyldig bevis (kaster).
 * @returns {string} den skrevne filens sti
 */
export function writeEvidence(dir, evidence) {
  const problems = evidenceProblems(evidence);
  if (problems.length > 0) throw new Error(`ugyldig bevis: ${problems.slice(0, 3).join("; ")}`);
  mkdirSync(dir, { recursive: true });
  const target = join(dir, evidenceFileName(evidence));
  const tmp = `${target}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o644 });
  renameSync(tmp, target);
  return target;
}
