import { describe, expect, it } from "vitest";
import { collapseWhitespace, loadEnv, mapAt, mapLine, mapWhere, mutate, mutateAll, need, rowOf, sectionByHeading, withDoc, type DocKey, type Env } from "./fixtures/adopt1b-doc-lib.ts";
import {
  ADR_73_HEADING,
  ADR_76_HEADING,
  CLAUDE_REQUIRED_PHRASES,
  CLAUDE_RULES_HEADING,
  D523_REQUIRED_PHRASES,
  RULE_PIN_HINT,
  adoptionTextProblems,
  claudePointerProblems,
  claudeRulesBlock,
  rulePinProblems,
  type RulePins
} from "./fixtures/adopt1b-rules-lib.ts";

/**
 * WP-ADOPT1b (D-523 punkt 7(i)): adopsjonen av HF1-HF6 erstatter INGEN regel. «Ufravikelige regler» 1-12 i CLAUDE.md og ADR-001 §2.1 står uendret til eieren NAVNGIR en regel som skal vike (Q-86 pkt 2 er åpent),
 * og ADR-001 addendum 1 §7.6 lister hva som uttrykkelig ikke er endret. Av §7.3 festes bare det som sier at nivåplasseringen ikke svekker noe (nivå 1 og 2 «uendret», presisering (a) og (b)); resten av §7.3 er leads tolkning og er ikke pinnet. Før denne vakten kunne en vanlig docs-PR svekke en regel uten at noen test felte (25 av 28 målrettede mutanter overlevde).
 * Pinnene er SHA-256 av NORMALISERT tekst (LF, ingen etterhengende blanke tegn; setninger med sammenslått blank). Å endre en pinne er å erstatte en regel: det krever eierens NAVNGITTE D-beslutning
 * (ADR-001 §2.1; Q-86 pkt 2), og pinnen oppdateres i SAMME commit som D-raden. Rene tekstendringer UTENFOR de festede stedene felles ikke.
 * Selvtestene endrer de festede stedene (der teksten ER det som vokter) med ordrette setninger, men finner alt annet ut fra STRUKTUR (slutten av en seksjon, raden til Q-86 eller D-523, nivå 4-raden i §7.3): en vanlig
 * oppdatering av registrene eller en omformulering utenfor pinnene skal ikke gjøre selvtestene røde.
 */
const PINS: RulePins = {
  claudeRules: "c15b35aa4e9e526b2548475f361f7dbfc32ceb2b316cf9f501d31e28db7ba6c8",
  adr21: "c5418314a083fa53051efa9d0e4c89f04889e50a754cde59299bf7feefdeda0d",
  claudeUnchanged: "10a00b534fb5a59ae2c4efdf1aa3239e85705acea078c21eac6187651fa6072d",
  adr71Quote: "75f5de3516e63497e46a5da88ae990f6997e0b9e764622b0159f2eca2b0c16c7",
  adr73: "31104c6d7938096b653be83e007bc3644ebf6d29370dfbd1c636a1ac1333a9bc",
  adr76: {
    "«Ufravikelige regler» 1-12 byte-identiske og regel 10": "4b4fdf1a7d91d4fdd522c4bd8226ea27b38d0115349e1f03b6c7e90df1d3af08",
    "ADR-001 §2.1, §2.3 og §2.4 urørt": "99e4d11f87b3c80e412088de51073a3ed7d09eb1d643126240e243e349d2eacb",
    "D-41, D-64, D-120, D-150, D-192, D-397, D-406, D-496 og D-497 uendret": "c1b2842256f2c5f82f33450406695742bf747d31073614857a78d7b4b1efa908",
    "CANONICAL_SPEC og arkitekturdokumentene urørt": "fcc510f17e388b6d028d587f9880b6b2e9f617a30d8ec43a824c2fd70b69e337",
    "guard.mode er report": "a302098c8cfa09216aaf2f1354af528e2735aa466fd1213d1ea561bae051bded",
    "Q-86 pkt 2 er ÅPEN": "345618919dc36f75c5df7576a72b2e4f4787981be8b6019d64d7a27d60aa0edb",
    "byggeordren D-496 og D-406 uendret": "0abdd528ad56b15a623d241beeefb043bf69ce4152bf390e18b8b8ddc534fea0"
  }
};

const env = loadEnv();
const mentions = (problems: readonly string[], needle: string): boolean => problems.some((p) => p.includes(needle));

/** Kopi av miljøet der seksjonen som begynner med `heading` får `extra` lagt til SIST (seksjonen finnes ut fra overskriften; ingen setning i neste seksjon brukes som anker). */
function appendToSection(base: Env, key: DocKey, heading: string, extra: string): Env {
  const doc = base.docs[key];
  const sec = need(sectionByHeading(doc, heading), `seksjonen «${heading}»`);
  const at = doc.indexOf(sec);
  if (at < 0 || doc.indexOf(sec, at + 1) >= 0) throw new Error(`selvtest: seksjonen «${heading}» lar seg ikke finne entydig`);
  return withDoc(base, key, `${doc.slice(0, at)}${sec.trimEnd()}\n\n${extra}\n${doc.slice(at + sec.length)}`);
}

/** Phrases som CLAUDE.md skal ha, slått opp på etikett (ingen faste indekser). */
const claudePhrase = (labelStart: string): string => need(CLAUDE_REQUIRED_PHRASES.find((p) => p.label.startsWith(labelStart)), `pekeren «${labelStart}»`).phrase;

describe("regelvakt: «Ufravikelige regler» 1-12, ADR-001 §2.1 og §7.6 er festet (WP-ADOPT1b)", () => {
  it("de virkelige dokumentene er uendret (SHA-256 av regelseksjonen, §2.1, eierens ordrette svar, «uendret»-delen av §7.3 og alle punktene i §7.6)", () => {
    expect(rulePinProblems(env, PINS)).toEqual([]);
  });

  it("«Ufravikelige regler» har nøyaktig regel 1 til 12 i rekkefølge (et tillegg er også en regelendring)", () => {
    const block = claudeRulesBlock(env.docs.claude) ?? "";
    const numbers = [...block.matchAll(/^(\d+)\. \*\*/gm)].map((m) => Number(m[1]));
    expect(numbers).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  it("CLAUDE.md har adopsjonspekerne og lenkene løser seg (ingen frysing av resten av teksten)", () => {
    expect(claudePointerProblems(env)).toEqual([]);
  });

  it("D-523, ADR-001 §7.1 og Q-86 er enige: ingen regel er erstattet og Q-86 pkt 2 står åpent", () => {
    expect(adoptionTextProblems(env)).toEqual([]);
  });
});

describe("regelvakt: selvtest (en vakt som aldri feller noe er vakuøs)", () => {
  it("«UENDRET» byttet med «ERSTATTET» i CLAUDE.md-setningen om reglene felles, og meldingen krever eierens NAVNGITTE D-beslutning", () => {
    const p = rulePinProblems(mutate(env, "claude", "er UENDRET:", "er ERSTATTET:"), PINS);
    expect(mentions(p, "UENDRET")).toBe(true);
    expect(p.every((m) => m.includes("NAVNGITTE D-beslutning") && m.includes("ADR-001 §2.1; Q-86 pkt 2") && m.includes("SAMME commit"))).toBe(true);
    expect(RULE_PIN_HINT).toContain("modules/core/test/adopt1b-rules-pin.test.ts");
  });

  it("regel 2 svekket («aldri kun promptregler» til «gjerne kun promptregler») felles", () => {
    expect(mentions(rulePinProblems(mutate(env, "claude", "aldri kun promptregler", "gjerne kun promptregler"), PINS), "«Ufravikelige regler» 1-12 (hele seksjonen)")).toBe(true);
  });

  it("en ny regel 13 felles (tillegg er en regelendring), også nummereringen", () => {
    const grown = appendToSection(env, "claude", CLAUDE_RULES_HEADING, "13. **Ny regel.** Tekst.");
    expect(mentions(rulePinProblems(grown, PINS), "(hele seksjonen)")).toBe(true);
    expect([...(claudeRulesBlock(grown.docs.claude) ?? "").matchAll(/^(\d+)\. \*\*/gm)]).toHaveLength(13);
  });

  it("regel 12 (D-64) endret i ett ord felles", () => {
    expect(mentions(rulePinProblems(mutate(env, "claude", "ALDRI et stille leverandørvalg", "gjerne et stille leverandørvalg"), PINS), "(hele seksjonen)")).toBe(true);
  });

  it("ADR-001 §2.1 svekket felles", () => {
    const weak = mutate(env, "adr", "den regelen som **begrenser autoritet og eksponering mest**", "den regelen som **er nyest**");
    expect(mentions(rulePinProblems(weak, PINS), "ADR-001 §2.1 (strengeste sikkerhetsregel vinner)")).toBe(true);
  });

  it("punktet «Q-86 pkt 2 er ÅPEN» slettet fra §7.6 felles", () => {
    const p = rulePinProblems(mutate(env, "adr", "* Q-86 pkt 2 er ÅPEN: ingen regel er navngitt for erstatning.\n", ""), PINS);
    expect(mentions(p, "«Q-86 pkt 2 er ÅPEN» er endret eller slettet")).toBe(true);
    expect(mentions(p, `har ${Object.keys(PINS.adr76).length - 1} punkter, pinnet er ${Object.keys(PINS.adr76).length}`)).toBe(true);
  });

  it("§7.3: presisering (a) snudd (en plan kan overstyre en D-beslutning eller regel 1-12) felles", () => {
    const reversed = mutate(
      env,
      "adr",
      "(a) Nivå 3 kan aldri svekke nivå 1 eller 2: en plan overstyrer ingen D-beslutning og ingen av «Ufravikelige regler» 1-12.",
      "(a) Nivå 3 kan svekke nivå 1 eller 2: en plan overstyrer D-beslutninger og «Ufravikelige regler» 1-12."
    );
    const p = rulePinProblems(reversed, PINS);
    expect(mentions(p, "ADR-001 §7.3: nivå 1 og 2 «uendret» og presisering (a) og (b)")).toBe(true);
    expect(p.every((m) => m.includes("NAVNGITTE D-beslutning"))).toBe(true);
  });

  it("§7.3: presisering (b) snudd (en plan kan avgjøre en sikkerhetsmotstrid) og nivå 1 flyttet ned felles", () => {
    const b = mutate(env, "adr", "(b) Plasseringen over nivå 4 avgjør ingen sikkerhetsmotstrid: §2.1 gjelder uendret", "(b) Plasseringen over nivå 4 avgjør sikkerhetsmotstrid: §2.1 gjelder ikke");
    expect(mentions(rulePinProblems(b, PINS), "ADR-001 §7.3")).toBe(true);
    const row1 = mutate(env, "adr", "| 1 | Eksplisitte D-beslutninger (løpende, inkludert D-523) | uendret |", "| 1 | Eksplisitte D-beslutninger (løpende, inkludert D-523) | rykker ned |");
    expect(mentions(rulePinProblems(row1, PINS), "ADR-001 §7.3")).toBe(true);
  });

  it("§7.3: resten av seksjonen er IKKE frosset (presisering (c) og nivå 4 kan omformuleres uten D-beslutning)", () => {
    const c = mapWhere(env, "adr", (l) => l.startsWith("Tre presiseringer:"), (l) => `${l.slice(0, l.indexOf("(c)"))}(c) Omformulert uten at (a) og (b) røres.`);
    expect(rulePinProblems(c, PINS)).toEqual([]);
    const adr = env.docs.adr;
    const sec = need(sectionByHeading(adr, ADR_73_HEADING), "§7.3");
    const first = adr.slice(0, adr.indexOf(sec)).split("\n").length;
    const at = sec.split("\n").findIndex((l) => /^\|\s*4\s*\|/.test(l));
    expect(at).toBeGreaterThanOrEqual(0);
    expect(rulePinProblems(mapAt(env, "adr", first + at, (l) => `${l} (omformulert)`), PINS)).toEqual([]);
  });

  it("et nytt, upinnet punkt i §7.6 felles", () => {
    const p = rulePinProblems(appendToSection(env, "adr", ADR_76_HEADING, "* En regel er erstattet."), PINS);
    expect(mentions(p, "har et punkt som ikke er pinnet")).toBe(true);
  });

  it("eierens ordrette svar i §7.1 svekket felles, og D-523 og ADR-001 §7.1 må være identiske", () => {
    const weak = mutate(env, "adr", "står uendret til jeg navngir en bestemt regel som skal vike", "står uendret inntil videre");
    expect(mentions(rulePinProblems(weak, PINS), "Eierens ordrette svar i ADR-001 §7.1")).toBe(true);
    expect(mentions(adoptionTextProblems(weak), "ordrette svar slik det står i ADR-001 §7.1")).toBe(true);
  });

  it("D-523 som mister hver av de tre setningene om at ingen regel er erstattet (blant dem «forblir ÅPEN» byttet med «er BESVART») felles", () => {
    for (const phrase of D523_REQUIRED_PHRASES) {
      const m = mapLine(env, "decisions", "| D-523 |", (l) => collapseWhitespace(l).replace(phrase, phrase.replace(/forblir ÅPEN|INGEN|står uendret/, "er BESVART")));
      expect(mentions(adoptionTextProblems(m), `D-523 har mistet «${phrase}»`), phrase).toBe(true);
    }
  });

  it("D-523 som igjen sier at bannerpekerne kommer «i en senere docs-bølge» felles (raden og repoet er uenige)", () => {
    const stale = mapLine(env, "decisions", "| D-523 |", (l) => `${l} Bannerpekerne kommer i en senere docs-bølge.`);
    expect(mentions(adoptionTextProblems(stale), "i en senere docs-bølge")).toBe(true);
  });

  it("Q-86 pkt 2 merket besvart, eller Q-86 flyttet ut av «Åpne spørsmål», felles", () => {
    const answered = mapLine(env, "questions", "| Q-86 |", (l) => l.replace(/(\(2\) \[[^\]]+\])/, "$1 BESVART:"));
    expect(mentions(adoptionTextProblems(answered), "Q-86 pkt 2 er merket besvart")).toBe(true);
    // Raden flyttes til rett FØR overskriften «Åpne spørsmål», altså ut av seksjonen, uansett hva som står rundt.
    const lines = env.docs.questions.split("\n");
    const at = lines.findIndex((l) => l.startsWith("| Q-86 |"));
    expect(at).toBeGreaterThanOrEqual(0);
    const row = lines[at]!;
    lines.splice(at, 1);
    const heading = lines.findIndex((l) => l.startsWith("## Åpne spørsmål"));
    expect(heading).toBeGreaterThanOrEqual(0);
    lines.splice(heading, 0, row, "");
    const moved = withDoc(env, "questions", lines.join("\n"));
    expect(rowOf(moved.docs.questions, "Q-86")).toBe(row);
    expect(mentions(adoptionTextProblems(moved), "ligger ikke lenger i seksjonen «Åpne spørsmål»")).toBe(true);
  });

  it("CLAUDE.md-pekeren «Gjeldende rekkefølge» slettet eller avkortet, og lenken til konfliktregisteret fjernet, felles", () => {
    const pointer = claudePhrase("pekeren til gjeldende rekkefølge");
    expect(mentions(claudePointerProblems(mutate(env, "claude", pointer, "")), "pekeren til gjeldende rekkefølge")).toBe(true);
    expect(mentions(claudePointerProblems(mutate(env, "claude", pointer, pointer.slice(0, pointer.length - 25))), "pekeren til gjeldende rekkefølge")).toBe(true);
    const link = claudePhrase("lenken til konfliktregisteret");
    expect(mentions(claudePointerProblems(mutateAll(env, "claude", link, "docs/PROGRAM_CONFLICTS.md")), "lenken til konfliktregisteret")).toBe(true);
  });
});
