import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { summarizeTotal } from "../lib/evidence.mjs";
import { SelectionError, createAbort, decideOutcome, execute, extractMetrics, resolveArgv, runGate, runGates, selectGates } from "../lib/runner.mjs";
import { PROBES_OK, alive, gate, killIfAlive, makeRoot, manifestOf, seedScripts, waitForPid, waitGone, writeFile, localEnv } from "./helpers.mjs";

const ROOT = seedScripts(makeRoot("ci-run-"));
const ctx = (over = {}) => ({ root: ROOT, toolRoot: ROOT, baseRef: "origin/main", event: "local", env: process.env, probes: PROBES_OK, relay: null, killGraceMs: 80, ...over });
const metric = (over = {}) => ({ name: "n", regex: "^N=(\\d+)", absent_means: null, ...over });

/** WP-OPS2b del B: kjøreren. Reglene som hindrer falsk grønt er testet én og én (og er mutantmål). */
describe("selectGates", () => {
  const m = manifestOf([gate({ id: "g-a", job: "job-a", ci: { step_name: "A" } }), gate({ id: "g-b" }), gate({ id: "g-c", job: "job-a", ci: { step_name: "C" } })]);
  it("uten filter: alle, i manifestets rekkefølge", () => {
    expect(selectGates(m).map((g) => g.id)).toEqual(["g-a", "g-b", "g-c"]);
  });
  it("--only: manifestets rekkefølge, ikke kommandolinjens", () => {
    expect(selectGates(m, { only: ["g-c", "g-a"] }).map((g) => g.id)).toEqual(["g-a", "g-c"]);
  });
  it("--job: porter i jobben", () => {
    expect(selectGates(m, { job: "job-a" }).map((g) => g.id)).toEqual(["g-a", "g-c"]);
  });
  it("--only og --job er snittet", () => {
    expect(selectGates(m, { only: ["g-a", "g-b"], job: "job-a" }).map((g) => g.id)).toEqual(["g-a"]);
  });
  it("ukjent port, ukjent jobb og tomt utvalg er feil (aldri «ingenting å gjøre = grønt»)", () => {
    expect(() => selectGates(m, { only: ["nope"] })).toThrow(SelectionError);
    expect(() => selectGates(m, { job: "ukjent" })).toThrow("ukjent jobb");
    expect(() => selectGates(m, { only: ["g-b"], job: "job-a" })).toThrow("tomt utvalg");
    expect(() => selectGates(m, { job: "constructor" })).toThrow("ukjent jobb");
  });
});

describe("resolveArgv", () => {
  const values = { root: "/r", toolRoot: "/t", baseRef: "origin/main", nodePath: "/bin/NODE" };
  it("node erstattes av den kjørende binæren; plassholdere erstattes bokstavelig", () => {
    expect(resolveArgv(["node", "{root}/a", "{tool_root}/b", "--base", "{base_ref}"], values)).toEqual({ file: "/bin/NODE", args: ["/r/a", "/t/b", "--base", "origin/main"] });
  });
  it("andre programmer beholdes (PATH-oppslag); node bare som argv[0] erstattes", () => {
    expect(resolveArgv(["pnpm", "node"], values)).toEqual({ file: "pnpm", args: ["node"] });
  });
  it("ingen shell-tolkning: metategn i en erstatning forblir ett argument", () => {
    expect(resolveArgv(["x", "{base_ref}"], { ...values, baseRef: "a;b $(c)" }).args).toEqual(["a;b $(c)"]);
  });
});

describe("extractMetrics", () => {
  const g = { metrics: [metric(), metric({ name: "m", regex: "M:(\\d+)", absent_means: 0 })] };
  it("siste treff vinner; ANSI-koder fjernes; uten treff brukes absent_means", () => {
    const r = extractMetrics(g, "N=1\n\u001b[33mN=5\u001b[0m\nM:7 M:9\n");
    expect(r.metrics).toEqual({ n: 5, m: 9 });
    expect(r.matched).toEqual({ n: true, m: true });
    const none = extractMetrics(g, "ingenting\n");
    expect(none.metrics).toEqual({ n: null, m: 0 });
    expect(none.matched).toEqual({ n: false, m: false });
  });
  it("ikke-numerisk fangst regnes som uten treff", () => {
    const r = extractMetrics({ metrics: [metric({ regex: "^N=(\\w+)" })] }, "N=abc\n");
    expect(r.metrics).toEqual({ n: null });
    expect(r.matched).toEqual({ n: false });
  });
  it("port uten metrikker gir tomme tabeller", () => {
    expect(extractMetrics({}, "x")).toEqual({ metrics: {}, matched: {} });
  });
});

describe("decideOutcome", () => {
  const active = { status: "active" };
  const ro = { status: "report_only", ratchet: { metric: "n", max: 3 } };
  const ratcheted = { status: "active", ratchet: { metric: "n", max: 0 } };
  const run = (code, over = {}) => ({ code, signal: null, timedOut: false, spawnFailed: false, interrupted: false, ...over });
  const d = (g, r, metrics = {}, matched = {}, variant = "primary") => decideOutcome(g, r, metrics, matched, variant);

  it("exit 0 uten ratchet er PASSED; reservevarianten er PASSED_DEGRADED", () => {
    expect(d(active, run(0))).toEqual({ status: "PASSED", reason: null });
    expect(d(active, run(0), {}, {}, "fallback")).toEqual({ status: "PASSED_DEGRADED", reason: "fallback_used" });
  });
  it("exit != 0 på en aktiv port er alltid FAILED", () => {
    expect(d(active, run(1))).toEqual({ status: "FAILED", reason: "exit_nonzero" });
    expect(d(active, run(null, { signal: "SIGKILL" }))).toEqual({ status: "FAILED", reason: "exit_nonzero" });
    expect(d(ratcheted, run(1), { n: 0 }, { n: true })).toEqual({ status: "FAILED", reason: "exit_nonzero" });
  });
  it("frist, avbrudd og oppstartsfeil er FAILED selv om koden er 0", () => {
    expect(d(active, run(0, { timedOut: true }))).toEqual({ status: "FAILED", reason: "timeout" });
    expect(d(active, run(0, { interrupted: true }))).toEqual({ status: "FAILED", reason: "interrupted" });
    expect(d(active, run(0, { spawnFailed: true }))).toEqual({ status: "FAILED", reason: "spawn_failed" });
    expect(d(ro, run(1, { timedOut: true }), { n: 1 }, { n: true })).toEqual({ status: "FAILED", reason: "timeout" });
  });
  it("ratchet ved exit 0: over maks er FAILED; manglende metrikk er FAILED; på maks er PASSED", () => {
    expect(d(ratcheted, run(0), { n: 0 }, { n: true })).toEqual({ status: "PASSED", reason: null });
    expect(d(ratcheted, run(0), { n: 1 }, { n: true })).toEqual({ status: "FAILED", reason: "ratchet_breached" });
    expect(d(ratcheted, run(0), { n: null }, { n: false })).toEqual({ status: "FAILED", reason: "metric_missing" });
    expect(d(ratcheted, run(0), {}, {})).toEqual({ status: "FAILED", reason: "metric_missing" });
  });
  it("report_only rød: tolerert KUN når metrikken er funnet i utskriften og er innenfor ratchet", () => {
    expect(d(ro, run(1), { n: 3 }, { n: true })).toEqual({ status: "REPORT_ONLY_RED", reason: "tolerated_within_ratchet" });
    expect(d(ro, run(1), { n: 0 }, { n: true })).toEqual({ status: "REPORT_ONLY_RED", reason: "tolerated_within_ratchet" });
    expect(d(ro, run(1), { n: 4 }, { n: true })).toEqual({ status: "FAILED", reason: "ratchet_breached" });
    expect(d(ro, run(1), { n: 0 }, { n: false })).toEqual({ status: "FAILED", reason: "metric_missing" });
    expect(d(ro, run(null, { signal: "SIGSEGV" }), { n: 1 }, { n: true })).toEqual({ status: "FAILED", reason: "exit_nonzero" });
    expect(d(ro, run(1), { n: 1 }, { n: true }, "fallback")).toEqual({ status: "FAILED", reason: "exit_nonzero" });
  });
  it("report_only med exit 0 følger ratchet (over maks er FAILED, ikke tolerert)", () => {
    expect(d(ro, run(0), { n: 3 }, { n: true })).toEqual({ status: "PASSED", reason: null });
    expect(d(ro, run(0), { n: 4 }, { n: true })).toEqual({ status: "FAILED", reason: "ratchet_breached" });
  });
});

describe("runGate (ekte prosesser)", () => {
  it("exit 0 -> PASSED; exit 7 -> FAILED med koden bevart", async () => {
    expect(await runGate(gate({ argv: ["node", "{root}/ok.mjs"] }), ctx())).toMatchObject({ status: "PASSED", exit_code: 0, variant: "primary", reason: null, unmet: [] });
    expect(await runGate(gate({ argv: ["node", "{root}/fail.mjs"] }), ctx())).toMatchObject({ status: "FAILED", exit_code: 7, reason: "exit_nonzero" });
  });

  it("uoppfylte forutsetninger: porten KJØRES IKKE (SKIPPED_UNMET)", async () => {
    let spawned = 0;
    const spawn = () => { spawned++; throw new Error("skulle ikke kjøres"); };
    const probes = { ...PROBES_OK, non_root: () => false, tool: (n) => n !== "age" };
    const r = await runGate(gate({ needs: ["non_root", "tool:age", "git_history"] }), ctx({ probes, spawn }));
    expect(r).toMatchObject({ status: "SKIPPED_UNMET", exit_code: null, unmet: ["non_root", "tool:age"], reason: "unmet_needs", duration_ms: 0 });
    expect(spawned).toBe(0);
  });

  it("implisitt tool:<program> for alt utenom node", async () => {
    const probes = { ...PROBES_OK, tool: () => false };
    const r = await runGate(gate({ argv: ["pnpm", "x"] }), ctx({ probes }));
    expect(r).toMatchObject({ status: "SKIPPED_UNMET", unmet: ["tool:pnpm"] });
  });

  it("reservevariant: når KUN de navngitte forutsetningene mangler, kjøres fallback og resultatet er PASSED_DEGRADED", async () => {
    const g = gate({ needs: ["non_root"], argv: ["node", "{root}/fail.mjs"], fallback: { when_unmet: ["non_root"], argv: ["node", "{root}/ok.mjs"] } });
    const probes = { ...PROBES_OK, non_root: () => false };
    expect(await runGate(g, ctx({ probes }))).toMatchObject({ status: "PASSED_DEGRADED", variant: "fallback", unmet: ["non_root"], reason: "fallback_used", exit_code: 0 });
    // en annen manglende forutsetning utenfor when_unmet gir SKIPPED_UNMET, ikke fallback
    const g2 = gate({ needs: ["non_root", "git_history"], argv: ["node", "{root}/ok.mjs"], fallback: { when_unmet: ["non_root"], argv: ["node", "{root}/ok.mjs"] } });
    const r2 = await runGate(g2, ctx({ probes: { ...probes, git_history: () => false } }));
    expect(r2).toMatchObject({ status: "SKIPPED_UNMET", unmet: ["non_root", "git_history"] });
    // en feilende reservevariant er FAILED (aldri degradert grønn)
    const g3 = gate({ needs: ["non_root"], argv: ["node", "{root}/ok.mjs"], fallback: { when_unmet: ["non_root"], argv: ["node", "{root}/fail.mjs"] } });
    expect(await runGate(g3, ctx({ probes }))).toMatchObject({ status: "FAILED", variant: "fallback", exit_code: 7 });
  });

  it("en testfil i argv som ikke finnes, feiler porten uten å kjøre noe (testkjøreren ville ellers blitt grønn med halv dekning)", async () => {
    writeFile(ROOT, "tests/a.test.ts", "// finnes\n");
    let spawned = 0;
    const spawn = () => { spawned++; throw new Error("skulle ikke kjøres"); };
    for (const argv of [["node", "ok.mjs", "tests/a.test.ts", "tests/missing.test.ts"], ["node", "{root}/ok.mjs", "{root}/tests/missing.spec.tsx"], ["node", "ok.mjs", "tests"].concat("tests/missing.test.mjs")]) {
      const r = await runGate(gate({ argv }), ctx({ spawn }));
      expect(r, argv.join(" ")).toMatchObject({ status: "FAILED", reason: "test_file_missing", exit_code: null });
    }
    expect(spawned).toBe(0);
    // også reservevariantens testfiler må finnes; en som finnes, kjøres som vanlig
    const probes = { ...PROBES_OK, non_root: () => false };
    const fallback = gate({ needs: ["non_root"], argv: ["node", "{root}/ok.mjs"], fallback: { when_unmet: ["non_root"], argv: ["node", "{root}/ok.mjs", "tests/missing.test.ts"] } });
    expect(await runGate(fallback, ctx({ probes, spawn }))).toMatchObject({ status: "FAILED", reason: "test_file_missing", variant: "fallback", unmet: ["non_root"] });
    expect(await runGate(gate({ argv: ["node", "{root}/ok.mjs", "tests/a.test.ts", "{root}/tests/a.test.ts"] }), ctx())).toMatchObject({ status: "PASSED", exit_code: 0 });
  });

  it("hendelsen styrer: port som ikke gjelder er NOT_APPLICABLE og kjøres ikke", async () => {
    const spawn = () => { throw new Error("skulle ikke kjøres"); };
    const r = await runGate(gate({ on: ["pull_request"] }), ctx({ event: "push", spawn }));
    expect(r).toMatchObject({ status: "NOT_APPLICABLE", reason: "not_applicable", exit_code: null });
  });

  it("metrikker leses fra utskriften; ratchet håndheves", async () => {
    const g = (text, code) => gate({ argv: ["node", `{root}/say${code}.mjs`, text], metrics: [metric()], ratchet: { metric: "n", max: 2 } });
    expect(await runGate(g("N=2", 0), ctx())).toMatchObject({ status: "PASSED", metrics: { n: 2 } });
    expect(await runGate(g("N=3", 0), ctx())).toMatchObject({ status: "FAILED", reason: "ratchet_breached", metrics: { n: 3 } });
    expect(await runGate(g("støy", 0), ctx())).toMatchObject({ status: "FAILED", reason: "metric_missing" });
  });

  it("report_only: rød innenfor ratchet er REPORT_ONLY_RED, over er FAILED", async () => {
    const ro = (text) => gate({ status: "report_only", blocking: false, reason: "r".repeat(30), argv: ["node", "{root}/say1.mjs", text], metrics: [metric()], ratchet: { metric: "n", max: 5 } });
    expect(await runGate(ro("N=5"), ctx())).toMatchObject({ status: "REPORT_ONLY_RED", exit_code: 1, blocking: false, metrics: { n: 5 } });
    expect(await runGate(ro("N=6"), ctx())).toMatchObject({ status: "FAILED", reason: "ratchet_breached" });
    expect(await runGate(ro("ingen metrikk"), ctx())).toMatchObject({ status: "FAILED", reason: "metric_missing" });
  });

  it("frist: en hengende prosess drepes og porten er FAILED/timeout", async () => {
    const r = await runGate(gate({ argv: ["node", "{root}/hang.mjs"] }), ctx({ timeoutScale: 0.001 }));
    expect(r).toMatchObject({ status: "FAILED", reason: "timeout" });
    expect(r.duration_ms).toBeLessThan(5000);
  });

  it("frist: en prosess som ignorerer SIGTERM får SIGKILL etter nådetiden", async () => {
    const r = await runGate(gate({ argv: ["node", "{root}/stubborn.mjs"] }), ctx({ timeoutScale: 0.002, killGraceMs: 150 }));
    expect(r).toMatchObject({ status: "FAILED", reason: "timeout" });
    expect(r.duration_ms).toBeLessThan(8000);
  });

  it.skipIf(process.platform === "win32")("frist: hele prosessgruppen drepes, også et barnebarn porten selv startet (ingen foreldreløse prosesser etter fristen)", async () => {
    const pidFile = join(ROOT, "grandchild.pid");
    let pid = null;
    try {
      const r = await runGate(gate({ argv: ["node", "{root}/family.mjs", pidFile] }), ctx({ timeoutScale: 0.05 }));
      expect(r).toMatchObject({ status: "FAILED", reason: "timeout" });
      pid = Number(readFileSync(pidFile, "utf8"));
      expect(Number.isInteger(pid) && pid > 1, `ugyldig pid ${pid}`).toBe(true);
      for (let i = 0; i < 50 && alive(pid); i++) await new Promise((resolve) => setTimeout(resolve, 100));
      expect(alive(pid), "barnebarnet lever fortsatt etter at porten ble drept ved fristen").toBe(false);
    } finally {
      if (pid !== null && alive(pid)) process.kill(pid, "SIGKILL");
    }
  });

  it("oppstartsfeil: uten brukbar pnpm-inngang på Windows er porten FAILED/pnpm_entry_unusable og ingenting startes", async () => {
    const spawn = () => { throw new Error("skulle ikke kjøres"); };
    const r = await runGate(gate({ argv: ["pnpm", "lint"] }), ctx({ platform: "win32", env: {}, spawn }));
    expect(r).toMatchObject({ status: "FAILED", reason: "pnpm_entry_unusable", exit_code: null, duration_ms: 0, variant: "primary" });
  });

  it("på Windows startes en pnpm-port med Node og npm_execpath (aldri pnpm.cmd, aldri shell)", async () => {
    const calls = [];
    const spawn = (file, args, options) => {
      calls.push({ file, args, shell: options.shell, detached: options.detached });
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      Promise.resolve().then(() => proc.emit("close", 0, null));
      return proc;
    };
    const entry = "C:\\Users\\x\\AppData\\pnpm\\bin\\pnpm.cjs";
    const r = await runGate(gate({ argv: ["pnpm", "lint"] }), ctx({ platform: "win32", env: { npm_execpath: entry }, spawn }));
    expect(r).toMatchObject({ status: "PASSED", exit_code: 0 });
    expect(calls).toEqual([{ file: process.execPath, args: [entry, "lint"], shell: false, detached: false }]);
  });

  it("oppstartsfeil (program finnes ikke) er FAILED/spawn_failed, aldri grønn", async () => {
    const r = await runGate(gate({ argv: ["finnes-ikke-programmet-xyz"] }), ctx({ probes: PROBES_OK }));
    expect(r).toMatchObject({ status: "FAILED", reason: "spawn_failed", exit_code: null });
  });

  it("kjører UTEN shell: metategn i argv tolkes ikke", async () => {
    const relayed = [];
    const r = await runGate(gate({ argv: ["node", "{root}/say0.mjs", "N=1; echo hacked $(id) `id`"], metrics: [metric()] }), ctx({ relay: (b) => { relayed.push(String(b)); } }));
    expect(r.status).toBe("PASSED");
    expect(relayed.join("")).toContain("N=1; echo hacked $(id) `id`");
    expect(relayed.join("")).not.toContain("uid=");
  });
});

describe("resolveArgv på Windows (injisert plattform)", () => {
  const base = { root: "/r", toolRoot: "/t", baseRef: "origin/main", nodePath: "NODE", platform: "win32" };
  const at = (npm_execpath, argv = ["pnpm", "lint", "{root}"]) => resolveArgv(argv, { ...base, env: npm_execpath === undefined ? {} : { npm_execpath } });

  it.each([
    ["C:\\p\\node_modules\\pnpm\\bin\\pnpm.cjs"],
    ["C:\\p\\node_modules\\pnpm\\dist\\pnpm.mjs"],
    ["/usr/lib/node_modules/pnpm/bin/pnpm.js"]
  ])("JavaScript-inngang %s kjøres med Node", (entry) => {
    expect(at(entry)).toEqual({ file: "NODE", args: [entry, "lint", "/r"] });
  });

  it("en .exe-inngang kjøres direkte", () => {
    expect(at("C:\\p\\pnpm.EXE")).toEqual({ file: "C:\\p\\pnpm.EXE", args: ["lint", "/r"] });
  });

  it.each([
    ["mangler", undefined],
    ["npm", "C:\\p\\npm\\bin\\npm-cli.js"],
    ["yarn", "C:\\p\\yarn.js"],
    ["cmd-fil", "C:\\p\\pnpm.cmd"],
    ["navn som bare slutter likt", "C:\\p\\ikke-pnpm.cjs"]
  ])("ingen brukbar inngang (%s): error, aldri et gjettet program", (_name, entry) => {
    expect(at(entry)).toEqual({ file: null, args: ["lint", "/r"], error: "pnpm_entry_unusable" });
  });

  it("andre programmer og andre plattformer er uendret", () => {
    expect(at("x/pnpm.cjs", ["gitleaks", "detect"])).toEqual({ file: "gitleaks", args: ["detect"] });
    expect(resolveArgv(["pnpm", "lint"], { ...base, platform: "linux", env: { npm_execpath: "x/pnpm.cjs" } })).toEqual({ file: "pnpm", args: ["lint"] });
    expect(resolveArgv(["node", "a"], { ...base, env: {} })).toEqual({ file: "NODE", args: ["a"] });
  });
});

describe.skipIf(process.platform === "win32")("prosessopprydding (ekte barneprosesser)", () => {
  const dir = seedScripts(makeRoot("ci-proc-"));
  let serial = 0;
  const pidFile = () => join(dir, `p${++serial}.pid`);

  /** Kjører porten; `abortWhen` = vent på pid-fila og avbryt. Pid-ene legges i `pids` straks de er kjent, så de ryddes også når testen går ut på tid. */
  async function run(script, over, pids, abortWhen = false) {
    const file = pidFile();
    const abort = createAbort();
    const pending = runGate(gate({ argv: ["node", `{root}/${script}`, file] }), ctx({ root: dir, abort, ...over }));
    const pid = await waitForPid(file);
    pids.push(pid);
    if (abortWhen) abort.trigger("SIGTERM");
    return { result: await pending, pid, file };
  }

  it.each([
    ["frist", false, "timeout"],
    ["avbrudd", true, "interrupted"]
  ])("%s: et barnebarn som ignorerer SIGTERM drepes selv om porten alt er borte", async (_name, abortWhen, reason) => {
    const pids = [];
    try {
      const { result, pid, file } = await run("orphan.mjs", { timeoutScale: abortWhen ? 1 : 0.05, killGraceMs: 200 }, pids, abortWhen);
      pids.push(Number(readFileSync(`${file}.child`, "utf8")));
      expect(result).toMatchObject({ status: "FAILED", reason });
      expect(await waitGone(pids[1]), "porten lever").toBe(true);
      expect(await waitGone(pid), "barnebarnet lever").toBe(true);
    } finally {
      killIfAlive(...pids);
    }
  });

  it.each([
    ["frist", false],
    ["avbrudd", true]
  ])("%s: en port som ignorerer SIGTERM får SIGKILL etter nådetiden, lenge før den harde stoppen", async (_name, abortWhen) => {
    const pids = [];
    try {
      const started = Date.now();
      const { result, pid } = await run("stubborn.mjs", { timeoutScale: abortWhen ? 1 : 0.05, killGraceMs: 200, hardStopMs: 15_000 }, pids, abortWhen);
      expect(result.status).toBe("FAILED");
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(await waitGone(pid)).toBe(true);
    } finally {
      killIfAlive(...pids);
    }
  });

  it.each([
    ["frist", "timeout"],
    ["avbrudd", "interrupt"]
  ])("%s: en etterkommer utenfor gruppen som holder rørene: den harde stoppen løser løftet og prosessen kan avslutte", async (_name, mode) => {
    const file = pidFile();
    const runnerUrl = new URL("../lib/runner.mjs", import.meta.url).href;
    writeFile(
      dir,
      `hold-${mode}.mjs`,
      `import { existsSync } from "node:fs";
import { createAbort, execute } from ${JSON.stringify(runnerUrl)};
const [pidFile] = process.argv.slice(2);
const abort = createAbort();
const pending = execute(process.execPath, [${JSON.stringify(join(dir, "escape.mjs"))}, pidFile], { cwd: ${JSON.stringify(dir)}, env: process.env, deadlineMs: ${mode === "timeout" ? 3000 : 60_000}, killGraceMs: 200, hardStopMs: 800, abort });
if (${JSON.stringify(mode)} === "interrupt") {
  const poll = setInterval(() => { if (existsSync(pidFile)) { clearInterval(poll); abort.trigger("SIGTERM"); } }, 50);
}
const r = await pending;
console.log(JSON.stringify({ timedOut: r.timedOut, interrupted: r.interrupted }));
`
    );
    let pid = null;
    try {
      const child = spawnSync(process.execPath, [join(dir, `hold-${mode}.mjs`), file], { encoding: "utf8", timeout: 40_000, env: localEnv() });
      pid = await waitForPid(file);
      expect({ status: child.status, signal: child.signal, out: child.stdout.trim() }).toEqual({ status: 0, signal: null, out: JSON.stringify({ timedOut: mode === "timeout", interrupted: mode === "interrupt" }) });
      expect(alive(pid), "barnebarnet skal ha overlevd gruppedrapet (ellers prøver testen ikke rørene)").toBe(true);
    } finally {
      killIfAlive(pid);
    }
  });
});

describe("execute (fake spawn)", () => {
  it("én enkelt oppløsning selv om både error og close kommer; tail er begrenset til slutten", async () => {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.pid = 123456789;
    const spawn = () => proc;
    const p = execute("x", [], { cwd: ROOT, env: {}, deadlineMs: 60_000, spawn, platform: "win32" });
    proc.stdout.emit("data", Buffer.alloc(300 * 1024, "a"));
    proc.stderr.emit("data", Buffer.from("SLUTT"));
    proc.emit("close", 0, null);
    proc.emit("error", new Error("etter close"));
    proc.emit("close", 5, null);
    const r = await p;
    expect(r).toMatchObject({ code: 0, signal: null, spawnFailed: false, timedOut: false });
    expect(r.tail.endsWith("SLUTT")).toBe(true);
    expect(Buffer.byteLength(r.tail)).toBeLessThanOrEqual(300 * 1024 + 5);
  });

  it("spawn som kaster gir spawnFailed", async () => {
    const r = await execute("x", [], { cwd: ROOT, env: {}, deadlineMs: 1000, spawn: () => { throw new Error("nei"); } });
    expect(r).toMatchObject({ spawnFailed: true, code: null });
  });
});

describe("runGates, avbrudd og total", () => {
  it("kjører i rekkefølge; FAILED dominerer; totalen følger summarizeTotal", async () => {
    const gates = [gate({ id: "g-a" }), gate({ id: "g-b", argv: ["node", "{root}/fail.mjs"] }), gate({ id: "g-c", needs: ["tool:age"] })];
    const probes = { ...PROBES_OK, tool: () => false };
    const seen = [];
    const run = await runGates(gates, ctx({ probes }), { onStart: (g) => seen.push(`start:${g.id}`), onResult: (r) => seen.push(`${r.id}:${r.status}`) });
    expect(seen).toEqual(["start:g-a", "g-a:PASSED", "start:g-b", "g-b:FAILED", "start:g-c", "g-c:SKIPPED_UNMET"]);
    expect(run.total_status).toBe("FAILED");
    expect(run.exit_code).toBe(1);
    expect(summarizeTotal(run.results)).toBe(run.total_status);
  });

  it("alt grønt -> 0; en hoppet port -> INCOMPLETE/3; bare ikke-aktuelle -> INCOMPLETE/3", async () => {
    expect(await runGates([gate()], ctx())).toMatchObject({ total_status: "PASSED", exit_code: 0 });
    expect(await runGates([gate(), gate({ id: "g-b", needs: ["non_root"] })], ctx({ probes: { ...PROBES_OK, non_root: () => false } }))).toMatchObject({ total_status: "INCOMPLETE", exit_code: 3 });
    expect(await runGates([gate({ on: ["push"] })], ctx())).toMatchObject({ total_status: "INCOMPLETE", exit_code: 3 });
  });

  it("avbrudd: den aktive porten drepes (FAILED/interrupted) og resten får NOT_RUN", async () => {
    const abort = createAbort();
    const gates = [gate({ id: "g-a", argv: ["node", "{root}/hang.mjs"] }), gate({ id: "g-b" })];
    const pending = runGates(gates, ctx({ abort }));
    await new Promise((r) => setTimeout(r, 400));
    abort.trigger("SIGTERM");
    const run = await pending;
    expect(run.results.map((r) => [r.id, r.status, r.reason])).toEqual([["g-a", "FAILED", "interrupted"], ["g-b", "NOT_RUN", "not_run"]]);
    expect(run.total_status).toBe("FAILED");
  });
});
