import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BRAKE_READ_ABORT_MS,
  BRAKE_READ_SERVER_TIMEOUT_MS,
  BRAKE_READ_TIMEOUT_MS,
  executiveDrainTick,
  readBrakeState,
  underBrake,
  type BrakeReader,
  type BrakeState
} from "../src/kill-switch-brake.ts";

/**
 * WP-SECFIX4b SINGLE-FLIGHT på lesingen av bremsen (enhetstest, ingen database). En hengende lesing (lås på tabellen, treg eller død database) skal aldri fylle poolen: per leser er det høyst ÉN lesing ute om gangen. Fail closed er uendret:
 * hver kaller har sin egen frist, et `off` kommer alltid fra en lesing som startet etter at kalleren spurte, og ingen svar huskes etter at lesingen er ferdig.
 */

/** En leser der testen selv avgjør når hver lesing svarer (den bryr seg IKKE om avbrudd), og teller hvor mange som er startet og hvor mange som ennå er ute. */
function controlled() {
  const reads: Array<{ done: boolean; signal: AbortSignal | undefined; serverTimeoutMs: number | undefined; resolve(value: boolean): void; reject(error: Error): void }> = [];
  const reader: BrakeReader = {
    isActiveDurable: (bound) => new Promise<boolean>((resolve, reject) => {
      const read = {
        done: false,
        signal: bound?.signal,
        serverTimeoutMs: bound?.serverTimeoutMs,
        resolve: (value: boolean) => { read.done = true; resolve(value); },
        reject: (error: Error) => { read.done = true; reject(error); }
      };
      reads.push(read);
    })
  };
  return {
    reader,
    started: (): number => reads.length,
    /** Lesinger som ennå holder noe: verken besvart eller avbrutt (en ekte leser frigir tilkoblingen ved avbrudd). */
    outstanding: (): number => reads.filter((r) => !r.done && !r.signal?.aborted).length,
    read: (index: number) => reads[index]!
  };
}

/** Lar ventende løfter (mikrooppgaver) kjøre ferdig; virker også med falske tidtakere. */
const flush = async (): Promise<void> => { for (let i = 0; i < 50; i += 1) await Promise.resolve(); };
/** Spørsmål som kan spørres om det er avgjort ennå. */
function watch(promise: Promise<BrakeState>): { state: BrakeState | undefined; done: Promise<BrakeState> } {
  const seen: { state: BrakeState | undefined; done: Promise<BrakeState> } = { state: undefined, done: promise };
  void promise.then((s) => { seen.state = s; });
  return seen;
}

let logSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => { logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined); });
afterEach(() => { logSpy.mockRestore(); vi.useRealTimers(); });

describe("SECFIX4b single-flight: høyst ÉN utestående lesing per leser", () => {
  it("mange samtidige kallere mot en hengende leser gir ett kall til databasen, og alle får unreadable etter sin frist (runde etter runde)", async () => {
    const c = controlled();
    let ran = 0;
    const first = [
      ...Array.from({ length: 20 }, () => readBrakeState(c.reader, 30)),
      underBrake(c.reader, "sf-many", async () => { ran += 1; }, { readTimeoutMs: 30 }).then((didRun) => (didRun ? ("off" as const) : ("unreadable" as const)))
    ];
    expect(c.started(), "21 samtidige kallere, én lesing").toBe(1);
    expect(await Promise.all(first)).toEqual(Array.from({ length: 21 }, () => "unreadable"));
    for (let round = 0; round < 3; round += 1) {
      expect(await Promise.all([readBrakeState(c.reader, 10), readBrakeState(c.reader, 10)]), `runde ${round}`).toEqual(["unreadable", "unreadable"]);
    }
    expect(c.started(), "fortsatt bare den ene utestående").toBe(1);
    expect(c.outstanding()).toBe(1);
    expect(ran, "jobben kjørte aldri uten et svar").toBe(0);
  });

  it("når den hengende lesingen endelig svarer og ingen venter, startes det INGEN ny lesing; neste spørsmål leser på nytt (AV etter slipp virker)", async () => {
    const c = controlled();
    expect(await Promise.all([readBrakeState(c.reader, 15), readBrakeState(c.reader, 15)])).toEqual(["unreadable", "unreadable"]);
    c.read(0).resolve(false);
    await flush();
    expect(c.started(), "ingen ventende: ingen oppfølgingslesing").toBe(1);
    const next = readBrakeState(c.reader, 1_000);
    expect(c.started(), "ingen huskelapp: nytt spørsmål gir ny lesing").toBe(2);
    c.read(1).resolve(false);
    expect(await next).toBe("off");
  });

  it("ingen svar huskes etter at en lesing er ferdig: bryteren slått PÅ mellom to spørsmål sees av det neste", async () => {
    const c = controlled();
    const one = readBrakeState(c.reader, 1_000);
    c.read(0).resolve(false);
    expect(await one).toBe("off");
    const two = readBrakeState(c.reader, 1_000);
    expect(c.started()).toBe(2);
    c.read(1).resolve(true);
    expect(await two).toBe("active");
  });

  it("den som spør ETTER at lesingen startet får aldri dens `off`: den venter på en ny lesing (bryteren kan være slått PÅ imellom)", async () => {
    const c = controlled();
    const early = readBrakeState(c.reader, 1_000);
    const late = watch(readBrakeState(c.reader, 1_000)); // spurte mens lesing nr. 1 var ute
    c.read(0).resolve(false);
    expect(await early).toBe("off");
    await flush();
    expect(late.state, "den sene skal ikke arve det gamle svaret").toBeUndefined();
    expect(c.started(), "én ny lesing er startet for den sene").toBe(2);
    c.read(1).resolve(true);
    expect(await late.done).toBe("active");
  });

  it("alle som venter deler den NESTE lesingen (ikke én hver), og en feil på den forrige smitter ikke over på dem", async () => {
    const c = controlled();
    const early = readBrakeState(c.reader, 1_000);
    const late = [readBrakeState(c.reader, 1_000), readBrakeState(c.reader, 1_000), readBrakeState(c.reader, 1_000)];
    c.read(0).reject(new Error("pg down (test)"));
    expect(await early).toBe("unreadable");
    await flush();
    expect(c.started(), "tre ventende, to lesinger til sammen").toBe(2);
    expect(c.outstanding()).toBe(1);
    c.read(1).resolve(false);
    expect(await Promise.all(late)).toEqual(["off", "off", "off"]);
  });

  it("hver kaller har SIN egen frist: den som spurte sist får vente lengst, ingen får mer enn sin egen", async () => {
    vi.useFakeTimers();
    const c = controlled();
    const a = watch(readBrakeState(c.reader, 100));
    await vi.advanceTimersByTimeAsync(60);
    const b = watch(readBrakeState(c.reader, 100));
    await vi.advanceTimersByTimeAsync(39); // t = 99
    expect([a.state, b.state]).toEqual([undefined, undefined]);
    await vi.advanceTimersByTimeAsync(1); // t = 100
    expect([a.state, b.state]).toEqual(["unreadable", undefined]);
    await vi.advanceTimersByTimeAsync(59); // t = 159
    expect([a.state, b.state]).toEqual(["unreadable", undefined]);
    await vi.advanceTimersByTimeAsync(1); // t = 160
    expect([a.state, b.state]).toEqual(["unreadable", "unreadable"]);
    expect(vi.getTimerCount(), "bare lesingens egen levetid står igjen").toBe(1);
    await vi.advanceTimersByTimeAsync(BRAKE_READ_ABORT_MS);
    expect(vi.getTimerCount(), "ingen hengende tidtaker").toBe(0);
    expect(c.started()).toBe(1);
  });

  it("to forskjellige lesere deler aldri en lesing: en hengende leser stopper ikke en annen", async () => {
    const stuck = controlled();
    const fine = controlled();
    const held = readBrakeState(stuck.reader, 20);
    const answered = readBrakeState(fine.reader, 1_000);
    expect([stuck.started(), fine.started()]).toEqual([1, 1]);
    fine.read(0).resolve(false);
    expect(await answered).toBe("off");
    expect(await held).toBe("unreadable");
  });

  it("dreneringstikket (standardfristen 3 s): tikk mot en lesing som aldri svarer holder høyst ÉN lesing åpen, lesingen fornyes etter fristen og ingen runde kjører; når den svarer igjen kjører neste runde", async () => {
    vi.useFakeTimers();
    const c = controlled();
    let rounds = 0;
    const errors: unknown[] = [];
    const tick = executiveDrainTick(c.reader, async () => { rounds += 1; }, (err) => errors.push(err));
    for (let i = 0; i < 20; i += 1) {
      tick();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(c.outstanding(), `tikk ${i}: høyst én åpen lesing`).toBeLessThanOrEqual(1);
    }
    expect(c.started(), "ingen lesing henger for alltid: nye startes etter fristen").toBeGreaterThan(10);
    expect(rounds).toBe(0);
    await vi.advanceTimersByTimeAsync(6_000); // alle tikk har gitt opp og siste lesing er avbrutt
    expect(c.outstanding()).toBe(0);
    const before = c.started();
    c.read(0).resolve(false); // et gammelt svar fra en forlatt lesing
    await flush();
    expect(rounds, "et gammelt svar starter ingen runde i etterkant").toBe(0);
    tick();
    expect(c.started()).toBe(before + 1);
    c.read(before).resolve(false);
    await flush();
    expect(rounds).toBe(1);
    expect(errors).toEqual([]);
  });
});

/**
 * En lesing lever høyst `BRAKE_READ_ABORT_MS`: en lesing som aldri kommer tilbake (verken svar eller feil) skal ikke holde bryteren ulesbar til omstart. Leseren her bryr seg ikke om avbruddet - bremsen forlater den likevel.
 */
describe("SECFIX4b lesingens levetid: en lesing som aldri svarer holder ikke bryteren ulesbar til omstart", () => {
  it("fristen er lik kallerens, serveren får en kortere frist, og avbruddssignalet utløses akkurat ved fristen (ikke før)", async () => {
    vi.useFakeTimers();
    expect(BRAKE_READ_ABORT_MS).toBe(BRAKE_READ_TIMEOUT_MS);
    expect(BRAKE_READ_SERVER_TIMEOUT_MS).toBeGreaterThan(0);
    expect(BRAKE_READ_SERVER_TIMEOUT_MS).toBeLessThan(BRAKE_READ_ABORT_MS);
    const c = controlled();
    const asked = watch(readBrakeState(c.reader));
    expect(c.read(0).serverTimeoutMs).toBe(BRAKE_READ_SERVER_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(BRAKE_READ_ABORT_MS - 1);
    expect([c.read(0).signal?.aborted, asked.state]).toEqual([false, undefined]);
    await vi.advanceTimersByTimeAsync(1);
    expect([c.read(0).signal?.aborted, asked.state]).toEqual([true, "unreadable"]);
  });

  it("en leser som aldri svarer: etter fristen er lesingen ulesbar, og NESTE spørsmål starter en NY lesing og får dens svar", async () => {
    vi.useFakeTimers();
    const c = controlled();
    const first = watch(readBrakeState(c.reader, 100));
    await vi.advanceTimersByTimeAsync(BRAKE_READ_ABORT_MS);
    expect(first.state).toBe("unreadable");
    const next = readBrakeState(c.reader, 1_000);
    expect(c.started(), "en ny lesing, ikke den døde").toBe(2);
    c.read(1).resolve(false);
    expect(await next).toBe("off");
  });

  it("den som venter på neste lesing får den når den døde forlates (uten at noen må spørre på nytt), og den gamle er avbrutt FØR den nye starter", async () => {
    vi.useFakeTimers();
    const c = controlled();
    const abortedWhenStarted: boolean[] = [];
    const watched: BrakeReader = { isActiveDurable: (bound) => { if (c.started() > 0) abortedWhenStarted.push(c.read(0).signal?.aborted === true); return c.reader.isActiveDurable(bound); } };
    const early = watch(readBrakeState(watched));
    await vi.advanceTimersByTimeAsync(2_000);
    const late = watch(readBrakeState(watched)); // t = 2 s, egen frist t = 5 s
    await vi.advanceTimersByTimeAsync(1_000); // t = 3 s: den døde lesingen forlates
    expect(early.state).toBe("unreadable");
    expect(late.state, "den sene venter fortsatt på sin lesing").toBeUndefined();
    expect(c.started()).toBe(2);
    expect(abortedWhenStarted).toEqual([true]);
    c.read(0).resolve(false); // den forlatte lesingen svarer likevel, etter at den sene har fått en ny
    await flush();
    expect(late.state, "den forlatte lesingens `off` gjelder ikke den sene").toBeUndefined();
    c.read(1).resolve(true);
    expect(await late.done).toBe("active");
  });

  it("et SENT svar fra en forlatt lesing gjelder aldri noen: den nye kalleren får kun den nye lesingens svar", async () => {
    vi.useFakeTimers();
    const c = controlled();
    void readBrakeState(c.reader, 100);
    await vi.advanceTimersByTimeAsync(BRAKE_READ_ABORT_MS);
    const next = watch(readBrakeState(c.reader, 1_000));
    c.read(0).resolve(false); // bryteren kan være slått PÅ siden denne lesingen startet
    await flush();
    expect(next.state, "et gammelt `off` må aldri nå en ny kaller").toBeUndefined();
    const third = watch(readBrakeState(c.reader, 1_000));
    expect(c.started(), "den nye lesingen er fortsatt den eneste ute (det sene svaret rører den ikke)").toBe(2);
    c.read(1).resolve(true);
    expect(await next.done).toBe("active");
    await flush();
    expect(third.state, "den tredje venter på neste lesing, ikke på en tredje ved siden av").toBeUndefined();
    c.read(2).resolve(true);
    expect(await third.done).toBe("active");
    expect(vi.getTimerCount(), "ingen hengende tidtaker").toBe(0);
  });

  it("en lesing som svarer i tide avbrytes aldri og etterlater ingen tidtaker", async () => {
    vi.useFakeTimers();
    const c = controlled();
    const asked = readBrakeState(c.reader, 1_000);
    c.read(0).resolve(false);
    expect(await asked).toBe("off");
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(BRAKE_READ_ABORT_MS * 2);
    expect(c.read(0).signal?.aborted).toBe(false);
  });
});
