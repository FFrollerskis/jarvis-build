import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type pg from "pg";
import { RETRIEVAL_REPORT_DEFAULTS, RetrievalGuard, registerRetrievalGuardForShutdown, type RetrievalScope, type RetrievalViolationSink, type SignalDrainProc } from "@jarvis/core";

/**
 * WP-MC8b fiksrunde 2 (F3, delta-review LOW-1): VAKTEN MISTER IKKE RAPPORTER VED NEDSTENGING. Før fiksen ble en rapport holdt i `coalesceMs` (100 ms) før den ble sendt, og ingen produksjonskode
 * kalte `drain()`: en prosess som avsluttet (`process.exit`, SIGTERM) rett etter et brudd tapte bruddet helt (pre-fix: konsolllinjen kom synkront). To tiltak, begge bevist her:
 *  (a) den FØRSTE konsolllinjen per (organisasjon, inngang) og vindu skrives synkront i `admit` (kun id-er/koder, aldri radinnhold; revisjonsraden forblir samlet og asynkron),
 *  (b) en vakt fra `forPool` melder seg (lazy, ÉN gang per prosess) på den felles nedstengingsdrainen, slik at ventende revisjonsrader og oppsummeringer skrives ved SIGTERM/SIGINT.
 * Syntetiske data; ingen database (revisjonstransaksjonen telles mot en skriptet pool). Den EKTE prosessen med EKTE signaler er nederst (`support/mc8b-guard-shutdown-child.ts`).
 */
const A = "tenant-iso-a";
const B = "tenant-iso-b";
const scope = (extra: Partial<RetrievalScope> = {}): RetrievalScope => ({ entry: "test:Entry.read", tenantId: A, ...extra });
const foreign = (n = 1): Array<Record<string, unknown>> => Array.from({ length: n }, (_, i) => ({ tenant_id: B, id: `f-${i}` }));
const own = (n = 1): Array<Record<string, unknown>> => Array.from({ length: n }, (_, i) => ({ tenant_id: A, id: `o-${i}` }));
const sleep = (ms: number): Promise<void> => new Promise((resolveTimer) => setTimeout(resolveTimer, ms));

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

interface Inserted { tenant: string; reason: string; payload: Record<string, unknown> }
/** Pool som kun registrerer revisjonsradene (parameterrekkefølgen i writeAudit: 0 tenant, 6 reason, 10 payload). `connectMs` sinker tilkoblingen (null = henger for alltid). */
function fakePool(connectMs: number | null = 0): { pool: pg.Pool; rows: Inserted[] } {
  const rows: Inserted[] = [];
  const client = {
    query: async (sql: string, params: unknown[] = []): Promise<{ rows: never[]; rowCount: number }> => {
      if (/INSERT INTO audit_events/.test(sql)) rows.push({ tenant: String(params[0]), reason: String(params[6]), payload: JSON.parse(String(params[10])) as Record<string, unknown> });
      return { rows: [], rowCount: 0 };
    },
    release: (): void => undefined
  };
  const connect = async (): Promise<typeof client> => {
    if (connectMs === null) return new Promise<typeof client>(() => undefined);
    if (connectMs > 0) await sleep(connectMs);
    return client;
  };
  return { pool: { connect } as unknown as pg.Pool, rows };
}

interface FakeProc { proc: SignalDrainProc & EventEmitter; calls: string[] }
function fakeProc(): FakeProc {
  const calls: string[] = [];
  const proc = Object.assign(new EventEmitter(), {
    pid: 4242,
    kill: ((pid: number, signal: string) => { calls.push(`kill:${pid}:${signal}`); return true; }) as never
  });
  return { proc: proc as never, calls };
}

const consoleLines = (errors: { mock: { calls: unknown[][] } }): Array<Record<string, unknown>> => errors.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);

describe("F3 (a): den første konsolllinjen skrives synkront", () => {
  it("standardvakt: linjen finnes UMIDDELBART etter admit (ingen timer, ingen drain), bærer kun koder og id-er, og gjentas ikke", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const guard = new RetrievalGuard();
    expect(guard.admit([{ tenant_id: B, id: "hemmelig-innhold" }, ...own(1)], scope({ sessionId: "sess-1", taskId: "task-1" }))).toEqual(own(1)); // svaret endres aldri
    expect(errors).toHaveBeenCalledTimes(1);
    const line = consoleLines(errors)[0];
    expect(line).toMatchObject({ msg: "retrieval_isolation_violation", entry: "test:Entry.read", tenant_id: A, session_id: "sess-1", task_id: "task-1", count: 1, reasons: { tenant_mismatch: 1 } });
    expect(JSON.stringify(line)).not.toContain("hemmelig-innhold");
    expect(JSON.stringify(line)).not.toContain(B);
    await guard.drain();
    expect(errors).toHaveBeenCalledTimes(1); // den samlede rapporten gjentar ikke linjen
  });

  it("forPool-vakt: konsolllinjen er synkron, revisjonsraden forblir asynkron og samlet (nøyaktig én rad, én linje)", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { pool, rows } = fakePool();
    const { proc } = fakeProc();
    const guard = RetrievalGuard.forPool(pool, { shutdownProc: proc });
    guard.admit(foreign(2), scope());
    expect(errors).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(0); // raden er ikke skrevet ennå: den holdes til kallet er stille
    await guard.drain();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tenant: A, reason: "rows_dropped_before_return", payload: { entry: "test:Entry.read", count: 2 } });
    expect(errors).toHaveBeenCalledTimes(1);
    guard.detachFromShutdown();
  });

  it("KUN den første rapporten per (organisasjon, inngang) og vindu: neste kall i samme vindu får linjen først når rapporten sendes", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const guard = new RetrievalGuard();
    guard.admit(foreign(), scope({ sessionId: "s1" }));
    guard.admit(foreign(), scope({ sessionId: "s2" }));
    guard.admit(foreign(), scope({ sessionId: "s3" }));
    expect(errors).toHaveBeenCalledTimes(1); // ikke tre synkrone linjer
    guard.flushCalls();
    expect(errors).toHaveBeenCalledTimes(3); // de to andre kallene rapporteres som før (nå), den første ikke på nytt
    await guard.drain();
    expect(errors).toHaveBeenCalledTimes(3);
  });

  it("en annen organisasjon og en annen inngang har hver sin første linje (egne vinduer)", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const guard = new RetrievalGuard();
    guard.admit(foreign(), scope());
    guard.admit(foreign(), scope({ entry: "test:Other.read" }));
    guard.admit([{ tenant_id: A }], scope({ tenantId: B }));
    expect(errors).toHaveBeenCalledTimes(3);
    expect(new Set(consoleLines(errors).map((l) => `${String(l["tenant_id"])}|${String(l["entry"])}`)).size).toBe(3);
  });

  it("leddene (`#ledd`) i ett kall hører til samme inngang: bare ÉN synkron linje for kallet", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const guard = new RetrievalGuard();
    for (const leg of ["a", "b", "c"]) guard.admit(foreign(), scope({ entry: `test:Entry.read#${leg}` }));
    expect(errors).toHaveBeenCalledTimes(1);
  });

  it("nytt vindu gir ny første linje (synkront), samme vindu gir den ikke", () => {
    let now = 7_000_000;
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const guard = new RetrievalGuard({ now: () => now });
    guard.admit(foreign(), scope({ sessionId: "s1" }));
    guard.flushCalls();
    expect(errors).toHaveBeenCalledTimes(1);
    now += RETRIEVAL_REPORT_DEFAULTS.windowMs - 1;
    guard.admit(foreign(), scope({ sessionId: "s2" }));
    expect(errors).toHaveBeenCalledTimes(1); // fortsatt samme vindu: ingen ny synkron linje
    guard.flushCalls();
    now += 1; // vinduet er utløpt: nøyaktig windowMs etter starten
    guard.admit(foreign(), scope({ sessionId: "s3" }));
    expect(errors).toHaveBeenCalledTimes(3); // 2 (de to første rapportene) + 1 ny synkron
    guard.flushCalls();
  });

  it("innenfor rate-grensen: et budsjett på 0 gir ingen første linje (kun oppsummeringen)", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const guard = new RetrievalGuard({ maxFullReportsPerWindow: 0 });
    guard.admit(foreign(), scope());
    expect(errors).toHaveBeenCalledTimes(0);
    await guard.drain();
    expect(consoleLines(errors).map((l) => l["msg"])).toEqual(["retrieval_isolation_violation_summary"]);
  });

  it("den første linjen bruker ÉN av budsjettplassene: budsjett 2 gir to fulle linjer + oppsummeringen (ikke tre fulle)", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const guard = new RetrievalGuard({ maxFullReportsPerWindow: 2 });
    for (let i = 0; i < 5; i += 1) {
      guard.admit(foreign(), scope());
      guard.flushCalls();
    }
    await guard.drain();
    expect(consoleLines(errors).map((l) => l["msg"])).toEqual(["retrieval_isolation_violation", "retrieval_isolation_violation", "retrieval_isolation_violation_summary"]);
    expect(consoleLines(errors)[2]).toMatchObject({ suppressed_reports: 3, suppressed_violations: 3 });
  });

  it("en vakt med egen sink får ingen synkron linje og ingen console_written-merking (sinken eier sin egen utskrift)", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const seen: Array<{ kind: string | undefined; written: boolean | undefined }> = [];
    const sink: RetrievalViolationSink = { report: (_s, _v, meta) => void seen.push({ kind: meta?.kind, written: meta?.console_written }) };
    const guard = new RetrievalGuard({ sink });
    guard.admit(foreign(), scope());
    expect(errors).toHaveBeenCalledTimes(0);
    await guard.drain();
    expect(seen).toEqual([{ kind: "full", written: undefined }]);
  });

  it("en forPool-rapport som allerede har sin linje bærer console_written; en oppsummering gjør det aldri", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const seen: Array<{ kind: string | undefined; written: boolean | undefined }> = [];
    const sink: RetrievalViolationSink = { report: (_s, _v, meta) => void seen.push({ kind: meta?.kind, written: meta?.console_written }) };
    const guard = new RetrievalGuard({ sink, syncConsoleLine: true, maxFullReportsPerWindow: 1 });
    for (let i = 0; i < 3; i += 1) {
      guard.admit(foreign(), scope());
      guard.flushCalls();
    }
    await guard.drain();
    expect(seen).toEqual([{ kind: "full", written: true }, { kind: "summary", written: undefined }]);
  });

  it("en synkron linje endrer aldri svaret: legitime kall gir ingen linje, og tellerne er som før", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const guard = new RetrievalGuard();
    expect(guard.admit(own(3), scope())).toEqual(own(3));
    expect(errors).toHaveBeenCalledTimes(0);
    expect(guard.admit([...foreign(2), ...own(1)], scope())).toEqual(own(1));
    expect(guard.violations).toBe(2);
  });

  it("flere ledd i det første kallet ETTER linjen: den samlede linjen skrives også (konsollen mister aldri et ledd), og budsjettet brukes bare én gang for kallet", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const guard = new RetrievalGuard({ maxFullReportsPerWindow: 1 });
    guard.admit(foreign(), scope({ entry: "test:Entry.read#a", sessionId: "s1" }));
    guard.admit(foreign(2), scope({ entry: "test:Entry.read#b", sessionId: "s1" }));
    expect(errors).toHaveBeenCalledTimes(1); // linjen for det første leddet
    guard.flushCalls();
    guard.admit(foreign(), scope({ sessionId: "s2" })); // neste kall i vinduet: budsjettet (1) er brukt av det første kallet
    guard.flushCalls();
    await guard.drain();
    const lines = consoleLines(errors);
    expect(lines.map((l) => l["msg"])).toEqual(["retrieval_isolation_violation", "retrieval_isolation_violation", "retrieval_isolation_violation_summary"]);
    expect(lines[0]).toMatchObject({ entry: "test:Entry.read#a", count: 1 });
    expect(lines[1]).toMatchObject({ entry: "test:Entry.read#a", count: 3, legs: ["test:Entry.read#a", "test:Entry.read#b"] });
    expect(lines[2]).toMatchObject({ suppressed_reports: 1, suppressed_violations: 1 });
  });

  it("en feil i den synkrone utskriften endrer aldri svaret, og rapporten sendes som før (med sin egen linje)", () => {
    const errors = vi.spyOn(console, "error").mockImplementationOnce(() => { throw new Error("EPIPE"); }).mockImplementation(() => undefined);
    const guard = new RetrievalGuard();
    expect(guard.admit([...foreign(), ...own(1)], scope())).toEqual(own(1));
    expect(errors).toHaveBeenCalledTimes(1); // forsøket som feilet
    guard.flushCalls();
    expect(errors).toHaveBeenCalledTimes(2); // den vanlige veien skriver linjen
    expect(consoleLines(errors)[1]).toMatchObject({ msg: "retrieval_isolation_violation", count: 1 });
  });
});

describe("F3 (b): nedstengingsdrain (falsk prosess)", () => {
  const rateFlood = (guard: RetrievalGuard, tenant: string, n: number): void => {
    for (let i = 0; i < n; i += 1) {
      guard.admit(foreign(), scope({ tenantId: tenant, sessionId: `s${i}` }));
      guard.flushCalls();
    }
  };

  it("LAZY: ingen lytter og ingen deltaker før det første bruddet (ikke ved bygging, ikke ved legitime kall)", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { proc } = fakeProc();
    const guard = RetrievalGuard.forPool(fakePool().pool, { shutdownProc: proc });
    expect(proc.listenerCount("SIGTERM")).toBe(0);
    guard.admit(own(2), scope());
    expect(proc.listenerCount("SIGTERM")).toBe(0);
    guard.admit(foreign(), scope());
    expect(proc.listenerCount("SIGTERM")).toBe(1);
    expect(proc.listenerCount("SIGINT")).toBe(1);
    guard.detachFromShutdown();
  });

  it("flere vakter i samme prosess: ÉN lytter per signal og ÉN deltaker; hver vakt drenes NØYAKTIG én gang ved SIGTERM", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const drained = vi.spyOn(RetrievalGuard.prototype, "drain");
    const { proc, calls } = fakeProc();
    const pools = [fakePool(), fakePool(), fakePool()];
    const guards = pools.map((p) => RetrievalGuard.forPool(p.pool, { shutdownProc: proc, coalesceMs: 60_000, maxCoalesceMs: 60_000 }));
    guards.forEach((g, i) => {
      g.admit(foreign(), scope({ tenantId: `tenant-${i}` }));
      g.admit(foreign(), scope({ tenantId: `tenant-${i}` })); // flere brudd fra samme vakt registrerer den ikke på nytt
    });
    expect(proc.listenerCount("SIGTERM")).toBe(1);
    // ÉN deltaker i koordinatoren (ikke én per vakt): kontrollert mot koordinatorens egen tilstand
    const coordinator = (proc as unknown as Record<symbol, { participants: Set<unknown> } | undefined>)[Symbol.for("jarvis.signal-drain.v1")];
    expect(coordinator?.participants.size).toBe(1);
    expect(drained).not.toHaveBeenCalled();
    proc.emit("SIGTERM");
    await vi.waitFor(() => expect(calls).toContain("kill:4242:SIGTERM"), { timeout: 4_000 });
    expect(drained).toHaveBeenCalledTimes(3);
    for (const [i, p] of pools.entries()) {
      expect(p.rows, `vakt ${i}`).toHaveLength(1); // kallet som ble holdt (samlingstid 60 s) ble sendt av nedstengingen
      expect(p.rows[0]).toMatchObject({ tenant: `tenant-${i}`, reason: "rows_dropped_before_return" });
    }
    expect(calls.filter((c) => c.startsWith("kill:"))).toEqual(["kill:4242:SIGTERM"]); // signalet sendes på nytt nøyaktig én gang
    expect(proc.listenerCount("SIGTERM")).toBe(0);
  });

  it("deltakeren i koordinatoren heter `retrieval_guard` (kun diagnostikk, men pinnet: en omdøping er en bevisst, synlig endring), uansett antall vakter (delta-review 2, B21)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { proc } = fakeProc();
    const coordinator = (): { participants: Set<{ name: string }> } | undefined => (proc as unknown as Record<symbol, { participants: Set<{ name: string }> } | undefined>)[Symbol.for("jarvis.signal-drain.v1")];
    expect(coordinator()).toBeUndefined(); // lazy: ingen koordinator og ingen deltaker før det første bruddet
    const guards = [RetrievalGuard.forPool(fakePool().pool, { shutdownProc: proc }), RetrievalGuard.forPool(fakePool().pool, { shutdownProc: proc })];
    for (const g of guards) g.admit(foreign(), scope());
    expect([...(coordinator()?.participants ?? [])].map((p) => p.name)).toEqual(["retrieval_guard"]);
    for (const g of guards) {
      await g.drain();
      g.detachFromShutdown();
    }
  });

  it("SIGINT gir det samme som SIGTERM", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { proc, calls } = fakeProc();
    const { pool, rows } = fakePool();
    const guard = RetrievalGuard.forPool(pool, { shutdownProc: proc, coalesceMs: 60_000, maxCoalesceMs: 60_000 });
    guard.admit(foreign(), scope());
    proc.emit("SIGINT");
    await vi.waitFor(() => expect(calls).toContain("kill:4242:SIGINT"), { timeout: 4_000 });
    expect(rows).toHaveLength(1);
  });

  it("den ventende oppsummeringen (rate-grensen) skrives ved nedstengingen, ikke bare fulle rapporter", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { proc, calls } = fakeProc();
    const { pool, rows } = fakePool();
    const guard = RetrievalGuard.forPool(pool, { shutdownProc: proc });
    const N = RETRIEVAL_REPORT_DEFAULTS.maxFullReportsPerWindow;
    rateFlood(guard, A, N + 3);
    await vi.waitFor(() => expect(rows).toHaveLength(N), { timeout: 4_000 }); // de fulle er sendt; oppsummeringen venter på vinduet
    proc.emit("SIGTERM");
    await vi.waitFor(() => expect(calls).toContain("kill:4242:SIGTERM"), { timeout: 4_000 });
    const summaries = rows.filter((r) => r.reason === "report_rate_limited_summary");
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({ tenant: A, payload: { summary: true, count: 3, suppressed_reports: 3 } });
  });

  it("frist: en hengende sink holder aldri nedstengingen fanget (signalet sendes på nytt etter ca. 2,5 s, ikke før)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const { proc, calls } = fakeProc();
    const guard = RetrievalGuard.forPool(fakePool(null).pool, { shutdownProc: proc, coalesceMs: 60_000, maxCoalesceMs: 60_000 });
    guard.admit(foreign(), scope());
    proc.emit("SIGTERM");
    await vi.advanceTimersByTimeAsync(2_400);
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(calls).toEqual(["kill:4242:SIGTERM"]);
  });

  it("en treg, men fullførende sink får tid (opptil fristen): raden er skrevet FØR signalet sendes på nytt", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { proc, calls } = fakeProc();
    const { pool, rows } = fakePool(400);
    const guard = RetrievalGuard.forPool(pool, { shutdownProc: proc, coalesceMs: 60_000, maxCoalesceMs: 60_000 });
    guard.admit(foreign(), scope());
    proc.emit("SIGTERM");
    await vi.waitFor(() => expect(calls).toContain("kill:4242:SIGTERM"), { timeout: 4_000 });
    expect(rows).toHaveLength(1);
  });

  it("opprydding: detachFromShutdown fjerner deltakeren; lytterne forsvinner først når den SISTE vakten er løsnet, og en løsnet vakt melder seg ikke på igjen (endelig)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { proc } = fakeProc();
    const g1 = RetrievalGuard.forPool(fakePool().pool, { shutdownProc: proc });
    const g2 = RetrievalGuard.forPool(fakePool().pool, { shutdownProc: proc });
    g1.admit(foreign(), scope());
    g2.admit(own(), scope({ tenantId: B })); // A-rader i et B-kall = brudd
    g1.detachFromShutdown();
    g1.detachFromShutdown(); // idempotent
    expect(proc.listenerCount("SIGTERM")).toBe(1);
    g2.detachFromShutdown();
    expect(proc.listenerCount("SIGTERM")).toBe(0);
    expect(proc.listenerCount("SIGINT")).toBe(0);
    g1.admit(foreign(), scope({ sessionId: "etter-losning" })); // et nytt brudd gjør ikke en løsnet vakt påmeldt igjen
    g2.admit(own(), scope({ tenantId: B, sessionId: "etter-losning" }));
    expect(proc.listenerCount("SIGTERM")).toBe(0);
    await Promise.all([g1.drain(), g2.drain()]);
  });

  it("en løsnet vakt drenes ikke av nedstengingen, og en ny vakt kan melde seg på igjen etterpå", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { proc, calls } = fakeProc();
    const a = fakePool();
    const detached = RetrievalGuard.forPool(a.pool, { shutdownProc: proc, coalesceMs: 60_000, maxCoalesceMs: 60_000 });
    detached.admit(foreign(), scope());
    detached.detachFromShutdown();
    const b = fakePool();
    const attached = RetrievalGuard.forPool(b.pool, { shutdownProc: proc, coalesceMs: 60_000, maxCoalesceMs: 60_000 });
    attached.admit(own(), scope({ tenantId: B })); // A-rader i et B-kall = brudd
    expect(proc.listenerCount("SIGTERM")).toBe(1);
    proc.emit("SIGTERM");
    await vi.waitFor(() => expect(calls).toContain("kill:4242:SIGTERM"), { timeout: 4_000 });
    expect(a.rows).toHaveLength(0);
    expect(b.rows).toHaveLength(1);
  });

  it("registerRetrievalGuardForShutdown er idempotent per prosess: samme deltaker, og angre-funksjonen er trygg å kalle to ganger", () => {
    const { proc } = fakeProc();
    const g1 = new RetrievalGuard();
    const g2 = new RetrievalGuard();
    const off1 = registerRetrievalGuardForShutdown(g1, proc);
    const off2 = registerRetrievalGuardForShutdown(g2, proc);
    expect(proc.listenerCount("SIGTERM")).toBe(1);
    off1();
    off1();
    expect(proc.listenerCount("SIGTERM")).toBe(1);
    off2();
    expect(proc.listenerCount("SIGTERM")).toBe(0);
  });

  it("en gammel angre-funksjon river aldri ned en nyere registrering for samme prosess, selv når den kalles på nytt", () => {
    const { proc } = fakeProc();
    const participants = (): number | undefined => (proc as unknown as Record<symbol, { participants: Set<unknown> } | undefined>)[Symbol.for("jarvis.signal-drain.v1")]?.participants.size;
    const off1 = registerRetrievalGuardForShutdown(new RetrievalGuard(), proc);
    off1(); // siste vakt borte: deltakeren og lytterne fjernes
    expect(proc.listenerCount("SIGTERM")).toBe(0);
    const keep = [new RetrievalGuard(), new RetrievalGuard()]; // holdes i live til slutt av testen selv (registreringen bruker WeakRef): GC er aldri en del av testen
    const off2 = registerRetrievalGuardForShutdown(keep[0] as RetrievalGuard, proc);
    off1(); // gammel angre-funksjon: skal ikke røre den nye registreringen
    expect(proc.listenerCount("SIGTERM")).toBe(1);
    registerRetrievalGuardForShutdown(keep[1] as RetrievalGuard, proc);
    expect(participants()).toBe(1); // de to nye vaktene deler ÉN deltaker
    off2();
    expect(proc.listenerCount("SIGTERM")).toBe(1); // den andre er fortsatt påmeldt
  });

  it("en nedstengingsregistrering som feiler endrer aldri svaret, gir fortsatt den synkrone linjen og prøves ikke på nytt", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const once = vi.fn(() => { throw new Error("ikke støttet"); });
    const proc = Object.assign(new EventEmitter(), { pid: 1, kill: () => true, once }) as never as SignalDrainProc;
    const guard = RetrievalGuard.forPool(fakePool().pool, { shutdownProc: proc });
    expect(guard.admit([...foreign(), ...own(1)], scope())).toEqual(own(1));
    guard.admit(foreign(), scope({ sessionId: "s2" }));
    expect(errors).toHaveBeenCalledTimes(1);
    expect(once).toHaveBeenCalledTimes(1);
    await guard.drain();
  });

  it("en vakt uten forPool (egen sink / standardvakt) melder seg ALDRI på den ekte prosessen", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const before = [process.listenerCount("SIGTERM"), process.listenerCount("SIGINT")];
    const plain = new RetrievalGuard();
    plain.admit(foreign(), scope());
    const custom = new RetrievalGuard({ sink: { report: () => undefined } });
    custom.admit(foreign(), scope({ tenantId: B }));
    expect([process.listenerCount("SIGTERM"), process.listenerCount("SIGINT")]).toEqual(before);
  });

  it("detach FØR det første bruddet er endelig: en løsnet vakt melder seg aldri på, heller ikke ved sitt første brudd", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { proc } = fakeProc();
    const guard = RetrievalGuard.forPool(fakePool().pool, { shutdownProc: proc });
    guard.detachFromShutdown(); // ingenting å fjerne ennå, men valget gjelder videre
    guard.admit(foreign(), scope());
    guard.admit(foreign(), scope({ sessionId: "s2" }));
    expect(proc.listenerCount("SIGTERM")).toBe(0);
    expect(proc.listenerCount("SIGINT")).toBe(0);
  });

  it("registerRetrievalGuardForShutdown to ganger for SAMME vakt og prosess gir ÉN deltakelse: vakten drenes nøyaktig én gang ved signalet", async () => {
    const { proc, calls } = fakeProc();
    const guard = new RetrievalGuard();
    const drained = vi.spyOn(guard, "drain");
    const off1 = registerRetrievalGuardForShutdown(guard, proc);
    const off2 = registerRetrievalGuardForShutdown(guard, proc);
    expect(proc.listenerCount("SIGTERM")).toBe(1);
    proc.emit("SIGTERM");
    await vi.waitFor(() => expect(calls).toContain("kill:4242:SIGTERM"), { timeout: 4_000 });
    expect(drained).toHaveBeenCalledTimes(1);
    off1();
    off2(); // trygt etter signalet
  });
});

/** EKTE prosess og EKTE signaler (`support/mc8b-guard-shutdown-child.ts`). */
const CHILD = resolve(dirname(fileURLToPath(import.meta.url)), "support", "mc8b-guard-shutdown-child.ts");
interface Run { code: number | null; signal: NodeJS.Signals | null; stderr: string; events: string[]; ms: number }
async function runChild(mode: string, signal?: NodeJS.Signals, limitMs = 25_000): Promise<Run> {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-guard-shutdown-"));
  const out = join(dir, "events.log");
  const started = Date.now();
  const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", CHILD, mode, out, ...(signal ? [signal] : [])], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stdout?.on("data", () => undefined);
  child.stderr?.on("data", (b: Buffer) => { stderr += b.toString(); });
  const exited = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((ok) => {
    const killer = setTimeout(() => child.kill("SIGKILL"), limitMs);
    child.once("exit", (code, sig) => { clearTimeout(killer); ok({ code, signal: sig }); });
  });
  const text = await readFile(out, "utf8").catch(() => "");
  const events = text.split("\n").filter((l) => l !== "").map((line) => line.slice(line.indexOf(" ") + 1));
  return { ...exited, stderr, events, ms: Date.now() - started };
}
const violationLines = (stderr: string): Array<Record<string, unknown>> =>
  stderr.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l["msg"] === "retrieval_isolation_violation");

describe("F3: ekte prosess", () => {
  it("process.exit i samme tikk som bruddet: standardvaktens konsolllinje finnes (pre-fix: ingenting, rapporten ventet i 100 ms)", async () => {
    const r = await runChild("exit-default");
    expect(r.code).toBe(0);
    const lines = violationLines(r.stderr);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ entry: "test:Entry.read", tenant_id: "tenant-a", count: 1, reasons: { tenant_mismatch: 1 } });
    expect(r.stderr).not.toContain("tenant-other"); // ingen fremmed tenant-id i klartekst
  }, 60_000);

  it("process.exit i samme tikk (forPool-vakt): konsolllinjen finnes, og nedstengingsregistreringen hindrer ikke en vanlig exit", async () => {
    const r = await runChild("exit-forpool");
    expect(r.code).toBe(0);
    expect(violationLines(r.stderr)).toHaveLength(1);
  }, 60_000);

  it.each(["SIGTERM", "SIGINT"] as const)("%s: ventende revisjonsrad og rate-grense-oppsummering skrives FØR prosessen dør (og den dør av signalet, ikke av exit 0)", async (sig) => {
    const r = await runChild("signal", sig);
    const rows = r.events.filter((e) => e.startsWith("audit:"));
    expect(rows.filter((e) => e === "audit:rows_dropped_before_return:tenant-a")).toHaveLength(5); // de fulle (sendt med flushCalls) i organisasjon A
    expect(rows).toContain("audit:report_rate_limited_summary:tenant-a"); // ventende oppsummering (to rapporter holdt tilbake)
    expect(rows).toContain("audit:rows_dropped_before_return:tenant-b"); // kallet som ble holdt (samlingstid 60 s)
    expect(rows).toHaveLength(7);
    expect(r.signal).toBe(sig); // standard avslutning etter at signalet er sendt på nytt (uendret exit-status)
    expect(r.events).toContain("ready");
  }, 90_000);

  it("en FERSK prosess: standardvakten og vakten med egen sink melder seg aldri på nedstengingen (0 lyttere på den ekte prosessen etter to brudd); tester i samme prosess kan ikke bevise dette, siden en tidligere forPool-vakt allerede har installert lytterne", async () => {
    const r = await runChild("plain-guards");
    expect(r.code).toBe(0);
    expect(r.events).toEqual(["listeners:0:0"]);
    expect(violationLines(r.stderr).length).toBeGreaterThanOrEqual(1); // bruddet ble faktisk rapportert (standardvakten skriver sin linje)
  }, 60_000);

  it("ingen timer holder prosessen i live: etter et brudd (og nedstengingsregistreringen) avslutter prosessen selv, raskt (pre-fix-mutant: vindustimeren er 60 s)", async () => {
    const r = await runChild("idle", undefined, 25_000);
    expect(r.code).toBe(0);
    expect(r.signal).toBeNull();
    expect(r.events).toContain("idle_admitted");
    expect(r.ms).toBeLessThan(20_000); // vindustimeren (60 s) ville holdt den i live; grensen er ikke et mål på hastighet
  }, 60_000);
});
