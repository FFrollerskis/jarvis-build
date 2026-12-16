import { afterEach, describe, expect, it, vi } from "vitest";
import { RETRIEVAL_REPORT_DEFAULTS, RetrievalGuard, type RetrievalScope, type RetrievalViolationSink } from "@jarvis/core";

/**
 * WP-MC8b fiksrunde 2 (F5, delta-review LOW-9): OVERLØPSLOGG ÉN GANG PER VINDU, og oppsummeringen bærer antallet. Før fiksen ble `overflowLogged` satt ved det første overløpet og nullstilt kun i `drain()`
 * (som ingen produksjonskode kalte): én logglinje for hele prosessens levetid, uten antall, så et pågående overløp (hengende sink) var usynlig etter den første linjen. Nå: den første overløpslinjen per
 * (vindu, årsak) skrives med en gang, og når vinduet utløper (timer, neste overløp i et nytt vindu eller `drain()`) skrives ÉN oppsummering med antallet (`overflowed_reports`, `by_code`). Konsollen blokkeres aldri av en hengende sink.
 * Syntetiske data; hengende sinker er løfter som aldri avgjøres; klokken er injisert, så testene er ikke tidsfølsomme.
 */
const B = "tenant-iso-b";
const scope = (extra: Partial<RetrievalScope> = {}): RetrievalScope => ({ entry: "test:Entry.read", tenantId: "tenant-iso-a", ...extra });
const lines = (errors: { mock: { calls: unknown[][] } }, msg: string): Array<Record<string, unknown>> =>
  errors.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>).filter((l) => l["msg"] === msg);

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("F5: overløpslogg ÉN gang per vindu, og oppsummeringen bærer antallet", () => {
  it("300 rapporter mot en hengende sink over to vinduer: to overløpslinjer (én per vindu) og to oppsummeringer med riktig antall (pre-fix: én linje for hele levetiden, uten antall)", () => {
    let now = 9_000_000;
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const never = new Promise<void>(() => undefined);
    const guard = new RetrievalGuard({ sink: { report: () => never }, coalesceMs: 0, maxFullReportsPerWindow: 1_000_000, now: () => now });
    const cap = RETRIEVAL_REPORT_DEFAULTS.maxPending;
    let wrong = 0;
    const send = (n: number): void => {
      for (let i = 0; i < n; i += 1) {
        const out = guard.admit([{ tenant_id: B }, { tenant_id: `t-${i}`, id: "mine" }], scope({ tenantId: `t-${i}` }));
        if (out.length !== 1 || out[0]?.["id"] !== "mine") wrong += 1;
      }
    };
    send(150); // vindu 1: 64 startet, 86 over taket
    expect(lines(errors, "retrieval_violation_report_overflow")).toEqual([{ msg: "retrieval_violation_report_overflow", code: "pending_cap_reached", max_pending: cap }]);
    expect(guard.overflowed).toBe(150 - cap);
    now += 30_000; // fortsatt vindu 1
    send(10);
    expect(lines(errors, "retrieval_violation_report_overflow")).toHaveLength(1);
    now += RETRIEVAL_REPORT_DEFAULTS.windowMs; // vindu 2 (hengende sink: køen er fortsatt full)
    send(140);
    expect(lines(errors, "retrieval_violation_report_overflow")).toHaveLength(2);
    expect(lines(errors, "retrieval_violation_report_overflow_summary").map((l) => l["overflowed_reports"])).toEqual([150 - cap + 10]); // vindu 1 ble oppsummert da vindu 2 begynte
    void guard.drain(); // drain() sender oppsummeringen av siste vindu SYNKRONT (før den venter på sinken, som aldri svarer)
    const summaries = lines(errors, "retrieval_violation_report_overflow_summary");
    expect(summaries.map((l) => l["overflowed_reports"])).toEqual([150 - cap + 10, 140]);
    expect(summaries[0]).toMatchObject({ by_code: { pending_cap_reached: 150 - cap + 10 }, window_ms: RETRIEVAL_REPORT_DEFAULTS.windowMs });
    expect(guard.overflowed).toBe(300 - cap);
    expect(guard.violations).toBe(300);
    expect(wrong).toBe(0); // svaret er alltid uendret
    expect(JSON.stringify(errors.mock.calls)).not.toContain("mine"); // aldri radinnhold
  });

  it("oppsummeringen kommer også av seg selv når vinduet utløper (uten ny trafikk og uten drain)", async () => {
    vi.useFakeTimers();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const never = new Promise<void>(() => undefined);
    const guard = new RetrievalGuard({ sink: { report: () => never }, coalesceMs: 0, maxFullReportsPerWindow: 1_000_000 });
    for (let i = 0; i < RETRIEVAL_REPORT_DEFAULTS.maxPending + 5; i += 1) guard.admit([{ tenant_id: B }], scope({ tenantId: `t-${i}` }));
    expect(lines(errors, "retrieval_violation_report_overflow")).toHaveLength(1);
    expect(lines(errors, "retrieval_violation_report_overflow_summary")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(RETRIEVAL_REPORT_DEFAULTS.windowMs - 1);
    expect(lines(errors, "retrieval_violation_report_overflow_summary")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2);
    expect(lines(errors, "retrieval_violation_report_overflow_summary")).toHaveLength(1);
    expect(lines(errors, "retrieval_violation_report_overflow_summary")[0]).toMatchObject({ overflowed_reports: 5, by_code: { pending_cap_reached: 5 } });
  });

  it("etter at køen er tom og drain() er ferdig rapporteres overløp på nytt med en ny linje (drain avslutter vinduet)", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const releases: Array<() => void> = [];
    const sink: RetrievalViolationSink = { report: () => new Promise<void>((resolve) => { releases.push(resolve); }) };
    const guard = new RetrievalGuard({ sink, coalesceMs: 0, maxFullReportsPerWindow: 1_000_000 });
    const cap = RETRIEVAL_REPORT_DEFAULTS.maxPending;
    for (let i = 0; i < cap + 3; i += 1) guard.admit([{ tenant_id: B }], scope({ tenantId: `t-${i}` }));
    const drained = guard.drain();
    for (const release of releases) release();
    await drained;
    expect(lines(errors, "retrieval_violation_report_overflow")).toHaveLength(1);
    expect(lines(errors, "retrieval_violation_report_overflow_summary")).toHaveLength(1);
    releases.length = 0;
    for (let i = 0; i < cap + 2; i += 1) guard.admit([{ tenant_id: B }], scope({ tenantId: `u-${i}` }));
    expect(lines(errors, "retrieval_violation_report_overflow")).toHaveLength(2);
    const second = guard.drain();
    for (const release of releases) release();
    await second;
    expect(lines(errors, "retrieval_violation_report_overflow_summary").map((l) => l["overflowed_reports"])).toEqual([3, 2]);
  });

  it("ulike overløpsårsaker i samme vindu får hver sin første linje og hver sin telling i oppsummeringen", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const never = new Promise<void>(() => undefined);
    const guard = new RetrievalGuard({ sink: { report: () => never }, coalesceMs: 0, maxFullReportsPerWindow: 1_000_000, maxWindows: 70 });
    for (let i = 0; i < 70 + 2; i += 1) guard.admit([{ tenant_id: B }], scope({ tenantId: `t-${i}` })); // 64 startet, 6 over pending-taket, 2 over vindustaket
    void guard.drain();
    const first = lines(errors, "retrieval_violation_report_overflow");
    expect(first.map((l) => l["code"]).sort()).toEqual(["pending_cap_reached", "window_cap_reached"]);
    const summary = lines(errors, "retrieval_violation_report_overflow_summary");
    expect(summary).toHaveLength(1);
    expect(summary[0]).toMatchObject({ overflowed_reports: 8, by_code: { pending_cap_reached: 6, window_cap_reached: 2 } });
    expect(guard.overflowed).toBe(8);
  });

  it("overløpsvinduet roterer NØYAKTIG ved windowMs: ett millisekund før er det samme vindu, ved grensen et nytt", async () => {
    let now = 11_000_000;
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const guard = new RetrievalGuard({ sink: { report: () => undefined }, maxPending: 0, coalesceMs: 0, maxFullReportsPerWindow: 1_000_000, now: () => now });
    const hit = (i: number): void => void guard.admit([{ tenant_id: B }], scope({ tenantId: `t-${i}` })); // maxPending 0: hvert kall overløper
    hit(0);
    now += RETRIEVAL_REPORT_DEFAULTS.windowMs - 1;
    hit(1);
    expect(lines(errors, "retrieval_violation_report_overflow")).toHaveLength(1);
    expect(lines(errors, "retrieval_violation_report_overflow_summary")).toHaveLength(0);
    now += 1; // nøyaktig windowMs etter starten av overløpsvinduet
    hit(2);
    expect(lines(errors, "retrieval_violation_report_overflow")).toHaveLength(2);
    expect(lines(errors, "retrieval_violation_report_overflow_summary").map((l) => l["overflowed_reports"])).toEqual([2]);
    await guard.drain();
  });

  it("taket på utestående rapporter og `maxPending: 0` er som før (kun telling), og en linje + oppsummering per vindu", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const guard = new RetrievalGuard({ sink: { report: () => undefined }, maxPending: 0 });
    expect(guard.admit([{ tenant_id: B }], scope())).toEqual([]);
    guard.flushCalls();
    await guard.drain();
    expect(guard.overflowed).toBe(1);
    expect(lines(errors, "retrieval_violation_report_overflow")).toHaveLength(1);
    expect(lines(errors, "retrieval_violation_report_overflow_summary")[0]).toMatchObject({ overflowed_reports: 1 });
  });
});
