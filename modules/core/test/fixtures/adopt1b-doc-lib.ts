import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * WP-ADOPT1b: grunnbibliotek for de mekaniske dokumentvaktene (adopsjonen D-523 og de delte registrene). Kun testkode.
 * Vaktene (adopt1b-*.test.ts) er rene funksjoner over et `Env` (dokumentene som tekst + `exists` + komponent-id-er): testene kjører dem mot de ekte
 * dokumentene (forventet: ingen funn) OG mot et kopi-miljø der én ting er ødelagt med vilje (`mutate`; selvtest: en vakt som aldri feller noe er vakuøs).
 * Vaktene LESER bare. Dokumentene vedlikeholdes av lead; en vakt som feller etter en lovlig dokumentendring skal få den lovlige endringen forklart i
 * feilmeldingen, ikke svekkes stille.
 */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

/** Dokumentene vaktene leser (relative stier fra repo-roten). */
export const PATHS = {
  claude: "CLAUDE.md",
  adr: "docs/remediation/ADR-001-dokumenthierarki.md",
  decisions: "docs/DECISIONS_AND_ASSUMPTIONS.md",
  questions: "docs/OPEN_QUESTIONS.md",
  ledger: "docs/remediation/FINDINGS_LEDGER.md",
  status: "docs/PROJECT_STATUS.md",
  conflicts: "docs/PROGRAM_CONFLICTS.md",
  owner: "docs/OWNER_ACTIONS_HF1_HF2.md",
  matrix: "docs/CLOSURE_MATRIX_HF1_HF2.md",
  manifest: "config/program/manifest.json",
  canonical: "docs/CANONICAL_SPEC.md",
  security: "docs/SECURITY_MODEL.md",
  integrations: "docs/INTEGRATIONS.md",
  deployment: "docs/DEPLOYMENT_STRATEGY.md",
  voice: "docs/VOICE_ARCHITECTURE.md",
  memory: "docs/MEMORY_ARCHITECTURE.md"
} as const;
export type DocKey = keyof typeof PATHS;
export type DocSet = Readonly<Record<DocKey, string>>;

export interface Env {
  readonly docs: DocSet;
  /** Finnes stien (relativ til repo-roten)? */
  readonly exists: (rel: string) => boolean;
  /** Komponent-id-ene i `config/program/components/` (filnavn uten `.json`). */
  readonly componentIds: ReadonlySet<string>;
  /** Filnavn i `docs/runbooks/` (kun navn). */
  readonly runbooks: readonly string[];
  /** Tekst fra en fil i repoet (selvtester kan overstyre). */
  readonly read: (rel: string) => string | null;
}

export const lf = (s: string): string => s.replace(/\r\n?/g, "\n");
export const sha256Hex = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");

/** Blokknormalisering (seksjonshash): LF, ingen etterhengende blanke tegn per linje, ingen ledende eller etterfølgende blanke linjer. */
export function normalizeBlock(s: string): string {
  const out = lf(s).split("\n").map((l) => l.replace(/[ \t]+$/, ""));
  while (out.length > 0 && out[0] === "") out.shift();
  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  return out.join("\n");
}

/** Setningsnormalisering (setningshash): all blank (også linjeskift) blir ett mellomrom. */
export const collapseWhitespace = (s: string): string => s.replace(/\s+/g, " ").trim();

export function loadEnv(root: string = ROOT): Env {
  const docs = {} as Record<DocKey, string>;
  for (const k of Object.keys(PATHS) as DocKey[]) docs[k] = lf(readFileSync(join(root, PATHS[k]), "utf8"));
  const compDir = join(root, "config/program/components");
  const componentIds = new Set(readdirSync(compDir).filter((f) => f.endsWith(".json")).map((f) => f.replace(/\.json$/, "")));
  const runbooks = readdirSync(join(root, "docs/runbooks")).filter((f) => f.endsWith(".md"));
  return {
    docs,
    exists: (rel) => existsSync(join(root, rel)),
    componentIds,
    runbooks,
    read: (rel) => (existsSync(join(root, rel)) ? lf(readFileSync(join(root, rel), "utf8")) : null)
  };
}

/** Alle markdown-filer under `docs/` (rekursivt) og i repo-roten, med tekst. */
export function allMarkdown(root: string = ROOT): Array<{ rel: string; text: string }> {
  const out: Array<{ rel: string; text: string }> = [];
  const walk = (relDir: string): void => {
    for (const entry of readdirSync(join(root, relDir), { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const rel = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (relDir === "" && entry.name !== "docs") continue;
        walk(rel);
      } else if (entry.name.endsWith(".md")) out.push({ rel, text: lf(readFileSync(join(root, rel), "utf8")) });
    }
  };
  walk("");
  return out;
}

/** Tillegg til meldingen når et ordrett anker i en selvtest ikke finnes: ankeret er festet tekst som er endret med en D-beslutning, og da bytter man ankeret sammen med pinnen. */
const ANCHOR_HINT = "Er den festede teksten endret med en D-beslutning, bytt ankeret i selvtesten sammen med pinnen (runbook WPADOPT1B_DOC_GUARDS §3, ledd 4).";

/** Selvtest-hjelper: kopi av miljøet der `from` (må finnes NØYAKTIG én gang) er byttet med `to`. Kaster hvis `from` ikke finnes: en selvtest som ikke endret noe er vakuøs. */
export function mutate(env: Env, key: DocKey, from: string, to: string): Env {
  const text = env.docs[key];
  const first = text.indexOf(from);
  if (first < 0) throw new Error(`selvtest: «${from.slice(0, 60)}» finnes ikke i ${PATHS[key]}. ${ANCHOR_HINT}`);
  if (text.indexOf(from, first + 1) >= 0) throw new Error(`selvtest: «${from.slice(0, 60)}» finnes mer enn én gang i ${PATHS[key]}`);
  return { ...env, docs: { ...env.docs, [key]: text.slice(0, first) + to + text.slice(first + from.length) } };
}

/**
 * Selvtest-hjelper: kopi av miljøet der den ENE linjen som begynner med `prefix` er endret av `fn`. Kaster hvis ikke nøyaktig én linje begynner med prefikset, og (fiksrunde 2, L-1) hvis `fn` ikke endret linjen:
 * en erstatning som ikke traff ga før en selvtest som testet det uendrede dokumentet og feilet (eller besto) av feil grunn. Samme regel som `mapWhere`, `mapAt` og `editMatch`.
 */
export function mapLine(env: Env, key: DocKey, prefix: string, fn: (line: string) => string): Env {
  const lines = env.docs[key].split("\n");
  const hits = lines.map((l, i) => ({ l, i })).filter((x) => x.l.startsWith(prefix));
  if (hits.length !== 1) throw new Error(`selvtest: ${hits.length} linjer begynner med «${prefix.slice(0, 40)}» i ${PATHS[key]} (skal være nøyaktig én)`);
  return replaceLine(env, key, lines, hits[0]!.i, fn);
}

/** Verdien, eller en tydelig feil: en selvtest finner stedet sitt ut fra struktur, og registeret har ikke lenger et slikt sted (selvtesten må da tilpasses bevisst, ikke slettes stille). */
export function need<T>(v: T | undefined | null, what: string): T {
  if (v === undefined || v === null) throw new Error(`selvtest: dokumentet har ikke ${what}; selvtesten må tilpasses bevisst`);
  return v;
}

/** Kopi av miljøet der hele dokumentet er byttet (selvtester som bygger dokumentet programmatisk). */
export function withDoc(env: Env, key: DocKey, text: string): Env {
  return { ...env, docs: { ...env.docs, [key]: text } };
}

/**
 * Selvtest-hjelper for VOLATILE tekster (tellere, statuslinjer, antall rader): kopi av miljøet der den ENE linjen som oppfyller `pred` er byttet med `fn(linje)` (som kan gi flere linjer).
 * Selvtesten finner stedet ut fra strukturen i stedet for å pinne en setning, slik at en vanlig oppdatering av registeret (nytt tall, ny rad) ikke gjør selvtesten rød. Kaster hvis ikke nøyaktig én linje passer.
 */
export function mapWhere(env: Env, key: DocKey, pred: (line: string) => boolean, fn: (line: string) => string): Env {
  const lines = env.docs[key].split("\n");
  const hits = lines.map((l, i) => ({ l, i })).filter((x) => pred(x.l));
  if (hits.length !== 1) throw new Error(`selvtest: ${hits.length} linjer passer i ${PATHS[key]} (skal være nøyaktig én)`);
  return replaceLine(env, key, lines, hits[0]!.i, fn);
}

/** Selvtest-hjelper: kopi av miljøet der linje nr. `lineNo` (1-basert, som i `tableRows`, `registerRows` og `parseConflicts`) er endret av `fn`. */
export function mapAt(env: Env, key: DocKey, lineNo: number, fn: (line: string) => string): Env {
  const lines = env.docs[key].split("\n");
  if (!Number.isInteger(lineNo) || lineNo < 1 || lineNo > lines.length) throw new Error(`selvtest: linje ${lineNo} finnes ikke i ${PATHS[key]}`);
  return replaceLine(env, key, lines, lineNo - 1, fn);
}

function replaceLine(env: Env, key: DocKey, lines: string[], index: number, fn: (line: string) => string): Env {
  const out = lines.slice();
  out[index] = fn(lines[index]!);
  if (out[index] === lines[index]) throw new Error(`selvtest: endringen ga ingen forskjell i ${PATHS[key]} (linje ${index + 1}); en selvtest som ikke endret noe er vakuøs`);
  return { ...env, docs: { ...env.docs, [key]: out.join("\n") } };
}

/**
 * Selvtest-hjelper for VOLATILE tekster: kopi av miljøet der det ENE treffet av `re` er byttet med `fn(treff)`. Kaster hvis regexen ikke treffer nøyaktig én gang.
 * Brukes der stedet kan beskrives av struktur (et tall i en tellerlinje, en overskrift med antall) men ikke av en fast setning.
 */
export function editMatch(env: Env, key: DocKey, re: RegExp, fn: (m: RegExpMatchArray) => string): Env {
  const text = env.docs[key];
  const all = [...text.matchAll(new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`))];
  if (all.length !== 1) throw new Error(`selvtest: ${all.length} treff for ${String(re)} i ${PATHS[key]} (skal være nøyaktig ett)`);
  const m = all[0]!;
  const at = m.index ?? 0;
  const to = fn(m);
  if (to === m[0]) throw new Error(`selvtest: endringen ga ingen forskjell i ${PATHS[key]}; en selvtest som ikke endret noe er vakuøs`);
  return { ...env, docs: { ...env.docs, [key]: text.slice(0, at) + to + text.slice(at + m[0].length) } };
}

/**
 * Selvtest-hjelper: kopi av miljøet der teksten er lagt FØRST i dokumentet (som et eget avsnitt). Vaktene som leser tellerlinjer («siste D-…», «N totalt») bruker første treff, så en linje som legges først
 * overstyrer den virkelige uten at selvtesten må kjenne den virkelige ordlyden. Reservasjoner («D-n er reservert») leses bare fra tellerlinjen (avsnittet med «siste D-…» / «siste Q-…»): en selvtest som
 * vil reservere en id legger derfor en hel tellerlinje først («siste D-n; D-m er reservert»), ikke bare reservasjonen.
 */
export function prepend(env: Env, key: DocKey, text: string): Env {
  return { ...env, docs: { ...env.docs, [key]: `${text}\n\n${env.docs[key]}` } };
}

/** Samme som `mutate`, men bytter ALLE forekomster (minst én må finnes). */
export function mutateAll(env: Env, key: DocKey, from: string, to: string): Env {
  const text = env.docs[key];
  if (!text.includes(from)) throw new Error(`selvtest: «${from.slice(0, 60)}» finnes ikke i ${PATHS[key]}. ${ANCHOR_HINT}`);
  return { ...env, docs: { ...env.docs, [key]: text.split(from).join(to) } };
}

// ---------------------------------------------------------------------------------------------------------------------
// Markdown-hjelpere
// ---------------------------------------------------------------------------------------------------------------------

export function headingLevel(line: string): number {
  const m = /^(#{1,6})\s/.exec(line);
  return m ? m[1]!.length : 0;
}

/** Linjer UTENFOR kodeblokker (```), med original linjenummer (0-basert). */
function visibleLines(md: string): Array<{ index: number; line: string }> {
  const out: Array<{ index: number; line: string }> = [];
  let fenced = false;
  md.split("\n").forEach((line, index) => {
    if (/^\s*```/.test(line)) {
      fenced = !fenced;
      return;
    }
    if (!fenced) out.push({ index, line });
  });
  return out;
}

/** Teksten fra første overskriftslinje som begynner med `prefix` til (uten) neste overskrift på samme eller høyere nivå. Overskrifter i kodeblokker teller ikke. */
export function sectionByHeading(md: string, prefix: string): string | null {
  const all = md.split("\n");
  const vis = visibleLines(md);
  const startIdx = vis.findIndex((v) => v.line.startsWith(prefix) && headingLevel(v.line) > 0);
  if (startIdx < 0) return null;
  const level = headingLevel(vis[startIdx]!.line);
  let endLine = all.length;
  for (let i = startIdx + 1; i < vis.length; i += 1) {
    const lv = headingLevel(vis[i]!.line);
    if (lv > 0 && lv <= level) {
      endLine = vis[i]!.index;
      break;
    }
  }
  return all.slice(vis[startIdx]!.index, endLine).join("\n");
}

/** Punkter i en punktliste (`* ` eller `- `); innrykkede fortsettelseslinjer hører til punktet. */
export function bulletItems(section: string): string[] {
  const items: string[] = [];
  let cur: string[] | null = null;
  for (const line of section.split("\n")) {
    if (/^[*-] /.test(line)) {
      if (cur) items.push(cur.join("\n"));
      cur = [line];
    } else if (cur && /^\s+\S/.test(line)) {
      cur.push(line);
    } else if (cur) {
      items.push(cur.join("\n"));
      cur = null;
    }
  }
  if (cur) items.push(cur.join("\n"));
  return items;
}

/** Celler i en tabellrad (`\|` er ikke et skille). */
export function splitCells(line: string): string[] {
  const body = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return body.split(/(?<!\\)\|/).map((c) => c.trim());
}

export interface TableRow {
  /** 1-basert linjenummer i dokumentet. */
  readonly line: number;
  readonly cells: readonly string[];
  readonly header: readonly string[];
}

/** Alle tabellrader (uten header og skillelinje) med sin header; tabeller utenfor kodeblokker. */
export function tableRows(md: string): TableRow[] {
  const rows: TableRow[] = [];
  let header: string[] | null = null;
  for (const { index, line } of visibleLines(md)) {
    if (!line.startsWith("|")) {
      header = null;
      continue;
    }
    const cells = splitCells(line);
    if (cells.every((c) => /^:?-{3,}:?$/.test(c))) continue;
    if (header === null) {
      header = cells;
      continue;
    }
    rows.push({ line: index + 1, cells, header });
  }
  return rows;
}

export const stripMarks = (s: string): string => s.replace(/[*`]/g, "").trim();

/** Registerrad (`| ID | ...`) for en id som `D-523`, `Q-114` eller `JARVIS-173`; null hvis den ikke finnes. Første treff ved duplikat. */
export function rowOf(md: string, id: string): string | null {
  const prefix = `| ${id} |`;
  for (const line of md.split("\n")) if (line.startsWith(prefix)) return line;
  return null;
}

export interface RegisterRow {
  readonly id: string;
  readonly num: number;
  /** 1-basert linjenummer. */
  readonly line: number;
  readonly text: string;
}

/** Alle rader i et register (`| D-12 |`, `| Q-3 |`, `| JARVIS-007 |`) i filrekkefølge. */
export function registerRows(md: string, prefix: "D" | "Q" | "JARVIS"): RegisterRow[] {
  const re = new RegExp(`^\\| (${prefix}-(\\d+)) \\|`);
  const out: RegisterRow[] = [];
  md.split("\n").forEach((text, i) => {
    const m = re.exec(text);
    if (m) out.push({ id: m[1]!, num: Number(m[2]), line: i + 1, text });
  });
  return out;
}

/** «7 og 8», «1, 4 og 16», «6 til 12» → [7, 8], [1, 4, 16], [6..12]. Stopper ved første ikke-tall. */
export function pointList(s: string): number[] {
  const m = /^\s*(\d+(?:\s*(?:,|og|til)\s*\d+)*)/.exec(s);
  if (!m) return [];
  const out: number[] = [];
  const parts = m[1]!.split(/\s*(,|og|til)\s*/);
  let prevNum: number | null = null;
  let range = false;
  for (const p of parts) {
    if (p === "til") range = true;
    else if (p === "," || p === "og") range = false;
    else if (/^\d+$/.test(p)) {
      const n = Number(p);
      if (range && prevNum !== null) for (let k = prevNum + 1; k <= n; k += 1) out.push(k);
      else out.push(n);
      prevNum = n;
      range = false;
    }
  }
  return out;
}

/** `(1) [eier]`, `(2) [lead-avgjort (D-497)]` osv.: punktnummer → merke og tekst fram til neste punkt (kun punkter med merke). */
export function pointSegments(row: string): Map<number, { tag: string; text: string }> {
  const out = new Map<number, { tag: string; text: string }>();
  const re = /\((\d{1,2})\) \[([^\]]+)\]/g;
  const marks = [...row.matchAll(re)];
  marks.forEach((m, i) => {
    const end = i + 1 < marks.length ? marks[i + 1]!.index! : row.length;
    out.set(Number(m[1]), { tag: m[2]!, text: row.slice(m.index!, end) });
  });
  return out;
}

/** Utvid `a/{b,c}` til [`a/b`, `a/c`]. */
export function expandBraces(path: string): string[] {
  const m = /^(.*)\{([^{}]+)\}(.*)$/.exec(path);
  if (!m) return [path];
  return m[2]!.split(",").flatMap((alt) => expandBraces(`${m[1]}${alt.trim()}${m[3]}`));
}

/** Repo-stier i backticks (`docs/…`, `modules/…` osv.) uten plassholdere/mønstre. */
export function repoPaths(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/`((?:modules|apps|ops|docs|infra|packages|config|scripts)\/[A-Za-z0-9_./{},*<>-]+)`/g)) {
    const raw = m[1]!;
    if (/[*<>]/.test(raw)) continue;
    for (const p of expandBraces(raw)) out.add(p.replace(/[/.,]+$/, ""));
  }
  return [...out];
}

export const EVIDENCE_RE = /docs\/evidence\/|https:\/\//;
