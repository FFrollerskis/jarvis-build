import { afterEach, describe, expect, it, vi } from "vitest";
import { RETRIEVAL_REPORT_DEFAULTS, RetrievalGuard, type RetrievalReportMeta, type RetrievalScope, type RetrievalViolation, type RetrievalViolationSink } from "@jarvis/core";

/**
 * WP-MC8b fiksrunde 2 (F4, delta-review LOW-2): HARD GRENSE PÅ MINNE OG OPPRYDDING. Før fiksen vokste `buckets` med hver ny (sesjon, oppgave)-nøkkel (200 000 nøkler = 200 000 bøtter, heap 17 -> 183 MB)
 * og `windows` med hver ny organisasjon (20 000 = 20 000 vinduer og 12 s CPU, fordi `evictExpiredWindows` kopierte hele kartet for HVER ny organisasjon). Nå:
 *  - samlede kall er begrenset: nye nøkler over taket samles i én delt overløpsbøtte per (organisasjon, inngang) uten sesjon/oppgave (ingen feil sesjon påføres, ingen brudd tapes);
 *    den absolutte grensen er 2 x taket, og over den droppes nye brudd (telt som overløp);
 *  - rate-vinduer har et hardt tak: et nytt vindu over taket telles som overløp og hoppes over (lesingen blokkeres aldri og svaret endres aldri);
 *  - opprydding av utløpte vinduer er ikke i den varme banen (hvert vindu har sin egen timer) og kjøres høyst én gang per sekund når taket er nådd.
 * Grensene bevises STRUKTURELT (størrelsen på `buckets`/`windows`, antall opprydningskall), ikke med klokke eller heap-måling, slik at testene ikke er tidsfølsomme.
 */
const A = "tenant-iso-a";
const B = "tenant-iso-b";
const scope = (extra: Partial<RetrievalScope> = {}): RetrievalScope => ({ entry: "test:Entry.read", tenantId: A, ...extra });
const foreign = (n = 1): Array<Record<string, unknown>> => Array.from({ length: n }, (_, i) => ({ tenant_id: B, id: `f-${i}` }));

interface Seen { scope: RetrievalScope; violations: readonly RetrievalViolation[]; meta: RetrievalReportMeta | undefined }
function collect(): { sink: RetrievalViolationSink; seen: Seen[] } {
  const seen: Seen[] = [];
  return { seen, sink: { report: (s, v, meta) => void seen.push({ scope: s, violations: v, meta }) } };
}
const silent: RetrievalViolationSink = { report: () => undefined };
type Internals = { buckets: Map<string, unknown>; windows: Map<string, unknown> };
const internals = (guard: RetrievalGuard): Internals => guard as unknown as Internals;
const lines = (errors: { mock: { calls: unknown[][] } }, msg: string): Array<Record<string, unknown>> =>
  errors.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>).filter((l) => l["msg"] === msg);
const evictSpy = (): { mock: { calls: unknown[][] } } => vi.spyOn(RetrievalGuard.prototype as unknown as { evictExpiredWindows: (at: number) => void }, "evictExpiredWindows");

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("F4: standardverdiene er pinnet (en endring er en bevisst, synlig endring av denne filen)", () => {
  it("taket på bøtter og vinduer og oppryddingsintervallet", () => {
    expect(RETRIEVAL_REPORT_DEFAULTS.maxBuckets).toBe(1_024);
    expect(RETRIEVAL_REPORT_DEFAULTS.maxWindows).toBe(1_024);
    expect(RETRIEVAL_REPORT_DEFAULTS.evictIntervalMs).toBe(1_000);
  });
});

describe("F4: samlede kall (buckets) har et hardt tak", () => {
  it("200 000 distinkte sesjonsnøkler for samme (organisasjon, inngang): bøttene er begrenset av taket, ikke av inndata; alt telles og lesingen er uendret (A sin probe: 200 000 bøtter)", async () => {
    const guard = new RetrievalGuard({ sink: silent });
    const N = 200_000;
    const rows = foreign();
    let admitted = 0;
    for (let i = 0; i < N; i += 1) admitted += guard.admit(rows, scope({ sessionId: `s${i}` })).length;
    expect(admitted).toBe(0); // fremmede rader fjernes uansett
    expect(guard.violations).toBe(N); // alt telles
    expect(internals(guard).buckets.size).toBeLessThanOrEqual(RETRIEVAL_REPORT_DEFAULTS.maxBuckets + 1); // taket + den ene delte overløpsbøtten for denne (organisasjon, inngang)
    expect(internals(guard).buckets.size).toBeGreaterThanOrEqual(RETRIEVAL_REPORT_DEFAULTS.maxBuckets);
    expect(internals(guard).windows.size).toBe(1);
    expect(guard.overflowed).toBe(0); // ingenting droppet: overskuddet ligger i overløpsbøtten
    await guard.drain();
    expect(internals(guard).buckets.size).toBe(0);
  }, 60_000);

  it("nøklene over taket samles i ÉN delt bøtte per (organisasjon, inngang) uten sesjon/oppgave/aktør: alle brudd rapporteres, ingen feil sesjon påføres", async () => {
    const { sink, seen } = collect();
    const guard = new RetrievalGuard({ sink, maxBuckets: 3, maxFullReportsPerWindow: 100 });
    for (let i = 0; i < 3; i += 1) guard.admit(foreign(), scope({ sessionId: `s${i}`, taskId: `t${i}`, actorPersonId: `p${i}` }));
    expect(internals(guard).buckets.size).toBe(3);
    for (let i = 3; i < 9; i += 1) guard.admit(foreign(2), scope({ sessionId: `s${i}`, taskId: `t${i}`, actorPersonId: `p${i}` }));
    expect(internals(guard).buckets.size).toBe(4); // tre vanlige + én delt overløpsbøtte
    await guard.drain();
    expect(seen).toHaveLength(4);
    const shared = seen.filter((s) => s.scope.sessionId === undefined);
    expect(shared).toHaveLength(1);
    expect(shared[0]?.scope.taskId).toBeUndefined();
    expect(shared[0]?.scope.actorPersonId).toBeUndefined(); // revisjonsraden skal ikke påføre den første kallerens person
    expect(shared[0]?.scope).toMatchObject({ entry: "test:Entry.read", tenantId: A });
    expect(shared[0]?.violations).toHaveLength(12); // 6 kall x 2 brudd, ingen tapt
    expect(guard.violations).toBe(3 + 12);
    expect(guard.overflowed).toBe(0); // ingenting ble droppet
  });

  it("overløpsbøtten er per (organisasjon, inngang): en annen organisasjon får sin egen, og ledd (`#ledd`) av samme inngang deler den", async () => {
    const { sink, seen } = collect();
    const guard = new RetrievalGuard({ sink, maxBuckets: 2, maxFullReportsPerWindow: 100 });
    guard.admit(foreign(), scope({ sessionId: "s0" }));
    guard.admit(foreign(), scope({ sessionId: "s1", entry: "test:Entry.read#a" })); // taket (2) er nådd
    guard.admit(foreign(), scope({ sessionId: "s2", entry: "test:Entry.read#b" }));
    guard.admit(foreign(), scope({ sessionId: "s3", entry: "test:Entry.read#c" }));
    guard.admit([{ tenant_id: A }], scope({ tenantId: B, sessionId: "s4" }));
    await guard.drain();
    const shared = seen.filter((s) => s.scope.sessionId === undefined);
    expect(shared.map((s) => `${s.scope.tenantId}|${s.violations.length}`).sort()).toEqual([`${A}|2`, `${B}|1`]);
  });

  it("det HARDE taket: når også overløpsbøttene har fylt 2 x taket, droppes nye brudd (telt som overløp, én logglinje) i stedet for å vokse; lesingen er uendret og tellerne stemmer", async () => {
    const { sink } = collect();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const guard = new RetrievalGuard({ sink, maxBuckets: 2 });
    const tenants = ["t-a", "t-b", "t-c", "t-d", "t-e", "t-f"];
    let wrong = 0;
    for (const t of tenants) {
      for (let i = 0; i < 3; i += 1) {
        const out = guard.admit([{ tenant_id: B }, { tenant_id: t, id: "mine" }], scope({ tenantId: t, sessionId: `s${i}` }));
        if (out.length !== 1 || out[0]?.["id"] !== "mine") wrong += 1;
      }
    }
    expect(wrong).toBe(0); // lesingen er uendret
    expect(internals(guard).buckets.size).toBeLessThanOrEqual(4); // 2 x taket
    expect(guard.violations).toBe(18); // alle fjernede rader telles
    expect(guard.overflowed).toBe(12); // t-c..t-f: 4 organisasjoner x 3 kall
    expect(lines(errors, "retrieval_violation_report_overflow").filter((l) => l["code"] === "bucket_cap_reached")).toEqual([{ msg: "retrieval_violation_report_overflow", code: "bucket_cap_reached", max_buckets: 2 }]);
    await guard.drain();
  });

  it("under taket er oppførselen uendret: tjue sesjoner gir tjue bøtter, ingen overløpsbøtte, og rate-grensen avgjør hva som føres fullt", async () => {
    const { sink, seen } = collect();
    const guard = new RetrievalGuard({ sink });
    for (let i = 0; i < 20; i += 1) guard.admit(foreign(), scope({ sessionId: `s${i}` }));
    expect(internals(guard).buckets.size).toBe(20);
    guard.flushCalls();
    expect(internals(guard).buckets.size).toBe(0);
    await guard.drain();
    expect(seen.filter((s) => s.meta?.kind === "full")).toHaveLength(RETRIEVAL_REPORT_DEFAULTS.maxFullReportsPerWindow);
    expect(seen.filter((s) => s.scope.sessionId === undefined && s.meta?.kind === "full")).toHaveLength(0); // ingen overløpsbøtte brukt
  });
});

describe("F4: rate-vinduer (windows) har et hardt tak, og opprydding av utløpte vinduer er ikke i den varme banen", () => {
  it("20 000 distinkte organisasjoner: vinduene er begrenset av taket; resten telles som overløp og lesingen er uendret; opprydding kjøres høyst én gang (A sin probe: 12 s)", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const evict = evictSpy();
    const now = 30_000_000;
    const guard = new RetrievalGuard({ sink: silent, now: () => now });
    const N = 20_000;
    let admitted = 0;
    for (let i = 0; i < N; i += 1) admitted += guard.admit([{ tenant_id: B, id: "x" }], scope({ tenantId: `tenant-${i}` })).length;
    expect(admitted).toBe(0);
    expect(internals(guard).windows.size).toBe(RETRIEVAL_REPORT_DEFAULTS.maxWindows);
    expect(internals(guard).buckets.size).toBeLessThanOrEqual(RETRIEVAL_REPORT_DEFAULTS.maxWindows * 2);
    expect(guard.violations).toBe(N);
    expect(guard.overflowed).toBe(N - RETRIEVAL_REPORT_DEFAULTS.maxWindows);
    expect(evict.mock.calls.length).toBeLessThanOrEqual(1); // klokken sto stille: høyst én opprydding, ikke én per ny organisasjon
    expect(lines(errors, "retrieval_violation_report_overflow").filter((l) => l["code"] === "window_cap_reached")).toEqual([{ msg: "retrieval_violation_report_overflow", code: "window_cap_reached", max_windows: RETRIEVAL_REPORT_DEFAULTS.maxWindows }]); // én linje, ikke 19 000
    await guard.drain();
  }, 60_000);

  it("opprydding av utløpte vinduer høyst én gang per sekund: under taket INGEN, ved tak og stillestående klokke ÉN, og én til nøyaktig et sekund senere", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const evict = evictSpy();
    let now = 40_000_000;
    const guard = new RetrievalGuard({ sink: silent, now: () => now, maxWindows: 4 });
    for (let i = 0; i < 4; i += 1) guard.admit(foreign(), scope({ tenantId: `fill-${i}` }));
    expect(evict.mock.calls).toHaveLength(0); // under taket: ingen opprydding i det hele tatt
    for (let i = 0; i < 50; i += 1) guard.admit(foreign(), scope({ tenantId: `over-${i}` }));
    expect(evict.mock.calls).toHaveLength(1);
    now += 999;
    guard.admit(foreign(), scope({ tenantId: "over-later-a" }));
    expect(evict.mock.calls).toHaveLength(1);
    now += 1;
    guard.admit(foreign(), scope({ tenantId: "over-later-b" }));
    expect(evict.mock.calls).toHaveLength(2);
  });

  it("utløpte vinduer ryddes når taket er nådd: en ny organisasjon får vindu (og full rapport) etter at de gamle er utløpt, uten at noen kaller drain", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let now = 50_000_000;
    const { sink, seen } = collect();
    const guard = new RetrievalGuard({ sink, now: () => now, maxWindows: 3 });
    for (let i = 0; i < 3; i += 1) guard.admit(foreign(), scope({ tenantId: `old-${i}` }));
    guard.flushCalls();
    guard.admit(foreign(), scope({ tenantId: "blocked" })); // taket er nådd og ingen er utløpt: hoppes over
    guard.flushCalls();
    expect(guard.overflowed).toBe(1);
    expect(seen.map((s) => s.scope.tenantId).sort()).toEqual(["old-0", "old-1", "old-2"]);
    now += RETRIEVAL_REPORT_DEFAULTS.windowMs + 1; // alle tre er utløpt (timerne har ikke gått: klokken er injisert)
    guard.admit(foreign(), scope({ tenantId: "fresh" }));
    guard.flushCalls();
    expect(internals(guard).windows.size).toBe(1);
    expect(seen.map((s) => s.scope.tenantId)).toContain("fresh");
    expect(guard.overflowed).toBe(1);
    await guard.drain();
  });

  it("et vindu som er borte når et samlet kall skal sendes (utløpt, og taket er fullt av andre): rapporten hoppes over og telles, uten feil og uten å endre noe svar", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let now = 60_000_000;
    const { sink, seen } = collect();
    const guard = new RetrievalGuard({ sink, now: () => now, maxWindows: 1 });
    guard.admit(foreign(), scope({ tenantId: "gone" })); // vindu 1; kallet holdes (samlingstid)
    now += RETRIEVAL_REPORT_DEFAULTS.windowMs + 1; // vindu 1 er utløpt (timerne har ikke gått: klokken er injisert)
    guard.admit(foreign(), scope({ tenantId: "taker" })); // taket (1) er nådd: det utløpte vinduet ryddes og «taker» får plassen
    expect(() => guard.flushCalls()).not.toThrow();
    expect(seen.map((s) => s.scope.tenantId)).toEqual(["taker"]); // rapporten til «gone» er hoppet over: bruddet er telt og raden fjernet
    expect(guard.overflowed).toBe(1);
    expect(guard.violations).toBe(2);
    await guard.drain();
  });

  it("et hoppet vindu endrer aldri svaret og blokkerer aldri en lesing (rader fra egen tenant slippes gjennom uendret)", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const guard = new RetrievalGuard({ sink: silent, maxWindows: 1 });
    guard.admit(foreign(), scope({ tenantId: "first" }));
    const mine = { tenant_id: "second", id: "mine" };
    expect(guard.admit([{ tenant_id: B }, mine], scope({ tenantId: "second" }))).toEqual([mine]);
    expect(guard.overflowed).toBe(1);
    expect(guard.violations).toBe(2);
  });
});
