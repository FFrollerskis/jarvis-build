import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SweepFailedError, SweepFailureCollector, failOnSweepFailures, type OutcomeLedgerCounts, type OutcomeLedgerReader, type OutcomeRecorderPort } from "@jarvis/contracts";
import { listBusinessTenantIds } from "@jarvis/core";
import { runOutcomeRetention } from "@jarvis/outcome-ledger/writer";
import type pg from "pg";
import { OUTCOME_LEDGER_FLAG, startOutcomeLedger, type OutcomeLedgerRuntime } from "../src/outcome-ledger-wiring.ts";
import { projectTenant, type TenantProjectionSummary } from "../src/outcome-ledger-projector.ts";

vi.mock("@jarvis/core", async (importOriginal) => ({ ...(await importOriginal<typeof import("@jarvis/core")>()), listBusinessTenantIds: vi.fn() }));
vi.mock("@jarvis/outcome-ledger/writer", async (importOriginal) => ({ ...(await importOriginal<typeof import("@jarvis/outcome-ledger/writer")>()), runOutcomeRetention: vi.fn() }));
vi.mock("../src/outcome-ledger-projector.ts", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/outcome-ledger-projector.ts")>()), projectTenant: vi.fn() }));

/**
 * WP-EV11 punkt 8 (jobben, uten database): `runSweep` isolerer hver tenant (en feil stopper aldri de andre), samler feil som LUKKEDE koder i `SweepFailureCollector` (aldri feilteksten), kjører oppbevaringen også når føringen feilet, gir kjøringens korrelasjon videre, og logger kun tall.
 * Selve føringen og oppbevaringen er mocket her; kjøretidsbeviset mot ekte Postgres er `wpev11-projector-db.test.ts` og `wpev11-flow-db.test.ts`.
 */
const NO_POOL = new Proxy({}, { get: () => { throw new Error("pool_touched"); } }) as unknown as pg.Pool;
const NO_RECORDER = new Proxy({}, { get: () => { throw new Error("recorder_touched"); } }) as unknown as OutcomeRecorderPort;
const emptyCounts = (): OutcomeLedgerCounts => ({ experiments_by_status: { registered: 0, running: 0, closed: 0, aborted: 0 }, decisions: 0, actions: 0, observations: 0, claims_by_domain_method: [], last_registered_at: null, truncated: false });
const READER: OutcomeLedgerReader = {
  counts: async () => emptyCounts(),
  decisionTree: async () => { throw new Error("must_not_be_called"); },
  listByCursor: async () => { throw new Error("must_not_be_called"); },
  trackRecord: async () => { throw new Error("must_not_be_called"); }
};

const listTenants = vi.mocked(listBusinessTenantIds);
const project = vi.mocked(projectTenant);
const retention = vi.mocked(runOutcomeRetention);

const projection = (tenant: string, over: Partial<TenantProjectionSummary> = {}): TenantProjectionSummary => ({
  tenant_id: tenant, candidates: 2, capped: false, projected: 2, skipped: { design_changed: 1 }, observations_unrepresentable: 0, rows_new: { experiments: 1, decisions: 2, observations: 2, status_advances: 1 }, failed: 0, first_failure_code: null, ...over
});
const swept = (tenant: string, over: Partial<Awaited<ReturnType<typeof runOutcomeRetention>>> = {}): Awaited<ReturnType<typeof runOutcomeRetention>> => ({
  tenant_id: tenant, decisions_deleted: 1, actions_deleted: 0, observations_deleted: 2, experiments_deleted: 1, more_pending: false, ...over
});

const logLines: Array<Record<string, unknown>> = [];
async function runtime(): Promise<OutcomeLedgerRuntime> {
  logLines.length = 0;
  return startOutcomeLedger({ pool: NO_POOL, processKind: "api", env: { [OUTCOME_LEDGER_FLAG]: "on", JARVIS_EV_OUTCOME_RETENTION_DAYS: "90" }, reader: READER, recorder: NO_RECORDER, log: (l) => logLines.push(l) });
}

let errorLines: string[] = [];
beforeEach(() => {
  listTenants.mockReset();
  project.mockReset();
  retention.mockReset();
  errorLines = [];
  vi.spyOn(console, "error").mockImplementation((line?: unknown) => { errorLines.push(String(line)); });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("runSweep: hver tenant isolert, lukkede koder, korrelasjon videre", () => {
  it("en feil i én tenants føring eller oppbevaring stopper aldri de andre; hvert steg kjører for hver tenant; feilene samles som lukkede koder", async () => {
    const rt = await runtime();
    listTenants.mockResolvedValue(["t-a", "t-b", "t-c"]);
    const secretish = "password=hunter2 host=10.0.0.5";
    project.mockImplementation(async (_deps, tenant) => {
      if (tenant === "t-b") throw Object.assign(new Error(`connect failed ${secretish}`), { code: "08006" });
      if (tenant === "t-c") return projection("t-c", { failed: 2, first_failure_code: "ledger_unavailable/pg_57014", rows_new: { experiments: 0, decisions: 0, observations: 0, status_advances: 0 }, projected: 0, candidates: 2 });
      return projection(tenant);
    });
    retention.mockImplementation(async (_pool, options) => {
      if (options.tenant_id === "t-c") throw Object.assign(new Error(`serialization ${secretish}`), { reason: "ledger_unavailable", sqlstate: "40001", name: "OutcomeLedgerError" });
      return swept(options.tenant_id);
    });
    const failures = new SweepFailureCollector();
    const summary = await rt.runSweep(failures, { task_id: "sched:evolution-outcome-ledger-sweep:2026-12-16", trace_id: "sched-evolution-outcome-ledger-sweep-2026-12-16-a1" });

    expect(project.mock.calls.map((c) => c[1])).toEqual(["t-a", "t-b", "t-c"]);
    expect(retention.mock.calls.map((c) => c[1].tenant_id)).toEqual(["t-a", "t-b", "t-c"]);
    expect(failures.failures).toEqual([
      { tenant_id: "t-b", scope: "projection", error: "projection_failed:pg_08006" },
      { tenant_id: "t-c", scope: "projection", error: "projection_failed:ledger_unavailable/pg_57014" },
      { tenant_id: "t-c", scope: "retention", error: "retention_failed:ledger_unavailable/pg_40001" }
    ]);
    expect(summary).toMatchObject({
      tenants: 3, failed_tenants: 2, candidates: 4, projected: 2, capped_tenants: 0, skipped: { design_changed: 2 },
      rows_new: { experiments: 1, decisions: 2, observations: 2, status_advances: 1 }, deleted: { decisions: 2, actions: 0, observations: 4, experiments: 2 }, retention_more_pending: false
    });
    // verken feilteksten, verten eller passordet når loggen eller feilsamleren
    const everything = JSON.stringify([logLines, errorLines, failures.failures]);
    expect(everything).not.toContain("hunter2");
    expect(everything).not.toContain("10.0.0.5");
    expect(everything).not.toContain("connect failed");
    expect(errorLines.map((l) => (JSON.parse(l) as { msg: string }).msg).sort()).toEqual(["ev11_outcomes_projection_failed", "ev11_outcomes_projection_failed", "ev11_outcomes_retention_failed"]);
  });

  it("`failOnSweepFailures` (slik main.ts kaller jobben) kaster ETTER at alle tenanter er forsøkt, med kun lukkede koder i meldingen", async () => {
    const rt = await runtime();
    listTenants.mockResolvedValue(["t-a", "t-b"]);
    project.mockImplementation(async (_deps, tenant) => {
      if (tenant === "t-a") throw Object.assign(new Error("boom host=10.0.0.5"), { code: "57P01" });
      return projection(tenant);
    });
    retention.mockImplementation(async (_pool, options) => swept(options.tenant_id));
    const run = { task_id: "sched:evolution-outcome-ledger-sweep:2026-12-16", trace_id: "sched-evolution-outcome-ledger-sweep-2026-12-16-a1" };
    const error = await failOnSweepFailures("evolution-outcome-ledger-sweep", (failures) => rt.runSweep(failures, run)).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(SweepFailedError);
    expect((error as SweepFailedError).message).toBe("evolution-outcome-ledger-sweep: 1 tenant-feil (t-a/projection: projection_failed:pg_57P01)");
    expect(project).toHaveBeenCalledTimes(2); // t-b ble behandlet etter t-a sin feil
    expect(retention).toHaveBeenCalledTimes(2);
  });

  it("en ren kjøring kaster ikke og gir tellinger; en gjentakelse er like trygg (føringen er idempotent, så kjøringen kan gjentas av planleggeren)", async () => {
    const rt = await runtime();
    listTenants.mockResolvedValue(["t-a"]);
    project.mockResolvedValue(projection("t-a"));
    retention.mockResolvedValue(swept("t-a"));
    await expect(failOnSweepFailures("evolution-outcome-ledger-sweep", (failures) => rt.runSweep(failures))).resolves.toBeUndefined();
    await expect(failOnSweepFailures("evolution-outcome-ledger-sweep", (failures) => rt.runSweep(failures))).resolves.toBeUndefined();
    expect(errorLines).toEqual([]);
  });

  it("kjøringens korrelasjon følger med: `task_id` = planleggerens, `session_id` = forsøkets `trace_id`; uten planlegger brukes en fast manuell korrelasjon", async () => {
    const rt = await runtime();
    listTenants.mockResolvedValue(["t-a"]);
    project.mockResolvedValue(projection("t-a"));
    retention.mockResolvedValue(swept("t-a"));
    await rt.runSweep(undefined, { task_id: "sched:evolution-outcome-ledger-sweep:2026-12-16", trace_id: "sched-evolution-outcome-ledger-sweep-2026-12-16-a3" });
    await rt.runSweep();
    expect(project.mock.calls[0]?.[2]).toEqual({ task_id: "sched:evolution-outcome-ledger-sweep:2026-12-16", session_id: "sched-evolution-outcome-ledger-sweep-2026-12-16-a3" });
    expect(project.mock.calls[1]?.[2]).toEqual({ task_id: "sched:evolution-outcome-ledger-sweep:manual", session_id: "sched-evolution-outcome-ledger-sweep-manual" });
  });

  it("oppbevaringsgrensen fra miljøet brukes både i føringen (leser bare yngre utfall) og i oppbevaringen", async () => {
    const rt = await runtime();
    listTenants.mockResolvedValue(["t-a"]);
    project.mockResolvedValue(projection("t-a"));
    retention.mockResolvedValue(swept("t-a"));
    await rt.runSweep();
    expect(project.mock.calls[0]?.[3]).toEqual({ retention_days: 90 });
    expect(retention.mock.calls[0]?.[1]).toEqual({ tenant_id: "t-a", retention_days: 90 });
  });

  it("ingen forretnings-tenant: ingenting føres og ingenting slettes (no-op), og tenant-listen hentes med taket 200", async () => {
    const rt = await runtime();
    listTenants.mockResolvedValue([]);
    const summary = await rt.runSweep(new SweepFailureCollector());
    expect(summary.tenants).toBe(0);
    expect(project).not.toHaveBeenCalled();
    expect(retention).not.toHaveBeenCalled();
    expect(listTenants.mock.calls[0]?.[1]).toBe(200);
  });

  it("kan ikke tenant-listen hentes, feiler hele jobben (planleggeren prøver igjen) og ingenting annet kjøres", async () => {
    const rt = await runtime();
    listTenants.mockRejectedValue(new Error("enumeration_failed"));
    await expect(rt.runSweep()).rejects.toThrow("enumeration_failed");
    expect(project).not.toHaveBeenCalled();
    expect(retention).not.toHaveBeenCalled();
  });

  it("taket og etterslepet synliggjøres i oppsummeringen (aldri stille): capped_tenants, more_pending, urepresenterbare observasjoner, hopp per lukket årsak", async () => {
    const rt = await runtime();
    listTenants.mockResolvedValue(["t-a", "t-b"]);
    project.mockImplementation(async (_deps, tenant) => (tenant === "t-a"
      ? projection(tenant, { capped: true, observations_unrepresentable: 3, skipped: { no_control: 2, design_changed: 1 } })
      : projection(tenant, { skipped: { no_control: 1, rejected_secret_detected: 4 } })));
    retention.mockImplementation(async (_pool, options) => swept(options.tenant_id, { more_pending: options.tenant_id === "t-b" }));
    const summary = await rt.runSweep();
    expect(summary.capped_tenants).toBe(1);
    expect(summary.observations_unrepresentable).toBe(3);
    expect(summary.skipped).toEqual({ no_control: 3, design_changed: 1, rejected_secret_detected: 4 });
    expect(summary.retention_more_pending).toBe(true);
    const line = logLines.find((l) => l["msg"] === "ev11_outcomes_sweep_completed");
    expect(line).toBeDefined();
    expect(Object.keys(line as object).sort()).toEqual(["candidates", "capped_tenants", "deleted", "failed_tenants", "msg", "observations_unrepresentable", "projected", "retention_more_pending", "rows_new", "skipped", "tenants"]);
    expect(JSON.stringify(line)).not.toMatch(/t-a|t-b/);
  });
});
