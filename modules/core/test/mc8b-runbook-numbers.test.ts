import { describe, expect, it } from "vitest";
import {
  MARKERS,
  NUMBER_RULES,
  checkRunbookNumbers,
  compileTemplate,
  fillTemplate,
  measureRunbookFacts,
  readRunbook,
  type FactKey,
  type RunbookFacts
} from "./support/mc8b-runbook-numbers.ts";

/**
 * WP-MC8b (fiksrunde 2, F8): TALLENE I RUNBOOKEN ER LÅST MOT KILDEN. Delta-reviewen fant tall i `docs/runbooks/WPMC8B_ISOLATION_PROOF.md` som ikke lenger stemte (antall tester, mutanter og brudd), fordi ingen
 * test leste dem. Nå feiler denne testen når en tallsetning i runbooken og de målte tallene (registre, loggbaseline, matrise, cache-register, MC8a-manifestet) ikke stemmer, og når en tallsetning forsvinner
 * uten at malen i `support/mc8b-runbook-numbers.ts` fjernes i samme endring. Selvtestene viser at hver mal faktisk feller: et endret tall i teksten, et endret målt tall, en fjernet setning og en ekstra,
 * utdatert forekomst. Tall som ingen test låser (målinger av skanneomfanget utenfor registerrotene) skal stå som «målt» og «ikke pinnet»; at den merkingen står er også låst.
 */
const facts = measureRunbookFacts();
const runbook = readRunbook();

type Values = Partial<Record<FactKey, number>>;

/** Første forekomst av malen i runbooken (kaster hvis den mangler: da er den levende testen allerede rød). */
function firstHit(template: string): { text: string; values: Values } {
  const { re, keys } = compileTemplate(template);
  const hit = [...runbook.matchAll(re)][0];
  if (hit === undefined) throw new Error(`malen «${template}» står ikke i runbooken`);
  const values: Values = {};
  keys.forEach((key, index) => {
    values[key] = Number(hit[index + 1]);
  });
  return { text: hit[0], values };
}

const keysOf = (template: string): FactKey[] => compileTemplate(template).keys;
const bump = (values: Values): Values => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, (value as number) + 1]));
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
});

describe("selvtest: hver mal feller faktisk (ikke bare at dagens runbook er grønn)", () => {
  for (const rule of NUMBER_RULES) {
    it(`${rule.id}: et endret tall i teksten, en fjernet setning og en ekstra utdatert forekomst feller`, () => {
      const hit = firstHit(rule.template);
      const wrong = fillTemplate(rule.template, bump(hit.values));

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
