import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MatrixError, PHASE_ORDER, PLAN_COVERAGE, STATUS_ORDER, formatReport, isLocked, loadMatrixDir, summarize } from "../jx-matrix-report.mjs";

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

  it("CLI: exit 0 med tekstrapport og med --json; exit 2 for ukjent valg, manglende rot og ødelagt matrise", () => {
    const { root } = fixtureDir();
    const text = cli("--root", root);
    expect(text.status).toBe(0);
    expect(text.stdout).toContain("8 krav i 4 filer");
    const json = cli("--root", root, "--json");
    expect(json.status).toBe(0);
    expect(JSON.parse(json.stdout)).toMatchObject({ total: 8, locked_count: 5 });
    expect(cli("--ukjent").status).toBe(2);
    expect(cli("--root").status).toBe(2);
    expect(cli("--root", "/finnes/ikke").status).toBe(2);
    expect(cli("--root", "/finnes/ikke").stderr).toContain("finnes ikke");
    const bad = fixtureDir({ G: [row("G-01", "FERDIG")] });
    expect(cli("--root", bad.root).status).toBe(2);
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
