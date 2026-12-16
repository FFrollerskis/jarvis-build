import { PATHS, collapseWhitespace, pointSegments, registerRows, repoPaths, rowOf, sectionByHeading, stripMarks, tableRows, type Env } from "./adopt1b-doc-lib.ts";

/**
 * WP-ADOPT1b, vakt 3 (PROGRAM_CONFLICTS-registeret): `docs/PROGRAM_CONFLICTS.md` er registeret som HF6 §24.2 krever («en konflikt som ikke står der er ikke avgjort»). Tallene i §6 er «talt maskinelt», men ingenting
 * telte dem på nytt: en rad kunne forsvinne, bytte status eller miste et felt uten at oppsummeringen eller Q-114 ble rørt. Vakten teller radene på nytt og krever at registeret henger sammen med resten:
 * åtte felt per rad, lukket statusliste, unike id-er, §6 lik tellingen (aldri et hardkodet tall), hver `OPEN_OWNER`-rad i Q-114 og hvert punkt i Q-114 på en `OPEN_OWNER`-rad, og at alle D-, Q- og JARVIS-id-er,
 * komponent-id-er og filstier en rad nevner finnes.
 */
export const CONFLICT_FIELDS = ["Konflikt", "Planer og §", "Kanonisk eier (§24.1)", "Komponenter og kontrakter", "Midlertidig oppførsel", "Status", "Referanse", "Hvem avgjør"] as const;
export const CONFLICT_STATUSES = ["RESOLVED_BY_ADOPTION", "IMPLEMENTED_SAFE_DEFAULT", "OPEN_OWNER", "OPEN_LEAD", "DEFERRED"] as const;
export type ConflictStatus = (typeof CONFLICT_STATUSES)[number];

export interface ConflictRow {
  readonly id: string;
  readonly plan: number;
  readonly seq: number;
  /** 1-basert linjenummer for overskriften. */
  readonly line: number;
  /** Plangruppen (`### 5.p`) raden står i; null hvis utenfor en gruppe. */
  readonly group: number | null;
  readonly fields: ReadonlyArray<{ readonly name: string; readonly value: string }>;
  readonly text: string;
}

export interface ConflictGroup {
  readonly group: number;
  readonly declared: number | null;
  readonly line: number;
}

/** Radene i §5 (`#### PCF-<plan>-<nn> · tittel`) med feltene (`- **Navn:** verdi`) og plangruppene (`### 5.p HFp (N rader)`). */
export function parseConflicts(md: string): { rows: ConflictRow[]; groups: ConflictGroup[]; headingLines: number; malformed: string[] } {
  const sec = sectionByHeading(md, "## 5. ");
  const lines = (sec ?? "").split("\n");
  const first = md.split("\n").findIndex((l) => l.startsWith("## 5. "));
  const rows: ConflictRow[] = [];
  const groups: ConflictGroup[] = [];
  const malformed: string[] = [];
  let group: number | null = null;
  let cur: { id: string; plan: number; seq: number; line: number; group: number | null; body: string[] } | null = null;
  const flush = (): void => {
    if (!cur) return;
    rows.push({ id: cur.id, plan: cur.plan, seq: cur.seq, line: cur.line, group: cur.group, fields: fieldsOf(cur.body), text: cur.body.join("\n") });
    cur = null;
  };
  let headingLines = 0;
  lines.forEach((l, i) => {
    const lineNo = first + i + 1;
    const g = /^### 5\.(\d+) HF(\d+) \((\d+) rad(?:er)?\)/.exec(l);
    if (/^### /.test(l)) {
      flush();
      if (g) {
        group = Number(g[1]);
        groups.push({ group, declared: Number(g[3]), line: lineNo });
      } else {
        const g2 = /^### 5\.(\d+) /.exec(l);
        group = g2 ? Number(g2[1]) : null;
        if (g2) groups.push({ group: group!, declared: null, line: lineNo });
        malformed.push(`l.${lineNo}: plangruppen «${l.slice(0, 40)}» mangler «(N rader)»`);
      }
      return;
    }
    if (l.startsWith("#### PCF-")) {
      flush();
      headingLines += 1;
      const m = /^#### (PCF-([1-6])-(\d{2})) · \S/.exec(l);
      if (!m) {
        malformed.push(`l.${lineNo}: radoverskriften «${l.slice(0, 50)}» følger ikke «#### PCF-<plan>-<nn> · tittel»`);
        return;
      }
      cur = { id: m[1]!, plan: Number(m[2]), seq: Number(m[3]), line: lineNo, group, body: [] };
      return;
    }
    if (/^#{1,4} /.test(l)) {
      flush();
      return;
    }
    if (cur) cur.body.push(l);
  });
  flush();
  return { rows, groups, headingLines, malformed };
}

function fieldsOf(body: string[]): Array<{ name: string; value: string }> {
  const out: Array<{ name: string; value: string }> = [];
  for (const l of body) {
    const m = /^- \*\*([^*]+?):\*\*\s*(.*)$/.exec(l);
    if (m) out.push({ name: m[1]!, value: m[2]! });
    else if (out.length > 0 && l.trim() !== "") out[out.length - 1]!.value += ` ${l.trim()}`;
  }
  return out;
}

/** Valgfrie felt utover de åtte (raden «Merknad» forklarer en status), og den løste varianten av «Midlertidig oppførsel» (en rad som adopsjonen har løst). */
export const OPTIONAL_FIELDS: readonly string[] = ["Merknad"];
const canonicalFieldName = (name: string): string => (name === "Midlertidig oppførsel (løst)" ? "Midlertidig oppførsel" : name);
/** Feltnavnene i raden uten de valgfrie, og med den løste varianten slått sammen med «Midlertidig oppførsel». */
export const requiredFieldNames = (row: ConflictRow): string[] => row.fields.map((f) => canonicalFieldName(f.name)).filter((n) => !OPTIONAL_FIELDS.includes(n));
const fieldValue = (row: ConflictRow, name: string): string => row.fields.find((f) => canonicalFieldName(f.name) === name)?.value ?? "";
export function statusOf(row: ConflictRow): string | null {
  const m = /^`([A-Z_]+)`$/.exec(fieldValue(row, "Status").trim());
  return m ? m[1]! : null;
}

const pcfIds = (s: string): string[] => [...new Set([...s.matchAll(/PCF-[1-6]-\d{2}/g)].map((m) => m[0]))];

/** Blokker (avsnitt skilt med blank linje) i en seksjon; `- `-blokker rett etter et avsnitt hører til avsnittet. */
function paragraphAfter(sec: string, startRe: RegExp): { text: string; count: number | null } | null {
  const blocks = sec.split(/\n\s*\n/);
  const at = blocks.findIndex((b) => startRe.test(b));
  if (at < 0) return null;
  let text = blocks[at]!;
  for (let i = at + 1; i < blocks.length && blocks[i]!.startsWith("- "); i += 1) text += `\n${blocks[i]!}`;
  const c = /\((\d+) rader?\)/.exec(blocks[at]!);
  return { text, count: c ? Number(c[1]) : null };
}

export function conflictProblems(env: Env): string[] {
  const md = env.docs.conflicts;
  const out: string[] = [];
  const { rows, groups, headingLines, malformed } = parseConflicts(md);
  out.push(...malformed.map((m) => `PROGRAM_CONFLICTS ${m}`));

  // Banner og vokabular
  const head = collapseWhitespace(md.split("\n").slice(0, 6).join("\n"));
  for (const phrase of ["ikke et krav", "kan aldri svekke en D-beslutning"]) if (!head.includes(phrase)) out.push(`PROGRAM_CONFLICTS: dokumentstatus-banneret har mistet «${phrase}» (registeret skal aldri kunne svekke en regel).`);
  const vocab = tableRows(sectionByHeading(md, "## 3. ") ?? "").map((r) => stripMarks(r.cells[0] ?? ""));
  if ([...vocab].sort().join(",") !== [...CONFLICT_STATUSES].sort().join(",")) out.push(`PROGRAM_CONFLICTS §3: statusvokabularet er «${vocab.join(", ")}», skal være nøyaktig de fem: ${CONFLICT_STATUSES.join(", ")}.`);

  // Rader: antall, id-er, plangrupper
  if (rows.length !== headingLines) out.push(`PROGRAM_CONFLICTS: ${headingLines} overskrifter «#### PCF-» men ${rows.length} gyldige rader.`);
  const seen = new Map<string, number>();
  for (const r of rows) seen.set(r.id, (seen.get(r.id) ?? 0) + 1);
  for (const [id, n] of seen) if (n > 1) out.push(`PROGRAM_CONFLICTS: ${id} står ${n} ganger (id-en er radnøkkelen og skal være unik).`);
  for (const r of rows) {
    if (r.group !== r.plan) out.push(`PROGRAM_CONFLICTS ${r.id} (l.${r.line}): står i plangruppe 5.${r.group ?? "?"}, men id-en sier HF${r.plan}.`);
  }
  for (let p = 1; p <= 6; p += 1) {
    const mine = rows.filter((r) => r.plan === p);
    const seqs = mine.map((r) => r.seq);
    const expected = mine.map((_, i) => i + 1);
    if (seqs.join(",") !== expected.join(",")) out.push(`PROGRAM_CONFLICTS HF${p}: radnumrene er «${seqs.join(", ")}», skal være 1 til ${mine.length} i rekkefølge uten hull (en rad slettes aldri; nummeret endres aldri).`);
    const g = groups.find((x) => x.group === p);
    if (g === undefined) out.push(`PROGRAM_CONFLICTS: plangruppen «### 5.${p} HF${p} (N rader)» mangler.`);
    else if (g.declared !== mine.length) out.push(`PROGRAM_CONFLICTS §5.${p}: overskriften sier ${g.declared ?? "ingen"} rader, men det er ${mine.length}.`);
  }

  // Åtte felt per rad i rekkefølge, ikke tomme; status i den lukkede listen
  for (const r of rows) {
    const names = r.fields.map((f) => f.name);
    if (requiredFieldNames(r).join("|") !== CONFLICT_FIELDS.join("|") || names.filter((n) => OPTIONAL_FIELDS.includes(n)).length > 1) out.push(`PROGRAM_CONFLICTS ${r.id} (l.${r.line}): feltene er «${names.join("; ")}», skal være nøyaktig de åtte i rekkefølge (${CONFLICT_FIELDS.join("; ")}), pluss høyst ett valgfritt «Merknad».`);
    for (const f of r.fields) if (f.value.trim().length < 3) out.push(`PROGRAM_CONFLICTS ${r.id}: feltet «${f.name}» er tomt.`);
    const st = statusOf(r);
    if (st === null || !(CONFLICT_STATUSES as readonly string[]).includes(st)) out.push(`PROGRAM_CONFLICTS ${r.id}: status «${fieldValue(r, "Status")}» er ikke ett av ${CONFLICT_STATUSES.join(", ")}.`);
  }

  // §6: tallene skal være lik tellingen
  const tally = new Map<string, number>();
  const byPlan = new Map<string, number>();
  for (const r of rows) {
    const st = statusOf(r) ?? "?";
    tally.set(st, (tally.get(st) ?? 0) + 1);
    byPlan.set(`${r.plan}|${st}`, (byPlan.get(`${r.plan}|${st}`) ?? 0) + 1);
  }
  const sum6 = sectionByHeading(md, "## 6. ") ?? "";
  const tables = tableRows(sum6);
  const statusTable = tables.filter((t) => /^status$/i.test(t.header[0] ?? ""));
  for (const st of CONFLICT_STATUSES) {
    const row = statusTable.find((t) => stripMarks(t.cells[0] ?? "") === st);
    if (row === undefined) out.push(`PROGRAM_CONFLICTS §6: statustabellen mangler raden for ${st}.`);
    else if (Number(stripMarks(row.cells[1] ?? "")) !== (tally.get(st) ?? 0)) out.push(`PROGRAM_CONFLICTS §6: ${st} er ${stripMarks(row.cells[1] ?? "")} i oppsummeringen, men det er ${tally.get(st) ?? 0} rader med den statusen.`);
  }
  const sumRow = statusTable.find((t) => stripMarks(t.cells[0] ?? "").toLowerCase() === "sum");
  if (sumRow === undefined) out.push("PROGRAM_CONFLICTS §6: statustabellen mangler Sum-raden.");
  else if (Number(stripMarks(sumRow.cells[1] ?? "")) !== rows.length) out.push(`PROGRAM_CONFLICTS §6: Sum er ${stripMarks(sumRow.cells[1] ?? "")}, men det er ${rows.length} rader (grep -c '^#### PCF-' gir ${headingLines}).`);
  const planTable = tables.filter((t) => /^plan$/i.test(t.header[0] ?? ""));
  const planHeader = planTable[0]?.header.map((h) => stripMarks(h)) ?? [];
  if (planHeader.slice(1, 1 + CONFLICT_STATUSES.length).join(",") !== CONFLICT_STATUSES.join(",")) out.push(`PROGRAM_CONFLICTS §6: plan-tabellens kolonner er «${planHeader.join(", ")}», skal være Plan, ${CONFLICT_STATUSES.join(", ")}, Sum.`);
  for (let p = 1; p <= 6; p += 1) {
    const row = planTable.find((t) => stripMarks(t.cells[0] ?? "") === `HF${p}`);
    if (row === undefined) {
      out.push(`PROGRAM_CONFLICTS §6: plan-tabellen mangler HF${p}.`);
      continue;
    }
    CONFLICT_STATUSES.forEach((st, i) => {
      const got = Number(stripMarks(row.cells[1 + i] ?? ""));
      const want = byPlan.get(`${p}|${st}`) ?? 0;
      if (got !== want) out.push(`PROGRAM_CONFLICTS §6: HF${p} ${st} er ${got} i plan-tabellen, men det er ${want} rader.`);
    });
    const want = rows.filter((r) => r.plan === p).length;
    if (Number(stripMarks(row.cells[1 + CONFLICT_STATUSES.length] ?? "")) !== want) out.push(`PROGRAM_CONFLICTS §6: HF${p} Sum er ${stripMarks(row.cells[1 + CONFLICT_STATUSES.length] ?? "")}, men det er ${want} rader.`);
  }
  const planSum = planTable.find((t) => stripMarks(t.cells[0] ?? "").toLowerCase() === "sum");
  if (planSum === undefined) out.push("PROGRAM_CONFLICTS §6: plan-tabellen mangler Sum-raden.");
  else {
    CONFLICT_STATUSES.forEach((st, i) => {
      if (Number(stripMarks(planSum.cells[1 + i] ?? "")) !== (tally.get(st) ?? 0)) out.push(`PROGRAM_CONFLICTS §6: plan-tabellens Sum for ${st} er ${stripMarks(planSum.cells[1 + i] ?? "")}, men det er ${tally.get(st) ?? 0} rader.`);
    });
    if (Number(stripMarks(planSum.cells[1 + CONFLICT_STATUSES.length] ?? "")) !== rows.length) out.push(`PROGRAM_CONFLICTS §6: plan-tabellens totalsum er ${stripMarks(planSum.cells[1 + CONFLICT_STATUSES.length] ?? "")}, men det er ${rows.length} rader.`);
  }

  // §6: punktlistene (OPEN_OWNER, OPEN_LEAD, DEFERRED) nevner nøyaktig radene med den statusen, og antallet i parentesen er tellingen
  for (const st of ["OPEN_OWNER", "OPEN_LEAD", "DEFERRED"] as const) {
    const para = paragraphAfter(sum6, new RegExp(`^\\*\\*\`${st}\``));
    const want = rows.filter((r) => statusOf(r) === st).map((r) => r.id).sort();
    if (para === null) {
      out.push(`PROGRAM_CONFLICTS §6: avsnittet «**\`${st}\` (N rader)**» mangler.`);
      continue;
    }
    if (para.count !== want.length) out.push(`PROGRAM_CONFLICTS §6: avsnittet for ${st} sier ${para.count ?? "ingen"} rader, men det er ${want.length}.`);
    const got = pcfIds(para.text).sort();
    if (got.join(",") !== want.join(",")) out.push(`PROGRAM_CONFLICTS §6: ${st}-listen nevner «${got.join(", ")}», radene med den statusen er «${want.join(", ")}».`);
  }

  // Q-114: hver OPEN_OWNER-rad nevnes, og hvert punkt peker på OPEN_OWNER-rader (begge veier); gruppene i §6 er de samme som punktene i Q-114
  const owner = rows.filter((r) => statusOf(r) === "OPEN_OWNER").map((r) => r.id).sort();
  const q114 = rowOf(env.docs.questions, "Q-114");
  if (q114 === null) out.push("PROGRAM_CONFLICTS: Q-114 finnes ikke som rad i OPEN_QUESTIONS.md (eierspørsmålene for OPEN_OWNER-radene).");
  else {
    const inQ = pcfIds(q114).sort();
    if (inQ.join(",") !== owner.join(",")) out.push(`PROGRAM_CONFLICTS ↔ Q-114: Q-114 nevner «${inQ.join(", ")}», OPEN_OWNER-radene er «${owner.join(", ")}».`);
    const segs = pointSegments(q114);
    for (const [k, seg] of segs) {
      const ids = pcfIds(seg.text);
      if (ids.length === 0) out.push(`Q-114 pkt ${k}: peker ikke på noen PCF-rad (hvert [eier]-punkt skal peke på OPEN_OWNER-rader i registeret).`);
      for (const id of ids) if (!owner.includes(id)) out.push(`Q-114 pkt ${k}: ${id} er ikke en OPEN_OWNER-rad.`);
    }
    const bullets = sum6.split("\n").filter((l) => /^- Pkt \d+,/.test(l));
    for (const l of bullets) {
      const k = Number(/^- Pkt (\d+),/.exec(l)![1]);
      const a = pcfIds(l).sort().join(",");
      const b = pcfIds(segs.get(k)?.text ?? "").sort().join(",");
      if (a !== b) out.push(`PROGRAM_CONFLICTS §6 «Pkt ${k}» nevner «${a}», men Q-114 pkt ${k} nevner «${b}».`);
    }
    if (bullets.length !== segs.size) out.push(`PROGRAM_CONFLICTS §6 har ${bullets.length} «Pkt n»-linjer, Q-114 har ${segs.size} punkter.`);
  }

  // Referanser: D-, Q-, JARVIS-id-er, PCF-id-er, komponent-id-er og filstier finnes
  const dIds = new Set(registerRows(env.docs.decisions, "D").map((r) => r.id));
  const qIds = new Set(registerRows(env.docs.questions, "Q").map((r) => r.id));
  const jIds = new Set(registerRows(env.docs.ledger, "JARVIS").map((r) => r.id));
  const rowIds = new Set(rows.map((r) => r.id));
  const prefixes = new Set([...env.componentIds].map((c) => c.split(".")[0]!));
  const seenMissing = new Set<string>();
  const missing = (where: string, what: string): void => {
    const key = `${where}|${what}`;
    if (!seenMissing.has(key)) {
      seenMissing.add(key);
      out.push(`PROGRAM_CONFLICTS ${where}: ${what}`);
    }
  };
  const checkText = (where: string, text: string, compField: boolean): void => {
    for (const m of text.matchAll(/(?<![\w-])D-(\d{1,4})(?![\w-])/g)) if (!dIds.has(`D-${m[1]}`)) missing(where, `D-${m[1]} finnes ikke som rad i DECISIONS_AND_ASSUMPTIONS.md`);
    for (const m of text.matchAll(/(?<![\w-])Q-(\d{1,3})(?![\w-])/g)) if (!qIds.has(`Q-${m[1]}`)) missing(where, `Q-${m[1]} finnes ikke som rad i OPEN_QUESTIONS.md (et reservert, ubrukt Q-nummer er ikke en rad)`);
    for (const m of text.matchAll(/(?<![\w-])JARVIS-(\d{3})(?![\w-])/g)) if (!jIds.has(`JARVIS-${m[1]}`)) missing(where, `JARVIS-${m[1]} finnes ikke i funnregisteret`);
    for (const m of text.matchAll(/PCF-[1-6]-\d{2}/g)) if (!rowIds.has(m[0])) missing(where, `${m[0]} finnes ikke som rad i registeret`);
    for (const m of text.matchAll(/(?<![\w-])Q-(\d{1,3}) pkt (\d{1,2})(?![\d])/g)) {
      const qrow = rowOf(env.docs.questions, `Q-${m[1]}`);
      if (qrow !== null && /\(\d{1,2}\) \[/.test(qrow) && !new RegExp(`\\(${m[2]}\\) \\[`).test(qrow)) missing(where, `Q-${m[1]} har ikke punkt ${m[2]}`);
    }
    for (const p of repoPaths(text)) if (!env.exists(p) && !env.exists(`${p}.ts`) && !env.exists(`${p}.md`)) missing(where, `filen ${p} finnes ikke`);
    if (compField) {
      for (const m of text.matchAll(/`([a-z]+\.[a-z0-9][a-z0-9-]*)`/g)) {
        const [pre] = m[1]!.split(".");
        if (prefixes.has(pre!) && !env.componentIds.has(m[1]!)) missing(where, `komponenten ${m[1]} finnes ikke i config/program/components/`);
      }
    }
  };
  for (const r of rows) {
    for (const f of r.fields) checkText(r.id, f.value, f.name === "Komponenter og kontrakter");
    const st = statusOf(r);
    const flat = r.fields.map((f) => f.value).join(" ");
    if (st === "RESOLVED_BY_ADOPTION" && !/D-523/.test(flat)) out.push(`PROGRAM_CONFLICTS ${r.id}: RESOLVED_BY_ADOPTION krever at D-523 er nevnt (§3).`);
    if (st === "IMPLEMENTED_SAFE_DEFAULT") {
      if (!/(?<![\w-])D-\d{1,4}(?![\w-])/.test(flat)) out.push(`PROGRAM_CONFLICTS ${r.id}: IMPLEMENTED_SAFE_DEFAULT krever en D-nnn (§3).`);
      if (repoPaths(flat).length === 0) out.push(`PROGRAM_CONFLICTS ${r.id}: IMPLEMENTED_SAFE_DEFAULT krever minst én filsti som binder standarden (§3).`);
    }
    if (st === "OPEN_OWNER" && !/(?<![\w-])Q-\d{1,3}(?![\w-])/.test(fieldValue(r, "Referanse"))) out.push(`PROGRAM_CONFLICTS ${r.id}: OPEN_OWNER krever en lenke til et Q-nn i «Referanse» (§3).`);
    if (st === "OPEN_LEAD" && !/lead/i.test(fieldValue(r, "Hvem avgjør"))) out.push(`PROGRAM_CONFLICTS ${r.id}: OPEN_LEAD skal si at lead avgjør i «Hvem avgjør» (§3).`);
  }
  // Resten av dokumentet (innledning, §1-§4, §6-§7): id-ene finnes også der
  const notRows = md.split("\n").filter((l) => !l.startsWith("#### PCF-") && !/^- \*\*/.test(l)).join("\n");
  checkText("(øvrig tekst)", notRows, false);
  return out;
}

export const CONFLICT_DOC = PATHS.conflicts;
