import { afterEach, describe, expect, it, vi } from "vitest";
import type pg from "pg";
import { DailyScheduler, SKIPPED_KILL_SWITCH_MARKER } from "../src/scheduler.ts";

/**
 * WP-SECFIX4 fiksrunde 1 (F5): en daglig sveip som nødbremsen hopper over skal IKKE se ut som en vanlig fullføring i `scheduler_state`. `deliver` kan returnere `{ skipped: "kill_switch" }`; scheduleren avslutter da dagen
 * (ingen nytt forsøk, ingen automatisk catch-up) men skriver en fast markør (`last_error = 'skipped_kill_switch'`) sammen med `completed_at`. Ingen database: en fake pool fanger SQL-en og parametrene.
 * Tilstanden i databasen og helse-leseren testes mot ekte Postgres i `secfix4-scheduler-skip-db.test.ts`.
 */
afterEach(() => vi.restoreAllMocks());

type Kind = "claim" | "heartbeat" | "completed" | "skipped" | "failed" | "other";
const kindOf = (sql: string): Kind => {
  if (/^\s*INSERT INTO scheduler_state/.test(sql)) return "claim";
  if (/SET claimed_at = now\(\)/.test(sql)) return "heartbeat";
  if (/SET completed_at = now\(\)/.test(sql)) return /last_error/.test(sql) ? "skipped" : "completed";
  if (/SET retry_after = now\(\)/.test(sql)) return "failed";
  return "other";
};
function fakePool(): { pool: pg.Pool; queries: Array<{ sql: string; params: unknown[]; kind: Kind }> } {
  const queries: Array<{ sql: string; params: unknown[]; kind: Kind }> = [];
  const pool = { query: async (sql: string, params?: unknown[]) => { queries.push({ sql: String(sql), params: params ?? [], kind: kindOf(String(sql)) }); return { rows: [{ attempts: 1 }], rowCount: 1 }; } } as unknown as pg.Pool;
  return { pool, queries };
}
/** Kjører ÉN tikk av `start()` (time 0: claim forsøkes uansett klokkeslett) og returnerer spørringene frem til første avsluttende skriving (fullført, hoppet eller feilet). */
async function oneTick(deliver: () => Promise<unknown>): Promise<Array<{ sql: string; params: unknown[]; kind: Kind }>> {
  const { pool, queries } = fakePool();
  const timer = new DailyScheduler(pool, "skip-job", 0).start(deliver as never, 5, 60_000);
  try {
    await vi.waitFor(() => expect(queries.some((q) => q.kind === "completed" || q.kind === "skipped" || q.kind === "failed")).toBe(true), { timeout: 3000 });
  } finally {
    clearInterval(timer);
  }
  const end = queries.findIndex((q) => q.kind === "completed" || q.kind === "skipped" || q.kind === "failed");
  return queries.slice(0, end + 1);
}

describe("SECFIX4 F5: DailyScheduler bokfører en hoppet kjøring som hoppet, ikke som en vanlig fullføring", () => {
  it("markøren er en fast streng", () => {
    expect(SKIPPED_KILL_SWITCH_MARKER).toBe("skipped_kill_switch");
  });

  it("deliver gir { skipped: 'kill_switch' }: dagen avsluttes (completed_at) MED markøren i last_error, og ingen vanlig fullføring og ingen feil bokføres", async () => {
    const seen = await oneTick(async () => ({ skipped: "kill_switch" }));
    const last = seen[seen.length - 1]!;
    expect(last.kind).toBe("skipped");
    expect(last.sql).toMatch(/completed_at = now\(\)/);
    expect(last.sql).toMatch(/retry_after = NULL/);
    expect(last.params.slice(0, 1)).toEqual(["skip-job"]);
    expect(last.params[2]).toBe("skipped_kill_switch");
    expect(seen.filter((q) => q.kind === "completed" || q.kind === "failed")).toEqual([]);
  });

  it("deliver gir ingenting (kjørte): vanlig fullføring uten last_error (markøren settes aldri for en kjørt jobb)", async () => {
    const seen = await oneTick(async () => undefined);
    const last = seen[seen.length - 1]!;
    expect(last.kind).toBe("completed");
    expect(last.sql).not.toMatch(/last_error/);
    expect(last.params).toEqual(["skip-job", expect.any(String)]);
    expect(seen.some((q) => q.kind === "skipped")).toBe(false);
  });

  it("kun det NØYAKTIGE utfallet { skipped: 'kill_switch' } gir markøren: andre verdier er vanlig fullføring", async () => {
    for (const other of [{ skipped: "annet" }, { skipped: true }, true, 1, "kill_switch", {}, null]) {
      const seen = await oneTick(async () => other);
      expect(seen[seen.length - 1]!.kind, JSON.stringify(other)).toBe("completed");
    }
  });

  it("deliver kaster: feilhåndteringen er uendret (markFailed med backoff), og ingen markør skrives", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const seen = await oneTick(async () => { throw new Error("leverandør nede"); });
    const last = seen[seen.length - 1]!;
    expect(last.kind).toBe("failed");
    expect(last.params).toContain("leverandør nede");
    expect(seen.some((q) => q.kind === "skipped" || q.kind === "completed")).toBe(false);
  });

  it("markSkipped skriver nøyaktig markøren sammen med completed_at og tømmer retry_after (ingen nytt forsøk)", async () => {
    const { pool, queries } = fakePool();
    await new DailyScheduler(pool, "skip-job", 0).markSkipped();
    expect(queries).toHaveLength(1);
    expect(queries[0]!.kind).toBe("skipped");
    expect(queries[0]!.params[0]).toBe("skip-job");
    expect(queries[0]!.params[2]).toBe(SKIPPED_KILL_SWITCH_MARKER);
  });
});
