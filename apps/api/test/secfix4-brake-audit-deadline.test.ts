import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import type { IdentityContext } from "@jarvis/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BRAKE_AUDIT_DEADLINE_MS, BRAKE_READ_TIMEOUT_MS, brakeExpandingAction, registerBrakeRoute, routeBrake, type BrakeReader } from "../src/kill-switch-brake.ts";

/**
 * WP-SECFIX4b (F-LOW-1): FRIST på revisjonsraden til et avslag (enhetstest, ingen database; mot en ekte pool er det `secfix4-brake-audit-deadline-db.test.ts`). Avslaget (503 `effect_blocked`) ventet før uten grense på revisjonsskrivingen,
 * så en pool der alle tilkoblinger var opptatt (eller en database som ikke svarte) kunne holde avslaget helt til poolens tilkoblingsfrist. Nå venter avslaget høyst `BRAKE_AUDIT_DEADLINE_MS`; en revisjonsrad som ikke er skrevet innen
 * fristen er best-effort-tapt (én logglinje, aldri en klientfeil), og en sen fullføring gir aldri en ubehandlet avvisning. Fristen er en NAVNGITT konstant og kan KUN settes via `EmergencyBrakeDeps.auditDeadlineMs` i tester.
 */
const SRC = readFileSync(fileURLToPath(new URL("../src/kill-switch-brake.ts", import.meta.url)), "utf8");
const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });
/** Venter høyst `ms` på `p`; en hengende forespørsel gir «HUNG» i stedet for at testen henger (rød mot gammel kode uten å vente på vitest-fristen). */
const within = <T>(ms: number, p: Promise<T>): Promise<T | "HUNG"> => Promise.race([p, sleep(ms).then(() => "HUNG" as const)]);
const IDENTITY = { tenant_id: "t-1", person_id: "p-1", session_id: "s-1", device_id: "d-1" } as unknown as IdentityContext;
const BRAKE_ON: BrakeReader = { isActiveDurable: async () => true };
const fakeRes = (): ServerResponse => ({ getHeader: (name: string) => (name === "x-request-id" ? "req-audit" : undefined) }) as unknown as ServerResponse;
const REFUSED = { status: 503, body: { error: "effect_blocked", reason: "kill_switch_active", request_id: "req-audit" } };
const DEADLINE_MS = 25;

/** En pool der `connect()` aldri svarer (alle tilkoblinger opptatt, databasen svarer ikke). */
const neverAnswers = (): pg.Pool => ({ connect: () => new Promise(() => undefined) }) as unknown as pg.Pool;
interface Recorder { inserts: Array<{ sql: string; params: unknown[] }>; released: number }
/** En pool som svarer etter `afterMs`: enten med en klient som tar imot revisjonsraden, eller med en feil. */
function answersAfter(afterMs: number, outcome: "ok" | Error, recorder: Recorder = { inserts: [], released: 0 }): pg.Pool {
  return {
    connect: async () => {
      if (afterMs > 0) await sleep(afterMs); // ingen egen tidtaker for et umiddelbart svar (tellingen av tidtakere under skal bare se bremsens)
      if (outcome instanceof Error) throw outcome;
      return {
        query: async (sql: string, params: unknown[] = []) => {
          if (/INSERT INTO audit_events/.test(sql)) recorder.inserts.push({ sql, params });
          return { rows: [], rowCount: 0 };
        },
        release: () => { recorder.released += 1; }
      };
    }
  } as unknown as pg.Pool;
}

let logSpy: ReturnType<typeof vi.spyOn>;
let errSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  logSpy.mockRestore();
  errSpy.mockRestore();
  vi.useRealTimers();
});
const errorEntries = (): Array<Record<string, unknown>> => errSpy.mock.calls.map((c: unknown[]) => JSON.parse(String(c[0])) as Record<string, unknown>);
const missed = (): Array<Record<string, unknown>> => errorEntries().filter((e) => e["msg"] === "effect_route_audit_deadline_missed");
const writeFailures = (): Array<Record<string, unknown>> => errorEntries().filter((e) => e["msg"] === "effect_route_audit_write_failed");

/** `"default"` utelater feltet helt (standardfristen); ellers sendes verdien som den er (også ugyldige verdier). */
const viaRoute = async (pool: pg.Pool, auditDeadlineMs: number | "default" = DEADLINE_MS) => {
  const res = fakeRes();
  registerBrakeRoute(res, "POST", "/vision/capture/request");
  return routeBrake({ killSwitch: BRAKE_ON, pool, ...(auditDeadlineMs === "default" ? {} : { auditDeadlineMs }) }, res, IDENTITY);
};
const viaAction = async (pool: pg.Pool) => {
  const res = fakeRes();
  registerBrakeRoute(res, "POST", "/owner/identity-links");
  return brakeExpandingAction({ killSwitch: BRAKE_ON, pool, auditDeadlineMs: DEADLINE_MS }, res, IDENTITY, "link");
};

describe("SECFIX4b F-LOW-1: fristen er en navngitt konstant, aldri en miljøvariabel", () => {
  it("BRAKE_AUDIT_DEADLINE_MS er 2000 ms og kortere enn lesefristen, og kilden leser ingen miljøvariabel", () => {
    expect(BRAKE_AUDIT_DEADLINE_MS).toBe(2000);
    expect(BRAKE_AUDIT_DEADLINE_MS).toBeLessThan(BRAKE_READ_TIMEOUT_MS);
    expect(SRC).not.toMatch(/process\.env|import\.meta\.env/);
  });
});

describe("SECFIX4b F-LOW-1: et avslag venter ikke for alltid på revisjonsraden", () => {
  for (const [navn, refuse] of [["rutekroken", (pool: pg.Pool) => viaRoute(pool)], ["håndterer-bremsen", viaAction]] as const) {
    it(`${navn}: en pool som aldri svarer gir fortsatt avslaget (503 effect_blocked) etter fristen, uten revisjonsrad, med nøyaktig ÉN logglinje om tapt revisjon`, async () => {
      const refused = await within(1000, refuse(neverAnswers()));
      expect(refused).toEqual(REFUSED);
      expect(missed()).toEqual([{ msg: "effect_route_audit_deadline_missed", reason: "kill_switch_active", deadline_ms: DEADLINE_MS }]);
      expect(writeFailures()).toEqual([]); // ingen feil: bare en tapt frist
    });
  }

  it("avslaget kommer ikke FØR fristen (revisjonsraden får den tiden den har fått), og ikke lenge etter den", async () => {
    const started = Date.now();
    expect(await within(1000, viaRoute(neverAnswers(), 120))).toEqual(REFUSED);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(100);
    expect(elapsed).toBeLessThan(800);
  });

  it("en sen FULLFØRING etter fristen gir ingen ubehandlet avvisning, ingen ekstra logglinje og raden blir skrevet i bakgrunnen", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    const recorder: Recorder = { inserts: [], released: 0 };
    try {
      expect(await within(1000, viaRoute(answersAfter(120, "ok", recorder)))).toEqual(REFUSED);
      expect(recorder.inserts, "raden er ikke skrevet ved avslaget").toHaveLength(0);
      expect(missed()).toHaveLength(1);
      await sleep(300); // la den sene skrivingen gå ferdig
      expect(recorder.inserts, "raden kom sent, men kom").toHaveLength(1);
      expect(recorder.released, "forbindelsen ble gitt tilbake").toBe(1);
      expect(unhandled).toEqual([]);
      expect(missed()).toHaveLength(1);
      expect(writeFailures()).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("en sen FEIL etter fristen gir ingen ubehandlet avvisning: den vanlige feillinjen (fast form) kommer i tillegg til linjen om tapt frist", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      expect(await within(1000, viaRoute(answersAfter(120, new Error("pool timeout"))))).toEqual(REFUSED);
      expect(missed()).toHaveLength(1);
      expect(writeFailures()).toEqual([]); // feilen har ikke kommet ennå
      await sleep(300);
      expect(unhandled).toEqual([]);
      expect(writeFailures()).toEqual([{ msg: "effect_route_audit_write_failed", reason: "kill_switch_active", error: expect.stringContaining("pool timeout") }]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("SECFIX4b F-LOW-1: en revisjon som lykkes innen fristen er uendret", () => {
  it("rask revisjon: raden skrives (tool.denied/DENY, api_route, metode + sti), avslaget er uendret, og ingen logglinje om tapt frist", async () => {
    const recorder: Recorder = { inserts: [], released: 0 };
    expect(await viaRoute(answersAfter(0, "ok", recorder))).toEqual(REFUSED);
    expect(recorder.inserts).toHaveLength(1);
    expect(recorder.inserts[0]?.params).toEqual(expect.arrayContaining(["t-1", "p-1", "tool.denied", "DENY", "kill_switch_active", "api_route", "POST /vision/capture/request"]));
    expect(missed()).toEqual([]);
    expect(errorEntries()).toEqual([]);
  });

  it("en revisjon som er litt treg, men innenfor fristen, blir ventet på: raden er skrevet når avslaget kommer", async () => {
    const recorder: Recorder = { inserts: [], released: 0 };
    expect(await within(1000, viaRoute(answersAfter(60, "ok", recorder), 400))).toEqual(REFUSED);
    expect(recorder.inserts).toHaveLength(1);
    expect(missed()).toEqual([]);
  });

  it("en rask feil innen fristen gir den vanlige feillinjen og INGEN linje om tapt frist; avslaget er uendret", async () => {
    expect(await viaRoute(answersAfter(0, new Error("connection refused")))).toEqual(REFUSED);
    expect(missed()).toEqual([]);
    expect(writeFailures()).toHaveLength(1);
  });

  it("uten pool eller identitet finnes ingen revisjon å vente på: ingen frist-tidtaker og ingen logglinje", async () => {
    const spy = vi.spyOn(globalThis, "setTimeout");
    try {
      const res = fakeRes();
      registerBrakeRoute(res, "POST", "/vision/capture/request");
      expect(await routeBrake({ killSwitch: BRAKE_ON }, res, IDENTITY)).toEqual(REFUSED); // ingen pool
      const res2 = fakeRes();
      registerBrakeRoute(res2, "POST", "/vision/capture/request");
      expect(await routeBrake({ killSwitch: BRAKE_ON, pool: neverAnswers() }, res2, undefined)).toEqual(REFUSED); // ingen identitet
      const delays = spy.mock.calls.map((call) => call[1]);
      // to frister per forespørsel: kallerens (BRAKE_READ_TIMEOUT_MS) og lesingens levetid (BRAKE_READ_ABORT_MS, samme lengde)
      expect(delays.filter((d) => d === BRAKE_READ_TIMEOUT_MS), "lesefristene, et par per forespørsel").toHaveLength(4);
      expect(delays.filter((d) => d === BRAKE_AUDIT_DEADLINE_MS), "ingen revisjonsfrist uten pool eller identitet").toEqual([]);
      expect(missed()).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("SECFIX4b F-LOW-1: tidtakeren ryddes og holder ikke prosessen i live", () => {
  it("etter en rask revisjon og etter en utløpt frist er det ingen ventende tidtakere", async () => {
    vi.useFakeTimers();
    await viaRoute(answersAfter(0, "ok"), 1000);
    expect(vi.getTimerCount(), "etter rask revisjon").toBe(0);
    await viaRoute(answersAfter(0, new Error("x")), 1000);
    expect(vi.getTimerCount(), "etter rask feil").toBe(0);
    const pending = viaRoute(neverAnswers(), 1000);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount(), "revisjonsfristen venter").toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toEqual(REFUSED);
    expect(vi.getTimerCount(), "etter utløpt frist").toBe(0);
  });

  it("fristen holder ikke prosessen i live (unref): ingen tidtaker som revisjonen oppretter er refet", async () => {
    const spy = vi.spyOn(globalThis, "setTimeout");
    try {
      await viaRoute(answersAfter(0, "ok"), "default");
      const ours = spy.mock.calls.flatMap((call, i) => (call[1] === BRAKE_READ_TIMEOUT_MS || call[1] === BRAKE_AUDIT_DEADLINE_MS ? [spy.mock.results[i]?.value as { hasRef?: () => boolean }] : []));
      expect(ours.length, "lesefristen, lesingens levetid og revisjonsfristen").toBe(3);
      expect(ours.every((t) => typeof t?.hasRef === "function" && t.hasRef() === false)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("standardfristen er 2000 ms, og en ugyldig verdi (NaN, 0, negativ, uendelig) kan aldri skru av fristen: den faller tilbake til 2000 ms", async () => {
    vi.useFakeTimers();
    for (const bad of ["default", Number.NaN, 0, -5, Number.POSITIVE_INFINITY] as const) {
      let settled: unknown;
      const pending = viaRoute(neverAnswers(), bad).then((r) => { settled = r; });
      await vi.advanceTimersByTimeAsync(BRAKE_AUDIT_DEADLINE_MS - 1);
      expect(settled, `${String(bad)}: ikke avgjort før fristen`).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(settled, `${String(bad)}: avslaget ved fristen`).toEqual(REFUSED);
    }
  });
});
