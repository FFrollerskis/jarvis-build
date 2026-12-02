import type pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SweepFailureCollector } from "@jarvis/contracts";
import { runLedgerReconcileForAllTenants } from "../src/ledger-reconcile.ts";

/**
 * WP-HARD1 (review B, L5/L6): sinkene til ledger-sveipet (`tool_ledger_reconcile_failed` og den delte `SweepFailure.error`) skal aldri bære et token-fragment. Feilteksten er bygget slik at et token KRYSSER kuttgrensen
 * (120 tegn): et rått `.slice(0, 120)` (kutt FØR skann) etterlater `ghp_` + 5 tegn, under skannerens minstelengde, og fragmentet overlever til `scheduler_state.last_error`. Rekkefølgen skal være skann FØRST, kutt etterpå.
 * Poolen er en feilende stubb (`connect()` kaster), så sveipet feiler per tenant uten database.
 */
const TOKEN = ["gh", "p_", "Q".repeat(36)].join("");
const CONFIG = { reservedTtlMinutes: 60, unverifiedTtlHours: 24 };
const straddling = (prefixLength: number): string => `${"x".repeat(prefixLength)} ${TOKEN} slutt`;

function failingPool(message: string): pg.Pool {
  return { connect: async () => { throw new Error(message); } } as unknown as pg.Pool;
}

afterEach(() => vi.restoreAllMocks());

describe("(review B, L5/L6) ledger-sveipets feilsinker skanner FØR de kutter", () => {
  for (const prefix of [105, 110, 114, 116, 118]) {
    it(`et token som krysser 120-tegnsgrensen (${prefix} tegn foran): hverken loggen eller SweepFailure.error bærer et fragment`, async () => {
      const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      const failures = new SweepFailureCollector();
      const summary = await runLedgerReconcileForAllTenants(failingPool(straddling(prefix)), CONFIG, failures, undefined, async () => ["tenant-a"]);
      expect(summary.failed_tenants).toBe(1);
      const logged = spy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(logged).toContain("tool_ledger_reconcile_failed");
      expect(logged, "loggen").not.toContain("ghp_");
      expect(logged, "loggen").not.toMatch(/Q{4}/);
      const recorded = failures.failures.map((f) => f.error).join("\n");
      expect(recorded, "SweepFailure.error").not.toContain("ghp_");
      expect(recorded, "SweepFailure.error").not.toMatch(/Q{4}/);
      expect(failures.failures).toHaveLength(1);
      expect(failures.failures[0]?.error.length ?? 0).toBeLessThanOrEqual(120);
    });
  }

  it("kontroll: en vanlig feiltekst uten token er uendret i både logg og SweepFailure.error (kun kuttet ved 120)", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const failures = new SweepFailureCollector();
    await runLedgerReconcileForAllTenants(failingPool("connection refused"), CONFIG, failures, undefined, async () => ["tenant-a"]);
    expect(failures.failures[0]?.error).toBe("connection refused");
    expect(spy.mock.calls.map((c) => String(c[0])).join("\n")).toContain("connection refused");
  });

  it("en kastet ikke-Error (streng med token) bærer aldri teksten: koden `non_error_thrown` i både logg og SweepFailure.error", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const failures = new SweepFailureCollector();
    const pool = { connect: async () => { throw `token ${TOKEN} avvist`; } } as unknown as pg.Pool;
    await runLedgerReconcileForAllTenants(pool, CONFIG, failures, undefined, async () => ["tenant-a"]);
    expect(failures.failures[0]?.error).toBe("non_error_thrown");
    expect(spy.mock.calls.map((c) => String(c[0])).join("\n")).not.toContain("ghp_");
  });
});
