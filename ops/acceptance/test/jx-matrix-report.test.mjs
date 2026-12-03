import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { MatrixError, PHASE_ORDER, PINNED_COUNTS, PLAN_COVERAGE, STATUS_ORDER, formatReport, isLocked, loadMatrixDir, summarize } from "../jx-matrix-report.mjs";
import { guardedSkipFindings } from "./skip-guard.mjs";

/**
 * WP-JX0 (K2, JX0-05): rapporten over kravmatrisen. Ren node (ingen zod/ts). Testene bruker en liten fixtur-matrise med kjente tall (alle statuser, to WP-er, ett eierhull) og kjører i tillegg mot den ekte
 * matrisen: summene må stemme med de pinnede 102 radene, og «låst scope» må være nøyaktig alt utenom BUILT_* og NOT_TO_BUILD.
 */
const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const SCRIPT = join(ROOT, "ops/acceptance/jx-matrix-report.mjs");
const PINNED = { G: 5, NTB: 5, JX0: 7, JX1: 10, JX2: 11, JX3: 11, JX4: 11, JX5: 15, JX6: 11, JX7: 10, JX8: 6 };

const row = (id, status, wp = null, extra = {}) => ({ id, label_no: `rad ${id}`, status, wp, absence_terms: [], owner_gap: null, ...extra });
const FIXTURE = {
  G: [row("G-01", "GATED_BY_PLAN", "WP-JX0", { absence_terms: ["a_term"] }), row("G-02", "PARTIAL", "WP-JX0")],
  NTB: [row("NTB-01", "NOT_TO_BUILD")],
  JX3: [row("JX3-01", "NOT_BUILT", "WP-JX3a", { absence_terms: ["x_term", "y_term"] }), row("JX3-02", "BUILT_DORMANT"), row("JX3-03", "EXTERNAL", "WP-JX3a"), row("JX3-04", "BUILT_WIRED")],
  JX6: [row("JX6-04", "GATED_BY_PLAN", "WP-JX6a", { owner_gap: "EV-15 har ingen skjerv" })]
};
function fixtureDir(phases = FIXTURE) {
  const root = mkdtempSync(join(tmpdir(), "jx-report-"));
  const dir = join(root, "config/continuity/jx-matrix");
  mkdirSync(dir, { recursive: true });
  for (const [phase, rows] of Object.entries(phases)) writeFileSync(join(dir, `${phase}.json`), JSON.stringify({ schema_version: "1.0.0", phase, rows }));
  return { root, dir };
}
const cli = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", timeout: 60_000 });

describe("meta-vakt", () => {
  it("ingen av de vaktede testfilene har en deaktivert eller betinget test (de vokter hverandre)", () => {
    expect(guardedSkipFindings(ROOT)).toEqual([]);
  });
});

describe("jx-matrix-report: ren oppsummering", () => {
  const { dir } = fixtureDir();
  const s = summarize(loadMatrixDir(dir));

  it("tellinger per status, per fase og totalt stemmer med fixturen", () => {
    expect(s.total).toBe(8);
    expect(s.by_status).toEqual({ BUILT_WIRED: 1, BUILT_DORMANT: 1, PARTIAL: 1, NOT_BUILT: 1, EXTERNAL: 1, GATED_BY_PLAN: 2, NOT_TO_BUILD: 1 });
    expect(Object.keys(s.by_phase)).toEqual(["G", "NTB", "JX3", "JX6"]);
    expect(s.by_phase["JX3"]).toMatchObject({ total: 4, locked: 2 });
    expect(s.by_phase["G"]).toMatchObject({ total: 2, locked: 2 });
    expect(s.by_phase["NTB"]).toMatchObject({ total: 1, locked: 0 });
  });

  it("planens dekket/delvis/mangler/utgår AVLEDES av statusen (fire ord, ingen egen kolonne)", () => {
    expect(PLAN_COVERAGE).toEqual({ BUILT_WIRED: "dekket", BUILT_DORMANT: "dekket", PARTIAL: "delvis", NOT_BUILT: "mangler", EXTERNAL: "mangler", GATED_BY_PLAN: "mangler", NOT_TO_BUILD: "utgår" });
    expect(s.plan).toEqual({ dekket: 2, delvis: 1, mangler: 4, utgår: 1 });
    expect(Object.values(s.plan).reduce((a, b) => a + b, 0)).toBe(s.total);
  });

  it("låst scope er alt utenom BUILT_* og NOT_TO_BUILD, og står per WP (rader uten WP i egen gruppe)", () => {
    expect(isLocked("PARTIAL")).toBe(true);
    expect(isLocked("NOT_BUILT")).toBe(true);
    expect(isLocked("EXTERNAL")).toBe(true);
    expect(isLocked("GATED_BY_PLAN")).toBe(true);
    expect(isLocked("BUILT_WIRED")).toBe(false);
    expect(isLocked("BUILT_DORMANT")).toBe(false);
    expect(isLocked("NOT_TO_BUILD")).toBe(false);
    expect(s.locked_count).toBe(5);
    expect(s.locked.map((r) => r.id)).toEqual(["G-01", "G-02", "JX3-01", "JX3-03", "JX6-04"]);
    expect(s.by_wp["WP-JX0"]).toMatchObject({ total: 2, locked: 2 });
    expect(s.by_wp["WP-JX3a"]).toMatchObject({ total: 2, locked: 2 });
    expect(s.by_wp["WP-JX6a"]).toMatchObject({ total: 1, locked: 1 });
    expect(s.by_wp["(ingen WP)"]).toMatchObject({ total: 3, locked: 0 });
    expect(Object.values(s.by_wp).reduce((a, w) => a + w.locked, 0)).toBe(s.locked_count);
    expect(Object.keys(s.by_wp)).toEqual([...Object.keys(s.by_wp)].sort());
  });

  it("eierhull og antall absence_terms rapporteres", () => {
    expect(s.owner_gaps).toEqual([{ id: "JX6-04", gap: "EV-15 har ingen skjerv" }]);
    expect(s.absence_terms).toBe(3);
  });

  it("rapporten er deterministisk og uavhengig av radrekkefølgen, og teksten har tallene", () => {
    const shuffled = { ...FIXTURE, JX3: [...FIXTURE.JX3].reverse() };
    expect(summarize(shuffled)).toEqual(s);
    const text = formatReport(s);
    expect(text).toBe(formatReport(s));
    expect(text).toContain("8 krav i 4 filer");
    expect(text).toContain("dekket 2, delvis 1, mangler 4, utgår 1");
    expect(text).toContain("Låst scope (alt utenom BUILT_* og NOT_TO_BUILD): 5 av 8");
    expect(text).toContain("WP-JX3a");
    expect(text).toContain("JX6-04: EV-15 har ingen skjerv");
    expect(text).toContain("bevisst ikke oppgitt");
  });

  it("fasene og statusene er pinnet (ny status eller fase krever en bevisst endring her og i testbiblioteket)", () => {
    expect(STATUS_ORDER).toEqual(["BUILT_WIRED", "BUILT_DORMANT", "PARTIAL", "NOT_BUILT", "EXTERNAL", "GATED_BY_PLAN", "NOT_TO_BUILD"]);
    expect(PHASE_ORDER).toEqual(["G", "NTB", "JX0", "JX1", "JX2", "JX3", "JX4", "JX5", "JX6", "JX7", "JX8"]);
  });
});

describe("jx-matrix-report: lasting og kommandolinje", () => {
  it("manglende mappe, ugyldig JSON, ukjent status, ukjent fase og tomme mapper kaster MatrixError (aldri en stille tom rapport)", () => {
    expect(() => loadMatrixDir("/finnes/ikke/matrise")).toThrow(MatrixError);
    const empty = fixtureDir({});
    expect(() => loadMatrixDir(empty.dir)).toThrow(/ingen fasefiler/);
    const badStatus = fixtureDir({ G: [row("G-01", "VERIFIED")] });
    expect(() => loadMatrixDir(badStatus.dir)).toThrow(/ukjent status/);
    const badPhase = fixtureDir({ JX9: [row("JX9-01", "PARTIAL")] });
    expect(() => loadMatrixDir(badPhase.dir)).toThrow(/ukjent fase/);
    const broken = fixtureDir({});
    writeFileSync(join(broken.dir, "G.json"), "{ ikke json");
    expect(() => loadMatrixDir(broken.dir)).toThrow(/ugyldig JSON/);
    const noRows = fixtureDir({});
    writeFileSync(join(noRows.dir, "G.json"), JSON.stringify({ phase: "G" }));
    expect(() => loadMatrixDir(noRows.dir)).toThrow(/mangler «rows»/);
    const noId = fixtureDir({ G: [{ status: "PARTIAL" }] });
    expect(() => loadMatrixDir(noId.dir)).toThrow(/mangler id/);
  });

  it("CLI: exit 0 med tekstrapport og med --json (full matrise); exit 2 for ukjent valg, manglende rot og ødelagt matrise", () => {
    const { root } = fullFixture();
    const text = cli("--root", root);
    expect(text.status).toBe(0);
    expect(text.stdout).toContain("102 krav i 11 filer");
    const json = cli("--root", root, "--json");
    expect(json.status).toBe(0);
    expect(JSON.parse(json.stdout)).toMatchObject({ total: 102, locked_count: 97 });
    expect(cli("--ukjent").status).toBe(2);
    expect(cli("--root").status).toBe(2);
    expect(cli("--root", "/finnes/ikke").status).toBe(2);
    expect(cli("--root", "/finnes/ikke").stderr).toContain("finnes ikke");
    const bad = fixtureDir({ G: [row("G-01", "FERDIG")] });
    expect(cli("--root", bad.root).status).toBe(2);
  });

  it("en fasefil som ikke er et objekt med rader (null, matrise, tekst, «rows» som ikke er en liste) og en rad som ikke er et objekt med id (null, tekst, id som ikke er tekst) kaster MatrixError, aldri en annen feil", () => {
    for (const content of ["null", "[]", '"tekst"', "7", JSON.stringify({ phase: "G", rows: "x" }), JSON.stringify({ phase: "G", rows: { 0: 1 } })]) {
      const t = fixtureDir({});
      writeFileSync(join(t.dir, "G.json"), content);
      expect(() => loadMatrixDir(t.dir), content).toThrow(/mangler «rows»/);
    }
    for (const badRow of [null, "G-01", 5, { id: 5, status: "PARTIAL" }, { status: "PARTIAL" }]) {
      const t = fixtureDir({});
      writeFileSync(join(t.dir, "G.json"), JSON.stringify({ schema_version: "1.0.0", phase: "G", rows: [badRow] }));
      expect(() => loadMatrixDir(t.dir), JSON.stringify(badRow)).toThrow(/en rad mangler id/);
    }
  });

  it("eierhull-seksjonen står i teksten bare når det finnes eierhull, og rader med samme id beholder inndata-rekkefølgen (stabil sortering)", () => {
    const noGap = summarize({ G: [row("G-01", "PARTIAL", "WP-JX0")] });
    expect(noGap.owner_gaps).toEqual([]);
    expect(formatReport(noGap)).not.toContain("Eierhull");
    expect(formatReport(summarize(FIXTURE))).toContain("Eierhull (ingen komponent i programindeksen eier funksjonen): 1");
    const dup = summarize({ G: [row("G-01", "PARTIAL", "WP-A"), row("G-01", "NOT_BUILT", "WP-B")] });
    expect(dup.locked.map((r) => r.wp)).toEqual(["WP-A", "WP-B"]);
  });

  it("en kommando-sti som ikke kan løses (argv[1] finnes ikke) gjør at modulen aldri kjører kommandoen: ingen utdata, exit 0", () => {
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", `process.argv[1] = "/finnes/ikke/rapport.mjs"; await import(${JSON.stringify(pathToFileURL(SCRIPT).href)}); console.log("importert")`], { encoding: "utf8", timeout: 60_000 });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toBe("importert\n");
    expect(res.stderr).toBe("");
  });
});

/** En FULL fixtur: alle 11 fasefiler med pinnet antall rader (id-ene genereres), valgfritt endret per fase. */
const idsOf = (phase) => Array.from({ length: PINNED[phase] }, (_, i) => `${phase}-${String(i + 1).padStart(2, "0")}`);
const fullPhases = () => Object.fromEntries(Object.keys(PINNED).map((p) => [p, idsOf(p).map((id) => row(id, id.startsWith("NTB-") ? "NOT_TO_BUILD" : "PARTIAL", id.startsWith("NTB-") ? null : "WP-JX0"))]));
const fullFixture = (change = (p) => p) => fixtureDir(change(fullPhases()));

describe("jx-matrix-report: kommandoen er pinnet og aldri stille tom (11 filer, 102 rader)", () => {
  it("en full matrise gir exit 0 og «102 krav i 11 filer»; pinnet antall per fase eksporteres og stemmer med testens", () => {
    expect(PINNED_COUNTS).toEqual(PINNED);
    expect(Object.values(PINNED_COUNTS).reduce((a, b) => a + b, 0)).toBe(102);
    const { root } = fullFixture();
    const res = cli("--root", root);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("102 krav i 11 filer");
  });
  it("en manglende fasefil gir exit 2 og en feilmelding (aldri «87 krav i 10 filer» med exit 0)", () => {
    for (const phase of Object.keys(PINNED)) {
      const { root, dir } = fullFixture();
      rmSync(join(dir, `${phase}.json`));
      const res = cli("--root", root);
      expect(res.status, phase).toBe(2);
      expect(res.stdout, phase).toBe("");
      expect(res.stderr, phase).toContain(`${phase}.json`);
      expect(res.stderr, phase).toContain("mangler");
    }
    const { root } = fixtureDir(fullPhases());
    expect(cli("--root", root, "--json").status).toBe(0);
  });
  it("feil antall rader (én for få, én for mange), en dublett eller en ukjent id i en fase gir exit 2 med fase og pinnet tall", () => {
    const tooFew = fullFixture((p) => ({ ...p, JX3: p.JX3.slice(1) }));
    const a = cli("--root", tooFew.root);
    expect(a.status).toBe(2);
    expect(a.stderr).toContain("JX3");
    expect(a.stderr).toContain("10 rader");
    expect(a.stderr).toContain("pinnet");
    const tooMany = fullFixture((p) => ({ ...p, G: [...p.G, row("G-06", "PARTIAL", "WP-JX0")] }));
    expect(cli("--root", tooMany.root).status).toBe(2);
    expect(cli("--root", tooMany.root).stderr).toContain("6 rader");
    const dup = fullFixture((p) => ({ ...p, JX2: [...p.JX2.slice(0, 10), { ...p.JX2[0] }] }));
    const d = cli("--root", dup.root);
    expect(d.status).toBe(2);
    expect(d.stderr).toMatch(/JX2-01|JX2-11/);
    const moved = fullFixture((p) => ({ ...p, JX4: [...p.JX4.slice(0, 10), row("JX5-99", "PARTIAL", "WP-JX0")] }));
    expect(cli("--root", moved.root).status).toBe(2);
  });
  it("et kall via en symlink til kommandoen skriver rapporten (entrypoint via realpath), også med en symlink til en symlink", () => {
    const { root } = fullFixture();
    const dir = mkdtempSync(join(tmpdir(), "jx-report-link-"));
    const link = join(dir, "rapport-lenke.mjs");
    symlinkSync(SCRIPT, link);
    const viaLink = spawnSync(process.execPath, [link, "--root", root], { encoding: "utf8", timeout: 60_000 });
    expect(viaLink.status, viaLink.stderr).toBe(0);
    expect(viaLink.stdout).toContain("102 krav i 11 filer");
    const link2 = join(dir, "lenke-til-lenke.mjs");
    symlinkSync(link, link2);
    const viaLink2 = spawnSync(process.execPath, [link2, "--root", root, "--json"], { encoding: "utf8", timeout: 60_000 });
    expect(viaLink2.status, viaLink2.stderr).toBe(0);
    expect(JSON.parse(viaLink2.stdout).total).toBe(102);
    // en symlink til en matrise som mangler en fil feiler like høylytt som et direkte kall
    const { root: broken, dir: brokenDir } = fullFixture();
    rmSync(join(brokenDir, "JX8.json"));
    expect(spawnSync(process.execPath, [link, "--root", broken], { encoding: "utf8", timeout: 60_000 }).status).toBe(2);
  });
  it("importert som modul kjører kommandoen aldri (ingen utdata og ingen exit-kode som bivirkning)", () => {
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(SCRIPT).href)}); console.log("importert")`], { encoding: "utf8", timeout: 60_000 });
    expect(res.status).toBe(0);
    expect(res.stdout).toBe("importert\n");
    expect(res.stderr).toBe("");
  });
});

describe("jx-matrix-report mot den ekte matrisen", () => {
  const phases = loadMatrixDir(join(ROOT, "config/continuity/jx-matrix"));
  const s = summarize(phases);
  it("102 rader med pinnet antall per fase; statustellingene summerer til totalen", () => {
    expect(s.total).toBe(102);
    expect(Object.fromEntries(Object.entries(s.by_phase).map(([p, e]) => [p, e.total]))).toEqual(PINNED);
    expect(Object.values(s.by_status).reduce((a, b) => a + b, 0)).toBe(102);
    expect(Object.values(s.plan).reduce((a, b) => a + b, 0)).toBe(102);
  });
  it("låst scope = alt utenom BUILT_* og NOT_TO_BUILD, og NOT_TO_BUILD er nøyaktig de fem NTB-radene", () => {
    expect(s.by_status.NOT_TO_BUILD).toBe(5);
    expect(s.locked_count).toBe(102 - s.by_status.BUILT_WIRED - s.by_status.BUILT_DORMANT - s.by_status.NOT_TO_BUILD);
    expect(s.locked.every((r) => !r.status.startsWith("BUILT_") && r.status !== "NOT_TO_BUILD")).toBe(true);
    expect(Object.values(s.by_wp).reduce((a, w) => a + w.locked, 0)).toBe(s.locked_count);
    expect(s.locked_count).toBeGreaterThan(60);
  });
  it("CLI mot repoet: exit 0 og samme tall som den rene oppsummeringen (--json)", () => {
    const r = cli("--json");
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(JSON.parse(JSON.stringify(s)));
    expect(readFileSync(SCRIPT, "utf8")).not.toMatch(/from ["'](?:zod|pg)["']/);
  });
});
