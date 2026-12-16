import { describe, expect, it } from "vitest";
import { loadEnv, mapLine, mutate, withDoc } from "./fixtures/adopt1b-doc-lib.ts";
import { D_ASCENDING_FROM, KNOWN_D_DUPLICATES, KNOWN_D_GAPS, idProblems, matrixProblems, ownerActionProblems, parseCounters } from "./fixtures/adopt1b-registers-lib.ts";

/**
 * WP-ADOPT1b (DOCW7 F14): id-ene og tellerne i de delte registrene er menneskeskrevne og kan drive fra hverandre uten at noe feller. Vaktene teller PÅ NYTT fra registrene:
 *   (a) D-, Q- og JARVIS-id-er er unike, og stigende i den delen av registeret som er stigende (D fra D-400, JARVIS overalt; «Åpne spørsmål» er nyeste først fra Q-100). Historiske uregelmessigheter er NAVNGITT
 *       (D-166 står to ganger; D-492 til D-494 ble aldri brukt) og skjuler ikke en ny; et hull må være oppgitt som «reservert» i PROJECT_STATUS.
 *   (b) tellerlinjen i PROJECT_STATUS («siste D-…, Q-…, JARVIS-…») og tittelen «JARVIS-001 … JARVIS-N» i funnregisteret er lik høyeste id; «Regel (n)»-etikettene i D-radene er sammenhengende.
 *   Samme slags telling for OWNER_ACTIONS (N-, L- og E-id-er, «Seks EIER-punkter» mot tabellens rader, «22 totalt») og lukkingsmatrisen (seksjonsnummer, bølgehenvisninger og radetiketter mot runbooken).
 * Vaktene LESER bare; lead flytter tellerne sammen med radene.
 */
const env = loadEnv();
const mentions = (problems: readonly string[], needle: string): boolean => problems.some((p) => p.includes(needle));

/** Kopi av miljøet der to linjer (som begynner med hvert sitt prefiks) bytter plass. */
function swapLines(base: typeof env, key: "questions" | "decisions", a: string, b: string): typeof env {
  const lines = base.docs[key].split("\n");
  const ia = lines.findIndex((l) => l.startsWith(a));
  const ib = lines.findIndex((l) => l.startsWith(b));
  if (ia < 0 || ib < 0) throw new Error("selvtest: linjene som skal bytte plass finnes ikke");
  [lines[ia], lines[ib]] = [lines[ib]!, lines[ia]!];
  return withDoc(base, key, lines.join("\n"));
}

describe("idvakt: registrene og tellerne er konsistente (WP-ADOPT1b)", () => {
  it("D-, Q- og JARVIS-id-er er unike, hull er forklart, og tellerlinjen og ledgerens tittel er lik høyeste id", () => {
    expect(idProblems(env)).toEqual([]);
  });

  it("tellerlinjen i PROJECT_STATUS er maskinlesbar (siste id-er og reserverte id-er)", () => {
    const c = parseCounters(env.docs.status);
    expect(c.dLast.length).toBeGreaterThan(0);
    expect(c.qLast.length).toBeGreaterThan(0);
    expect(c.jLast.length).toBe(1);
    expect(c.dReserved.length).toBeGreaterThan(0);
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
});

describe("idvakt: selvtest (en vakt som aldri feller noe er vakuøs)", () => {
  it("D-521 omnummerert til D-522 (reservert) felles: raden mangler og den reserverte id-en er brukt", () => {
    const p = idProblems(mutate(env, "decisions", "| D-521 |", "| D-522 |"));
    expect(mentions(p, "D-522 er oppgitt som reservert")).toBe(true);
    expect(mentions(p, "D-521 mangler")).toBe(true);
    expect(mentions(p, "SAMME PR")).toBe(true);
  });

  it("D-520 omnummerert til D-519 (duplikat) felles", () => {
    const p = idProblems(mutate(env, "decisions", "| D-520 |", "| D-519 |"));
    expect(mentions(p, "D-519 står 2 ganger")).toBe(true);
    expect(mentions(p, "D-520 mangler")).toBe(true);
  });

  it("to D-rader i feil rekkefølge (D-523 foran D-521) felles: id-ene skal være stigende fra D-400", () => {
    const p = idProblems(swapLines(env, "decisions", "| D-521 |", "| D-523 |"));
    expect(mentions(p, "skal id-ene være stigende")).toBe(true);
  });

  it("Q-114 omnummerert til Q-113 (duplikat) og Q-117 omnummerert til Q-116 (reservert) felles", () => {
    expect(mentions(idProblems(mutate(env, "questions", "| Q-114 |", "| Q-113 |")), "Q-113 står 2 ganger")).toBe(true);
    const p = idProblems(mutate(env, "questions", "| Q-117 |", "| Q-116 |"));
    expect(mentions(p, "Q-116 er oppgitt som reservert")).toBe(true);
    expect(mentions(p, "Q-117 mangler")).toBe(true);
  });

  it("to åpne spørsmål i feil rekkefølge (Q-115 og Q-117 bytter plass) felles", () => {
    const p = idProblems(swapLines(env, "questions", "| Q-117 |", "| Q-115 |"));
    expect(mentions(p, "i «Åpne spørsmål»; fra Q-100 er rekkefølgen nyeste først")).toBe(true);
  });

  it("JARVIS-173 omnummerert til JARVIS-172, og JARVIS-174 til JARVIS-173 (duplikater og hull), felles", () => {
    expect(mentions(idProblems(mutate(env, "ledger", "| JARVIS-173 |", "| JARVIS-172 |")), "JARVIS-172 står 2 ganger")).toBe(true);
    const p = idProblems(mutate(env, "ledger", "| JARVIS-174 |", "| JARVIS-173 |"));
    expect(mentions(p, "JARVIS-173 står 2 ganger")).toBe(true);
    expect(mentions(p, "JARVIS-174 mangler")).toBe(true);
  });

  it("ledgerens tittel som ikke er lik høyeste id felles", () => {
    expect(mentions(idProblems(mutate(env, "ledger", "# Funnregister – JARVIS-001 … JARVIS-179", "# Funnregister – JARVIS-001 … JARVIS-178")), "tittelen sier JARVIS-178, men høyeste id er JARVIS-179")).toBe(true);
  });

  it("tellerlinjen i PROJECT_STATUS som ikke er flyttet (siste D, siste JARVIS, reservert Q) felles", () => {
    expect(mentions(idProblems(mutate(env, "status", "siste D-521 og D-523", "siste D-519")), "sier «siste D-519», men høyeste id i registeret er D-523")).toBe(true);
    expect(mentions(idProblems(mutate(env, "status", "siste JARVIS-179", "siste JARVIS-172")), "sier «siste JARVIS-172», men høyeste id i registeret er JARVIS-179")).toBe(true);
    const q = idProblems(mutate(env, "status", "Q-116 er reservert og ubrukt", "Q-116 er brukt"));
    expect(mentions(q, "Q-116 mangler")).toBe(true);
  });

  it("D-518 med to like «Regel (n)»-etiketter (9 til 8) felles", () => {
    expect(mentions(idProblems(mutate(env, "decisions", "**Regel (9), målrettet", "**Regel (8), målrettet")), "D-518: «**Regel (n)»-etikettene er")).toBe(true);
  });

  it("OWNER_ACTIONS: N52 omnummerert til N51, L26 til L25, «Syv» til «Seks» og «22 totalt» til «21 totalt» felles", () => {
    expect(mentions(ownerActionProblems(mutate(env, "owner", "| N52 |", "| N51 |")), "N51 står som nr. 52")).toBe(true);
    expect(mentions(ownerActionProblems(mutate(env, "owner", "| L26 |", "| L25 |")), "L25 står som nr. 26")).toBe(true);
    expect(mentions(ownerActionProblems(mutate(env, "owner", "### 14.3 Syv EIER-punkter", "### 14.3 Seks EIER-punkter")), "overskriften sier seks (6) EIER-punkter, men tabellen har 7 rader")).toBe(true);
    expect(mentions(ownerActionProblems(mutate(env, "status", "22 totalt", "21 totalt")), "sier «21 totalt» EIER-punkter, men OWNER_ACTIONS har 22")).toBe(true);
  });

  it("OWNER_ACTIONS: «§14: N50 til N52» i PROJECT_STATUS som ikke stemmer med seksjonen felles", () => {
    expect(mentions(ownerActionProblems(mutate(env, "status", "§14: N50 til N52 og syv EIER-punkter", "§14: N50 til N51 og syv EIER-punkter")), "OWNER_ACTIONS §14 har N50 til N51")).toBe(true);
    expect(mentions(ownerActionProblems(mutate(env, "status", "§14: N50 til N52 og syv EIER-punkter", "§14: N50 til N52 og seks EIER-punkter")), "«seks EIER-punkter» for §14")).toBe(true);
  });

  it("lukkingsmatrisen: seksjon 15 omnummerert til 16, og to radetiketter som ikke finnes i runbooken, felles", () => {
    const p = matrixProblems(mutate(env, "matrix", "## 15. Bølge 7", "## 16. Bølge 7"));
    expect(mentions(p, "er nr. 15 i rekkefølgen")).toBe(true);
    expect(mentions(p, "sier CLOSURE_MATRIX §15 er bølge 7")).toBe(true);
    expect(mentions(matrixProblems(mutate(env, "matrix", "| WP-MC5b VT5 (", "| WP-MC5b VT7 (")), "etiketten VT7")).toBe(true);
    expect(mentions(matrixProblems(mutate(env, "matrix", "| WP-MC4b LG7 (", "| WP-MC4b LG8 (")), "etiketten LG8")).toBe(true);
  });

  it("hjelperen mapLine endrer nøyaktig én linje (selvtestene endrer ikke noe annet)", () => {
    const m = mapLine(env, "ledger", "| JARVIS-177 |", (l) => l.replace("`BLOCKED_EXTERNAL`", "`OPEN`"));
    expect(m.docs.ledger).not.toBe(env.docs.ledger);
    expect(m.docs.ledger.split("\n").length).toBe(env.docs.ledger.split("\n").length);
  });
});
