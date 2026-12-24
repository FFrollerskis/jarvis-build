import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import type { IdentityContext } from "@jarvis/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BRAKE_READ_ABORT_MS, BRAKE_READ_TIMEOUT_MS, brakeExpandingAction, readBrakeState, registerBrakeRoute, routeBrake, underBrake, withBrakeMarker,
  type BrakeReader
} from "../src/kill-switch-brake.ts";

/**
 * WP-SECFIX4 fiksrunde 1 (F4): FRIST på lesingen av bremsen (enhetstest, ingen database). `readBrakeState` ventet før uten grense: en henger i den durable lesingen (databasen svarer ikke) lot en skrive-rute henge for alltid og en
 * planlagt kjøring stå fast uten logglinje. Nå gir en lesing som ikke svarer innen fristen `unreadable` (fail closed): `effect`-ruter nektes (503 `kill_switch_unreadable`) og planlagte effekt-kjøringer hoppes over med logglinjen.
 * Fristen er en NAVNGITT konstant og kan KUN settes via parameter/`EmergencyBrakeDeps`/`underBrake`-valg i tester - aldri via en miljøvariabel (en bremse som kan slås av med en variabel er ikke en bremse).
 */
const SRC = readFileSync(fileURLToPath(new URL("../src/kill-switch-brake.ts", import.meta.url)), "utf8");
const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });
/** Venter høyst `ms` på `p`; en hengende lesing gir «HUNG» i stedet for at testen henger (rød mot gammel kode uten å vente på vitest-fristen). */
const within = <T>(ms: number, p: Promise<T>): Promise<T | "HUNG"> => Promise.race([p, sleep(ms).then(() => "HUNG" as const)]);
const never = (): BrakeReader => ({ isActiveDurable: () => new Promise<boolean>(() => undefined) });
const lateAnswer = (value: boolean | "reject", afterMs: number, calls: { n: number } = { n: 0 }): BrakeReader => ({
  isActiveDurable: async () => {
    calls.n += 1;
    await sleep(afterMs);
    if (value === "reject") throw new Error("pg down (sent)");
    return value;
  }
});
const fakeRes = (): ServerResponse => ({ getHeader: (name: string) => (name === "x-request-id" ? "req-deadline" : undefined) }) as unknown as ServerResponse;
const IDENTITY = { tenant_id: "t-1", person_id: "p-1", session_id: "s-1", device_id: "d-1" } as unknown as IdentityContext;
const DEADLINE_MS = 25;

describe("SECFIX4 F4: fristen er en navngitt konstant, aldri en miljøvariabel", () => {
  it("BRAKE_READ_TIMEOUT_MS er 3000 ms, og kilden leser ingen miljøvariabel", () => {
    expect(BRAKE_READ_TIMEOUT_MS).toBe(3000);
    expect(SRC).not.toMatch(/process\.env|import\.meta\.env/);
  });
});

describe("SECFIX4 F4: readBrakeState har en frist", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("en lesing som aldri svarer gir `unreadable` etter fristen (ikke en evig venting)", async () => {
    expect(await within(500, readBrakeState(never(), DEADLINE_MS))).toBe("unreadable");
  });

  it("en lesing som svarer raskt er uendret: false=off, true=active, kast/ikke-boolsk/manglende leser=unreadable", async () => {
    expect(await readBrakeState({ isActiveDurable: async () => false }, DEADLINE_MS)).toBe("off");
    expect(await readBrakeState({ isActiveDurable: async () => true }, DEADLINE_MS)).toBe("active");
    expect(await readBrakeState({ isActiveDurable: async () => { throw new Error("pg down"); } }, DEADLINE_MS)).toBe("unreadable");
    expect(await readBrakeState({ isActiveDurable: () => { throw new Error("synkront kast"); } }, DEADLINE_MS)).toBe("unreadable");
    expect(await readBrakeState({ isActiveDurable: async () => "ja" as unknown as boolean }, DEADLINE_MS)).toBe("unreadable");
    expect(await readBrakeState(undefined, DEADLINE_MS)).toBe("unreadable");
  });

  it("et SENT svar (etter fristen) endrer aldri avgjørelsen: `off` som kommer for sent er fortsatt `unreadable`, og en sen feil gir ingen ubehandlet avvisning", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      expect(await within(500, readBrakeState(lateAnswer(false, 80), DEADLINE_MS))).toBe("unreadable");
      expect(await within(500, readBrakeState(lateAnswer("reject", 80), DEADLINE_MS))).toBe("unreadable");
      await sleep(200); // la de sene svarene komme
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("ingen hengende tidtaker: etter en rask lesing og etter en utløpt frist er det ingen ventende tidtakere", async () => {
    vi.useFakeTimers();
    await readBrakeState({ isActiveDurable: async () => false }, DEADLINE_MS);
    expect(vi.getTimerCount()).toBe(0);
    await readBrakeState({ isActiveDurable: async () => { throw new Error("x"); } }, DEADLINE_MS);
    expect(vi.getTimerCount()).toBe(0);
    const pending = readBrakeState(never(), DEADLINE_MS);
    expect(vi.getTimerCount(), "kallerens frist og lesingens egen levetid").toBe(2);
    await vi.advanceTimersByTimeAsync(DEADLINE_MS);
    expect(await pending).toBe("unreadable");
    expect(vi.getTimerCount(), "bare lesingens levetid står igjen").toBe(1);
    await vi.advanceTimersByTimeAsync(BRAKE_READ_ABORT_MS);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fristen holder ikke prosessen i live (unref): tidtakeren er ikke refet", async () => {
    const spy = vi.spyOn(globalThis, "setTimeout");
    try {
      await readBrakeState({ isActiveDurable: async () => false }, DEADLINE_MS);
      const created = spy.mock.results.map((r) => r.value as { hasRef?: () => boolean }).filter((t) => typeof t?.hasRef === "function");
      expect(created.length).toBeGreaterThanOrEqual(1);
      expect(created.every((t) => t.hasRef?.() === false)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("standardfristen er 3000 ms, og en ugyldig verdi (NaN, 0, negativ, uendelig) kan aldri skru av fristen: den faller tilbake til 3000 ms", async () => {
    vi.useFakeTimers();
    for (const bad of [undefined, Number.NaN, 0, -5, Number.POSITIVE_INFINITY]) {
      let settled: string | undefined;
      const pending = (bad === undefined ? readBrakeState(never()) : readBrakeState(never(), bad)).then((s) => { settled = s; });
      await vi.advanceTimersByTimeAsync(BRAKE_READ_TIMEOUT_MS - 1);
      expect(settled, `${String(bad)}: ikke avgjort før fristen`).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(settled, `${String(bad)}: unreadable ved fristen`).toBe("unreadable");
    }
  });
});

describe("SECFIX4 F4: rutebremsen (routeBrake/brakeExpandingAction) har samme frist", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined); });
  afterEach(() => { logSpy.mockRestore(); });

  it("effect-rute og en lesing som aldri svarer: 503 effect_blocked/kill_switch_unreadable etter fristen (ikke en hengende forespørsel)", async () => {
    const res = fakeRes();
    registerBrakeRoute(res, "POST", "/vision/capture/request");
    const refused = await within(500, routeBrake({ killSwitch: never(), readTimeoutMs: DEADLINE_MS }, res, IDENTITY));
    expect(refused).toEqual({ status: 503, body: { error: "effect_blocked", reason: "kill_switch_unreadable", request_id: "req-deadline" } });
  });

  it("config-rute og en lesing som aldri svarer: ruten virker og svaret får kill_switch: unreadable", async () => {
    const res = fakeRes();
    registerBrakeRoute(res, "POST", "/incidents/create");
    // F7: markøren settes kun for eieren; porten er den samme som ApiDeps.ownerGate i drift.
    expect(await within(500, routeBrake({ killSwitch: never(), readTimeoutMs: DEADLINE_MS }, res, IDENTITY, () => true))).toBeUndefined();
    expect(withBrakeMarker(res, { ok: true })).toEqual({ ok: true, kill_switch: "unreadable" });
  });

  it("en rask lesing er uendret: AV slipper gjennom, PÅ nekter med kill_switch_active", async () => {
    const off = fakeRes();
    registerBrakeRoute(off, "POST", "/vision/capture/request");
    expect(await routeBrake({ killSwitch: { isActiveDurable: async () => false }, readTimeoutMs: DEADLINE_MS }, off, IDENTITY)).toBeUndefined();
    const on = fakeRes();
    registerBrakeRoute(on, "POST", "/vision/capture/request");
    expect(await routeBrake({ killSwitch: { isActiveDurable: async () => true }, readTimeoutMs: DEADLINE_MS }, on, IDENTITY)).toMatchObject({ status: 503, body: { reason: "kill_switch_active" } });
  });

  it("et sent `off`-svar etter fristen endrer ikke avslaget, og forespørselen leser bare én gang (frist og huskelapp virker sammen)", async () => {
    const calls = { n: 0 };
    const brake = { killSwitch: lateAnswer(false, 80, calls), readTimeoutMs: DEADLINE_MS };
    const res = fakeRes();
    registerBrakeRoute(res, "POST", "/personal/family/share/grant");
    expect(await within(500, routeBrake(brake, res, IDENTITY))).toMatchObject({ status: 503, body: { reason: "kill_switch_unreadable" } });
    expect(await within(500, brakeExpandingAction(brake, res, IDENTITY, "grant"))).toMatchObject({ status: 503, body: { reason: "kill_switch_unreadable" } });
    await sleep(150);
    expect(calls.n).toBe(1);
  });

  it("brakeExpandingAction på en multipleksert config-rute nekter når lesingen ikke svarer", async () => {
    const res = fakeRes();
    registerBrakeRoute(res, "POST", "/owner/identity-links");
    const refused = await within(500, brakeExpandingAction({ killSwitch: never(), readTimeoutMs: DEADLINE_MS }, res, IDENTITY, "link"));
    expect(refused).toMatchObject({ status: 503, body: { error: "effect_blocked", reason: "kill_switch_unreadable" } });
  });
});

describe("SECFIX4 F4: planlagte kjøringer (underBrake) har samme frist", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined); });
  afterEach(() => { logSpy.mockRestore(); });
  const skips = (job: string): Array<Record<string, unknown>> =>
    logSpy.mock.calls.map((c: unknown[]) => JSON.parse(String(c[0])) as Record<string, unknown>).filter((l: Record<string, unknown>) => l["msg"] === "sweep_skipped_kill_switch" && l["job"] === job);

  it("en lesing som aldri svarer: jobben kjører IKKE, kallet fullfører etter fristen og logglinjen sier kill_switch_unreadable", async () => {
    let ran = 0;
    const done = await within(500, underBrake(never(), "dl-hung", async () => { ran += 1; }, { readTimeoutMs: DEADLINE_MS }));
    expect(done).toBe(false); // hoppet (ikke kjørt)
    expect(ran).toBe(0);
    expect(skips("dl-hung")).toEqual([{ msg: "sweep_skipped_kill_switch", job: "dl-hung", reason: "kill_switch_unreadable" }]);
  });

  it("en rask lesing er uendret: AV kjører jobben, PÅ hopper over med kill_switch_active", async () => {
    let ran = 0;
    await underBrake({ isActiveDurable: async () => false }, "dl-off", async () => { ran += 1; }, { readTimeoutMs: DEADLINE_MS });
    await underBrake({ isActiveDurable: async () => true }, "dl-on", async () => { ran += 1; }, { readTimeoutMs: DEADLINE_MS });
    expect(ran).toBe(1);
    expect(skips("dl-off")).toEqual([]);
    expect(skips("dl-on")).toEqual([{ msg: "sweep_skipped_kill_switch", job: "dl-on", reason: "kill_switch_active" }]);
  });

  it("et sent `off`-svar etter fristen starter aldri jobben i etterkant", async () => {
    let ran = 0;
    await within(500, underBrake(lateAnswer(false, 80), "dl-late", async () => { ran += 1; }, { readTimeoutMs: DEADLINE_MS }));
    await sleep(200);
    expect(ran).toBe(0);
    expect(skips("dl-late").map((l) => l["reason"])).toEqual(["kill_switch_unreadable"]);
  });
});
