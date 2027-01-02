import { afterEach, describe, expect, it, vi } from "vitest";
import type pg from "pg";
import { DailyScheduler, observeDailySchedulerStarts } from "../src/scheduler.ts";

/** WP-WIRE1b: observatøren for jobbstarter er kun opplysende. Ingen database: `start()` kjører aldri en runde før intervallet, som ryddes straks. */
afterEach(() => {
  observeDailySchedulerStarts(null);
  vi.restoreAllMocks();
});

describe("observatøren for jobbstarter", () => {
  it("får jobbnavnet ved start; feiler den, starter jobben likevel og feilen logges", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const seen: string[] = [];
    observeDailySchedulerStarts((jobName) => {
      seen.push(jobName);
      throw new Error("synthetic");
    });
    const pool = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as pg.Pool;
    const timer = new DailyScheduler(pool, "w1b-observert", 7).start(async () => undefined);
    clearInterval(timer);
    expect(seen).toEqual(["w1b-observert"]);
    expect(errors.mock.calls.map((call) => String(call[0]))).toEqual([expect.stringContaining("daily_scheduler_observer_failed")]);
  });
});
