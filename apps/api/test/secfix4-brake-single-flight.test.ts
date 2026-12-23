import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executiveDrainTick, readBrakeState, underBrake, type BrakeReader, type BrakeState } from "../src/kill-switch-brake.ts";

/**
 * WP-SECFIX4b SINGLE-FLIGHT på lesingen av bremsen (enhetstest, ingen database). En hengende lesing (lås på tabellen, treg eller død database) skal aldri fylle poolen: per leser er det høyst ÉN lesing ute om gangen. Fail closed er uendret:
 * hver kaller har sin egen frist, et `off` kommer alltid fra en lesing som startet etter at kalleren spurte, og ingen svar huskes etter at lesingen er ferdig.
 */

/** En leser der testen selv avgjør når hver lesing svarer, og teller hvor mange som er startet og hvor mange som ennå er ute. */
function controlled() {
  const reads: Array<{ done: boolean; resolve(value: boolean): void; reject(error: Error): void }> = [];
  const reader: BrakeReader = {
    isActiveDurable: () => new Promise<boolean>((resolve, reject) => {
      const read = {
        done: false,
        resolve: (value: boolean) => { read.done = true; resolve(value); },
        reject: (error: Error) => { read.done = true; reject(error); }
      };
      reads.push(read);
    })
  };
  return {
    reader,
    started: (): number => reads.length,
    outstanding: (): number => reads.filter((r) => !r.done).length,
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

  it("dreneringstikket (standardfristen 3 s): tjue tikk mens lesingen henger gir ETT kall og ingen runde; etter slipp leser neste tikk på nytt og runden kjører", async () => {
    vi.useFakeTimers();
    const c = controlled();
    let rounds = 0;
    const errors: unknown[] = [];
    const tick = executiveDrainTick(c.reader, async () => { rounds += 1; }, (err) => errors.push(err));
    for (let i = 0; i < 20; i += 1) {
      tick();
      await vi.advanceTimersByTimeAsync(2_000);
    }
    expect(c.started(), "poolen får høyst én ventende bremselesing").toBe(1);
    expect(rounds).toBe(0);
    await vi.advanceTimersByTimeAsync(3_000); // også det siste tikket har gitt opp
    c.read(0).resolve(false); // låsen slippes: svaret er til spørsmål som har gitt opp
    await flush();
    expect(rounds, "et gammelt svar starter ingen runde i etterkant").toBe(0);
    expect(c.started(), "ingen venter: ingen ny lesing før neste tikk").toBe(1);
    tick();
    expect(c.started()).toBe(2);
    c.read(1).resolve(false);
    await flush();
    expect(rounds).toBe(1);
    expect(errors).toEqual([]);
  });
});
