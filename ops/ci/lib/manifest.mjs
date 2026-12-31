/**
 * WP-OPS2b del B: portmanifestet `config/ci/gates.json` (data) og dets LUKKEDE validator. Manifestet er eneste sannhetskilde for hva CI og `pnpm ci:gates` kjører:
 * `ops/ci/run-gates.mjs` leser det, `ops/ci/lib/ci-proposal.mjs` utleder forslaget til `ci.yml` av det, og `ops/ci/test/workflow-contract.test.mjs` krever 1:1-paritet mot det.
 *
 * Alt er LUKKET: ukjente nøkler, ukjente forutsetninger («needs»), skall som programnavn og usikre plassholdere er brudd (aldri noe som stille ignoreres).
 */
import { readFileSync } from "node:fs";
import { EVENTS, FIXED_NEEDS, GATE_ID_RE, NEED_RE, PLACEHOLDERS } from "./vocab.mjs";

export const MANIFEST_SCHEMA = "ci-gates/v1";
export const STATUSES = ["active", "report_only"];
const JOB_ID_RE = GATE_ID_RE;
const METRIC_NAME_RE = /^[a-z][a-z0-9_]{0,30}$/;
/** Programmer som kjører vilkårlige kommandoer eller en shell: aldri som `argv[0]` i en port (porter kjøres UTEN shell). */
const FORBIDDEN_ARGV0 = ["sh", "bash", "zsh", "dash", "ash", "ksh", "csh", "tcsh", "fish", "cmd", "powershell", "pwsh", "env", "xargs", "sudo", "su", "busybox"];

const TOP_KEYS = ["schema", "jobs", "gates"];
const JOB_KEYS = ["timeout_minutes"];
const GATE_KEYS = ["id", "title", "argv", "job", "status", "blocking", "needs", "timeout_minutes", "on", "reason", "fallback", "metrics", "ratchet", "ci"];
const FALLBACK_KEYS = ["when_unmet", "argv"];
const METRIC_KEYS = ["name", "regex", "absent_means"];
const RATCHET_KEYS = ["metric", "max"];
const CI_KEYS = ["step_name", "replaces", "if", "env"];
/** `ci.if` og `ci.env` er LUKKEDE sett: teksten skrives rett inn i arbeidsflyten, og kontrakten tillater uttrykk på nettopp de linjene. */
/** `&& !cancelled()` fjerner GitHubs underforståtte `success()`: steget kjører også når en tidligere port er rød (strengere, aldri slakkere - det hoppes aldri over oftere enn uten). */
export const CI_IF_ALLOWED = Object.freeze(["github.event_name == 'pull_request'", "github.event_name == 'pull_request' && !cancelled()"]);
/** Full sti til fjerngrenen: en tag `origin/<base>` kan da ikke skygge basen. */
export const CI_ENV_ALLOWED = Object.freeze({ JARVIS_CI_BASE_REF: "refs/remotes/origin/${{ github.base_ref }}" });

export class ManifestError extends Error {
  /** @param {string} code */
  constructor(code, detail) {
    super(`${code}: ${detail}`);
    this.name = "ManifestError";
    this.code = code;
  }
}

const isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const hasControl = (s) => [...s].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
const isStr = (v, min, max) => typeof v === "string" && v.length >= min && v.length <= max && !hasControl(v);

/** Programnavnets basename uten katalog og `.exe`/`.cmd`-endelse, små bokstaver. */
export function argv0Basename(argv0) {
  return argv0.replace(/\\/g, "/").split("/").pop().toLowerCase().replace(/\.(exe|cmd|bat|com)$/, "");
}

/** Plassholderne i en argv-streng (`{root}` osv.); alt som ligner en plassholder, men ikke er kjent, er et brudd. */
export function placeholdersIn(text) {
  return [...text.matchAll(/\{([A-Za-z_]+)\}/g)].map((m) => m[1]);
}

/** Implisitt forutsetning: et program utenom `node` må finnes på PATH (en sti i argv[0] er ikke tillatt, så PATH-oppslag er eneste vei). */
export function effectiveNeeds(gate) {
  const needs = [...gate.needs];
  const first = gate.argv[0];
  if (first !== "node" && !needs.includes(`tool:${first}`)) needs.push(`tool:${first}`);
  return needs;
}

function argvProblems(label, argv, add) {
  if (!Array.isArray(argv) || argv.length === 0 || argv.length > 64) return add("argv_invalid", `${label}: argv må være en liste på 1-64 elementer`);
  if (!argv.every((a) => isStr(a, 1, 400))) return add("argv_invalid", `${label}: hvert argv-element må være en ikke-tom streng uten kontrolltegn (maks 400 tegn)`);
  const first = argv[0];
  if (/[\\/]/.test(first) || first.startsWith("-") || first.startsWith("{")) return add("argv_invalid", `${label}: argv[0] må være et programnavn uten sti (PATH-oppslag), eller «node»`);
  if (FORBIDDEN_ARGV0.includes(argv0Basename(first))) return add("argv_shell", `${label}: argv[0] ${JSON.stringify(first)} er en shell/kommandostarter (porter kjøres uten shell)`);
  for (const arg of argv) {
    for (const name of placeholdersIn(arg)) if (!PLACEHOLDERS.includes(name)) add("argv_placeholder", `${label}: ukjent plassholder {${name}}`);
    if (/[{}]/.test(arg.replace(/\{(?:root|tool_root|base_ref)\}/g, ""))) add("argv_placeholder", `${label}: løse klammer i et argv-element`);
  }
  return undefined;
}

/**
 * Lukket validering. Returnerer en liste `{code, detail}` (tom = gyldig). Ingen unntak for vanlig ugyldig data (`null`, feil typer): alt blir en funnrad.
 * @param {unknown} manifest
 * @returns {{ code: string, detail: string }[]}
 */
export function manifestProblems(manifest) {
  const problems = [];
  const add = (code, detail) => { problems.push({ code, detail }); };
  if (!isRecord(manifest)) return [{ code: "schema", detail: "manifestet må være et objekt" }];
  for (const key of Object.keys(manifest)) if (!TOP_KEYS.includes(key)) add("unknown_key", `ukjent nøkkel på toppnivå: ${key.slice(0, 40)}`);
  if (manifest.schema !== MANIFEST_SCHEMA) add("schema", `schema må være ${MANIFEST_SCHEMA}`);

  const jobs = manifest.jobs;
  const jobIds = [];
  if (!isRecord(jobs) || Object.keys(jobs).length === 0) add("jobs_invalid", "jobs må være et ikke-tomt objekt");
  else {
    for (const [id, job] of Object.entries(jobs)) {
      if (!JOB_ID_RE.test(id)) add("jobs_invalid", `ugyldig jobbnavn: ${id.slice(0, 40)}`);
      if (!isRecord(job)) { add("jobs_invalid", `jobb ${id.slice(0, 40)}: må være et objekt`); continue; }
      for (const key of Object.keys(job)) if (!JOB_KEYS.includes(key)) add("unknown_key", `jobb ${id.slice(0, 40)}: ukjent nøkkel ${key.slice(0, 40)}`);
      if (!isInt(job.timeout_minutes, 1, 360)) add("jobs_invalid", `jobb ${id.slice(0, 40)}: timeout_minutes må være et heltall 1-360`);
      jobIds.push(id);
    }
  }

  const gates = manifest.gates;
  if (!Array.isArray(gates) || gates.length === 0) { add("schema", "gates må være en ikke-tom liste"); return problems; }
  const ids = new Set();
  for (const [index, gate] of gates.entries()) {
    const label = isRecord(gate) && typeof gate.id === "string" ? `port ${gate.id.slice(0, 40)}` : `port #${index}`;
    if (!isRecord(gate)) { add("schema", `${label}: må være et objekt`); continue; }
    for (const key of Object.keys(gate)) if (!GATE_KEYS.includes(key)) add("unknown_key", `${label}: ukjent nøkkel ${key.slice(0, 40)}`);
    if (typeof gate.id !== "string" || !GATE_ID_RE.test(gate.id)) add("gate_id_invalid", `${label}: id må matche ${GATE_ID_RE}`);
    else if (ids.has(gate.id)) add("gate_id_duplicate", `${label}: id er brukt to ganger`);
    else ids.add(gate.id);
    if (!isStr(gate.title, 3, 160)) add("title_invalid", `${label}: title må være 3-160 tegn`);
    argvProblems(label, gate.argv, add);
    if (gate.job !== null && !(typeof gate.job === "string" && jobIds.includes(gate.job))) add("job_unknown", `${label}: job må være null eller en jobb i jobs`);
    if (!STATUSES.includes(gate.status)) add("status_invalid", `${label}: status må være ${STATUSES.join(" eller ")}`);
    if (typeof gate.blocking !== "boolean" || gate.blocking !== (gate.status === "active")) add("blocking_mismatch", `${label}: blocking må være true for active og false for report_only`);
    const needsOk = Array.isArray(gate.needs) && gate.needs.every((n) => typeof n === "string" && NEED_RE.test(n));
    if (!needsOk || new Set(gate.needs).size !== gate.needs.length) add("needs_invalid", `${label}: needs må være en liste uten duplikater av ${FIXED_NEEDS.join(", ")} eller tool:<navn>`);
    if (!isInt(gate.timeout_minutes, 1, 360)) add("timeout_invalid", `${label}: timeout_minutes må være et heltall 1-360`);
    const jobTimeout = isRecord(jobs) && typeof gate.job === "string" && isRecord(jobs[gate.job]) ? jobs[gate.job].timeout_minutes : undefined;
    if (isInt(gate.timeout_minutes, 1, 360) && isInt(jobTimeout, 1, 360) && gate.timeout_minutes + 5 > jobTimeout) add("timeout_invalid", `${label}: jobbens timeout_minutes må være minst 5 høyere enn portens`);
    if (!Array.isArray(gate.on) || gate.on.length === 0 || !gate.on.every((e) => EVENTS.includes(e)) || new Set(gate.on).size !== gate.on.length) add("on_invalid", `${label}: on må være en ikke-tom liste uten duplikater av ${EVENTS.join(", ")}`);
    if (gate.status === "report_only" && !isStr(gate.reason, 20, 600)) add("reason_missing", `${label}: report_only krever en begrunnelse (reason, 20-600 tegn)`);
    if (gate.reason !== undefined && !isStr(gate.reason, 3, 600)) add("reason_missing", `${label}: reason må være 3-600 tegn`);

    if (gate.fallback !== undefined) {
      const fb = gate.fallback;
      if (!isRecord(fb)) add("fallback_invalid", `${label}: fallback må være et objekt`);
      else {
        for (const key of Object.keys(fb)) if (!FALLBACK_KEYS.includes(key)) add("unknown_key", `${label}: fallback: ukjent nøkkel ${key.slice(0, 40)}`);
        const ok = Array.isArray(fb.when_unmet) && fb.when_unmet.length > 0 && fb.when_unmet.every((n) => Array.isArray(gate.needs) && gate.needs.includes(n));
        if (!ok) add("fallback_invalid", `${label}: fallback.when_unmet må være en ikke-tom delmengde av needs`);
        argvProblems(`${label} fallback`, fb.argv, add);
        if (Array.isArray(fb.argv) && Array.isArray(gate.argv) && fb.argv[0] !== gate.argv[0]) add("fallback_invalid", `${label}: fallback.argv må bruke samme program som argv`);
      }
    }

    const metricNames = [];
    if (gate.metrics !== undefined) {
      if (!Array.isArray(gate.metrics) || gate.metrics.length === 0 || gate.metrics.length > 8) add("metrics_invalid", `${label}: metrics må være en liste på 1-8`);
      else {
        for (const metric of gate.metrics) {
          if (!isRecord(metric)) { add("metrics_invalid", `${label}: hver metrikk må være et objekt`); continue; }
          for (const key of Object.keys(metric)) if (!METRIC_KEYS.includes(key)) add("unknown_key", `${label}: metrikk: ukjent nøkkel ${key.slice(0, 40)}`);
          if (typeof metric.name !== "string" || !METRIC_NAME_RE.test(metric.name) || metricNames.includes(metric.name)) add("metrics_invalid", `${label}: metrikknavn ugyldig eller duplisert`);
          else metricNames.push(metric.name);
          let groups = -1;
          try {
            if (!isStr(metric.regex, 1, 200)) throw new Error("form");
            groups = new RegExp(`${metric.regex}|`).exec("").length - 1;
          } catch { groups = -1; }
          if (groups !== 1) add("metrics_invalid", `${label}: regex må kompilere og ha NØYAKTIG én fangstgruppe`);
          if (!(metric.absent_means === null || isInt(metric.absent_means, 0, 1_000_000))) add("metrics_invalid", `${label}: absent_means må være null eller et heltall`);
        }
      }
    }

    if (gate.ratchet !== undefined) {
      const r = gate.ratchet;
      if (!isRecord(r)) add("ratchet_invalid", `${label}: ratchet må være et objekt`);
      else {
        for (const key of Object.keys(r)) if (!RATCHET_KEYS.includes(key)) add("unknown_key", `${label}: ratchet: ukjent nøkkel ${key.slice(0, 40)}`);
        if (typeof r.metric !== "string" || !metricNames.includes(r.metric)) add("ratchet_invalid", `${label}: ratchet.metric må navngi en metrikk i metrics`);
        if (!isInt(r.max, 0, 1_000_000)) add("ratchet_invalid", `${label}: ratchet.max må være et heltall`);
      }
    } else if (gate.status === "report_only") add("ratchet_invalid", `${label}: report_only krever en ratchet (rød tolereres kun innenfor den)`);

    if (gate.ci !== undefined || gate.job !== null) {
      const ci = gate.ci;
      if (!isRecord(ci)) add("ci_invalid", `${label}: porter med job krever et ci-objekt`);
      else {
        for (const key of Object.keys(ci)) if (!CI_KEYS.includes(key)) add("unknown_key", `${label}: ci: ukjent nøkkel ${key.slice(0, 40)}`);
        if (!isStr(ci.step_name, 3, 160) || /[:#\n]/.test(ci.step_name)) add("ci_invalid", `${label}: ci.step_name må være 3-160 tegn uten kolon eller #`);
        if (ci.replaces !== undefined && !isStr(ci.replaces, 3, 400)) add("ci_invalid", `${label}: ci.replaces må være en streng`);
        if (ci.if !== undefined && !CI_IF_ALLOWED.includes(ci.if)) add("ci_invalid", `${label}: ci.if må være et tillatt uttrykk (${CI_IF_ALLOWED.join(", ")})`);
        if (ci.env !== undefined && !(isRecord(ci.env) && Object.entries(ci.env).length > 0 && Object.entries(ci.env).every(([k, v]) => Object.hasOwn(CI_ENV_ALLOWED, k) && CI_ENV_ALLOWED[k] === v))) {
          add("ci_invalid", `${label}: ci.env må være en ikke-tom delmengde av ${Object.keys(CI_ENV_ALLOWED).join(", ")} med fastsatt verdi`);
        }
        if (gate.job === null) add("ci_invalid", `${label}: ci kan bare brukes på porter med job`);
      }
    }
  }
  return problems;
}

/** Leser og validerer. Kaster `ManifestError` (aldri en delvis lastet manifest). */
export function loadManifest(path) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new ManifestError("manifest_unreadable", `kan ikke lese/tolke manifestet (${err?.code ?? err?.name ?? "feil"})`);
  }
  const problems = manifestProblems(parsed);
  if (problems.length > 0) throw new ManifestError("manifest_invalid", problems.map((p) => `${p.code}: ${p.detail}`).join("; "));
  return parsed;
}
