import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT, SYSTEM_PKG_DIR } from "../../src/paths.ts";
import { readApiSources } from "../../src/routes.ts";
import { RUN_DAILY_PATH, REGISTER_PATH, FLOWS_PATH, callsUnskipped, excludedFromDailyRun, intervalFiles, registerJobs, sweepDigestLines, sweepViolations, type SweepInput, type SweepRegister } from "../support/sweep-rules.ts";
import { unwiredFiles } from "../support/unwired-rules.ts";
import { MAX_EXPIRY, digestOf, knownOwnerWps, readConfig, todayUtc } from "../support/waivers.ts";
import { repoView, type RepoView } from "../support/wiring-graph.ts";

/**
 * WP-CRIT1 AC10: hver planlagt kjøring har en flyt eller en bevist kjøring, ellers en waiver. Hvert regelbrudd har et rødbevis mot en bevisst brutt kopi i minnet.
 */
const PINNED = {
  waivedJobs: 2,
  digest: "6d499d344cd0756fabfd00e3e8933e236cebfb5e4c366fee4744fdc556bb6c8d"
};

const register = readConfig<SweepRegister>("sweeps.json");
const rules = { today: todayUtc(), maxExpiry: MAX_EXPIRY, owners: knownOwnerWps() };
const base = repoView();
const reachedBase = unwiredFiles(base).reached;

const walk = (dir: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else out.push(relative(REPO_ROOT, path));
  }
  return out;
};
const flowTestFiles = walk(join(SYSTEM_PKG_DIR, "test", "flows"));
const apiSources = readApiSources();

function input(overrides: Partial<SweepInput> = {}): SweepInput {
  return { view: base, reached: reachedBase, flowTestFiles, apiSources, register, rules, ...overrides };
}
const violations = (overrides: Partial<SweepInput> = {}): string[] => sweepViolations(input(overrides));
const edit = (rel: string, change: (text: string) => string): RepoView => repoView({ [rel]: change(base.read(rel)) });
const withRegister = (change: (r: SweepRegister) => SweepRegister): Partial<SweepInput> => ({ register: change(register) });
const tested = (job: string, change: (t: SweepRegister["tested_jobs"][number]) => SweepRegister["tested_jobs"][number]): Partial<SweepInput> =>
  withRegister((r) => ({ ...r, tested_jobs: r.tested_jobs.map((t) => (t.job === job ? change(t) : t)) }));

describe("AC10: planlagte kjøringer (ekte kilder)", () => {
  it("ingen brudd: hver jobb i registeret og i andre prosesser har flyt, test eller waiver", () => {
    expect(violations()).toEqual([]);
  });

  it("jobblisten er ikke tom, og kjørebeviset for de daglige jobbene filtrerer kun radaren (ingen tom kontroll)", () => {
    expect(registerJobs(base).length).toBeGreaterThanOrEqual(51);
    expect(register.flow_jobs.jobs.length).toBeGreaterThanOrEqual(28);
    expect(excludedFromDailyRun(base)).toEqual(["evolution-radar-sweep"]);
    expect(intervalFiles(base, reachedBase)).toContain("apps/api/src/main.ts");
    expect(callsUnskipped(base, "apps/api/test/d416-chat-jobs-db.test.ts", "sweepDeliveries")).toBe(true);
    // Kun omtalt i en tekst (kildevakt), aldri kalt: må ikke telle.
    expect(callsUnskipped(base, "apps/api/test/wpb4-claude-budget-wiring.test.ts", "startClaudeBudgetAlerts")).toBe(false);
  });

  it("antall og fingeravtrykk for waivede jobber er pinnet (kan bare gå ned)", () => {
    expect(register.waivers.length).toBe(PINNED.waivedJobs);
    expect(digestOf(sweepDigestLines(register))).toBe(PINNED.digest);
  });
});

describe("AC10: rødbevis", () => {
  it("en ny jobb i registeret uten flyt, test eller waiver feller", () => {
    const view = edit(REGISTER_PATH, (t) => {
      const parsed = JSON.parse(t) as { jobs: unknown[] };
      parsed.jobs.push({ job: "zz-new-sweep", kind: "interval", class: "config", file: "apps/api/src/main.ts" });
      return JSON.stringify(parsed);
    });
    expect(violations({ view })).toEqual(["job_unproven:zz-new-sweep"]);
  });

  it("en ny DailyScheduler uten registerrad feller, også når navnet ikke er en literal", () => {
    const zz = { file: "zz.ts", text: 'new DailyScheduler(pool, "zz-daily", 3).start();' };
    expect(violations({ apiSources: [...apiSources, zz] })).toEqual(["daily_job_unregistered:zz-daily", "daily_scheduler_count:30:29"]);
    const hidden = { file: "zz.ts", text: 'const name = "zz-hidden"; new DailyScheduler(pool, name, 3).start(); const s = "new DailyScheduler(pool)"; // new DailyScheduler(' };
    expect(violations({ apiSources: [...apiSources, hidden] })).toEqual(["daily_scheduler_count:30:29"]);
  });

  it("fjernes en testet rad, meldes jobben ubevist; en ukjent og en dobbel rad meldes", () => {
    expect(violations(withRegister((r) => ({ ...r, tested_jobs: r.tested_jobs.filter((t) => t.job !== "executive-drain") })))).toEqual(["job_unproven:executive-drain"]);
    expect(violations(withRegister((r) => ({ ...r, flow_jobs: { ...r.flow_jobs, jobs: [...r.flow_jobs.jobs, "zz-gone"] } })))).toEqual(["job_unknown:zz-gone", "flow_job_not_run:zz-gone"]);
    expect(violations(withRegister((r) => ({ ...r, flow_jobs: { ...r.flow_jobs, jobs: [...r.flow_jobs.jobs, "executive-drain"] } })))).toEqual(["flow_job_not_run:executive-drain", "job_duplicate:executive-drain"]);
  });

  it("radaren kan ikke stå på flytlisten: flyten filtrerer den bort", () => {
    const change = withRegister((r) => ({ ...r, flow_jobs: { ...r.flow_jobs, jobs: [...r.flow_jobs.jobs, "evolution-radar-sweep"] }, tested_jobs: r.tested_jobs.filter((t) => t.job !== "evolution-radar-sweep") }));
    expect(violations(change)).toEqual(["flow_job_not_run:evolution-radar-sweep"]);
  });

  it("et kall som blir en streng, kommentar eller hoppet-over blokk teller ikke", () => {
    const file = "apps/api/test/d416-chat-jobs-db.test.ts";
    const renamed = edit(file, (t) => t.replaceAll("sweepDeliveries(", "noSuchCall("));
    expect(violations({ view: renamed })).toEqual(["test_no_call:chat-job-delivery-sweep:sweepDeliveries"]);
    const skipped = edit(file, (t) => t.replaceAll(/\bdescribe\(/g, "describe.skip(").replaceAll(/^it\(/gm, "it.skip("));
    expect(violations({ view: skipped })).toEqual(["test_no_call:chat-job-delivery-sweep:sweepDeliveries"]);
  });

  it("funksjonen må være navngitt i jobbens registreringsfil, og via-filen må importeres av den", () => {
    expect(violations(tested("chat-job-delivery-sweep", (t) => ({ ...t, calls: ["enqueue"] })))).toContain("call_not_in_registration:chat-job-delivery-sweep:enqueue");
    expect(violations(tested("connections-event-queue", (t) => ({ ...t, via: "apps/api/src/vision-runtime.ts" })))).toContain("call_not_in_registration:connections-event-queue:startConnections");
    expect(violations(tested("connections-event-queue", (t) => ({ ...t, via: "apps/api/src/zz-gone.ts" })))).toEqual(["via_not_imported:connections-event-queue:apps/api/src/zz-gone.ts", "call_not_in_registration:connections-event-queue:startConnections"]);
  });

  it("en testfil utenfor standardsuiten, en manglende fil eller en tom kalliste feller", () => {
    const flowTest = "modules/system/test/flows/core/xx-02.flow.test.ts";
    expect(violations(tested("executive-drain", (t) => ({ ...t, test: flowTest, calls: ["runDailyJobs"] })))).toContain(`test_not_in_suite:executive-drain:${flowTest}`);
    expect(violations(tested("executive-drain", (t) => ({ ...t, test: "apps/api/test/zz.test.ts" })))).toEqual(["test_missing:executive-drain:apps/api/test/zz.test.ts"]);
    expect(violations(tested("executive-drain", (t) => ({ ...t, calls: [] })))).toEqual(["test_no_calls_listed:executive-drain"]);
    expect(violations(tested("executive-drain", (t) => ({ ...t, file: "apps/api/src/zz-gone.ts" })))).toEqual(["registration_missing:executive-drain"]);
  });

  it("flytbeviset må finnes: flytrad, flytfil og runDailyJobs", () => {
    const planned = edit(FLOWS_PATH, (t) => {
      const parsed = JSON.parse(t) as { flows: { id: string; partialProof?: boolean }[] };
      for (const f of parsed.flows) if (f.id === "XX-02") delete f.partialProof;
      return JSON.stringify(parsed);
    });
    expect(violations({ view: planned })).toEqual(["flow_not_proven:XX-02"]);
    expect(violations({ flowTestFiles: flowTestFiles.filter((f) => !f.endsWith("xx-02.flow.test.ts")) })).toEqual(["flow_file_missing:XX-02"]);
    const flow = flowTestFiles.find((f) => f.endsWith("xx-02.flow.test.ts")) as string;
    expect(violations({ view: edit(flow, (t) => t.replaceAll("runDailyJobs(", "noRun(")) })).toContain("flow_no_daily_runner:XX-02");
    expect(violations({ view: edit(RUN_DAILY_PATH, (t) => t.replace("export async function runDailyJobs", "export async function otherRunner")) })).toContain("run_daily_jobs_missing");
    const filtered = edit(RUN_DAILY_PATH, (t) => t.replace('name !== "evolution-radar-sweep"', 'name !== "evolution-radar-sweep" && name !== "daily-brief"'));
    expect(violations({ view: filtered })).toEqual(["flow_job_not_run:daily-brief"]);
  });

  it("en ny tidtaker i en annen prosess uten klassifisering feller, en foreldet ikke-jobb-rad også", () => {
    const server = "apps/browser-gateway/src/main.ts";
    const view = edit(server, (t) => `${t}\nsetInterval(() => undefined, 1000);\n`);
    expect(violations({ view, reached: unwiredFiles(view).reached })).toEqual([`timer_unclassified:${server}`]);
    expect(violations(withRegister((r) => ({ ...r, not_jobs: [...r.not_jobs, { file: "apps/web/src/server.ts", reason: "Ingen tidtaker her, raden er foreldet." }] })))).toEqual(["not_job_stale:apps/web/src/server.ts"]);
    expect(violations(withRegister((r) => ({ ...r, not_jobs: [] })))).toEqual(["timer_unclassified:apps/voice-gateway/src/server.ts"]);
    expect(violations(withRegister((r) => ({ ...r, not_jobs: r.not_jobs.map((n) => ({ ...n, reason: "kort" })) })))).toEqual(["not_job_reason_short:apps/voice-gateway/src/server.ts"]);
  });

  it("uekte waivere feller: utløpt, ukjent jobb, og uten waiveren er jobben ubevist", () => {
    expect(violations({ rules: { ...rules, today: "2027-07-01" } })).toEqual(["waiver_expired:incident-producers:2027-03-31", "waiver_expired:device-registry-refresh:2027-06-30"]);
    expect(violations(withRegister((r) => ({ ...r, waivers: [] })))).toEqual(["job_unproven:device-registry-refresh", "job_unproven:incident-producers"]);
    expect(violations(withRegister((r) => ({ ...r, waivers: r.waivers.map((w) => (w.id === "device-registry-refresh" ? { ...w, job: "zz" } : w)) })))).toEqual(["job_unknown:zz", "job_unproven:device-registry-refresh"]);
  });
});
