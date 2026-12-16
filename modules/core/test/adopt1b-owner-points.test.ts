import { describe, expect, it } from "vitest";
import { loadEnv, mapLine, need, pointList, pointSegments, registerRows, rowOf, splitCells, withDoc, type Env } from "./fixtures/adopt1b-doc-lib.ts";
import { OWNER_POINT_ROWS, OWNER_POINT_ROWS_FROM, citedOwnerPoints, enforceReferenceProblems, ownerPointProblems, statedOwnerPoints } from "./fixtures/adopt1b-registers-lib.ts";

/**
 * WP-ADOPT1b (DOCW7 F13 og F15): eieren ser bare OWNER_ACTIONS. Et punkt i Q-114, Q-115, Q-117 eller Q-118 som er merket `[eier]` (eierens eget valg), men ikke står i en OWNER_ACTIONS-rad med N- eller E-id,
 * blir aldri sett; og en Q-rad der merkene (`[eier]` mot `[lead-avgjort (D-497)]`) og statuscellen («Eierens: pkt …») sier to ulike ting er et eierpunkt som tilsynelatende er flyttet uten at noen valgte det.
 * Vakten er mekanisk: merkene mot statuscellen, hvert `[eier]`-punkt mot en OWNER_ACTIONS-rad som siterer «Q-nnn pkt n» (Q-114: mot en PCF-rad i PROGRAM_CONFLICTS), og runbook-kryssreferansen til Q-115 pkt 1.
 * En ny Q-rad (fra Q-114) med slike merker som ikke står i listen over rader (OWNER_POINT_ROWS) felles også, så en ny eierrad ikke kan slippe unna vakten; meldingen sier hva man gjør, og listen er ordnet, unik og låser bare de fire første
 * (en lovlig utvidelse gjør ikke testen rød). Når eieren har svart føres punktet `[besvart (D-nnn)]` (D-raden må finnes; punktet er ikke lenger eierens): ingen generell tilstandsmaskin.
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

  it("vakten ser siteringene (den er ikke vakuøs): OWNER_ACTIONS siterer punkter, og hvert [eier]-punkt i listen over rader står i en rad der", () => {
    expect([...cited.values()].reduce((n, set) => n + set.size, 0)).toBeGreaterThan(0);
    let owner = 0;
    for (const qid of OWNER_POINT_ROWS.filter((q) => q !== "Q-114")) {
      for (const [k] of ownerTagged(qid)) {
        owner += 1;
        expect(cited.get(qid)?.has(k), `${qid} pkt ${k}`).toBe(true);
      }
    }
    expect(owner).toBeGreaterThan(0);
  });

  it("listen over rader (OWNER_POINT_ROWS) er ordnet og unik, hver rad finnes i OPEN_QUESTIONS.md, og de fire D-497-radene står først: en ny Q-rad legges til SIST, en rad tas ikke ut uten en D-henvisning", () => {
    // Listen vokser når lead fører en ny Q-rad med eierpunkter (runbook §4 «Ny Q-rad»): testen låser de fire kjente, ikke hele listen, så en lovlig utvidelse ikke gjør den rød.
    expect(OWNER_POINT_ROWS.slice(0, 4)).toEqual(["Q-114", "Q-115", "Q-117", "Q-118"]);
    const nums = OWNER_POINT_ROWS.map((q) => Number(/^Q-(\d+)$/.exec(q)?.[1] ?? Number.NaN));
    expect(nums.every((n) => Number.isInteger(n)), "hver oppføring har formen Q-nnn").toBe(true);
    expect(nums.every((n, i) => i === 0 || n > nums[i - 1]!), `listen er stigende og uten duplikater: ${OWNER_POINT_ROWS.join(", ")}`).toBe(true);
    for (const qid of OWNER_POINT_ROWS) expect(rowOf(env.docs.questions, qid), `${qid} finnes som rad i OPEN_QUESTIONS.md`).not.toBeNull();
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

  it("en rad der ingen punkter er eierens (alle lead-avgjort eller besvart) sier det uten punkttall: «Eierens: ingen», «ingen er eierens», «Alle punkter er lead-avgjort»", () => {
    expect(statedOwnerPoints("Åpen. Eierens: ingen. Lead-avgjort under D-497: pkt 1 og 2.", [1, 2])).toEqual([]);
    expect(statedOwnerPoints("Åpen. Alle punkter er lead-avgjort under D-497; ingen er eierens.", [1, 2])).toEqual([]);
    expect(statedOwnerPoints("Åpen. Ingen av punktene er eierens (anbefalingen følges).", [1, 2])).toEqual([]);
    expect(statedOwnerPoints("Åpen. Alle punkter er lead-avgjort (D-497).", [1, 2])).toEqual([]);
    // Punktlisten vinner når raden har både (en rad med eierpunkter sier ikke «ingen»), og en rad uten noen oppgitt eierandel gir fortsatt null.
    expect(statedOwnerPoints("Åpen. Eierens: pkt 2. Ingen av de andre er eierens.", [1, 2])).toEqual([2]);
    expect(statedOwnerPoints("Åpen. Ingenting blokkerer.", [1, 2])).toBeNull();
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
      // En rad uten [eier]-punkt (bare lead-avgjorte) sier «ingen er eierens» i statuscellen; et punkt som vendes til [eier] skal felle i den raden også, så raden hoppes ikke over.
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

  it("to siteringer på rad leses hver for seg (fiksrunde 2, M-1): «(Q-118 pkt 13) (Q-119 pkt 1)» og «Q-118 pkt 13 og Q-119 pkt 1», og en lang punktliste kuttes ikke", () => {
    const table = (cell: string): string => `| # | Punkt |\n|---|---|\n| N1 | ${cell} |\n`;
    for (const cell of ["Se (Q-118 pkt 13) (Q-119 pkt 1).", "Ta Q-118 pkt 13 og Q-119 pkt 1.", "Q-118 pkt 13; Q-119 pkt 1", "Q-118 pkt 13, Q-119 pkt 1"]) {
      const c = citedOwnerPoints(table(cell));
      expect([...(c.get("Q-118") ?? [])], cell).toEqual([13]);
      expect([...(c.get("Q-119") ?? [])], cell).toEqual([1]);
    }
    // Punktlisten leses fortsatt hel (komma, «og», «til»), også når den er lengre enn de 40 tegnene den gamle leseren tok, og naboen rett etter leses.
    const long = citedOwnerPoints(table("Q-118 pkt 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15 og 16 og Q-119 pkt 2 til 4"));
    expect([...(long.get("Q-118") ?? [])]).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    expect([...(long.get("Q-119") ?? [])]).toEqual([2, 3, 4]);
    // Vakten selv: et eierpunkt som siteres rett etter en annen sitering er dekket (før: falsk rød «står ikke i OWNER_ACTIONS»), og et punkt som ikke siteres felles fortsatt.
    const questions = "| Q-118 | Syntetisk (1) [eier] a (2) [eier] b | Åpen. Eierens: pkt 1 og 2. |\n| Q-117 | Syntetisk (1) [eier] c | Åpen. Eierens: pkt 1. |";
    const adjacent = withDoc(withDoc(env, "questions", questions), "owner", table("Ta (Q-118 pkt 1) (Q-117 pkt 1)."));
    const p = ownerPointProblems(adjacent);
    expect(mentions(p, "Q-117 pkt 1 er et eierpunkt")).toBe(false);
    expect(mentions(p, "Q-118 pkt 1 er et eierpunkt")).toBe(false);
    expect(mentions(p, "Q-118 pkt 2 er et eierpunkt ([eier]), men står ikke i OWNER_ACTIONS")).toBe(true);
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

  it("en ny Q-rad (fra Q-114) med eierpunkter ELLER bare lead-avgjorte punkter som ikke står i listen over rader felles, og meldingen sier hva man gjør; en rad uten D-497-merker gjør det ikke", () => {
    const fresh = `Q-${Math.max(...registerRows(env.docs.questions, "Q").map((r) => r.num)) + 1}`;
    const append = (row: string): Env => withDoc(env, "questions", `${env.docs.questions}\n${row}\n`);
    const withOwnerPoints = append(`| ${fresh} | Nytt spørsmål (1) [eier] Velg noe. | Åpen. Eierens: pkt 1. |`);
    const p = ownerPointProblems(withOwnerPoints);
    expect(mentions(p, `${fresh}: raden har [eier]- eller [lead-avgjort (D-497)]-punkter, men er ikke med i OWNER_POINT_ROWS`)).toBe(true);
    // Meldingen sier hva man gjør (S10/S12): hvilken id, hvilken liste og hvilken fil (runbook §4 «Ny Q-rad»).
    expect(mentions(p, `Legg «${fresh}» SIST i OWNER_POINT_ROWS i modules/core/test/fixtures/adopt1b-registers-lib.ts`)).toBe(true);
    const leadOnly = ownerPointProblems(append(`| ${fresh} | Nytt spørsmål (1) [lead-avgjort (D-497)] Anbefalingen følges. | Åpen. Alle punkter er lead-avgjort under D-497; ingen er eierens. |`));
    expect(mentions(leadOnly, `${fresh}: raden har [eier]- eller [lead-avgjort (D-497)]-punkter, men er ikke med i OWNER_POINT_ROWS`)).toBe(true);
    const plain = append(`| ${fresh} | Nytt spørsmål uten merkede punkter. | Åpen. |`);
    expect(ownerPointProblems(plain)).toEqual([]);
  });

  it("en rad med bare lead-avgjorte punkter er lov i listen når statuscellen sier at ingen er eierens (uansett ordlyd), og feller når den sier noe annet", () => {
    const pointsOnly = "Syntetisk (1) [lead-avgjort (D-497)] a (2) [lead-avgjort (D-497)] b";
    const only = (status: string): string[] => ownerPointProblems(mapLine(env, "questions", "| Q-118 |", () => `| Q-118 | ${pointsOnly} | ${status} |`)).filter((x) => x.startsWith("Q-118"));
    for (const status of ["Åpen. Eierens: ingen.", "Åpen. Alle punkter er lead-avgjort under D-497; ingen er eierens.", "Åpen. Ingen av punktene er eierens.", "Åpen. Alle punkter er lead-avgjort (D-497)."]) {
      expect(only(status), status).toEqual([]);
    }
    // Statuscellen sier at et punkt er eierens, men ingen er merket [eier]: felles, og meldingen sier «ingen» (ikke en tom liste).
    expect(mentions(only("Åpen. Eierens: pkt 1."), "Q-118: statuscellen sier at eierens punkter er «1», men merkene [eier] står på «ingen»")).toBe(true);
    // Statuscellen sier ingenting om eierens punkter: felles.
    expect(mentions(only("Åpen."), "Q-118: statuscellen sier ikke hvilke punkter som er eierens")).toBe(true);
  });

  it("besvart (M3): [besvart (D-nnn)] på et punkt er lov når D-raden finnes og statuscellen ikke lenger sier at punktet er eierens; uten D-henvisning, med en D-rad som ikke finnes, eller fortsatt oppført som eierens, felles", () => {
    const dRow = need(registerRows(env.docs.decisions, "D").pop(), "en D-rad");
    const d = dRow.id;
    const synth = (points: string, status: string): string[] => ownerPointProblems(mapLine(env, "questions", "| Q-118 |", () => `| Q-118 | Syntetisk ${points} | ${status} |`)).filter((x) => x.startsWith("Q-118"));
    const lead = "(2) [lead-avgjort (D-497)] b";
    // Grønt: besvart punkt står ikke i OWNER_ACTIONS og ikke som eierens (begge navneformer).
    expect(synth(`(1) [besvart (${d})] a ${lead}`, "Åpen. Eierens: ingen."), "besvart (D-nnn)").toEqual([]);
    expect(synth(`(1) [besvart av eieren (${d})] a ${lead}`, "Åpen. Eierens: ingen."), "besvart av eieren (D-nnn)").toEqual([]);
    // Et eierpunkt som venter ved siden av et besvart punkt: bare det som venter må stå i OWNER_ACTIONS og i statuscellen.
    expect(mentions(synth(`(1) [besvart (${d})] a (2) [eier] b`, "Åpen. Eierens: pkt 2."), "Q-118 pkt 2 er et eierpunkt ([eier]), men står ikke i OWNER_ACTIONS")).toBe(true);
    expect(mentions(synth(`(1) [besvart (${d})] a (2) [eier] b`, "Åpen. Eierens: pkt 2."), "Q-118 pkt 1")).toBe(false);
    // Rødt: uten D-henvisning, med en D-rad som ikke finnes, og fortsatt oppført som eierens.
    expect(mentions(synth(`(1) [besvart] a ${lead}`, "Åpen. Eierens: ingen."), "Q-118 pkt 1: merket «[besvart]» mangler D-henvisningen. Skriv «[besvart (D-nnn)]»")).toBe(true);
    expect(mentions(synth(`(1) [besvart (D-99999)] a ${lead}`, "Åpen. Eierens: ingen."), "Q-118 pkt 1: merket «[besvart (D-99999)]» peker på D-99999, som ikke finnes som rad")).toBe(true);
    const stale = synth(`(1) [besvart (${d})] a ${lead}`, "Åpen. Eierens: pkt 1.");
    expect(mentions(stale, "Q-118: statuscellen sier at eierens punkter er «1», men merkene [eier] står på «ingen»")).toBe(true);
    expect(mentions(stale, "Pkt 1 er besvart (merket [besvart (D-nnn)]) og skal ikke stå som eierens i statuscellen")).toBe(true);
  });

  it("besvart (M3) på en rad med statuscellen «Eierens: pkt ….»: det første [eier]-punktet besvart og tatt ut av statuscellen er grønt; uten at statuscellen følger med er det rødt (syntetisk rad alltid, en virkelig rad når en har formen)", () => {
    const d = need(registerRows(env.docs.decisions, "D").pop(), "en D-rad").id;
    const fmt = (ns: number[]): string => (ns.length <= 1 ? ns.join("") : `${ns.slice(0, -1).join(", ")} og ${ns[ns.length - 1]}`);
    /** Formen selvtesten skriver om. `statedOwnerPoints` godtar også «Alle punkter er eierens» og «pkt n er eierens»; en rad med en av dem kan ikke skrives om her, og velges derfor ikke. */
    const STATUS_LIST = /Eierens: pkt ([^.]*)\./;
    const statusCellOf = (base: Env, qid: string): string => {
      const cells = splitCells(need(rowOf(base.docs.questions, qid), `raden ${qid}`));
      return cells[cells.length - 1] ?? "";
    };
    const answerFirstOwnerPoint = (base: Env, qid: string): void => {
      const owner = [...pointSegments(need(rowOf(base.docs.questions, qid), `raden ${qid}`))].filter(([, s]) => /^eier\b/.test(s.tag));
      const k = need(owner[0], `et [eier]-punkt i ${qid}`)[0];
      const answeredTag = retag(base, qid, k, `besvart (${d})`);
      const fixedStatus = mapLine(answeredTag, "questions", `| ${qid} |`, (l) => l.replace(STATUS_LIST, (_all, list: string) => `Eierens: pkt ${fmt(pointList(list).filter((x) => x !== k))}.`));
      expect(ownerPointProblems(fixedStatus), `${qid} pkt ${k} besvart (${d})`).toEqual([]);
      const p = ownerPointProblems(answeredTag);
      expect(mentions(p, `${qid}: statuscellen sier at eierens punkter er`), qid).toBe(true);
      expect(mentions(p, `Pkt ${k} er besvart`), qid).toBe(true);
    };
    // Syntetisk rad, ALLTID: logikken testes uansett hva registeret inneholder. To lovlige tilstander ga før en falsk rød her (fiksrunde 2, L-1): ingen rad utenom Q-114 med to [eier]-punkter igjen
    // (eieren har svart), og en rad der statuscellen har en av de andre formene. Den siste raden i listen får to eierpunkter og formen «Eierens: pkt ….», og punktene siteres i en egen N-rad.
    const synthetic = withDoc(
      mapLine(env, "questions", `| ${lastRow} |`, () => `| ${lastRow} | Syntetisk (1) [eier] a (2) [eier] b (3) [lead-avgjort (D-497)] c | Åpen. Eierens: pkt 1 og 2. |`),
      "owner",
      `${env.docs.owner}\n\n| # | Punkt |\n|---|---|\n| N9999 | Syntetisk: ${lastRow} pkt 1 og 2 |\n`
    );
    expect(ownerPointProblems(synthetic)).toEqual([]);
    answerFirstOwnerPoint(synthetic, lastRow);
    // En virkelig rad i tillegg, når registeret har en rad (ikke Q-114) med minst to [eier]-punkter OG formen «Eierens: pkt ….». Finnes ingen, er det en lovlig tilstand, og den syntetiske raden over bærer testen.
    const real = [...OWNER_POINT_ROWS].reverse().find((q) => q !== "Q-114" && ownerTagged(q).length >= 2 && STATUS_LIST.test(statusCellOf(env, q)));
    if (real !== undefined) answerFirstOwnerPoint(env, real);
    // De to tilstandene som før ga falsk rød velger nå ingen virkelig rad (ingen kast, ingen omskriving som ikke treffer).
    const pick = (base: Env): string | undefined =>
      [...OWNER_POINT_ROWS].reverse().find((q) => q !== "Q-114" && [...pointSegments(need(rowOf(base.docs.questions, q), `raden ${q}`))].filter(([, s]) => /^eier\b/.test(s.tag)).length >= 2 && STATUS_LIST.test(statusCellOf(base, q)));
    const otherForm = OWNER_POINT_ROWS.filter((q) => q !== "Q-114").reduce((b, q) => mapLine(b, "questions", `| ${q} |`, () => `| ${q} | Syntetisk (1) [eier] a (2) [eier] b | Åpen. Alle punkter er eierens. |`), env);
    expect(pick(otherForm)).toBeUndefined();
    const fewLeft = OWNER_POINT_ROWS.filter((q) => q !== "Q-114").reduce((b, q) => mapLine(b, "questions", `| ${q} |`, () => `| ${q} | Syntetisk (1) [eier] a (2) [besvart (${d})] b | Åpen. Eierens: pkt 1. |`), env);
    expect(pick(fewLeft)).toBeUndefined();
    expect(pick(synthetic)).toBe(lastRow);
  });

  it("mapLine kaster når linjen ikke ble endret (fiksrunde 2, L-1): en selvtest som ikke endret noe er vakuøs", () => {
    expect(() => mapLine(env, "questions", `| ${lastRow} |`, (l) => l)).toThrow(/ga ingen forskjell/);
    expect(() => mapLine(env, "questions", `| ${lastRow} |`, (l) => l.replace("finnes-ikke-i-raden-xyz", "x"))).toThrow(/ga ingen forskjell/);
    expect(() => mapLine(env, "questions", "| Q-99999 |", (l) => `${l} x`)).toThrow(/0 linjer begynner med/);
    expect(mapLine(env, "questions", `| ${lastRow} |`, (l) => `${l} x`).docs.questions).not.toBe(env.docs.questions);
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
