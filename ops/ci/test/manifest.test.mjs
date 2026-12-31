import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ManifestError, argv0Basename, effectiveNeeds, loadManifest, manifestProblems, placeholdersIn } from "../lib/manifest.mjs";
import { gate, makeRoot, manifestOf, writeFile } from "./helpers.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const REAL = JSON.parse(readFileSync(join(ROOT, "config/ci/gates.json"), "utf8"));
const codes = (m) => manifestProblems(m).map((p) => p.code);
const withGate = (overrides, jobs) => manifestOf([gate(overrides)], jobs);

/** WP-OPS2b del B: portmanifestets LUKKEDE validator. Hver feilkode har en negativ test (og er mutantmål). */
describe("det ekte manifestet (config/ci/gates.json)", () => {
  it("er gyldig", () => {
    expect(manifestProblems(REAL)).toEqual([]);
    expect(() => loadManifest(join(ROOT, "config/ci/gates.json"))).not.toThrow();
  });

  it("har de forventede portene, i en fast rekkefølge, og fire CI-jobber (forsyningsjobben er egen)", () => {
    expect(REAL.gates.map((g) => g.id)).toEqual(["dependency-check", "install-scripts", "supply-risk", "sbom", "backup-tooling-present", "containment", "program-index-report", "schema-classes", "lint", "typecheck", "test", "test-system", "windows-git-auth", "gitleaks"]);
    expect(Object.keys(REAL.jobs)).toEqual(["build-test", "windows-git-auth", "gitleaks", "supply-chain"]);
    expect(REAL.gates.filter((g) => g.job === "supply-chain").map((g) => g.id)).toEqual(["dependency-check", "supply-risk"]);
  });

  it("alle porter er blokkerende (ingen report_only, ingen toleransetak i gitleaks)", () => {
    for (const g of REAL.gates) expect(g, g.id).toMatchObject({ status: "active", blocking: true });
    const gitleaks = REAL.gates.find((g) => g.id === "gitleaks");
    expect(gitleaks.ratchet).toBeUndefined();
    expect(gitleaks.reason).toBeUndefined();
  });

  it("ingen port bruker shell, og ingen kjører et program utenom node/pnpm/gitleaks", () => {
    for (const g of REAL.gates) expect(["node", "pnpm", "gitleaks"], g.id).toContain(g.argv[0]);
  });

  it("dependency-check og supply-risk er kun for pull_request (og lokalt); test-system kun lokalt og uten CI-kobling", () => {
    const by = Object.fromEntries(REAL.gates.map((g) => [g.id, g]));
    expect(by["dependency-check"].on).toEqual(["pull_request", "local"]);
    expect(by["supply-risk"].on).toEqual(["pull_request", "local"]);
    expect(by["test-system"].on).toEqual(["local"]);
    expect(by["test-system"].job).toBeNull();
    expect(by["test-system"].ci).toBeUndefined();
  });

  it("test-porten krever alt som ellers gir en stille lokal grønn (ikke-rot, historikk, base, backup-verktøy)", () => {
    const need = REAL.gates.find((g) => g.id === "test").needs;
    for (const n of ["non_root", "git_history", "git_base_ref", "tool:age", "tool:age-keygen", "tool:pg_dump", "tool:pg_restore", "tool:pg_dumpall", "tool:psql"]) expect(need).toContain(n);
  });

  it("gitleaks krever git_history: en grunn klone gir falske funn (første måling ga 154 mot 2 i en full klone) og skal gi SKIPPED_UNMET, aldri et tall", () => {
    expect(REAL.gates.find((g) => g.id === "gitleaks").needs).toContain("git_history");
  });

  it("jobbfrister er minst 5 min over hver ports frist (testet av validatoren)", () => {
    for (const g of REAL.gates) if (g.job) expect(g.timeout_minutes + 5, g.id).toBeLessThanOrEqual(REAL.jobs[g.job].timeout_minutes);
  });
});

describe("manifestProblems: ugyldig data gir funnrader, aldri unntak", () => {
  it.each([null, undefined, 5, "x", [], true])("toppnivå %j", (value) => {
    expect(codes(value)).toEqual(["schema"]);
  });

  it("ukjent nøkkel og feil schema", () => {
    expect(codes({ ...manifestOf([gate()]), extra: 1 })).toContain("unknown_key");
    expect(codes({ ...manifestOf([gate()]), schema: "ci-gates/v2" })).toContain("schema");
  });

  it("jobs må være et ikke-tomt objekt med gyldige navn og frister", () => {
    expect(codes(manifestOf([gate()], {}))).toContain("jobs_invalid");
    expect(codes(manifestOf([gate()], { "Job A": { timeout_minutes: 60 } }))).toContain("jobs_invalid");
    expect(codes(manifestOf([gate()], { "job-a": { timeout_minutes: 0 } }))).toContain("jobs_invalid");
    expect(codes(manifestOf([gate()], { "job-a": { timeout_minutes: 361 } }))).toContain("jobs_invalid");
    expect(codes(manifestOf([gate()], { "job-a": { timeout_minutes: 60, x: 1 } }))).toContain("unknown_key");
  });

  it("gates må være en ikke-tom liste av objekter", () => {
    expect(codes({ ...manifestOf([]), gates: [] })).toContain("schema");
    expect(codes({ ...manifestOf([]), gates: "x" })).toContain("schema");
    expect(codes(manifestOf([5]))).toContain("schema");
  });

  it("id: format og duplikat", () => {
    expect(codes(withGate({ id: "A" }))).toContain("gate_id_invalid");
    expect(codes(withGate({ id: "a" }))).toContain("gate_id_invalid");
    expect(codes(withGate({ id: 5 }))).toContain("gate_id_invalid");
    expect(codes(manifestOf([gate(), gate()]))).toContain("gate_id_duplicate");
  });

  it("title", () => {
    expect(codes(withGate({ title: "x" }))).toContain("title_invalid");
    expect(codes(withGate({ title: "x".repeat(161) }))).toContain("title_invalid");
    expect(codes(withGate({ title: "a\nb c" }))).toContain("title_invalid");
  });

  it("argv: form, shell-programmer og plassholdere", () => {
    expect(codes(withGate({ argv: [] }))).toContain("argv_invalid");
    expect(codes(withGate({ argv: "node x" }))).toContain("argv_invalid");
    expect(codes(withGate({ argv: ["node", 5] }))).toContain("argv_invalid");
    expect(codes(withGate({ argv: ["node", ""] }))).toContain("argv_invalid");
    expect(codes(withGate({ argv: ["/usr/bin/node", "x"] }))).toContain("argv_invalid");
    expect(codes(withGate({ argv: ["-x", "y"] }))).toContain("argv_invalid");
    for (const shell of ["sh", "bash", "zsh", "dash", "cmd", "powershell", "pwsh", "env", "xargs", "sudo", "su", "busybox", "BASH", "bash.exe", "cmd.exe"]) {
      expect(codes(withGate({ argv: [shell, "-c", "true"] })), shell).toContain("argv_shell");
    }
    expect(codes(withGate({ argv: ["node", "{nope}"] }))).toContain("argv_placeholder");
    expect(codes(withGate({ argv: ["node", "a{b"] }))).toContain("argv_placeholder");
    expect(codes(withGate({ argv: ["node", "{root}/x", "{tool_root}", "{base_ref}"] }))).toEqual([]);
  });

  it("job må være null eller en kjent jobb, og porter med job krever ci", () => {
    expect(codes(withGate({ job: "ukjent" }))).toContain("job_unknown");
    expect(codes(withGate({ job: 5 }))).toContain("job_unknown");
    expect(codes(withGate({ job: "job-a" }))).toContain("ci_invalid");
    expect(codes(withGate({ job: "job-a", ci: { step_name: "Steg" } }))).toEqual([]);
    expect(codes(withGate({ job: null, ci: { step_name: "Steg" } }))).toContain("ci_invalid");
  });

  it("status og blocking må henge sammen", () => {
    expect(codes(withGate({ status: "maybe" }))).toContain("status_invalid");
    expect(codes(withGate({ blocking: false }))).toContain("blocking_mismatch");
    expect(codes(withGate({ blocking: "yes" }))).toContain("blocking_mismatch");
    expect(codes(withGate({ status: "report_only", blocking: true, reason: "x".repeat(30), ratchet: { metric: "n", max: 1 }, metrics: [{ name: "n", regex: "(\\d+)", absent_means: 0 }] }))).toContain("blocking_mismatch");
  });

  it("report_only krever begrunnelse og ratchet", () => {
    const base = { status: "report_only", blocking: false, metrics: [{ name: "n", regex: "(\\d+)", absent_means: 0 }], ratchet: { metric: "n", max: 1 } };
    expect(codes(withGate({ ...base, reason: "x".repeat(30) }))).toEqual([]);
    expect(codes(withGate({ ...base }))).toContain("reason_missing");
    expect(codes(withGate({ ...base, reason: "kort" }))).toContain("reason_missing");
    const noRatchet = { ...base };
    delete noRatchet.ratchet;
    expect(codes(withGate({ ...noRatchet, reason: "x".repeat(30) }))).toContain("ratchet_invalid");
  });

  it("needs: kun kjente forutsetninger uten duplikater", () => {
    expect(codes(withGate({ needs: ["non_root", "git_history", "git_base_ref", "tool:age"] }))).toEqual([]);
    expect(codes(withGate({ needs: ["root"] }))).toContain("needs_invalid");
    expect(codes(withGate({ needs: ["tool:"] }))).toContain("needs_invalid");
    expect(codes(withGate({ needs: ["tool:A B"] }))).toContain("needs_invalid");
    expect(codes(withGate({ needs: ["non_root", "non_root"] }))).toContain("needs_invalid");
    expect(codes(withGate({ needs: "non_root" }))).toContain("needs_invalid");
  });

  it("frister og hendelser", () => {
    expect(codes(withGate({ timeout_minutes: 0 }))).toContain("timeout_invalid");
    expect(codes(withGate({ timeout_minutes: 1.5 }))).toContain("timeout_invalid");
    expect(codes(withGate({ timeout_minutes: 361 }))).toContain("timeout_invalid");
    expect(codes(withGate({ job: "job-a", ci: { step_name: "Steg" }, timeout_minutes: 58 }))).toContain("timeout_invalid");
    expect(codes(withGate({ job: "job-a", ci: { step_name: "Steg" }, timeout_minutes: 55 }))).toEqual([]);
    expect(codes(withGate({ on: [] }))).toContain("on_invalid");
    expect(codes(withGate({ on: ["cron"] }))).toContain("on_invalid");
    expect(codes(withGate({ on: ["local", "local"] }))).toContain("on_invalid");
  });

  it("fallback: delmengde av needs, samme program, gyldig argv", () => {
    const ok = { needs: ["non_root"], fallback: { when_unmet: ["non_root"], argv: ["node", "{root}/ok.mjs", "--static"] } };
    expect(codes(withGate(ok))).toEqual([]);
    expect(codes(withGate({ ...ok, fallback: { when_unmet: ["git_history"], argv: ["node", "x"] } }))).toContain("fallback_invalid");
    expect(codes(withGate({ ...ok, fallback: { when_unmet: [], argv: ["node", "x"] } }))).toContain("fallback_invalid");
    expect(codes(withGate({ ...ok, fallback: { when_unmet: ["non_root"], argv: ["pnpm", "x"] } }))).toContain("fallback_invalid");
    expect(codes(withGate({ ...ok, fallback: { when_unmet: ["non_root"], argv: ["node", "{x}"] } }))).toContain("argv_placeholder");
    expect(codes(withGate({ ...ok, fallback: { when_unmet: ["non_root"], argv: ["node", "x"], extra: 1 } }))).toContain("unknown_key");
    expect(codes(withGate({ ...ok, fallback: "x" }))).toContain("fallback_invalid");
  });

  it("metrics og ratchet", () => {
    const metric = { name: "n", regex: "(\\d+)", absent_means: null };
    expect(codes(withGate({ metrics: [metric], ratchet: { metric: "n", max: 0 } }))).toEqual([]);
    expect(codes(withGate({ metrics: [] }))).toContain("metrics_invalid");
    expect(codes(withGate({ metrics: [{ ...metric, regex: "(" }] }))).toContain("metrics_invalid");
    expect(codes(withGate({ metrics: [{ ...metric, regex: "\\d+" }] }))).toContain("metrics_invalid");
    expect(codes(withGate({ metrics: [{ ...metric, regex: "(a)(b)" }] }))).toContain("metrics_invalid");
    expect(codes(withGate({ metrics: [{ ...metric, absent_means: "0" }] }))).toContain("metrics_invalid");
    expect(codes(withGate({ metrics: [{ ...metric, name: "N!" }] }))).toContain("metrics_invalid");
    expect(codes(withGate({ metrics: [metric, metric] }))).toContain("metrics_invalid");
    expect(codes(withGate({ metrics: [{ ...metric, extra: 1 }] }))).toContain("unknown_key");
    expect(codes(withGate({ metrics: [metric], ratchet: { metric: "annet", max: 0 } }))).toContain("ratchet_invalid");
    expect(codes(withGate({ metrics: [metric], ratchet: { metric: "n", max: -1 } }))).toContain("ratchet_invalid");
    expect(codes(withGate({ metrics: [metric], ratchet: { metric: "n", max: 0, extra: 1 } }))).toContain("unknown_key");
    expect(codes(withGate({ ratchet: { metric: "n", max: 0 } }))).toContain("ratchet_invalid");
  });

  it("ci-blokken: navn, replaces/if/env", () => {
    const base = { job: "job-a" };
    expect(codes(withGate({ ...base, ci: { step_name: "x" } }))).toContain("ci_invalid");
    expect(codes(withGate({ ...base, ci: { step_name: "Med: kolon" } }))).toContain("ci_invalid");
    expect(codes(withGate({ ...base, ci: { step_name: "Med # hash" } }))).toContain("ci_invalid");
    expect(codes(withGate({ ...base, ci: { step_name: "Steg", replaces: 5 } }))).toContain("ci_invalid");
    expect(codes(withGate({ ...base, ci: { step_name: "Steg", if: 5 } }))).toContain("ci_invalid");
    expect(codes(withGate({ ...base, ci: { step_name: "Steg", env: { liten: "x" } } }))).toContain("ci_invalid");
    expect(codes(withGate({ ...base, ci: { step_name: "Steg", extra: 1 } }))).toContain("unknown_key");
  });

  it("ci.if og ci.env er lukkede sett: kun base-referansen for dependency-porten", () => {
    const ci = (over) => codes(withGate({ job: "job-a", ci: { step_name: "Steg", ...over } }));
    expect(ci({ if: "github.event_name == 'pull_request'" })).toEqual([]);
    expect(ci({ if: "github.event_name == 'pull_request' && !cancelled()" })).toEqual([]);
    expect(ci({ env: { JARVIS_CI_BASE_REF: "refs/remotes/origin/${{ github.base_ref }}" } })).toEqual([]);
    // Uten full sti kunne en tag `origin/<base>` skygge basen.
    expect(ci({ env: { JARVIS_CI_BASE_REF: "origin/${{ github.base_ref }}" } })).toContain("ci_invalid");
    for (const expression of ["false", "true", "always()", "!cancelled()", "github.event_name == 'push'", "github.event_name == 'pull_request' && false", "github.event_name == 'pull_request' && always()"]) expect(ci({ if: expression }), expression).toContain("ci_invalid");
    for (const env of [
      {},
      { STOR_NOKKEL: "x" },
      { NODE_OPTIONS: "--no-warnings" },
      { JARVIS_CI_BASE_REF: "${{ toJSON(secrets) }}" },
      { JARVIS_CI_BASE_REF: "${{ github.token }}" },
      { JARVIS_CI_BASE_REF: "${{ toJSON(github.event) }}" },
      { JARVIS_CI_BASE_REF: "refs/remotes/origin/${{ github.base_ref }}", NODE_OPTIONS: "x" }
    ]) expect(ci({ env }), JSON.stringify(env)).toContain("ci_invalid");
  });

  it("ukjente nøkler på en port", () => {
    expect(codes(withGate({ surprise: 1 }))).toContain("unknown_key");
  });
});

describe("hjelpere", () => {
  it("argv0Basename fjerner katalog og .exe/.cmd", () => {
    expect(argv0Basename("C:\\x\\Bash.EXE")).toBe("bash");
    expect(argv0Basename("/usr/bin/sh")).toBe("sh");
    expect(argv0Basename("node")).toBe("node");
  });

  it("placeholdersIn finner plassholdere", () => {
    expect(placeholdersIn("a {root} b {tool_root}{x}")).toEqual(["root", "tool_root", "x"]);
    expect(placeholdersIn("ingen")).toEqual([]);
  });

  it("effectiveNeeds legger til tool:<program> for alt utenom node, uten duplikat", () => {
    expect(effectiveNeeds({ argv: ["node", "x"], needs: [] })).toEqual([]);
    expect(effectiveNeeds({ argv: ["pnpm", "x"], needs: ["non_root"] })).toEqual(["non_root", "tool:pnpm"]);
    expect(effectiveNeeds({ argv: ["pnpm", "x"], needs: ["tool:pnpm"] })).toEqual(["tool:pnpm"]);
  });
});

describe("loadManifest", () => {
  it("kaster ManifestError for ulesbar JSON og ugyldig manifest, aldri en delvis lastet", () => {
    const root = makeRoot();
    writeFile(root, "a.json", "{ikke json");
    writeFile(root, "b.json", JSON.stringify({ schema: "ci-gates/v1", jobs: {}, gates: [] }));
    expect(() => loadManifest(join(root, "a.json"))).toThrow(ManifestError);
    expect(() => loadManifest(join(root, "a.json"))).toThrow("manifest_unreadable");
    expect(() => loadManifest(join(root, "b.json"))).toThrow("manifest_invalid");
    expect(() => loadManifest(join(root, "mangler.json"))).toThrow("manifest_unreadable");
  });
});
