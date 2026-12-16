import { describe, expect, it } from "vitest";
import { loadEnv, mutate, mutateAll } from "./fixtures/adopt1b-doc-lib.ts";
import { RULE_PIN_HINT, adoptionTextProblems, claudePointerProblems, claudeRulesBlock, rulePinProblems, type RulePins } from "./fixtures/adopt1b-rules-lib.ts";

/**
 * WP-ADOPT1b (D-523 punkt 7(i)): adopsjonen av HF1-HF6 erstatter INGEN regel. «Ufravikelige regler» 1-12 i CLAUDE.md og ADR-001 §2.1 står uendret til eieren NAVNGIR en regel som skal vike (Q-86 pkt 2 er åpent),
 * og ADR-001 addendum 1 §7.6 lister hva som uttrykkelig ikke er endret. Før denne vakten kunne en vanlig docs-PR svekke en regel uten at noen test felte (25 av 28 målrettede mutanter overlevde).
 * Pinnene er SHA-256 av NORMALISERT tekst (LF, ingen etterhengende blanke tegn; setninger med sammenslått blank). Å endre en pinne er å erstatte en regel: det krever eierens NAVNGITTE D-beslutning
 * (ADR-001 §2.1; Q-86 pkt 2), og pinnen oppdateres i SAMME commit som D-raden. Rene tekstendringer UTENFOR de festede stedene felles ikke.
 */
const PINS: RulePins = {
  claudeRules: "c15b35aa4e9e526b2548475f361f7dbfc32ceb2b316cf9f501d31e28db7ba6c8",
  adr21: "c5418314a083fa53051efa9d0e4c89f04889e50a754cde59299bf7feefdeda0d",
  claudeUnchanged: "10a00b534fb5a59ae2c4efdf1aa3239e85705acea078c21eac6187651fa6072d",
  adr71Quote: "75f5de3516e63497e46a5da88ae990f6997e0b9e764622b0159f2eca2b0c16c7",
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

describe("regelvakt: «Ufravikelige regler» 1-12, ADR-001 §2.1 og §7.6 er festet (WP-ADOPT1b)", () => {
  it("de virkelige dokumentene er uendret (SHA-256 av regelseksjonen, §2.1, eierens ordrette svar og alle punktene i §7.6)", () => {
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
    const grown = mutate(env, "claude", "## Samarbeids- og GitHub-protokoll", "13. **Ny regel.** Tekst.\n\n## Samarbeids- og GitHub-protokoll");
    expect(mentions(rulePinProblems(grown, PINS), "(hele seksjonen)")).toBe(true);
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
    expect(mentions(p, "har 6 punkter, pinnet er 7")).toBe(true);
  });

  it("et nytt, upinnet punkt i §7.6 felles", () => {
    const p = rulePinProblems(mutate(env, "adr", "### 7.7 ", "* En regel er erstattet.\n\n### 7.7 "), PINS);
    expect(mentions(p, "har et punkt som ikke er pinnet")).toBe(true);
  });

  it("eierens ordrette svar i §7.1 svekket felles, og D-523 og ADR-001 §7.1 må være identiske", () => {
    const weak = mutate(env, "adr", "står uendret til jeg navngir en bestemt regel som skal vike", "står uendret inntil videre");
    expect(mentions(rulePinProblems(weak, PINS), "Eierens ordrette svar i ADR-001 §7.1")).toBe(true);
    expect(mentions(adoptionTextProblems(weak), "ordrette svar slik det står i ADR-001 §7.1")).toBe(true);
  });

  it("D-523 «forblir ÅPEN» byttet med «er BESVART» felles", () => {
    const p = adoptionTextProblems(mutate(env, "decisions", "Q-86 pkt 2 (hvilke regler, om noen, som skal vike) forblir ÅPEN", "Q-86 pkt 2 (hvilke regler, om noen, som skal vike) er BESVART"));
    expect(mentions(p, "forblir ÅPEN")).toBe(true);
  });

  it("D-523 som igjen sier at bannerpekerne kommer «i en senere docs-bølge» felles (raden og repoet er uenige)", () => {
    const stale = mutate(env, "decisions", "(ført i DOCW7; innholdet ellers urørt, §7.6)", "(i en senere docs-bølge; innholdet er bevisst urørt, §7.6)");
    expect(mentions(adoptionTextProblems(stale), "i en senere docs-bølge")).toBe(true);
  });

  it("Q-86 pkt 2 merket besvart, eller Q-86 flyttet ut av «Åpne spørsmål», felles", () => {
    const answered = mutate(env, "questions", "(2) [eier] (navngitt regelerstatning) **Hvilke ufravikelige regler, hvis noen, skal erstattes eller åpnes?**", "(2) [eier] (navngitt regelerstatning) **BESVART: hvilke ufravikelige regler, hvis noen, skal erstattes eller åpnes?**");
    expect(mentions(adoptionTextProblems(answered), "Q-86 pkt 2 er merket besvart")).toBe(true);
    const row = env.docs.questions.split("\n").find((l) => l.startsWith("| Q-86 |"))!;
    const moved = mutate(mutate(env, "questions", `${row}\n`, ""), "questions", "## Parkert (bevisst utsatt)\n", `## Parkert (bevisst utsatt)\n${row}\n`);
    expect(mentions(adoptionTextProblems(moved), "ligger ikke lenger i seksjonen «Åpne spørsmål»")).toBe(true);
  });

  it("CLAUDE.md-pekeren «Gjeldende rekkefølge» slettet eller avkortet, og lenken til konfliktregisteret fjernet, felles", () => {
    const pointer = "> **Gjeldende rekkefølge** står i [ADR-001 addendum 1](docs/remediation/ADR-001-dokumenthierarki.md) (§7, D-523); listen over er foreldet og beholdes som historikk.\n";
    expect(mentions(claudePointerProblems(mutate(env, "claude", pointer, "")), "pekeren til gjeldende rekkefølge")).toBe(true);
    expect(mentions(claudePointerProblems(mutate(env, "claude", "listen over er foreldet og beholdes som historikk.", "listen over er foreldet")), "pekeren til gjeldende rekkefølge")).toBe(true);
    expect(mentions(claudePointerProblems(mutateAll(env, "claude", "(ingen stille vinner)", "")), "lenken til konfliktregisteret")).toBe(true);
  });
});
