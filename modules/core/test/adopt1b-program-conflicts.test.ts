import { describe, expect, it } from "vitest";
import { editMatch, loadEnv, mapAt, mapLine, mapWhere, need, pointSegments, rowOf, tableRows, withDoc, type Env } from "./fixtures/adopt1b-doc-lib.ts";
import { CONFLICT_FIELDS, CONFLICT_STATUSES, conflictProblems, parseConflicts, requiredFieldNames, statusOf } from "./fixtures/adopt1b-conflicts-lib.ts";

/**
 * WP-ADOPT1b (D-523 punkt 7(i), LOW 6): `docs/PROGRAM_CONFLICTS.md` er registeret som HF6 §24.2 krever; en konflikt som ikke står der er ikke avgjort. Vakten teller radene PÅ NYTT (aldri et hardkodet tall) og krever:
 * åtte felt per rad i fast rekkefølge, lukket statusliste, unike og sammenhengende id-er per plan, §6 lik tellingen (status, plan og punktlistene), hver OPEN_OWNER-rad nevnt i Q-114 og hvert Q-114-punkt på OPEN_OWNER-rader
 * (begge veier), og at alle D-, Q- og JARVIS-id-er, PCF-id-er, komponent-id-er og filstier som nevnes finnes. Registeret erstatter ingen regel (ADR-001 addendum 1 §7.6): vakten gjør det bare vanskelig å la det råtne.
 * Selvtestene finner stedene sine ut fra STRUKTUR (første rad, første OPEN_OWNER-rad, tabellraden til en plan, siste rad), aldri ut fra en fast setning eller et fast radnummer: registeret vedlikeholdes av lead (rader legges til, statuser og tall endres),
 * og en vanlig oppdatering skal ikke gjøre selvtestene røde.
 */
const env = loadEnv();
const parsed = parseConflicts(env.docs.conflicts);
const mentions = (problems: readonly string[], needle: string): boolean => problems.some((p) => p.includes(needle));
const rowsWith = (st: string) => parsed.rows.filter((r) => statusOf(r) === st);
const pcf = (s: string): string[] => [...new Set([...s.matchAll(/PCF-[1-6]-\d{2}/g)].map((m) => m[0]))];

/** Kopi av miljøet der raden `id` (fra overskriften til neste overskrift) er endret linje for linje. */
function editRow(base: Env, id: string, fn: (lines: string[]) => string[]): Env {
  const lines = base.docs.conflicts.split("\n");
  const start = lines.findIndex((l) => l.startsWith(`#### ${id} `));
  if (start < 0) throw new Error(`selvtest: ${id} finnes ikke`);
  let end = start + 1;
  while (end < lines.length && !lines[end]!.startsWith("#")) end += 1;
  return withDoc(base, "conflicts", [...lines.slice(0, start), ...fn(lines.slice(start, end)), ...lines.slice(end)].join("\n"));
}

/** Feltet «Referanse» (og dets fortsettelseslinjer) byttet med en tekst uten Q-lenke. */
function withoutQLink(lines: string[]): string[] {
  const at = lines.findIndex((x) => x.startsWith("- **Referanse:**"));
  if (at < 0) throw new Error("selvtest: raden har ikke «Referanse»");
  let end = at + 1;
  while (end < lines.length && lines[end]!.trim() !== "" && !lines[end]!.startsWith("- **")) end += 1;
  return [...lines.slice(0, at), "- **Referanse:** ADR-001 §2.1 og D-41.", ...lines.slice(end)];
}

describe("registervakt: PROGRAM_CONFLICTS er konsistent og telt på nytt (WP-ADOPT1b)", () => {
  it("de virkelige radene og oppsummeringen henger sammen (felter, statuser, id-er, §6, Q-114 og referanser)", () => {
    expect(conflictProblems(env)).toEqual([]);
  });

  it("registeret har rader i alle seks plangrupper, og antallet kommer fra telling (ikke et pinnet tall)", () => {
    expect(parsed.rows.length).toBe(parsed.headingLines);
    expect(parsed.rows.length).toBeGreaterThanOrEqual(40);
    const plans = new Set(parsed.rows.map((r) => r.plan));
    expect([...plans].sort()).toEqual([1, 2, 3, 4, 5, 6]);
    const total = CONFLICT_STATUSES.reduce((n, st) => n + parsed.rows.filter((r) => statusOf(r) === st).length, 0);
    expect(total).toBe(parsed.rows.length);
    for (const r of parsed.rows) expect(requiredFieldNames(r), r.id).toEqual([...CONFLICT_FIELDS]);
  });
});

describe("registervakt: selvtest (en vakt som aldri feller noe er vakuøs)", () => {
  it("et feltnavn endret («Konflikt» til «Konflikten») i én rad felles", () => {
    const row = need(parsed.rows[0], "en første rad");
    const m = editRow(env, row.id, (l) => l.map((x) => x.replace(`- **${CONFLICT_FIELDS[0]}:**`, `- **${CONFLICT_FIELDS[0]}en:**`)));
    expect(mentions(conflictProblems(m), row.id)).toBe(true);
    expect(mentions(conflictProblems(m), "skal være nøyaktig de åtte")).toBe(true);
  });

  it("en OPEN_OWNER-rad byttet til IMPLEMENTED_SAFE_DEFAULT felles (tellingen, §6-listene og Q-114 er uenige)", () => {
    const owner = rowsWith("OPEN_OWNER");
    const row = need(owner[0], "en OPEN_OWNER-rad");
    const m = editRow(env, row.id, (l) => l.map((x) => (x.startsWith("- **Status:**") ? "- **Status:** `IMPLEMENTED_SAFE_DEFAULT`" : x)));
    const p = conflictProblems(m);
    expect(mentions(p, `§6: OPEN_OWNER er ${owner.length} i oppsummeringen, men det er ${owner.length - 1}`)).toBe(true);
    expect(mentions(p, "OPEN_OWNER-listen nevner")).toBe(true);
    expect(mentions(p, "PROGRAM_CONFLICTS ↔ Q-114")).toBe(true);
    const q114 = need(rowOf(env.docs.questions, "Q-114"), "raden Q-114");
    for (const [k, seg] of pointSegments(q114)) if (seg.text.includes(row.id)) expect(mentions(p, `Q-114 pkt ${k}: ${row.id} er ikke en OPEN_OWNER-rad`), `pkt ${k}`).toBe(true);
  });

  it("en radoverskrift slettet felles (tellingen, §6 og feltene er uenige)", () => {
    const n = parsed.rows.length;
    const last = need(parsed.rows[n - 1], "en siste rad");
    const m = mapAt(env, "conflicts", last.line, () => "");
    const p = conflictProblems(m);
    expect(mentions(p, `§6: Sum er ${n}, men det er ${n - 1} rader`)).toBe(true);
    expect(mentions(p, "feltene er")).toBe(true);
  });

  it("et tall i §6 (OPEN_OWNER pluss én) endret felles", () => {
    const n = rowsWith("OPEN_OWNER").length;
    const m = editMatch(env, "conflicts", /\| `OPEN_OWNER` \| (\d+) \|/, (x) => `| \`OPEN_OWNER\` | ${Number(x[1]) + 1} |`);
    expect(mentions(conflictProblems(m), `OPEN_OWNER er ${n + 1} i oppsummeringen, men det er ${n}`)).toBe(true);
  });

  it("et tall i plan-tabellen og i en plangruppe-overskrift endret felles", () => {
    const col = CONFLICT_STATUSES.indexOf("IMPLEMENTED_SAFE_DEFAULT") + 1;
    const planRow = need(tableRows(env.docs.conflicts).find((t) => /^plan$/i.test(t.header[0] ?? "") && t.cells[0] === "HF2"), "HF2-raden i plan-tabellen");
    const was = Number(planRow.cells[col]);
    const tab = mapAt(env, "conflicts", planRow.line, (l) => l.split("|").map((c, i) => (i === col + 1 ? ` ${was + 1} ` : c)).join("|"));
    expect(mentions(conflictProblems(tab), `HF2 IMPLEMENTED_SAFE_DEFAULT er ${was + 1} i plan-tabellen, men det er ${was}`)).toBe(true);
    const g = need(parsed.groups.find((x) => x.group === 2), "plangruppen 5.2");
    const declared = need(g.declared, "et antall i plangruppe-overskriften");
    const head = mapAt(env, "conflicts", g.line, (l) => l.replace(/\(\d+ rad(?:er)?\)/, `(${declared + 1} rader)`));
    expect(mentions(conflictProblems(head), `overskriften sier ${declared + 1} rader, men det er ${declared}`)).toBe(true);
  });

  it("en id som gjentas, en id som hopper, og en rad i feil plangruppe felles", () => {
    const plan3 = parsed.rows.filter((r) => r.plan === 3);
    const a = need(plan3[0], "en første HF3-rad");
    const b = need(plan3[1], "en andre HF3-rad");
    const dup = mapAt(env, "conflicts", b.line, (l) => l.replace(b.id, a.id));
    expect(mentions(conflictProblems(dup), `${a.id} står 2 ganger`)).toBe(true);
    const gap = mapAt(env, "conflicts", b.line, (l) => l.replace(b.id, `PCF-3-${String(b.seq + 50).padStart(2, "0")}`));
    expect(mentions(conflictProblems(gap), "HF3: radnumrene er")).toBe(true);
    const other = need(parsed.rows.find((r) => r.plan === 4), "en HF4-rad");
    const wrong = mapAt(env, "conflicts", other.line, (l) => l.replace(other.id, `PCF-3-${String(other.seq).padStart(2, "0")}`));
    expect(mentions(conflictProblems(wrong), "står i plangruppe 5.4, men id-en sier HF3")).toBe(true);
  });

  it("en status utenfor den lukkede listen felles", () => {
    const row = need(rowsWith("IMPLEMENTED_SAFE_DEFAULT")[0] ?? parsed.rows[0], "en rad");
    const m = editRow(env, row.id, (l) => l.map((x) => (x.startsWith("- **Status:**") ? "- **Status:** `CLOSED`" : x)));
    expect(mentions(conflictProblems(m), `${row.id}: status «\`CLOSED\`» er ikke ett av`)).toBe(true);
  });

  it("en OPEN_OWNER-rad som Q-114 ikke nevner, og et Q-114-punkt som peker på en rad som ikke er OPEN_OWNER, felles", () => {
    const owner = rowsWith("OPEN_OWNER").map((r) => r.id);
    const other = need(parsed.rows.find((r) => statusOf(r) !== "OPEN_OWNER"), "en rad som ikke er OPEN_OWNER");
    const swapped = mapLine(env, "questions", "| Q-114 |", (l) => l.replace(need(pcf(l).find((id) => owner.includes(id)), "en OPEN_OWNER-id i Q-114"), other.id));
    const p = conflictProblems(swapped);
    expect(mentions(p, "PROGRAM_CONFLICTS ↔ Q-114")).toBe(true);
    expect(mentions(p, `${other.id} er ikke en OPEN_OWNER-rad`)).toBe(true);
  });

  it("en referanse til en D-, Q- eller JARVIS-id som ikke finnes, og til en fil som ikke finnes, felles", () => {
    const row = need(parsed.rows[0], "en første rad");
    const m = editRow(env, row.id, (l) => l.map((x) => (x.startsWith("- **Referanse:**") ? `${x} D-9999, Q-999, JARVIS-999 og \`docs/finnes-ikke.md\`.` : x)));
    const p = conflictProblems(m);
    expect(mentions(p, "D-9999 finnes ikke")).toBe(true);
    expect(mentions(p, "Q-999 finnes ikke")).toBe(true);
    expect(mentions(p, "JARVIS-999 finnes ikke")).toBe(true);
    expect(mentions(p, "filen docs/finnes-ikke.md finnes ikke")).toBe(true);
  });

  it("en komponent-id som ikke finnes i indeksen, og en OPEN_OWNER-rad uten Q-lenke, felles", () => {
    const first = need(parsed.rows[0], "en første rad");
    const comp = editRow(env, first.id, (l) => l.map((x) => (x.startsWith("- **Komponenter og kontrakter:**") ? `${x} og \`core.finnes-ikke\`` : x)));
    expect(mentions(conflictProblems(comp), "komponenten core.finnes-ikke finnes ikke")).toBe(true);
    const owner = need(rowsWith("OPEN_OWNER")[0], "en OPEN_OWNER-rad");
    const noQ = editRow(env, owner.id, withoutQLink);
    expect(mentions(conflictProblems(noQ), `${owner.id}: OPEN_OWNER krever en lenke til et Q-nn`)).toBe(true);
  });

  it("§6-listene: en rad nevnt under feil status, og et «Pkt n»-punkt som peker på feil rad, felles", () => {
    for (const st of ["OPEN_OWNER", "OPEN_LEAD", "DEFERRED"] as const) {
      const foreign = need(parsed.rows.find((r) => statusOf(r) !== st), `en rad som ikke er ${st}`);
      const m = mapWhere(env, "conflicts", (l) => l.startsWith(`**\`${st}\``), (l) => `${l} \`${foreign.id}\``);
      expect(mentions(conflictProblems(m), `${st}-listen nevner`), st).toBe(true);
    }
    const bullet = need(env.docs.conflicts.split("\n").find((l) => /^- Pkt \d+,/.test(l)), "en «Pkt n»-linje i §6");
    const k = Number(/^- Pkt (\d+),/.exec(bullet)![1]);
    const named = pcf(bullet);
    const swap = need(parsed.rows.find((r) => !named.includes(r.id)), "en rad som ikke nevnes i «Pkt n»-linjen");
    const moved = mapWhere(env, "conflicts", (l) => l === bullet, (l) => l.replace(/PCF-[1-6]-\d{2}/, swap.id));
    expect(mentions(conflictProblems(moved), `«Pkt ${k}» nevner`)).toBe(true);
  });

  it("banneret uten «ikke et krav» og et statusvokabular med ett ord for mye felles", () => {
    const lines = env.docs.conflicts.split("\n");
    const head = lines.slice(0, 6).join("\n");
    const noBanner = withDoc(env, "conflicts", [head.replace(/ikke et krav/g, "et krav"), ...lines.slice(6)].join("\n"));
    expect(noBanner.docs.conflicts).not.toBe(env.docs.conflicts);
    expect(mentions(conflictProblems(noBanner), "ikke et krav")).toBe(true);
    const extra = mapWhere(env, "conflicts", (l) => /^\| `DEFERRED` \| \D/.test(l), (l) => `| \`CLOSED\` | Lukket. | ingen | ingen |\n${l}`);
    expect(mentions(conflictProblems(extra), "§3: statusvokabularet er")).toBe(true);
  });
});
