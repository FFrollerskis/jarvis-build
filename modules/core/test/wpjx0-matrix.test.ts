import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PINNED_COUNTS as REPORT_PINNED_COUNTS } from "../../../ops/acceptance/jx-matrix-report.mjs";
import { guardedSkipFindings } from "../../../ops/acceptance/test/skip-guard.mjs";
import { makeWiringChecker, ownExports, parseDeps } from "./fixtures/wpjx0-wiring-lib.ts";
import {
  CAPITAL_ALLOW, INVISIBLE_RE, KNOWN_WPS, MAX_LABEL_COMMAS, MAX_LABEL_WORDS, PHASES, PINNED_COUNTS, PINNED_TOTAL, ROOT, SENTENCE_START_LIST, SENTENCE_START_WORDS, STATUSES, allRows, expectedIds, honestyViolations, jxBaseViolations, loadMatrix, loadSourceFiles, ownerViolations, pinViolations, planMarkerProblems, privacyViolations,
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
const FILES = new Set(["modules/m/src/a.ts", "modules/m/test/a.test.ts", "modules/m/package.json", "modules/m/test/helper.ts", "modules/m/src/inline.test.ts", "modules/m/src/b.spec.mjs", "modules/m/test/fixtures/data.json", "modules/m/src/a.test.ts.bak"]);
const DIRS = new Set(["modules/m/test/", "modules/m/test", "modules/m/test/fixtures/"]);
function syntheticEnv(over: Partial<Env> = {}): Env {
  return {
    root: "/syntetisk",
    exists: (p) => FILES.has(p) || DIRS.has(p),
    isFile: (p) => FILES.has(p),
    components: new Map([["core.x", []], ["jx.y", ["core.x"]], ["jx.z", ["core.x"]]]),
    gateIds: new Set(["G01", "G02", "ORL1"]),
    sources: () => [{ path: "modules/m/src/a.ts", text: "export const present_symbol_one = 1;\n// present_symbol_two\n" }],
    hasOutsideImporter: (p) => p === "modules/m/src/a.ts",
    ...over
  };
}

const STATUS_CYCLE: Status[] = ["BUILT_WIRED", "BUILT_DORMANT", "PARTIAL", "NOT_BUILT", "EXTERNAL", "GATED_BY_PLAN"];
function syntheticRow(id: string, i: number): Row {
  const base: Row = { id, label_no: `Alle syntetiske krav i ${id} for vaktenes selvtest`, plan_ref: "JX-3, D-JX-04", status: "BUILT_DORMANT", owner_component: "core.x", owner_gap: null, evidence: [], absence_terms: [], wp: null, gates: [], flags: [], external_steps: [], pc_refs: [] };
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
  it("grenseverdier: etikett 12..90, eierhull 12..200, eksternt steg 8..140 tegn, og høyst 8 evidens-stier, 4 absence_terms, 3 eksterne steg: grensen selv er lov, ett over feller", () => {
    const ok = (patch: Record<string, unknown>): string[] => rowShapeProblems({ ...good, ...patch }, "r");
    expect(ok({ label_no: "x".repeat(12) })).toEqual([]);
    expect(anyOf(ok({ label_no: "x".repeat(11) }), "label_no")).toBe(true);
    expect(ok({ label_no: "x".repeat(90) })).toEqual([]);
    const gap = (text: unknown): string[] => ok({ owner_component: null, owner_gap: text });
    expect(gap("x".repeat(12))).toEqual([]);
    expect(anyOf(gap("x".repeat(11)), "owner_gap")).toBe(true);
    expect(gap("x".repeat(200))).toEqual([]);
    expect(anyOf(gap("x".repeat(201)), "owner_gap")).toBe(true);
    expect(anyOf(gap(5), "owner_gap")).toBe(true);
    const steps = (n: number): string[] => ok({ external_steps: ["x".repeat(n)] });
    expect(steps(8)).toEqual([]);
    expect(anyOf(steps(7), "external_steps")).toBe(true);
    expect(steps(140)).toEqual([]);
    expect(anyOf(steps(141), "external_steps")).toBe(true);
    expect(ok({ external_steps: ["a".repeat(8), "b".repeat(8), "c".repeat(8)] })).toEqual([]);
    expect(anyOf(ok({ external_steps: ["a".repeat(8), "b".repeat(8), "c".repeat(8), "d".repeat(8)] }), "høyst 3")).toBe(true);
    expect(ok({ evidence: Array.from({ length: 8 }, (_, i) => `a/b${i}.ts`) })).toEqual([]);
    expect(ok({ absence_terms: ["term_aaaa", "term_bbbb", "term_cccc", "term_dddd"] })).toEqual([]);
    expect(anyOf(ok({ absence_terms: ["term_aaaa", "term_bbbb", "term_cccc", "term_dddd", "term_eeee"] }), "høyst 4")).toBe(true);
  });
  it("feil typer gir riktig melding uten kast: komponent-id, eierhull, lister, wp og en rad som ikke er et objekt (null, matrise, tall)", () => {
    const ok = (patch: Record<string, unknown>): string[] => rowShapeProblems({ ...good, ...patch }, "r");
    for (const bad of ["Ikke En Komponent", "core", "core.", ".x", 5, ["core.x"]]) expect(anyOf(ok({ owner_component: bad }), "owner_component: komponent-id eller null"), JSON.stringify(bad)).toBe(true);
    expect(ok({ owner_component: "core.memory" })).toEqual([]);
    for (const [k, v] of [["evidence", "a/b.ts"], ["gates", 5], ["flags", null], ["pc_refs", [1]], ["absence_terms", { a: 1 }], ["external_steps", [null]], ["evidence", [5]]] as const) expect(anyOf(ok({ [k]: v }), `${k}: liste med høyst`), `${k} ${JSON.stringify(v)}`).toBe(true);
    expect(anyOf(ok({ wp: 5 }), "wp: WP-navn eller null")).toBe(true);
    expect(anyOf(ok({ label_no: 12 }), "label_no")).toBe(true);
    for (const bad of [null, [], 5, true]) expect(rowShapeProblems(bad, "r"), JSON.stringify(bad)).toEqual(["r: raden er ikke et objekt"]);
  });
});

describe("selvtest: loadMatrix leser fasefilene strengt (schema_version, toppnivåfelt, uventede filer)", () => {
  const writeTree = (mutate: (m: Matrix, files: Record<string, unknown>) => void): { problems: string[]; matrix: Matrix } => {
    const root = mkdtempSync(join(tmpdir(), "jx0-load-"));
    const dir = join(root, "config/continuity/jx-matrix");
    mkdirSync(dir, { recursive: true });
    const m = clone(syntheticMatrix());
    const files: Record<string, unknown> = Object.fromEntries(PHASES.map((p) => [`${p}.json`, m[p]]));
    mutate(m, files);
    // en tekstverdi skrives ORDRETT (for ødelagt JSON og rå JSON-verdier); alt annet skrives som JSON
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), typeof content === "string" ? content : JSON.stringify(content));
    return loadMatrix(root);
  };
  it("en gyldig matrise gir ingen problemer; feil schema_version (M31), ukjent toppnivåfelt, ekstra fil og ødelagt JSON feller", () => {
    const ok = writeTree(() => undefined);
    expect(ok.problems).toEqual([]);
    expect(Object.keys(ok.matrix)).toHaveLength(11);
    const badVersion = writeTree((m, files) => {
      files["JX3.json"] = { ...m["JX3"], schema_version: "2.0.0" };
    });
    expect(anyOf(badVersion.problems, "JX3.json: schema_version må være «1.0.0»")).toBe(true);
    const missingVersion = writeTree((m, files) => {
      files["JX4.json"] = { phase: "JX4", rows: m["JX4"]?.rows };
    });
    expect(anyOf(missingVersion.problems, "JX4.json: schema_version må være «1.0.0»")).toBe(true);
    const extraField = writeTree((m, files) => {
      files["JX5.json"] = { ...m["JX5"], ekstra: 1 };
    });
    expect(anyOf(extraField.problems, "ukjent toppnivåfelt «ekstra»")).toBe(true);
    const extraFile = writeTree((_m, files) => {
      files["JX9.json"] = { schema_version: "1.0.0", phase: "JX9", rows: [] };
    });
    expect(anyOf(extraFile.problems, "uventet fil i jx-matrix: JX9.json")).toBe(true);
    const missing = writeTree((_m, files) => {
      delete files["JX2.json"];
    });
    expect(anyOf(missing.problems, "filen JX2.json mangler")).toBe(true);
    expect(anyOf(missing.problems, "JX2.json: ugyldig JSON")).toBe(false);
    expect(missing.matrix["JX2"]).toBeUndefined();
  });
  it("ødelagt JSON, en fil som ikke er et objekt (null, matrise, tekst, tall) og manglende phase eller rows gir hver sin melding og aldri et kast", () => {
    const broken = writeTree((_m, files) => {
      files["JX1.json"] = "{ ikke json";
    });
    expect(anyOf(broken.problems, "JX1.json: ugyldig JSON")).toBe(true);
    expect(anyOf(broken.problems, "JX1.json: schema_version")).toBe(false);
    expect(anyOf(broken.problems, "JX1.json: filen er ikke et objekt")).toBe(false);
    expect(broken.problems.filter((p) => p.startsWith("JX1.json"))).toHaveLength(1);
    expect(broken.matrix["JX1"]).toBeUndefined();
    for (const raw of ["null", "[]", '"tekst"', "7", "true"]) {
      const bad = writeTree((_m, files) => {
        files["JX3.json"] = raw;
      });
      expect(anyOf(bad.problems, "JX3.json: filen er ikke et objekt"), raw).toBe(true);
      expect(anyOf(bad.problems, "JX3.json: schema_version"), raw).toBe(false);
      expect(bad.matrix["JX3"], raw).toBeUndefined();
    }
    const noRows = writeTree((_m, files) => {
      files["JX5.json"] = { schema_version: "1.0.0", phase: "JX5" };
    });
    expect(anyOf(noRows.problems, "JX5.json: mangler phase eller rows")).toBe(true);
    const rowsNotList = writeTree((_m, files) => {
      files["JX5.json"] = { schema_version: "1.0.0", phase: "JX5", rows: { a: 1 } };
    });
    expect(anyOf(rowsNotList.problems, "JX5.json: mangler phase eller rows")).toBe(true);
    const noPhase = writeTree((m, files) => {
      files["JX6.json"] = { schema_version: "1.0.0", rows: m["JX6"]?.rows };
    });
    expect(anyOf(noPhase.problems, "JX6.json: mangler phase eller rows")).toBe(true);
    const phaseNotText = writeTree((m, files) => {
      files["JX6.json"] = { schema_version: "1.0.0", phase: 6, rows: m["JX6"]?.rows };
    });
    expect(anyOf(phaseNotText.problems, "JX6.json: mangler phase eller rows")).toBe(true);
    // en gyldig fil ved siden av de ødelagte leses fortsatt
    expect(Object.keys(noRows.matrix)).toHaveLength(10);
  });
});

describe("meta-vakt", () => {
  it("ingen av de vaktede testfilene har en deaktivert eller betinget test (K01-K03: describe.skip på vaktene mot virkelige data ville gitt en grønn, tom kjøring; filene vokter hverandre)", () => {
    expect(guardedSkipFindings(ROOT)).toEqual([]);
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
  it("«eksisterende teststi» krever en FIL med .test. eller .spec. i navnet: en katalog, en hjelper eller en fixtur i test/ teller ikke (M07), en testfil utenfor test/ teller", () => {
    const base = ["modules/m/src/a.ts"];
    for (const [name, ev] of Object.entries({ directory: "modules/m/test/", directoryNoSlash: "modules/m/test", fixtureDir: "modules/m/test/fixtures/", helperInTestDir: "modules/m/test/helper.ts", fixtureFile: "modules/m/test/fixtures/data.json", sourceFile: "modules/m/src/a.ts" })) {
      for (const status of ["PARTIAL", "BUILT_DORMANT"] as const) {
        const rows = synthRowsWith(status === "PARTIAL" ? ID_OF.PARTIAL : ID_OF.BUILT_DORMANT, { evidence: [...base, ev] });
        expect(anyOf(honestyViolations(rows, e), "krever en eksisterende teststi"), `${name} ${status}`).toBe(true);
      }
    }
    for (const ev of ["modules/m/src/inline.test.ts", "modules/m/src/b.spec.mjs", "modules/m/test/a.test.ts"]) {
      expect(honestyViolations(synthRowsWith(ID_OF.PARTIAL, { evidence: [...base, ev] }), e), ev).toEqual([]);
    }
    // en ikke-eksisterende testfil teller aldri
    expect(anyOf(honestyViolations(synthRowsWith(ID_OF.PARTIAL, { evidence: [...base, "modules/m/test/finnes-ikke.test.ts"] }), e), "krever en eksisterende teststi")).toBe(true);
    // en «.test.» midt i et navn uten testendelse er ingen testfil
    expect(anyOf(honestyViolations(synthRowsWith(ID_OF.PARTIAL, { evidence: [...base, "modules/m/src/a.test.ts.bak"] }), e), "krever en eksisterende teststi")).toBe(true);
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
    // grensen selv er lov (4), ett over feller (5)
    const four = ["term_aaaa", "term_bbbb", "term_cccc", "term_dddd"];
    expect(honestyViolations(synthRowsWith(ID_OF.NOT_BUILT, { absence_terms: four }), e)).toEqual([]);
    expect(anyOf(honestyViolations(synthRowsWith(ID_OF.NOT_BUILT, { absence_terms: [...four, "term_eeee"] }), e), "krever 1-4 absence_terms")).toBe(true);
  });
  it("BUILT_WIRED: bare en kildefil utenfor test-mapper og testfiler kan være importør-kandidat (en testfil, en hjelper eller fixtur i test/, en ikke-kodefil og en fil uten importør teller ikke, selv om alt blir importert)", () => {
    const everythingImported = syntheticEnv({ hasOutsideImporter: () => true });
    const wired = (evidence: string[], env: Env = everythingImported): string[] => honestyViolations(synthRowsWith(ID_OF.BUILT_WIRED, { status: "BUILT_WIRED", evidence: ["modules/m/test/a.test.ts", ...evidence] }), env);
    expect(wired(["modules/m/src/a.ts"])).toEqual([]);
    for (const only of ["modules/m/test/helper.ts", "modules/m/src/inline.test.ts", "modules/m/src/b.spec.mjs", "modules/m/test/fixtures/data.json", "modules/m/package.json"]) {
      expect(anyOf(wired([only]), "ingen kildefil i evidensen"), only).toBe(true);
    }
    expect(anyOf(wired(["modules/m/src/a.ts"], syntheticEnv({ hasOutsideImporter: () => false })), "BUILT_WIRED krever en importør")).toBe(true);
  });
});

describe("selvtest (c): eier-komponent og jx.*-basis", () => {
  const e = syntheticEnv();
  it("en eier-komponent som ikke finnes i indeksen feller; null med owner_gap er lov", () => {
    expect(anyOf(ownerViolations(synthRowsWith("JX3-01", { owner_component: "core.finnes-ikke" }), e), "finnes ikke i config/program/components")).toBe(true);
    // en jx.*-eier som ikke finnes feller også (M08: jx.* er ikke unntatt fra indeks-sjekken), mens en jx.*-skjerv som finnes er en gyldig eier
    expect(anyOf(ownerViolations(synthRowsWith("JX3-01", { owner_component: "jx.finnes-ikke" }), e), "jx.finnes-ikke finnes ikke i config/program/components")).toBe(true);
    expect(ownerViolations(synthRowsWith("JX3-01", { owner_component: "jx.y" }), e)).toEqual([]);
    expect(ownerViolations(synthRowsWith("JX3-01", { owner_component: null, owner_gap: "ingen skjerv eier dette ennå" }), e)).toEqual([]);
  });
  it("en jx.*-skjerv uten basis i jx_bases, uten avhengighet til basisen, eller en basis-oppføring for ukjent skjerv feller", () => {
    const comps = new Map([["jx.y", ["core.x"]], ["jx.z", []], ["core.x", []]]);
    expect(jxBaseViolations(comps, { "jx.y": ["core.x"], "jx.z": ["core.x"] }).join("|")).toContain("jx.z: avhenger ikke av basis core.x");
    expect(anyOf(jxBaseViolations(comps, { "jx.y": ["core.x"] }), "jx.z: mangler basis")).toBe(true);
    expect(anyOf(jxBaseViolations(comps, { "jx.y": ["core.x"], "jx.z": ["core.x"], "jx.spøkelse": ["core.x"] }), "jx.spøkelse, som ikke finnes")).toBe(true);
    expect(jxBaseViolations(new Map([["jx.y", ["core.x"]], ["core.x", []]]), { "jx.y": ["core.x"] })).toEqual([]);
    // en TOM basisliste er også «mangler basis» (M10): JX utvider alltid minst én basis
    expect(anyOf(jxBaseViolations(new Map([["jx.y", ["core.x"]], ["core.x", []]]), { "jx.y": [] }), "jx.y: mangler basis")).toBe(true);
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
    // en forbudt ting har heller ingen aktiveringsporter (M17)
    expect(anyOf(structureViolations(synthRowsWith("NTB-01", { gates: ["G01"] }), e, PROHIBITIONS), "verken wp eller gates")).toBe(true);
    expect(structureViolations(synthRowsWith("NTB-01", { wp: null, gates: [] }), e, PROHIBITIONS)).toEqual([]);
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
    expect(priv({ label_no: "Ingen krav om policy. Alle setninger starter med et godkjent ord" })).toEqual([]);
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
  it("første ord er IKKE unntatt: et enkeltnavn eller selskapsnavn først i en etikett, et eierhull, et eksternt steg eller etter punktum feller (P-A4), og først-ordene står på en lukket, sortert liste", () => {
    const first = person.split(" ")[0] as string;
    expect(anyOf(priv({ label_no: `${first} signerer avtalen for eieren i dag` }), `«${first}» står først`)).toBe(true);
    expect(anyOf(priv({ label_no: `${company} mangler ennå en avtale om tilgang` }), `«${company}» står først`)).toBe(true);
    expect(anyOf(priv({ owner_gap: `${first} eier dette kravet inntil videre` }), `«${first}» står først`)).toBe(true);
    expect(anyOf(priv({ external_steps: [`${first} må signere avtalen først`] }), `«${first}» står først`)).toBe(true);
    expect(anyOf(priv({ label_no: `Pilot er klar. ${first} eier avtalen om tilgang` }), `«${first}» står først`)).toBe(true);
    expect(anyOf(priv({ label_no: `${first}-${person.split(" ")[1] as string} signerer avtalen for eieren` }), `«${first}» står først`)).toBe(true);
    expect(anyOf(priv({ label_no: `${String.fromCodePoint(0xc9)}mile signerer avtalen for eieren i dag` }), "«Émile» står først")).toBe(true);
    // lov: ord på listen, forkortelser/ID-er, og første ord etter punktum som står på listen
    expect(priv({ label_no: "Pilot er klar. Alle krav er møtt" })).toEqual([]);
    expect(priv({ label_no: "EV-15 har ingen skjerv ennå i programindeksen" })).toEqual([]);
    expect(priv({ label_no: "JX holdes AV til eieren har navngitt en D" })).toEqual([]);
    expect(priv({ label_no: "Nød- og helsesamtaler går til menneske" })).toEqual([]);
    // semikolon og kolon er ingen setningsslutt: et stort ord etter dem må være et teknisk begrep
    expect(anyOf(priv({ label_no: `Krav oppfylt; ${first} eier avtalen om tilgang` }), `«${first}» har stor forbokstav`)).toBe(true);
    expect(anyOf(priv({ label_no: `Krav oppfylt: ${first} eier avtalen om tilgang` }), `«${first}» har stor forbokstav`)).toBe(true);
    expect(SENTENCE_START_LIST).toEqual([...new Set(SENTENCE_START_LIST)].sort());
    expect(SENTENCE_START_WORDS.size).toBe(SENTENCE_START_LIST.length);
    expect(SENTENCE_START_LIST.every((w) => /^\p{Lu}\p{L}{1,40}$/u.test(w))).toBe(true);
    expect([...SENTENCE_START_WORDS].filter((w) => CAPITAL_ALLOW.has(w))).toEqual([]);
  });
  it("selskapsform etter et navn feller, også med små bokstaver; absence_term med store bokstaver midt i ordet og evidens-sti med et navn feller", () => {
    expect(anyOf(priv({ label_no: `Pilot med ${company} AS i uken` }), "selskapsform")).toBe(true);
    expect(anyOf(priv({ label_no: "Pilot med eksempelfirma Ltd i uken" }), "selskapsform")).toBe(true);
    expect(anyOf(priv({ external_steps: [`avtale med ${company.toLowerCase()} ASA er signert`] }), "selskapsform")).toBe(true);
    expect(priv({ label_no: "Pilot med ekstern tenant i uken" })).toEqual([]);
    for (const bad of [`${person.replace(" ", "")}`, "callSession", "CallSession", "call_Session", "Call-session"]) expect(anyOf(priv({ absence_terms: [bad] }), "absence_term"), bad).toBe(true);
    for (const ok of ["call_session", "call-session", "ev.goal-hierarchy", "JARVIS_CLAIM_FENCE", "x_y_z9"]) expect(priv({ absence_terms: [ok] }), ok).toEqual([]);
    expect(anyOf(priv({ evidence: [`docs/${person.split(" ")[0] as string}-avtale.md`] }), "evidens-stien")).toBe(true);
    expect(anyOf(priv({ evidence: [`modules/x/src/${company}.ts`] }), "evidens-stien")).toBe(true);
    for (const ok of ["modules/x/src/a-b_c.ts", "docs/runbooks/WPJX0_COMPLETION_AUDIT.md", "infra/local/api.Dockerfile", "ops/acceptance/nas-jx-baseline.sh", "docs/CLOSURE_MATRIX_HF1_HF2.md"]) expect(priv({ evidence: [ok] }), ok).toEqual([]);
  });
  it("telefonnummer i 3-2-3-gruppering (også uten mellomrom) og IBAN/kontonummer feller (M24/M25); numrene bygges ved kjøring", () => {
    const grouped = ["123", "45", "678"].join(" ");
    const flat = ["123", "45", "678"].join("");
    expect(anyOf(priv({ external_steps: [`ring ${grouped} om avtalen`] }), "telefonnummer")).toBe(true);
    expect(anyOf(priv({ external_steps: [`ring ${flat} om avtalen`] }), "telefonnummer")).toBe(true);
    expect(anyOf(priv({ label_no: `Krav ${grouped} er åpent` }), "telefonnummer")).toBe(true);
    const iban = [["N", "O"].join(""), "00", " ", "0000", " ", "0000", " ", "000"].join("");
    expect(anyOf(priv({ external_steps: [`bruk ${iban} for dette`] }), "kontonummer")).toBe(true);
    expect(anyOf(priv({ external_steps: [`bruk ${["D", "E"].join("")}00 AB12 0000 for dette`] }), "kontonummer")).toBe(true);
    expect(anyOf(priv({ external_steps: ["bruk 0000.00.00000 for dette"] }), "kontonummer")).toBe(true);
    expect(priv({ external_steps: ["ingen tall her, bare ord og G01 og HF1-DOD-06"] })).toEqual([]);
  });
  it("grenser: nøyaktig 16 ord og 5 kommaer i en etikett er lov, ett over feller; et to-bokstavs ord med stor forbokstav (midt i en setning, først, i en stidel) feller også", () => {
    const words = (n: number): string => Array.from({ length: n }, (_, i) => `ord${"x".repeat(i % 3)}`).join(" ");
    expect(planMarkerProblems(words(MAX_LABEL_WORDS), true)).toEqual([]);
    expect(planMarkerProblems(`  ${words(MAX_LABEL_WORDS)}\n\t `, true)).toEqual([]);
    expect(planMarkerProblems(words(MAX_LABEL_WORDS + 1), true)).toEqual([`etikett over ${MAX_LABEL_WORDS} ord`]);
    expect(planMarkerProblems(words(MAX_LABEL_WORDS + 1), false)).toEqual([]);
    expect(planMarkerProblems(Array.from({ length: MAX_LABEL_COMMAS + 1 }, () => "a").join(", "), true)).toEqual([]);
    expect(anyOf(planMarkerProblems(Array.from({ length: MAX_LABEL_COMMAS + 2 }, () => "a").join(", "), true), "oppramsing")).toBe(true);
    const two = ["X", "q"].join("");
    expect(anyOf(priv({ label_no: `Alle kravene ses av ${two} ved oppstart` }), `«${two}» har stor forbokstav`)).toBe(true);
    expect(anyOf(priv({ owner_gap: `${two} eier dette kravet inntil videre` }), `«${two}» står først`)).toBe(true);
    expect(anyOf(priv({ evidence: [`modules/x/src/${two}.ts`] }), `bokstavdel «${two}»`)).toBe(true);
    for (const ok of ["PC", "V2", "DoD", "OAuth"]) expect(priv({ label_no: `Alle kravene ses av ${ok} ved oppstart` }).filter((m) => m.includes(`«${ok}»`)), ok).toEqual([]);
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
  // L10: skanningen er uavhengig av store/små bokstaver og understrek, og dekker .sql, .html, .json, .py, ops/ og infra/ (M29/M30), også i kataloger kalt config, var og out inne i en kildemappe.
  const treeEnv = (files: Record<string, string>): Env => {
    const root = mkdtempSync(join(tmpdir(), "jx0-stale-"));
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(join(root, rel.split("/").slice(0, -1).join("/")), { recursive: true });
      writeFileSync(join(root, rel), text);
    }
    return syntheticEnv({ sources: () => loadSourceFiles(root) });
  };
  const hit = (files: Record<string, string>, term = "call_session"): string[] => stalenessViolations(synthRowsWith(ID_OF.NOT_BUILT, { absence_terms: [term] }), treeEnv(files));
  it("et term finnes i .sql, ops/, infra/, .html, .json og .py (hver for seg), og feller med riktig filsti", () => {
    for (const [rel, text] of Object.entries({
      "modules/a/src/db/001.sql": "CREATE TABLE call_session (id int);",
      "ops/b/script.sh": "psql -c 'select 1 from call_session'",
      "ops/b/tool.mjs": "export const t = 'call_session';",
      "infra/local/stack.yml": "services:\n  x:\n    environment:\n      T: call_session",
      "apps/web/page.html": "<div id='call_session'></div>",
      "modules/a/src/data.json": '{"call_session": 1}',
      "modules/a/src/helper.py": "call_session = 1",
      "modules/a/src/config/settings.ts": "export const call_session = 1;",
      "modules/a/src/var/state.ts": "export const call_session = 1;",
      "modules/a/src/out/gen.ts": "export const call_session = 1;"
    })) {
      const v = hit({ [rel]: text });
      expect(anyOf(v, `finnes nå i ${rel}`), rel).toBe(true);
    }
  });
  it("skrivemåter av samme identifikator feller (CamelCase, STORE BOKSTAVER, bindestrek), og test-, fixtur- og avhengighetsmapper skannes ikke", () => {
    for (const text of ["export class CallSession {}", "const CALL_SESSION = 1;", "const callSession = 1;", "x: call-session", "TABLE Call_Session"]) {
      expect(hit({ "modules/a/src/x.ts": text }).length, text).toBe(1);
    }
    expect(hit({ "modules/a/src/x.ts": "export class CallSession {}" }, "CallSession").length).toBe(1);
    expect(hit({ "modules/a/src/x.ts": "export class Call Session {}" })).toEqual([]);
    for (const rel of ["modules/a/test/x.ts", "modules/a/tests/x.ts", "modules/a/src/__tests__/x.ts", "modules/a/test/fixtures/x.json", "modules/a/node_modules/p/x.js", "modules/a/dist/x.js", "modules/a/src/x.test.ts", "modules/a/src/y.spec.mjs", "config/x.json", "docs/x.md", "modules/a/src/readme.md"]) {
      expect(hit({ [rel]: "call_session" }), rel).toEqual([]);
    }
    expect(hit({ "modules/a/src/x.ts": "call_session\nkall_sesjon" }).length).toBe(1);
  });
  it("ett funn per absence_term (den første kildefilen), også når termet finnes i flere filer, og hvert term i raden får sitt eget funn", () => {
    const twoFiles = syntheticEnv({ sources: () => [{ path: "modules/m/src/a.ts", text: "export const absent_symbol_one = 1;\nexport const absent_symbol_two = 1;\n" }, { path: "modules/m/src/b.ts", text: "export const absent_symbol_one = 2;\n" }] });
    const row = rowOf(syntheticMatrix(), ID_OF.NOT_BUILT);
    const v = stalenessViolations([{ ...row, absence_terms: ["absent_symbol_one"] }], twoFiles);
    expect(v).toHaveLength(1);
    expect(v[0]).toContain("modules/m/src/a.ts:1");
    const both = stalenessViolations([{ ...row, absence_terms: ["absent_symbol_one", "absent_symbol_two"] }], twoFiles);
    expect(both).toHaveLength(2);
    expect(both[1]).toContain("modules/m/src/a.ts:2");
  });
});

describe("selvtest (b): fil-nivå importør (BUILT_WIRED krever at en fil UTENFOR modulen importerer noe filen eksporterer)", () => {
  const tree = (files: Record<string, string>, infra: string[] = []): { isWired: (p: string) => boolean } => {
    const root = mkdtempSync(join(tmpdir(), "jx0-wire-"));
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(join(root, rel.split("/").slice(0, -1).join("/")), { recursive: true });
      writeFileSync(join(root, rel), text);
    }
    return makeWiringChecker(root, loadSourceFiles(root), () => infra);
  };
  const LIB = {
    "modules/lib/package.json": JSON.stringify({ name: "@x/lib", exports: { ".": "./src/index.ts" } }),
    "modules/lib/src/index.ts": `export * from "./wired.ts";\nexport * from "./other.ts";\nexport { helperA as renamed } from "./renamed.ts";\nexport * as nsx from "./nsdir/index.ts";\n`,
    "modules/lib/src/wired.ts": "export function wiredFn(): void {}\nexport const WIRED_CONST = 1;\n",
    "modules/lib/src/other.ts": "export function otherFn(): void {}\n",
    "modules/lib/src/renamed.ts": "export function helperA(): void {}\n",
    "modules/lib/src/nsdir/index.ts": `export * from "./deep.ts";\n`,
    "modules/lib/src/nsdir/deep.ts": "export const DEEP = 1;\n",
    "modules/lib/src/internal.ts": "export function internalFn(): void {}\n",
    "modules/lib/src/self.ts": `import { wiredFn } from "./wired.ts";\nexport const x = wiredFn;\n`
  };
  const P = { wired: "modules/lib/src/wired.ts", other: "modules/lib/src/other.ts", renamed: "modules/lib/src/renamed.ts", deep: "modules/lib/src/nsdir/deep.ts", internal: "modules/lib/src/internal.ts" };
  const withUser = (text: string, path = "modules/user/src/use.ts"): { isWired: (p: string) => boolean } => tree({ ...LIB, "modules/user/package.json": JSON.stringify({ name: "@x/user" }), [path]: text });
  it("et navngitt importert symbol kobler KUN filen som eksporterer det (ikke de andre filene i pakken, ikke interne filer, ikke filer som ikke finnes)", () => {
    const w = withUser(`import { wiredFn } from "@x/lib";\nexport const y = wiredFn;\n`);
    expect(w.isWired(P.wired)).toBe(true);
    expect(w.isWired(P.other)).toBe(false);
    expect(w.isWired(P.renamed)).toBe(false);
    expect(w.isWired(P.deep)).toBe(false);
    expect(w.isWired(P.internal)).toBe(false);
    expect(w.isWired("modules/lib/src/finnes-ikke.ts")).toBe(false);
    expect(w.isWired("modules/finnes-ikke/src/x.ts")).toBe(false);
    expect(w.isWired("modules/lib/package.json")).toBe(false);
    expect(w.isWired("docs/x.md")).toBe(false);
  });
  it("omdøpte re-eksporter og namespace-re-eksporter følges (`export { a as b }`, `export * as ns`), og type-import teller som import", () => {
    expect(withUser(`import { renamed } from "@x/lib";\n`).isWired(P.renamed)).toBe(true);
    expect(withUser(`import { helperA } from "@x/lib";\n`).isWired(P.renamed)).toBe(false);
    expect(withUser(`import { nsx } from "@x/lib";\n`).isWired(P.deep)).toBe(true);
    expect(withUser(`import type { WIRED_CONST } from "@x/lib";\n`).isWired(P.wired)).toBe(true);
    expect(withUser(`import { wiredFn as f, otherFn } from "@x/lib";\n`).isWired(P.other)).toBe(true);
  });
  it("namespace-import, side-effekt-import, dynamisk import og `export *` fra pakken regnes som alt som pakkens inngang eksponerer, men aldri interne filer", () => {
    for (const text of [`import * as lib from "@x/lib";\n`, `import "@x/lib";\n`, `const m = await import("@x/lib");\n`, `export * from "@x/lib";\n`, `const m = require("@x/lib");\n`]) {
      const w = withUser(text);
      expect(w.isWired(P.other), text).toBe(true);
      expect(w.isWired(P.internal), text).toBe(false);
    }
  });
  it("direkte import av filen via relativ sti kobler den (også en intern fil); en importør inne i samme modul, i en kommentar eller i en testmappe gjør ikke", () => {
    expect(withUser(`import { internalFn } from "../../lib/src/internal.ts";\n`).isWired(P.internal)).toBe(true);
    expect(withUser(`import { internalFn } from "../../lib/src/internal";\n`).isWired(P.internal)).toBe(true);
    expect(tree({ ...LIB }).isWired(P.wired)).toBe(false); // self.ts importerer wired.ts, men er i samme modul
    expect(withUser(`// import { wiredFn } from "@x/lib";\n/* import { otherFn } from "@x/lib"; */\n`).isWired(P.wired)).toBe(false);
    expect(withUser(`import { wiredFn } from "@x/lib";\n`, "modules/user/test/use.test.ts").isWired(P.wired)).toBe(false);
    expect(withUser(`import { wiredFn } from "@x/lib";\n`, "modules/user/src/use.test.ts").isWired(P.wired)).toBe(false);
    expect(withUser(`import { wiredFn } from "@x/annen";\n`).isWired(P.wired)).toBe(false);
  });
  it("apper er koblet bare når infrastrukturen starter dem og en annen fil i appen importerer filen (eller filen er inngangen)", () => {
    const files = {
      "apps/svc/package.json": JSON.stringify({ name: "@x/svc" }),
      "apps/svc/src/main.ts": `import { used } from "./used.ts";\nused();\n`,
      "apps/svc/src/used.ts": "export function used(): void {}\n",
      "apps/svc/src/orphan.ts": "export function orphan(): void {}\n"
    };
    const started = tree(files, ["COPY apps/svc /app\n"]);
    expect(started.isWired("apps/svc/src/main.ts")).toBe(true);
    expect(started.isWired("apps/svc/src/used.ts")).toBe(true);
    expect(started.isWired("apps/svc/src/orphan.ts")).toBe(false);
    expect(started.isWired("apps/svc/src/finnes-ikke.ts")).toBe(false);
    // en fil som ikke finnes er aldri koblet, heller ikke når navnet ser ut som en inngang (server, index, app, worker-main) i en app infrastrukturen starter; kun den som finnes (main.ts) er det
    for (const name of ["main", "server", "index", "app", "worker-main"]) expect(started.isWired(`apps/svc/src/${name}.ts`), name).toBe(name === "main");
    const notStarted = tree(files, ["COPY apps/annen /app\n"]);
    expect(notStarted.isWired("apps/svc/src/main.ts")).toBe(false);
    expect(notStarted.isWired("apps/svc/src/used.ts")).toBe(false);
  });
  it("importformer mot pakkens inngang: en default-import kobler bare inngangens egen default, `export *` re-eksporterer aldri default og lar et lokalt navn vinne, en tom klammeparentes er en side-effekt-import, og en re-eksport fra en annen modul er en bruker", () => {
    const files = {
      "modules/lib/package.json": JSON.stringify({ name: "@x/lib", exports: "./src/index.ts" }),
      "modules/lib/src/index.ts": `export default function entryDefault(): void {}\nexport const wiredFn = 1;\nexport * from "./wired.ts";\nexport * from "./dflt.ts";\n`,
      "modules/lib/src/wired.ts": "export const wiredFn = 2;\nexport const onlyWired = 3;\n",
      "modules/lib/src/dflt.ts": "export default function d(): void {}\nexport const dfltNamed = 4;\n"
    };
    const use = (text: string): { isWired: (p: string) => boolean } => tree({ ...files, "modules/user/package.json": JSON.stringify({ name: "@x/user" }), "modules/user/src/use.ts": text });
    const entry = "modules/lib/src/index.ts";
    const wired = "modules/lib/src/wired.ts";
    const dflt = "modules/lib/src/dflt.ts";
    const byDefault = use(`import entryDefault from "@x/lib";\n`);
    expect(byDefault.isWired(entry)).toBe(true);
    expect(byDefault.isWired(wired)).toBe(false);
    expect(byDefault.isWired(dflt)).toBe(false);
    const named = use(`import { dfltNamed } from "@x/lib";\n`);
    expect(named.isWired(dflt)).toBe(true);
    expect(named.isWired(entry)).toBe(false);
    const local = use(`import { wiredFn } from "@x/lib";\n`);
    expect(local.isWired(entry)).toBe(true);
    expect(local.isWired(wired)).toBe(false);
    expect(use(`import { onlyWired } from "@x/lib";\n`).isWired(wired)).toBe(true);
    expect(use(`import {} from "@x/lib";\n`).isWired(wired)).toBe(true);
    expect(use(`import {\n  onlyWired,\n  dfltNamed\n} from "@x/lib";\n`).isWired(dflt)).toBe(true);
    expect(use(`export { onlyWired } from "@x/lib";\n`).isWired(wired)).toBe(true);
    expect(use(`export { dfltNamed } from "@x/lib";\n`).isWired(wired)).toBe(false);
  });
  it("pakkens inngang leses fra package.json: exports som tekst, betinget (import, default, types), understier og main uten exports; en oppføring uten brukbart mål gir ingen inngang og aldri et kast", () => {
    const build = (pkg: Record<string, unknown>, importText: string): { isWired: (p: string) => boolean } =>
      tree({
        "modules/lib/package.json": JSON.stringify(pkg),
        "modules/lib/src/index.ts": "export const wiredFn = 1;\n",
        "modules/lib/src/sub.ts": "export const subFn = 2;\n",
        "modules/user/package.json": JSON.stringify({ name: "@x/user" }),
        "modules/user/src/use.ts": importText
      });
    const idx = "modules/lib/src/index.ts";
    const sub = "modules/lib/src/sub.ts";
    const imp = `import { wiredFn } from "@x/lib";\n`;
    for (const pkg of [
      { name: "@x/lib", exports: "./src/index.ts" },
      { name: "@x/lib", exports: { ".": "./src/index.ts" } },
      { name: "@x/lib", exports: { ".": { import: "./src/index.ts" } } },
      { name: "@x/lib", exports: { ".": { default: "./src/index.ts" } } },
      { name: "@x/lib", exports: { ".": { types: "./src/index.ts" } } },
      { name: "@x/lib", main: "./src/index.ts" },
      { name: "@x/lib", exports: null, main: "./src/index.ts" }
    ]) expect(build(pkg, imp).isWired(idx), JSON.stringify(pkg)).toBe(true);
    const subpath = { name: "@x/lib", exports: { ".": "./src/index.ts", "./sub": "./src/sub.ts" } };
    const viaSub = build(subpath, `import { subFn } from "@x/lib/sub";\n`);
    expect(viaSub.isWired(sub)).toBe(true);
    expect(viaSub.isWired(idx)).toBe(false);
    const viaMain = build(subpath, imp);
    expect(viaMain.isWired(idx)).toBe(true);
    expect(viaMain.isWired(sub)).toBe(false);
    for (const pkg of [{ name: "@x/lib" }, { name: "@x/lib", exports: { ".": 5 } }, { name: "@x/lib", exports: { ".": null } }, { name: "@x/lib", exports: { ".": { node: "./src/index.ts" } } }, { name: "@x/lib", exports: 5 }, { exports: "./src/index.ts" }]) {
      expect(build(pkg, imp).isWired(idx), JSON.stringify(pkg)).toBe(false);
    }
    // en ødelagt package.json gir heller ingen inngang
    const brokenPkg = tree({ "modules/lib/package.json": "{ ikke json", "modules/lib/src/index.ts": "export const wiredFn = 1;\n", "modules/user/src/use.ts": imp });
    expect(brokenPkg.isWired(idx)).toBe(false);
  });
  it("kodefiler utenfor apps, modules og packages er aldri koblet av en importør (ops/ og infra/ har ingen modulgrense)", () => {
    const w = tree({ "ops/tool/run.mjs": "export const run = 1;\n", "modules/user/src/use.ts": `import { run } from "../../../ops/tool/run.mjs";\n` });
    expect(w.isWired("ops/tool/run.mjs")).toBe(false);
    expect(w.isWired("modules/user/src/use.ts")).toBe(false);
  });
  it("dinglende symlinker i kildemapper og i infra hoppes over (ingen kast), og appen regnes som startet av infrastrukturen likevel", () => {
    const root = mkdtempSync(join(tmpdir(), "jx0-dangling-"));
    for (const [rel, text] of Object.entries({
      "modules/a/src/a.ts": "export const a = 1;\n",
      "apps/svc/src/main.ts": "export const m = 1;\n",
      "infra/docker-compose.yml": "services:\n  svc:\n    build: apps/svc\n",
      "config/program/components/.keep": "",
      "config/program/gates/.keep": "",
      "config/program/orl/.keep": ""
    })) {
      mkdirSync(join(root, rel.split("/").slice(0, -1).join("/")), { recursive: true });
      writeFileSync(join(root, rel), text);
    }
    symlinkSync(join(root, "finnes-ikke"), join(root, "modules/a/src/dinglende.ts"));
    symlinkSync(join(root, "finnes-ikke"), join(root, "infra/dinglende.yml"));
    expect(loadSourceFiles(root).map((s) => s.path)).toEqual(["apps/svc/src/main.ts", "infra/docker-compose.yml", "modules/a/src/a.ts"]);
    const real = realEnv(root);
    expect(real.hasOutsideImporter("apps/svc/src/main.ts")).toBe(true);
    expect(real.isFile("apps/svc/src/main.ts")).toBe(true);
    expect(real.isFile("apps/svc/src")).toBe(false);
    expect(real.isFile("apps/svc/src/dinglende.ts")).toBe(false);
  });
  it("parseDeps leser alle importformer: navngitt, omdøpt, default, blandet, namespace, side-effekt, tom klammeparentes, type-import, dynamisk import og require, og re-eksporter (navngitt, omdøpt, namespace, stjerne); kommentarer og lokale eksportlister er ingen avhengighet", () => {
    const NUL = String.fromCodePoint(0);
    const shape = (text: string): unknown[] => parseDeps(text).map((d) => ({ spec: d.spec, names: d.names === "all" ? "all" : [...d.names].sort(), reexport: d.reexport, ...(d.ns === undefined ? {} : { ns: d.ns }) }));
    expect(shape(`import { a, b as c } from "x";`)).toEqual([{ spec: "x", names: ["a", "b"], reexport: false }]);
    expect(shape(`import d from "x";`)).toEqual([{ spec: "x", names: ["default"], reexport: false }]);
    expect(shape(`import d, { a } from "x";`)).toEqual([{ spec: "x", names: ["a", "default"], reexport: false }]);
    expect(shape(`import * as ns from "x";`)).toEqual([{ spec: "x", names: "all", reexport: false }]);
    expect(shape(`import d, * as ns from "x";`)).toEqual([{ spec: "x", names: "all", reexport: false }]);
    expect(shape(`import "x";`)).toEqual([{ spec: "x", names: "all", reexport: false }]);
    expect(shape(`import {} from "x";`)).toEqual([{ spec: "x", names: "all", reexport: false }]);
    expect(shape(`import type { T } from "x";`)).toEqual([{ spec: "x", names: ["T"], reexport: false }]);
    expect(shape(`const m = await import("x");`)).toEqual([{ spec: "x", names: "all", reexport: false }]);
    expect(shape(`const m = require("x");`)).toEqual([{ spec: "x", names: "all", reexport: false }]);
    expect(shape(`export { a, b as c } from "x";`)).toEqual([{ spec: "x", names: [`a${NUL}a`, `b${NUL}c`], reexport: true }]);
    expect(shape(`export * from "x";`)).toEqual([{ spec: "x", names: "all", reexport: true }]);
    expect(shape(`export * as ns from "x";`)).toEqual([{ spec: "x", names: "all", reexport: true, ns: "ns" }]);
    expect(shape(`// import x from "y"\n/* import z from "w" */\nconst a = 1;\nexport { a };`)).toEqual([]);
  });
  it("ownExports: deklarasjoner, eksportlister (også omdøpt), default og typer; re-eksporter og kommentarer er ikke egne eksporter", () => {
    const names = (text: string): string[] => [...ownExports(text)].sort();
    expect(names("export const a = 1;\nexport function f() {}\nexport class C {}\nexport type T = 1;\nexport interface I {}\nexport enum E { X }\nexport async function g() {}\nexport let v = 1;")).toEqual(["C", "E", "I", "T", "a", "f", "g", "v"]);
    expect(names("const a = 1; const b = 2; export { a, b as bee };")).toEqual(["a", "bee"]);
    expect(names("export default function dflt() {}")).toEqual(["default", "dflt"]);
    expect(names("export default 1;")).toEqual(["default"]);
    expect(names(`export { a } from "x";\nexport * from "y";`)).toEqual([]);
    expect(names("// export const hidden = 1;\n/* export { z }; */")).toEqual([]);
  });
  it("det virkelige repoet: filer vaktene kjenner som koblet er det, mens en ikke-eksisterende eller intern fil aldri er det (P-A1)", () => {
    expect(env.hasOutsideImporter("modules/tasks/src/worker.ts")).toBe(true);
    expect(env.hasOutsideImporter("modules/core/src/never-exists-xyz.ts")).toBe(false);
    expect(env.hasOutsideImporter("modules/tasks/src/never-exists-xyz.ts")).toBe(false);
    expect(env.hasOutsideImporter("modules/finnes-ikke/src/x.ts")).toBe(false);
    expect(env.hasOutsideImporter("modules/tasks/package.json")).toBe(false);
    // isFile: en fil er en fil, en katalog og en sti som ikke finnes er det ikke
    expect(env.isFile("modules/core/test/wpjx0-matrix.test.ts")).toBe(true);
    expect(env.isFile("modules/core/test")).toBe(false);
    expect(env.isFile("modules/finnes-ikke/x.test.ts")).toBe(false);
  });
});
