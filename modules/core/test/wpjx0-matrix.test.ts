import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PINNED_COUNTS as REPORT_PINNED_COUNTS } from "../../../ops/acceptance/jx-matrix-report.mjs";
import {
  INVISIBLE_RE, KNOWN_WPS, MAX_LABEL_COMMAS, MAX_LABEL_WORDS, PHASES, PINNED_COUNTS, PINNED_TOTAL, ROOT, STATUSES, allRows, expectedIds, honestyViolations, jxBaseViolations, loadMatrix, ownerViolations, pinViolations, planMarkerProblems, privacyViolations,
  readJsonFile, realEnv, rowShapeProblems, stalenessViolations, structureViolations,
  type Env, type Matrix, type Row, type Status
} from "./fixtures/wpjx0-matrix-lib.ts";

/**
 * WP-JX0 (HF5 JX-0, K1/K3): kravmatrisen `config/continuity/jx-matrix/<fase>.json` (11 filer, 102 krav) er data som kan kontrolleres mot repoet; eierskapet er dermed avklart før en JX-pakke begynner.
 * Seks vakter (a-f), hver med en selvtest som feller en bevisst ødelagt matrise (en vakt som aldri feller noe er vakuøs, jf. d398-vacuous-test-guard):
 *   (a) de 102 ID-ene og tallene per fase er PINNET; (b) ærlighet (evidens-stier, teststi, importør for BUILT_WIRED, ordet VERIFIED forbudt); (c) eier-komponent finnes i indeksen, og jx.* avhenger av sin basis;
 *   (d) wp/porter/NTB-regel/eksterne steg; (e) personvern (repoet er offentlig); (f) foreldelse: en pakke som bygger noe en rad kaller «mangler» feller testen til raden er oppdatert i SAMME PR.
 * Alt er DORMANT: ingen kjøretidskode leser matrisen, og ingenting her er verifisert mot NAS.
 */
const SINGLE_OWNER = join(ROOT, "config/continuity/single-owner.json");
interface SingleOwnerShape {
  jx_bases: Record<string, string[]>;
  prohibitions: Array<{ id: string }>;
}
let singleOwnerError: string | null = null;
const readSingleOwner = (): SingleOwnerShape => {
  try {
    return readJsonFile(SINGLE_OWNER) as SingleOwnerShape;
  } catch (e) {
    singleOwnerError = (e as Error).message;
    return { jx_bases: {}, prohibitions: [] };
  }
};

const env = realEnv();
const loaded = loadMatrix();
const so = readSingleOwner();
const prohibitionIds = so.prohibitions.map((p) => p.id);

describe("(a) matrisen: pinnet sett av 102 ID-er og tall per fase (virkelige data)", () => {
  it("11 filer, ingen formfeil (strengt skjema: ukjent eller manglende felt feller), pinnet antall per fase", () => {
    expect(loaded.problems).toEqual([]);
    expect(Object.keys(loaded.matrix).sort()).toEqual([...PHASES].sort());
    expect(pinViolations(loaded.matrix)).toEqual([]);
    expect(allRows(loaded.matrix)).toHaveLength(PINNED_TOTAL);
    expect(Object.values(PINNED_COUNTS).reduce((a, b) => a + b, 0)).toBe(PINNED_TOTAL);
  });

  it("rapport-kommandoen pinner nøyaktig de samme tallene som vakten: to kopier av det pinnede antallet kan ikke drive fra hverandre", () => {
    expect(REPORT_PINNED_COUNTS).toEqual(PINNED_COUNTS);
    expect(Object.keys(REPORT_PINNED_COUNTS)).toEqual([...PHASES]);
  });

  it("config/continuity/single-owner.json finnes og er lesbar (jx_bases og prohibitions leses derfra)", () => {
    expect(singleOwnerError).toBeNull();
    expect(Object.keys(so.jx_bases).length).toBeGreaterThan(0);
    expect(prohibitionIds).toEqual(["NTB-01", "NTB-02", "NTB-03", "NTB-04", "NTB-05"]);
  });

  it("positiv kontroll: miljøet leser det virkelige repoet (en feil rot ville gjort alle vaktene vakuøse)", () => {
    expect(env.components.size).toBeGreaterThanOrEqual(76);
    expect(env.gateIds.size).toBe(23);
    expect(env.sources().length).toBeGreaterThan(800);
    expect(env.exists("config/program/manifest.json")).toBe(true);
    expect(env.exists("config/program/finnes-ikke.json")).toBe(false);
    expect(env.hasOutsideImporter("modules/tasks/src/worker.ts")).toBe(true);
    expect(env.hasOutsideImporter("modules/finnes-ikke/src/x.ts")).toBe(false);
  });
});

describe("(b-f) vaktene mot de virkelige dataene", () => {
  const rows = allRows(loaded.matrix);
  // Hver test krever først at det finnes noe å sjekke: en tom matrise skal aldri gi en grønn vakt.
  const nonEmpty = (): Row[] => {
    expect(rows).toHaveLength(PINNED_TOTAL);
    return rows;
  };
  it("(b) ærlighet: evidens-stier finnes, PARTIAL/BUILT_* har teststi, BUILT_WIRED har importør, ingen «VERIFIED»", () => {
    expect(honestyViolations(nonEmpty(), env)).toEqual([]);
  });
  it("(c) eier-komponenten finnes i indeksen (JSON lest direkte), og hver jx.*-skjerv avhenger av sin basis (JX utvider)", () => {
    expect(ownerViolations(nonEmpty(), env)).toEqual([]);
    expect([...env.components.keys()].filter((id) => id.startsWith("jx.")).length).toBeGreaterThanOrEqual(5);
    expect(jxBaseViolations(env.components, so.jx_bases)).toEqual([]);
  });
  it("(d) wp finnes i den kjente WP-lista, GATED_BY_PLAN/EXTERNAL har porter eller eksterne steg, NOT_TO_BUILD peker på en NTB-regel", () => {
    expect(structureViolations(nonEmpty(), env, prohibitionIds)).toEqual([]);
    for (const r of rows) if (r.status === "NOT_TO_BUILD") expect(prohibitionIds, r.id).toContain(r.id);
  });
  it("(e) personvern: ingen navn, adresser, kontoer, e-post/telefon, kontrolltegn eller hemmeligheter (repoet er offentlig)", () => {
    expect(privacyViolations(nonEmpty())).toEqual([]);
  });
  it("(f) foreldelse: ingen absence_term finnes i kildefilene (en pakke som bygger det en rad kaller «mangler» må oppdatere raden i samme PR)", () => {
    expect(stalenessViolations(nonEmpty(), env)).toEqual([]);
  });
  it("vaktene har noe å sjekke: alle syv statuser er i bruk, og det finnes evidens-stier, absence_terms, porter og eksterne steg å kontrollere", () => {
    nonEmpty();
    expect(new Set(rows.map((r) => r.status))).toEqual(new Set(STATUSES));
    expect(rows.reduce((n, r) => n + r.evidence.length, 0)).toBeGreaterThanOrEqual(150);
    expect(rows.reduce((n, r) => n + r.absence_terms.length, 0)).toBeGreaterThanOrEqual(40);
    expect(rows.reduce((n, r) => n + r.gates.length, 0)).toBeGreaterThanOrEqual(30);
    expect(rows.reduce((n, r) => n + r.external_steps.length, 0)).toBeGreaterThanOrEqual(15);
  });
  it("hver rad er en av de syv statusene, og statistikken er konsistent med radene (ingen rad uten eierkomponent eller eier-hull)", () => {
    for (const r of rows) {
      expect(STATUSES, r.id).toContain(r.status);
      expect(r.owner_component !== null || r.owner_gap !== null, r.id).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Selvtest: en SYNTETISK, gyldig matrise (med et falskt miljø) skal gi null funn; hver mutasjon under skal felle nøyaktig den vakten den er laget for.
const FILES = new Set(["modules/m/src/a.ts", "modules/m/test/a.test.ts", "modules/m/package.json"]);
function syntheticEnv(over: Partial<Env> = {}): Env {
  return {
    root: "/syntetisk",
    exists: (p) => FILES.has(p),
    components: new Map([["core.x", []], ["jx.y", ["core.x"]], ["jx.z", ["core.x"]]]),
    gateIds: new Set(["G01", "G02", "ORL1"]),
    sources: () => [{ path: "modules/m/src/a.ts", text: "export const present_symbol_one = 1;\n// present_symbol_two\n" }],
    hasOutsideImporter: (p) => p === "modules/m/src/a.ts",
    ...over
  };
}

const STATUS_CYCLE: Status[] = ["BUILT_WIRED", "BUILT_DORMANT", "PARTIAL", "NOT_BUILT", "EXTERNAL", "GATED_BY_PLAN"];
function syntheticRow(id: string, i: number): Row {
  const base: Row = { id, label_no: `Syntetisk krav ${id} for vaktenes selvtest`, plan_ref: "JX-3, D-JX-04", status: "BUILT_DORMANT", owner_component: "core.x", owner_gap: null, evidence: [], absence_terms: [], wp: null, gates: [], flags: [], external_steps: [], pc_refs: [] };
  if (id.startsWith("NTB-")) return { ...base, plan_ref: "§0, D-JX-02", status: "NOT_TO_BUILD" };
  const status = STATUS_CYCLE[i % STATUS_CYCLE.length] as Status;
  const evidence = ["modules/m/src/a.ts", "modules/m/test/a.test.ts"];
  switch (status) {
    case "BUILT_WIRED":
    case "BUILT_DORMANT": return { ...base, status, evidence };
    case "PARTIAL": return { ...base, status, evidence, wp: "WP-JX3a" };
    case "NOT_BUILT": return { ...base, status, absence_terms: ["absent_symbol_one"], wp: "WP-JX3a" };
    case "EXTERNAL": return { ...base, status, gates: ["G01"], external_steps: ["eieren kjører målingen på NAS"] };
    default: return { ...base, status, absence_terms: ["absent_symbol_two"], gates: ["G02"] };
  }
}
function syntheticMatrix(): Matrix {
  const m: Matrix = {};
  for (const p of PHASES) m[p] = { schema_version: "1.0.0", phase: p, rows: expectedIds(p).map((id, i) => syntheticRow(id, i)) };
  return m;
}
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const rowOf = (m: Matrix, id: string): Row => {
  const r = allRows(m).find((x) => x.id === id);
  if (r === undefined) throw new Error(`syntetisk rad ${id} finnes ikke`);
  return r;
};
const synthRowsWith = (id: string, patch: Partial<Row>): Row[] => {
  const m = clone(syntheticMatrix());
  Object.assign(rowOf(m, id), patch);
  return allRows(m);
};
const PROHIBITIONS = ["NTB-01", "NTB-02", "NTB-03", "NTB-04", "NTB-05"];
const anyOf = (xs: string[], needle: string): boolean => xs.some((x) => x.includes(needle));
// en rad av hver status i den syntetiske matrisen
const ID_OF: Record<Status, string> = { BUILT_WIRED: "JX0-01", BUILT_DORMANT: "JX0-02", PARTIAL: "JX0-03", NOT_BUILT: "JX0-04", EXTERNAL: "JX0-05", GATED_BY_PLAN: "JX0-06", NOT_TO_BUILD: "NTB-01" };

describe("selvtest: den syntetiske basismatrisen er gyldig (positiv kontroll for alle vaktene)", () => {
  const m = syntheticMatrix();
  const rows = allRows(m);
  it("ingen vakt feller basismatrisen, og den dekker alle syv statusene", () => {
    expect(pinViolations(m)).toEqual([]);
    expect(rows.flatMap((r) => rowShapeProblems(r, r.id))).toEqual([]);
    expect(honestyViolations(rows, syntheticEnv())).toEqual([]);
    expect(ownerViolations(rows, syntheticEnv())).toEqual([]);
    expect(structureViolations(rows, syntheticEnv(), PROHIBITIONS)).toEqual([]);
    expect(privacyViolations(rows)).toEqual([]);
    expect(stalenessViolations(rows, syntheticEnv())).toEqual([]);
    expect(new Set(rows.map((r) => r.status))).toEqual(new Set(STATUSES));
    for (const s of STATUSES) expect(rowOf(m, ID_OF[s]).status).toBe(s);
  });
});

describe("selvtest (a): pinning feller fjernet, dublett og ukjent rad, feil antall og feil fase", () => {
  it("en fjernet rad, en dublett rad og en ukjent rad feller hver sin melding", () => {
    const removed = clone(syntheticMatrix());
    (removed["JX3"] as { rows: Row[] }).rows.splice(3, 1);
    const v1 = pinViolations(removed);
    expect(anyOf(v1, "JX3-04 er fjernet")).toBe(true);
    expect(anyOf(v1, "10 rader, pinnet antall er 11")).toBe(true);
    expect(anyOf(v1, "totalt 101")).toBe(true);
    const dup = clone(syntheticMatrix());
    (dup["JX3"] as { rows: Row[] }).rows.push({ ...rowOf(dup, "JX3-01") });
    expect(anyOf(pinViolations(dup), "dublett rad JX3-01")).toBe(true);
    const unknown = clone(syntheticMatrix());
    (unknown["JX3"] as { rows: Row[] }).rows.push({ ...rowOf(unknown, "JX3-01"), id: "JX3-12" });
    expect(anyOf(pinViolations(unknown), "ukjent rad JX3-12")).toBe(true);
  });
  it("manglende fil, feil phase-felt, usortert og ekstra fase feller", () => {
    const noFile = clone(syntheticMatrix());
    delete noFile["JX8"];
    expect(anyOf(pinViolations(noFile), "fase JX8: filen mangler")).toBe(true);
    const wrongPhase = clone(syntheticMatrix());
    (wrongPhase["JX2"] as { phase: string }).phase = "JX9";
    expect(anyOf(pinViolations(wrongPhase), "phase")).toBe(true);
    const unsorted = clone(syntheticMatrix());
    (unsorted["JX2"] as { rows: Row[] }).rows.reverse();
    expect(anyOf(pinViolations(unsorted), "ikke sortert")).toBe(true);
    const extra = clone(syntheticMatrix());
    extra["JX9"] = { schema_version: "1.0.0", phase: "JX9", rows: [] };
    expect(anyOf(pinViolations(extra), "ukjent fase JX9")).toBe(true);
  });
  it("pinnet tabell: de 11 fasene summerer til 102 og ID-ene genereres fra tallene", () => {
    expect(expectedIds("G")).toEqual(["G-01", "G-02", "G-03", "G-04", "G-05"]);
    expect(expectedIds("JX5")).toHaveLength(15);
    expect(expectedIds("JX5").at(-1)).toBe("JX5-15");
    expect(expectedIds("NTB").at(0)).toBe("NTB-01");
  });
});

describe("selvtest: strengt skjema (ukjent felt, manglende felt, formfeil)", () => {
  const good = syntheticRow("JX3-04", 3) as unknown as Record<string, unknown>;
  it("en gyldig rad gir ingen formfeil; ukjent og manglende felt feller", () => {
    expect(rowShapeProblems(good, "r")).toEqual([]);
    expect(anyOf(rowShapeProblems({ ...good, ekstra: 1 }, "r"), "ukjent felt «ekstra»")).toBe(true);
    const { wp: _wp, ...without } = good;
    void _wp;
    expect(anyOf(rowShapeProblems(without, "r"), "mangler felt «wp»")).toBe(true);
    expect(anyOf(rowShapeProblems("tekst", "r"), "ikke et objekt")).toBe(true);
  });
  it("feil id, for lang etikett, sidetall i plan_ref, ukjent status og dobbelt eier feller", () => {
    expect(anyOf(rowShapeProblems({ ...good, id: "JX9-01" }, "r"), "ugyldig krav-ID")).toBe(true);
    expect(anyOf(rowShapeProblems({ ...good, label_no: "x".repeat(91) }, "r"), "label_no")).toBe(true);
    expect(anyOf(rowShapeProblems({ ...good, label_no: "kort" }, "r"), "label_no")).toBe(true);
    expect(anyOf(rowShapeProblems({ ...good, plan_ref: "JX-3 s.8" }, "r"), "ingen sidetall")).toBe(true);
    expect(anyOf(rowShapeProblems({ ...good, status: "VERIFIED_OK" }, "r"), "ukjent status")).toBe(true);
    expect(anyOf(rowShapeProblems({ ...good, owner_gap: "ingen eier finnes for dette kravet ennå" }, "r"), "nøyaktig én")).toBe(true);
    expect(anyOf(rowShapeProblems({ ...good, owner_component: null }, "r"), "nøyaktig én")).toBe(true);
    expect(anyOf(rowShapeProblems({ ...good, evidence: ["/etc/passwd"] }, "r"), "repo-stier")).toBe(true);
    expect(anyOf(rowShapeProblems({ ...good, evidence: ["a/../b"] }, "r"), "repo-stier")).toBe(true);
    expect(anyOf(rowShapeProblems({ ...good, absence_terms: ["a", "b"] }, "r"), "identifikatorer")).toBe(true);
    expect(anyOf(rowShapeProblems({ ...good, absence_terms: ["samme_term", "samme_term"] }, "r"), "duplikater")).toBe(true);
    expect(anyOf(rowShapeProblems({ ...good, flags: ["lowercase_flag"] }, "r"), "JARVIS_")).toBe(true);
    expect(anyOf(rowShapeProblems({ ...good, gates: ["G99"] }, "r"), "port-ID")).toBe(true);
    expect(anyOf(rowShapeProblems({ ...good, pc_refs: ["PC-10"] }, "r"), "PC-")).toBe(true);
    expect(anyOf(rowShapeProblems({ ...good, evidence: Array.from({ length: 9 }, (_, i) => `a/b${i}.ts`) }, "r"), "høyst 8")).toBe(true);
  });
});

describe("selvtest (b): ærlighet", () => {
  const e = syntheticEnv();
  it("evidens-sti som ikke finnes feller (uansett status)", () => {
    expect(anyOf(honestyViolations(synthRowsWith(ID_OF.BUILT_DORMANT, { evidence: ["modules/m/test/a.test.ts", "modules/m/src/finnes-ikke.ts"] }), e), "evidens-stien finnes ikke")).toBe(true);
    expect(anyOf(honestyViolations(synthRowsWith(ID_OF.NOT_BUILT, { evidence: ["modules/m/src/finnes-ikke.ts"] }), e), "evidens-stien finnes ikke")).toBe(true);
  });
  it("PARTIAL og BUILT_* uten evidens eller uten teststi feller", () => {
    expect(anyOf(honestyViolations(synthRowsWith(ID_OF.PARTIAL, { evidence: [] }), e), "krever evidens-stier")).toBe(true);
    expect(anyOf(honestyViolations(synthRowsWith(ID_OF.PARTIAL, { evidence: ["modules/m/src/a.ts"] }), e), "krever en eksisterende teststi")).toBe(true);
    expect(anyOf(honestyViolations(synthRowsWith(ID_OF.BUILT_DORMANT, { evidence: ["modules/m/src/a.ts"] }), e), "krever en eksisterende teststi")).toBe(true);
    expect(anyOf(honestyViolations(synthRowsWith(ID_OF.BUILT_WIRED, { evidence: ["modules/m/src/a.ts"] }), e), "krever en eksisterende teststi")).toBe(true);
  });
  it("BUILT_WIRED uten importør utenfor modulen feller", () => {
    const rows = allRows(syntheticMatrix());
    expect(anyOf(honestyViolations(rows, syntheticEnv({ hasOutsideImporter: () => false })), "BUILT_WIRED krever en importør")).toBe(true);
    expect(anyOf(honestyViolations(synthRowsWith(ID_OF.BUILT_WIRED, { evidence: ["modules/m/test/a.test.ts"] }), e), "importør")).toBe(true);
  });
  it("ordet VERIFIED er forbudt i alle felt", () => {
    for (const patch of [{ label_no: "Syntetisk krav som står som VERIFIED nå" }, { external_steps: ["kjør og meld VERIFIED etterpå"] }, { owner_gap: "VERIFIED mangler eier ennå" }] as Array<Partial<Row>>) {
      expect(anyOf(honestyViolations(synthRowsWith(ID_OF.EXTERNAL, patch), e), "VERIFIED er forbudt")).toBe(true);
    }
  });
  it("absence_terms: forbudt på BUILT_*, påkrevd (1-4) på NOT_BUILT og GATED_BY_PLAN", () => {
    expect(anyOf(honestyViolations(synthRowsWith(ID_OF.BUILT_DORMANT, { absence_terms: ["absent_symbol_one"] }), e), "kan ikke ha absence_terms")).toBe(true);
    expect(anyOf(honestyViolations(synthRowsWith(ID_OF.NOT_BUILT, { absence_terms: [] }), e), "krever 1-4 absence_terms")).toBe(true);
    expect(anyOf(honestyViolations(synthRowsWith(ID_OF.GATED_BY_PLAN, { absence_terms: [] }), e), "krever 1-4 absence_terms")).toBe(true);
    expect(honestyViolations(synthRowsWith(ID_OF.PARTIAL, { absence_terms: ["absent_symbol_one"] }), e)).toEqual([]);
  });
});

describe("selvtest (c): eier-komponent og jx.*-basis", () => {
  const e = syntheticEnv();
  it("en eier-komponent som ikke finnes i indeksen feller; null med owner_gap er lov", () => {
    expect(anyOf(ownerViolations(synthRowsWith("JX3-01", { owner_component: "core.finnes-ikke" }), e), "finnes ikke i config/program/components")).toBe(true);
    expect(ownerViolations(synthRowsWith("JX3-01", { owner_component: null, owner_gap: "ingen skjerv eier dette ennå" }), e)).toEqual([]);
  });
  it("en jx.*-skjerv uten basis i jx_bases, uten avhengighet til basisen, eller en basis-oppføring for ukjent skjerv feller", () => {
    const comps = new Map([["jx.y", ["core.x"]], ["jx.z", []], ["core.x", []]]);
    expect(jxBaseViolations(comps, { "jx.y": ["core.x"], "jx.z": ["core.x"] }).join("|")).toContain("jx.z: avhenger ikke av basis core.x");
    expect(anyOf(jxBaseViolations(comps, { "jx.y": ["core.x"] }), "jx.z: mangler basis")).toBe(true);
    expect(anyOf(jxBaseViolations(comps, { "jx.y": ["core.x"], "jx.z": ["core.x"], "jx.spøkelse": ["core.x"] }), "jx.spøkelse, som ikke finnes")).toBe(true);
    expect(jxBaseViolations(new Map([["jx.y", ["core.x"]], ["core.x", []]]), { "jx.y": ["core.x"] })).toEqual([]);
  });
});

describe("selvtest (d): wp, porter, NTB-regel og eksterne steg", () => {
  const e = syntheticEnv();
  it("NOT_BUILT og PARTIAL uten wp, og et ukjent wp, feller", () => {
    expect(anyOf(structureViolations(synthRowsWith(ID_OF.NOT_BUILT, { wp: null }), e, PROHIBITIONS), "krever wp")).toBe(true);
    expect(anyOf(structureViolations(synthRowsWith(ID_OF.PARTIAL, { wp: null }), e, PROHIBITIONS), "krever wp")).toBe(true);
    expect(anyOf(structureViolations(synthRowsWith(ID_OF.PARTIAL, { wp: "WP-JX9z" }), e, PROHIBITIONS), "kjente WP-lista")).toBe(true);
    expect(KNOWN_WPS).toHaveLength(18);
  });
  it("GATED_BY_PLAN og EXTERNAL uten porter og eksterne steg feller; ukjent port feller; HF1-DoD-punkt er lov", () => {
    expect(anyOf(structureViolations(synthRowsWith(ID_OF.GATED_BY_PLAN, { gates: [], external_steps: [] }), e, PROHIBITIONS), "krever gates eller external_steps")).toBe(true);
    expect(anyOf(structureViolations(synthRowsWith(ID_OF.EXTERNAL, { gates: [], external_steps: [] }), e, PROHIBITIONS), "krever gates eller external_steps")).toBe(true);
    expect(structureViolations(synthRowsWith(ID_OF.EXTERNAL, { gates: [], external_steps: ["eieren gjør dette selv"] }), e, PROHIBITIONS)).toEqual([]);
    expect(anyOf(structureViolations(synthRowsWith(ID_OF.EXTERNAL, { gates: ["G17"] }), e, PROHIBITIONS), "porten G17 finnes ikke")).toBe(true);
    expect(structureViolations(synthRowsWith(ID_OF.EXTERNAL, { gates: ["HF1-DOD-14"] }), e, PROHIBITIONS)).toEqual([]);
  });
  it("NOT_TO_BUILD hører til NTB-radene og peker på en NTB-regel", () => {
    expect(anyOf(structureViolations(synthRowsWith("JX3-01", { status: "NOT_TO_BUILD" }), e, PROHIBITIONS), "hører til NTB-radene")).toBe(true);
    expect(anyOf(structureViolations(synthRowsWith("NTB-02", { status: "PARTIAL", wp: "WP-JX0" }), e, PROHIBITIONS), "hører til NTB-radene")).toBe(true);
    expect(anyOf(structureViolations(allRows(syntheticMatrix()), e, ["NTB-01", "NTB-03"]), "peker ikke på en NTB-regel")).toBe(true);
    expect(anyOf(structureViolations(synthRowsWith("NTB-01", { wp: "WP-JX0" }), e, PROHIBITIONS), "verken wp eller gates")).toBe(true);
  });
});

describe("selvtest (e): personvern (ingen navn står i denne fila: de bygges ved kjøring)", () => {
  const person = ["Ola", "Nordmann"].join(" ");
  const company = ["Eksempel", "Foretak"].join("");
  const ghToken = `${["gh", "p_"].join("")}${"a".repeat(36)}`;
  const priv = (patch: Partial<Row>): string[] => privacyViolations(synthRowsWith(ID_OF.EXTERNAL, patch));
  it("personnavn og selskapsnavn med stor forbokstav feller; tekniske termer, forkortelser og setningsstart gjør ikke", () => {
    expect(anyOf(priv({ label_no: `Pilot hos ${person} i uken` }), "«Ola»")).toBe(true);
    expect(anyOf(priv({ label_no: `Avtale med ${company} mangler ennå` }), `«${company}»`)).toBe(true);
    expect(priv({ label_no: "Business Graph og Voice Gateway gir PC-3 mot GPU" })).toEqual([]);
    expect(priv({ label_no: "Krav om policy. Neste setning starter stort" })).toEqual([]);
  });
  it("sammensatte ord sjekkes del for del: CRM-mappen, V2-push og HF1-DoD er tekniske; et navn i et sammensatt ord feller", () => {
    expect(priv({ label_no: "Pilot med CRM-mappen, V2-push og HF1-DoD i en JX-fase" })).toEqual([]);
    expect(anyOf(priv({ label_no: `Pilot hos ${person.split(" ")[0]}-selskapet i uken` }), "«Ola»")).toBe(true);
    expect(anyOf(priv({ label_no: `Pilot med mappe-${company} i uken for ekstern` }), `«${company}»`)).toBe(true);
  });
  it("e-post, telefon, kontonummer, organisasjonsnummer, URL, IP, gateadresse og postnummer feller", () => {
    const email = `${["navn"].join("")}@${["eksempel"].join("")}.no`;
    expect(anyOf(priv({ external_steps: [`kontakt ${email} om avtalen`] }), "e-postadresse")).toBe(true);
    expect(anyOf(priv({ external_steps: ["ring +47 00 00 00 00 om avtalen"] }), "telefonnummer")).toBe(true);
    expect(anyOf(priv({ external_steps: ["ring 00 00 00 00 om avtalen"] }), "telefonnummer")).toBe(true);
    expect(anyOf(priv({ external_steps: ["bruk konto 1234.56.78901 for dette"] }), "kontonummer")).toBe(true);
    expect(anyOf(priv({ external_steps: ["selskap med nummer 123456789 eier dette"] }), "organisasjonsnummer")).toBe(true);
    expect(anyOf(priv({ external_steps: ["se https://eksempel.invalid/side for mer"] }), "URL")).toBe(true);
    expect(anyOf(priv({ external_steps: ["tjeneren på 192.168.10.20 må sjekkes"] }), "IP-adresse")).toBe(true);
    expect(anyOf(priv({ external_steps: ["møt opp i Testgata 12 for avtalen"] }), "gateadresse")).toBe(true);
    expect(anyOf(priv({ external_steps: ["kontoret i 0000 Teststed trenger avtalen"] }), "postnummer")).toBe(true);
  });
  it("planmarkører: sitattegn, paragraf, sidetall, kapittel-/kolonne-/overskriftsord, to dekningsord, for lang etikett og for lang oppramsing feller; en egen kort setning gjør ikke", () => {
    const ql = String.fromCodePoint(0xab);
    const qr = String.fromCodePoint(0xbb);
    for (const q of [`${ql}tekst${qr}`, '"tekst"', `${String.fromCodePoint(0x201c)}tekst${String.fromCodePoint(0x201d)}`, `${String.fromCodePoint(0x201e)}tekst${String.fromCodePoint(0x201c)}`]) {
      expect(anyOf(priv({ label_no: `Pilot med ${q} i uken` }), "sitattegn"), q).toBe(true);
    }
    expect(anyOf(priv({ label_no: "Pilot etter § 4 i uken" }), "planmarkør")).toBe(true);
    expect(anyOf(priv({ label_no: "Pilot beskrevet på side 12 i uken" }), "planmarkør")).toBe(true);
    expect(anyOf(priv({ label_no: "Pilot beskrevet i s. 3 her" }), "planmarkør")).toBe(true);
    for (const w of ["kapittel", "avsnitt", "kolonne", "overskrift", "masterplan", "sitat"]) expect(anyOf(priv({ external_steps: [`eieren leser ${w} før kjøringen`] }), "planmarkør"), w).toBe(true);
    expect(anyOf(priv({ label_no: "Pilot dekket og delvis i uken" }), "dekningskolonner")).toBe(true);
    expect(anyOf(priv({ owner_gap: "ingen eier: dekket, delvis, mangler og utgår" }), "dekningskolonner")).toBe(true);
    expect(anyOf(priv({ label_no: Array.from({ length: MAX_LABEL_WORDS + 1 }, () => "ord").join(" ") }), "etikett over")).toBe(true);
    expect(anyOf(priv({ label_no: Array.from({ length: MAX_LABEL_COMMAS + 2 }, () => "ledd").join(", ") }), "oppramsing")).toBe(true);
    // en egen, kort setning (ett dekningsord, «side» uten tall, 16 ord og 5 komma) er lov
    expect(priv({ label_no: "Ingen pilot mangler ennå, side om side med eksisterende drift" })).toEqual([]);
    expect(priv({ label_no: Array.from({ length: MAX_LABEL_WORDS }, () => "ord").join(" ") })).toEqual([]);
    expect(priv({ label_no: Array.from({ length: MAX_LABEL_COMMAS + 1 }, () => "ledd").join(", ") })).toEqual([]);
    expect(planMarkerProblems("fri tekst uten markører", true)).toEqual([]);
  });
  it("slektskapsord, kontroll-/retningstegn, usynlige tegn og hemmeligheter feller", () => {
    expect(anyOf(priv({ label_no: "Pilot hos pappa i en bedrift senere" }), "slektskapsord")).toBe(true);
    for (const code of [0x200b, 0x202e, 0x2066, 0xfeff, 0x07]) {
      expect(anyOf(priv({ label_no: `Pilot${String.fromCodePoint(code)} med ekstern tenant` }), "usynlige tegn"), `0x${code.toString(16)}`).toBe(true);
    }
    expect(INVISIBLE_RE.test("vanlig tekst med æøå og § og tabulator-fri")).toBe(false);
    expect(anyOf(priv({ external_steps: [`bruk ${ghToken} for tilgang`] }), "ligner en hemmelighet")).toBe(true);
  });
});

describe("selvtest (f): foreldelse", () => {
  const e = syntheticEnv();
  it("et absence_term som finnes i en kildefil feller med fil og linje; et fraværende gjør ikke", () => {
    const v = stalenessViolations(synthRowsWith(ID_OF.NOT_BUILT, { absence_terms: ["present_symbol_one"] }), e);
    expect(anyOf(v, "JX0-04 (NOT_BUILT): «present_symbol_one» finnes nå i modules/m/src/a.ts:1")).toBe(true);
    expect(anyOf(stalenessViolations(synthRowsWith(ID_OF.GATED_BY_PLAN, { absence_terms: ["present_symbol_two"] }), e), "modules/m/src/a.ts:2")).toBe(true);
    expect(stalenessViolations(synthRowsWith(ID_OF.NOT_BUILT, { absence_terms: ["absent_symbol_one", "absent_symbol_two"] }), e)).toEqual([]);
  });
  it("mot det virkelige repoet: et term som finnes (vaktens egen modulnavn) feller, så skanningen leser ekte kilder", () => {
    const v = stalenessViolations(synthRowsWith(ID_OF.NOT_BUILT, { absence_terms: ["scanForSecrets"] }), env);
    expect(anyOf(v, "«scanForSecrets» finnes nå i")).toBe(true);
    expect(stalenessViolations(synthRowsWith(ID_OF.NOT_BUILT, { absence_terms: ["term_som_ingen_har_skrevet_xq7z"] }), env)).toEqual([]);
  });
});
