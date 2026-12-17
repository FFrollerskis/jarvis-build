import { afterEach, describe, expect, it, vi } from "vitest";
import type pg from "pg";
import { RetrievalGuard, RETRIEVAL_REPORT_DEFAULTS, createAuditViolationSink, type RetrievalReportMeta, type RetrievalScope, type RetrievalViolation, type RetrievalViolationSink } from "@jarvis/core";

/**
 * WP-MC8b fiksrunde 1 (F2, reviewer A-MEDIUM-2): INGEN STRUPING AV RAPPORTERINGEN. Når RLS svikter skal vakten hverken flomme revisjonstabellen eller poolen:
 *  - brudd samles PER KALL (én rapport per (organisasjon, inngang, sesjon, oppgave); leddene `#...` i samme kall slås sammen),
 *  - en rate-grense per (organisasjon, inngang) per vindu: de første N rapportene føres fullt ut, resten telles og føres som ÉN oppsummering per vindu,
 *  - et tak på utestående rapporter (`pending`): overløp telles og blokkerer aldri en lesing.
 * Svaret endres aldri, og det FØRSTE bruddet i et vindu føres alltid fullt ut. Syntetiske data; ingen database (revisjonstransaksjonen telles mot en skriptet pool).
 */
const A = "tenant-iso-a";
const B = "tenant-iso-b";
const scope = (extra: Partial<RetrievalScope> = {}): RetrievalScope => ({ entry: "test:Entry.read", tenantId: A, ...extra });
const foreign = (n = 1): Array<Record<string, unknown>> => Array.from({ length: n }, (_, i) => ({ tenant_id: B, id: `f-${i}` }));
const own = (n = 1): Array<Record<string, unknown>> => Array.from({ length: n }, (_, i) => ({ tenant_id: A, id: `o-${i}` }));

interface Seen {
  scope: RetrievalScope;
  violations: readonly RetrievalViolation[];
  meta: RetrievalReportMeta | undefined;
}
function collect(): { sink: RetrievalViolationSink; seen: Seen[] } {
  const seen: Seen[] = [];
  return { seen, sink: { report: (s, v, meta) => void seen.push({ scope: s, violations: v, meta }) } };
}

afterEach(() => vi.restoreAllMocks());

describe("samling per kall", () => {
  it("seks ledd i ÉTT kall som alle bryter gir ÉN rapport med alle overtredelsene og alle leddene (A sin `amp`-probe: før var det seks)", async () => {
    const { sink, seen } = collect();
    const guard = new RetrievalGuard({ sink });
    for (const leg of ["a", "b", "c", "d", "e", "f"]) expect(guard.admit([...foreign(2), ...own(1)], scope({ entry: `test:Entry.read#${leg}` }))).toHaveLength(1);
    guard.flushCalls();
    await guard.drain();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.violations).toHaveLength(12);
    expect(new Set(seen[0]?.violations.map((v) => v.entry))).toEqual(new Set(["a", "b", "c", "d", "e", "f"].map((l) => `test:Entry.read#${l}`)));
    expect(seen[0]?.meta?.kind).toBe("full");
    expect(guard.violations).toBe(12); // tellerne er uendret
  });

  it("samme leddnavn seks ganger (reviewerens probe: alle seks får samme entry) gir fortsatt én rapport", async () => {
    const { sink, seen } = collect();
    const guard = new RetrievalGuard({ sink });
    for (let i = 0; i < 6; i += 1) guard.admit(foreign(2), scope({ entry: "memory:MemoryRetriever.search" }));
    await guard.drain();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.violations).toHaveLength(12);
  });

  it("ett kall holder høyst maxViolationsPerCall (1000) enkeltovertredelser i rapporten, også over flere ledd; `violations` teller alle (fiksrunde 2, F9: G20)", async () => {
    const { sink, seen } = collect();
    const guard = new RetrievalGuard({ sink });
    const cap = RETRIEVAL_REPORT_DEFAULTS.maxViolationsPerCall;
    expect(cap).toBe(1_000);
    expect(guard.admit(foreign(cap + 500), scope())).toEqual([]);
    expect(guard.admit(foreign(10), scope({ entry: "test:Entry.read#leg" }))).toEqual([]);
    guard.flushCalls();
    await guard.drain();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.violations).toHaveLength(cap);
    expect(guard.violations).toBe(cap + 510);
    // rett under taket tas alt med (taket er et tak, ikke en avkorting av små kall)
    const small = collect();
    const guard2 = new RetrievalGuard({ sink: small.sink });
    guard2.admit(foreign(cap - 1), scope());
    guard2.admit(foreign(1), scope());
    guard2.flushCalls();
    await guard2.drain();
    expect(small.seen[0]?.violations).toHaveLength(cap);
  });

  it("ulike organisasjoner og ulike innganger samles ikke (hver får sin rapport)", async () => {
    const { sink, seen } = collect();
    const guard = new RetrievalGuard({ sink });
    guard.admit(foreign(), scope({ entry: "test:One.read" }));
    guard.admit(foreign(), scope({ entry: "test:Two.read" }));
    guard.admit([{ tenant_id: A }], scope({ entry: "test:One.read", tenantId: B }));
    await guard.drain();
    expect(seen.map((s) => `${s.scope.tenantId}|${s.scope.entry}`).sort()).toEqual([`${A}|test:One.read`, `${A}|test:Two.read`, `${B}|test:One.read`].sort());
  });

  it("to etterfølgende kall (flushCalls mellom) gir to rapporter innenfor budsjettet", async () => {
    const { sink, seen } = collect();
    const guard = new RetrievalGuard({ sink });
    guard.admit(foreign(), scope());
    guard.flushCalls();
    guard.admit(foreign(), scope());
    await guard.drain();
    expect(seen).toHaveLength(2);
    expect(seen.every((s) => s.meta?.kind === "full")).toBe(true);
  });

  it("stille periode: legg som kommer med kort mellomrom (under ro-perioden) slås sammen uten flushCalls, og rapporten kommer av seg selv", async () => {
    vi.useFakeTimers();
    try {
      const { sink, seen } = collect();
      const guard = new RetrievalGuard({ sink });
      guard.admit(foreign(), scope());
      await vi.advanceTimersByTimeAsync(RETRIEVAL_REPORT_DEFAULTS.coalesceMs - 10);
      guard.admit(foreign(), scope());
      await vi.advanceTimersByTimeAsync(RETRIEVAL_REPORT_DEFAULTS.coalesceMs - 10);
      expect(seen).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(20);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.violations).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("øvre ventetid: et kall som aldri blir stille (stadig nye ledd) rapporteres likevel senest etter maxCoalesceMs", async () => {
    vi.useFakeTimers();
    try {
      const { sink, seen } = collect();
      const guard = new RetrievalGuard({ sink });
      for (let t = 0; t < RETRIEVAL_REPORT_DEFAULTS.maxCoalesceMs + 500; t += RETRIEVAL_REPORT_DEFAULTS.coalesceMs / 2) {
        guard.admit(foreign(), scope());
        await vi.advanceTimersByTimeAsync(RETRIEVAL_REPORT_DEFAULTS.coalesceMs / 2);
      }
      expect(seen.length).toBeGreaterThanOrEqual(1);
      expect(seen[0]?.violations.length).toBeGreaterThan(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("legitime kall (ingen fremmede rader) gir aldri en rapport, aldri en timer som holder prosessen i live", async () => {
    const { sink, seen } = collect();
    const guard = new RetrievalGuard({ sink });
    for (let i = 0; i < 100; i += 1) guard.admit(own(3), scope());
    guard.flushCalls();
    await guard.drain();
    expect(seen).toHaveLength(0);
    expect(guard.violations).toBe(0);
  });

  it("alle timere vakten oppretter (kallets samletimer, vinduets timer og overløpsvinduets timer) er unref'et: en prosess som har sett et brudd kan avslutte uten å vente (fiksrunde 2, F9: G23, G24)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined); // overløpslinjen under
    /** Timerne `fn` oppretter (kun de, i rekkefølge): fanget fra `setTimeout` uten å endre den. */
    const timersOf = (fn: () => void): Array<{ hasRef(): boolean }> => {
      const spy = vi.spyOn(globalThis, "setTimeout");
      const before = spy.mock.results.length;
      try {
        fn();
        return spy.mock.results.slice(before).map((r) => r.value as { hasRef(): boolean });
      } finally {
        spy.mockRestore();
      }
    };
    const { sink } = collect();
    const guard = new RetrievalGuard({ sink, maxWindows: 1 });
    const first = timersOf(() => void guard.admit(foreign(), scope()));
    expect(first.length).toBeGreaterThanOrEqual(2); // vinduets timer og kallets samletimer
    for (const timer of first) expect(timer.hasRef(), "samle-/vindustimer").toBe(false);
    // en annen organisasjon når taket på vinduer (1): overløpet åpner overløpsvinduet, som har sin egen timer
    const second = timersOf(() => void guard.admit(own(), scope({ tenantId: B })));
    expect(second.length).toBeGreaterThanOrEqual(1);
    for (const timer of second) expect(timer.hasRef(), "overløpsvinduets timer").toBe(false);
    expect(guard.overflowed).toBe(1);
    await guard.drain();
  });
});

describe("rate-grense per (organisasjon, inngang) per vindu", () => {
  it("25 kall som alle bryter gir maks N fulle rapporter + ÉN oppsummering (aldri 25)", async () => {
    const { sink, seen } = collect();
    const guard = new RetrievalGuard({ sink });
    const N = RETRIEVAL_REPORT_DEFAULTS.maxFullReportsPerWindow;
    for (let i = 0; i < 25; i += 1) {
      expect(guard.admit([...foreign(2), ...own(1)], scope())).toHaveLength(1); // svaret endres aldri
      guard.flushCalls();
    }
    await guard.drain();
    expect(seen).toHaveLength(N + 1);
    expect(seen.slice(0, N).every((s) => s.meta?.kind === "full" && s.violations.length === 2)).toBe(true);
    const summary = seen[N] as Seen;
    expect(summary.meta?.kind).toBe("summary");
    expect(summary.meta?.suppressed_reports).toBe(25 - N);
    expect(summary.meta?.suppressed_violations).toBe((25 - N) * 2);
    expect(summary.violations).toEqual([]); // ingen enkeltrader i oppsummeringen
    expect(guard.violations).toBe(50); // alt telles
  });

  it("det FØRSTE bruddet i et vindu føres alltid fullt ut, også etter en lang stille periode og også for en annen organisasjon midt i en flom", async () => {
    let now = 1_000_000;
    const { sink, seen } = collect();
    const guard = new RetrievalGuard({ sink, now: () => now });
    for (let i = 0; i < 30; i += 1) {
      guard.admit(foreign(), scope());
      guard.flushCalls();
    }
    // en annen organisasjon i samme inngang har sitt eget budsjett
    guard.admit([{ tenant_id: A }], scope({ tenantId: B }));
    guard.flushCalls();
    await guard.drain();
    const bReport = seen.find((s) => s.scope.tenantId === B);
    expect(bReport?.meta?.kind).toBe("full");
    expect(bReport?.violations).toHaveLength(1);
    // vinduet utløper: neste brudd er fullt ut igjen
    now += RETRIEVAL_REPORT_DEFAULTS.windowMs + 1;
    const before = seen.length;
    guard.admit(foreign(3), scope());
    guard.flushCalls();
    await guard.drain();
    const fresh = seen.slice(before).filter((s) => s.meta?.kind === "full" && s.scope.tenantId === A);
    expect(fresh).toHaveLength(1);
    expect(fresh[0]?.violations).toHaveLength(3);
  });

  it("utløpt vindu oppdages ved neste brudd uten drain: oppsummering for det gamle vinduet og en FULL rapport i det nye (M5)", async () => {
    let now = 5_000_000;
    const { sink, seen } = collect();
    const guard = new RetrievalGuard({ sink, now: () => now, maxFullReportsPerWindow: 2 });
    for (let i = 0; i < 6; i += 1) {
      guard.admit(foreign(), scope());
      guard.flushCalls();
    }
    expect(seen.filter((s) => s.meta?.kind === "full")).toHaveLength(2);
    expect(seen.filter((s) => s.meta?.kind === "summary")).toHaveLength(0);
    now += RETRIEVAL_REPORT_DEFAULTS.windowMs + 1;
    guard.admit(foreign(2), scope());
    guard.flushCalls();
    const summaries = seen.filter((s) => s.meta?.kind === "summary");
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.meta?.suppressed_reports).toBe(4);
    const fulls = seen.filter((s) => s.meta?.kind === "full");
    expect(fulls).toHaveLength(3);
    expect(fulls[2]?.violations).toHaveLength(2);
    await guard.drain();
  });

  it("grensen mellom to vinduer er EKSAKT windowMs: ett millisekund før er det samme vindu, på grensen er det et nytt (fiksrunde 2, F9: G09)", async () => {
    let now = 7_000_000;
    const { sink, seen } = collect();
    const guard = new RetrievalGuard({ sink, now: () => now, maxFullReportsPerWindow: 1 });
    const fulls = (): number => seen.filter((s) => s.meta?.kind === "full").length;
    const summaries = (): number => seen.filter((s) => s.meta?.kind === "summary").length;
    guard.admit(foreign(), scope());
    guard.flushCalls(); // vindu 1: budsjettet på én full rapport er brukt
    now += RETRIEVAL_REPORT_DEFAULTS.windowMs - 1;
    guard.admit(foreign(), scope());
    guard.flushCalls(); // fortsatt vindu 1: holdt tilbake, ingen oppsummering ennå
    expect([fulls(), summaries()]).toEqual([1, 0]);
    now += 1; // nøyaktig windowMs etter vinduets start
    guard.admit(foreign(), scope());
    guard.flushCalls(); // vindu 2: oppsummering for vindu 1 og en ny full rapport (budsjettet er nytt)
    expect([fulls(), summaries()]).toEqual([2, 1]);
    expect(seen.find((s) => s.meta?.kind === "summary")?.meta?.suppressed_reports).toBe(1);
    await guard.drain();
  });

  it("to sesjoner i samme organisasjon og inngang samles IKKE til én rapport (M2)", async () => {
    const { sink, seen } = collect();
    const guard = new RetrievalGuard({ sink });
    guard.admit(foreign(), scope({ sessionId: "sess-1" }));
    guard.admit(foreign(), scope({ sessionId: "sess-2" }));
    guard.flushCalls();
    await guard.drain();
    expect(seen.filter((s) => s.meta?.kind === "full")).toHaveLength(2);
    expect(new Set(seen.map((s) => s.scope.sessionId))).toEqual(new Set(["sess-1", "sess-2"]));
  });

  it("to oppgaver i samme sesjon, organisasjon og inngang samles IKKE til én rapport: hver rapport bærer sin egen oppgave-id (fiksrunde 2, F9: G07)", async () => {
    const { sink, seen } = collect();
    const guard = new RetrievalGuard({ sink });
    guard.admit(foreign(), scope({ sessionId: "sess-1", taskId: "task-1" }));
    guard.admit(foreign(2), scope({ sessionId: "sess-1", taskId: "task-2" }));
    guard.flushCalls();
    await guard.drain();
    const fulls = seen.filter((s) => s.meta?.kind === "full");
    expect(fulls).toHaveLength(2);
    expect(fulls.map((s) => [s.scope.taskId, s.violations.length]).sort()).toEqual([["task-1", 1], ["task-2", 2]]);
    // kontroll: samme sesjon OG samme oppgave samles fortsatt til én rapport
    const again = collect();
    const second = new RetrievalGuard({ sink: again.sink });
    second.admit(foreign(), scope({ sessionId: "sess-1", taskId: "task-1" }));
    second.admit(foreign(), scope({ sessionId: "sess-1", taskId: "task-1", entry: "test:Entry.read#leg" }));
    await second.drain();
    expect(again.seen).toHaveLength(1);
    expect(again.seen[0]?.violations).toHaveLength(2);
  });

  it("oppsummeringen føres også av seg selv når vinduet utløper (uten at noen kaller drain)", async () => {
    vi.useFakeTimers();
    try {
      const { sink, seen } = collect();
      const guard = new RetrievalGuard({ sink });
      const N = RETRIEVAL_REPORT_DEFAULTS.maxFullReportsPerWindow;
      for (let i = 0; i < N + 4; i += 1) {
        guard.admit(foreign(), scope());
        guard.flushCalls();
      }
      expect(seen).toHaveLength(N);
      await vi.advanceTimersByTimeAsync(RETRIEVAL_REPORT_DEFAULTS.windowMs + 5);
      expect(seen).toHaveLength(N + 1);
      expect(seen[N]?.meta).toMatchObject({ kind: "summary", suppressed_reports: 4, suppressed_violations: 4 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("budsjettet kan stilles (maxFullReportsPerWindow) og et budsjett på 1 gir 1 + oppsummering", async () => {
    const { sink, seen } = collect();
    const guard = new RetrievalGuard({ sink, maxFullReportsPerWindow: 1 });
    for (let i = 0; i < 4; i += 1) {
      guard.admit(foreign(), scope());
      guard.flushCalls();
    }
    await guard.drain();
    expect(seen.map((s) => s.meta?.kind)).toEqual(["full", "summary"]);
    expect(seen[1]?.meta?.suppressed_reports).toBe(3);
  });

  it("konsollsinken og revisjonssinken bærer oppsummeringen uten innhold (kun tellere, årsaker og inngang)", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const guard = new RetrievalGuard({ maxFullReportsPerWindow: 1 });
    for (let i = 0; i < 3; i += 1) {
      guard.admit([{ tenant_id: B, id: "hemmelig-innhold" }], scope());
      guard.flushCalls();
    }
    await guard.drain();
    const lines = errors.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ msg: "retrieval_isolation_violation", count: 1 });
    expect(lines[1]).toMatchObject({ msg: "retrieval_isolation_violation_summary", entry: "test:Entry.read", tenant_id: A, suppressed_reports: 2, suppressed_violations: 2, reasons: { tenant_mismatch: 2 } });
    expect(JSON.stringify(lines)).not.toContain("hemmelig-innhold");
    expect(JSON.stringify(lines)).not.toContain(B);
  });
});

describe("tak på utestående rapporter", () => {
  it("pending-taket holder: overløp telles, svaret er uendret og drain() er ferdig når sinken løser seg", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const releases: Array<() => void> = [];
    let started = 0;
    const sink: RetrievalViolationSink = { report: () => new Promise<void>((resolve) => { started += 1; releases.push(resolve); }) };
    const guard = new RetrievalGuard({ sink });
    const cap = RETRIEVAL_REPORT_DEFAULTS.maxPending;
    const tenants = Array.from({ length: cap + 40 }, (_, i) => `tenant-flood-${i}`); // ulike organisasjoner: rate-grensen er ikke det som stopper her
    for (const t of tenants) {
      expect(guard.admit([{ tenant_id: B, id: "x" }, { tenant_id: t, id: "mine" }], scope({ tenantId: t }))).toEqual([{ tenant_id: t, id: "mine" }]); // lesingen blokkeres aldri
      guard.flushCalls();
    }
    expect(started).toBe(cap);
    expect(guard.overflowed).toBe(40);
    expect(guard.violations).toBe(cap + 40);
    const drained = guard.drain();
    for (const release of releases) release();
    await expect(drained).resolves.toBeUndefined();
    expect(JSON.stringify(errors.mock.calls)).toContain("retrieval_violation_report_overflow");
    // etter at køen er tom rapporteres det igjen
    guard.admit([{ tenant_id: B }], scope({ tenantId: "tenant-after" }));
    guard.flushCalls();
    expect(started).toBe(cap + 1);
    for (const release of releases) release();
    await guard.drain();
  });

  it("taket kan stilles, og et tak på 0 gir kun telling (aldri en blokkert lesing)", async () => {
    const { sink, seen } = collect();
    const guard = new RetrievalGuard({ sink, maxPending: 0 });
    expect(guard.admit(foreign(2), scope())).toEqual([]);
    guard.flushCalls();
    await guard.drain();
    expect(seen).toHaveLength(0);
    expect(guard.overflowed).toBe(1);
    expect(guard.violations).toBe(2);
  });
});

describe("revisjonssinken: én transaksjon per rapport", () => {
  function countingPool(): { pool: pg.Pool; begins: () => number; inserts: () => unknown[][] } {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const client = {
      async query(sql: string, params: unknown[] = []) {
        queries.push({ sql, params });
        return { rows: [], rowCount: 0 };
      },
      release() {}
    };
    return {
      pool: { connect: async () => client } as unknown as pg.Pool,
      begins: () => queries.filter((q) => q.sql === "BEGIN").length,
      inserts: () => queries.filter((q) => /INSERT INTO audit_events/.test(q.sql)).map((q) => q.params)
    };
  }

  it("seks ledd som bryter i ett kall gir ÉN revisjonstransaksjon med én rad som lister leddene", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { pool, begins, inserts } = countingPool();
    const guard = new RetrievalGuard({ sink: createAuditViolationSink(pool) });
    for (const leg of ["a", "b", "c", "d", "e", "f"]) guard.admit(foreign(2), scope({ entry: `memory:MemoryRetriever.search#${leg}` }));
    await guard.drain();
    expect(begins()).toBe(1);
    expect(inserts()).toHaveLength(1);
    expect(JSON.stringify(inserts()[0])).toContain("retrieval_isolation_violation");
  });

  it("flommen gir maks N + 1 revisjonstransaksjoner (aldri 25)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { pool, begins } = countingPool();
    const guard = new RetrievalGuard({ sink: createAuditViolationSink(pool) });
    for (let i = 0; i < 25; i += 1) {
      guard.admit(foreign(2), scope());
      guard.flushCalls();
    }
    await guard.drain();
    expect(begins()).toBe(RETRIEVAL_REPORT_DEFAULTS.maxFullReportsPerWindow + 1);
  });
});
