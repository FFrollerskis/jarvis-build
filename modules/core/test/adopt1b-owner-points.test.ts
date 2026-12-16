import { describe, expect, it } from "vitest";
import { loadEnv, mapLine, need, pointSegments, registerRows, rowOf, withDoc, type Env } from "./fixtures/adopt1b-doc-lib.ts";
import { OWNER_POINT_ROWS, OWNER_POINT_ROWS_FROM, citedOwnerPoints, enforceReferenceProblems, ownerPointProblems, statedOwnerPoints } from "./fixtures/adopt1b-registers-lib.ts";

/**
 * WP-ADOPT1b (DOCW7 F13 og F15): eieren ser bare OWNER_ACTIONS. Et punkt i Q-114, Q-115, Q-117 eller Q-118 som er merket `[eier]` (eierens eget valg), men ikke står i en OWNER_ACTIONS-rad med N- eller E-id,
 * blir aldri sett; og en Q-rad der merkene (`[eier]` mot `[lead-avgjort (D-497)]`) og statuscellen («Eierens: pkt …») sier to ulike ting er et eierpunkt som tilsynelatende er flyttet uten at noen valgte det.
 * Vakten er mekanisk: merkene mot statuscellen, hvert `[eier]`-punkt mot en OWNER_ACTIONS-rad som siterer «Q-nnn pkt n» (Q-114: mot en PCF-rad i PROGRAM_CONFLICTS), og runbook-kryssreferansen til Q-115 pkt 1.
 * En ny Q-rad (fra Q-114) med slike merker som ikke står i listen over rader (OWNER_POINT_ROWS) felles også, så en ny eierrad ikke kan slippe unna vakten.
 * Selvtestene finner punktene ut fra STRUKTUR (første `[eier]`-punkt i hver rad, første punkt som ikke siteres), aldri ut fra et fast punktnummer: eieren svarer på punkter og lead flytter merker i registeret, og en vanlig oppdatering
 * skal ikke gjøre selvtestene røde.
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

const pointsOf = (qid: string): Array<[number, { tag: string; text: string }]> => [...pointSegments(need(rowOf(env.docs.questions, qid), `raden ${qid}`))];
const ownerTagged = (qid: string) => pointsOf(qid).filter(([, s]) => /^eier\b/.test(s.tag));
const leadTagged = (qid: string) => pointsOf(qid).filter(([, s]) => s.tag === "lead-avgjort (D-497)");
const cited = citedOwnerPoints(env.docs.owner);
const lastRow = OWNER_POINT_ROWS[OWNER_POINT_ROWS.length - 1]!;

describe("eierpunkt-vakt: [eier]-punktene er synlige for eieren (WP-ADOPT1b)", () => {
  it("de virkelige radene: merkene stemmer med statuscellen, og hvert [eier]-punkt står i OWNER_ACTIONS (Q-114: i PROGRAM_CONFLICTS)", () => {
    expect(ownerPointProblems(env)).toEqual([]);
  });

  it("vakten ser siteringene (den er ikke vakuøs): OWNER_ACTIONS siterer punkter, og listen over rader er de fire D-497-radene", () => {
    expect([...cited.values()].reduce((n, set) => n + set.size, 0)).toBeGreaterThan(0);
    let owner = 0;
    for (const qid of OWNER_POINT_ROWS.filter((q) => q !== "Q-114")) {
      for (const [k] of ownerTagged(qid)) {
        owner += 1;
        expect(cited.get(qid)?.has(k), `${qid} pkt ${k}`).toBe(true);
      }
    }
    expect(owner).toBeGreaterThan(0);
    expect([...OWNER_POINT_ROWS]).toEqual(["Q-114", "Q-115", "Q-117", "Q-118"]);
    expect(OWNER_POINT_ROWS_FROM).toBe(114);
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
  it("[eier] byttet til [lead-avgjort (D-497)] uten at statuscellen følger med felles (første eierpunkt i hver rad)", () => {
    let tested = 0;
    for (const qid of OWNER_POINT_ROWS) {
      const first = ownerTagged(qid)[0];
      if (first === undefined) continue;
      tested += 1;
      expect(mentions(ownerPointProblems(retag(env, qid, first[0], "lead-avgjort (D-497)")), `${qid}: statuscellen sier at eierens punkter er`), `${qid} pkt ${first[0]}`).toBe(true);
    }
    expect(tested).toBeGreaterThan(0);
  });

  it("[lead-avgjort (D-497)] byttet til [eier] (et punkt som tilsynelatende er flyttet til eieren) felles: statuscellen alltid, OWNER_ACTIONS når punktet ikke siteres der", () => {
    let uncited = 0;
    let alreadyCited = 0;
    for (const qid of OWNER_POINT_ROWS) {
      for (const [k] of leadTagged(qid)) {
        const p = ownerPointProblems(retag(env, qid, k, "eier"));
        expect(mentions(p, `${qid}: statuscellen sier at eierens punkter er`), `${qid} pkt ${k}`).toBe(true);
        if (cited.get(qid)?.has(k) ?? false) alreadyCited += 1;
        else {
          uncited += 1;
          expect(mentions(p, `${qid} pkt ${k} er et eierpunkt ([eier]), men står ikke i OWNER_ACTIONS`), `${qid} pkt ${k}`).toBe(true);
        }
      }
    }
    expect(uncited).toBeGreaterThan(0);
    expect(alreadyCited + uncited).toBeGreaterThan(0);
  });

  it("et ukjent merke (verken eier eller lead-avgjort (D-497)) felles", () => {
    const [k] = need(pointsOf(lastRow)[0], `et punkt i ${lastRow}`);
    expect(mentions(ownerPointProblems(retag(env, lastRow, k, "kanskje")), `${lastRow} pkt ${k}: merket «[kanskje]»`)).toBe(true);
  });

  it("et [eier]-punkt som ikke lenger siteres i OWNER_ACTIONS felles (alle siteringer av raden fjernet), og presisjonen per punkt (syntetisk rad)", () => {
    let tested = 0;
    for (const qid of OWNER_POINT_ROWS.filter((q) => q !== "Q-114")) {
      const pts = ownerTagged(qid);
      if (pts.length === 0) continue;
      tested += 1;
      const gone = withDoc(env, "owner", env.docs.owner.split(`${qid} pkt `).join(`${qid} sak `));
      expect(gone.docs.owner).not.toBe(env.docs.owner);
      const p = ownerPointProblems(gone);
      for (const [k] of pts) expect(mentions(p, `${qid} pkt ${k} er et eierpunkt ([eier]), men står ikke i OWNER_ACTIONS`), `${qid} pkt ${k}`).toBe(true);
    }
    expect(tested).toBeGreaterThan(0);
    // Presisjon: bare punktet som ikke siteres felles (punkt 1 siteres, punkt 2 ikke, punkt 3 er lead-avgjort).
    const synthetic = withDoc(
      withDoc(env, "questions", "| Q-118 | Syntetisk (1) [eier] a (2) [eier] b (3) [lead-avgjort (D-497)] c | Åpen. Eierens: pkt 1 og 2. |"),
      "owner",
      "| # | Punkt |\n|---|---|\n| N1 | Ta Q-118 pkt 1 |\n"
    );
    const p = ownerPointProblems(synthetic);
    expect(mentions(p, "Q-118 pkt 2 er et eierpunkt ([eier]), men står ikke i OWNER_ACTIONS")).toBe(true);
    expect(mentions(p, "Q-118 pkt 1 er et eierpunkt")).toBe(false);
    expect(mentions(p, "Q-118 pkt 3")).toBe(false);
  });

  it("en sitering teller bare i en rad med N- eller E-id (eieren ser bare de radene): enhetstester av siteringsleseren", () => {
    expect(citedOwnerPoints("| # | Punkt |\n|---|---|\n| 1 | **Ta Q-118 pkt 5** |\n").size).toBe(0);
    expect([...(citedOwnerPoints("| # | Punkt |\n|---|---|\n| N1 | **Ta Q-118 pkt 5 og 7** |\n").get("Q-118") ?? [])]).toEqual([5, 7]);
    const eTable = "| # | Punkt | Id | Anbefaling |\n|---|---|---|---|\n| 1 | **Velg** | E19 (ny) | Q-118 pkt 1 og 4 |\n";
    expect([...(citedOwnerPoints(eTable).get("Q-118") ?? [])]).toEqual([1, 4]);
    expect(citedOwnerPoints("Løs tekst: Q-118 pkt 5 står her.\n").size).toBe(0);
  });

  it("Q-114: et eierpunkt uten PCF-rad, og en statuscelle som ikke sier hvilke punkter som er eierens, felles", () => {
    const [k, seg] = need(ownerTagged("Q-114")[0], "et [eier]-punkt i Q-114");
    const broken = mapLine(env, "questions", "| Q-114 |", (l) => l.replace(seg.text, () => seg.text.replace(/PCF-/g, "PCX-")));
    expect(mentions(ownerPointProblems(broken), `Q-114 pkt ${k}: eierpunktet peker ikke på en PCF-rad`)).toBe(true);
    const noStatus = mapLine(env, "questions", "| Q-114 |", (l) => {
      const parts = l.split("|");
      parts[parts.length - 2] = " Åpen. ";
      return parts.join("|");
    });
    expect(mentions(ownerPointProblems(noStatus), "Q-114: statuscellen sier ikke hvilke punkter som er eierens")).toBe(true);
  });

  it("punktene i en rad som ikke er nummerert 1 til n (hull), og en rad uten merkede punkter, felles", () => {
    const qid = need(OWNER_POINT_ROWS.find((q) => pointsOf(q).length >= 3), "en Q-rad med minst tre punkter");
    const gap = mapLine(env, "questions", `| ${qid} |`, (l) => l.replace(/\(2\) \[/, "(12) ["));
    expect(mentions(ownerPointProblems(gap), `${qid}: punktene er nummerert`)).toBe(true);
    const unmarked = mapLine(env, "questions", `| ${qid} |`, (l) => l.replace(/\((\d{1,2})\) \[[^\]]+\]/g, "($1)"));
    expect(mentions(ownerPointProblems(unmarked), `${qid}: ingen punkter med merke`)).toBe(true);
  });

  it("en Q-rad som mangler helt felles", () => {
    const gone = mapLine(env, "questions", `| ${lastRow} |`, (l) => l.replace(lastRow, "Q-9999"));
    expect(mentions(ownerPointProblems(gone), `${lastRow} finnes ikke som rad i OPEN_QUESTIONS.md`)).toBe(true);
  });

  it("en ny Q-rad (fra Q-114) med eierpunkter som ikke står i listen over rader felles, og en rad uten D-497-merker gjør det ikke", () => {
    const fresh = `Q-${Math.max(...registerRows(env.docs.questions, "Q").map((r) => r.num)) + 1}`;
    const withOwnerPoints = withDoc(env, "questions", `${env.docs.questions}\n| ${fresh} | Nytt spørsmål (1) [eier] Velg noe. | Åpen. Eierens: pkt 1. |\n`);
    expect(mentions(ownerPointProblems(withOwnerPoints), `${fresh}: raden har [eier]- eller [lead-avgjort (D-497)]-punkter, men er ikke med i OWNER_POINT_ROWS`)).toBe(true);
    const plain = withDoc(env, "questions", `${env.docs.questions}\n| ${fresh} | Nytt spørsmål uten merkede punkter. | Åpen. |\n`);
    expect(ownerPointProblems(plain)).toEqual([]);
  });

  it("runbook-kryssreferansen: «Q-115 pkt 1» byttet med «Q-86 pkt 1», uten «enforce», og Q-115 pkt 1 som ikke handler om enforce, felles", () => {
    expect(runbook.includes("Q-115 pkt 1")).toBe(true);
    const swapped = runbook.split("Q-115 pkt 1").join("Q-86 pkt 1");
    expect(mentions(enforceReferenceProblems(env, swapped), "PGA-runbooken sier ikke lenger at tidspunktet for `enforce`")).toBe(true);
    const noEnforce = runbook.split("enforce").join("håndheving");
    expect(mentions(enforceReferenceProblems(env, noEnforce), "PGA-runbooken sier ikke lenger")).toBe(true);
    const p1 = need(pointsOf("Q-115").find(([k]) => k === 1), "punkt 1 i Q-115")[1];
    const head = p1.text.slice(0, 120);
    const q = mapLine(env, "questions", "| Q-115 |", (l) => l.replace(head, () => head.replace(/enforce/g, "håndheving")));
    expect(mentions(enforceReferenceProblems(q, runbook), "Q-115 pkt 1 handler ikke lenger om `enforce`")).toBe(true);
  });
});
