#!/usr/bin/env node
// WP-JX0 (HF5 JX-0, K2, JX0-05): RAPPORT over kravmatrisen `config/continuity/jx-matrix/<fase>.json`. Ren node (ingen zod, ingen ts, ingen avhengigheter, ingen nettverk, ingen skriving).
// Skriver tellinger per fase, status og WP, planens dekket/delvis/mangler/utgår (AVLEDET av statusen) og «LÅST SCOPE» (alt utenom BUILT_* og NOT_TO_BUILD) som grunnlag for leads re-estimat av effort og kost.
//   node ops/acceptance/jx-matrix-report.mjs [--json] [--root <mappe>]
// Exit: 0 = ok, 2 = matrisen kan ikke leses, har en ukjent status/fase, mangler en fasefil eller har et annet antall rader enn det pinnede (11 filer og 102 rader): aldri en stille tom eller ufullstendig rapport.
// Ærlighet: tallene er et STATUSBILDE av radene (kode og tester finnes eller ikke), ikke en måling av kjøring, kost eller nytte. Delta-prosenter og tidsanslag er bevisst IKKE oppgitt: lead setter dem.
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const STATUS_ORDER = ["BUILT_WIRED", "BUILT_DORMANT", "PARTIAL", "NOT_BUILT", "EXTERNAL", "GATED_BY_PLAN", "NOT_TO_BUILD"];
/** PINNET: antall krav per fase (samme tall som `PINNED_COUNTS` i testbiblioteket `wpjx0-matrix-lib.ts`; en test sammenligner dem). Kommandoen nekter å rapportere noe annet enn hele matrisen. */
export const PINNED_COUNTS = { G: 5, NTB: 5, JX0: 7, JX1: 10, JX2: 11, JX3: 11, JX4: 11, JX5: 15, JX6: 11, JX7: 10, JX8: 6 };
/** Planens fire ord AVLEDES av statusen (aldri en egen kolonne i matrisen). */
export const PLAN_COVERAGE = {
  BUILT_WIRED: "dekket", BUILT_DORMANT: "dekket", PARTIAL: "delvis", NOT_BUILT: "mangler", EXTERNAL: "mangler", GATED_BY_PLAN: "mangler", NOT_TO_BUILD: "utgår"
};
export const PHASE_ORDER = ["G", "NTB", "JX0", "JX1", "JX2", "JX3", "JX4", "JX5", "JX6", "JX7", "JX8"];
/** «Låst scope»: det som fortsatt krever arbeid, en port eller et eksternt steg. Bygget (BUILT_*) og forbudt (NOT_TO_BUILD) er ikke scope. */
export const isLocked = (status) => !(status.startsWith("BUILT_") || status === "NOT_TO_BUILD");

const zeroStatus = () => Object.fromEntries(STATUS_ORDER.map((s) => [s, 0]));
const zeroPlan = () => ({ dekket: 0, delvis: 0, mangler: 0, utgår: 0 });

export class MatrixError extends Error {}

/** Leser alle fasefiler i mappen. Kaster MatrixError ved manglende mappe, ugyldig JSON, ukjent fase eller ukjent status. */
export function loadMatrixDir(dir) {
  if (!existsSync(dir)) throw new MatrixError(`matrisemappen finnes ikke: ${dir}`);
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  if (files.length === 0) throw new MatrixError(`ingen fasefiler i ${dir}`);
  const phases = {};
  for (const f of files) {
    const phase = f.replace(/\.json$/, "");
    if (!PHASE_ORDER.includes(phase)) throw new MatrixError(`ukjent fase i filnavnet: ${f}`);
    let json;
    try {
      json = JSON.parse(readFileSync(join(dir, f), "utf8"));
    } catch (e) {
      throw new MatrixError(`${f}: ugyldig JSON (${String(e && e.message).slice(0, 60)})`);
    }
    if (json === null || typeof json !== "object" || !Array.isArray(json.rows)) throw new MatrixError(`${f}: mangler «rows»`);
    for (const row of json.rows) {
      if (row === null || typeof row !== "object" || typeof row.id !== "string") throw new MatrixError(`${f}: en rad mangler id`);
      if (!STATUS_ORDER.includes(row.status)) throw new MatrixError(`${f}: ${row.id} har ukjent status «${String(row.status)}»`);
    }
    phases[phase] = json.rows;
  }
  return phases;
}

const expectedIds = (phase) => Array.from({ length: PINNED_COUNTS[phase] }, (_, i) => `${phase}-${String(i + 1).padStart(2, "0")}`);

/** Kaster MatrixError hvis matrisen ikke er HELE den pinnede matrisen: en manglende fasefil, feil antall rader, en dublett, en manglende eller en ukjent id. Kalles av kommandoen (ikke av `loadMatrixDir`, som også leser delmatriser). */
export function assertPinnedMatrix(phases) {
  const problems = [];
  for (const phase of PHASE_ORDER) {
    const rows = phases[phase];
    if (rows === undefined) {
      problems.push(`fasefilen ${phase}.json mangler`);
      continue;
    }
    if (rows.length !== PINNED_COUNTS[phase]) problems.push(`fase ${phase} har ${rows.length} rader, pinnet antall er ${PINNED_COUNTS[phase]}`);
    const ids = rows.map((r) => r.id);
    for (const id of new Set(ids.filter((x, i) => ids.indexOf(x) !== i))) problems.push(`fase ${phase}: dublett rad ${id}`);
    const expected = expectedIds(phase);
    for (const id of ids) if (!expected.includes(id)) problems.push(`fase ${phase}: ukjent rad ${id}`);
    for (const id of expected) if (!ids.includes(id)) problems.push(`fase ${phase}: raden ${id} mangler`);
  }
  if (problems.length > 0) throw new MatrixError(`matrisen er ikke hele den pinnede matrisen (${PHASE_ORDER.length} filer, ${Object.values(PINNED_COUNTS).reduce((a, b) => a + b, 0)} rader): ${problems.join("; ")}`);
}

/** Ren oppsummering. Deterministisk: samme rader gir samme resultat uavhengig av lesrekkefølge. */
export function summarize(phases) {
  const by_phase = {};
  const by_status = zeroStatus();
  const plan = zeroPlan();
  const by_wp = {};
  const locked = [];
  const owner_gaps = [];
  let total = 0;
  let absence_terms = 0;
  for (const phase of PHASE_ORDER) {
    const rows = phases[phase];
    if (rows === undefined) continue;
    const entry = { total: rows.length, by_status: zeroStatus(), plan: zeroPlan(), locked: 0 };
    for (const row of [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
      total += 1;
      entry.by_status[row.status] += 1;
      by_status[row.status] += 1;
      entry.plan[PLAN_COVERAGE[row.status]] += 1;
      plan[PLAN_COVERAGE[row.status]] += 1;
      absence_terms += Array.isArray(row.absence_terms) ? row.absence_terms.length : 0;
      if (row.owner_gap) owner_gaps.push({ id: row.id, gap: row.owner_gap });
      const wp = row.wp ?? "(ingen WP)";
      const w = (by_wp[wp] ??= { total: 0, locked: 0, by_status: zeroStatus() });
      w.total += 1;
      w.by_status[row.status] += 1;
      if (isLocked(row.status)) {
        entry.locked += 1;
        w.locked += 1;
        locked.push({ id: row.id, status: row.status, wp: row.wp ?? null, label_no: row.label_no ?? "" });
      }
    }
    by_phase[phase] = entry;
  }
  const sortedWp = Object.fromEntries(Object.entries(by_wp).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return { total, by_phase, by_status, plan, by_wp: sortedWp, locked_count: locked.length, locked, owner_gaps, absence_terms };
}

const pad = (v, n) => String(v).padStart(n);
const padR = (v, n) => String(v).padEnd(n);

/** Lesbar rapport (norsk). Samme tall som `--json`. */
export function formatReport(s) {
  const lines = [];
  lines.push(`JX-kravmatrise: ${s.total} krav i ${Object.keys(s.by_phase).length} filer`);
  lines.push(`Planens ord (avledet av status): dekket ${s.plan.dekket}, delvis ${s.plan.delvis}, mangler ${s.plan.mangler}, utgår ${s.plan.utgår}`);
  lines.push(`Låst scope (alt utenom BUILT_* og NOT_TO_BUILD): ${s.locked_count} av ${s.total}`);
  lines.push("");
  lines.push(`${padR("Fase", 6)}${pad("Krav", 5)}${pad("Låst", 6)}  ${STATUS_ORDER.map((st) => pad(st, 14)).join("")}`);
  for (const [phase, e] of Object.entries(s.by_phase)) lines.push(`${padR(phase, 6)}${pad(e.total, 5)}${pad(e.locked, 6)}  ${STATUS_ORDER.map((st) => pad(e.by_status[st], 14)).join("")}`);
  lines.push(`${padR("Sum", 6)}${pad(s.total, 5)}${pad(s.locked_count, 6)}  ${STATUS_ORDER.map((st) => pad(s.by_status[st], 14)).join("")}`);
  lines.push("");
  lines.push("Låst scope per WP (rader som fortsatt krever arbeid, en port eller et eksternt steg):");
  for (const [wp, w] of Object.entries(s.by_wp)) lines.push(`  ${padR(wp, 12)} låst ${pad(w.locked, 3)} av ${pad(w.total, 3)} rader`);
  if (s.owner_gaps.length > 0) {
    lines.push("");
    lines.push(`Eierhull (ingen komponent i programindeksen eier funksjonen): ${s.owner_gaps.length}`);
    for (const g of s.owner_gaps) lines.push(`  ${g.id}: ${g.gap}`);
  }
  lines.push("");
  lines.push(`Fraværsvakten sjekker ${s.absence_terms} identifikatorer mot kildekoden (en pakke som bygger dem må oppdatere raden i samme PR).`);
  lines.push("Merk: tallene er et statusbilde av radene, ikke en måling av kjøring, kost eller nytte. Delta-prosenter og tidsanslag er bevisst ikke oppgitt: lead setter dem (JX0-05).");
  return `${lines.join("\n")}\n`;
}

function main(argv) {
  let json = false;
  let root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--json") json = true;
    else if (a === "--root") {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) {
        process.stderr.write("--root krever en mappe\n");
        return 2;
      }
      root = resolve(v);
      i += 1;
    } else {
      process.stderr.write(`ukjent valg ${a}\nbruk: node ops/acceptance/jx-matrix-report.mjs [--json] [--root <mappe>]\n`);
      return 2;
    }
  }
  try {
    const phases = loadMatrixDir(join(root, "config/continuity/jx-matrix"));
    assertPinnedMatrix(phases);
    const summary = summarize(phases);
    process.stdout.write(json ? `${JSON.stringify(summary, null, 2)}\n` : formatReport(summary));
    return 0;
  } catch (e) {
    if (e instanceof MatrixError) {
      process.stderr.write(`${e.message}\n`);
      return 2;
    }
    throw e;
  }
}

/** Er dette filen som ble startet? Sammenlignes via realpath på begge sider: et kall via en symlink (argv[1] = lenken, import.meta.url = den virkelige filen) skal kjøre kommandoen, ikke stille avslutte. */
function isEntrypoint() {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypoint()) process.exitCode = main(process.argv.slice(2));
