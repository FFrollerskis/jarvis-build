import { EVIDENCE_RE, PATHS, collapseWhitespace, pointList, pointSegments, registerRows, rowOf, sectionByHeading, splitCells, stripMarks, tableRows, type Env, type TableRow } from "./adopt1b-doc-lib.ts";

/**
 * WP-ADOPT1b, vakt 4 (id-er, tellere, `VERIFIED` og eierpunkter): de delte registrene (D-, Q- og JARVIS-id-er, OWNER_ACTIONS, lukkingsmatrisen) og tellerne i PROJECT_STATUS er menneskeskrevne og kan drive fra
 * hverandre uten at noe feller (en id som dupliseres, en teller som ikke flyttes, et `VERIFIED` uten artefakt, et EIER-punkt som mangler i OWNER_ACTIONS). Vaktene teller PÅ NYTT fra registrene.
 * Historiske uregelmessigheter er navngitt som unntak med begrunnelse (ikke skjult): en NY uregelmessighet feller.
 */

/** D-166 står to ganger i beslutningsloggen (to rader fra før ADR-001; ikke endret av noen pakke i remedieringen). Nye duplikater feller. */
export const KNOWN_D_DUPLICATES: readonly number[] = [166];
/** D-492 til D-494 ble aldri brukt (nummereringen hoppet før D-495). Nye hull må være oppgitt som «reservert» i PROJECT_STATUS. */
export const KNOWN_D_GAPS: readonly number[] = [492, 493, 494];
/** Fra og med D-400 er beslutningsloggen stigende i filrekkefølge; eldre deler er historisk blandet (synkende seksjoner). */
export const D_ASCENDING_FROM = 400;
/** «Åpne spørsmål» er nyeste først; fra og med Q-100 er rekkefølgen synkende uten unntak (eldre deler har lokale ombyttinger). */
export const Q_DESCENDING_FROM = 100;

export interface Counters {
  readonly dLast: number[];
  readonly qLast: number[];
  readonly jLast: number[];
  readonly dReserved: number[];
  readonly qReserved: number[];
  /** Utdrag fra tellerlinjen som ligner en reservasjon, men ikke har en av de to formene vakten forstår (`RESERVED_FORMS_HINT`). Tom når alt er forstått. */
  readonly reservedUnknown: string[];
}

const nums = (s: string, prefix: string): number[] => [...s.matchAll(new RegExp(`${prefix}-(\\d+)`, "g"))].map((m) => Number(m[1]));

/** De to formene en reservasjon skrives i (fiksrunde 2, M-2). Står i meldingen når tellerlinjen har en reservasjon i en annen form, og i hull-meldingen. */
export const RESERVED_FORMS_HINT =
  "Reservasjoner leses BARE fra tellerlinjen i PROJECT_STATUS.md (linjen med «siste D-…» / «siste Q-…»), bare i presens, i én av to former: oppramsing «D-524, D-525 og D-526 er reservert» eller område «D-524 til D-528 er reservert» (alle id-ene imellom er med). «var reservert» og reservasjoner nevnt andre steder i filen teller ikke.";

/** PROJECT_STATUS delt i avsnitt, listepunkter, overskrifter og tabellrader (en linje og dens fortsettelseslinjer), hvert blank-sammenslått: et hardt linjeskift midt i tellerlinjen deler den ikke. */
function statusItems(status: string): string[] {
  const items: string[] = [];
  let cur: string[] = [];
  const flush = (): void => {
    if (cur.length > 0) items.push(collapseWhitespace(cur.join(" ")));
    cur = [];
  };
  for (const line of status.split("\n")) {
    if (line.trim() === "") {
      flush();
      continue;
    }
    if (/^\s*(?:[-*] |#|\||\d+\. )/.test(line)) flush();
    cur.push(line);
  }
  flush();
  return items;
}

/** Tellerlinjen for et prefiks: det FØRSTE avsnittet eller listepunktet i PROJECT_STATUS som har «siste D-nnn» (eller «siste Q-nnn»); null hvis det ikke finnes. */
export function counterLine(status: string, prefix: "D" | "Q"): string | null {
  const re = new RegExp(`siste ${prefix}-\\d+`);
  return statusItems(status).find((x) => re.test(x)) ?? null;
}

export interface Reservations {
  readonly d: number[];
  readonly q: number[];
  readonly unknown: string[];
}

/**
 * Reservasjonene på ÉN tellerlinje (fiksrunde 2, M-2). To former, begge i presens: oppramsing («D-524, D-525 og D-526 er reservert») og område («D-524 til D-528 er reservert», utvidet til alle id-ene imellom);
 * de kan blandes («D-522, D-524 til D-526 og D-530 er reservert»), og D- og Q-id-er fordeles på hvert sitt register. «var reservert» er fortid og teller ikke (id-en er ført eller frigitt), og «ingen er reservert»
 * er forstått. Alt annet på linjen som ligner en reservasjon havner i `unknown` (og vakten feller med de to formene): ordet «reservert» uten «D-nnn er» foran («står som reservert», «reservert: D-524»,
 * «er reserverte»), en id og et skilleord vakten ikke forstår rett foran listen («D-524 samt D-525», «D-524, og D-525», «D-524–D-528»), og et område som går baklengs eller mellom to registre.
 */
export function readReservations(line: string): Reservations {
  const d: number[] = [];
  const q: number[] = [];
  const unknown: string[] = [];
  const covered: Array<readonly [number, number]> = [];
  const excerpt = (from: number, to: number): string => line.slice(Math.max(0, from - 40), Math.min(line.length, to + 20)).trim();
  for (const m of line.matchAll(/((?:[DQ]-\d+(?:, | og | til ))*[DQ]-\d+) (er|var) reservert\b/g)) {
    const at = m.index ?? 0;
    covered.push([at, at + m[0].length]);
    if (m[2] === "var") continue;
    // Leddet rett foran listen (etter siste «;», «:», parentes eller setningsslutt): står det en id der, er den skilt fra listen med noe vakten ikke forstår, og listen ville blitt lest halvt.
    const clause = line.slice(0, at).split(/[;:()]|\.\s/).pop() ?? "";
    let ok = !/[DQ]-\d+/.test(clause);
    const ids: Array<{ p: string; n: number }> = [];
    let range = false;
    for (const t of m[1]!.split(/(, | og | til )/)) {
      if (t === " til ") range = true;
      else if (t === ", " || t === " og ") range = false;
      else {
        const p = t.slice(0, 1);
        const n = Number(t.slice(2));
        const prev = ids[ids.length - 1];
        if (!range) ids.push({ p, n });
        else if (prev === undefined || prev.p !== p || n <= prev.n) ok = false;
        else for (let k = prev.n + 1; k <= n; k += 1) ids.push({ p, n: k });
        range = false;
      }
    }
    if (!ok) unknown.push(excerpt(at, at + m[0].length));
    else for (const { p, n } of ids) (p === "D" ? d : q).push(n);
  }
  for (const w of line.matchAll(/\breserver\w*/gi)) {
    const at = w.index ?? 0;
    if (covered.some(([a, b]) => at >= a && at < b)) continue;
    if (/\bingen\b[^;:().]*$/i.test(line.slice(0, at))) continue;
    unknown.push(excerpt(at, at + w[0].length));
  }
  return { d, q, unknown };
}

/**
 * Tellerlinjen i PROJECT_STATUS: «siste D-… og D-…; D-… er reservert», «siste Q-…; Q-… er reservert», «siste JARVIS-…». «siste» er første treff i filen. Reservasjonene leses KUN fra tellerlinjen
 * (avsnittet eller listepunktet med «siste D-…» / «siste Q-…»; står de to på hver sin linje, leses begge), aldri fra første treff i hele filen: en prosasetning om reserverte id-er et annet sted
 * («Øyeblikksbilde: … D-528 er reservert») verken teller eller skygger for tellerlinjen (fiksrunde 2, M-2).
 */
export function parseCounters(status: string): Counters {
  const flat = collapseWhitespace(status);
  const dm = /siste (D-\d+(?: og D-\d+)*)/.exec(flat);
  const qm = /siste (Q-\d+(?: og Q-\d+)*)/.exec(flat);
  const jm = /siste (JARVIS-\d+)/.exec(flat);
  const lines = [...new Set([counterLine(status, "D"), counterLine(status, "Q")].filter((x): x is string => x !== null))];
  const res = lines.map(readReservations);
  return {
    dLast: dm ? nums(dm[1]!, "D") : [],
    qLast: qm ? nums(qm[1]!, "Q") : [],
    jLast: jm ? nums(jm[1]!, "JARVIS") : [],
    dReserved: [...new Set(res.flatMap((r) => r.d))],
    qReserved: [...new Set(res.flatMap((r) => r.q))],
    reservedUnknown: res.flatMap((r) => r.unknown)
  };
}

export const COUNTER_HINT = "Tellerlinjen i PROJECT_STATUS.md («Hvor står hva») skal flyttes i SAMME PR som raden (siste id, og «reservert» for id-er som er tatt av en pakke under arbeid men ikke ført).";

interface IdRow {
  readonly id: string;
  readonly num: number;
  readonly line: number;
}

function sequenceProblems(label: string, prefix: "D" | "Q" | "JARVIS", rows: readonly IdRow[], opts: { duplicates: readonly number[]; ascendingFrom: number | null; gapFrom: number; knownGaps: readonly number[]; reserved: readonly number[]; last: readonly number[] }): string[] {
  const out: string[] = [];
  const fmt = (n: number): string => (prefix === "JARVIS" ? `JARVIS-${String(n).padStart(3, "0")}` : `${prefix}-${n}`);
  const byNum = new Map<number, IdRow[]>();
  for (const r of rows) byNum.set(r.num, [...(byNum.get(r.num) ?? []), r]);
  for (const [n, rs] of byNum) {
    if (rs.length > 1 && !(opts.duplicates.includes(n) && rs.length === 2)) out.push(`${label}: ${fmt(n)} står ${rs.length} ganger (l.${rs.map((r) => r.line).join(", l.")}). Id-er er unike; ${opts.duplicates.length === 0 ? "det finnes ingen navngitte unntak" : `bare ${opts.duplicates.map(fmt).join(", ")} er et navngitt historisk unntak`}.`);
  }
  if (opts.ascendingFrom !== null) {
    const tail = rows.filter((r) => r.num >= opts.ascendingFrom!);
    for (let i = 1; i < tail.length; i += 1) if (tail[i]!.num < tail[i - 1]!.num) out.push(`${label}: ${tail[i]!.id} (l.${tail[i]!.line}) står etter ${tail[i - 1]!.id} (l.${tail[i - 1]!.line}); fra ${fmt(opts.ascendingFrom)} skal id-ene være stigende.`);
  }
  const max = Math.max(...rows.map((r) => r.num));
  if (opts.last.length === 0) out.push(`${label}: PROJECT_STATUS har ikke lenger «siste ${prefix}-nnn»-linjen. ${COUNTER_HINT}`);
  else {
    const stated = Math.max(...opts.last);
    if (stated !== max) out.push(`${label}: PROJECT_STATUS sier «siste ${fmt(stated)}», men høyeste id i registeret er ${fmt(max)}. ${COUNTER_HINT}`);
    for (const n of opts.last) if (!byNum.has(n)) out.push(`${label}: PROJECT_STATUS nevner ${fmt(n)} som siste, men raden finnes ikke.`);
  }
  for (const n of opts.reserved) if (byNum.has(n)) out.push(`${label}: ${fmt(n)} er oppgitt som reservert i PROJECT_STATUS, men finnes som rad (l.${byNum.get(n)![0]!.line}). ${COUNTER_HINT}`);
  for (let n = opts.gapFrom; n <= max; n += 1) {
    if (!byNum.has(n) && !opts.reserved.includes(n) && !opts.knownGaps.includes(n)) out.push(`${label}: ${fmt(n)} mangler (hull i nummereringen) og er verken reservert i PROJECT_STATUS eller et navngitt historisk hull. En rad som ble omnummerert eller slettet?${prefix === "JARVIS" ? "" : ` Er id-en tatt av en pakke under arbeid, skal den stå som reservert: ${RESERVED_FORMS_HINT}`}`);
  }
  return out;
}

/** (a) og (b): id-er unike og stigende, hull forklart, tellerlinjen og ledgerens tittel = høyeste id, og `**Regel (n)`-etiketter i D-radene sammenhengende. */
export function idProblems(env: Env): string[] {
  const out: string[] = [];
  const c = parseCounters(env.docs.status);
  const d = registerRows(env.docs.decisions, "D");
  const q = registerRows(env.docs.questions, "Q");
  const j = registerRows(env.docs.ledger, "JARVIS");
  for (const u of c.reservedUnknown) out.push(`PROJECT_STATUS: tellerlinjen har en reservasjon i en form vakten ikke forstår («…${u}…»). ${RESERVED_FORMS_HINT}`);
  out.push(...sequenceProblems("D-register", "D", d, { duplicates: KNOWN_D_DUPLICATES, ascendingFrom: D_ASCENDING_FROM, gapFrom: D_ASCENDING_FROM, knownGaps: KNOWN_D_GAPS, reserved: c.dReserved, last: c.dLast }));
  out.push(...sequenceProblems("Q-register", "Q", q, { duplicates: [], ascendingFrom: null, gapFrom: 1, knownGaps: [], reserved: c.qReserved, last: c.qLast }));
  out.push(...sequenceProblems("JARVIS-register", "JARVIS", j, { duplicates: [], ascendingFrom: 1, gapFrom: 1, knownGaps: [], reserved: [], last: c.jLast }));

  // Åpne spørsmål: nyeste først (synkende) fra Q-100
  const open = sectionByHeading(env.docs.questions, "## Åpne spørsmål") ?? "";
  const openIds = registerRows(open, "Q").filter((r) => r.num >= Q_DESCENDING_FROM);
  for (let i = 1; i < openIds.length; i += 1) if (openIds[i]!.num >= openIds[i - 1]!.num) out.push(`Q-register: ${openIds[i]!.id} står etter ${openIds[i - 1]!.id} i «Åpne spørsmål»; fra Q-${Q_DESCENDING_FROM} er rekkefølgen nyeste først (synkende).`);

  // Ledgerens tittel: «JARVIS-001 … JARVIS-N» = høyeste id
  const title = /^#.*JARVIS-001 … JARVIS-(\d+)/.exec(env.docs.ledger.split("\n")[0] ?? "");
  const jMax = Math.max(...j.map((r) => r.num));
  if (!title) out.push("FINDINGS_LEDGER: tittelen «JARVIS-001 … JARVIS-N» finnes ikke lenger.");
  else if (Number(title[1]) !== jMax) out.push(`FINDINGS_LEDGER: tittelen sier JARVIS-${title[1]}, men høyeste id er JARVIS-${String(jMax).padStart(3, "0")}.`);
  for (const r of j) if (!/^\| JARVIS-\d{3} \|/.test(r.text)) out.push(`FINDINGS_LEDGER: ${r.id} (l.${r.line}) har ikke tre sifre («JARVIS-nnn»).`);

  // `**Regel (n)`-etiketter i D-radene: 1, 2, 3 … uten hull eller gjentakelse
  for (const r of d.filter((x) => x.num >= D_ASCENDING_FROM)) {
    const labels = nums(r.text.replace(/\*\*Regel \((\d+)\)/g, "Regel-$1"), "Regel");
    if (labels.length >= 2 && labels[0] === 1) {
      const want = labels.map((_, i) => i + 1);
      if (labels.join(",") !== want.join(",")) out.push(`D-register ${r.id}: «**Regel (n)»-etikettene er «${labels.join(", ")}», skal være 1 til ${labels.length} i rekkefølge.`);
    }
  }
  return out;
}

/**
 * Tallordene i EIER-overskriftene («Seks EIER-punkter», «Ett EIER-punkt», «Tolv EIER-punkter»). Sifre («23 EIER-punkter») er også lov. Bøyningen (punkt/punkter) håndheves IKKE: det er TALLET som må stemme med tabellen.
 * `Ett`, `En` og `Én` er samme tall, og `Tjue` og `Tyve` også. Et tallord som mangler her feller med en melding som sier at listen skal utvides (eller at sifre kan brukes).
 */
export const HEADING_WORDS: Readonly<Record<string, number>> = {
  Ett: 1,
  En: 1,
  Én: 1,
  To: 2,
  Tre: 3,
  Fire: 4,
  Fem: 5,
  Seks: 6,
  Syv: 7,
  Åtte: 8,
  Ni: 9,
  Ti: 10,
  Elleve: 11,
  Tolv: 12,
  Tretten: 13,
  Fjorten: 14,
  Femten: 15,
  Seksten: 16,
  Sytten: 17,
  Atten: 18,
  Nitten: 19,
  Tjue: 20,
  Tyve: 20
};

/** Tallet bak et tallord (store og små bokstaver likegyldig) eller sifre; `undefined` hvis ordet er ukjent. */
export function headingNumber(word: string): number | undefined {
  if (/^\d+$/.test(word)) return Number(word);
  const key = Object.keys(HEADING_WORDS).find((k) => k.toLowerCase() === word.toLowerCase());
  return key === undefined ? undefined : HEADING_WORDS[key];
}

/** «### 14.3 Syv EIER-punkter (…)», «### 15.3 Ett EIER-punkt», «### 16.3 12 EIER-punkter»: seksjonsnummer, tallord (eller siffer) og entall eller flertall. */
const EIER_HEADING = /^### (\d+)\.(\d+) (\S+) EIER-punkt(?:er)?/;

/** Rader som sier at eieren har svart: `BESVART (D-nnn)` (tolerert: `BESVART D-nnn`, `(BESVART D-nnn)`, `BESVART av eieren (D-nnn)`). Bare store bokstaver: «besvart» i vanlig tekst er ikke et merke. */
const ANSWERED_MARK = /\bBESVART\b/;
const ANSWERED_REF = /\bBESVART\b(?: av eieren)?[\s:(]*D-(\d+)\b/;

/** Slik fører du at eieren har svart (runbook §4): E-raden står igjen og får `BESVART (D-nnn)`, og «n totalt» teller bare de som venter. */
export const ANSWERED_E_HINT = "Har eieren svart? Behold raden (E-id-ene er sammenhengende) og skriv «BESVART (D-nnn)» i den, der D-nnn er beslutningen som fører svaret; «n totalt» i PROJECT_STATUS teller bare punktene som venter (runbook WPADOPT1B_DOC_GUARDS §4).";

/** OWNER_ACTIONS: N-, L- og E-id-er, overskriftenes «Seks EIER-punkter» = tabellens rader, «22 totalt» (de som venter) i PROJECT_STATUS, og «§n: Nx til Ny». */
export function ownerActionProblems(env: Env): string[] {
  const out: string[] = [];
  const md = env.docs.owner;
  const rows = tableRows(md);
  for (const prefix of ["N", "L"] as const) {
    const ids = rows.filter((r) => new RegExp(`^${prefix}\\d+$`).test(r.cells[0] ?? "")).map((r) => ({ n: Number((r.cells[0] ?? "").slice(1)), line: r.line }));
    ids.forEach((x, i) => {
      if (x.n !== i + 1) out.push(`OWNER_ACTIONS l.${x.line}: ${prefix}${x.n} står som nr. ${i + 1} i rekkefølgen; ${prefix}-id-ene er unike og stigende 1 til ${ids.length} uten hull.`);
    });
    if (ids.length === 0) out.push(`OWNER_ACTIONS har ingen ${prefix}-rader.`);
  }
  // EIER-punkt-seksjonene
  const eIds = new Set<number>();
  /** E-id → «D-nnn» fra `BESVART (D-nnn)`: eieren har svart; raden og E-id-en blir stående, men punktet venter ikke lenger. */
  const answered = new Map<number, string>();
  const lines = md.split("\n");
  const numbered = lines.map((l, i) => ({ l, i }));
  const headings = numbered.filter((x) => EIER_HEADING.test(x.l));
  // En overskrift som ligner en EIER-seksjon, men ikke har formen, ville gitt en villedende «n totalt»-melding (E-id-ene i den ble aldri talt): si det rett ut.
  for (const x of numbered.filter((y) => /^### \d+\.\d+ .*EIER-punkt/.test(y.l) && !EIER_HEADING.test(y.l))) {
    out.push(`OWNER_ACTIONS l.${x.i + 1}: «${x.l.slice(0, 60)}» ser ut som en EIER-seksjon, men overskriften har ikke formen «### n.m <tallord eller tall> EIER-punkt(er)»; E-id-ene i den telles ikke.`);
  }
  if (headings.length === 0) out.push("OWNER_ACTIONS har ingen «### n.3 <tall> EIER-punkt(er)»-seksjoner.");
  for (const h of headings) {
    const m = EIER_HEADING.exec(h.l)!;
    const sec = sectionByHeading(md, h.l) ?? "";
    const table = tableRows(sec).filter((r) => (r.header[0] ?? "") === "#");
    const word = headingNumber(m[3]!);
    if (word === undefined) out.push(`OWNER_ACTIONS §${m[1]}.${m[2]}: «${m[3]}» er ikke et kjent tallord (utvid HEADING_WORDS i adopt1b-registers-lib.ts, eller skriv tallet med sifre).`);
    else if (table.length !== word) out.push(`OWNER_ACTIONS §${m[1]}.${m[2]}: overskriften sier ${m[3]!.toLowerCase()} (${word}) EIER-punkter, men tabellen har ${table.length} rader.`);
    for (const r of table) {
      const idCol = r.header.findIndex((x) => x === "Id");
      const cell = idCol >= 0 ? r.cells[idCol] ?? "" : r.cells[0] ?? "";
      const e = /^E(\d+)/.exec(cell);
      if (!e) {
        out.push(`OWNER_ACTIONS l.${r.line}: EIER-raden har ingen E-id («${cell.slice(0, 30)}»).`);
        continue;
      }
      const n = Number(e[1]);
      eIds.add(n);
      const text = r.cells.join(" | ");
      if (!ANSWERED_MARK.test(text)) continue;
      const ref = ANSWERED_REF.exec(text);
      if (ref === null) out.push(`OWNER_ACTIONS l.${r.line}: E${n} er merket BESVART uten D-henvisning. Skriv «BESVART (D-nnn)» med beslutningen som fører eierens svar (runbook WPADOPT1B_DOC_GUARDS §4).`);
      else if (rowOf(env.docs.decisions, `D-${ref[1]}`) === null) out.push(`OWNER_ACTIONS l.${r.line}: E${n} er BESVART (D-${ref[1]}), men D-${ref[1]} finnes ikke som rad i DECISIONS_AND_ASSUMPTIONS.md. Før eierens svar som en D-beslutning i samme PR.`);
      answered.set(n, ref === null ? "uten D-henvisning" : `D-${ref[1]}`);
    }
  }
  const maxE = Math.max(0, ...eIds);
  for (let n = 1; n <= maxE; n += 1) if (!eIds.has(n)) out.push(`OWNER_ACTIONS: E${n} finnes ikke i noen EIER-tabell (E-id-ene er sammenhengende 1 til ${maxE}). ${ANSWERED_E_HINT} En ny EIER-seksjon må ha overskriften «### n.m <tallord eller tall> EIER-punkt(er)».`);
  const flat = collapseWhitespace(env.docs.status);
  const at = flat.indexOf("EIER-punkter som venter");
  const total = at >= 0 ? /(\d+) totalt/.exec(flat.slice(at, at + 700)) : null;
  if (!total) out.push("PROJECT_STATUS har ikke lenger «EIER-punkter som venter (… N totalt)».");
  else {
    const waiting = [...eIds].filter((n) => !answered.has(n));
    if (Number(total[1]) !== waiting.length) {
      const done = answered.size > 0 ? ` (${eIds.size} E-id-er, men ${[...answered.keys()].map((n) => `E${n}`).join(", ")} er BESVART og venter ikke)` : "";
      out.push(`PROJECT_STATUS sier «${total[1]} totalt» EIER-punkter, men OWNER_ACTIONS har ${waiting.length} ventende E-id-er${done}. «n totalt» er antall distinkte E-id-er i EIER-tabellene som ikke er BESVART. Er en EIER-seksjon ikke med i tellingen (overskriften skal være «### n.m <tallord eller tall> EIER-punkt(er)»)? ${ANSWERED_E_HINT}`);
    }
    const stop = flat.indexOf("### Hvor står hva", at);
    const bullet = flat.slice(at, stop > at ? stop : at + 6000);
    for (let n = 1; n <= maxE; n += 1) if (!answered.has(n) && !new RegExp(`\\bE${n}\\b`).test(bullet)) out.push(`PROJECT_STATUS: E${n} står ikke i listen over EIER-punkter som venter.`);
  }
  // «§14: N50 til N52 og syv EIER-punkter», «§15: N53 til N53 og ett EIER-punkt»
  let refs = 0;
  for (const m of flat.matchAll(/§(\d+): N(\d+) til N(\d+)(?: og (\S+) (EIER-punkt(?:er)?))?/g)) {
    refs += 1;
    const sec = sectionByHeading(md, `## ${m[1]}. `);
    if (sec === null) {
      out.push(`PROJECT_STATUS peker på OWNER_ACTIONS §${m[1]}, som ikke finnes.`);
      continue;
    }
    const ns = tableRows(sec).map((r) => /^N(\d+)$/.exec(r.cells[0] ?? "")).filter((x): x is RegExpExecArray => x !== null).map((x) => Number(x[1]));
    if (ns.length === 0 || Math.min(...ns) !== Number(m[2]) || Math.max(...ns) !== Number(m[3])) out.push(`PROJECT_STATUS sier OWNER_ACTIONS §${m[1]} har N${m[2]} til N${m[3]}, men seksjonen har N${Math.min(...ns)} til N${Math.max(...ns)}.`);
    if (m[4] !== undefined) {
      const h = headings.find((x) => x.l.startsWith(`### ${m[1]}.`));
      const word = h ? EIER_HEADING.exec(h.l)![3]! : null;
      const stated = headingNumber(m[4]);
      // Samme tall regnes som lik (ett = en = én; «Ett EIER-punkter» med feil bøyning feller ikke): det er tallet som må stemme.
      const same = word !== null && (word.toLowerCase() === m[4].toLowerCase() || (stated !== undefined && stated === headingNumber(word)));
      if (!same) out.push(`PROJECT_STATUS sier «${m[4]} ${m[5]}» for §${m[1]}, men overskriften sier «${word?.toLowerCase() ?? "ingen"}».`);
    }
  }
  if (refs === 0) out.push("PROJECT_STATUS har ikke lenger «§n: Nx til Ny»-henvisningene til OWNER_ACTIONS.");
  return out;
}

/** Lukkingsmatrisen: seksjonene `## n.` er nummerert 1 til N, PROJECT_STATUS' «§n bølge w» stemmer, og radetikettene i siste bølge finnes i pakkens runbook. */
export function matrixProblems(env: Env): string[] {
  const out: string[] = [];
  const md = env.docs.matrix;
  const heads = md.split("\n").map((l, i) => ({ l, i })).filter((x) => /^## \d+\. /.test(x.l));
  heads.forEach((h, i) => {
    const n = Number(/^## (\d+)\./.exec(h.l)![1]);
    if (n !== i + 1) out.push(`CLOSURE_MATRIX l.${h.i + 1}: seksjonen «${h.l.slice(0, 30)}» er nr. ${i + 1} i rekkefølgen; seksjonene er nummerert 1 til ${heads.length} uten hull.`);
  });
  const flat = collapseWhitespace(env.docs.status);
  let refs = 0;
  for (const m of flat.matchAll(/§(\d+) bølge (\d+)/g)) {
    refs += 1;
    const h = heads.find((x) => x.l.startsWith(`## ${m[1]}. `));
    if (!h || !new RegExp(`^## ${m[1]}\\. Bølge ${m[2]} `).test(h.l)) out.push(`PROJECT_STATUS sier CLOSURE_MATRIX §${m[1]} er bølge ${m[2]}, men seksjonen heter «${h ? h.l.slice(0, 40) : "(finnes ikke)"}».`);
  }
  if (refs === 0) out.push("PROJECT_STATUS har ikke lenger «§n bølge w»-henvisningene til CLOSURE_MATRIX.");
  // Radetiketter: «WP-MC5b VT5 (…» må finnes i runbooken til pakken (etikettene speiler runbookens egne id-er)
  const last = sectionByHeading(md, `${heads[heads.length - 1]?.l ?? "## 0."}`) ?? "";
  let checked = 0;
  for (const r of tableRows(last)) {
    const m = /^WP-([A-Za-z0-9]+) ([A-Z]{2,3}\d+(?:\/[A-Z]{2,3}\d+)*)\b/.exec(r.cells[0] ?? "");
    if (!m) continue;
    const book = env.runbooks.find((f) => f.toUpperCase().startsWith(`WP${m[1]!.toUpperCase()}_`));
    if (!book) continue;
    const text = env.read(`docs/runbooks/${book}`) ?? "";
    checked += 1;
    for (const label of m[2]!.split("/")) if (!new RegExp(`\\b${label}\\b`).test(text)) out.push(`CLOSURE_MATRIX l.${r.line}: etiketten ${label} i «WP-${m[1]} …» finnes ikke i docs/runbooks/${book} (etikettene speiler runbookens egne id-er).`);
  }
  if (checked === 0) out.push(MATRIX_LABEL_HINT);
  return out;
}

/**
 * Formatet vakten krever i siste bølge (L8): minst én rad der første celle begynner `WP-<x> <ETIKETT>` (etikett = 2-3 store bokstaver og et tall, f.eks. «WP-MC6a CN1 (…)», flere skilt med «/») OG en runbook
 * `docs/runbooks/WP<X>_*.md` som inneholder etiketten som eget ord. En bølge uten slike rader (det eldre radformatet «WP-MC6a (…)», eller en docs-pakke uten runbook) gjør vakten vakuøs, og da feller den heller enn å tie.
 */
export const MATRIX_LABEL_HINT =
  "CLOSURE_MATRIX: ingen rad i siste bølge ble sjekket mot en runbook (vakten er vakuøs). Vakten krever minst én rad der første celle har formen «WP-<x> <ETIKETT> (…)» (etikett = 2-3 store bokstaver og et tall, f.eks. «WP-MC6a CN1 (…)»; ^WP-<x> <ETIKETT>) OG en runbook docs/runbooks/WP<X>_*.md som inneholder etiketten som eget ord (etikettene speiler runbookens egne id-er). Bruk etikettformatet i raden og legg etikettene i pakkens runbook (runbook WPADOPT1B_DOC_GUARDS §4).";

/** Dokumentene der HVER tabellrad skal ha like mange celler som overskriftsraden (de er skrevet rad for rad og leses av eieren og av vaktene). */
export const SHAPED_TABLE_DOCS = ["matrix", "owner", "conflicts"] as const;

/**
 * Tabellform (ADOPT1 M18): en rad med færre eller flere celler enn overskriften (en celle som mangler, eller en `|` som ikke er skrevet `\|`) flytter alle kolonnene til høyre for seg, så «Bygget»-cellen
 * ender under «Gjenstår» uten at noen test ser det. Lest GFM-rått: en `|` inne i en kodespan deler også cellen. Funnregisteret og beslutningsloggen har eldre rader med annen form og er ikke med.
 */
export function tableShapeProblems(env: Env): string[] {
  const out: string[] = [];
  for (const key of SHAPED_TABLE_DOCS) {
    for (const r of tableRows(env.docs[key])) {
      if (r.cells.length === r.header.length) continue;
      out.push(`${PATHS[key]}:${r.line}: tabellraden «${(r.cells[0] ?? "").slice(0, 40)}» har ${r.cells.length} celler, men overskriftsraden har ${r.header.length}: en celle mangler (eller en «|» i teksten er ikke skrevet «\\|»), og alle kolonnene til høyre for den havner under feil overskrift.`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// (c) VERIFIED
// ---------------------------------------------------------------------------------------------------------------------

/** Statusord i funnregisteret: ADR-001 §2.4 pluss de to som registeret har brukt siden før (PARTIAL, RESTORE_VERIFISERT) og §7.4. Et nytt ord må innføres bevisst. */
export const LEDGER_STATUSES: readonly string[] = ["OPEN", "CONTAINED", "CODE_FIXED", "DEPLOYED_UNVERIFIED", "VERIFIED", "BLOCKED_EXTERNAL", "MISSING_GOVERNING_INPUT", "GOVERNING_INPUT_HELD_EXTERNALLY", "DEFERRED", "PARTIAL", "RESTORE_VERIFISERT"];

const NEGATORS = /\b(?:not|ikke|aldri|ingenting|ingen|uten|før|inntil)\b/i;
/**
 * Formene en PÅSTAND om `VERIFIED` har i prosa: «er/var/blir/ble VERIFIED», «status(en) VERIFIED», «satt til VERIFIED», «markert (som) VERIFIED» / «merket (som) VERIFIED» (L4: V03) og kolonformen
 * «Status: VERIFIED» / «- **Status:** VERIFIED» (V02). Fet og kode rundt ordet (`VERIFIED`, **VERIFIED**) er likegyldig. Et ledd med «ikke», «ingenting», «NOT» osv. foran er en avkreftelse, ikke en påstand.
 */
const CLAIM_RE = new RegExp(
  [
    "\\b(?:[Ee]r|[Vv]ar|[Bb]lir|[Bb]le|[Ss]tatus(?:en)?|[Ss]ettes? til|[Ss]att til|[Mm]arkert(?: som)?|[Mm]erket(?: som)?)\\s+(?:nå\\s+|også\\s+)?[`*_]*VERIFIED\\b",
    "\\b[Ss]tatus(?:en)?[*_]*\\s*:[*_`\\s]*VERIFIED\\b"
  ].join("|"),
  "g"
);

export interface VerifiedClaim {
  /** Lesbar gjengivelse for feilmeldingen. */
  readonly text: string;
  /** Teksten et artefakt må stå i for å dekke påstanden: setningen for en prosapåstand (L4: en lenke et annet sted i raden fritar ikke), hele raden for en statuscelle (beviset står i en annen celle). */
  readonly scope: string;
}

/**
 * Setningen (eller tabellcellen) som påstanden `[from, to)` står i. Grenser: punktum, utropstegn eller spørsmålstegn etterfulgt av blank (eller slutten), og en celleskille `|` som ikke er skrevet `\|`.
 * Et punktum inne i en sti eller en URL (`docs/evidence/x.md`) skiller ikke. Bevis i en ANNEN setning eller celle i samme rad dekker ikke påstanden (L4: V06).
 */
function sentenceAround(text: string, from: number, to: number): string {
  let start = 0;
  let end = text.length;
  for (const b of text.matchAll(/(?<!\\)\||[.!?](?=\s|$)/g)) {
    const isPipe = b[0] === "|";
    const cut = isPipe ? b.index! : b.index! + 1;
    const next = b.index! + 1;
    if (next <= from) start = next;
    else if (cut >= to) {
      end = cut;
      break;
    }
  }
  return text.slice(start, end);
}

/** Påstandene om `VERIFIED` på en linje som ikke er avkreftet, hver med teksten et artefakt må stå i (`scope`). */
export function verifiedClaimHits(line: string): VerifiedClaim[] {
  const out: VerifiedClaim[] = [];
  if (line.startsWith("|")) {
    for (const cell of splitCells(line)) {
      const c = stripMarks(cell);
      if (/^VERIFIED\b/.test(c)) out.push({ text: `celle «${c.slice(0, 40)}»`, scope: line });
    }
  }
  for (const m of line.matchAll(CLAIM_RE)) {
    const before = line.slice(0, m.index!);
    const start = Math.max(before.lastIndexOf("."), before.lastIndexOf(";"), before.lastIndexOf("|"), before.lastIndexOf(","), before.lastIndexOf(":"));
    const clause = line.slice(start + 1, m.index! + m[0].length);
    // «blir VERIFIED først når en evidensfil er lenket» er regelen, ikke en påstand
    const after = line.slice(m.index! + m[0].length, m.index! + m[0].length + 24);
    if (NEGATORS.test(clause) || /^[`*\s]*(?:først|før|inntil|når|hvis|dersom)\b/i.test(after)) continue;
    out.push({ text: `«${line.slice(Math.max(0, m.index! - 30), m.index! + m[0].length + 10).trim()}»`, scope: sentenceAround(line, m.index!, m.index! + m[0].length) });
  }
  return out;
}

/** Påstander om `VERIFIED` på en linje som ikke er avkreftet: «Alt er VERIFIED», statuscelle `VERIFIED`. «Ingenting er VERIFIED», «NOT VERIFIED» og «ikke VERIFIED» er alltid lov. */
export function verifiedClaims(line: string): string[] {
  return verifiedClaimHits(line).map((c) => c.text);
}

/** Påstandene som ikke har et artefakt (docs/evidence/ eller https://) i SIN setning (prosa) eller i raden (statuscelle). */
export function unevidencedClaims(line: string): string[] {
  return verifiedClaimHits(line).filter((c) => !EVIDENCE_RE.test(c.scope)).map((c) => c.text);
}

export const VERIFIED_SCOPE: ReadonlyArray<{ key: "ledger" | "owner" | "status" | "conflicts" | "matrix" | "claude" | "decisions"; label: string }> = [
  { key: "ledger", label: "FINDINGS_LEDGER" },
  { key: "owner", label: "OWNER_ACTIONS" },
  { key: "status", label: "PROJECT_STATUS" },
  { key: "conflicts", label: "PROGRAM_CONFLICTS" },
  { key: "matrix", label: "CLOSURE_MATRIX" },
  { key: "claude", label: "CLAUDE.md" },
  { key: "decisions", label: "DECISIONS (D-496 og nyere)" }
];

export function verifiedProblems(env: Env): string[] {
  const out: string[] = [];
  for (const { key, label } of VERIFIED_SCOPE) {
    env.docs[key].split("\n").forEach((line, i) => {
      if (key === "decisions") {
        const m = /^\| D-(\d+) \|/.exec(line);
        if (!m || Number(m[1]) < 496) return;
      }
      const claims = unevidencedClaims(line);
      if (claims.length > 0) out.push(`${label} l.${i + 1}: påstår VERIFIED uten artefakt i samme setning (docs/evidence/ eller https:// i SAMME setning som påstanden; en statuscelle: et artefakt i raden): ${claims.join("; ")}. VERIFIED krever kommando-output eller host-kjøring på gjeldende kode (ADR-001 §2.4).`);
    });
  }
  // Funnregisteret: statusordet er et kjent ord, VERIFIED krever artefakt i Runtime-bevis, CODE_FIXED krever kode- og testbevis, og toppteksten lover ikke «ingen VERIFIED» hvis en rad er det.
  const rows = tableRows(env.docs.ledger).filter((r) => /^JARVIS-\d+$/.test(r.cells[0] ?? ""));
  let anyVerified = false;
  for (const r of rows) {
    const status = r.cells[4] ?? "";
    const word = /^`?([A-Z_]+)`?/.exec(status)?.[1] ?? "";
    if (r.cells.length !== 10) out.push(`FINDINGS_LEDGER ${r.cells[0]} (l.${r.line}): ${r.cells.length} celler, skal være 10.`);
    if (!LEDGER_STATUSES.includes(word)) out.push(`FINDINGS_LEDGER ${r.cells[0]} (l.${r.line}): statusordet «${word || status.slice(0, 20)}» er ikke i ordforrådet (ADR-001 §2.4: ${LEDGER_STATUSES.join(", ")}).`);
    if (word === "VERIFIED") {
      anyVerified = true;
      if (!EVIDENCE_RE.test(r.cells[7] ?? "")) out.push(`FINDINGS_LEDGER ${r.cells[0]} (l.${r.line}): VERIFIED uten artefakt i «Runtime-bevis» (docs/evidence/ eller https://).`);
    }
    // CODE_FIXED krever kodebevis (en dokumentasjonsrettelse har ingen test: JARVIS-058 og -059 har «—» i Testbevis, og det er lov)
    if (word === "CODE_FIXED" && (!/\w/.test(r.cells[5] ?? "") || /^[—–-]$/.test((r.cells[5] ?? "").trim()))) out.push(`FINDINGS_LEDGER ${r.cells[0]} (l.${r.line}): CODE_FIXED uten Kodebevis.`);
  }
  const header = env.docs.ledger.split("\n").slice(0, 6).join("\n");
  if (anyVerified && /`VERIFIED` finnes ikke i denne tabellen/.test(header)) out.push("FINDINGS_LEDGER: toppteksten sier at `VERIFIED` ikke finnes i tabellen, men en rad er VERIFIED.");
  if (!/Ingenting er `VERIFIED`/.test(env.docs.status)) out.push("PROJECT_STATUS har mistet ærlighetslinjen «Ingenting er `VERIFIED`» (kanarifugl: den skal stå så lenge ingen NAS-kjøring eller ekte leverandør er observert).");
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// (d) EIER-punkter
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Q-radene vakten sjekker (ordnet, unik): de fire første er D-497-radene. En NY Q-rad med `[eier]`- eller `[lead-avgjort (D-497)]`-punkter legges til SIST her (se runbook §4 «Ny Q-rad»); vakten under feller en slik rad som mangler.
 * En rad tas bare ut av listen sammen med en D-henvisning: føre at eieren har svart gjøres med merket `[besvart (D-nnn)]` på punktet, ikke ved å fjerne raden fra listen (adopt1b-owner-points.test.ts låser de fire første).
 */
export const OWNER_POINT_ROWS: readonly string[] = ["Q-114", "Q-115", "Q-117", "Q-118", "Q-119"];
/** Fra og med Q-114 (D-497-merkingen) skal en Q-rad med `[eier]`- eller `[lead-avgjort (D-497)]`-punkter stå i listen over; en ny slik rad som ikke gjør det ville aldri blitt sjekket. Eldre rader har andre merker og er ikke med. */
export const OWNER_POINT_ROWS_FROM = 114;

/** Merket på et Q-punkt eieren har svart på: `[besvart (D-nnn)]` (tolerert: `[besvart av eieren (D-nnn)]`). D-raden må finnes; punktet er ikke lenger et eierpunkt som venter. */
const ANSWERED_TAG = /^besvart(?: av eieren)? \(D-(\d+)\)$/;
/** Merket i en Q-rad: «eier» (venter på eieren), «lead-avgjort (D-497)» eller «besvart (D-nnn)». */
export const OWNER_POINT_TAGS = "«eier», «lead-avgjort (D-497)» eller «besvart (D-nnn)»";

/** Rader i OWNER_ACTIONS med en N- eller E-id (første celle `N12`/`E2`, eller kolonnen «Id» i EIER-tabellene). */
function ownerRowId(r: TableRow): string | null {
  const first = r.cells[0] ?? "";
  if (/^[NE]\d+$/.test(first)) return first;
  const idCol = r.header.findIndex((x) => x === "Id");
  const m = idCol >= 0 ? /^E\d+/.exec(r.cells[idCol] ?? "") : null;
  return m ? m[0] : null;
}

/**
 * Punktene som en OWNER_ACTIONS-rad med N-/E-id siterer, per Q-rad: «Q-118 pkt 1, 4 og 16» gir Q-118 → {1, 4, 16}.
 * Mønsteret tar BARE punktlisten (tall skilt med «,», «og» eller «til», som `pointList`), ikke et fast antall tegn etter «pkt»: en ny sitering rett etter («(Q-118 pkt 13) (Q-119 pkt 1)»,
 * «Q-118 pkt 13 og Q-119 pkt 1») leses derfor som sin egen (fiksrunde 2, M-1: før ble de neste 40 tegnene svelget, og naboen ble aldri sett), og en lang punktliste kuttes ikke.
 */
export function citedOwnerPoints(owner: string): Map<string, Set<number>> {
  const cited = new Map<string, Set<number>>();
  for (const r of tableRows(owner)) {
    if (ownerRowId(r) === null) continue;
    const text = r.cells.join(" | ");
    for (const m of text.matchAll(/(Q-\d+) pkt \s*(\d+(?:\s*(?:,|og|til)\s*\d+)*)/g)) {
      const set = cited.get(m[1]!) ?? new Set<number>();
      for (const n of pointList(m[2]!)) set.add(n);
      cited.set(m[1]!, set);
    }
  }
  return cited;
}

/**
 * Eierens punkter i en Q-rads statuscelle: «Eierens: pkt 7 og 8», «pkt 2 er eierens», «Alle punkter er eierens». En rad der INGEN punkter er eierens (alle er `[lead-avgjort (D-497)]` eller besvart)
 * sier det uten punkttall: «Eierens: ingen», «ingen er eierens», «ingen av punktene er eierens» eller «Alle punkter er lead-avgjort»; da er listen tom (ikke null). Alt annet gir null (statuscellen sier ikke noe om eierens punkter).
 */
export function statedOwnerPoints(statusCell: string, all: readonly number[]): number[] | null {
  if (/Alle punkter er eierens/.test(statusCell)) return [...all];
  const a = /Eierens: pkt ([^.]*)\./.exec(statusCell);
  if (a) return pointList(a[1]!);
  const b = /pkt ([\d, og]+) er eierens/.exec(statusCell);
  if (b) return pointList(b[1]!);
  if (/\bEierens: ingen\b/i.test(statusCell) || /\bingen(?: av (?:punktene|punkter))? er eierens\b/i.test(statusCell) || /\bAlle punkter er lead-avgjort\b/i.test(statusCell)) return [];
  return null;
}

export function ownerPointProblems(env: Env): string[] {
  const out: string[] = [];
  const cited = citedOwnerPoints(env.docs.owner);
  // Dekning: en ny Q-rad med D-497-merker som ikke er med i listen ville aldri blitt sjekket (eierpunktene hennes kunne mangle i OWNER_ACTIONS uten at noe feller).
  for (const r of registerRows(env.docs.questions, "Q")) {
    if (r.num < OWNER_POINT_ROWS_FROM || OWNER_POINT_ROWS.includes(r.id)) continue;
    if ([...pointSegments(r.text).values()].some((s) => /^eier\b/.test(s.tag) || /^lead-avgjort \(D-497\)$/.test(s.tag))) out.push(`${r.id}: raden har [eier]- eller [lead-avgjort (D-497)]-punkter, men er ikke med i OWNER_POINT_ROWS (${OWNER_POINT_ROWS.join(", ")}). Legg «${r.id}» SIST i OWNER_POINT_ROWS i modules/core/test/fixtures/adopt1b-registers-lib.ts (runbook WPADOPT1B_DOC_GUARDS §4 «Ny Q-rad»); ellers sjekkes ikke at eierpunktene står i OWNER_ACTIONS.`);
  }
  for (const qid of OWNER_POINT_ROWS) {
    const row = rowOf(env.docs.questions, qid);
    if (row === null) {
      out.push(`${qid} finnes ikke som rad i OPEN_QUESTIONS.md.`);
      continue;
    }
    const segs = pointSegments(row);
    if (segs.size === 0) out.push(`${qid}: ingen punkter med merke «(n) [eier]», «(n) [lead-avgjort (D-497)]» eller «(n) [besvart (D-nnn)]».`);
    const nums = [...segs.keys()].sort((a, b) => a - b);
    if (nums.join(",") !== nums.map((_, i) => i + 1).join(",")) out.push(`${qid}: punktene er nummerert «${nums.join(", ")}», skal være 1 til ${nums.length} uten hull.`);
    const owner: number[] = [];
    const answeredPoints: number[] = [];
    for (const [k, seg] of segs) {
      if (/^eier\b/.test(seg.tag)) owner.push(k);
      else if (/^besvart\b/i.test(seg.tag)) {
        // Eieren har svart (M3): punktet er ikke lenger et eierpunkt som venter, men svaret må være ført som en D-beslutning som finnes.
        const d = ANSWERED_TAG.exec(seg.tag);
        if (d === null) out.push(`${qid} pkt ${k}: merket «[${seg.tag}]» mangler D-henvisningen. Skriv «[besvart (D-nnn)]» med beslutningen som fører eierens svar (runbook WPADOPT1B_DOC_GUARDS §4 «slik fører du at eieren har svart»).`);
        else if (rowOf(env.docs.decisions, `D-${d[1]}`) === null) out.push(`${qid} pkt ${k}: merket «[${seg.tag}]» peker på D-${d[1]}, som ikke finnes som rad i DECISIONS_AND_ASSUMPTIONS.md. Før eierens svar som en D-beslutning i samme PR.`);
        answeredPoints.push(k);
      } else if (!/^lead-avgjort \(D-497\)$/.test(seg.tag)) out.push(`${qid} pkt ${k}: merket «[${seg.tag}]» er ikke ${OWNER_POINT_TAGS}.`);
    }
    const cells = splitCells(row);
    const statusCell = cells[cells.length - 1] ?? "";
    const stated = statedOwnerPoints(statusCell, nums);
    if (stated === null) out.push(`${qid}: statuscellen sier ikke hvilke punkter som er eierens («Eierens: pkt …», «pkt n er eierens», «Alle punkter er eierens», eller uten punkttall: «Eierens: ingen» / «ingen er eierens» når alle punktene er lead-avgjort eller besvart).`);
    else if (stated.slice().sort((a, b) => a - b).join(",") !== owner.slice().sort((a, b) => a - b).join(",")) {
      const stale = stated.filter((k) => answeredPoints.includes(k));
      out.push(`${qid}: statuscellen sier at eierens punkter er «${stated.length > 0 ? stated.join(", ") : "ingen"}», men merkene [eier] står på «${owner.length > 0 ? owner.join(", ") : "ingen"}».${stale.length > 0 ? ` Pkt ${stale.join(", ")} er besvart (merket [besvart (D-nnn)]) og skal ikke stå som eierens i statuscellen.` : ""}`);
    }
    for (const k of owner) {
      if (qid === "Q-114") {
        // Q-114 er eierens egen liste: hvert punkt har sitt hjem i konfliktregisteret (OPEN_OWNER-rader), ikke i OWNER_ACTIONS (vakt 3 sjekker radene).
        if (!/PCF-[1-6]-\d{2}/.test(segs.get(k)!.text)) out.push(`${qid} pkt ${k}: eierpunktet peker ikke på en PCF-rad (hjemmet til Q-114-punktene er PROGRAM_CONFLICTS).`);
      } else if (!(cited.get(qid)?.has(k) ?? false)) {
        out.push(`${qid} pkt ${k} er et eierpunkt ([eier]), men står ikke i OWNER_ACTIONS (en rad med N- eller E-id som siterer «${qid} pkt ${k}»). Eieren ser bare den listen.`);
      }
    }
  }
  return out;
}

/** Kryssreferanse: runbooken sier at tidspunktet for `enforce` er Q-115 pkt 1, og Q-115 pkt 1 handler om `enforce` (spørsmålstittelen rett etter merket, ikke en tilfeldig omtale lenger ned). */
export function enforceReferenceProblems(env: Env, runbook: string): string[] {
  const out: string[] = [];
  const q = rowOf(env.docs.questions, "Q-115");
  const p1 = q === null ? undefined : pointSegments(q).get(1);
  if (p1 === undefined || !/enforce/.test(p1.text.slice(0, 120))) out.push("Q-115 pkt 1 handler ikke lenger om `enforce` (tidspunktet for guard.mode; tittelen rett etter merket).");
  const hit = collapseWhitespace(runbook).split(/(?<=\.)\s/).some((s) => /enforce/.test(s) && /Q-115 pkt 1/.test(s));
  if (!hit) out.push("PGA-runbooken sier ikke lenger at tidspunktet for `enforce` avgjøres i Q-115 pkt 1 (en setning med både `enforce` og «Q-115 pkt 1»).");
  return out;
}
