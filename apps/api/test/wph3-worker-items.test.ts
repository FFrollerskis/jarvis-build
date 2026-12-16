import { describe, expect, it } from "vitest";
import {
  WORKER_DISK_MAX_AGE_MS, type DiskReading, type WorkerAvailability, type WorkerHealth, type WorkerRegistryOverview, type WorkerRegistryRow, type WorkerRoleSummary
} from "@jarvis/core";
import {
  AVAILABILITY_FAIL_PERCENT, AVAILABILITY_WARN_PERCENT, DISK_FREE_FAIL_PERCENT, DISK_FREE_WARN_PERCENT, availabilityItems, diskItems
} from "../src/control-center/workers.ts";

/**
 * WP-H3: terskelene i Drift-senterets worker-elementer (tilgjengelighet og ledig disk) er KONTRAKT, ikke tilfeldige tall: advarsel under 99 % tilgjengelighet / 15 % ledig disk, feil under 95 % / 5 %, og en diskmåling eldre enn
 * 15 minutter er en advarsel. Rene funksjoner over en syntetisk oversikt (ingen database, ingen klokke): grensene testes på begge sider. Tallene står også i runbooken (`wph3-runbook.test.ts`).
 */
const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);
const iso = (ms: number): string => new Date(ms).toISOString();
const ZERO: Record<WorkerHealth, number> = { ok: 0, degraded: 0, stale: 0, gone: 0, stopped: 0 };

const availability = (percent: number | null): WorkerAvailability => ({
  role: "api", percent, ok_buckets: percent === null ? 0 : Math.round(percent), total_buckets: percent === null ? 0 : 100, window_ms: 100 * 300_000, since: iso(NOW - 100 * 300_000), reason: percent === null ? "too_short" : "measured"
});

function overviewWith(opts: { availability?: WorkerAvailability[]; disk?: DiskReading[] } = {}): WorkerRegistryOverview {
  const row: WorkerRegistryRow = {
    tenant_id: "tenant-items", worker_id: "api-items1", role: "api", build: "test", contract_version: 1, capabilities: [], status: "running", interval_ms: 30_000,
    started_at: iso(NOW - 3_600_000), last_seen_at: iso(NOW - 5_000), beats: 100, disk: opts.disk ?? []
  };
  const summary: WorkerRoleSummary = { role: "api", health: "ok", freshest: row, age_ms: 5_000, instances: { ...ZERO, ok: 1 }, lingering: [] };
  return { roles: opts.disk === undefined ? [] : [summary], availability: opts.availability ?? [], counters: [], measured_since: null, rows: opts.disk === undefined ? [] : [row] };
}

const availabilityOf = (percent: number | null): { status: string; facts: Record<string, unknown> } => {
  const item = availabilityItems(overviewWith({ availability: [availability(percent)] }), NOW).find((i) => i.id === "availability:api");
  expect(item, "elementet availability:api").toBeDefined();
  return item as never;
};

const GB = 1_000_000_000;
const diskOf = (freePercent: number, ageMs = 60_000): { status: string; facts: Record<string, unknown>; detail_no: string } => {
  const items = diskItems(overviewWith({ disk: [{ label: "root", free_bytes: Math.round((freePercent / 100) * 1000 * GB), total_bytes: 1000 * GB, measured_at: iso(NOW - ageMs) }] }), NOW);
  expect(items).toHaveLength(1);
  return items[0] as never;
};

describe("tilgjengelighet: terskelene (advarsel under 99 %, feil under 95 %)", () => {
  it("kontrakten er 99 og 95", () => {
    expect(AVAILABILITY_WARN_PERCENT).toBe(99);
    expect(AVAILABILITY_FAIL_PERCENT).toBe(95);
  });

  it.each([
    [100, "OK"], [99.5, "OK"], [99, "OK"], [98.9, "WARN"], [97, "WARN"], [95, "WARN"], [94.9, "FAIL"], [60, "FAIL"], [0, "FAIL"]
  ])("%s %% gir %s", (percent, status) => {
    const item = availabilityOf(percent);
    expect(item.status).toBe(status);
    expect(item.facts).toMatchObject({ measured: true, percent, method: "heartbeat_buckets_5min" });
  });

  it("uten fullført bøtte (null) er den IKKE målt (UNKNOWN) - aldri OK og aldri 100 %", () => {
    const item = availabilityOf(null);
    expect(item.status).toBe("UNKNOWN");
    expect(item.facts).toMatchObject({ measured: false });
    expect(item.facts["percent"]).toBeUndefined();
  });

  it("en forventet rolle uten noen måling er IKKE målt (UNKNOWN), også den som aldri har sendt et slag", () => {
    const worker = availabilityItems(overviewWith({ availability: [availability(100)] }), NOW).find((i) => i.id === "availability:worker");
    expect(worker?.status).toBe("UNKNOWN");
    expect(worker?.facts).toMatchObject({ measured: false });
  });
});

describe("ledig disk: terskelene (advarsel under 15 % ledig, feil under 5 %) og målingens alder", () => {
  it("kontrakten er 15, 5 og 15 minutter", () => {
    expect(DISK_FREE_WARN_PERCENT).toBe(15);
    expect(DISK_FREE_FAIL_PERCENT).toBe(5);
    expect(WORKER_DISK_MAX_AGE_MS).toBe(15 * 60_000);
  });

  it.each([
    [80, "OK"], [15.1, "OK"], [15, "OK"], [14.9, "WARN"], [10, "WARN"], [5, "WARN"], [4.9, "FAIL"], [1, "FAIL"]
  ])("%s %% ledig gir %s", (freePercent, status) => {
    const item = diskOf(freePercent);
    expect(item.status).toBe(status);
    expect(item.facts).toMatchObject({ measured: true, label: "root", method: "statfs" });
    expect(item.facts["free_percent"]).toBeCloseTo(freePercent, 1);
  });

  it("en måling eldre enn 15 minutter er en advarsel selv med god plass (prosessen har sluttet å måle); nøyaktig 15 minutter er ikke for gammel", () => {
    expect(diskOf(60, WORKER_DISK_MAX_AGE_MS).status).toBe("OK");
    const old = diskOf(60, WORKER_DISK_MAX_AGE_MS + 1_000);
    expect(old.status).toBe("WARN");
    expect(old.detail_no).toContain("eldre enn");
    // en gammel måling gjør aldri en FEIL om til en advarsel
    expect(diskOf(2, WORKER_DISK_MAX_AGE_MS + 1_000).status).toBe("FAIL");
  });

  it("en feilet måling er IKKE målt (UNKNOWN) med den lukkede feilkoden, og viser aldri en sti", () => {
    const items = diskItems(overviewWith({ disk: [{ label: "root", free_bytes: null, total_bytes: null, measured_at: iso(NOW - 1_000), error: "probe_timeout" }] }), NOW);
    expect(items).toHaveLength(1);
    expect(items[0]?.status).toBe("UNKNOWN");
    expect(items[0]?.facts).toMatchObject({ measured: false, error: "probe_timeout" });
    expect(JSON.stringify(items)).not.toContain("/");
  });
});
