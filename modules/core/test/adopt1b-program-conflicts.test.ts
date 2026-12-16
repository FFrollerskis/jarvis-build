import { describe, expect, it } from "vitest";
import { loadEnv, mutate, withDoc, type Env } from "./fixtures/adopt1b-doc-lib.ts";
import { CONFLICT_FIELDS, CONFLICT_STATUSES, conflictProblems, parseConflicts, requiredFieldNames, statusOf } from "./fixtures/adopt1b-conflicts-lib.ts";

/**
 * WP-ADOPT1b (D-523 punkt 7(i), LOW 6): `docs/PROGRAM_CONFLICTS.md` er registeret som HF6 §24.2 krever; en konflikt som ikke står der er ikke avgjort. Vakten teller radene PÅ NYTT (aldri et hardkodet tall) og krever:
 * åtte felt per rad i fast rekkefølge, lukket statusliste, unike og sammenhengende id-er per plan, §6 lik tellingen (status, plan og punktlistene), hver OPEN_OWNER-rad nevnt i Q-114 og hvert Q-114-punkt på OPEN_OWNER-rader
 * (begge veier), og at alle D-, Q- og JARVIS-id-er, PCF-id-er, komponent-id-er og filstier som nevnes finnes. Registeret erstatter ingen regel (ADR-001 addendum 1 §7.6): vakten gjør det bare vanskelig å la det råtne.
 */
const env = loadEnv();
const parsed = parseConflicts(env.docs.conflicts);
const mentions = (problems: readonly string[], needle: string): boolean => problems.some((p) => p.includes(needle));

/** Kopi av miljøet der raden `id` (fra overskriften til neste overskrift) er endret linje for linje. */
function editRow(base: Env, id: string, fn: (lines: string[]) => string[]): Env {
  const lines = base.docs.conflicts.split("\n");
  const start = lines.findIndex((l) => l.startsWith(`#### ${id} `));
  if (start < 0) throw new Error(`selvtest: ${id} finnes ikke`);
  let end = start + 1;
  while (end < lines.length && !lines[end]!.startsWith("#")) end += 1;
  return withDoc(base, "conflicts", [...lines.slice(0, start), ...fn(lines.slice(start, end)), ...lines.slice(end)].join("\n"));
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
    const m = editRow(env, "PCF-3-02", (l) => l.map((x) => x.replace("- **Konflikt:**", "- **Konflikten:**")));
    expect(mentions(conflictProblems(m), "PCF-3-02")).toBe(true);
    expect(mentions(conflictProblems(m), "skal være nøyaktig de åtte")).toBe(true);
  });

  it("PCF-6-12 byttet fra OPEN_OWNER til IMPLEMENTED_SAFE_DEFAULT felles (tellingen, §6-listene og Q-114 er uenige)", () => {
    const m = editRow(env, "PCF-6-12", (l) => l.map((x) => x.replace("- **Status:** `OPEN_OWNER`", "- **Status:** `IMPLEMENTED_SAFE_DEFAULT`")));
    const p = conflictProblems(m);
    expect(mentions(p, "§6: OPEN_OWNER er 13 i oppsummeringen, men det er 12")).toBe(true);
    expect(mentions(p, "PROGRAM_CONFLICTS ↔ Q-114")).toBe(true);
    expect(mentions(p, "Q-114 pkt 4: PCF-6-12 er ikke en OPEN_OWNER-rad")).toBe(true);
  });

  it("en radoverskrift slettet felles (tellingen, §6 og feltene er uenige)", () => {
    const m = mutate(env, "conflicts", "#### PCF-6-11 · Beslutnings-id-ene D-CI og D-PROG mot repoets D-nnn\n", "");
    const p = conflictProblems(m);
    expect(mentions(p, "§6: Sum er 48, men det er 47 rader")).toBe(true);
    expect(mentions(p, "feltene er")).toBe(true);
  });

  it("et tall i §6 (13 til 14) endret felles", () => {
    expect(mentions(conflictProblems(mutate(env, "conflicts", "| `OPEN_OWNER` | 13 |", "| `OPEN_OWNER` | 14 |")), "OPEN_OWNER er 14 i oppsummeringen, men det er 13")).toBe(true);
  });

  it("et tall i plan-tabellen og i en plangruppe-overskrift endret felles", () => {
    expect(mentions(conflictProblems(mutate(env, "conflicts", "| HF2 | 0 | 2 | 3 | 4 | 3 | 12 |", "| HF2 | 0 | 3 | 3 | 4 | 3 | 12 |")), "HF2 IMPLEMENTED_SAFE_DEFAULT er 3 i plan-tabellen, men det er 2")).toBe(true);
    expect(mentions(conflictProblems(mutate(env, "conflicts", "### 5.2 HF2 (12 rader)", "### 5.2 HF2 (11 rader)")), "overskriften sier 11 rader, men det er 12")).toBe(true);
  });

  it("en id som gjentas, en id som hopper, og en rad i feil plangruppe felles", () => {
    const dup = mutate(env, "conflicts", "#### PCF-3-02 · ", "#### PCF-3-01 · ");
    expect(mentions(conflictProblems(dup), "PCF-3-01 står 2 ganger")).toBe(true);
    const gap = mutate(env, "conflicts", "#### PCF-3-06 · ", "#### PCF-3-07 · ");
    expect(mentions(conflictProblems(gap), "HF3: radnumrene er")).toBe(true);
    const wrong = mutate(env, "conflicts", "#### PCF-4-08 · ", "#### PCF-3-08 · ");
    expect(mentions(conflictProblems(wrong), "står i plangruppe 5.4, men id-en sier HF3")).toBe(true);
  });

  it("en status utenfor den lukkede listen felles", () => {
    const m = editRow(env, "PCF-2-05", (l) => l.map((x) => x.replace(/^- \*\*Status:\*\* `[A-Z_]+`$/, "- **Status:** `CLOSED`")));
    expect(mentions(conflictProblems(m), "PCF-2-05: status «`CLOSED`» er ikke ett av")).toBe(true);
  });

  it("en OPEN_OWNER-rad som Q-114 ikke nevner, og et Q-114-punkt som peker på en rad som ikke er OPEN_OWNER, felles", () => {
    const dropped = mutate(env, "questions", "(`PCF-6-08`)", "(`PCF-6-09`)");
    const p = conflictProblems(dropped);
    expect(mentions(p, "PROGRAM_CONFLICTS ↔ Q-114")).toBe(true);
  });

  it("en referanse til en D-, Q- eller JARVIS-id som ikke finnes, og til en fil som ikke finnes, felles", () => {
    const m = editRow(env, "PCF-1-01", (l) => l.map((x) => (x.startsWith("- **Referanse:**") ? `${x} D-9999, Q-116, JARVIS-999 og \`docs/finnes-ikke.md\`.` : x)));
    const p = conflictProblems(m);
    expect(mentions(p, "D-9999 finnes ikke")).toBe(true);
    expect(mentions(p, "Q-116 finnes ikke")).toBe(true);
    expect(mentions(p, "JARVIS-999 finnes ikke")).toBe(true);
    expect(mentions(p, "filen docs/finnes-ikke.md finnes ikke")).toBe(true);
  });

  it("en komponent-id som ikke finnes i indeksen, og en OPEN_OWNER-rad uten Q-lenke, felles", () => {
    const m = editRow(env, "PCF-1-01", (l) => l.map((x) => (x.startsWith("- **Komponenter og kontrakter:**") ? `${x} og \`core.finnes-ikke\`` : x.startsWith("- **Referanse:**") ? "- **Referanse:** ADR-001 §2.1 og D-41." : x)));
    const p = conflictProblems(m);
    expect(mentions(p, "komponenten core.finnes-ikke finnes ikke")).toBe(true);
    expect(mentions(p, "PCF-1-01: OPEN_OWNER krever en lenke til et Q-nn")).toBe(true);
  });

  it("§6-listene: en OPEN_LEAD-rad som mangler i listen, og et punkt i Q-114 som peker på feil rad, felles", () => {
    const m = mutate(env, "conflicts", "`PCF-2-12` (etiketter for EV-22 og EV-23), ", "");
    expect(mentions(conflictProblems(m), "OPEN_LEAD-listen nevner")).toBe(true);
    const k = mutate(env, "conflicts", "- Pkt 4, faseporten (regel 10) og «Bygges IKKE»-listene mot HF6: `PCF-6-12`.", "- Pkt 4, faseporten (regel 10) og «Bygges IKKE»-listene mot HF6: `PCF-6-08`.");
    expect(mentions(conflictProblems(k), "«Pkt 4» nevner")).toBe(true);
  });

  it("banneret uten «ikke et krav» og et statusvokabular med ett ord for mye felles", () => {
    expect(mentions(conflictProblems(mutate(env, "conflicts", "**ikke et krav**", "**et krav**")), "ikke et krav")).toBe(true);
    const extra = mutate(env, "conflicts", "| `DEFERRED` | Hører til en navngitt senere pakke;", "| `CLOSED` | Lukket. | ingen | ingen |\n| `DEFERRED` | Hører til en navngitt senere pakke;");
    expect(mentions(conflictProblems(extra), "§3: statusvokabularet er")).toBe(true);
  });
});
