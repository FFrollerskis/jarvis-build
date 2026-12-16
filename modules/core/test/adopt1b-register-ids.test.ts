import { describe, expect, it } from "vitest";
import { collapseWhitespace, editMatch, loadEnv, mapAt, mapLine, mapWhere, mutate, need, prepend, registerRows, sectionByHeading, tableRows, withDoc, type Env } from "./fixtures/adopt1b-doc-lib.ts";
import { D_ASCENDING_FROM, HEADING_WORDS, KNOWN_D_DUPLICATES, KNOWN_D_GAPS, Q_DESCENDING_FROM, SHAPED_TABLE_DOCS, idProblems, matrixProblems, ownerActionProblems, parseCounters, tableShapeProblems } from "./fixtures/adopt1b-registers-lib.ts";

/**
 * WP-ADOPT1b (DOCW7 F14): id-ene og tellerne i de delte registrene er menneskeskrevne og kan drive fra hverandre uten at noe feller. Vaktene teller PÅ NYTT fra registrene:
 *   (a) D-, Q- og JARVIS-id-er er unike, og stigende i den delen av registeret som er stigende (D fra D-400, JARVIS overalt; «Åpne spørsmål» er nyeste først fra Q-100). Historiske uregelmessigheter er NAVNGITT
 *       (D-166 står to ganger; D-492 til D-494 ble aldri brukt) og skjuler ikke en ny; et hull må være oppgitt som «reservert» i PROJECT_STATUS.
 *   (b) tellerlinjen i PROJECT_STATUS («siste D-…, Q-…, JARVIS-…») og tittelen «JARVIS-001 … JARVIS-N» i funnregisteret er lik høyeste id; «Regel (n)»-etikettene i D-radene er sammenhengende.
 *   Samme slags telling for OWNER_ACTIONS (N-, L- og E-id-er, «Seks EIER-punkter» mot tabellens rader, «22 totalt») og lukkingsmatrisen (seksjonsnummer, bølgehenvisninger og radetiketter mot runbooken),
 *   og tabellform i matrisen, OWNER_ACTIONS og PROGRAM_CONFLICTS (hver rad har like mange celler som overskriften; en celle som mangler flytter kolonnene).
 * Vaktene LESER bare; lead flytter tellerne sammen med radene. Selvtestene finner stedene sine ut fra STRUKTUR (de to høyeste id-ene, første tabellrad, den første «§n bølge w»-henvisningen) og legger tellerlinjer FØRST i
 * en kopi av PROJECT_STATUS (vaktene bruker første treff), aldri ut fra en fast setning eller et fast id-nummer: lead flytter tellerne i hver pakke, og en vanlig oppdatering skal ikke gjøre selvtestene røde.
 */
const env = loadEnv();
const mentions = (problems: readonly string[], needle: string): boolean => problems.some((p) => p.includes(needle));

/** Kopi av miljøet der to linjer (som begynner med hvert sitt prefiks) bytter plass. */
function swapLines(base: Env, key: "questions" | "decisions", a: string, b: string): Env {
  const lines = base.docs[key].split("\n");
  const ia = lines.findIndex((l) => l.startsWith(a));
  const ib = lines.findIndex((l) => l.startsWith(b));
  if (ia < 0 || ib < 0) throw new Error("selvtest: linjene som skal bytte plass finnes ikke");
  [lines[ia], lines[ib]] = [lines[ib]!, lines[ia]!];
  return withDoc(base, key, lines.join("\n"));
}

/** Id-numrene i et register, stigende og unike; `top(nums, 1)` er høyeste, `top(nums, 2)` nest høyeste osv. */
const idNums = (md: string, prefix: "D" | "Q" | "JARVIS"): number[] => [...new Set(registerRows(md, prefix).map((r) => r.num))].sort((a, b) => a - b);
const top = (nums: readonly number[], k: number): number => need(nums[nums.length - k], `en id nr. ${k} fra toppen`);
const jid = (n: number): string => `JARVIS-${String(n).padStart(3, "0")}`;
/** Raden `| <id> |` i et register får en ny id (første forekomst i linjen, altså id-cellen). */
const renumber = (base: Env, key: "decisions" | "questions" | "ledger", from: string, to: string): Env => mapLine(base, key, `| ${from} |`, (l) => l.replace(from, to));

describe("idvakt: registrene og tellerne er konsistente (WP-ADOPT1b)", () => {
  it("D-, Q- og JARVIS-id-er er unike, hull er forklart, og tellerlinjen og ledgerens tittel er lik høyeste id", () => {
    expect(idProblems(env)).toEqual([]);
  });

  it("tellerlinjen i PROJECT_STATUS er maskinlesbar (siste id-er), og tolkningen av «reservert» og «siste» er riktig", () => {
    const c = parseCounters(env.docs.status);
    expect(c.dLast.length).toBeGreaterThan(0);
    expect(c.qLast.length).toBeGreaterThan(0);
    expect(c.jLast.length).toBe(1);
    const s = parseCounters("Hvor står hva: siste D-10 og D-12; D-11 er reservert. siste Q-5; Q-4 er reservert. siste JARVIS-007.");
    expect(s).toEqual({ dLast: [10, 12], qLast: [5], jLast: [7], dReserved: [11], qReserved: [4] });
  });

  it("de navngitte historiske unntakene (D-166 to ganger; hullet D-492 til D-494) gjelder fortsatt, og er ikke utvidet", () => {
    expect(KNOWN_D_DUPLICATES).toEqual([166]);
    expect(KNOWN_D_GAPS).toEqual([492, 493, 494]);
    expect(D_ASCENDING_FROM).toBe(400);
    const d166 = env.docs.decisions.split("\n").filter((l) => l.startsWith("| D-166 |"));
    expect(d166).toHaveLength(2);
    for (const n of KNOWN_D_GAPS) expect(env.docs.decisions.includes(`| D-${n} |`)).toBe(false);
  });

  it("OWNER_ACTIONS: N-, L- og E-id-er, EIER-overskriftene mot tabellene og «n totalt» stemmer", () => {
    expect(ownerActionProblems(env)).toEqual([]);
  });

  it("lukkingsmatrisen: seksjonene er nummerert uten hull, bølgehenvisningene stemmer og radetikettene finnes i runbooken", () => {
    expect(matrixProblems(env)).toEqual([]);
  });

  it("tabellform: hver rad i lukkingsmatrisen, OWNER_ACTIONS og PROGRAM_CONFLICTS har like mange celler som overskriftsraden", () => {
    expect(tableShapeProblems(env)).toEqual([]);
    expect(SHAPED_TABLE_DOCS).toEqual(["matrix", "owner", "conflicts"]);
  });
});

describe("idvakt: selvtest (en vakt som aldri feller noe er vakuøs)", () => {
  it("en D-rad omnummerert til en id som er oppgitt som reservert felles: raden mangler og den reserverte id-en er brukt", () => {
    const nums = idNums(env.docs.decisions, "D");
    const victim = top(nums, 2);
    const fresh = top(nums, 1) + 1;
    const p = idProblems(renumber(prepend(env, "status", `D-${fresh} er reservert.`), "decisions", `D-${victim}`, `D-${fresh}`));
    expect(mentions(p, `D-${fresh} er oppgitt som reservert`)).toBe(true);
    expect(mentions(p, `D-${victim} mangler`)).toBe(true);
    expect(mentions(p, "SAMME PR")).toBe(true);
  });

  it("en D-rad omnummerert til en id som allerede finnes (duplikat) felles", () => {
    const nums = idNums(env.docs.decisions, "D");
    const victim = top(nums, 2);
    const twin = top(nums, 3);
    const p = idProblems(renumber(env, "decisions", `D-${victim}`, `D-${twin}`));
    expect(mentions(p, `D-${twin} står 2 ganger`)).toBe(true);
    expect(mentions(p, `D-${victim} mangler`)).toBe(true);
  });

  it("to D-rader i feil rekkefølge (de to høyeste bytter plass) felles: id-ene skal være stigende fra D-400", () => {
    const nums = idNums(env.docs.decisions, "D");
    const p = idProblems(swapLines(env, "decisions", `| D-${top(nums, 1)} |`, `| D-${top(nums, 2)} |`));
    expect(mentions(p, `fra D-${D_ASCENDING_FROM} skal id-ene være stigende`)).toBe(true);
  });

  it("et Q-nummer som gjentas, og et Q-nummer omnummerert til en reservert id, felles", () => {
    const nums = idNums(env.docs.questions, "Q");
    const victim = top(nums, 2);
    const twin = top(nums, 3);
    const fresh = top(nums, 1) + 1;
    expect(mentions(idProblems(renumber(env, "questions", `Q-${victim}`, `Q-${twin}`)), `Q-${twin} står 2 ganger`)).toBe(true);
    const p = idProblems(renumber(prepend(env, "status", `Q-${fresh} er reservert.`), "questions", `Q-${victim}`, `Q-${fresh}`));
    expect(mentions(p, `Q-${fresh} er oppgitt som reservert`)).toBe(true);
    expect(mentions(p, `Q-${victim} mangler`)).toBe(true);
  });

  it("to åpne spørsmål i feil rekkefølge (de to nyeste bytter plass) felles", () => {
    const open = sectionByHeading(env.docs.questions, "## Åpne spørsmål") ?? "";
    const rows = registerRows(open, "Q").filter((r) => r.num >= Q_DESCENDING_FROM);
    const a = need(rows[0], "et åpent spørsmål");
    const b = need(rows[1], "et nr. to åpent spørsmål");
    const p = idProblems(swapLines(env, "questions", `| ${a.id} |`, `| ${b.id} |`));
    expect(mentions(p, `i «Åpne spørsmål»; fra Q-${Q_DESCENDING_FROM} er rekkefølgen nyeste først`)).toBe(true);
  });

  it("et JARVIS-nummer som gjentas, og hullet det etterlater, felles", () => {
    const nums = idNums(env.docs.ledger, "JARVIS");
    const victim = top(nums, 2);
    const twin = top(nums, 3);
    const p = idProblems(renumber(env, "ledger", jid(victim), jid(twin)));
    expect(mentions(p, `${jid(twin)} står 2 ganger`)).toBe(true);
    expect(mentions(p, `${jid(victim)} mangler`)).toBe(true);
  });

  it("ledgerens tittel som ikke er lik høyeste id felles", () => {
    const max = top(idNums(env.docs.ledger, "JARVIS"), 1);
    const m = editMatch(env, "ledger", /^(#[^\n]*JARVIS-001 … JARVIS-)(\d+)/, (x) => `${x[1]}${Number(x[2]) - 1}`);
    expect(mentions(idProblems(m), `tittelen sier JARVIS-${max - 1}, men høyeste id er ${jid(max)}`)).toBe(true);
  });

  it("tellerlinjen i PROJECT_STATUS som ikke er flyttet (siste D, siste JARVIS) felles", () => {
    const dn = idNums(env.docs.decisions, "D");
    const jn = idNums(env.docs.ledger, "JARVIS");
    const behindD = idProblems(prepend(env, "status", `siste D-${top(dn, 3)}`));
    expect(mentions(behindD, `sier «siste D-${top(dn, 3)}», men høyeste id i registeret er D-${top(dn, 1)}`)).toBe(true);
    const behindJ = idProblems(prepend(env, "status", `siste ${jid(top(jn, 8))}`));
    expect(mentions(behindJ, `sier «siste ${jid(top(jn, 8))}», men høyeste id i registeret er ${jid(top(jn, 1))}`)).toBe(true);
    const noCounter = idProblems(withDoc(env, "status", env.docs.status.replace(/siste D-\d+/g, "sist D")));
    expect(mentions(noCounter, "har ikke lenger «siste D-nnn»-linjen")).toBe(true);
  });

  it("en D-rad med to like «Regel (n)»-etiketter (den siste får samme nummer som den forrige) felles", () => {
    const withLabels = registerRows(env.docs.decisions, "D").filter((r) => r.num >= D_ASCENDING_FROM && [...r.text.matchAll(/\*\*Regel \((\d+)\)/g)].length >= 2);
    const row = need(withLabels[0], "en D-rad med minst to «**Regel (n)»-etiketter");
    const all = [...row.text.matchAll(/\*\*Regel \((\d+)\)/g)];
    const last = need(all[all.length - 1], "en siste etikett");
    const m = mapAt(env, "decisions", row.line, (l) => l.slice(0, last.index) + `**Regel (${Number(last[1]) - 1})` + l.slice(last.index! + last[0].length));
    expect(mentions(idProblems(m), `${row.id}: «**Regel (n)»-etikettene er`)).toBe(true);
  });

  it("OWNER_ACTIONS: en N- og en L-id som er omnummerert, EIER-overskriftens tallord og «n totalt» som ikke stemmer, felles", () => {
    const rows = tableRows(env.docs.owner);
    for (const prefix of ["N", "L"] as const) {
      const ids = rows.filter((r) => new RegExp(`^${prefix}\\d+$`).test(r.cells[0] ?? ""));
      const last = need(ids[ids.length - 1], `en ${prefix}-rad`);
      const n = Number((last.cells[0] ?? "").slice(1));
      const m = mapAt(env, "owner", last.line, (l) => l.replace(`| ${prefix}${n} |`, `| ${prefix}${n - 1} |`));
      expect(mentions(ownerActionProblems(m), `${prefix}${n - 1} står som nr. ${n}`), prefix).toBe(true);
    }
    const head = need(env.docs.owner.split("\n").map((l, i) => ({ l, i })).find((x) => /^### \d+\.\d+ \S+ EIER-punkter/.test(x.l)), "en «### n.m <tall> EIER-punkter»-overskrift");
    const word = /^### \d+\.\d+ (\S+) EIER-punkter/.exec(head.l)![1]!;
    const real = need(HEADING_WORDS[word], `tallordet «${word}»`);
    const entries = Object.entries(HEADING_WORDS);
    const wrong = need(entries.find(([, n]) => n === real - 1) ?? entries.find(([, n]) => n === real + 1), "et annet tallord");
    const heading = mapAt(env, "owner", head.i + 1, (l) => l.replace(` ${word} EIER-punkter`, ` ${wrong[0]} EIER-punkter`));
    expect(mentions(ownerActionProblems(heading), `overskriften sier ${wrong[0].toLowerCase()} (${wrong[1]}) EIER-punkter, men tabellen har ${real} rader`)).toBe(true);
    const total = ownerActionProblems(prepend(env, "status", "EIER-punkter som venter (999 totalt)."));
    expect(mentions(total, "sier «999 totalt» EIER-punkter, men OWNER_ACTIONS har")).toBe(true);
  });

  it("OWNER_ACTIONS: «§n: Nx til Ny» i PROJECT_STATUS som ikke stemmer med seksjonen felles", () => {
    const ref = need([...collapseWhitespace(env.docs.status).matchAll(/§(\d+): N(\d+) til N(\d+) og (\S+) EIER-punkter/g)][0], "en «§n: Nx til Ny og <tall> EIER-punkter»-henvisning");
    const [, sec, lo, hi, word] = ref;
    const short = ownerActionProblems(prepend(env, "status", `§${sec}: N${lo} til N${Number(hi) - 1}`));
    expect(mentions(short, `OWNER_ACTIONS §${sec} har N${lo} til N${Number(hi) - 1}`)).toBe(true);
    const wrongWord = word!.toLowerCase() === "seks" ? "syv" : "seks";
    const wrong = ownerActionProblems(prepend(env, "status", `§${sec}: N${lo} til N${hi} og ${wrongWord} EIER-punkter`));
    expect(mentions(wrong, `«${wrongWord} EIER-punkter» for §${sec}`)).toBe(true);
  });

  it("lukkingsmatrisen: en seksjon omnummerert, og radetiketter som ikke finnes i runbooken, felles", () => {
    const ref = need([...collapseWhitespace(env.docs.status).matchAll(/§(\d+) bølge (\d+)/g)][0], "en «§n bølge w»-henvisning");
    const s = Number(ref[1]);
    const p = matrixProblems(mapWhere(env, "matrix", (l) => l.startsWith(`## ${s}. `), (l) => l.replace(`## ${s}.`, `## ${s + 1}.`)));
    expect(mentions(p, `er nr. ${s} i rekkefølgen`)).toBe(true);
    expect(mentions(p, `sier CLOSURE_MATRIX §${s} er bølge ${ref[2]}`)).toBe(true);
    const heads = env.docs.matrix.split("\n").map((l, i) => ({ l, i })).filter((x) => /^## \d+\. /.test(x.l));
    const lastLine = need(heads[heads.length - 1], "en siste seksjon").i + 1;
    const labelled = tableRows(env.docs.matrix)
      .filter((r) => r.line > lastLine)
      .map((r) => ({ r, m: /^WP-([A-Za-z0-9]+) ([A-Z]{2,3}\d+)\b/.exec(r.cells[0] ?? "") }))
      .filter((x) => x.m !== null && env.runbooks.some((f) => f.toUpperCase().startsWith(`WP${x.m![1]!.toUpperCase()}_`)));
    expect(labelled.length).toBeGreaterThan(0);
    for (const { r, m } of labelled.slice(0, 2)) {
      const label = m![2]!;
      const broken = mapAt(env, "matrix", r.line, (l) => l.replace(` ${label} `, ` ${label}9999 `));
      expect(mentions(matrixProblems(broken), `etiketten ${label}9999`), label).toBe(true);
    }
  });

  it("tabellform: en celle som mangler, en celle for mye og en uescapet «|» felles, med linjenummer og dokument", () => {
    const firstRow = (key: "matrix" | "owner" | "conflicts") => need(tableRows(env.docs[key]).find((r) => !/\\\|/.test(env.docs[key].split("\n")[r.line - 1] ?? "")), `en tabellrad i ${key}`);
    const r = firstRow("matrix");
    const missing = tableShapeProblems(mapAt(env, "matrix", r.line, (l) => {
      const parts = l.split("|");
      parts.splice(2, 1);
      return parts.join("|");
    }));
    expect(missing).toHaveLength(1);
    expect(mentions(missing, "docs/CLOSURE_MATRIX_HF1_HF2.md:")).toBe(true);
    expect(mentions(missing, `«${(r.cells[0] ?? "").slice(0, 40)}» har ${r.header.length - 1} celler, men overskriftsraden har ${r.header.length}`)).toBe(true);
    for (const [key, file] of [["owner", "OWNER_ACTIONS_HF1_HF2.md:"], ["conflicts", "PROGRAM_CONFLICTS.md:"]] as const) {
      const row = firstRow(key);
      expect(mentions(tableShapeProblems(mapAt(env, key, row.line, (l) => `${l} ekstra |`)), file), key).toBe(true);
    }
  });

  it("selvtesthjelperne endrer nøyaktig det de skal, og feiler høyt når de ikke endrer noe eller treffer flere steder", () => {
    const row = need(registerRows(env.docs.ledger, "JARVIS")[0], "en JARVIS-rad");
    const m = mapLine(env, "ledger", `| ${row.id} |`, (l) => `${l} `);
    expect(m.docs.ledger).not.toBe(env.docs.ledger);
    expect(m.docs.ledger.split("\n").length).toBe(env.docs.ledger.split("\n").length);
    expect(() => mapAt(env, "ledger", 1, (l) => l)).toThrow(/ingen forskjell/);
    expect(() => mapWhere(env, "ledger", () => true, (l) => `${l}x`)).toThrow(/nøyaktig én/);
    expect(() => editMatch(env, "ledger", /JARVIS/, (x) => `${x[0]}x`)).toThrow(/nøyaktig ett/);
    expect(() => mutate(env, "ledger", "finnes-ikke-i-noe-dokument-xyz", "z")).toThrow(/finnes ikke/);
  });
});
