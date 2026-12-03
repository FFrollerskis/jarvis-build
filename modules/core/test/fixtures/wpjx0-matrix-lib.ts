import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { scanForSecrets } from "../../src/services/secret-scan.ts";
import { makeWiringChecker, type WiringChecker } from "./wpjx0-wiring-lib.ts";

/**
 * WP-JX0 (HF5 JX-0): TESTBIBLIOTEK for kravmatrisen `config/continuity/jx-matrix/<fase>.json`. Kun testkode: den strenge skjemavalideringen (ukjent felt = feil) og vaktene a-f bor HER og aldri i en runtime-flate.
 * Vaktene er rene funksjoner over (matrise, miljø): testen kjører dem mot de ekte dataene OG mot en syntetisk, gyldig matrise som deretter ødelegges med vilje (selvtest: en vakt som aldri feller noe er vakuøs).
 * Zod er ikke en avhengighet i `modules/core` (og skal ikke bli det fra en dokumentasjonspakke): `.strict()`-oppførselen er en eksplisitt nøkkelsjekk her.
 */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

export const STATUSES = ["BUILT_WIRED", "BUILT_DORMANT", "PARTIAL", "NOT_BUILT", "EXTERNAL", "GATED_BY_PLAN", "NOT_TO_BUILD"] as const;
export type Status = (typeof STATUSES)[number];
const BUILT: readonly Status[] = ["BUILT_WIRED", "BUILT_DORMANT"];

/** Planens dekket/delvis/mangler/utgår AVLEDES av statusen (aldri en egen kolonne): samme kart som `ops/acceptance/jx-matrix-report.mjs`. */
export const PLAN_COVERAGE: Readonly<Record<Status, "mangler" | "delvis" | "dekket" | "utgår">> = {
  BUILT_WIRED: "dekket", BUILT_DORMANT: "dekket", PARTIAL: "delvis", NOT_BUILT: "mangler", EXTERNAL: "mangler", GATED_BY_PLAN: "mangler", NOT_TO_BUILD: "utgår"
};

/** PINNET: antall krav per fase (gap-fila: 102 rader). Å legge til, fjerne eller dele en rad krever en bevisst endring her OG i matrisefila. */
export const PINNED_COUNTS = { G: 5, NTB: 5, JX0: 7, JX1: 10, JX2: 11, JX3: 11, JX4: 11, JX5: 15, JX6: 11, JX7: 10, JX8: 6 } as const;
export const PHASES = Object.keys(PINNED_COUNTS) as Array<keyof typeof PINNED_COUNTS>;
export const PINNED_TOTAL = 102;

/** Kjente WP-er (gap-fila del C). `wp` på en rad må være en av dem. */
export const KNOWN_WPS = [
  "WP-JX0", "WP-JX1a", "WP-JX1b", "WP-JX2a", "WP-JX2b", "WP-JX2c", "WP-JX3a", "WP-JX3b", "WP-JX4a", "WP-JX4b", "WP-JX5a", "WP-JX5b", "WP-JX5c", "WP-JX6a", "WP-JX6b", "WP-JX7a", "WP-JX7b", "WP-JX8"
] as const;

export function expectedIds(phase: string): string[] {
  const n = (PINNED_COUNTS as Record<string, number>)[phase] ?? 0;
  const pad = (i: number): string => String(i).padStart(2, "0");
  return Array.from({ length: n }, (_, i) => (phase === "G" ? `G-${pad(i + 1)}` : phase === "NTB" ? `NTB-${pad(i + 1)}` : `${phase}-${pad(i + 1)}`));
}

export interface Row {
  id: string;
  label_no: string;
  plan_ref: string;
  status: Status;
  owner_component: string | null;
  owner_gap: string | null;
  evidence: string[];
  absence_terms: string[];
  wp: string | null;
  gates: string[];
  flags: string[];
  external_steps: string[];
  pc_refs: string[];
}
export interface PhaseFile {
  schema_version: string;
  phase: string;
  rows: Row[];
}
export type Matrix = Record<string, PhaseFile>;

export const ROW_KEYS = ["id", "label_no", "plan_ref", "status", "owner_component", "owner_gap", "evidence", "absence_terms", "wp", "gates", "flags", "external_steps", "pc_refs"] as const;
const ID_RE = /^(?:G-0[1-5]|NTB-0[1-5]|JX[0-8]-(?:0[1-9]|1[0-5]))$/;
const PLAN_REF_RE = /^(?:§[0-9]{1,2}(?:\.[0-9])?|JX-[0-8])(?:, (?:§[0-9]{1,2}(?:\.[0-9])?|JX-[0-8]|D-JX-[0-9]{2}))*$/;
const PATH_RE = /^(?!\/)(?!.*\.\.)[A-Za-z0-9_@.][A-Za-z0-9_@./+-]*$/;
const TERM_RE = /^[A-Za-z_][A-Za-z0-9_.-]{3,60}$/;
export const GATE_RE = /^(?:G(?:0[1-9]|1[0-7])|ORL[0-5]|HF1-DOD-(?:0[1-9]|1[0-5]))$/;
const FLAG_RE = /^JARVIS_[A-Z0-9_]{2,60}$/;
const PC_RE = /^PC-[1-9]$/;
const COMPONENT_RE = /^[a-z][a-z0-9]*\.[a-z0-9][a-z0-9-]*$/;

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
const hasDuplicates = (xs: readonly string[]): boolean => new Set(xs).size !== xs.length;

/** Streng radvalidering (ukjent eller manglende nøkkel = feil). Returnerer lesbare feil; tom liste = gyldig. */
export function rowShapeProblems(value: unknown, where: string): string[] {
  const out: string[] = [];
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [`${where}: raden er ikke et objekt`];
  const obj = value as Record<string, unknown>;
  for (const k of Object.keys(obj)) if (!(ROW_KEYS as readonly string[]).includes(k)) out.push(`${where}: ukjent felt «${k}» (strengt skjema)`);
  for (const k of ROW_KEYS) if (!(k in obj)) out.push(`${where}: mangler felt «${k}»`);
  if (out.length > 0) return out;
  const str = (k: string, min: number, max: number): void => {
    const v = obj[k];
    if (typeof v !== "string" || v.length < min || v.length > max) out.push(`${where}.${k}: streng ${min}..${max} tegn kreves`);
  };
  if (typeof obj["id"] !== "string" || !ID_RE.test(obj["id"])) out.push(`${where}.id: ugyldig krav-ID`);
  str("label_no", 12, 90);
  if (typeof obj["plan_ref"] !== "string" || !PLAN_REF_RE.test(obj["plan_ref"])) out.push(`${where}.plan_ref: fase og D-JX-id, ingen sidetall (fikk «${String(obj["plan_ref"])}»)`);
  if (!(STATUSES as readonly unknown[]).includes(obj["status"])) out.push(`${where}.status: ukjent status`);
  const oc = obj["owner_component"];
  const og = obj["owner_gap"];
  if (!(oc === null || (typeof oc === "string" && COMPONENT_RE.test(oc)))) out.push(`${where}.owner_component: komponent-id eller null`);
  if (!(og === null || (typeof og === "string" && og.length >= 12 && og.length <= 200))) out.push(`${where}.owner_gap: tekst 12..200 eller null`);
  if ((oc === null) === (og === null)) out.push(`${where}: nøyaktig én av owner_component og owner_gap er satt`);
  const arr = (k: string, max: number, ok: (s: string) => boolean, what: string): void => {
    const v = obj[k];
    if (!isStringArray(v) || v.length > max || !v.every(ok)) out.push(`${where}.${k}: liste med høyst ${max} ${what}`);
    else if (hasDuplicates(v)) out.push(`${where}.${k}: duplikater`);
  };
  arr("evidence", 8, (s) => PATH_RE.test(s), "repo-stier");
  arr("absence_terms", 4, (s) => TERM_RE.test(s), "identifikatorer");
  arr("gates", 6, (s) => GATE_RE.test(s), "port-ID-er (G01-G17, ORL0-ORL5, HF1-DOD-nn)");
  arr("flags", 4, (s) => FLAG_RE.test(s), "JARVIS_*-flagg");
  arr("external_steps", 3, (s) => s.length >= 8 && s.length <= 140, "eksterne steg (8..140 tegn)");
  arr("pc_refs", 3, (s) => PC_RE.test(s), "PC-referanser");
  const wp = obj["wp"];
  if (!(wp === null || typeof wp === "string")) out.push(`${where}.wp: WP-navn eller null`);
  return out;
}

export interface Env {
  root: string;
  exists(path: string): boolean;
  /** Finnes stien og er den en FIL (ikke en katalog)? Teststier og BUILT_WIRED-evidens krever en fil. */
  isFile(path: string): boolean;
  /** Repo-relative stier til komponent-skjervene (`config/program/components/<id>.json`): id -> avhengighets-id-er. */
  components: Map<string, string[]>;
  gateIds: Set<string>;
  /** Kildefiler under apps|modules|packages|ops|infra UTEN test-mapper (test/, tests/, __tests__/, fixtures/) og utenom rotens `config/` (foreldelsesvakten). */
  sources(): Array<{ path: string; text: string }>;
  /** Er EVIDENS-FILEN koblet til noe utenfor sin modul? FIL-nivå: filen finnes og en kildefil utenfor modulen importerer noe den eksporterer (se wpjx0-wiring-lib.ts). Falsk for filer som ikke finnes. */
  hasOutsideImporter(evidencePath: string): boolean;
}

/** Kataloger som aldri skannes: avhengigheter, byggeutdata, git og testkode. Merk: kataloger kalt `config`, `var` eller `out` INNE i en kilde-mappe skannes (kode kan bo der); rotens `config/` er ikke under toppmappene. */
const SKIP_DIRS = new Set(["node_modules", "dist", "coverage", ".git", ".claude", "test", "tests", "__tests__", "fixtures"]);
const SOURCE_EXT = /\.(?:ts|tsx|mts|cts|js|mjs|cjs|sql|sh|yml|yaml|html|json|py)$/;
const TEST_FILE = /\.(?:test|spec)\./;
export const SOURCE_TOP_DIRS = ["apps", "modules", "packages", "ops", "infra"] as const;

function walkSources(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    let st;
    try {
      st = statSync(abs);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      if (!SKIP_DIRS.has(name)) walkSources(abs, out);
    } else if (SOURCE_EXT.test(name) && !TEST_FILE.test(name)) out.push(abs);
  }
}

export function loadSourceFiles(root: string): Array<{ path: string; text: string }> {
  const files: string[] = [];
  for (const top of SOURCE_TOP_DIRS) {
    try {
      walkSources(join(root, top), files);
    } catch {
      /* katalogen finnes ikke */
    }
  }
  return files.sort().map((f) => ({ path: relative(root, f).split("\\").join("/"), text: readFileSync(f, "utf8") }));
}

export function readJsonFile(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

const cachedSourcesByRoot = new Map<string, Array<{ path: string; text: string }>>();

/** Det virkelige repoet. Kildene leses én gang per rot og testprosess. */
export function realEnv(root: string = ROOT): Env {
  let checker: WiringChecker | undefined;
  let infraTexts: string[] | undefined;
  const compDir = join(root, "config/program/components");
  const components = new Map<string, string[]>();
  for (const f of readdirSync(compDir).filter((n) => n.endsWith(".json"))) {
    const j = readJsonFile(join(compDir, f)) as { component_id: string; dependencies: Array<{ component_id: string }> };
    components.set(j.component_id, j.dependencies.map((d) => d.component_id));
  }
  const gateIds = new Set<string>();
  for (const sub of ["gates", "orl"]) for (const f of readdirSync(join(root, "config/program", sub)).filter((n) => n.endsWith(".json"))) gateIds.add(f.replace(/\.json$/, ""));
  const sources = (): Array<{ path: string; text: string }> => {
    let s = cachedSourcesByRoot.get(root);
    if (s === undefined) {
      s = loadSourceFiles(root);
      cachedSourcesByRoot.set(root, s);
    }
    return s;
  };
  return {
    root,
    exists: (p) => existsSync(join(root, p)),
    components,
    gateIds,
    sources,
    isFile: (p) => {
      try {
        return statSync(join(root, p)).isFile();
      } catch {
        return false;
      }
    },
    hasOutsideImporter: (evidencePath: string): boolean => (checker ??= makeWiringChecker(root, sources(), () => (infraTexts ??= loadInfraTexts(root)))).isWired(evidencePath)
  };
}

/** En app startes som compose-tjeneste: koblingen er at en fil under infra/ (Dockerfile COPY, build-kontekst, compose) peker på katalogen. */
function loadInfraTexts(root: string): string[] {
  const out: string[] = [];
  const stack = [join(root, "infra")];
  while (stack.length > 0) {
    const d = stack.pop() as string;
    let names: string[] = [];
    try {
      names = readdirSync(d);
    } catch {
      continue;
    }
    for (const n of names) {
      const abs = join(d, n);
      let st;
      try {
        st = statSync(abs);
      } catch {
        continue;
      }
      if (st.isDirectory()) stack.push(abs);
      else if (/(?:Dockerfile|\.ya?ml)$/.test(n)) out.push(readFileSync(abs, "utf8"));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Vakt (a): PINNET sett av ID-er og tall per fase
export function pinViolations(matrix: Matrix): string[] {
  const out: string[] = [];
  const all: string[] = [];
  for (const phase of PHASES) {
    const file = matrix[phase];
    if (file === undefined) {
      out.push(`fase ${phase}: filen mangler`);
      continue;
    }
    const ids = file.rows.map((r) => r.id);
    all.push(...ids);
    const expected = expectedIds(phase);
    if (ids.length !== (PINNED_COUNTS as Record<string, number>)[phase]) out.push(`fase ${phase}: ${ids.length} rader, pinnet antall er ${(PINNED_COUNTS as Record<string, number>)[phase]}`);
    const dup = ids.filter((id, i) => ids.indexOf(id) !== i);
    for (const d of new Set(dup)) out.push(`fase ${phase}: dublett rad ${d}`);
    for (const id of ids) if (!expected.includes(id)) out.push(`fase ${phase}: ukjent rad ${id}`);
    for (const id of expected) if (!ids.includes(id)) out.push(`fase ${phase}: raden ${id} er fjernet`);
    if (file.phase !== phase) out.push(`fase ${phase}: filens «phase»-felt er «${file.phase}»`);
    if (ids.join("|") !== [...ids].sort().join("|")) out.push(`fase ${phase}: radene er ikke sortert på id`);
  }
  for (const phase of Object.keys(matrix)) if (!(PHASES as string[]).includes(phase)) out.push(`ukjent fase ${phase}`);
  if (all.length !== PINNED_TOTAL) out.push(`totalt ${all.length} rader, pinnet ${PINNED_TOTAL}`);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
/** En TESTFIL: navnet har `.test.` eller `.spec.` før filendelsen, og filen må finnes (`env.isFile`). En katalog som heter test/ er ingen teststi, og en fixtur i en testmappe er heller ingen test. */
const isTestFileName = (p: string): boolean => /\.(?:test|spec)\.[A-Za-z0-9]+$/.test(p);
const inTestDir = (p: string): boolean => /(?:^|\/)(?:tests?|__tests__|fixtures)\//.test(p);
export const FORBIDDEN_WORD = "VERIFIED";

function stringsOf(row: Row): string[] {
  return [row.id, row.label_no, row.plan_ref, row.owner_component ?? "", row.owner_gap ?? "", row.wp ?? "", ...row.evidence, ...row.absence_terms, ...row.gates, ...row.flags, ...row.external_steps, ...row.pc_refs];
}

// Vakt (b): ærlighet
export function honestyViolations(rows: readonly Row[], env: Env): string[] {
  const out: string[] = [];
  for (const r of rows) {
    for (const s of stringsOf(r)) if (s.includes(FORBIDDEN_WORD)) out.push(`${r.id}: ordet ${FORBIDDEN_WORD} er forbudt i matrisen (ingenting er verifisert uten et kjørt artefakt)`);
    for (const p of r.evidence) if (!env.exists(p)) out.push(`${r.id}: evidens-stien finnes ikke: ${p}`);
    const built = BUILT.includes(r.status);
    if (built || r.status === "PARTIAL") {
      if (r.evidence.length === 0) out.push(`${r.id}: ${r.status} krever evidens-stier`);
      if (!r.evidence.some((p) => isTestFileName(p) && env.isFile(p))) out.push(`${r.id}: ${r.status} krever en eksisterende teststi i evidensen (en FIL med .test. eller .spec. i navnet; en katalog eller fixtur teller ikke)`);
    }
    if (r.status === "BUILT_WIRED") {
      const sources = r.evidence.filter((p) => !isTestFileName(p) && !inTestDir(p) && /\.(?:ts|mts|mjs|js)$/.test(p));
      if (!sources.some((p) => env.hasOutsideImporter(p))) out.push(`${r.id}: BUILT_WIRED krever en importør utenfor modulen (ingen funnet for ${sources.join(", ") || "ingen kildefil i evidensen"})`);
    }
    if (built && r.absence_terms.length > 0) out.push(`${r.id}: ${r.status} kan ikke ha absence_terms (noe som er bygget er ikke fraværende)`);
    if ((r.status === "NOT_BUILT" || r.status === "GATED_BY_PLAN") && (r.absence_terms.length < 1 || r.absence_terms.length > 4)) out.push(`${r.id}: ${r.status} krever 1-4 absence_terms`);
  }
  return out;
}

// Vakt (c): eier-komponent finnes i indeksen; `jx.*` avhenger av sin basis (JX UTVIDER)
export function ownerViolations(rows: readonly Row[], env: Env): string[] {
  const out: string[] = [];
  for (const r of rows) {
    if (r.owner_component !== null && !env.components.has(r.owner_component)) out.push(`${r.id}: owner_component ${r.owner_component} finnes ikke i config/program/components`);
  }
  return out;
}
export function jxBaseViolations(components: Map<string, string[]>, jxBases: Record<string, string[]>): string[] {
  const out: string[] = [];
  const jx = [...components.keys()].filter((id) => id.startsWith("jx."));
  for (const id of jx) {
    const bases = jxBases[id];
    if (bases === undefined || bases.length === 0) out.push(`${id}: mangler basis i single-owner.json (jx_bases): JX utvider, så hver jx.*-skjerv må navngi basisen`);
    else for (const b of bases) if (!(components.get(id) ?? []).includes(b)) out.push(`${id}: avhenger ikke av basis ${b} (dependencies)`);
  }
  for (const id of Object.keys(jxBases)) if (!components.has(id)) out.push(`jx_bases navngir ${id}, som ikke finnes i indeksen`);
  return out;
}

// Vakt (d): WP, porter, NTB-regel, eksterne steg
export function structureViolations(rows: readonly Row[], env: Env, prohibitionIds: readonly string[]): string[] {
  const out: string[] = [];
  for (const r of rows) {
    const needWp = r.status === "NOT_BUILT" || r.status === "PARTIAL";
    if (needWp && r.wp === null) out.push(`${r.id}: ${r.status} krever wp`);
    if (r.wp !== null && !(KNOWN_WPS as readonly string[]).includes(r.wp)) out.push(`${r.id}: wp ${r.wp} finnes ikke i den kjente WP-lista`);
    if ((r.status === "GATED_BY_PLAN" || r.status === "EXTERNAL") && r.gates.length === 0 && r.external_steps.length === 0) out.push(`${r.id}: ${r.status} krever gates eller external_steps`);
    for (const g of r.gates) if (!/^HF1-DOD-/.test(g) && !env.gateIds.has(g)) out.push(`${r.id}: porten ${g} finnes ikke i config/program/gates eller orl`);
    const isNtb = r.id.startsWith("NTB-");
    if (isNtb !== (r.status === "NOT_TO_BUILD")) out.push(`${r.id}: NOT_TO_BUILD hører til NTB-radene (og alle NTB-rader er NOT_TO_BUILD)`);
    if (r.status === "NOT_TO_BUILD") {
      if (!prohibitionIds.includes(r.id)) out.push(`${r.id}: NOT_TO_BUILD peker ikke på en NTB-regel i single-owner.json (prohibitions)`);
      if (r.wp !== null || r.gates.length > 0) out.push(`${r.id}: en forbudt ting har verken wp eller gates`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Vakt (e): personvern. Repoet er OFFENTLIG: ingen personnavn, selskapsnavn, adresser, kontoer eller kontaktinfo. Ingen navn står i denne fila: stor forbokstav i fritekst er forbudt med mindre ordet står i ALLOW (tekniske termer).
const cp = (...codes: number[]): string => String.fromCodePoint(...codes);
const range = (a: number, b: number): string => `${cp(a)}-${cp(b)}`;
/** Kontrolltegn, retnings-/formateringstegn og usynlige tegn (bygd med String.fromCodePoint, aldri som \\u-escapes i kilden). */
export const INVISIBLE_RE = new RegExp(`[${range(0, 8)}${cp(0x0b, 0x0c)}${range(0x0e, 0x1f)}${range(0x7f, 0x9f)}${range(0x200b, 0x200f)}${range(0x202a, 0x202e)}${range(0x2060, 0x2064)}${range(0x2066, 0x2069)}${cp(0xfeff)}]`);
const PRIVACY_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["e-postadresse", /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/],
  ["telefonnummer", /(?:\+|00)\d[\d ]{7,}|\b\d{3}[ ]?\d{2}[ ]?\d{3}\b|\b\d{2}[ ]\d{2}[ ]\d{2}[ ]\d{2}\b/],
  ["kontonummer/IBAN", /\b\d{4}[. ]?\d{2}[. ]?\d{5}\b|\b[A-Z]{2}\d{2}[ ]?[A-Z0-9]{4}[ ]?\d{4}/],
  ["organisasjonsnummer", /\b\d{9}\b/],
  ["URL", /\bhttps?:\/\//i],
  ["IP-adresse", /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/],
  ["gateadresse", /\b[A-ZÆØÅa-zæøå]+(?:gate|gata|vei|veien|vegen|allé|plass|torg)\s+\d+/i],
  ["postnummer og sted", /\b\d{4}\s+[A-ZÆØÅ][a-zæøå]{2,}/]
];
const DENY_WORDS = /\b(?:pappa|mamma|svigerfar|bestefar|onkel|tante)\b/i;
/** Tekniske termer og produktnavn i repoet som får stå med stor forbokstav (alfabetisk; kun ord som faktisk brukes). Alt annet med stor forbokstav (utenom første ord i en setning og forkortelser) er et mulig navn. */
export const CAPITAL_ALLOW = new Set(["Business", "DoD", "Gateway", "Graph", "Jarvis", "OAuth", "Router", "Today", "Voice"]);
/**
 * LUKKET liste over ord som kan stå FØRST i en etikett, et eierhull eller et eksternt steg (og etter punktum). Første ord er ikke unntatt fra navnesjekken: et enkeltnavn eller selskapsnavn først i en etikett må ikke passere.
 * Sortert (kodepunkt-rekkefølge), uten duplikater, og hvert ord er et vanlig norsk ord eller et teknisk begrep. Et nytt førsteord er en bevisst endring her (og synlig i review).
 */
export const SENTENCE_START_LIST: readonly string[] = [
  "Adaptivt", "Akseptanse", "Aktive", "Aldri", "Alle", "Attribusjon", "Avgrenset", "Baseline", "Beskrivelsen", "Core", "Dashbordet", "Degradert", "Direkte", "Dokumentert", "Døgnkontinuerlig", "Effekt", "Effektvisning",
  "En", "Etter", "Eval", "Feil", "Forpliktelsesmotoren", "Hendelser", "Hundre", "Hver", "Identitets", "Importerte", "Importgate", "Ingen", "Innhentings", "Innkommende", "Inventar", "Kaosscenarier", "Kartlegging",
  "Kontrollflaten", "Kravmatrise", "Kun", "Kundeoppslag", "Kunnskapshulldetektor", "Minst", "Målhierarkiet", "Måling", "Målt", "Nettverks", "Nød", "Onboarding", "Pause", "Pilot", "Portefølje", "Programindeksen",
  "Prøvekjøring", "Regler", "Research", "Reuse", "Runbooks", "Samme", "Samtaleobjekt", "Seks", "Selv", "Selvmodellen", "Separat", "Sletting", "Status", "Stemme", "Stille", "Strangler", "Søk", "Tapte",
  "Telefoniadapter", "Telefonileverandør", "Tenant", "Tilkoblingsveiviser", "Tilstandsmaskin", "Tilstedeværelse", "Tjue", "Tolkningen", "Transkript", "Utgående", "Utsettelse", "Varige", "Ved", "Vertsmaskinen",
  "Åpne", "Åtte", "Én"
];
export const SENTENCE_START_WORDS: ReadonlySet<string> = new Set(SENTENCE_START_LIST);
/** Selskapsform etter et navn (Navn AS, Navn Ltd): kan avsløre et selskapsnavn selv når navnet står først eller er skrevet med små bokstaver. */
const COMPANY_FORM = /\b[\p{L}][\p{L}0-9-]*\s+(?:AS|ASA|ANS|DA|NUF|BA|SA|KS|Ltd|Inc|GmbH|LLC|AB|Oy|ApS|A\/S)\b/u;
/** Filnavn med stor forbokstav som er vanlige i repoer (ingen personer eller selskaper). */
const PATH_CAPITAL_ALLOW: ReadonlySet<string> = new Set(["Dockerfile", "Makefile"]);
const FREE_TEXT_KEYS = ["label_no", "owner_gap"] as const;

/**
 * Planmarkører: tegn og ord som avslører at en tekst er hentet fra en plan (sitat, paragraf, sidetall, kolonne- og overskriftsord). Egen formulering trenger dem aldri. Vakten leser aldri plantekst
 * (den finnes ikke i repoet): den feller kun formen, og den ordrette sammenligningen mot planene gjøres utenfor repoet av den som har dem (reviewerens shingle-skann).
 */
const QUOTE_CHAR_RE = new RegExp(`["${cp(0xab)}${cp(0xbb)}${range(0x201c, 0x201f)}]`);
const PLAN_MARKER_RE = /§|\b(?:side|s\.|p\.|pp\.)\s*\d|\b(?:kapittel|avsnitt|kolonne|overskrift|masterplan|sitat)/i;
/** De fire dekningsordene er planens kolonnenavn: ett ord alene er vanlig norsk, men to eller flere i samme tekst er en kolonneliste. */
const COVERAGE_WORD_RE = /(?<![\p{L}])(?:dekket|delvis|mangler|utgår)(?![\p{L}])/giu;
export const MAX_LABEL_WORDS = 16;
export const MAX_LABEL_COMMAS = 5;

export function planMarkerProblems(text: string, isLabel: boolean): string[] {
  const out: string[] = [];
  if (QUOTE_CHAR_RE.test(text)) out.push("sitattegn");
  if (PLAN_MARKER_RE.test(text)) out.push("planmarkør (paragraf, sidetall, kolonne-, kapittel- eller overskriftsord)");
  if (new Set((text.match(COVERAGE_WORD_RE) ?? []).map((w) => w.toLowerCase())).size >= 2) out.push("liste over planens dekningskolonner");
  if (isLabel) {
    if (text.split(/\s+/).filter((w) => w.length > 0).length > MAX_LABEL_WORDS) out.push(`etikett over ${MAX_LABEL_WORDS} ord`);
    if (text.split(",").length - 1 > MAX_LABEL_COMMAS) out.push(`oppramsing med over ${MAX_LABEL_COMMAS + 1} ledd (ligner en kopiert liste)`);
  }
  return out;
}

export function privacyViolations(rows: readonly Row[]): string[] {
  const out: string[] = [];
  for (const r of rows) {
    // Rå strenger (ikke JSON.stringify: den skriver kontrolltegn under 0x20 som escape-sekvenser og skjuler dem for tegnklassen).
    const raw = stringsOf(r);
    if (raw.some((s) => INVISIBLE_RE.test(s))) out.push(`${r.id}: kontroll-, retnings- eller usynlige tegn i raden`);
    if (scanForSecrets(raw.join("\n")).findings.length > 0) out.push(`${r.id}: raden ligner en hemmelighet (felles skanner)`);
    const texts = [...FREE_TEXT_KEYS.map((k) => r[k] ?? ""), ...r.external_steps];
    for (const t of [...texts, r.plan_ref, ...r.evidence]) {
      for (const [name, re] of PRIVACY_PATTERNS) if (re.test(t)) out.push(`${r.id}: ${name} i «${t.slice(0, 40)}»`);
      if (DENY_WORDS.test(t)) out.push(`${r.id}: personlig slektskapsord i «${t.slice(0, 40)}» (bruk generiske betegnelser: eier, ekstern pilot-tenant)`);
    }
    for (const [i, t] of [r.label_no, r.owner_gap ?? "", ...r.external_steps].entries()) {
      for (const p of planMarkerProblems(t, i === 0)) out.push(`${r.id}: ${p} i «${t.slice(0, 40)}» (skriv egen, kort formulering)`);
    }
    for (const t of texts) {
      if (COMPANY_FORM.test(t)) out.push(`${r.id}: selskapsform (AS, ASA, Ltd, Inc ...) etter et navn i «${t.slice(0, 40)}» (skriv generisk: ekstern tenant, leverandør)`);
      const tokens = t.split(/(\s+)/);
      let startOfSentence = true;
      for (const raw of tokens) {
        if (/^\s*$/.test(raw)) continue;
        const word = raw.replace(/^[«»"'([]+|[«»"')\],.;:!?]+$/g, "");
        const sentenceEnd = /[.!?]$/.test(raw);
        const isFirst = startOfSentence;
        startOfSentence = sentenceEnd;
        if (word.length < 2) continue;
        // Sammensatte ord (CRM-mappen, V2-push, HF1-DoD) sjekkes del for del: hver del med stor forbokstav må være en forkortelse/ID (stor bokstav og tall) eller stå i listen.
        // Første ord i en tekst eller setning er IKKE unntatt: det må stå på den lukkede listen over godkjente setningsstarter (et enkeltnavn eller selskapsnavn først i en etikett ville ellers passert).
        word.split("-").forEach((part, partIndex) => {
          if (part.length < 2 || !/^\p{Lu}/u.test(part)) return;
          if (/^[\p{Lu}0-9][\p{Lu}0-9_./+]*$/u.test(part)) return; // forkortelser (PC, GPU, CRM, NAS)
          if (/[0-9]/.test(part)) return; // ID-er (V2, HF1, G04)
          if (CAPITAL_ALLOW.has(part)) return;
          if (isFirst && partIndex === 0) {
            if (SENTENCE_START_WORDS.has(part)) return;
            out.push(`${r.id}: «${part}» står først i en tekst eller setning og er ikke på listen over godkjente setningsstarter (mulig navn; skriv generisk, eller legg ordet bevisst til i SENTENCE_START_WORDS)`);
            return;
          }
          out.push(`${r.id}: «${part}» har stor forbokstav og står ikke i listen over tekniske termer (mulig navn; skriv generisk)`);
        });
      }
    }
    // Identifikatorer: absence_terms er små bokstaver med understrek (eller et STORE_BOKSTAVER-flagg): PascalCase/camelCase-deler kan skjule et navn (KariNordmann).
    for (const term of r.absence_terms) if (!/^(?:[a-z][a-z0-9_.-]*|[A-Z][A-Z0-9_]*)$/.test(term)) out.push(`${r.id}: absence_term «${term}» må være små bokstaver med understrek (eller et STORE_BOKSTAVER-flagg): store bokstaver midt i et ord kan skjule et navn`);
    // Evidens-stier: ingen bokstavdel med stor forbokstav og blandet bokstavtype (Navn-avtale.md), unntatt kjente filnavn.
    for (const p of r.evidence) for (const seg of p.split(/[/._-]+/)) {
      if (seg.length < 2 || !/^\p{Lu}/u.test(seg) || /^[\p{Lu}0-9]+$/u.test(seg) || PATH_CAPITAL_ALLOW.has(seg)) continue;
      out.push(`${r.id}: evidens-stien «${p.slice(0, 60)}» har en bokstavdel «${seg}» med stor forbokstav (mulig navn)`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Vakt (f): foreldelse. Et absence_term som nå finnes i kildefilene betyr at en pakke har bygget det raden kaller «mangler»: oppdater raden i SAMME PR.
/** Sammenligningsform: små bokstaver uten understrek og bindestrek, så `call_session`, `callSession`, `CallSession`, `CALL_SESSION` og `call-session` er samme identifikator (et nytt navn i en annen skrivemåte slipper ikke gjennom). */
export const identForm = (s: string): string => s.toLowerCase().replace(/[_-]/g, "");

export function stalenessViolations(rows: readonly Row[], env: Env): string[] {
  const out: string[] = [];
  const sources = env.sources().map((s) => ({ ...s, form: identForm(s.text) }));
  for (const r of rows) {
    for (const term of r.absence_terms) {
      const want = identForm(term);
      for (const s of sources) {
        if (!s.form.includes(want)) continue;
        const line = s.text.split("\n").findIndex((l) => identForm(l).includes(want)) + 1;
        out.push(`${r.id} (${r.status}): «${term}» finnes nå i ${s.path}:${line > 0 ? line : 1}. Oppdater raden (status, evidens, absence_terms) i SAMME PR som bygget`);
        break;
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
export const PHASE_FILES = PHASES.map((p) => `${p}.json`);

export function loadMatrix(root: string = ROOT): { matrix: Matrix; problems: string[] } {
  const dir = join(root, "config/continuity/jx-matrix");
  const problems: string[] = [];
  const matrix: Matrix = {};
  let present: string[] = [];
  try {
    present = readdirSync(dir).sort();
  } catch {
    return { matrix, problems: [`mappen config/continuity/jx-matrix finnes ikke`] };
  }
  for (const f of present) if (!PHASE_FILES.includes(f)) problems.push(`uventet fil i jx-matrix: ${f}`);
  for (const f of PHASE_FILES) {
    if (!present.includes(f)) {
      problems.push(`filen ${f} mangler`);
      continue;
    }
    let json: unknown;
    try {
      json = readJsonFile(join(dir, f));
    } catch (e) {
      problems.push(`${f}: ugyldig JSON (${(e as Error).message.slice(0, 80)})`);
      continue;
    }
    if (typeof json !== "object" || json === null || Array.isArray(json)) {
      problems.push(`${f}: filen er ikke et objekt med schema_version, phase og rows`);
      continue;
    }
    const obj = json as { schema_version?: unknown; phase?: unknown; rows?: unknown };
    for (const k of Object.keys(obj).filter((key) => !["schema_version", "phase", "rows"].includes(key))) problems.push(`${f}: ukjent toppnivåfelt «${k}»`);
    if (obj.schema_version !== "1.0.0") problems.push(`${f}: schema_version må være «1.0.0»`);
    if (typeof obj.phase !== "string" || !Array.isArray(obj.rows)) {
      problems.push(`${f}: mangler phase eller rows`);
      continue;
    }
    let ok = true;
    (obj.rows as unknown[]).forEach((row, i) => {
      const p = rowShapeProblems(row, `${f}[${i}]`);
      if (p.length > 0) {
        ok = false;
        problems.push(...p);
      }
    });
    if (ok) matrix[f.replace(/\.json$/, "")] = { schema_version: "1.0.0", phase: obj.phase, rows: obj.rows as Row[] };
  }
  return { matrix, problems };
}

export const allRows = (matrix: Matrix): Row[] => PHASES.flatMap((p) => matrix[p]?.rows ?? []);
