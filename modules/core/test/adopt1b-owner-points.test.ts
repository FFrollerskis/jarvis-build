import { describe, expect, it } from "vitest";
import { loadEnv, mapLine, mutate, mutateAll, type Env } from "./fixtures/adopt1b-doc-lib.ts";
import { OWNER_POINT_ROWS, citedOwnerPoints, enforceReferenceProblems, ownerPointProblems, statedOwnerPoints } from "./fixtures/adopt1b-registers-lib.ts";

/**
 * WP-ADOPT1b (DOCW7 F13 og F15): eieren ser bare OWNER_ACTIONS. Et punkt i Q-114, Q-115, Q-117 eller Q-118 som er merket `[eier]` (eierens eget valg), men ikke står i en OWNER_ACTIONS-rad med N- eller E-id,
 * blir aldri sett; og en Q-rad der merkene (`[eier]` mot `[lead-avgjort (D-497)]`) og statuscellen («Eierens: pkt …») sier to ulike ting er et eierpunkt som tilsynelatende er flyttet uten at noen valgte det.
 * Vakten er mekanisk: merkene mot statuscellen, hvert `[eier]`-punkt mot en OWNER_ACTIONS-rad som siterer «Q-nnn pkt n» (Q-114: mot en PCF-rad i PROGRAM_CONFLICTS), og runbook-kryssreferansen til Q-115 pkt 1.
 */
const env = loadEnv();
const runbook = env.read("docs/runbooks/WPPGA_PROGRAM_INDEX.md") ?? "";
const mentions = (problems: readonly string[], needle: string): boolean => problems.some((p) => p.includes(needle));

/** Kopi av miljøet der punkt `point` i raden `qid` har fått merket `to`. Kaster hvis punktet ikke finnes eller allerede har merket (en selvtest som ikke endret noe er vakuøs). */
function retag(base: Env, qid: string, point: number, to: string): Env {
  return mapLine(base, "questions", `| ${qid} |`, (line) => {
    const re = new RegExp(`\\(${point}\\) \\[[^\\]]+\\]`);
    const found = re.exec(line);
    if (!found) throw new Error(`selvtest: ${qid} har ikke punkt ${point}`);
    const next = line.replace(re, `(${point}) [${to}]`);
    if (next === line) throw new Error(`selvtest: ${qid} pkt ${point} har allerede merket «${to}»`);
    return next;
  });
}

/** Kopi av miljøet der raden `qid` er endret med en erstatning som MÅ endre noe. */
function editRow(base: Env, qid: string, from: string, to: string): Env {
  return mapLine(base, "questions", `| ${qid} |`, (line) => {
    if (!line.includes(from)) throw new Error(`selvtest: «${from.slice(0, 50)}» finnes ikke i ${qid}`);
    return line.replace(from, to);
  });
}

describe("eierpunkt-vakt: [eier]-punktene er synlige for eieren (WP-ADOPT1b)", () => {
  it("de virkelige radene: merkene stemmer med statuscellen, og hvert [eier]-punkt står i OWNER_ACTIONS (Q-114: i PROGRAM_CONFLICTS)", () => {
    expect(ownerPointProblems(env)).toEqual([]);
  });

  it("vakten ser de kjente siteringene (den er ikke vakuøs): Q-115 pkt 2, Q-117 pkt 7 og 8, Q-118 pkt 1, 4, 5, 13 og 16", () => {
    const cited = citedOwnerPoints(env.docs.owner);
    expect(cited.get("Q-115")?.has(2)).toBe(true);
    for (const n of [7, 8]) expect(cited.get("Q-117")?.has(n)).toBe(true);
    for (const n of [1, 4, 5, 13, 16]) expect(cited.get("Q-118")?.has(n)).toBe(true);
    expect([...OWNER_POINT_ROWS]).toEqual(["Q-114", "Q-115", "Q-117", "Q-118"]);
  });

  it("runbooken sier at tidspunktet for `enforce` avgjøres i Q-115 pkt 1, og Q-115 pkt 1 handler om `enforce`", () => {
    expect(runbook.length).toBeGreaterThan(1000);
    expect(enforceReferenceProblems(env, runbook)).toEqual([]);
  });
});

describe("eierpunkt-vakt: statuscellen forstås (enhetstester)", () => {
  it("«Alle punkter er eierens», «Eierens: pkt …» og «pkt n er eierens» gir punktlisten; lead-tekst gir null", () => {
    expect(statedOwnerPoints("Åpen. Alle punkter er eierens (navngitte regelerstatninger).", [1, 2, 3])).toEqual([1, 2, 3]);
    expect(statedOwnerPoints("Åpen. Eierens: pkt 7 og 8. Lead-avgjort under D-497: pkt 1 til 6.", [1, 2, 3, 4, 5, 6, 7, 8])).toEqual([7, 8]);
    expect(statedOwnerPoints("Eierens: pkt 1, 4, 5, 13 og 16. Lead-avgjort: pkt 2, 3.", [])).toEqual([1, 4, 5, 13, 16]);
    expect(statedOwnerPoints("Pkt 1 og 3 er leads; pkt 2 er eierens (repoinnstilling) og haster.", [1, 2, 3])).toEqual([2]);
    expect(statedOwnerPoints("Pkt 1 og 3 er leads.", [1, 3])).toBeNull();
  });
});

describe("eierpunkt-vakt: selvtest (en vakt som aldri feller noe er vakuøs)", () => {
  it("[eier] byttet til [lead-avgjort (D-497)] uten at statuscellen følger med (Q-117 pkt 7, Q-118 pkt 13, Q-115 pkt 2) felles", () => {
    for (const [qid, point] of [["Q-117", 7], ["Q-118", 13], ["Q-115", 2]] as const) {
      const p = ownerPointProblems(retag(env, qid, point, "lead-avgjort (D-497)"));
      expect(mentions(p, `${qid}: statuscellen sier at eierens punkter er`)).toBe(true);
    }
  });

  it("[lead-avgjort (D-497)] byttet til [eier] (et punkt som tilsynelatende er flyttet til eieren) felles to ganger: statuscelle og OWNER_ACTIONS", () => {
    // (Q-115 pkt 1 siteres allerede som lead-avgjort i OWNER_ACTIONS N30; derfor pkt 3 her.)
    for (const [qid, point] of [["Q-117", 1], ["Q-118", 2], ["Q-115", 3]] as const) {
      const p = ownerPointProblems(retag(env, qid, point, "eier"));
      expect(mentions(p, `${qid}: statuscellen sier at eierens punkter er`)).toBe(true);
      expect(mentions(p, `${qid} pkt ${point} er et eierpunkt ([eier]), men står ikke i OWNER_ACTIONS`)).toBe(true);
    }
    // statuscellen alene felles også når punktet tilfeldigvis siteres i OWNER_ACTIONS
    expect(mentions(ownerPointProblems(retag(env, "Q-115", 1, "eier")), "Q-115: statuscellen sier at eierens punkter er")).toBe(true);
  });

  it("et ukjent merke (verken eier eller lead-avgjort (D-497)) felles", () => {
    expect(mentions(ownerPointProblems(retag(env, "Q-118", 3, "kanskje")), "Q-118 pkt 3: merket «[kanskje]»")).toBe(true);
  });

  it("et [eier]-punkt som ikke lenger siteres i OWNER_ACTIONS felles (Q-118 pkt 5, Q-117 pkt 8, Q-115 pkt 2)", () => {
    expect(mentions(ownerPointProblems(mutate(env, "owner", "Q-118 pkt 5", "Q-118 pkt 6")), "Q-118 pkt 5 er et eierpunkt ([eier]), men står ikke i OWNER_ACTIONS")).toBe(true);
    // «Q-117 pkt 7 og 8» står i E-raden; N52 siterer pkt 7 for seg, så bare pkt 8 mangler etter endringen
    expect(mentions(ownerPointProblems(mutateAll(env, "owner", "Q-117 pkt 7 og 8", "Q-117 pkt 9")), "Q-117 pkt 8 er et eierpunkt ([eier]), men står ikke i OWNER_ACTIONS")).toBe(true);
    expect(mentions(ownerPointProblems(mutateAll(env, "owner", "Q-115 pkt 2", "Q-115 pkt 9")), "Q-115 pkt 2 er et eierpunkt ([eier]), men står ikke i OWNER_ACTIONS")).toBe(true);
  });

  it("en sitering teller bare i en rad med N- eller E-id (eieren ser bare de radene): enhetstester av siteringsleseren", () => {
    expect(citedOwnerPoints("| # | Punkt |\n|---|---|\n| 1 | **Ta Q-118 pkt 5** |\n").size).toBe(0);
    expect([...(citedOwnerPoints("| # | Punkt |\n|---|---|\n| N1 | **Ta Q-118 pkt 5 og 7** |\n").get("Q-118") ?? [])]).toEqual([5, 7]);
    const eTable = "| # | Punkt | Id | Anbefaling |\n|---|---|---|---|\n| 1 | **Velg** | E19 (ny) | Q-118 pkt 1 og 4 |\n";
    expect([...(citedOwnerPoints(eTable).get("Q-118") ?? [])]).toEqual([1, 4]);
    expect(citedOwnerPoints("Løs tekst: Q-118 pkt 5 står her.\n").size).toBe(0);
  });

  it("Q-114: et eierpunkt uten PCF-rad, og en statuscelle som ikke sier hvilke punkter som er eierens, felles", () => {
    expect(mentions(ownerPointProblems(mutate(env, "questions", "(`PCF-6-12`): HF6 beskriver", "(`PCX-6-12`): HF6 beskriver")), "Q-114 pkt 4: eierpunktet peker ikke på en PCF-rad")).toBe(true);
    expect(mentions(ownerPointProblems(editRow(env, "Q-114", "Alle punkter er eierens", "Noen punkter er eierens")), "Q-114: statuscellen sier ikke hvilke punkter som er eierens")).toBe(true);
  });

  it("punktene i en rad som ikke er nummerert 1 til n (hull), og en rad uten merkede punkter, felles", () => {
    expect(mentions(ownerPointProblems(editRow(env, "Q-117", "(2) [lead-avgjort (D-497)]", "(12) [lead-avgjort (D-497)]")), "Q-117: punktene er nummerert")).toBe(true);
    const unmarked = editRow(editRow(editRow(env, "Q-115", "(1) [lead-avgjort (D-497)]", "(1)"), "Q-115", "(2) [eier]", "(2)"), "Q-115", "(3) [lead-avgjort (D-497)]", "(3)");
    expect(mentions(ownerPointProblems(unmarked), "Q-115: ingen punkter med merke")).toBe(true);
  });

  it("en Q-rad som mangler helt felles", () => {
    expect(mentions(ownerPointProblems(mutate(env, "questions", "| Q-118 |", "| Q-199 |")), "Q-118 finnes ikke som rad i OPEN_QUESTIONS.md")).toBe(true);
  });

  it("runbook-kryssreferansen: «Q-115 pkt 1» byttet med «Q-86 pkt 1», uten «enforce», og Q-115 pkt 1 som ikke handler om enforce, felles", () => {
    expect(runbook.includes("Q-115 pkt 1")).toBe(true);
    const swapped = runbook.split("Q-115 pkt 1").join("Q-86 pkt 1");
    expect(mentions(enforceReferenceProblems(env, swapped), "PGA-runbooken sier ikke lenger at tidspunktet for `enforce`")).toBe(true);
    const noEnforce = runbook.split("enforce").join("håndheving");
    expect(mentions(enforceReferenceProblems(env, noEnforce), "PGA-runbooken sier ikke lenger")).toBe(true);
    const q = editRow(env, "Q-115", "**Når settes `guard.mode` til `enforce`?**", "**Når settes `guard.mode` til noe annet?**");
    expect(mentions(enforceReferenceProblems(q, runbook), "Q-115 pkt 1 handler ikke lenger om `enforce`")).toBe(true);
  });
});
