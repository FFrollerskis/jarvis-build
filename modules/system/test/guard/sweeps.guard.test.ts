import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT, SYSTEM_PKG_DIR } from "../../src/paths.ts";
import { readApiSources } from "../../src/routes.ts";
import { dailyJobNames } from "../../src/scheduler.ts";
import {
  FLOWS_PATH, REGISTER_PATH, RUN_DAILY_PATH, excludedFromDailyRun, registerJobs, sweepDigestLines, sweepProofLines, sweepViolations, timerFiles,
  type SweepRegister, type TestedJob
} from "../support/sweep-rules.ts";
import { unwiredFiles } from "../support/unwired-rules.ts";
import { MAX_EXPIRY, digestOf, knownOwnerWps, readConfig, todayUtc } from "../support/waivers.ts";
import { repoView, syntheticView } from "../support/wiring-graph.ts";
import { SYNTHETIC_RULES, syntheticWaiver } from "../support/synthetic.ts";

/**
 * WP-CRIT1 AC10: hver planlagt kjøring har en flyt eller en bevist kjøring, ellers en waiver. Hvert regelbrudd har et rødbevis mot et SYNTETISK repo i minnet,
 * så rødbevisene avhenger verken av dagens rader, av datoen eller av hvor mange jobber som finnes i dag.
 */
const PINNED = {
  waivedJobs: 0,
  digest: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  // WP-DX1b: +1 bevisrad (`experience-event-consumer`).
  proofDigest: "c39c6a8427a5aeb3607232453275e4439896f64a4fc3ab99fb6c3fc1418a54cc"
};

const register = readConfig<SweepRegister>("sweeps.json");

const walk = (dir: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else out.push(relative(REPO_ROOT, path));
  }
  return out;
};

describe("AC10: planlagte kjøringer (ekte kilder)", () => {
  it("ingen brudd: hver jobb i registeret og i andre prosesser har flyt, test eller waiver", () => {
    const view = repoView();
    const violations = sweepViolations({
      view, reached: unwiredFiles(view).reached, flowTestFiles: walk(join(SYSTEM_PKG_DIR, "test", "flows")), apiSources: readApiSources(), register,
      rules: { today: todayUtc(), maxExpiry: MAX_EXPIRY, owners: knownOwnerWps() }
    });
    expect(violations).toEqual([]);
  });

  it("vakten ser jobber, tidtakere og kjørebeviset for de daglige jobbene (ingen tom kontroll)", () => {
    const view = repoView();
    expect(registerJobs(view).length).toBeGreaterThanOrEqual(40);
    // Eksakt: slutter dagkjøreren å vente på de daglige jobbene (eller filtrerer bort flere), er flyt-beviset tomt.
    expect(excludedFromDailyRun(view, dailyJobNames(readApiSources()))).toEqual(["evolution-radar-sweep"]);
    expect(timerFiles(view, unwiredFiles(view).reached).length).toBeGreaterThan(0);
  });

  it("antall og fingeravtrykk er pinnet: waivede jobber (kan bare gå ned) og bevisradene", () => {
    expect(register.waivers.length).toBe(PINNED.waivedJobs);
    expect(digestOf(sweepDigestLines(register))).toBe(PINNED.digest);
    expect(digestOf(sweepProofLines(register))).toBe(PINNED.proofDigest);
  });
});

// Det syntetiske repoet: en intervalljobb med test, to daglige jobber som en flyt kjører, og en tidtaker i en annen prosess.
const WIRING = "apps/api/src/zz-wiring.ts";
const GATEWAY = "apps/zz-gateway/src/server.ts";
const TEST = "apps/api/test/zz-tick.test.ts";
const FLOW_TEST = "modules/system/test/flows/zz/zz-01.flow.test.ts";
const WIRING_CODE = "export function zzTick(): void {}\nexport function zzOther(): void {}\nexport const zzStart = () => setInterval(() => zzTick(), 1000);\n";
const TEST_CODE = 'import { zzTick } from "../src/zz-wiring.ts";\nit("x", () => { zzTick(); });\n';
const RUNNER = 'export async function runDailyJobs() { return dailyJobNames().filter((name) => name !== "zz-radar"); }\n';
type Job = { job: string; kind: string; file: string };
const JOBS: Job[] = [{ job: "zz-tick", kind: "interval", file: WIRING }, { job: "daily-brief", kind: "daily", file: WIRING }, { job: "zz-daily", kind: "daily", file: WIRING }];
const API_SOURCES = [{ file: "zz.ts", text: 'new DailyScheduler(pool).start(); new DailyScheduler(pool, "zz-daily", 3).start();' }];
const TICK: TestedJob = { job: "zz-tick", test: TEST, calls: ["zzTick"] };
const NOT_JOB = { file: GATEWAY, reason: "Syntetisk tidtaker i en annen prosess, ikke en jobb." };
const BASE: SweepRegister = { schema_version: "1.0.0", flow_jobs: { flow: "ZZ-01", jobs: ["daily-brief", "zz-daily"] }, tested_jobs: [TICK], other_jobs: [], not_jobs: [NOT_JOB], waivers: [] };
const flows = (row: Record<string, unknown> = { status: "tested" }): string => JSON.stringify({ flows: [{ id: "ZZ-01", ...row }] });

interface Scenario {
  readonly files?: Record<string, string>;
  readonly jobs?: readonly Job[];
  readonly reached?: readonly string[];
  readonly register?: Partial<SweepRegister>;
  readonly flowTestFiles?: readonly string[];
  readonly apiSources?: typeof API_SOURCES;
}
function run(scenario: Scenario = {}): string[] {
  const view = syntheticView({
    [REGISTER_PATH]: JSON.stringify({ jobs: scenario.jobs ?? JOBS }), [FLOWS_PATH]: flows(), [RUN_DAILY_PATH]: RUNNER, [FLOW_TEST]: 'it("x", async () => { await runDailyJobs(); });\n',
    [WIRING]: WIRING_CODE, [GATEWAY]: "setInterval(() => 1, 1000);\n", [TEST]: TEST_CODE, ...scenario.files
  });
  return sweepViolations({
    view, reached: new Set(scenario.reached ?? view.files), flowTestFiles: scenario.flowTestFiles ?? [FLOW_TEST], apiSources: scenario.apiSources ?? API_SOURCES,
    register: { ...BASE, ...scenario.register }, rules: SYNTHETIC_RULES
  });
}
const tick = (change: Partial<TestedJob>): Scenario => ({ register: { tested_jobs: [{ ...TICK, ...change }] } });

describe("AC10: rødbevis: jobber og flyt", () => {
  it("det syntetiske grunnrepoet er grønt; en ny jobb uten flyt, test eller waiver feller", () => {
    expect(run()).toEqual([]);
    expect(run({ jobs: [...JOBS, { job: "zz-new", kind: "interval", file: WIRING }] })).toEqual(["job_unproven:zz-new"]);
  });

  it("en ny DailyScheduler uten registerrad feller, også når navnet ikke er en literal", () => {
    const named = [...API_SOURCES, { file: "a.ts", text: 'new DailyScheduler(pool, "zz-extra", 3).start();' }];
    expect(run({ apiSources: named })).toEqual(["daily_job_unregistered:zz-extra", "daily_scheduler_count:3:2"]);
    const hidden = [...API_SOURCES, { file: "b.ts", text: 'const name = "zz-hidden"; new DailyScheduler(pool, name, 3).start(); const s = "new DailyScheduler(pool)"; // new DailyScheduler(' }];
    expect(run({ apiSources: hidden })).toEqual(["daily_scheduler_count:3:2"]);
  });

  it("fjernes en testet rad, meldes jobben ubevist; en ukjent og en dobbel rad meldes", () => {
    expect(run({ register: { tested_jobs: [] } })).toEqual(["job_unproven:zz-tick"]);
    expect(run({ register: { flow_jobs: { flow: "ZZ-01", jobs: ["daily-brief", "zz-daily", "zz-gone"] } } })).toEqual(["job_unknown:zz-gone", "flow_job_not_run:zz-gone"]);
    expect(run({ register: { flow_jobs: { flow: "ZZ-01", jobs: ["daily-brief", "zz-daily", "zz-tick"] } } })).toEqual(["flow_job_not_run:zz-tick", "job_duplicate:zz-tick"]);
  });

  it("flytbeviset må finnes: flytrad (testet eller delbevis), flytfil og en kjøring av runDailyJobs", () => {
    expect(run({ files: { [FLOWS_PATH]: flows({ status: "planned" }) } })).toEqual(["flow_not_proven:ZZ-01"]);
    expect(run({ files: { [FLOWS_PATH]: flows({ status: "planned", partialProof: true }) } })).toEqual([]);
    expect(run({ register: { flow_jobs: { flow: "ZZ-09", jobs: ["daily-brief", "zz-daily"] } } })).toEqual(["flow_missing:ZZ-09", "flow_file_missing:ZZ-09"]);
    expect(run({ flowTestFiles: [] })).toEqual(["flow_file_missing:ZZ-01"]);
    expect(run({ files: { [FLOW_TEST]: 'it.skip("x", async () => { await runDailyJobs(); });\n' } })).toEqual(["flow_no_daily_runner:ZZ-01"]);
    expect(run({ files: { [RUN_DAILY_PATH]: "export const other = 1;\n" } })).toEqual(["run_daily_jobs_missing"]);
  });

  it("en daglig jobb som runDailyJobs filtrerer bort, på hvilken som helst måte, er ikke bevist av flyten", () => {
    const filters = [
      'name !== "zz-radar" && name !== "zz-daily"', '!["zz-radar", "zz-daily"].includes(name)', '!new Set(["zz-daily"]).has(name)', 'name === "zz-daily" ? false : true', "!SKIPPED_JOBS.includes(name)"
    ];
    for (const filter of filters) {
      const runner = `const SKIPPED_JOBS = ["zz-daily"];\nexport async function runDailyJobs() { return dailyJobNames().filter((name) => ${filter}); }\n`;
      expect(run({ files: { [RUN_DAILY_PATH]: runner } }), filter).toEqual(["flow_job_not_run:zz-daily"]);
    }
  });
});

describe("AC10: rødbevis: bevisraden", () => {
  it("et kall som er en streng, en kommentar, et annet navn eller i en hoppet-over blokk teller ikke", () => {
    const head = 'import { zzTick } from "../src/zz-wiring.ts";\n';
    const bodies = [
      'it("x", () => { const s = "zzTick()"; });', "// zzTick();", 'it("x", () => { zzTickExtra(); });', 'describe.skip("x", () => { zzTick(); });', 'it.skip("x", () => { zzTick(); });',
      'it.todo("x", () => { zzTick(); });', 'describe.todo("x", () => { zzTick(); });', 'it.skipIf(true)("x", () => { zzTick(); });', 'describe.runIf(false)("x", () => { zzTick(); });',
      'describe.skip.each([1])("x", () => { zzTick(); });', 'xit("x", () => { zzTick(); });'
    ];
    for (const body of bodies) expect(run({ files: { [TEST]: `${head}${body}\n` } }), body).toEqual(["test_no_call:zz-tick:zzTick"]);
    expect(run({ files: { [TEST]: `${head}it.each([1])("x", () => { zzTick(); });\n` } })).toEqual([]);
  });

  it("funksjonen må være navngitt i registreringsfilen, og via-filen må importeres av den", () => {
    const unused = 'import { zzOther, zzElsewhere } from "../src/zz-elsewhere.ts";\nit("x", () => { zzOther(); zzElsewhere(); });\n';
    expect(run({ files: { [TEST]: unused, "apps/api/src/zz-elsewhere.ts": "export function zzOther(): void {}\nexport function zzElsewhere(): void {}\n" }, ...tick({ calls: ["zzElsewhere"] }) })).toEqual(["call_not_in_registration:zz-tick:zzElsewhere", "test_not_importing:zz-tick"]);
    const files = { [WIRING]: 'import "./zz-via.ts";\nexport const zzStart = () => setInterval(() => 1, 1000);\n', "apps/api/src/zz-via.ts": "export function zzTick(): void {}\n", [TEST]: 'import { zzTick } from "../src/zz-via.ts";\nit("x", () => { zzTick(); });\n' };
    expect(run({ files, ...tick({ via: "apps/api/src/zz-via.ts" }) })).toEqual([]);
    // Via-filen finnes og har funksjonen, men registreringsfilen importerer den ikke.
    const loose = { ...files, [WIRING]: "export const zzStart = () => setInterval(() => 1, 1000);\n" };
    expect(run({ files: loose, ...tick({ via: "apps/api/src/zz-via.ts" }) })).toEqual(["via_not_imported:zz-tick:apps/api/src/zz-via.ts"]);
    expect(run({ ...tick({ via: "apps/api/src/zz-gone.ts" }) })).toEqual(["via_not_imported:zz-tick:apps/api/src/zz-gone.ts", "call_not_in_registration:zz-tick:zzTick"]);
  });

  it("testen må importere det den beviser: en urelatert test med et likt navn teller ikke", () => {
    const local = 'it("x", () => { const zzTick = (): void => {}; zzTick(); });\n';
    expect(run({ files: { [TEST]: local } })).toEqual(["test_not_importing:zz-tick"]);
    const unrelated = 'import { zzTick } from "../src/zz-unrelated.ts";\nit("x", () => { zzTick(); });\n';
    expect(run({ files: { "apps/api/src/zz-unrelated.ts": "export function zzTick(): void {}\n", [TEST]: unrelated } })).toEqual(["test_not_importing:zz-tick"]);
    const wiring = `${WIRING_CODE}const zzList: number[] = [];\nzzList.push(1);\n`;
    const push = 'import { zzOther } from "../src/zz-wiring.ts";\nit("x", () => { const list: number[] = []; list.push(1); zzOther(); });\n';
    expect(run({ files: { [WIRING]: wiring, [TEST]: push }, ...tick({ calls: ["push"] }) })).toEqual(["test_not_importing:zz-tick"]);
  });

  it("en funksjon bak en fabrikk, en dynamisk import og en re-eksport er gode bevis", () => {
    const runtime = "export function buildZz() { return { zzTick(): void {} }; }\n";
    const wiring = 'import { buildZz } from "./zz-runtime.ts";\nexport const zzStart = () => { const rt = buildZz(); setInterval(() => rt.zzTick(), 1000); };\n';
    const test = 'import { buildZz } from "../src/zz-runtime.ts";\nit("x", () => { buildZz().zzTick(); });\n';
    expect(run({ files: { "apps/api/src/zz-runtime.ts": runtime, [WIRING]: wiring, [TEST]: test } })).toEqual([]);
    expect(run({ files: { [TEST]: 'it("x", async () => { const { zzTick } = await import("../src/zz-wiring.ts"); zzTick(); });\n' } })).toEqual([]);
    for (const line of ['export { zzTick } from "./zz-wiring.ts";', 'export * from "./zz-wiring.ts";']) {
      const barrel = { "apps/api/src/zz-barrel.ts": `${line}\n`, [TEST]: 'import { zzTick } from "../src/zz-barrel.ts";\nit("x", () => { zzTick(); });\n' };
      expect(run({ files: barrel }), line).toEqual([]);
    }
    const made = { [WIRING]: 'export const zzTick = makeTick();\nexport const zzStart = () => setInterval(() => zzTick(), 1000);\n' };
    expect(run({ files: made })).toEqual([]);
  });

  it("en testfil utenfor standardsuiten, en manglende fil, en tom kalliste eller en manglende registreringsfil feller", () => {
    const outside = "modules/zz/notest/zz-tick.ts";
    const code = 'import { zzTick } from "../../../apps/api/src/zz-wiring.ts";\nit("x", () => { zzTick(); });\n';
    for (const file of [outside, "modules/system/test/flows/zz/zz-tick.test.ts"]) {
      const imports = file === outside ? code : code.replace("../../../apps", "../../../../../apps");
      expect(run({ files: { [file]: imports }, ...tick({ test: file }) }), file).toEqual([`test_not_in_suite:zz-tick:${file}`]);
    }
    expect(run(tick({ test: "apps/api/test/zz-missing.test.ts" }))).toEqual(["test_missing:zz-tick:apps/api/test/zz-missing.test.ts"]);
    expect(run(tick({ calls: [] }))).toEqual(["test_no_calls_listed:zz-tick"]);
    expect(run(tick({ file: "apps/api/src/zz-gone.ts" }))).toEqual(["registration_missing:zz-tick"]);
  });
});

describe("AC10: rødbevis: tidtakere, not_jobs og waivere", () => {
  it("en tidtaker i en annen prosess eller pakke uten klassifisering feller; en foreldet eller tynn ikke-jobb-rad også", () => {
    const extra = (file: string, code: string): string[] => run({ files: { [file]: code } });
    for (const file of ["apps/zz2-gateway/src/main.ts", "packages/zz/src/timer.ts"]) expect(extra(file, "setInterval(() => 1, 1000);\n"), file).toEqual([`timer_unclassified:${file}`]);
    expect(extra("modules/zz/src/timer.ts", "setInterval(() => 1, 1000);\n")).toEqual([]);
    expect(run({ register: { not_jobs: [] } })).toEqual([`timer_unclassified:${GATEWAY}`]);
    expect(run({ register: { not_jobs: [NOT_JOB, { file: "apps/api/src/zz-none.ts", reason: "Ingen tidtaker her, raden er foreldet." }] } })).toEqual(["not_job_stale:apps/api/src/zz-none.ts"]);
    expect(run({ register: { not_jobs: [{ ...NOT_JOB, reason: "kort" }] } })).toEqual([`not_job_reason_short:${GATEWAY}`]);
  });

  it("en selvplanleggende setTimeout-løkke er en tidtaker, hvor som helst; et engangskall er det ikke", () => {
    for (const file of ["apps/zz2-gateway/src/loop.ts", "modules/zz/src/loop.ts"]) {
      for (const code of ["function tick() { setTimeout(tick, 1000); }\n", "const schedule = () => { setTimeout(() => { void run().finally(schedule); }, 5); };\n", "class Zz { poll() { setTimeout(() => this.poll(), 5); } }\n"]) {
        expect(run({ files: { [file]: code } }), `${file} ${code}`).toEqual([`timer_unclassified:${file}`]);
      }
    }
    for (const code of ["const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));\n", "function once() { setTimeout(() => 1, 5); }\n", "// function t() { setTimeout(t, 1); }\n"]) {
      expect(run({ files: { "modules/zz/src/loop.ts": code } }), code).toEqual([]);
    }
  });

  it("en waiver dekker en ubevist jobb; utløpt, ukjent jobb, dobbel og ukjent eier feller", () => {
    const waive = (change: Record<string, string> = {}) => ({ id: "zz", job: "zz-tick", ...syntheticWaiver(), ...change });
    const waived = (...waivers: SweepRegister["waivers"]): string[] => run({ register: { tested_jobs: [], waivers } });
    expect(waived(waive())).toEqual([]);
    expect(waived(waive({ expires: "2026-06-14" }))).toEqual(["waiver_expired:zz:2026-06-14"]);
    expect(waived(waive({ job: "zz-gone" }))).toEqual(["job_unknown:zz-gone", "job_unproven:zz-tick"]);
    expect(waived(waive(), waive())).toEqual(["waiver_duplicate_id:zz", "job_duplicate:zz-tick"]);
    expect(waived(waive({ owner_wp: "WP-ZZ9" }))).toEqual(["waiver_owner_unknown:zz:WP-ZZ9"]);
    expect(run({ register: { schema_version: "9" } })).toEqual(["schema_version:9"]);
  });

  it("pinnen biter: et byttet, nytt eller tomt bevis, en ny ikke-jobb og en forlenget waiver gir andre fingeravtrykk", () => {
    const proof = digestOf(sweepProofLines(BASE));
    const changes: Array<Partial<SweepRegister>> = [
      { tested_jobs: [{ ...TICK, test: "apps/api/test/zz-other.test.ts" }] }, { tested_jobs: [{ ...TICK, calls: ["push"] }] }, { tested_jobs: [{ ...TICK, via: WIRING }] }, { tested_jobs: [] },
      { other_jobs: [{ ...TICK, job: "zz-proc", file: GATEWAY }] }, { not_jobs: [NOT_JOB, { file: "packages/zz/src/timer.ts", reason: NOT_JOB.reason }] }, { not_jobs: [] }
    ];
    for (const change of changes) expect(digestOf(sweepProofLines({ ...BASE, ...change })), JSON.stringify(change)).not.toBe(proof);
    expect(digestOf(sweepDigestLines({ ...BASE, waivers: [{ id: "zz", job: "zz-tick", ...syntheticWaiver({ expires: "2027-01-01" }) }] }))).not.toBe(
      digestOf(sweepDigestLines({ ...BASE, waivers: [{ id: "zz", job: "zz-tick", ...syntheticWaiver() }] })));
  });
});
