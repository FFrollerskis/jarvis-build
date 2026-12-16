import { describe, expect, it } from "vitest";
import { collapseWhitespace, editMatch, loadEnv, mapAt, mapLine, mapWhere, mutate, need, prepend, registerRows, sectionByHeading, tableRows, withDoc, type Env, type TableRow } from "./fixtures/adopt1b-doc-lib.ts";
import { D_ASCENDING_FROM, HEADING_WORDS, KNOWN_D_DUPLICATES, KNOWN_D_GAPS, Q_DESCENDING_FROM, RESERVED_FORMS_HINT, SHAPED_TABLE_DOCS, counterLine, headingNumber, idProblems, matrixProblems, ownerActionProblems, parseCounters, readReservations, tableShapeProblems } from "./fixtures/adopt1b-registers-lib.ts";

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

/** Cellen med E-id-en i en EIER-rad: kolonnen «Id» når tabellen har den, ellers første celle (§9.3 har E-id-en først). */
const idCellOf = (r: TableRow): number => (r.header.indexOf("Id") >= 0 ? r.header.indexOf("Id") : 0);
/** EIER-radene (tabeller med «#» først) som har en E-id, med tallet. Samme E-id står i flere seksjoner (gjentatt eller utvidet), så en id kan ha flere rader. */
const eRowsIn = (base: Env): Array<{ n: number; row: TableRow }> =>
  tableRows(base.docs.owner)
    .filter((r) => (r.header[0] ?? "") === "#")
    .map((row) => ({ row, m: /^E(\d+)/.exec(row.cells[idCellOf(row)] ?? "") }))
    .filter((x): x is { row: TableRow; m: RegExpExecArray } => x.m !== null)
    .map((x) => ({ n: Number(x.m[1]), row: x.row }));
/** E-id-ene i EIER-tabellene, distinkte og stigende. */
const eIdsIn = (base: Env): number[] => [...new Set(eRowsIn(base).map((x) => x.n))].sort((a, b) => a - b);

/**
 * Kopi av miljøet der OWNER_ACTIONS har en NY seksjon (`## <sec>.`) med én N-rad og en EIER-tabell med `count` nye E-id-er under overskriften `### <sec>.3 <heading>`, og der PROJECT_STATUS er flyttet tilsvarende
 * («n totalt», E-listen og «§<sec>: Nx til Nx og <ref>»). Stedet finnes ut fra strukturen (høyeste seksjon, N-id og E-id), aldri fra faste tall: lead fører nye bølger i hver pakke.
 */
function withOwnerSection(base: Env, heading: string, count: number, ref?: string): Env {
  const md = base.docs.owner;
  const sec = Math.max(...[...md.matchAll(/^## (\d+)\./gm)].map((m) => Number(m[1]))) + 1;
  const n = Math.max(...tableRows(md).map((r) => /^N(\d+)$/.exec(r.cells[0] ?? "")).filter((x): x is RegExpExecArray => x !== null).map((x) => Number(x[1]))) + 1;
  const maxE = Math.max(...eIdsIn(base));
  const flat = collapseWhitespace(base.docs.status);
  const total = Number(need(/(\d+) totalt/.exec(flat.slice(flat.indexOf("EIER-punkter som venter"), flat.indexOf("EIER-punkter som venter") + 700)), "«n totalt» i PROJECT_STATUS")[1]);
  const newIds = Array.from({ length: count }, (_, i) => maxE + 1 + i);
  const eRows = newIds.map((e, i) => `| ${i + 1} | **Syntetisk eierpunkt** | E${e} (ny) | Syntetisk. |`).join("\n");
  const section = `\n## ${sec}. Syntetisk bølge (selvtest)\n\n### ${sec}.2 Eier må gjøre\n\n| # | Handling | Type | Låser opp |\n|---|---|---|---|\n| N${n} | **Syntetisk** | Syntetisk | Syntetisk |\n\n### ${sec}.3 ${heading} (selvtest)\n\n| # | Punkt | Id | Anbefaling |\n|---|---|---|---|\n${eRows}\n`;
  const line = `- **EIER-punkter som venter** (§${sec}.3; ${total + count} totalt): ${newIds.map((e) => `E${e}`).join(", ")}. §${sec}: N${n} til N${n}${ref === undefined ? "" : ` og ${ref}`}.`;
  return prepend(withDoc(base, "owner", `${md.trimEnd()}\n${section}`), "status", line);
}

/** Kopi av miljøet der den første E-raden for `n` har fått `mark` bak E-id-en i id-cellen (cellene deles på «|» som ikke er «\|»). */
function markE(base: Env, n: number, mark: string): Env {
  const { row } = need(eRowsIn(base).find((x) => x.n === n), `E${n}-raden`);
  const col = idCellOf(row);
  return mapAt(base, "owner", row.line, (l) => {
    const parts = l.split(/(?<!\\)\|/);
    parts[col + 1] = `${parts[col + 1]!.trimEnd()} ${mark} `;
    return parts.join("|");
  });
}

/** «n totalt» i PROJECT_STATUS-linjen «EIER-punkter som venter» flyttet med `by`. */
const shiftTotal = (base: Env, by: number): Env =>
  mapWhere(base, "status", (l) => l.includes("EIER-punkter som venter"), (l) => l.replace(/(\d+) totalt/, (_a, d: string) => `${Number(d) + by} totalt`));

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
    expect(s).toEqual({ dLast: [10, 12], qLast: [5], jLast: [7], dReserved: [11], qReserved: [4], reservedUnknown: [] });
    // Dagens tellerlinje er forstått i sin helhet (ingen reservasjon i ukjent form), og hver reservert id mangler faktisk som rad.
    expect(c.reservedUnknown).toEqual([]);
    for (const n of c.dReserved) expect(env.docs.decisions.includes(`| D-${n} |`), `D-${n}`).toBe(false);
    for (const n of c.qReserved) expect(env.docs.questions.includes(`| Q-${n} |`), `Q-${n}`).toBe(false);
  });

  it("reservasjonene (fiksrunde 2, M-2): oppramsing og område forstås, «var reservert» teller ikke, og en ukjent form havner i listen over det vakten ikke forstår (enhetstester)", () => {
    expect(readReservations("siste D-541; D-524, D-525 og D-526 er reservert.")).toEqual({ d: [524, 525, 526], q: [], unknown: [] });
    expect(readReservations("siste D-541; D-524 til D-528 er reservert.")).toEqual({ d: [524, 525, 526, 527, 528], q: [], unknown: [] });
    expect(readReservations("(siste D-541; D-522, D-524 til D-526 og D-530 er reservert, se under). (siste Q-119; Q-116 er reservert og ubrukt)")).toEqual({ d: [522, 524, 525, 526, 530], q: [116], unknown: [] });
    expect(readReservations("siste D-541 og D-543; D-542 er reservert. siste Q-119; Q-116 og Q-118 er reservert.")).toEqual({ d: [542], q: [116, 118], unknown: [] });
    // Fortid teller ikke og er ikke en ukjent form; «ingen er reservert» er forstått; en linje uten reservasjoner gir ingenting.
    expect(readReservations("siste D-541; D-522 var reservert og er nå ført; D-524 er reservert.")).toEqual({ d: [524], q: [], unknown: [] });
    expect(readReservations("siste D-541; ingen er reservert.")).toEqual({ d: [], q: [], unknown: [] });
    expect(readReservations("siste D-541. siste Q-119.")).toEqual({ d: [], q: [], unknown: [] });
    // Ukjente former: ingenting leses halvt, og hver av dem meldes.
    for (const bad of [
      "D-524 samt D-525 er reservert",
      "D-524, og D-525 er reservert",
      "D-524–D-528 er reservert",
      "D-524 står som reservert",
      "reservert: D-524 og D-525",
      "D-524 og D-525 er reserverte",
      "D-528 til D-524 er reservert",
      "D-524 til Q-528 er reservert"
    ]) {
      const r = readReservations(`siste D-541; ${bad}.`);
      expect(r.unknown.length, bad).toBeGreaterThan(0);
      expect(r.d, bad).toEqual([]);
    }
    // Tellerlinjen er avsnittet eller listepunktet med «siste D-…»: et hardt linjeskift deler den ikke, og et avsnitt foran er ikke med.
    expect(counterLine("Prosa: D-9 er reservert.\n\n- Beslutninger (siste D-10;\n  D-8 er reservert).\n- Annet punkt: D-7 er reservert.\n", "D")).toBe("- Beslutninger (siste D-10; D-8 er reservert).");
    expect(counterLine("Ingen teller her.\n", "D")).toBeNull();
    expect(parseCounters("Prosa: D-9 er reservert.\n\n- Beslutninger (siste D-10;\n  D-8 er reservert).\n- Spørsmål (siste Q-5; Q-4 er reservert).\n- Annet punkt: D-7 er reservert.\n")).toEqual({ dLast: [10], qLast: [5], jLast: [], dReserved: [8], qReserved: [4], reservedUnknown: [] });
  });

  it("reservasjonene (fiksrunde 2, M-2) i vakten: område og oppramsing på tellerlinjen dekker et hull; prosa foran tellerlinjen og «var reservert» gjør det ikke; en ukjent form feller med et hint som viser de to formene", () => {
    // Stedet finnes ut fra struktur: den høyeste D-raden flyttes seks id-er opp, så de seks id-ene under den blir et hull uansett hva registeret inneholder i dag.
    const dn = idNums(env.docs.decisions, "D");
    const max = top(dn, 1);
    const hi = max + 6;
    const hole = [0, 1, 2, 3, 4, 5].map((k) => max + k);
    const gapped = renumber(env, "decisions", `D-${max}`, `D-${hi}`);
    // Den syntetiske linjen har både «siste D-…» og «siste Q-…» og er dermed HELE tellerlinjen: den virkelige linjens reservasjoner (som kan ligge i hullet) leses ikke.
    const counter = (text: string): string => `- Beslutninger (siste D-${hi}; ${text}). Spørsmål (siste Q-${top(idNums(env.docs.questions, "Q"), 1)}).`;
    const missing = (p: readonly string[]): number[] => hole.filter((n) => mentions(p, `D-${n} mangler (hull i nummereringen)`));
    const UNKNOWN = "tellerlinjen har en reservasjon i en form vakten ikke forstår";
    const FORMS = "oppramsing «D-524, D-525 og D-526 er reservert» eller område «D-524 til D-528 er reservert»";
    expect(RESERVED_FORMS_HINT.includes(FORMS)).toBe(true);
    // Uten reservasjon: alle seks er hull, og hull-meldingen viser de to formene.
    const none = idProblems(prepend(gapped, "status", counter("ingen er reservert")));
    expect(missing(none)).toEqual(hole);
    expect(mentions(none, `D-${max} mangler (hull i nummereringen)`) && mentions(none, FORMS)).toBe(true);
    expect(mentions(none, UNKNOWN)).toBe(false);
    // Område og oppramsing dekker hullet.
    const asRange = idProblems(prepend(gapped, "status", counter(`D-${max} til D-${hi - 1} er reservert`)));
    expect(missing(asRange)).toEqual([]);
    expect(mentions(asRange, UNKNOWN)).toBe(false);
    const asList = idProblems(prepend(gapped, "status", counter(`${hole.slice(0, -1).map((n) => `D-${n}`).join(", ")} og D-${hi - 1} er reservert`)));
    expect(missing(asList)).toEqual([]);
    expect(mentions(asList, UNKNOWN)).toBe(false);
    // Prosa FORAN tellerlinjen med «D-nnn er reservert» teller ikke (hullet står), og den skygger ikke for tellerlinjens egen reservasjon (før: første treff i filen vant).
    const proseOnly = idProblems(prepend(prepend(gapped, "status", counter("ingen er reservert")), "status", `Øyeblikksbilde: D-${max} til D-${hi - 1} er reservert.`));
    expect(missing(proseOnly)).toEqual(hole);
    const shadow = idProblems(prepend(prepend(gapped, "status", counter(`D-${max} til D-${hi - 1} er reservert`)), "status", `Øyeblikksbilde: pakken venter, og D-${hi - 1} er reservert.`));
    expect(missing(shadow)).toEqual([]);
    // «var reservert» teller ikke: id-en er ikke reservert lenger (hullet står), og en id som nå er ført gir ingen «er oppgitt som reservert».
    const was = idProblems(prepend(gapped, "status", counter(`D-${max} var reservert og er frigitt; D-${max + 1} til D-${hi - 1} er reservert`)));
    expect(missing(was)).toEqual([max]);
    expect(mentions(was, UNKNOWN)).toBe(false);
    const done = idProblems(prepend(gapped, "status", counter(`D-${top(dn, 2)} var reservert og er nå ført; D-${max} til D-${hi - 1} er reservert`)));
    expect(missing(done)).toEqual([]);
    expect(mentions(done, `D-${top(dn, 2)} er oppgitt som reservert`)).toBe(false);
    // En reservert id som finnes som rad felles fortsatt (reservasjonen skal ut i samme PR som raden føres).
    const used = idProblems(prepend(gapped, "status", counter(`D-${top(dn, 2)}, D-${max} til D-${hi - 1} er reservert`)));
    expect(mentions(used, `D-${top(dn, 2)} er oppgitt som reservert i PROJECT_STATUS, men finnes som rad`)).toBe(true);
    // Ukjent form: rød, med de to gyldige formene i meldingen (og ingenting leses halvt: hullet meldes også).
    for (const bad of [`D-${max} samt D-${max + 1} er reservert`, `D-${max} står som reservert`, `D-${max}–D-${hi - 1} er reservert`, `D-${max}, og D-${max + 1} er reservert`]) {
      const p = idProblems(prepend(gapped, "status", counter(bad)));
      expect(mentions(p, UNKNOWN), bad).toBe(true);
      expect(p.some((x) => x.includes(UNKNOWN) && x.includes(FORMS)), bad).toBe(true);
      expect(missing(p).includes(max + 1), bad).toBe(true);
    }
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
    // Reservasjonen leses bare fra tellerlinjen (M-2): selvtesten legger en hel tellerlinje først, ikke bare reservasjonen.
    const p = idProblems(renumber(prepend(env, "status", `siste D-${top(nums, 1)}; D-${fresh} er reservert.`), "decisions", `D-${victim}`, `D-${fresh}`));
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
    const p = idProblems(renumber(prepend(env, "status", `siste Q-${top(nums, 1)}; Q-${fresh} er reservert.`), "questions", `Q-${victim}`, `Q-${fresh}`));
    // Samme reservasjon som løs prosa (uten «siste Q-…») er ikke på tellerlinjen og teller ikke (M-2).
    expect(mentions(idProblems(renumber(prepend(env, "status", `Q-${fresh} er reservert.`), "questions", `Q-${victim}`, `Q-${fresh}`)), `Q-${fresh} er oppgitt som reservert`)).toBe(false);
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

  it("OWNER_ACTIONS (M2): «Ett EIER-punkt» (entall), feil bøyning, «En»/«Én»/sifre og 11 eller flere punkter (Elleve, 12, Tjue) regnes riktig, og et riktig ført E-punkt gir ingen «n totalt»-feil", () => {
    const ok = (heading: string, count: number, ref?: string): string[] => ownerActionProblems(withOwnerSection(env, heading, count, ref));
    expect(ok("Ett EIER-punkt", 1, "ett EIER-punkt"), "entall").toEqual([]);
    expect(ok("Ett EIER-punkter", 1, "ett EIER-punkter"), "feil bøyning").toEqual([]);
    expect(ok("En EIER-punkt", 1, "ett EIER-punkt"), "en = ett").toEqual([]);
    expect(ok("Én EIER-punkt", 1), "én").toEqual([]);
    expect(ok("1 EIER-punkt", 1, "1 EIER-punkt"), "siffer").toEqual([]);
    expect(ok("Elleve EIER-punkter", 11, "elleve EIER-punkter"), "elleve").toEqual([]);
    expect(ok("12 EIER-punkter", 12, "12 EIER-punkter"), "12").toEqual([]);
    expect(ok("Tjue EIER-punkter", 20, "tjue EIER-punkter"), "tjue").toEqual([]);
    expect(HEADING_WORDS.Ett).toBe(1);
    expect(HEADING_WORDS.Tjue).toBe(20);
    expect(headingNumber("ELLEVE")).toBe(11);
    expect(headingNumber("23")).toBe(23);
    expect(headingNumber("Femogtyve")).toBeUndefined();
  });

  it("OWNER_ACTIONS (M2): feil tall i overskriften, et ukjent tallord og en overskrift uten tallord felles med en melding som sier hva som er galt (ikke «23 totalt» mot 22)", () => {
    const wrongCount = ownerActionProblems(withOwnerSection(env, "To EIER-punkter", 1));
    expect(mentions(wrongCount, "overskriften sier to (2) EIER-punkter, men tabellen har 1 rader")).toBe(true);
    const unknown = ownerActionProblems(withOwnerSection(env, "Femogtyve EIER-punkter", 1));
    expect(mentions(unknown, "«Femogtyve» er ikke et kjent tallord (utvid HEADING_WORDS i adopt1b-registers-lib.ts, eller skriv tallet med sifre)")).toBe(true);
    // En EIER-overskrift som ikke har formen telles aldri: vakten sier det rett ut i stedet for å la «n totalt» virke feil (E-id-ene i seksjonen ble aldri talt).
    const shapeless = ownerActionProblems(withOwnerSection(env, "EIER-punkt", 1));
    expect(mentions(shapeless, "ser ut som en EIER-seksjon, men overskriften har ikke formen «### n.m <tallord eller tall> EIER-punkt(er)»")).toBe(true);
    expect(mentions(shapeless, "EIER-punkt(er)»")).toBe(true);
    // PROJECT_STATUS-henvisningen «og ett EIER-punkt» som ikke stemmer med overskriften felles også for entall.
    const refWrong = ownerActionProblems(withOwnerSection(env, "Ett EIER-punkt", 1, "to EIER-punkter"));
    expect(mentions(refWrong, "PROJECT_STATUS sier «to EIER-punkter» for §")).toBe(true);
    // ...og en henvisning i entall («og ett EIER-punkt») mot en overskrift som sier to.
    const refWrongSingular = ownerActionProblems(withOwnerSection(env, "To EIER-punkter", 2, "ett EIER-punkt"));
    expect(mentions(refWrongSingular, "PROJECT_STATUS sier «ett EIER-punkt» for §")).toBe(true);
  });

  it("OWNER_ACTIONS (M3): et besvart E-punkt føres uten å redigere vakten (BESVART (D-nnn), raden og E-id-en blir stående, «n totalt» teller bare de som venter)", () => {
    const d = need(registerRows(env.docs.decisions, "D").pop(), "en D-rad").id;
    const ids = eIdsIn(env);
    // Selvtesten skal holde også når eieren HAR svart på et punkt i de virkelige dokumentene (da står en BESVART-rad allerede der): velg et punkt som fortsatt venter.
    const answeredNow = new Set(eRowsIn(env).filter((x) => /\bBESVART\b/.test(x.row.cells.join(" | "))).map((x) => x.n));
    const waiting = ids.filter((e) => !answeredNow.has(e));
    const n = need(waiting.find((e) => e >= 3 && e <= 8) ?? waiting[0], "en E-id som venter");
    // Grønt: besvart og ført riktig, i alle de tolererte skrivemåtene.
    for (const mark of [`BESVART (${d})`, `BESVART ${d}`, `(BESVART ${d})`, `BESVART av eieren (${d})`]) {
      expect(ownerActionProblems(shiftTotal(markE(env, n, mark), -1)), mark).toEqual([]);
    }
    // «besvart» med små bokstaver i vanlig tekst er IKKE merket: raden venter fortsatt og krever ingen D-henvisning (bare STORE bokstaver er et merke).
    expect(ownerActionProblems(markE(env, n, "(eieren har ikke besvart dette ennå)")), "«besvart» i vanlig tekst").toEqual([]);
    // Det besvarte punktet trenger ikke stå i listen «venter» (men de andre må), og står det ikke der, er det ikke et funn.
    const list = (omit: number[]): string => `- **EIER-punkter som venter** (§9.3; ${waiting.length - omit.length} totalt): ${waiting.filter((e) => !omit.includes(e)).map((e) => `E${e} x`).join("; ")}.\n\n### Hvor står hva\n`;
    const relevant = (p: string[]): string[] => p.filter((x) => /totalt|står ikke i listen|BESVART|finnes ikke i noen EIER-tabell/.test(x));
    expect(relevant(ownerActionProblems(withDoc(markE(env, n, `BESVART (${d})`), "status", list([n])))), "besvart og tatt ut av listen").toEqual([]);
    expect(mentions(ownerActionProblems(withDoc(env, "status", list([n]))), `PROJECT_STATUS: E${n} står ikke i listen over EIER-punkter som venter`), "ikke besvart, men tatt ut av listen").toBe(true);
    // Rødt: uten D-henvisning, med en D-rad som ikke finnes, og besvart men fortsatt telt som ventende.
    const noRef = ownerActionProblems(shiftTotal(markE(env, n, "BESVART"), -1));
    expect(mentions(noRef, `E${n} er merket BESVART uten D-henvisning. Skriv «BESVART (D-nnn)»`)).toBe(true);
    const noRow = ownerActionProblems(shiftTotal(markE(env, n, "BESVART (D-99999)"), -1));
    expect(mentions(noRow, `E${n} er BESVART (D-99999), men D-99999 finnes ikke som rad i DECISIONS_AND_ASSUMPTIONS.md`)).toBe(true);
    const stillCounted = ownerActionProblems(markE(env, n, `BESVART (${d})`));
    expect(stillCounted.some((m) => new RegExp(`har ${waiting.length - 1} ventende E-id-er \\(${ids.length} E-id-er, men (?:E\\d+, )*E${n}(?:, E\\d+)* er BESVART og venter ikke\\)`).test(m))).toBe(true);
    expect(mentions(stillCounted, "«n totalt» er antall distinkte E-id-er i EIER-tabellene som ikke er BESVART")).toBe(true);
    expect(mentions(stillCounted, "Behold raden (E-id-ene er sammenhengende) og skriv «BESVART (D-nnn)»")).toBe(true);
  });

  it("OWNER_ACTIONS (M3): en slettet E-rad er et hull i E-id-ene og felles, og meldingen sier at raden skal beholdes og merkes BESVART (D-nnn)", () => {
    const ids = eIdsIn(env);
    // En E-id som bare har ÉN rad (E1, E2 og E9 gjentas i flere seksjoner; å slette én av dem etterlater ikke noe hull) og ikke er den siste.
    const n = need(ids.find((e) => e >= 3 && e < ids[ids.length - 1]! && eRowsIn(env).filter((x) => x.n === e).length === 1), "en E-id med én rad som ikke er den siste");
    const r = need(eRowsIn(env).find((x) => x.n === n), `E${n}-raden`).row;
    const gone = withDoc(env, "owner", env.docs.owner.split("\n").filter((_, i) => i !== r.line - 1).join("\n"));
    expect(gone.docs.owner).not.toBe(env.docs.owner);
    const p = ownerActionProblems(shiftTotal(gone, -1));
    expect(mentions(p, `OWNER_ACTIONS: E${n} finnes ikke i noen EIER-tabell (E-id-ene er sammenhengende 1 til ${ids[ids.length - 1]})`)).toBe(true);
    expect(mentions(p, "Behold raden (E-id-ene er sammenhengende) og skriv «BESVART (D-nnn)» i den")).toBe(true);
  });

  it("lukkingsmatrisen (L8): en siste bølge uten radetiketter og runbook er vakuøs og feller med en melding som sier formatet (^WP-<x> <ETIKETT> og docs/runbooks/WP<X>_*.md)", () => {
    const heads = env.docs.matrix.split("\n").map((l, i) => ({ l, i })).filter((x) => /^## \d+\. /.test(x.l));
    const lastLine = need(heads[heads.length - 1], "en siste seksjon").i + 1;
    // Radetikettene i siste bølge byttes med det eldre radformatet «WP-x (…)» (uten etikett): ingenting kan sjekkes mot en runbook.
    const old = withDoc(env, "matrix", env.docs.matrix.split("\n").map((l, i) => (i + 1 > lastLine ? l.replace(/^\| (WP-[A-Za-z0-9]+) [A-Z]{2,3}\d+(?:\/[A-Z]{2,3}\d+)* \(/, "| $1 (") : l)).join("\n"));
    expect(old.docs.matrix).not.toBe(env.docs.matrix);
    const p = matrixProblems(old);
    expect(mentions(p, "ingen rad i siste bølge ble sjekket mot en runbook (vakten er vakuøs)")).toBe(true);
    expect(mentions(p, "«WP-<x> <ETIKETT> (…)»")).toBe(true);
    expect(mentions(p, "^WP-<x> <ETIKETT>")).toBe(true);
    expect(mentions(p, "docs/runbooks/WP<X>_*.md")).toBe(true);
    expect(mentions(p, "WPADOPT1B_DOC_GUARDS §4")).toBe(true);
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
