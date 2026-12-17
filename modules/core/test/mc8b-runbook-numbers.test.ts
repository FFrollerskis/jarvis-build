import { describe, expect, it } from "vitest";
import { RETRIEVAL_REPORT_DEFAULTS } from "@jarvis/core";
import {
  MARKERS,
  NUMBER_RULES,
  checkRunbookNumbers,
  compileTemplate,
  fillTemplate,
  measureRunbookFacts,
  parseRunbookNumber,
  readHit,
  readRunbook,
  renderRunbookNumber,
  type FactKey,
  type RunbookFacts
} from "./support/mc8b-runbook-numbers.ts";

/**
 * WP-MC8b (fiksrunde 2, F8): TALLENE I RUNBOOKEN ER LÅST MOT KILDEN. Delta-reviewen fant tall i `docs/runbooks/WPMC8B_ISOLATION_PROOF.md` som ikke lenger stemte (antall tester, mutanter og brudd), fordi ingen
 * test leste dem. Nå feiler denne testen når en tallsetning i runbooken og de målte tallene (registre, loggbaseline, matrise, cache-register, MC8a-manifestet) ikke stemmer, og når en tallsetning forsvinner
 * uten at malen i `support/mc8b-runbook-numbers.ts` fjernes i samme endring. Selvtestene viser at hver mal faktisk feller: et endret tall i teksten, et endret målt tall, en fjernet setning og en ekstra,
 * utdatert forekomst. Tall som ingen test låser (målinger av skanneomfanget utenfor registerrotene) skal stå som «målt» og «ikke pinnet»; at den merkingen står er også låst.
 * Fiksrunde 3 (F3, delta-review 2 LOW-C): vaktens tall i runbooken (stilleperiode, øvre ventetid, 5 fulle per 60 s, takene på 64/1024/1024/1000, oppryddingsintervallet og nedstengingsfristen 2,5 s) leses nå
 * fra `RETRIEVAL_REPORT_DEFAULTS`. Reviewerens mutanter (et endret tall i teksten uten at koden ble rørt) og de motsatte (en endret kodeverdi uten at teksten ble rørt) feller begge.
 */
const facts = measureRunbookFacts();
const runbook = readRunbook();

type Values = Partial<Record<FactKey, number>>;

/** Første forekomst av malen i runbooken (kaster hvis den mangler: da er den levende testen allerede rød). Tallene er i målets enhet (sekunder er omregnet til millisekunder). */
function firstHit(template: string): { text: string; values: Values } {
  const { re, groups } = compileTemplate(template);
  const hit = [...runbook.matchAll(re)][0];
  if (hit === undefined) throw new Error(`malen «${template}» står ikke i runbooken`);
  const read = readHit(groups, hit);
  const values: Values = {};
  groups.forEach((group, index) => {
    const value = read[index];
    if (value !== undefined) values[group.key] = value;
  });
  return { text: hit[0], values };
}

const keysOf = (template: string): FactKey[] => compileTemplate(template).keys;
/** Hvert tall i malen ett steg opp i enheten runbooken skriver det i (1 for heltall, 1 s = 1000 ms for sekunder), slik at den utdaterte teksten ser ut som en menneskelig feil. */
function bump(template: string, values: Values): Values {
  const next: Values = { ...values };
  for (const group of compileTemplate(template).groups) {
    const value = values[group.key];
    if (value !== undefined) next[group.key] = value + (group.unit === "s" ? 1000 : 1);
  }
  return next;
}
const startsWithRule = (problems: string[], prefix: string): boolean => problems.some((p) => p.startsWith(prefix));

describe("runbooken: hvert tall den nevner er målt fra registre, baseline, matrise og MC8a-manifestet", () => {
  it("ingen brudd: hver tallsetning står der og har nøyaktig det målte tallet (alle forekomster)", () => {
    expect(checkRunbookNumbers(runbook, facts)).toEqual([]);
  });

  it("målingen er ikke blind: tallene er positive heltall og henger sammen (innganger = WIRED + PARTIAL, flater = summen av statusene)", () => {
    for (const [key, value] of Object.entries(facts)) {
      expect(Number.isInteger(value), key).toBe(true);
      expect(value, key).toBeGreaterThan(0);
    }
    expect(facts.total).toBe(facts.wired + facts.rPartial);
    expect(facts.surfaces).toBe(facts.proven + facts.mPartial + facts.notBuilt);
    expect(facts.surfaces).toBeGreaterThanOrEqual(14); // de påkrevde flatene (matrisetesten pinner navnene)
    expect(facts.total).toBeGreaterThanOrEqual(46);
  });

  it("hver mal har minst én tallgruppe, bruker bare kjente nøkler, har en unik id og står i runbooken", () => {
    const known = new Set(Object.keys(facts));
    const ids = new Set<string>();
    for (const rule of NUMBER_RULES) {
      expect(ids.has(rule.id), `duplisert regel ${rule.id}`).toBe(false);
      ids.add(rule.id);
      const keys = keysOf(rule.template);
      expect(keys.length, rule.id).toBeGreaterThan(0);
      for (const key of keys) expect(known.has(key), `${rule.id}: ukjent nøkkel ${key}`).toBe(true);
      expect(() => firstHit(rule.template), rule.id).not.toThrow();
    }
  });

  it("merkingene som gjør de ikke-pinnede tallene ærlige er pinnet med id: å fjerne en merking fra MARKERS er en synlig endring av denne testen (fiksrunde 3, F3)", () => {
    expect(MARKERS.map((m) => m.id)).toEqual(["tallregel", "malt-ikke-pinnet", "doble-taket"]);
  });
});

describe("selvtest: hver mal feller faktisk (ikke bare at dagens runbook er grønn)", () => {
  for (const rule of NUMBER_RULES) {
    it(`${rule.id}: et endret tall i teksten, en fjernet setning og en ekstra utdatert forekomst feller`, () => {
      const hit = firstHit(rule.template);
      const wrong = fillTemplate(rule.template, bump(rule.template, hit.values));

      const changed = runbook.replace(hit.text, () => wrong);
      expect(changed).not.toBe(runbook);
      expect(startsWithRule(checkRunbookNumbers(changed, facts), `${rule.id}: runbooken sier`), "endret tall").toBe(true);

      const removed = runbook.split(hit.text).join("");
      expect(removed).not.toBe(runbook);
      expect(startsWithRule(checkRunbookNumbers(removed, facts), `${rule.id}: formuleringen`), "fjernet setning").toBe(true);

      const extra = `${runbook}\n${wrong}\n`;
      expect(startsWithRule(checkRunbookNumbers(extra, facts), `${rule.id}: runbooken sier`), "ekstra utdatert forekomst").toBe(true);
    });

    it(`${rule.id}: et endret målt tall (registeret, baselinen, matrisen eller manifestet endrer seg) feller`, () => {
      for (const key of keysOf(rule.template)) {
        const drifted: RunbookFacts = { ...facts, [key]: facts[key] + 1 };
        expect(startsWithRule(checkRunbookNumbers(runbook, drifted), `${rule.id}: runbooken sier ${key}=`), key).toBe(true);
      }
    });
  }

  it("når en setning forsvinner HELT (ikke bare tallet), sier meldingen det og peker på malen", () => {
    const [first] = NUMBER_RULES;
    if (first === undefined) throw new Error("ingen regler");
    const { text } = firstHit(first.template);
    const problems = checkRunbookNumbers(runbook.split(text).join("(setningen er fjernet)"), facts);
    expect(problems.filter((p) => p.startsWith(`${first.id}: formuleringen`))).toHaveLength(1);
    expect(problems.join("\n")).toContain("mc8b-runbook-numbers.ts");
  });

  it("merkingene feller når de mangler: uten «Om tallene i denne runbooken» og uten «målt ... ikke pinnet» står tall uten at noen test eller merking dekker dem", () => {
    for (const marker of MARKERS) {
      expect(runbook.includes(marker.text), `runbooken har merkingen ${marker.id}`).toBe(true);
      const problems = checkRunbookNumbers(runbook.split(marker.text).join(""), facts);
      expect(problems.filter((p) => p.startsWith(`${marker.id}:`))).toHaveLength(1);
    }
  });

  it("en runbook uten tall og uten merkinger feller på hver eneste mal og merking (kontrollen er ikke et rent «ingen treff = grønt»)", () => {
    expect(checkRunbookNumbers("# tom runbook\n", facts)).toHaveLength(NUMBER_RULES.length + MARKERS.length);
  });

  it("malene er presise: et tall i en annen setning (historikk om en tidligere tilstand) feller ikke, så fortellingen om hva som endret seg kan stå i runbooken", () => {
    const history = `${runbook}\nFør fiksrunde 2 sto det ${facts.wired - 3} av ${facts.total - 2} innganger i en tabell som ikke lenger finnes (historikk).\n`;
    expect(history).not.toBe(runbook);
    expect(checkRunbookNumbers(history, facts)).toEqual([]);
  });
});

describe("vaktens konstanter (fiksrunde 3, F3): koden og runbooken kan ikke drive fra hverandre", () => {
  const GUARD_KEYS = Object.keys(RETRIEVAL_REPORT_DEFAULTS) as Array<keyof typeof RETRIEVAL_REPORT_DEFAULTS>;
  /** Konstanter runbooken ikke nevner med tall. Tom i dag: å legge en konstant hit er en bevisst, synlig beslutning om at den ikke står i runbooken. */
  const NOT_MENTIONED: readonly string[] = [];
  const rule = (id: string): { id: string; template: string } => {
    const found = NUMBER_RULES.find((r) => r.id === id);
    if (found === undefined) throw new Error(`mangler regelen ${id}`);
    return found;
  };

  it("hver målte vaktkonstant er NØYAKTIG verdien i RETRIEVAL_REPORT_DEFAULTS (leses, ikke kopieres)", () => {
    expect(GUARD_KEYS.length).toBeGreaterThanOrEqual(10);
    for (const key of GUARD_KEYS) expect(facts[key], key).toBe(RETRIEVAL_REPORT_DEFAULTS[key]);
  });

  it("hver konstant i RETRIEVAL_REPORT_DEFAULTS har en mal i NUMBER_RULES eller står uttrykkelig som ikke nevnt: en ny konstant slipper ikke forbi tallkontrollen", () => {
    const covered = new Set<string>(NUMBER_RULES.flatMap((r) => keysOf(r.template)));
    for (const key of GUARD_KEYS) expect(covered.has(key) || NOT_MENTIONED.includes(key), `${key} har ingen mal i NUMBER_RULES`).toBe(true);
    for (const key of NOT_MENTIONED) expect(covered.has(key), `${key} står som «ikke nevnt» men har en mal`).toBe(false);
  });

  it("en endret KODEverdi (runbooken uendret) feller akkurat malene som leser den: hver av de ti konstantene har minst én leser", () => {
    for (const key of GUARD_KEYS) {
      const drifted: RunbookFacts = { ...facts, [key]: facts[key] + 1 };
      const problems = checkRunbookNumbers(runbook, drifted);
      const readers = NUMBER_RULES.filter((r) => keysOf(r.template).includes(key));
      expect(readers.length, `${key} leses av minst én mal`).toBeGreaterThan(0);
      for (const reader of readers) expect(startsWithRule(problems, `${reader.id}: runbooken sier ${key}=`), `${key} -> ${reader.id}`).toBe(true);
    }
  });

  it("sekunder måles mot millisekunder: nedstengingsfristen 2,5 s er riktig; 25 s, 2 s, 2,6 s, 2,45 s, 12,5 s og 0,5 s feller, og en annen skrivemåte (2500 ms, 2.5 s, uten enhet) står ikke som malen", () => {
    const deadline = rule("guard-nedstengingsfrist");
    const text = (tail: string): string => `Ved SIGTERM/SIGINT drenes alle registrerte vakter innen ${tail}, så ventende rader skrives.`;
    expect(facts.shutdownDeadlineMs).toBe(2_500);
    expect(checkRunbookNumbers(text("2,5 s"), facts, [deadline], [])).toEqual([]);
    expect(checkRunbookNumbers(text("2,50 s"), facts, [deadline], [])).toEqual([]); // samme verdi, annen skrivemåte
    for (const wrong of ["25 s", "2 s", "2,6 s", "2,45 s", "12,5 s", "0,5 s"]) {
      const problems = checkRunbookNumbers(text(wrong), facts, [deadline], []);
      expect(problems, wrong).toHaveLength(1);
      expect(problems[0], wrong).toContain("shutdownDeadlineMs=");
    }
    for (const other of ["2500 ms", "2.5 s", "2,5"]) {
      const problems = checkRunbookNumbers(text(other), facts, [deadline], []);
      expect(problems, other).toHaveLength(1);
      expect(problems[0], other).toContain("formuleringen");
    }
  });

  it("stilleperioden i ms og øvre ventetid i sekunder har hver sin enhet: en endret verdi, en blanding eller en omskrevet enhet feller", () => {
    const wait = rule("guard-stille-og-ventetid");
    const text = (quiet: string, upper: string): string => `(standard ${quiet}; øvre ventetid ${upper})`;
    expect(checkRunbookNumbers(text("100 ms", "2 s"), facts, [wait], [])).toEqual([]);
    expect(checkRunbookNumbers(text("100 ms", "3 s"), facts, [wait], []).join("\n")).toContain("maxCoalesceMs=3000, målt 2000");
    expect(checkRunbookNumbers(text("150 ms", "2 s"), facts, [wait], []).join("\n")).toContain("coalesceMs=150, målt 100");
    expect(checkRunbookNumbers(text("100 ms", "20 s"), facts, [wait], []).join("\n")).toContain("maxCoalesceMs=20000, målt 2000");
    for (const mixed of [text("0,1 s", "2 s"), text("100 ms", "2000 ms"), text("100", "2")]) {
      const problems = checkRunbookNumbers(mixed, facts, [wait], []);
      expect(problems, mixed).toHaveLength(1);
      expect(problems[0], mixed).toContain("formuleringen");
    }
  });

  it("rate-grensen og vinduet: «5 fulle rapporter per 60 s-vindu» er riktig; 6 per 60, 5 per 30 og 5 per 1 min feller", () => {
    const limit = rule("guard-fulle-per-vindu");
    const text = (full: string, window: string): string => `Per (organisasjon, inngang) slippes **${full} fulle rapporter per ${window}-vindu**; resten telles.`;
    expect(checkRunbookNumbers(text("5", "60 s"), facts, [limit], [])).toEqual([]);
    expect(checkRunbookNumbers(text("6", "60 s"), facts, [limit], []).join("\n")).toContain("maxFullReportsPerWindow=6, målt 5");
    expect(checkRunbookNumbers(text("5", "30 s"), facts, [limit], []).join("\n")).toContain("windowMs=30000, målt 60000");
    expect(checkRunbookNumbers(text("5", "1 min"), facts, [limit], []).join("\n")).toContain("formuleringen");
  });

  it("oppryddingsintervallet og plassene i vinduet er låst: `evictIntervalMs` = 1 s og «én av de 5 plassene» (skrevet med siffer, ikke med ord)", () => {
    expect(checkRunbookNumbers("ryddingen kjøres høyst hvert `evictIntervalMs` = 1 s og aldri i den varme banen", facts, [rule("guard-opprydding")], [])).toEqual([]);
    expect(checkRunbookNumbers("ryddingen kjøres høyst hvert `evictIntervalMs` = 2 s", facts, [rule("guard-opprydding")], []).join("\n")).toContain("evictIntervalMs=2000, målt 1000");
    expect(checkRunbookNumbers("den bruker én av de 5 plassene i vinduet.", facts, [rule("guard-plasser")], [])).toEqual([]);
    expect(checkRunbookNumbers("den bruker én av de 4 plassene i vinduet.", facts, [rule("guard-plasser")], []).join("\n")).toContain("maxFullReportsPerWindow=4, målt 5");
  });

  it("enhetene parses og skrives i begge retninger, og et tur-retur gir samme verdi", () => {
    expect(parseRunbookNumber("2,5", "s")).toBe(2_500);
    expect(parseRunbookNumber("2", "s")).toBe(2_000);
    expect(parseRunbookNumber("60", "s")).toBe(60_000);
    expect(parseRunbookNumber("100", "n")).toBe(100);
    expect(renderRunbookNumber(2_500, "s")).toBe("2,5");
    expect(renderRunbookNumber(60_000, "s")).toBe("60");
    expect(renderRunbookNumber(100, "n")).toBe("100");
    for (const ms of [1_000, 1_500, 2_000, 2_450, 2_500, 60_000, 61_000]) expect(parseRunbookNumber(renderRunbookNumber(ms, "s"), "s"), String(ms)).toBe(ms);
  });

  it("tallet i teksten som står i malen er tallet som leses: `readHit` gir verdier i malens rekkefølge og målets enhet", () => {
    const { re, groups } = compileTemplate("alle vakter innen {shutdownDeadlineMs:s} s og {maxPending} rapporter");
    const hit = [..."alle vakter innen 2,5 s og 64 rapporter".matchAll(re)][0];
    if (hit === undefined) throw new Error("ingen treff");
    expect(groups).toEqual([{ key: "shutdownDeadlineMs", unit: "s" }, { key: "maxPending", unit: "n" }]);
    expect(readHit(groups, hit)).toEqual([2_500, 64]);
  });
});
