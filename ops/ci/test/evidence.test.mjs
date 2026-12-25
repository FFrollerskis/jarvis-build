import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EVIDENCE_SCHEMA, REASONS, RESULT_STATUSES, TOTAL_EXIT, evidenceFileName, evidenceProblems, summarizeTotal, writeEvidence } from "../lib/evidence.mjs";
import { makeRoot } from "./helpers.mjs";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const row = (over = {}) => ({ id: "g-one", status: "PASSED", blocking: true, exit_code: 0, duration_ms: 12, variant: "primary", unmet: [], metrics: {}, reason: null, ...over });
const evidence = (over = {}, gates = [row()]) => ({
  schema: EVIDENCE_SCHEMA,
  generated_at: "2026-12-17T12:00:00.000Z",
  git: { sha: SHA, dirty: false, base_ref: "origin/main" },
  environment: "local",
  event: "local",
  selection: { only: [], job: null },
  total_status: summarizeTotal(gates),
  exit_code: TOTAL_EXIT[summarizeTotal(gates)],
  gates,
  node_version: "v22.1.0",
  platform: "linux",
  ...over
});

/** WP-OPS2b del B: bevisformatet ci-gates-evidence/v1 er LUKKET og konsistenssjekket. */
describe("summarizeTotal", () => {
  const t = (...statuses) => summarizeTotal(statuses.map((status) => ({ status })));
  it("FAILED dominerer alt, også INCOMPLETE", () => {
    expect(t("PASSED", "FAILED")).toBe("FAILED");
    expect(t("SKIPPED_UNMET", "FAILED", "PASSED_DEGRADED")).toBe("FAILED");
  });
  it("hopp, reservevariant og NOT_RUN gir INCOMPLETE, aldri PASSED", () => {
    expect(t("PASSED", "SKIPPED_UNMET")).toBe("INCOMPLETE");
    expect(t("PASSED", "PASSED_DEGRADED")).toBe("INCOMPLETE");
    expect(t("PASSED", "NOT_RUN")).toBe("INCOMPLETE");
  });
  it("tomt eller kun ikke-aktuelle porter er INCOMPLETE (ingenting ble bevist)", () => {
    expect(t()).toBe("INCOMPLETE");
    expect(t("NOT_APPLICABLE")).toBe("INCOMPLETE");
    expect(t("NOT_APPLICABLE", "NOT_APPLICABLE")).toBe("INCOMPLETE");
  });
  it("PASSED krever minst én kjørt port; ikke-aktuelle porter og tolerert rød skader ikke", () => {
    expect(t("PASSED")).toBe("PASSED");
    expect(t("PASSED", "NOT_APPLICABLE")).toBe("PASSED");
    expect(t("PASSED", "REPORT_ONLY_RED")).toBe("PASSED");
    expect(t("REPORT_ONLY_RED")).toBe("PASSED");
  });
  it("hver status er kjent", () => {
    expect([...RESULT_STATUSES].sort()).toEqual(["FAILED", "NOT_APPLICABLE", "NOT_RUN", "PASSED", "PASSED_DEGRADED", "REPORT_ONLY_RED", "SKIPPED_UNMET"]);
  });
});

describe("evidenceProblems", () => {
  it("godtar et gyldig bevis", () => {
    expect(evidenceProblems(evidence())).toEqual([]);
  });

  it.each([null, undefined, 5, "x", [], true])("avviser toppnivå %j", (value) => {
    expect(evidenceProblems(value)).toEqual(["beviset må være et objekt"]);
  });

  it("avviser ukjente og manglende nøkler", () => {
    expect(evidenceProblems({ ...evidence(), extra: 1 }).join()).toContain("ukjent nøkkel: extra");
    const rest = evidence();
    delete rest.platform;
    expect(evidenceProblems(rest).join()).toContain("mangler: platform");
  });

  it.each([
    ["schema", { schema: "ci-gates-evidence/v2" }, "schema må være"],
    ["tidsstempel", { generated_at: "i dag" }, "generated_at"],
    ["miljø", { environment: "gitlab" }, "environment"],
    ["hendelse", { event: "schedule" }, "event"],
    ["node", { node_version: "22" }, "node_version"],
    ["plattform", { platform: "Linux 6.1" }, "platform"],
    ["total", { total_status: "GREEN" }, "total_status må være"],
    ["exit", { exit_code: 0, total_status: "FAILED" }, "exit_code må være 1"]
  ])("avviser ugyldig %s", (_name, over, fragment) => {
    expect(evidenceProblems(evidence(over)).join("|")).toContain(fragment);
  });

  it("git: sha, dirty og base_ref", () => {
    expect(evidenceProblems(evidence({ git: { sha: "abc", dirty: false, base_ref: null } })).join()).toContain("git.sha");
    expect(evidenceProblems(evidence({ git: { sha: SHA, dirty: "ja", base_ref: null } })).join()).toContain("git.dirty");
    expect(evidenceProblems(evidence({ git: { sha: SHA, dirty: false, base_ref: "-x" } })).join()).toContain("git.base_ref");
    expect(evidenceProblems(evidence({ git: { sha: SHA, dirty: false, base_ref: "a b" } })).join()).toContain("git.base_ref");
    expect(evidenceProblems(evidence({ git: { sha: null, dirty: null, base_ref: null } }))).toEqual([]);
    expect(evidenceProblems(evidence({ git: { sha: SHA, dirty: false, base_ref: null, host: "x" } })).join()).toContain("git: ukjent nøkkel");
  });

  it("selection", () => {
    expect(evidenceProblems(evidence({ selection: { only: ["Bad Id"], job: null } })).join()).toContain("selection.only");
    expect(evidenceProblems(evidence({ selection: { only: ["finnes-ikke"], job: null } })).join()).toContain("finnes ikke blant portene");
    expect(evidenceProblems(evidence({ selection: { only: [], job: 5 } })).join()).toContain("selection.job");
  });

  it("gates må være en ikke-tom liste med unike id-er", () => {
    expect(evidenceProblems(evidence({ gates: [] })).join()).toContain("ikke-tom liste");
    expect(evidenceProblems(evidence({}, [row(), row()])).join()).toContain("duplisert id");
  });

  it.each([
    ["id", { id: "X" }, "ugyldig id"],
    ["status", { status: "GREEN" }, "ugyldig status"],
    ["blocking", { blocking: "ja" }, "blocking"],
    ["exit_code", { exit_code: 256 }, "exit_code må være"],
    ["exit_code negativ", { exit_code: -1 }, "exit_code må være"],
    ["varighet", { duration_ms: -1 }, "duration_ms"],
    ["varighet desimal", { duration_ms: 1.5 }, "duration_ms"],
    ["variant", { variant: "other" }, "variant"],
    ["unmet", { unmet: ["root"] }, "unmet"],
    ["metrics", { metrics: { Bad: 1 } }, "metrics"],
    ["metrics verdi", { metrics: { n: "1" } }, "metrics"],
    ["reason", { reason: "kaos" }, "reason"],
    ["ukjent nøkkel", { stdout: "x" }, "ukjent nøkkel"]
  ])("avviser ugyldig portfelt: %s", (_n, over, fragment) => {
    const gates = [row(over)];
    expect(evidenceProblems({ ...evidence({}, [row()]), gates }).join("|")).toContain(fragment);
  });

  it("statuskonsistens per rad", () => {
    const bad = (over, fragment) => {
      const gates = [row(over)];
      expect(evidenceProblems({ ...evidence({}, [row()]), gates, total_status: summarizeTotal(gates), exit_code: TOTAL_EXIT[summarizeTotal(gates)] }).join("|")).toContain(fragment);
    };
    bad({ status: "SKIPPED_UNMET", exit_code: null, unmet: [], reason: "unmet_needs" }, "minst én uoppfylt");
    bad({ status: "SKIPPED_UNMET", exit_code: 0, unmet: ["non_root"] }, "SKIPPED_UNMET kan ikke ha exit_code");
    bad({ status: "PASSED", exit_code: 1 }, "PASSED krever exit_code 0");
    bad({ status: "PASSED", exit_code: null }, "PASSED krever exit_code 0");
    bad({ status: "PASSED_DEGRADED", exit_code: 0, variant: "primary" }, "PASSED_DEGRADED krever variant fallback");
    bad({ status: "PASSED", exit_code: 0, variant: "fallback" }, "PASSED kan ikke være reservevarianten");
    bad({ status: "NOT_APPLICABLE", exit_code: 0 }, "kjørte ikke");
    bad({ status: "NOT_RUN", exit_code: null, duration_ms: 5 }, "kjørte ikke");
  });

  it("totalstatus må stemme med portene (ingen forfalsket grønn)", () => {
    const gates = [row({ status: "SKIPPED_UNMET", exit_code: null, unmet: ["tool:age"], reason: "unmet_needs" })];
    expect(evidenceProblems({ ...evidence({}, gates), total_status: "PASSED", exit_code: 0 }).join()).toContain("stemmer ikke med portene");
    expect(evidenceProblems(evidence({}, gates))).toEqual([]);
    expect(evidenceProblems(evidence({}, gates)).length).toBe(0);
    expect(evidence({}, gates).total_status).toBe("INCOMPLETE");
    expect(evidence({}, gates).exit_code).toBe(3);
  });

  it("alle begrunnelser er en lukket liste", () => {
    expect([...REASONS].sort()).toEqual(["exit_nonzero", "fallback_used", "interrupted", "metric_missing", "not_applicable", "not_run", "pnpm_entry_unusable", "ratchet_breached", "spawn_failed", "test_file_missing", "timeout", "tolerated_within_ratchet", "unmet_needs"]);
  });
});

describe("writeEvidence og filnavn", () => {
  it("skriver gyldig JSON atomisk og navnet er deterministisk (ingen sti-/brukerdata)", () => {
    const dir = join(makeRoot(), "ny", "mappe");
    const path = writeEvidence(dir, evidence());
    expect(path).toBe(join(dir, "ci-gates-evidence-20261217T120000Z-0123456789ab.json"));
    expect(evidenceProblems(JSON.parse(readFileSync(path, "utf8")))).toEqual([]);
    expect(readdirSync(dir)).toEqual(["ci-gates-evidence-20261217T120000Z-0123456789ab.json"]);
  });

  it("navnet bruker «nogit» uten sha", () => {
    expect(evidenceFileName(evidence({ git: { sha: null, dirty: null, base_ref: null } }))).toBe("ci-gates-evidence-20261217T120000Z-nogit.json");
  });

  it("nekter å skrive et ugyldig bevis (og skriver ingenting)", () => {
    const dir = join(makeRoot(), "ut");
    expect(() => writeEvidence(dir, { ...evidence(), total_status: "GREEN" })).toThrow("ugyldig bevis");
    expect(existsSync(dir)).toBe(false);
  });
});
