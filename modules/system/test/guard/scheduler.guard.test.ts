import { afterEach, describe, expect, it, vi } from "vitest";
import { SETTLED_BY, dailyJobNames, osloDate, osloEvening, osloWeekday, settleDailySchedulers, unsettledSchedulerRows } from "../../src/scheduler.ts";
import { runDailyJobs } from "../support/full-flow.ts";

/**
 * Ferdigmarkeringen av api-ets daglige jobber (flyter som varer over et minutt bruker den, se scheduler.ts): navneuttrekket må treffe de ekte kildene (feil høyt, aldri en tom liste),
 * og dato og SQL må være de schedulerne selv bruker. At api-et faktisk ikke tar igjen noen jobb etterpå, bevises av flyten som bruker den.
 */

interface Call {
  readonly text: string;
  readonly values: readonly unknown[];
}

function recordingPool(rows: unknown[] = []): { pool: { query: (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }> }; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    pool: {
      query: async (text: string, values: unknown[] = []) => {
        calls.push({ text, values });
        return { rows };
      }
    }
  };
}

describe("dailyJobNames", () => {
  it("trekker ut navnene fra `new DailyScheduler(pool, \"...\")` og tar med briefen", () => {
    const names = dailyJobNames([
      { file: "main.ts", text: 'new DailyScheduler(pool, "alpha-sweep", envHour("A", 3)).start();\nnew DailyScheduler(\n  pool,\n  "beta-sweep",\n  9\n);\nnew DailyScheduler(pool, "alpha-sweep", 4);' },
      { file: "other.ts", text: 'const scheduler = new DailyScheduler(other, "ikke-denne", 1);' }
    ]);
    expect(names).toEqual(["alpha-sweep", "beta-sweep", "daily-brief"]);
  });

  it("de ekte api-kildene gir minst tjue jobber", () => {
    const names = dailyJobNames();
    expect(names.length).toBeGreaterThanOrEqual(20);
    expect(names).toContain("daily-brief");
    expect([...names].sort()).toEqual(names);
  });
});

describe("osloDate", () => {
  it("bruker Europe/Oslo-dato: rett etter midnatt lokal tid er neste dag selv om UTC fortsatt er forrige dag", () => {
    expect(osloDate(new Date("2026-12-17T23:30:00Z"))).toBe("2026-12-18");
    expect(osloDate(new Date("2026-12-17T10:00:00Z"))).toBe("2026-12-17");
    expect(osloDate(new Date("2026-07-01T22:30:00Z"))).toBe("2026-07-02");
  });
});

describe("osloEvening og osloWeekday (kjøretidspunktet for de daglige jobbene i flytene)", () => {
  it("kl. 23 i Oslo på datoen, vinter og sommer, også på døgnene klokken stilles og ved nyttår", () => {
    for (const [day, utc] of [["2026-12-28", "22:00"], ["2027-01-01", "22:00"], ["2027-03-28", "21:00"], ["2026-10-25", "22:00"], ["2027-07-15", "21:00"]] as const) {
      const at = new Date(osloEvening(day));
      expect(at.toISOString(), day).toBe(`${day}T${utc}:00.000Z`);
      expect(osloDate(at), day).toBe(day);
    }
  });

  it("ukedagen følger kalenderdatoen (0 = søndag), også ved nyttår", () => {
    expect([osloWeekday("2026-12-28"), osloWeekday("2027-01-01"), osloWeekday("2027-01-03"), osloWeekday("2027-01-04")]).toEqual([1, 5, 0, 1]);
  });
});

describe("runDailyJobs: datoen og klokken (midnatt mellom oppsett og jobbkjøring)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Kjører den ekte `runDailyJobs` mot stubbet api og database, med Oslo-klokken satt til `now`. Gir datoen radene ble lest for og forskyvningen api-et fikk. */
  async function run(now: string, jobsDay: string): Promise<{ day: unknown; shift: number; total: number }> {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(now));
    let total = 0;
    const shifts: number[] = [];
    const days: unknown[] = [];
    const api = {
      proc: {
        shiftTime: async (ms: number): Promise<number> => {
          total += ms;
          if (ms !== 0) shifts.push(ms);
          return total;
        },
        fireIntervals: async (): Promise<unknown> => ({ fired: 1, errors: 0, registered: 1 }),
        allOutput: (): string => `{"msg":"business_weekly_brief_skipped","skipped":["tenant-org:owner_not_sovereign"]}`
      }
    };
    const query = async (_sql: string, params: unknown[]): Promise<{ rows: unknown[] }> => {
      days.push(params[0]);
      return { rows: dailyJobNames().map((job_name) => ({ job_name, completed_at: new Date(), last_error: null })) };
    };
    await runDailyJobs({ db: { adminPool: { query } } } as never, api as never, { jobsDay, orgTenantId: "tenant-org" });
    return { day: days[0], shift: shifts[0] ?? 0, total };
  }

  it("samme dag: kjører for jobsDay, fram til kl. 23, og stiller klokken tilbake etterpå", async () => {
    expect(await run("2026-12-28T13:00:00+01:00", "2026-12-28")).toEqual({ day: "2026-12-28", shift: 10 * 3_600_000, total: 0 });
  });

  it("sent på kvelden: klokken skrus aldri bakover", async () => {
    expect(await run("2026-12-28T23:30:00+01:00", "2026-12-28")).toEqual({ day: "2026-12-28", shift: 0, total: 0 });
  });

  it("døgnet har skiftet (eller nesten) siden oppsettet: samme ukedag en uke senere, fram i tid", async () => {
    for (const now of ["2026-12-28T23:55:00+01:00", "2026-12-29T00:10:00+01:00"]) {
      const result = await run(now, "2026-12-28");
      expect(result, now).toEqual({ day: "2027-01-04", shift: osloEvening("2027-01-04") - new Date(now).getTime(), total: 0 });
      expect(result.shift, now).toBeGreaterThan(0);
      expect(osloWeekday("2027-01-04")).toBe(osloWeekday("2026-12-28"));
    }
  });
});

describe("settleDailySchedulers", () => {
  const files = [{ file: "main.ts", text: Array.from({ length: 21 }, (_, i) => `new DailyScheduler(pool, "job-${String(i)}", 3);`).join("\n") }];

  it("skriver én ferdig rad per jobb for dagens dato med flytens egen markør", async () => {
    const { pool, calls } = recordingPool();
    const names = await settleDailySchedulers(pool as never, { files, now: new Date("2026-12-17T10:00:00Z") });
    expect(names).toHaveLength(22);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toMatch(/INSERT INTO scheduler_state \(job_name, run_date, claimed_by, completed_at\)/);
    expect(calls[0]?.text).toMatch(/ON CONFLICT DO NOTHING/);
    expect(calls[0]?.values).toEqual([names, "2026-12-17", SETTLED_BY]);
  });

  it("feiler høyt når navneuttrekket gir for få jobber (kildene har endret stil)", async () => {
    const { pool, calls } = recordingPool();
    await expect(settleDailySchedulers(pool as never, { files: [{ file: "main.ts", text: 'new DailyScheduler(pool, "a", 1);' }] })).rejects.toThrow("scheduler_settle_too_few_jobs:2<20");
    expect(calls).toEqual([]);
  });

  it("unsettledSchedulerRows returnerer bare rader flyten ikke selv skrev", async () => {
    const { pool } = recordingPool([
      { job_name: "a", claimed_by: SETTLED_BY },
      { job_name: "b", claimed_by: "api-1234" },
      { job_name: "c", claimed_by: null }
    ]);
    expect(await unsettledSchedulerRows(pool as never)).toEqual([
      { job_name: "b", claimed_by: "api-1234" },
      { job_name: "c", claimed_by: null }
    ]);
  });
});
