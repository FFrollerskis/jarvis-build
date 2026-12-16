import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installPolicyAuditDrain, registerSignalDrain, type SignalDrainParticipant, type SignalDrainProc } from "../src/index.ts";

/**
 * WP-H3 fiksrunde 1 (review A-M1, D1): den delte nedstengingskoordinatoren. Her med injisert prosessobjekt (EventEmitter) og EKTE tid for de tidsbestemte tilfellene (400 ms / 5 ms); den ekte prosessen med ekte signaler er
 * `apps/api/test/wph3-sigterm-real-process.test.ts`. Differensialtesten nederst viser at oppførselen med KUN policy-journalen (registeret AV) er uendret fra main - med ett bevisst unntak fra fiksrunde 2 (A-F1): reserve-avslutningen 1500 ms etter et
 * vellykket `kill`, som kun har noen effekt når signalet ikke avslutter prosessen (node som PID 1). Den er testet for seg i «A-F1»-blokken (differensialens scenarier har ikke `exit` når `kill` lykkes, så reserven kan ikke observeres der).
 */
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface FakeProc { proc: SignalDrainProc & EventEmitter; calls: string[] }
function fakeProc(opts: { killThrows?: boolean; exit?: boolean; exitThrows?: boolean } = {}): FakeProc {
  const calls: string[] = [];
  const proc = Object.assign(new EventEmitter(), {
    pid: 4242,
    kill: ((pid: number, signal: string) => {
      calls.push(`kill:${pid}:${signal}`);
      if (opts.killThrows) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
      return true;
    }) as never,
    ...(opts.exit ? { exit: ((code?: number) => { calls.push(`exit:${code ?? 0}`); if (opts.exitThrows) throw new Error("exit feilet"); }) as never } : {})
  });
  return { proc: proc as never, calls };
}

function participant(calls: string[], name: string, ms: number, over: Partial<SignalDrainParticipant> = {}): SignalDrainParticipant {
  return {
    name, deadlineMs: 5_000,
    drain: async () => { calls.push(`${name}:start`); await sleep(ms); calls.push(`${name}:done`); },
    finish: () => { calls.push(`${name}:finish`); },
    ...over
  };
}

afterEach(() => { vi.restoreAllMocks(); });

describe("A-M1: to deltakere, ÉN nedstenging", () => {
  it("journalen er TREG (400 ms) og registeret RASKT (5 ms): begge blir ferdige, og signalet sendes på nytt NØYAKTIG én gang - etter den langsomste", async () => {
    const { proc, calls } = fakeProc();
    registerSignalDrain(participant(calls, "audit", 400), { proc });
    registerSignalDrain(participant(calls, "registry", 5), { proc });
    expect(proc.listenerCount("SIGTERM")).toBe(1); // ÉN lytter per signal uansett antall deltakere
    expect(proc.listenerCount("SIGINT")).toBe(1);
    proc.emit("SIGTERM");
    await vi.waitFor(() => expect(calls).toContain("kill:4242:SIGTERM"), { timeout: 4_000 });
    await sleep(60);
    expect(calls).toEqual(["audit:start", "registry:start", "registry:done", "audit:done", "audit:finish", "registry:finish", "kill:4242:SIGTERM"]);
    expect(proc.listenerCount("SIGTERM")).toBe(0);
    expect(proc.listenerCount("SIGINT")).toBe(0);
  });

  it("registeret er TREGT (400 ms) og journalen RASK (5 ms): samme resultat, motsatt rekkefølge", async () => {
    const { proc, calls } = fakeProc();
    registerSignalDrain(participant(calls, "audit", 5), { proc });
    registerSignalDrain(participant(calls, "registry", 400), { proc });
    proc.emit("SIGINT");
    await vi.waitFor(() => expect(calls).toContain("kill:4242:SIGINT"), { timeout: 4_000 });
    await sleep(60);
    expect(calls).toEqual(["audit:start", "registry:start", "audit:done", "registry:done", "audit:finish", "registry:finish", "kill:4242:SIGINT"]);
  });

  it("tre deltakere: signalet sendes først når den siste er ferdig, og et ekstra signal under nedstengingen sender ikke et nytt (lytterne er fjernet ved det første)", async () => {
    const { proc, calls } = fakeProc();
    registerSignalDrain(participant(calls, "a", 150), { proc });
    registerSignalDrain(participant(calls, "b", 10), { proc });
    registerSignalDrain(participant(calls, "c", 80), { proc });
    proc.emit("SIGTERM");
    proc.emit("SIGTERM"); // ingen lytter lenger: ingen ny nedstenging
    proc.emit("SIGINT");
    await vi.waitFor(() => expect(calls.filter((c) => c.startsWith("kill:"))).toHaveLength(1), { timeout: 4_000 });
    await sleep(150);
    expect(calls.filter((c) => c.startsWith("kill:"))).toEqual(["kill:4242:SIGTERM"]);
    expect(calls.slice(-1)).toEqual(["kill:4242:SIGTERM"]);
    expect(calls.filter((c) => c.endsWith(":start"))).toHaveLength(3);
  });

  it("`finish` kjøres FØRST når ALLE er ferdige (journalens close() stenger ikke køen mens registeret fortsatt skriver)", async () => {
    const { proc, calls } = fakeProc();
    registerSignalDrain(participant(calls, "audit", 5), { proc });
    registerSignalDrain(participant(calls, "registry", 100), { proc });
    proc.emit("SIGTERM");
    await vi.waitFor(() => expect(calls).toContain("kill:4242:SIGTERM"), { timeout: 4_000 });
    expect(calls.indexOf("audit:finish")).toBeGreaterThan(calls.indexOf("registry:done"));
  });
});

describe("robusthet: ingenting kan kaste ut, og ingen deltaker kan holde de andre (eller nedstengingen) fanget", () => {
  it("en deltaker som HENGER gir opp ved sin egen frist; den andre er ferdig; signalet sendes likevel (én gang)", async () => {
    const { proc, calls } = fakeProc();
    registerSignalDrain(participant(calls, "hang", 0, { deadlineMs: 120, drain: async () => { calls.push("hang:start"); await new Promise(() => undefined); } }), { proc });
    registerSignalDrain(participant(calls, "ok", 10), { proc });
    const t0 = Date.now();
    proc.emit("SIGTERM");
    await vi.waitFor(() => expect(calls).toContain("kill:4242:SIGTERM"), { timeout: 4_000 });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(110);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(calls).toContain("ok:done");
    expect(calls.filter((c) => c.startsWith("kill:"))).toHaveLength(1);
  });

  it("en deltaker som AVVISES eller kaster SYNKRONT stopper ikke de andre, og gir ingen ubehandlet avvisning", async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", listener);
    try {
      const { proc, calls } = fakeProc();
      registerSignalDrain(participant(calls, "reject", 0, { drain: async () => { calls.push("reject:start"); throw new Error("nei"); } }), { proc });
      registerSignalDrain(participant(calls, "throws", 0, { drain: (() => { calls.push("throws:start"); throw new Error("synkront"); }) as never }), { proc });
      registerSignalDrain(participant(calls, "ok", 20), { proc });
      proc.emit("SIGTERM");
      await vi.waitFor(() => expect(calls).toContain("kill:4242:SIGTERM"), { timeout: 4_000 });
      await sleep(30);
      expect(calls).toContain("ok:done");
      expect(calls.filter((c) => c.startsWith("kill:"))).toEqual(["kill:4242:SIGTERM"]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", listener);
    }
  });

  it("en `finish` som kaster hindrer verken de andre `finish` eller signalet", async () => {
    const { proc, calls } = fakeProc();
    registerSignalDrain(participant(calls, "a", 5, { finish: () => { calls.push("a:finish"); throw new Error("close feilet"); } }), { proc });
    registerSignalDrain(participant(calls, "b", 5), { proc });
    proc.emit("SIGTERM");
    await vi.waitFor(() => expect(calls).toContain("kill:4242:SIGTERM"), { timeout: 4_000 });
    expect(calls).toEqual(expect.arrayContaining(["a:finish", "b:finish"]));
  });

  it("`kill` som kaster: alle deltakernes onKillFailed kalles og prosessen avsluttes direkte med 143 (SIGTERM) / 130 (SIGINT); en `exit` som kaster eller mangler er ikke en feil", async () => {
    for (const [signal, code] of [["SIGTERM", 143], ["SIGINT", 130]] as const) {
      const { proc, calls } = fakeProc({ killThrows: true, exit: true });
      const failed: string[] = [];
      registerSignalDrain(participant(calls, "a", 5, { onKillFailed: (s) => { failed.push(`a:${s}`); } }), { proc });
      registerSignalDrain(participant(calls, "b", 5, { onKillFailed: () => { throw new Error("logging feilet"); } }), { proc });
      registerSignalDrain(participant(calls, "c", 5, { onKillFailed: (s) => { failed.push(`c:${s}`); } }), { proc });
      proc.emit(signal);
      await vi.waitFor(() => expect(calls).toContain(`exit:${code}`), { timeout: 4_000 });
      expect(failed).toEqual([`a:${signal}`, `c:${signal}`]);
    }
    const throwing = fakeProc({ killThrows: true, exit: true, exitThrows: true });
    registerSignalDrain(participant(throwing.calls, "a", 1), { proc: throwing.proc });
    throwing.proc.emit("SIGTERM");
    await vi.waitFor(() => expect(throwing.calls).toContain("exit:143"), { timeout: 4_000 });
    const bare = fakeProc({ killThrows: true });
    registerSignalDrain(participant(bare.calls, "a", 1), { proc: bare.proc });
    bare.proc.emit("SIGTERM");
    await sleep(40);
    expect(bare.calls.filter((c) => c.startsWith("kill:"))).toHaveLength(1);
  });
});

describe("fristene: hver deltaker har sin egen, og journalens er avledet av det den selv bruker (fake timere, ingen ventetid)", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("journalen: fristen er timeoutMs + 1000 (drain er selv avgrenset til timeoutMs) - hverken før eller etter", async () => {
    vi.useFakeTimers();
    const { proc, calls } = fakeProc();
    installPolicyAuditDrain({ drain: () => new Promise(() => undefined), close: () => { calls.push("close"); } } as never, { proc, timeoutMs: 1_500 });
    proc.emit("SIGTERM");
    await vi.advanceTimersByTimeAsync(2_499);
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual(["close", "kill:4242:SIGTERM"]);
  });

  it("journalen med standard timeoutMs (3 s): fristen er 4 s", async () => {
    vi.useFakeTimers();
    const { proc, calls } = fakeProc();
    installPolicyAuditDrain({ drain: () => new Promise(() => undefined), close: () => { calls.push("close"); } } as never, { proc });
    proc.emit("SIGINT");
    await vi.advanceTimersByTimeAsync(3_999);
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual(["close", "kill:4242:SIGINT"]);
  });

  it("hver deltaker har sin EGEN frist: en kort frist gir opp tidlig, uten å korte ned den langsomme deltakerens tid", async () => {
    vi.useFakeTimers();
    const { proc, calls } = fakeProc();
    registerSignalDrain({ name: "kort", deadlineMs: 100, drain: () => new Promise(() => undefined), finish: () => { calls.push("kort:finish"); } }, { proc });
    registerSignalDrain({ name: "lang", deadlineMs: 2_000, drain: async () => { await sleep(1_500); calls.push("lang:done"); }, finish: () => { calls.push("lang:finish"); } }, { proc });
    proc.emit("SIGTERM");
    await vi.advanceTimersByTimeAsync(1_499); // «kort» ga opp ved 100 ms; «lang» pågår fortsatt og signalet er ikke sendt
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual(["lang:done", "kort:finish", "lang:finish", "kill:4242:SIGTERM"]);
  });

  it("en deltaker som overskrider sin frist (2 s) holder ikke nedstengingen lenger enn fristen, selv om den andre er ferdig for lengst", async () => {
    vi.useFakeTimers();
    const { proc, calls } = fakeProc();
    registerSignalDrain({ name: "sen", deadlineMs: 2_000, drain: async () => { await sleep(10_000); calls.push("sen:done"); } }, { proc });
    registerSignalDrain({ name: "rask", deadlineMs: 2_000, drain: async () => { calls.push("rask:done"); } }, { proc });
    proc.emit("SIGTERM");
    await vi.advanceTimersByTimeAsync(1_999);
    expect(calls).toEqual(["rask:done"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual(["rask:done", "kill:4242:SIGTERM"]);
  });
});

describe("A-F1 (fiksrunde 2): node som PID 1 - signalet som sendes på nytt har ingen effekt, så koordinatoren avslutter selv 1500 ms etter et vellykket kill (fake timere)", () => {
  afterEach(() => { vi.useRealTimers(); });

  /** Ferdig umiddelbart: `kill` kalles etter noen mikrotasks uten at klokken flytter seg. Egen frist 777 ms (kun for å kunne skille den fra reserven). */
  const quick = (): SignalDrainParticipant => ({ name: "rask", deadlineMs: 777, drain: async () => undefined });

  /** Alle `setTimeout`-kall (forsinkelse + timerobjekt) mens `body` kjører; den ekte globalen settes alltid tilbake FØR fake-timerne avinstalleres. */
  async function recordTimers(body: () => Promise<void>): Promise<Array<{ delay: unknown; timer: { hasRef?: () => boolean } | undefined }>> {
    const fake = globalThis.setTimeout;
    const seen: Array<{ delay: unknown; timer: { hasRef?: () => boolean } | undefined }> = [];
    globalThis.setTimeout = ((handler: never, delay?: number, ...args: never[]) => {
      const timer = (fake as unknown as (...a: unknown[]) => unknown)(handler, delay, ...args);
      seen.push({ delay, timer: timer as { hasRef?: () => boolean } | undefined });
      return timer;
    }) as unknown as typeof setTimeout;
    try {
      await body();
    } finally {
      globalThis.setTimeout = fake;
    }
    return seen;
  }

  it("SIGTERM: `kill` lykkes uten å avslutte prosessen (som PID 1) -> ingen avslutning før 1500 ms, så exit(143) NØYAKTIG én gang", async () => {
    vi.useFakeTimers();
    const { proc, calls } = fakeProc({ exit: true });
    registerSignalDrain(quick(), { proc });
    proc.emit("SIGTERM");
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(["kill:4242:SIGTERM"]);
    await vi.advanceTimersByTimeAsync(1_499);
    expect(calls).toEqual(["kill:4242:SIGTERM"]); // ikke før 1500 ms
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual(["kill:4242:SIGTERM", "exit:143"]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toEqual(["kill:4242:SIGTERM", "exit:143"]); // aldri en andre avslutning
  });

  it("SIGINT: exit(130) etter 1500 ms, ikke før", async () => {
    vi.useFakeTimers();
    const { proc, calls } = fakeProc({ exit: true });
    registerSignalDrain(quick(), { proc });
    proc.emit("SIGINT");
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_499);
    expect(calls).toEqual(["kill:4242:SIGINT"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual(["kill:4242:SIGINT", "exit:130"]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toEqual(["kill:4242:SIGINT", "exit:130"]);
  });

  it("fristen telles fra det VELLYKKEDE `kill`, ikke fra signalet: en deltaker som bruker hele sin frist (2000 ms) utsetter reserven tilsvarende (exit først ved 3500 ms)", async () => {
    vi.useFakeTimers();
    const { proc, calls } = fakeProc({ exit: true });
    registerSignalDrain({ name: "henger", deadlineMs: 2_000, drain: () => new Promise(() => undefined) }, { proc });
    proc.emit("SIGTERM");
    await vi.advanceTimersByTimeAsync(1_999);
    expect(calls).toEqual([]); // verken kill eller reserve før deltakerens frist er ute
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual(["kill:4242:SIGTERM"]);
    await vi.advanceTimersByTimeAsync(1_499);
    expect(calls).toEqual(["kill:4242:SIGTERM"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual(["kill:4242:SIGTERM", "exit:143"]);
  });

  it("`kill` som kaster: prosessen avsluttes direkte, ÉN gang (uendret), og reserven settes ikke i tillegg - ingen ny avslutning etter 1500 ms", async () => {
    for (const [signal, code] of [["SIGTERM", 143], ["SIGINT", 130]] as const) {
      vi.useFakeTimers();
      const { proc, calls } = fakeProc({ killThrows: true, exit: true });
      registerSignalDrain(quick(), { proc });
      const timers = await recordTimers(async () => {
        proc.emit(signal);
        await vi.advanceTimersByTimeAsync(0);
        expect(calls).toEqual([`kill:4242:${signal}`, `exit:${code}`]);
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(calls).toEqual([`kill:4242:${signal}`, `exit:${code}`]);
      expect(timers.filter((t) => t.delay === 1_500)).toHaveLength(0);
      vi.useRealTimers();
    }
  });

  it("reserven er `unref`'d (holder aldri prosessen i live) og finnes nøyaktig én gang; deltakerens egen frist er bevisst IKKE `unref`'d (kontroll av at `hasRef` måler noe)", async () => {
    vi.useFakeTimers();
    const { proc, calls } = fakeProc({ exit: true });
    registerSignalDrain(quick(), { proc });
    const timers = await recordTimers(async () => {
      proc.emit("SIGTERM");
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(calls).toEqual(["kill:4242:SIGTERM"]);
    const fallback = timers.filter((t) => t.delay === 1_500);
    expect(fallback).toHaveLength(1);
    expect(typeof fallback[0]?.timer?.hasRef).toBe("function");
    expect(fallback[0]?.timer?.hasRef?.()).toBe(false);
    const deadline = timers.filter((t) => t.delay === 777);
    expect(deadline).toHaveLength(1);
    expect(deadline[0]?.timer?.hasRef?.()).toBe(true);
  });

  it("reserven er best effort: en `exit` som kaster, eller et prosessobjekt uten `exit`, er ikke en feil og gir ingen ny avslutning", async () => {
    vi.useFakeTimers();
    const throwing = fakeProc({ exit: true, exitThrows: true });
    registerSignalDrain(quick(), { proc: throwing.proc });
    throwing.proc.emit("SIGTERM");
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_500); // kaster ikke ut av timeren
    expect(throwing.calls).toEqual(["kill:4242:SIGTERM", "exit:143"]);
    const bare = fakeProc();
    registerSignalDrain(quick(), { proc: bare.proc });
    bare.proc.emit("SIGTERM");
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(bare.calls).toEqual(["kill:4242:SIGTERM"]);
  });
});

describe("registrering og avmelding", () => {
  it("ÉN lytter per signal uansett antall deltakere; avmelding av en lar de andre stå; avmelding av den siste fjerner lytterne", () => {
    const { proc, calls } = fakeProc();
    const removeA = registerSignalDrain(participant(calls, "a", 1), { proc });
    const removeB = registerSignalDrain(participant(calls, "b", 1), { proc });
    expect(proc.listenerCount("SIGTERM")).toBe(1);
    removeA();
    expect(proc.listenerCount("SIGTERM")).toBe(1);
    removeA(); // idempotent
    expect(proc.listenerCount("SIGTERM")).toBe(1);
    removeB();
    expect(proc.listenerCount("SIGTERM")).toBe(0);
    expect(proc.listenerCount("SIGINT")).toBe(0);
    expect(calls).toEqual([]);
  });

  it("en avmeldt deltaker kjøres ikke ved signalet", async () => {
    const { proc, calls } = fakeProc();
    const removeA = registerSignalDrain(participant(calls, "a", 1), { proc });
    registerSignalDrain(participant(calls, "b", 1), { proc });
    removeA();
    proc.emit("SIGTERM");
    await vi.waitFor(() => expect(calls).toContain("kill:4242:SIGTERM"), { timeout: 4_000 });
    expect(calls).not.toContain("a:start");
    expect(calls).toContain("b:done");
  });

  it("etter at signalet har kommet starter en ny registrering en NY koordinator (lytterne settes opp på nytt), og en gammel avmelding rører den ikke", async () => {
    const { proc, calls } = fakeProc();
    const removeOld = registerSignalDrain(participant(calls, "old", 1), { proc });
    proc.emit("SIGTERM");
    await vi.waitFor(() => expect(calls).toContain("kill:4242:SIGTERM"), { timeout: 4_000 });
    expect(proc.listenerCount("SIGTERM")).toBe(0);
    registerSignalDrain(participant(calls, "new", 1), { proc });
    expect(proc.listenerCount("SIGTERM")).toBe(1);
    removeOld(); // den gamle koordinatoren er borte: rører ikke den nye
    expect(proc.listenerCount("SIGTERM")).toBe(1);
  });

  it("to prosessobjekter har hver sin koordinator (ingen lekkasje mellom dem)", () => {
    const one = fakeProc();
    const two = fakeProc();
    registerSignalDrain(participant(one.calls, "a", 1), { proc: one.proc });
    expect(two.proc.listenerCount("SIGTERM")).toBe(0);
    registerSignalDrain(participant(two.calls, "b", 1), { proc: two.proc });
    expect(one.proc.listenerCount("SIGTERM")).toBe(1);
    expect(two.proc.listenerCount("SIGTERM")).toBe(1);
  });

  it("koordinatoren deles via Symbol.for på prosessobjektet (to kopier av modulen finner samme koordinator), og et ikke-utvidbart prosessobjekt gir en reserveløsning i stedet for en feil", async () => {
    const shared = fakeProc();
    registerSignalDrain(participant(shared.calls, "a", 1), { proc: shared.proc });
    const key = Symbol.for("jarvis.signal-drain.v1");
    expect((shared.proc as unknown as Record<symbol, unknown>)[key]).toBeDefined();
    const sealed = fakeProc();
    Object.preventExtensions(sealed.proc);
    registerSignalDrain(participant(sealed.calls, "a", 1), { proc: sealed.proc });
    registerSignalDrain(participant(sealed.calls, "b", 1), { proc: sealed.proc });
    expect(sealed.proc.listenerCount("SIGTERM")).toBe(1);
    sealed.proc.emit("SIGTERM");
    await vi.waitFor(() => expect(sealed.calls).toContain("kill:4242:SIGTERM"), { timeout: 4_000 });
    expect(sealed.calls).toEqual(expect.arrayContaining(["a:done", "b:done"]));
  });
});

// ------------------------------------------------------------------------------------------------------------------------------ differensialtest

/** KOPI av `installPolicyAuditDrain` slik den var på main FØR fiksen (WP-K + review L5) - referansen for «registeret AV = uendret». Skal aldri endres. */
function referenceInstallPolicyAuditDrain(
  sink: { drain: (timeoutMs: number) => Promise<unknown>; close: () => void },
  options: { timeoutMs?: number; proc: SignalDrainProc }
): () => void {
  const proc = options.proc;
  const timeoutMs = options.timeoutMs ?? 3_000;
  const signals: NodeJS.Signals[] = ["SIGTERM", "SIGINT"];
  const handlers = new Map<NodeJS.Signals, () => void>();
  const remove = (): void => { for (const [signal, handler] of handlers) proc.off(signal, handler); handlers.clear(); };
  for (const signal of signals) {
    const handler = (): void => {
      remove();
      void sink.drain(timeoutMs).catch(() => ({ remaining: -1 })).finally(() => {
        try {
          sink.close();
        } catch { /* close() er best-effort */ }
        try {
          proc.kill(proc.pid, signal);
        } catch (err) {
          const e = err as { code?: unknown; name?: unknown; message?: unknown } | null;
          const code = typeof e?.code === "string" && /^[A-Za-z0-9_.-]{1,40}$/.test(e.code) ? e.code : undefined;
          const name = typeof e?.name === "string" && /^[A-Za-z0-9_.-]{1,40}$/.test(e.name) ? e.name : "Error";
          const label = code !== undefined ? `${name}:${code}` : typeof e?.message === "string" && /^[a-z0-9_:.-]{1,60}$/.test(e.message) ? e.message : name;
          console.error(JSON.stringify({ msg: "policy_audit_drain_kill_failed", signal, error: label }));
          try { proc.exit?.(signal === "SIGINT" ? 130 : 143); } catch { /* ingenting mer å gjøre */ }
        }
      });
    };
    handlers.set(signal, handler);
    proc.once(signal, handler);
  }
  return remove;
}

describe("differensialtest: KUN policy-journalen (registeret AV) er observerbart uendret fra main", () => {
  type Scenario = { name: string; drain: (calls: string[], timeoutMs: number) => Promise<{ remaining: number }>; close?: () => void; kill?: "throws"; exit?: "none" | "ok" | "throws"; signal: NodeJS.Signals; timeoutMs?: number };
  const scenarios: Scenario[] = [
    { name: "vanlig SIGTERM", signal: "SIGTERM", drain: async (c, t) => { c.push(`drain:${t}`); return { remaining: 0 }; } },
    { name: "vanlig SIGINT med egen frist", signal: "SIGINT", timeoutMs: 123, drain: async (c, t) => { c.push(`drain:${t}`); return { remaining: 0 }; } },
    { name: "drain gir rester", signal: "SIGTERM", drain: async (c, t) => { c.push(`drain:${t}`); return { remaining: 7 }; } },
    { name: "drain avvises", signal: "SIGTERM", drain: async (c, t) => { c.push(`drain:${t}`); throw new Error("db nede"); } },
    { name: "drain tar tid", signal: "SIGTERM", drain: async (c, t) => { c.push(`drain:${t}`); await sleep(60); c.push("drain:done"); return { remaining: 0 }; } },
    { name: "close kaster", signal: "SIGTERM", drain: async (c, t) => { c.push(`drain:${t}`); return { remaining: 0 }; }, close: () => { throw new Error("close feilet"); } },
    { name: "kill kaster, exit finnes (SIGTERM)", signal: "SIGTERM", kill: "throws", exit: "ok", drain: async (c, t) => { c.push(`drain:${t}`); return { remaining: 0 }; } },
    { name: "kill kaster, exit finnes (SIGINT)", signal: "SIGINT", kill: "throws", exit: "ok", drain: async (c, t) => { c.push(`drain:${t}`); return { remaining: 0 }; } },
    { name: "kill kaster, exit kaster", signal: "SIGTERM", kill: "throws", exit: "throws", drain: async (c, t) => { c.push(`drain:${t}`); return { remaining: 0 }; } },
    { name: "kill kaster, ingen exit", signal: "SIGTERM", kill: "throws", exit: "none", drain: async (c, t) => { c.push(`drain:${t}`); return { remaining: 0 }; } }
  ];

  async function observe(install: "reference" | "new", s: Scenario): Promise<{ calls: string[]; errors: string[]; listenersBefore: number[]; listenersAfter: number[] }> {
    const f = fakeProc({ killThrows: s.kill === "throws", exit: s.exit === "ok" || s.exit === "throws", exitThrows: s.exit === "throws" });
    const errors: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((line: unknown) => { errors.push(String(line)); });
    const sink = {
      drain: (t: number) => s.drain(f.calls, t),
      close: () => { f.calls.push("close"); s.close?.(); }
    };
    const options = { proc: f.proc, ...(s.timeoutMs !== undefined ? { timeoutMs: s.timeoutMs } : {}) };
    if (install === "reference") referenceInstallPolicyAuditDrain(sink, options);
    else installPolicyAuditDrain(sink, options);
    const listenersBefore = [f.proc.listenerCount("SIGTERM"), f.proc.listenerCount("SIGINT")];
    f.proc.emit(s.signal);
    const terminal = s.kill === "throws" ? (s.exit === "none" ? null : /^exit:/) : /^kill:/;
    if (terminal === null) await sleep(120);
    else await vi.waitFor(() => expect(f.calls.some((c) => terminal.test(c))).toBe(true), { timeout: 4_000 });
    await sleep(40);
    const listenersAfter = [f.proc.listenerCount("SIGTERM"), f.proc.listenerCount("SIGINT")];
    spy.mockRestore();
    return { calls: [...f.calls], errors, listenersBefore, listenersAfter };
  }

  for (const scenario of scenarios) {
    it(`${scenario.name}: samme kall i samme rekkefølge, samme logglinje, samme lyttere`, async () => {
      const before = await observe("reference", scenario);
      const after = await observe("new", scenario);
      expect(after).toEqual(before);
      expect(after.listenersBefore).toEqual([1, 1]);
      expect(after.listenersAfter).toEqual([0, 0]);
    });
  }
});
