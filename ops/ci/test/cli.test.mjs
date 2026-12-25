import { spawn as spawnAsync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { detectEvent, main } from "../lib/cli.mjs";
import { evidenceProblems } from "../lib/evidence.mjs";
import { PROBES_OK, gate, killIfAlive, localEnv, makeRoot, manifestOf, seedScripts, sink, waitForPid, waitGone, writeFile } from "./helpers.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const NO_GIT = () => ({ sha: null, dirty: null });

function setup(gates, jobs) {
  const root = seedScripts(makeRoot("ci-cli-"));
  const manifest = writeFile(root, "gates.json", JSON.stringify(manifestOf(gates, jobs)));
  return { root, manifest, evidence: join(root, "ev") };
}
async function run(argv, over = {}) {
  const stdout = sink();
  const stderr = sink();
  const code = await main(argv, { stdout, stderr, env: {}, probes: PROBES_OK, noSignals: true, relay: null, gitFacts: NO_GIT, ...over });
  return { code, out: stdout.text(), err: stderr.text() };
}
const evidenceOf = (dir) => {
  const files = readdirSync(dir);
  expect(files).toHaveLength(1);
  const parsed = JSON.parse(readFileSync(join(dir, files[0]), "utf8"));
  expect(evidenceProblems(parsed)).toEqual([]);
  return parsed;
};

/** WP-OPS2b del B: kommandolinjen og exit-kontrakten 0/1/2/3. Hver rad i «Exit»-tabellen i runbooken har en test her. */
describe("exit 2: bruksfeil og ugyldig inndata", () => {
  it("--help gir USAGE og exit 0", async () => {
    const r = await run(["--help"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Bruk: node ops/ci/run-gates.mjs");
  });

  it.each([
    [["--onyl", "x"], "ukjent flagg"],
    [["lint"], "uventet argument"],
    [["--event", "cron"], "--event må være"]
  ])("%j", async (argv, fragment) => {
    const r = await run(argv);
    expect(r.code).toBe(2);
    expect(r.err).toContain(fragment);
    expect(r.err).toContain("Bruk:");
  });

  it("ukjent port, ukjent jobb og tomt utvalg", async () => {
    const { root, manifest } = setup([gate({ id: "g-a", job: "job-a", ci: { step_name: "Steg A" } }), gate({ id: "g-b" })]);
    for (const args of [["--only", "nope"], ["--job", "nope"], ["--only", "g-b", "--job", "job-a"]]) {
      const r = await run([...args, "--manifest", manifest, "--root", root, "--no-evidence"]);
      expect(r.code, args.join(" ")).toBe(2);
    }
  });

  it("ugyldig eller manglende manifest gir exit 2 (aldri en delvis kjøring)", async () => {
    const { root } = setup([gate()]);
    writeFile(root, "bad.json", "{ikke json");
    writeFile(root, "bad2.json", JSON.stringify({ schema: "ci-gates/v1", jobs: {}, gates: [{ id: "x" }] }));
    for (const m of ["bad.json", "bad2.json", "finnes-ikke.json"]) {
      const r = await run(["--manifest", join(root, m), "--root", root, "--no-evidence"]);
      expect(r.code, m).toBe(2);
      expect(r.err).toContain("manifest_");
    }
  });

  it("JARVIS_CI_BASE_REF må være et trygt ref (ikke et flagg, ingen metategn)", async () => {
    const { root, manifest } = setup([gate()]);
    for (const ref of ["--output=x", "-x", "a b", "a;b", "$(id)", "x".repeat(300)]) {
      const r = await run(["--manifest", manifest, "--root", root, "--no-evidence"], { env: { JARVIS_CI_BASE_REF: ref } });
      expect(r.code, ref).toBe(2);
      expect(r.err).toContain("JARVIS_CI_BASE_REF");
    }
    const ok = await run(["--manifest", manifest, "--root", root, "--no-evidence"], { env: { JARVIS_CI_BASE_REF: "origin/main" } });
    expect(ok.code).toBe(0);
  });
});

describe("exit 0, 1 og 3", () => {
  it("alle porter består: exit 0, gyldig bevis, «TOTAL: PASSED»", async () => {
    const { root, manifest, evidence } = setup([gate({ id: "g-a" }), gate({ id: "g-b" })]);
    const r = await run(["--manifest", manifest, "--root", root, "--evidence-dir", evidence]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("TOTAL: PASSED (exit 0)");
    const ev = evidenceOf(evidence);
    expect(ev).toMatchObject({ schema: "ci-gates-evidence/v1", total_status: "PASSED", exit_code: 0, environment: "local", event: "local", git: { sha: null, dirty: null, base_ref: "origin/main" } });
    expect(ev.gates.map((g) => g.status)).toEqual(["PASSED", "PASSED"]);
  });

  it("en feilende port: exit 1, og FAILED dominerer en hoppet port", async () => {
    const { root, manifest, evidence } = setup([gate({ id: "g-a", argv: ["node", "{root}/fail.mjs"] }), gate({ id: "g-b", needs: ["non_root"] })]);
    const r = await run(["--manifest", manifest, "--root", root, "--evidence-dir", evidence], { probes: { ...PROBES_OK, non_root: () => false } });
    expect(r.code).toBe(1);
    expect(evidenceOf(evidence)).toMatchObject({ total_status: "FAILED", exit_code: 1 });
  });

  it("uoppfylt forutsetning: exit 3, SKIPPED_UNMET i beviset, og meldingen sier at det IKKE er grønt", async () => {
    const { root, manifest, evidence } = setup([gate({ id: "g-a" }), gate({ id: "g-b", needs: ["tool:age", "git_history"] })]);
    const r = await run(["--manifest", manifest, "--root", root, "--evidence-dir", evidence], { probes: { ...PROBES_OK, tool: () => false, git_history: () => false } });
    expect(r.code).toBe(3);
    expect(r.out).toContain("[SKIPPED_UNMET] g-b");
    expect(r.out).toContain("mangler: tool:age, git_history");
    expect(r.out).toContain("IKKE grønt");
    const ev = evidenceOf(evidence);
    expect(ev).toMatchObject({ total_status: "INCOMPLETE", exit_code: 3 });
    expect(ev.gates[1]).toMatchObject({ status: "SKIPPED_UNMET", unmet: ["tool:age", "git_history"], exit_code: null });
  });

  it("reservevariant gir exit 3 (PASSED_DEGRADED er ikke grønt)", async () => {
    const g = gate({ id: "g-a", needs: ["non_root"], fallback: { when_unmet: ["non_root"], argv: ["node", "{root}/ok.mjs"] } });
    const { root, manifest } = setup([g]);
    const r = await run(["--manifest", manifest, "--root", root, "--no-evidence"], { probes: { ...PROBES_OK, non_root: () => false } });
    expect(r.code).toBe(3);
    expect(r.out).toContain("[PASSED_DEGRADED]");
  });

  it("kun ikke-aktuelle porter (feil hendelse): exit 3, aldri 0", async () => {
    const { root, manifest } = setup([gate({ id: "g-a", on: ["pull_request"] })]);
    const r = await run(["--manifest", manifest, "--root", root, "--no-evidence", "--event", "push"]);
    expect(r.code).toBe(3);
    expect(r.out).toContain("[NOT_APPLICABLE]");
  });

  it("report_only innenfor ratchet er rød, men ikke feilende: exit 0", async () => {
    const g = gate({ id: "g-a", status: "report_only", blocking: false, reason: "r".repeat(30), argv: ["node", "{root}/say1.mjs", "leaks found: 3"], metrics: [{ name: "leaks", regex: "leaks found: (\\d+)", absent_means: 0 }], ratchet: { metric: "leaks", max: 3 } });
    const { root, manifest, evidence } = setup([g]);
    const r = await run(["--manifest", manifest, "--root", root, "--evidence-dir", evidence]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("[REPORT_ONLY_RED] g-a");
    expect(evidenceOf(evidence).gates[0]).toMatchObject({ status: "REPORT_ONLY_RED", metrics: { leaks: 3 }, blocking: false });
  });

  it("report_only over ratchet: exit 1", async () => {
    const g = gate({ id: "g-a", status: "report_only", blocking: false, reason: "r".repeat(30), argv: ["node", "{root}/say1.mjs", "leaks found: 4"], metrics: [{ name: "leaks", regex: "leaks found: (\\d+)", absent_means: 0 }], ratchet: { metric: "leaks", max: 3 } });
    const { root, manifest } = setup([g]);
    expect((await run(["--manifest", manifest, "--root", root, "--no-evidence"])).code).toBe(1);
  });
});

describe("utskrift, bevis og hendelser", () => {
  it("--json: bare beviset på stdout; menneskelig tekst på stderr", async () => {
    const { root, manifest } = setup([gate()]);
    const r = await run(["--manifest", manifest, "--root", root, "--no-evidence", "--json"]);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.out);
    expect(evidenceProblems(parsed)).toEqual([]);
    expect(r.err).toContain("TOTAL: PASSED");
    expect(r.out).not.toContain("TOTAL:");
  });

  it("--no-evidence skriver ingen fil; standard bevismappe er <root>/ops/ci/out", async () => {
    const { root, manifest } = setup([gate()]);
    await run(["--manifest", manifest, "--root", root, "--no-evidence"]);
    expect(existsSync(join(root, "ops/ci/out"))).toBe(false);
    await run(["--manifest", manifest, "--root", root]);
    expect(readdirSync(join(root, "ops/ci/out"))).toHaveLength(1);
  });

  it("en bevisfil som ikke kan skrives gir advarsel, ikke endret exit-kode", async () => {
    const { root, manifest } = setup([gate({ id: "g-a", argv: ["node", "{root}/fail.mjs"] })]);
    writeFile(root, "blokkert", "x");
    const r = await run(["--manifest", manifest, "--root", root, "--evidence-dir", join(root, "blokkert", "under")]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("ADVARSEL: kunne ikke skrive bevisfilen");
  });

  it("--list: tabell og JSON; viser implisitt tool:<program> og aldri argv", async () => {
    const { root, manifest } = setup([gate({ id: "g-a", argv: ["pnpm", "x"] }), gate({ id: "g-b", on: ["pull_request", "local"] })]);
    const text = await run(["--list", "--manifest", manifest, "--root", root]);
    expect(text.code).toBe(0);
    expect(text.out).toContain("g-a | - | active | ja | tool:pnpm | 1 | local");
    const json = await run(["--list", "--json", "--manifest", manifest, "--root", root]);
    const parsed = JSON.parse(json.out);
    expect(parsed.gates.map((g) => g.id)).toEqual(["g-a", "g-b"]);
    expect(parsed.gates[0].needs).toEqual(["tool:pnpm"]);
    expect(JSON.stringify(parsed)).not.toContain("argv");
  });

  it.each([
    [["--list", "--only", "nope"]],
    [["--list", "--job", "nope"]],
    [["--list", "--only", "g-b", "--job", "job-a"]],
    [["--list", "--json", "--only", "g-a,nope"]]
  ])("%j: ukjent port/jobb eller tomt utvalg gir exit 2 også for --list", async (argv) => {
    const { root, manifest } = setup([gate({ id: "g-a", job: "job-a", ci: { step_name: "Steg A" } }), gate({ id: "g-b" })]);
    const r = await run([...argv, "--manifest", manifest, "--root", root]);
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    expect((await run(["--list", "--only", "g-a", "--manifest", manifest, "--root", root])).code).toBe(0);
  });

  it("en port som ikke kunne kjøres får en forklaring: grunn klone og manglende pnpm-inngang på Windows", async () => {
    const shallow = setup([gate({ id: "g-a", needs: ["git_history"] }), gate({ id: "g-b", needs: ["non_root"] })]);
    const a = await run(["--manifest", shallow.manifest, "--root", shallow.root, "--no-evidence"], { probes: { ...PROBES_OK, git_history: () => false, non_root: () => false } });
    expect(a.code).toBe(3);
    expect(a.out).toContain("full git-historikk mangler (grunn klone");
    expect(a.out).toContain("Ingenting er talt.");
    expect(a.out.match(/full git-historikk mangler/g)).toHaveLength(1);
    const win = setup([gate({ id: "g-a", argv: ["pnpm", "x"] })]);
    const b = await run(["--manifest", win.manifest, "--root", win.root, "--evidence-dir", win.evidence], { platform: "win32" });
    expect(b.code).toBe(1);
    expect(b.out).toContain("(pnpm_entry_unusable)");
    expect(b.out).toContain("start kjøreren med `pnpm ci:gates`");
    expect(evidenceOf(win.evidence).gates[0]).toMatchObject({ status: "FAILED", reason: "pnpm_entry_unusable", exit_code: null });
  });

  it("detectEvent: kun GitHub Actions med push/pull_request gir en CI-hendelse; alt annet er lokalt", () => {
    expect(detectEvent({ GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "pull_request" })).toBe("pull_request");
    expect(detectEvent({ GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push" })).toBe("push");
    expect(detectEvent({ GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "schedule" })).toBe("local");
    expect(detectEvent({ GITHUB_EVENT_NAME: "pull_request" })).toBe("local");
    expect(detectEvent({})).toBe("local");
  });

  it("hendelsen fra Actions velger porter, og miljøet i beviset er github_actions", async () => {
    const { root, manifest, evidence } = setup([gate({ id: "g-a", on: ["pull_request"] }), gate({ id: "g-b", on: ["push"] })]);
    const r = await run(["--manifest", manifest, "--root", root, "--evidence-dir", evidence], { env: { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "pull_request" } });
    expect(r.code).toBe(0);
    const ev = evidenceOf(evidence);
    expect(ev).toMatchObject({ environment: "github_actions", event: "pull_request" });
    expect(ev.gates.map((g) => g.status)).toEqual(["PASSED", "NOT_APPLICABLE"]);
  });

  it("beviset inneholder aldri portens utskrift", async () => {
    const { root, manifest, evidence } = setup([gate({ id: "g-a", argv: ["node", "{root}/say0.mjs", "HEMMELIG-UTSKRIFT-123"] })]);
    await run(["--manifest", manifest, "--root", root, "--evidence-dir", evidence]);
    const file = readdirSync(evidence)[0];
    expect(readFileSync(join(evidence, file), "utf8")).not.toContain("HEMMELIG-UTSKRIFT-123");
  });
});

describe("selve skriptet (ekte prosess)", () => {
  const entry = join(REPO, "ops/ci/run-gates.mjs");
  const spawn = (args, over = {}) => spawnSync(process.execPath, [entry, ...args], { encoding: "utf8", env: localEnv(over) });

  it("--list mot det ekte manifestet: exit 0 og alle elleve portene", () => {
    const r = spawn(["--list"]);
    expect(r.status).toBe(0);
    for (const id of ["backup-tooling-present", "containment", "program-index-report", "dependency-check", "schema-classes", "lint", "typecheck", "test", "test-system", "windows-git-auth", "gitleaks"]) expect(r.stdout).toContain(id);
  });

  it("exit-koden fra main() blir prosessens exit-kode (0, 1, 2 og 3)", () => {
    const pass = setup([gate({ id: "g-a" })]);
    const fail = setup([gate({ id: "g-a", argv: ["node", "{root}/fail.mjs"] })]);
    const skip = setup([gate({ id: "g-a", needs: ["tool:finnes-ikke-xyz"] })]);
    const args = (s) => ["--manifest", s.manifest, "--root", s.root, "--no-evidence"];
    expect(spawn(args(pass)).status).toBe(0);
    expect(spawn(args(fail)).status).toBe(1);
    expect(spawn(args(skip)).status).toBe(3);
    expect(spawn(["--bogus"]).status).toBe(2);
  });

  it("kjøring via symlink gjør fortsatt jobben (ingen «kjøres direkte?»-vakt som kan gi stille exit 0)", () => {
    const dir = makeRoot("ci-link-");
    const link = join(dir, "run-gates-link.mjs");
    symlinkSync(entry, link);
    const r = spawnSync(process.execPath, [link, "--list"], { encoding: "utf8", env: localEnv() });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("backup-tooling-present");
    const fail = setup([gate({ id: "g-a", argv: ["node", "{root}/fail.mjs"] })]);
    expect(spawnSync(process.execPath, [link, "--manifest", fail.manifest, "--root", fail.root, "--no-evidence"], { encoding: "utf8", env: localEnv() }).status).toBe(1);
  });

  it.skipIf(process.platform === "win32").each(["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"])("%s til kjøreren: porten og alle etterkommere i gruppen drepes, exit 1 (avbrutt)", async (signal) => {
    const pidDir = makeRoot("ci-sig-");
    const pidFile = join(pidDir, "grandchild.pid");
    const s = setup([gate({ id: "g-a", argv: ["node", "{root}/orphan.mjs", pidFile] }), gate({ id: "g-b" })]);
    const runner = spawnAsync(process.execPath, [entry, "--manifest", s.manifest, "--root", s.root, "--no-evidence"], { env: localEnv(), stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    runner.stdout.on("data", (d) => { out += d; });
    runner.stderr.on("data", (d) => { out += d; });
    const exited = new Promise((done) => runner.once("exit", (code, sig) => done({ code, sig })));
    const pids = [];
    try {
      pids.push(await waitForPid(pidFile), await waitForPid(`${pidFile}.child`));
      runner.kill(signal);
      const result = await Promise.race([exited, new Promise((done) => setTimeout(() => done("henger"), 30_000))]);
      expect(result, out).toEqual({ code: 1, sig: null });
      expect(out).toContain("(interrupted)");
      expect(out).toContain("[NOT_RUN] g-b");
      for (const pid of pids) expect(await waitGone(pid), `pid ${pid} lever`).toBe(true);
    } finally {
      killIfAlive(...pids, runner.exitCode === null && runner.signalCode === null ? runner.pid : null);
    }
  });

  it("rot-skriptet `ci:gates` peker på ops/ci/run-gates.mjs", () => {
    const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
    expect(pkg.scripts["ci:gates"]).toBe("node ops/ci/run-gates.mjs");
  });
});
