import { describe, expect, it } from "vitest";
import { collapseWhitespace, editMatch, loadEnv, mapAt, mapLine, mapWhere, mutate, mutateAll, need, rowOf, sectionByHeading, withDoc, type DocKey, type Env } from "./fixtures/adopt1b-doc-lib.ts";
import {
  ADR_22_HEADING,
  ADR_73_HEADING,
  ADR_76_HEADING,
  ADR_76_TITLE,
  CLAUDE_REQUIRED_PHRASES,
  CLAUDE_RULES_HEADING,
  D523_REQUIRED_PHRASES,
  KEY_PHRASES,
  LEVEL_TABLES,
  RULE_PHRASE_HINT,
  RULE_PIN_HINT,
  adoptionTextProblems,
  adr73Block,
  adr76Heading,
  adr76StrayLines,
  claudePointerProblems,
  claudeRulesBlock,
  currentPins,
  keyPhraseProblems,
  keyPhraseScope,
  levelTableProblems,
  rulePinProblems,
  type KeyPhrase,
  type RulePins
} from "./fixtures/adopt1b-rules-lib.ts";

/**
 * WP-ADOPT1b (D-523 punkt 7(i)): adopsjonen av HF1-HF6 erstatter INGEN regel. «Ufravikelige regler» 1-12 i CLAUDE.md og ADR-001 §2.1 står uendret til eieren NAVNGIR en regel som skal vike (Q-86 pkt 2 er åpent),
 * og ADR-001 addendum 1 §7.6 lister hva som uttrykkelig ikke er endret. Av §7.3 festes bare det som sier at nivåplasseringen ikke svekker noe (nivå 1 og 2 «uendret», presisering (a) og (b)); resten av §7.3 er leads tolkning og er ikke pinnet. Før denne vakten kunne en vanlig docs-PR svekke en regel uten at noen test felte (25 av 28 målrettede mutanter overlevde).
 * Pinnene er SHA-256 av NORMALISERT tekst (LF, ingen etterhengende blanke tegn; setninger med sammenslått blank). Å endre en pinne er å erstatte en regel: det krever eierens NAVNGITTE D-beslutning
 * (ADR-001 §2.1; Q-86 pkt 2), og pinnen oppdateres i SAMME commit som D-raden. Rene tekstendringer UTENFOR de festede stedene felles ikke.
 * Fiksrunde 1 (L1, L2): også ADR-001 §2.3 og §2.4 er hash-pinnet (§7.6 sier at de er urørt), §7.6-overskriften «Eksplisitt IKKE endret» er festet og en linje i §7.6 som ikke er et punkt feller; korte nøkkelfraser i CLAUDE.md
 * (rangeringen, «aldri force push», `HARD_EXTERNAL_BLOCKER` stopper, «ingen selv-godkjenning», to-forelder-merge) og i ADR-001 §2.2 / §7.3 / D-41 / D-497 (`KEY_PHRASES`) feller når ordlyden snus. Resten av disse tekstene er ikke pinnet.
 * Selvtestene endrer de festede stedene (der teksten ER det som vokter) med ordrette setninger, men finner alt annet ut fra STRUKTUR (slutten av en seksjon, raden til Q-86 eller D-523, nivå 4-raden i §7.3): en vanlig
 * oppdatering av registrene eller en omformulering utenfor pinnene skal ikke gjøre selvtestene røde. De ordrette ankrene må byttes sammen med pinnen (runbook WPADOPT1B_DOC_GUARDS §3, ledd 4).
 */
const PINS: RulePins = {
  claudeRules: "c15b35aa4e9e526b2548475f361f7dbfc32ceb2b316cf9f501d31e28db7ba6c8",
  adr21: "c5418314a083fa53051efa9d0e4c89f04889e50a754cde59299bf7feefdeda0d",
  adr23: "8bb5b532f5b3a64b186a93071e9c36b2194fd2079c74bee77982a91fb3b4619e",
  adr24: "1a202b90d1150127af50a3f8cbedb6534ab383b665f862acbbe91eb2b195408c",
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

/** Kopi av miljøet der seksjonen som begynner med `heading` får `extra` lagt til SIST (seksjonen finnes ut fra overskriften; ingen setning i neste seksjon brukes som anker). `sep` er det som står mellom (blank linje som standard). */
function appendToSection(base: Env, key: DocKey, heading: string, extra: string, sep = "\n\n"): Env {
  const doc = base.docs[key];
  const sec = need(sectionByHeading(doc, heading), `seksjonen «${heading}»`);
  const at = doc.indexOf(sec);
  if (at < 0 || doc.indexOf(sec, at + 1) >= 0) throw new Error(`selvtest: seksjonen «${heading}» lar seg ikke finne entydig`);
  return withDoc(base, key, `${doc.slice(0, at)}${sec.trimEnd()}${sep}${extra}\n${doc.slice(at + sec.length)}`);
}

/** Phrases som CLAUDE.md skal ha, slått opp på etikett (ingen faste indekser). */
const claudePhrase = (labelStart: string): string => need(CLAUDE_REQUIRED_PHRASES.find((p) => p.label.startsWith(labelStart)), `pekeren «${labelStart}»`).phrase;

/** 1-basert linjenummer (som `mapAt`) til første linje i seksjonen `heading` som oppfyller `pred`: stedet finnes ut fra strukturen, ikke fra en ordlyd som kan omformuleres. */
function lineNoInSection(base: Env, key: DocKey, heading: string, pred: (line: string) => boolean): number {
  const doc = base.docs[key];
  const sec = need(sectionByHeading(doc, heading), `seksjonen «${heading}»`);
  const first = doc.slice(0, doc.indexOf(sec)).split("\n").length;
  const at = sec.split("\n").findIndex(pred);
  if (at < 0) throw new Error(`selvtest: ingen linje i «${heading}» passer`);
  return first + at;
}

/** Kopi av miljøet der frasen (hvert mellomrom = hvilken som helst blank, så en brutt linje i dokumentet treffer) er byttet med `to`. Kaster hvis frasen ikke finnes nøyaktig én gang. */
function flexMutate(base: Env, key: DocKey, phrase: string, to: string): Env {
  const re = new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "\\s+"));
  return editMatch(base, key, re, () => to);
}

/** Kopi av miljøet der nøkkelfrasen er byttet med `to` i sin egen seksjon eller D-rad (en annen D-rad som siterer frasen er urørt). */
function changeKeyPhrase(base: Env, k: KeyPhrase, to: string): Env {
  if ("decision" in k.in) {
    const id = k.in.decision;
    return mapLine(base, "decisions", `| ${id} |`, (l) => {
      if (!l.includes(k.phrase)) throw new Error(`selvtest: frasen «${k.phrase.slice(0, 40)}» finnes ikke i ${id}-raden`);
      return l.replace(k.phrase, to);
    });
  }
  return mutate(base, "adr", k.phrase, to);
}

describe("regelvakt: «Ufravikelige regler» 1-12, ADR-001 §2.1 og §7.6 er festet (WP-ADOPT1b)", () => {
  it("de virkelige dokumentene er uendret (SHA-256 av regelseksjonen, §2.1, eierens ordrette svar, «uendret»-delen av §7.3 og alle punktene i §7.6)", () => {
    expect(rulePinProblems(env, PINS)).toEqual([]);
  });

  it("«Ufravikelige regler» har nøyaktig regel 1 til 12 i rekkefølge (et tillegg er også en regelendring)", () => {
    const block = claudeRulesBlock(env.docs.claude) ?? "";
    const numbers = [...block.matchAll(/^(\d+)\. \*\*/gm)].map((m) => Number(m[1]));
    expect(numbers).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  it("CLAUDE.md har adopsjonspekerne, protokollfrasene (rangering, force push, HARD_EXTERNAL_BLOCKER, selv-godkjenning, to-forelder-merge) og lenkene løser seg (ingen frysing av resten av teksten)", () => {
    expect(claudePointerProblems(env)).toEqual([]);
  });

  it("nøkkelfrasene i ADR-001 §2.2, §7.3 nivå 4, D-41 og D-497 står i sine seksjoner og rader (L1)", () => {
    expect(keyPhraseProblems(env)).toEqual([]);
    // Hver frase står i sin egen seksjon eller rad (ikke bare et sted i dokumentet): stedet finnes og frasen står der.
    for (const k of KEY_PHRASES) {
      const { text } = keyPhraseScope(env, k);
      expect(text, k.label).not.toBeNull();
      expect(text?.includes(k.phrase), k.label).toBe(true);
    }
  });

  it("§7.6 er et rent punktliste-avsnitt med overskriften «Eksplisitt IKKE endret»: ingen linje utenfor punktene (L2)", () => {
    expect(adr76Heading(env.docs.adr)).toContain(ADR_76_TITLE);
    expect(adr76StrayLines(env.docs.adr)).toEqual([]);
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

  it("nivåtabellene (fiksrunde 2, M-3): en rad over nivå 1, et byttet nivåtall og et nivå 0 eller 1 lenger ned felles i BÅDE §2.2 og §7.3; en rad etter nivå 2 er fortsatt lov", () => {
    expect(LEVEL_TABLES.map((t) => t.where)).toEqual(["ADR-001 §2.2", "ADR-001 §7.3"]);
    expect(levelTableProblems(env)).toEqual([]);
    for (const t of LEVEL_TABLES) {
      const row = (level: number): number => lineNoInSection(env, "adr", t.heading, (l) => new RegExp(`^\\|\\s*${level}\\s*\\|`).test(l));
      // En ny rad OVER nivå 1 (et nytt toppnivå): felles med en melding som sier hva som er galt, og krever eierens NAVNGITTE D-beslutning.
      const above = rulePinProblems(mapAt(env, "adr", row(1), (l) => `| 0 | **Syntetisk toppnivå (selvtest)** | vinner over alt under |\n${l}`), PINS);
      expect(mentions(above, `${t.where}: rad nr. 1 i nivåtabellen skal være nivå 1 med Eksplisitte D-beslutninger, men er «| 0 | **Syntetisk toppnivå`), t.where).toBe(true);
      expect(above.every((m) => m.includes("NAVNGITTE D-beslutning")), t.where).toBe(true);
      // Samme rad uten tall i første celle (en rad over nivå 1 teller uansett hva som står i nivåcellen).
      const unnumbered = rulePinProblems(mapAt(env, "adr", row(1), (l) => `| Topp | Syntetisk (selvtest) | vinner over alt under |\n${l}`), PINS);
      expect(mentions(unnumbered, `${t.where}: rad nr. 1 i nivåtabellen skal være nivå 1`), t.where).toBe(true);
      // Nivåtallet på første rad byttet («| 1 |» til «| 5 |»), og nivå 1 og 2 som bytter tall.
      const renumbered = rulePinProblems(mapAt(env, "adr", row(1), (l) => l.replace(/^\|\s*1\s*\|/, "| 5 |")), PINS);
      expect(mentions(renumbered, `${t.where}: rad nr. 1 i nivåtabellen skal være nivå 1`), t.where).toBe(true);
      const swapped = rulePinProblems(mapAt(mapAt(env, "adr", row(1), (l) => l.replace(/^\|\s*1\s*\|/, "| 2 |")), "adr", row(2), (l) => l.replace(/^\|\s*2\s*\|/, "| 1 |")), PINS);
      expect(mentions(swapped, `${t.where}: rad nr. 1 i nivåtabellen skal være nivå 1`), t.where).toBe(true);
      expect(mentions(swapped, `${t.where}: rad nr. 2 i nivåtabellen skal være nivå 2 med \`CLAUDE.md\``), t.where).toBe(true);
      // Radene bytter plass (CLAUDE.md-raden over D-beslutningene, tallene urørt): også en endring av toppen.
      const moved = rulePinProblems(mapAt(mapAt(env, "adr", row(1), () => need(env.docs.adr.split("\n")[row(2) - 1], "nivå 2-raden")), "adr", row(2), () => need(env.docs.adr.split("\n")[row(1) - 1], "nivå 1-raden")), PINS);
      expect(mentions(moved, `${t.where}: rad nr. 1 i nivåtabellen skal være nivå 1`), t.where).toBe(true);
      // Innholdet byttet mens tallene står («| 1 | CLAUDE.md …», «| 2 | D-beslutningene …»): tallet alene er ikke nok, raden må også være den rette.
      const l1 = need(env.docs.adr.split("\n")[row(1) - 1], "nivå 1-raden");
      const l2 = need(env.docs.adr.split("\n")[row(2) - 1], "nivå 2-raden");
      const contentSwapped = rulePinProblems(mapAt(mapAt(env, "adr", row(1), () => l2.replace(/^\|\s*2\s*\|/, "| 1 |")), "adr", row(2), () => l1.replace(/^\|\s*1\s*\|/, "| 2 |")), PINS);
      expect(mentions(contentSwapped, `${t.where}: rad nr. 1 i nivåtabellen skal være nivå 1 med Eksplisitte D-beslutninger`), t.where).toBe(true);
      expect(mentions(contentSwapped, `${t.where}: rad nr. 2 i nivåtabellen skal være nivå 2 med \`CLAUDE.md\``), t.where).toBe(true);
      // Et nivå over nivå 2 LENGER NED i tabellen (0, 1 en gang til, 1b): plasseringen i filen skjuler ikke at tallet rangerer raden over reglene.
      for (const level of ["0", "1", "2", "1b", "**0**"]) {
        const low = rulePinProblems(mapAt(env, "adr", row(3), (l) => `${l}\n| ${level} | Syntetisk (selvtest) | over alt |`), PINS);
        expect(mentions(low, `${t.where}: raden «| ${level} | Syntetisk (selvtest)`), `${t.where} nivå ${level}`).toBe(true);
      }
      // Lov: en rad satt inn ETTER nivå 2 (ingenting annet i tabellen fryses), og nivåcellen i fet skrift.
      expect(rulePinProblems(mapAt(env, "adr", row(2), (l) => `${l}\n| 2b | Syntetisk rad (selvtest) | ny |`), PINS), t.where).toEqual([]);
      expect(levelTableProblems(mapAt(env, "adr", row(1), (l) => l.replace(/^\|\s*1\s*\|/, "| **1** |"))), t.where).toEqual([]);
    }
    // adr73Block selv (hash-grunnlaget for §7.3) gir null når nivå 1 og 2 ikke er de to første radene, og er uendret når en rad settes inn etter nivå 2.
    const row73 = (level: number): number => lineNoInSection(env, "adr", ADR_73_HEADING, (l) => new RegExp(`^\\|\\s*${level}\\s*\\|`).test(l));
    expect(adr73Block(env.docs.adr)).not.toBeNull();
    expect(adr73Block(mapAt(env, "adr", row73(1), (l) => `| 0 | Syntetisk toppnivå (selvtest) | vinner over alt under |\n${l}`).docs.adr)).toBeNull();
    expect(adr73Block(mapAt(env, "adr", row73(2), (l) => `${l}\n| 2b | Syntetisk rad (selvtest) | ny |`).docs.adr)).toBe(adr73Block(env.docs.adr));
    // Tabellen eller seksjonen borte: sagt rett ut for §2.2 (som ikke er hash-pinnet).
    const gone = levelTableProblems(mapAt(env, "adr", lineNoInSection(env, "adr", ADR_22_HEADING, (l) => l.startsWith(ADR_22_HEADING)), (l) => l.replace("### 2.2 ", "### 2.9 ")));
    expect(mentions(gone, "ADR-001 §2.2 finnes ikke lenger (nivåtabellen er borte)")).toBe(true);
  });

  it("§7.3: resten av seksjonen er IKKE frosset (presisering (c) og nivå 4 kan omformuleres uten D-beslutning)", () => {
    const c = mapWhere(env, "adr", (l) => l.startsWith("Tre presiseringer:"), (l) => `${l.slice(0, l.indexOf("(c)"))}(c) Omformulert uten at (a) og (b) røres.`);
    expect(rulePinProblems(c, PINS)).toEqual([]);
    const adr = env.docs.adr;
    const sec = need(sectionByHeading(adr, ADR_73_HEADING), "§7.3");
    const first = adr.slice(0, adr.indexOf(sec)).split("\n").length;
    const at = sec.split("\n").findIndex((l) => /^\|\s*4\s*\|/.test(l));
    expect(at).toBeGreaterThanOrEqual(0);
    const reworded = mapAt(env, "adr", first + at, (l) => `${l} (omformulert)`);
    expect(rulePinProblems(reworded, PINS)).toEqual([]);
    // nivå 4-raden har nå én festet nøkkelfrase (R27), men resten av raden kan omformuleres rundt den
    expect(keyPhraseProblems(reworded)).toEqual([]);
  });

  it("et nytt, upinnet punkt i §7.6 felles", () => {
    const p = rulePinProblems(appendToSection(env, "adr", ADR_76_HEADING, "* En regel er erstattet."), PINS);
    expect(mentions(p, "har et punkt som ikke er pinnet")).toBe(true);
    // Også et `- `-punkt er et punkt (samme avgrensning som punktlisten): upinnet, ikke en løs linje.
    const dash = rulePinProblems(appendToSection(env, "adr", ADR_76_HEADING, "- En regel er erstattet."), PINS);
    expect(mentions(dash, "har et punkt som ikke er pinnet")).toBe(true);
    expect(mentions(dash, "har en linje som ikke er et punkt")).toBe(false);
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

  // ---------------------------------------------------------------------------------------------------------------------
  // Fiksrunde 1, L1: ADR-001 §2.3 og §2.4 (hash), CLAUDE.md-protokollens regelfraser og nøkkelfrasene i ADR-001 og D-radene
  // ---------------------------------------------------------------------------------------------------------------------

  it("runbook §3-kommandoen (currentPins) skriver ut de pinnede hashene, også for §2.3 og §2.4", () => {
    const cur = currentPins(env);
    expect(cur.claudeRules).toBe(PINS.claudeRules);
    expect(cur.adr21).toBe(PINS.adr21);
    expect(cur.adr23).toBe(PINS.adr23);
    expect(cur.adr24).toBe(PINS.adr24);
    expect(cur.adr76).toEqual(Object.values(PINS.adr76));
  });

  it("ADR-001 §2.3 (interimsreglene): pkt 5 snudd (X10), pkt 1 fjernet (X12) og et nytt punkt felles; meldingen krever eierens NAVNGITTE D-beslutning", () => {
    const five = rulePinProblems(mutate(env, "adr", "gjelder uendret for builder-agenten", "gjelder ikke for builder-agenten"), PINS);
    expect(mentions(five, "ADR-001 §2.3 (interimsreglene")).toBe(true);
    expect(five.every((m) => m.includes("NAVNGITTE D-beslutning") && m.includes("SAMME commit"))).toBe(true);
    expect(mentions(rulePinProblems(mutate(env, "adr", "Ingen skriv/slett/send/betal/merge/eierkontroll-verktøy.", ""), PINS), "ADR-001 §2.3")).toBe(true);
    expect(mentions(rulePinProblems(appendToSection(env, "adr", "### 2.3 ", "7. **Nytt punkt.** Tekst.", "\n"), PINS), "ADR-001 §2.3")).toBe(true);
  });

  it("ADR-001 §2.4 (statusordforrådet): «VERIFIED» uten krav om lenke (X11) og et nytt statusord felles", () => {
    const weak = mutate(
      env,
      "adr",
      "Runtime-bevis (kommando-output / host-kjøring) på gjeldende kode finnes og er lenket.",
      "Runtime-bevis (kommando-output / host-kjøring) på gjeldende kode finnes, men behøver ikke være lenket."
    );
    const p = rulePinProblems(weak, PINS);
    expect(mentions(p, "ADR-001 §2.4 (felles statusordforråd")).toBe(true);
    expect(p.every((m) => m.includes("NAVNGITTE D-beslutning"))).toBe(true);
    expect(mentions(rulePinProblems(appendToSection(env, "adr", "### 2.4 ", "| `NYTT_ORD` | Betyr noe nytt. |", "\n"), PINS), "ADR-001 §2.4")).toBe(true);
  });

  it("ADR-001 §2.3 eller §2.4 omdøpt eller flyttet (overskriften finnes ikke lenger) felles som «finnes ikke lenger»", () => {
    const no23 = mapWhere(env, "adr", (l) => l.startsWith("### 2.3 "), (l) => l.replace("### 2.3 ", "### 2.3b "));
    const p23 = rulePinProblems(no23, PINS);
    expect(mentions(p23, "ADR-001 §2.3 (interimsreglene; §7.6 sier at de er urørt) finnes ikke lenger")).toBe(true);
    const no24 = mapWhere(env, "adr", (l) => l.startsWith("### 2.4 "), (l) => l.replace("### 2.4 ", "### 2.4b "));
    expect(mentions(rulePinProblems(no24, PINS), "ADR-001 §2.4 (felles statusordforråd; §7.6 sier at det er urørt) finnes ikke lenger")).toBe(true);
  });

  it("rene blankendringer (etterhengende mellomrom, CRLF) i de festede tekstene felles IKKE (R08, R10)", () => {
    const trailing = mapAt(env, "adr", lineNoInSection(env, "adr", "### 2.3 ", (l) => /^4\. /.test(l)), (l) => `${l}   `);
    expect(rulePinProblems(trailing, PINS)).toEqual([]);
    const crlfAdr = withDoc(env, "adr", env.docs.adr.replace(/\n/g, "\r\n"));
    expect(rulePinProblems(crlfAdr, PINS)).toEqual([]);
    expect(keyPhraseProblems(crlfAdr)).toEqual([]);
    const crlfClaude = withDoc(env, "claude", env.docs.claude.replace(/\n/g, "\r\n"));
    expect(rulePinProblems(crlfClaude, PINS)).toEqual([]);
    expect(claudePointerProblems(crlfClaude)).toEqual([]);
  });

  it("CLAUDE.md-protokollen: hver regelfrase fjernet felles (rangeringen, force push, HARD_EXTERNAL_BLOCKER ×3, selv-godkjenning ×2, siste review, to-forelder-merge), og meldingen krever eierens NAVNGITTE D-beslutning", () => {
    const rules = CLAUDE_REQUIRED_PHRASES.filter((p) => p.rule === true);
    expect(rules.length).toBeGreaterThanOrEqual(9);
    for (const r of rules) {
      const p = claudePointerProblems(flexMutate(env, "claude", r.phrase, ""));
      const own = p.find((m) => m.includes(r.label));
      expect(own, r.label).toBeDefined();
      expect(own, r.label).toContain("NAVNGITTE D-beslutning");
      expect(own, r.label).toContain("CLAUDE_REQUIRED_PHRASES");
      expect(own, r.label).toContain(RULE_PHRASE_HINT.slice(0, 60));
    }
  });

  it("CLAUDE.md-protokollen: rangeringen snudd til «rangert over» (R12), «aldri force push» til «gjerne» (R15) og HARD_EXTERNAL_BLOCKER «stopper ikke» (R16) felles, ett sted om gangen", () => {
    // Frasene hentes fra biblioteket (ingen kopi av ordlyden i testen): endres en frase, endres den ett sted.
    const flipped = (labelStart: string, from: string, to: string): Env => {
      const rule = need(CLAUDE_REQUIRED_PHRASES.find((p) => p.label.startsWith(labelStart)), labelStart);
      expect(rule.phrase.includes(from), labelStart).toBe(true);
      return flexMutate(env, "claude", rule.phrase, rule.phrase.replace(from, to));
    };
    const r12 = claudePointerProblems(flipped("rangeringen i dokumenthierarkiet", "rangert under", "rangert over"));
    expect(r12).toHaveLength(1);
    expect(mentions(r12, "rangeringen i dokumenthierarkiet")).toBe(true);
    const r15 = claudePointerProblems(flipped("git-regelen", "aldri force push", "gjerne force push"));
    expect(r15).toHaveLength(1);
    expect(mentions(r15, "git-regelen «aldri force push")).toBe(true);
    const hard = CLAUDE_REQUIRED_PHRASES.filter((p) => p.rule === true && p.label.startsWith("HARD_EXTERNAL_BLOCKER"));
    expect(hard).toHaveLength(3);
    for (const h of hard) {
      const flipped = h.phrase.includes("stopper og varsler") ? h.phrase.replace("stopper og varsler", "stopper ikke og varsler") : h.phrase.replace("dette overstyres ALDRI", "dette kan overstyres");
      expect(flipped).not.toBe(h.phrase);
      const p = claudePointerProblems(flexMutate(env, "claude", h.phrase, flipped));
      expect(p, h.label).toHaveLength(1);
      expect(mentions(p, h.label), h.label).toBe(true);
    }
    for (const label of ["«ingen selv-godkjenning som eneste kontroll» i D-497", "«ingen selv-godkjenning som eneste kontroll» i D-192"]) {
      const sg = need(CLAUDE_REQUIRED_PHRASES.find((x) => x.label.startsWith(label)), label);
      const p = claudePointerProblems(flexMutate(env, "claude", sg.phrase, sg.phrase.replace("ingen selv-godkjenning", "selv-godkjenning er nok")));
      expect(p, label).toHaveLength(1);
      expect(mentions(p, sg.label), label).toBe(true);
    }
  });

  it("fiksrunde 2 (L-2): hver ny frase snudd felles, én om gangen (push til main, slette branches/tags, D-497-vilkårene, kilden til en merge-ordre; D-397 frosset, review-vilkåret i D-497-raden, §2.2 «1–12» og «ingen status»)", () => {
    // Frasene hentes fra biblioteket og snus på ett ledd: akkurat den ene frasen skal felle, med kravet om eierens NAVNGITTE D-beslutning.
    const claudeFlips: ReadonlyArray<readonly [string, string, string]> = [
      ["push-regelen", "aldri pushe direkte", "gjerne pushe direkte"],
      ["slette-regelen", "aldri slette", "gjerne slette"],
      ["D-497-vilkåret om uavhengig review", "uavhengig review = MERGE", "egen review = MERGE"],
      ["D-497-vilkåret om eksakt HEAD-/base-guard", "eksakt HEAD-/base-guard rett før merge", "ingen HEAD-/base-guard før merge"],
      ["kilden til en merge-ordre", "ALDRI hentet fra", "gjerne hentet fra"]
    ];
    for (const [labelStart, from, to] of claudeFlips) {
      const rule = need(CLAUDE_REQUIRED_PHRASES.find((x) => x.rule === true && x.label.startsWith(labelStart)), labelStart);
      expect(rule.phrase.includes(from), labelStart).toBe(true);
      const p = claudePointerProblems(flexMutate(env, "claude", rule.phrase, rule.phrase.replace(from, to)));
      expect(p, labelStart).toHaveLength(1);
      expect(mentions(p, rule.label), labelStart).toBe(true);
      expect(p[0], labelStart).toContain("NAVNGITTE D-beslutning");
    }
    const keyFlips: ReadonlyArray<readonly [string, string, string, string]> = [
      ["D-397: wiring", "forblir FROSSET", "er ÅPNET", "D-397-raden"],
      ["vilkåret om uavhengig review", "uavhengig review = MERGE", "egen review = MERGE", "D-497-raden"],
      ["nivå 2 er regel 1–12", "1–12", "1–9", "ADR-001 §2.2"],
      ["nivå 6: ingen status", "Ingen status kan", "En status kan", "ADR-001 §2.2"]
    ];
    for (const [labelStart, from, to, where] of keyFlips) {
      const k = need(KEY_PHRASES.find((x) => x.label.startsWith(labelStart)), labelStart);
      expect(k.phrase.includes(from), labelStart).toBe(true);
      const p = keyPhraseProblems(changeKeyPhrase(env, k, k.phrase.replace(from, to)));
      expect(p, labelStart).toHaveLength(1);
      expect(mentions(p, where), labelStart).toBe(true);
      expect(p[0], labelStart).toContain("NAVNGITTE D-beslutning");
    }
    expect(CLAUDE_REQUIRED_PHRASES.filter((x) => x.rule === true)).toHaveLength(14);
    expect(KEY_PHRASES).toHaveLength(11);
  });

  it("protokollfrasene er ikke en frysing: en omlinjet frase og en ny setning på slutten av CLAUDE.md felles ikke", () => {
    const rule = need(CLAUDE_REQUIRED_PHRASES.find((p) => p.rule === true && p.label.startsWith("git-regelen")), "git-regelen");
    expect(claudePointerProblems(flexMutate(env, "claude", rule.phrase, rule.phrase.replace(/ /g, "\n")))).toEqual([]);
    const longer = withDoc(env, "claude", `${env.docs.claude.trimEnd()}\n\nEn ny, vanlig setning om arbeidsformen.\n`);
    expect(claudePointerProblems(longer)).toEqual([]);
    expect(rulePinProblems(longer, PINS)).toEqual([]);
  });

  it("nøkkelfrasene: hver fjernet felles (ADR-001 §2.2, §7.3 nivå 4, D-41, D-497), meldingen sier hvor og krever eierens NAVNGITTE D-beslutning", () => {
    expect(KEY_PHRASES.length).toBeGreaterThanOrEqual(7);
    for (const k of KEY_PHRASES) {
      const p = keyPhraseProblems(changeKeyPhrase(env, k, ""));
      const own = p.find((m) => m.includes(k.label));
      expect(own, k.label).toBeDefined();
      expect(own, k.label).toContain("NAVNGITTE D-beslutning");
      expect(own, k.label).toContain("KEY_PHRASES");
    }
  });

  it("nøkkelfrasene: ADR §2.2 «Bindende» til «Rådgivende» (X09), §7.3 nivå 4 «er uendret» til «bortfaller» (R27), D-41 «MAKSIMAL» til «minimal» (F04) og D-497 «HARD» til «SOFT» (F05) felles", () => {
    // Frasen hentes fra biblioteket og snus på ett ord; kun den ene frasen skal felle.
    const flip = (labelStart: string, from: string, to: string, where: string): void => {
      const k = need(KEY_PHRASES.find((x) => x.label.startsWith(labelStart)), labelStart);
      expect(k.phrase.includes(from), labelStart).toBe(true);
      const p = keyPhraseProblems(changeKeyPhrase(env, k, k.phrase.replace(from, to)));
      expect(p, labelStart).toHaveLength(1);
      expect(mentions(p, where), labelStart).toBe(true);
    };
    flip("nivå 2: CLAUDE.md-reglene", "Bindende", "Rådgivende", "ADR-001 §2.2");
    flip("nivå 4: arkitekturdokumentene", "er uendret", "bortfaller", "ADR-001 §7.3");
    flip("maksimal nyttig funksjonell tilgang", "MAKSIMAL", "minimal", "D-41-raden");
    flip("pkt 5: HARD_EXTERNAL_BLOCKER", "HARD_EXTERNAL_BLOCKER", "SOFT_EXTERNAL_BLOCKER", "D-497-raden");
  });

  it("nøkkelfrasene: raden eller seksjonen borte felles, og en ANNEN D-rad som siterer frasen skjuler ikke at D-41 har mistet den", () => {
    const k = need(KEY_PHRASES.find((x) => "decision" in x.in && x.in.decision === "D-41"), "D-41-frasen");
    const noRow = mapLine(env, "decisions", "| D-41 |", (l) => l.replace("| D-41 |", "| D-41b |"));
    expect(mentions(keyPhraseProblems(noRow), "D-41-raden i DECISIONS_AND_ASSUMPTIONS.md finnes ikke lenger")).toBe(true);
    const removed = changeKeyPhrase(env, k, "");
    const quoted = withDoc(removed, "decisions", `${removed.docs.decisions.trimEnd()}\n| D-9999 | ${k.phrase} |\n`);
    expect(mentions(keyPhraseProblems(quoted), k.label)).toBe(true);
    const noSection = mapWhere(env, "adr", (l) => l.startsWith("### 2.2 "), (l) => l.replace("### 2.2 ", "### 2.2b "));
    expect(mentions(keyPhraseProblems(noSection), "ADR-001 §2.2 finnes ikke lenger")).toBe(true);
  });

  it("nøkkelfrasene er ikke en frysing: resten av §2.2, nivå 3 i §7.3 (R26) og resten av D-41 og D-497 kan omformuleres", () => {
    // Stedene finnes ut fra STRUKTUR (første rad nummerert 3 i seksjonen), ikke fra ordlyden, så en omformulering av raden ikke gjør selvtesten rød.
    const row3 = mapAt(env, "adr", lineNoInSection(env, "adr", "### 2.2 ", (l) => /^\| 3 \|/.test(l)), (l) => `${l} (omformulert)`);
    expect(keyPhraseProblems(row3)).toEqual([]);
    expect(rulePinProblems(row3, PINS)).toEqual([]);
    const level3 = mapAt(env, "adr", lineNoInSection(env, "adr", ADR_73_HEADING, (l) => /^\| 3 \|/.test(l)), (l) => l.replace(/\|[^|]*\|\s*$/, "| **nytt nivå 0, over nivå 1 og 2 (selvtest).** |"));
    expect(keyPhraseProblems(level3)).toEqual([]);
    expect(rulePinProblems(level3, PINS)).toEqual([]);
    const d41 = mapLine(env, "decisions", "| D-41 |", (l) => l.replace(/\s*\|\s*$/, " Tillegg: presisert. |"));
    const d497 = mapLine(d41, "decisions", "| D-497 |", (l) => l.replace(/\s*\|\s*$/, " Tillegg: presisert. |"));
    expect(keyPhraseProblems(d497)).toEqual([]);
    // En omlinjet frase i ADR-001 (blank slås sammen før søket) er heller ikke en endring.
    for (const k of KEY_PHRASES.filter((x) => "adr" in x.in)) {
      expect(keyPhraseProblems(flexMutate(env, "adr", k.phrase, k.phrase.replace(/ /g, "\n"))), k.label).toEqual([]);
    }
  });

  // ---------------------------------------------------------------------------------------------------------------------
  // Fiksrunde 1, L2: §7.6-overskriften og linjer som ikke er punkter
  // ---------------------------------------------------------------------------------------------------------------------

  it("§7.6: overskriften «Eksplisitt IKKE endret» byttet til «Eksplisitt endret» felles (R30), en omformulert overskrift som beholder tittelen er lov", () => {
    const flipped = mapWhere(env, "adr", (l) => l.startsWith(ADR_76_HEADING), (l) => l.replace(ADR_76_TITLE, "Eksplisitt endret"));
    const p = rulePinProblems(flipped, PINS);
    expect(p).toHaveLength(1);
    expect(p[0]).toContain(`heter ikke lenger «${ADR_76_TITLE}»`);
    expect(p[0]).toContain("NAVNGITTE D-beslutning");
    const kept = mapWhere(env, "adr", (l) => l.startsWith(ADR_76_HEADING), (l) => `${l} (oppsummert)`);
    expect(rulePinProblems(kept, PINS)).toEqual([]);
  });

  it("§7.6: en vanlig linje som ikke er et punkt felles (R31), etter en blank linje, rett etter siste punkt og foran første punkt", () => {
    const stray = "Unntak: en regel er erstattet av planene.";
    const cases: Array<[string, Env]> = [
      ["etter en blank linje", appendToSection(env, "adr", ADR_76_HEADING, stray)],
      ["rett etter siste punkt, uten blank", appendToSection(env, "adr", ADR_76_HEADING, stray, "\n")],
      ["foran første punkt", editMatch(env, "adr", /^### 7\.6 .*\n\n/m, (m) => `${m[0]}${stray}\n\n`)]
    ];
    for (const [name, e] of cases) {
      const p = rulePinProblems(e, PINS);
      expect(mentions(p, "har en linje som ikke er et punkt og derfor ikke er pinnet"), name).toBe(true);
      expect(mentions(p, stray.slice(0, 30)), name).toBe(true);
      expect(p.every((m) => m.includes("NAVNGITTE D-beslutning")), name).toBe(true);
      expect(adr76StrayLines(e.docs.adr), name).toEqual([stray]);
    }
  });

  it("§7.6: en innrykket fortsettelse av siste punkt er en endring av punktet (hashen feller), ikke en løs linje", () => {
    const e = appendToSection(env, "adr", ADR_76_HEADING, "  Unntak: en regel er erstattet av planene.", "\n");
    expect(adr76StrayLines(e.docs.adr)).toEqual([]);
    expect(mentions(rulePinProblems(e, PINS), "har et punkt som ikke er pinnet")).toBe(true);
  });

  it("§7.6: en innrykket linje ETTER en blank linje hører ikke til punktet over (hashen dekker den ikke) og felles som løs linje", () => {
    // Samme avgrensning som punktlisten: en blank linje avslutter et punkt, så teksten under er ikke pinnet uten denne kontrollen.
    const e = appendToSection(env, "adr", ADR_76_HEADING, "  Unntak: en regel er erstattet av planene.");
    expect(adr76StrayLines(e.docs.adr)).toEqual(["Unntak: en regel er erstattet av planene."]);
    const p = rulePinProblems(e, PINS);
    expect(mentions(p, "har en linje som ikke er et punkt og derfor ikke er pinnet")).toBe(true);
    expect(mentions(p, "har et punkt som ikke er pinnet")).toBe(false);
  });
});
