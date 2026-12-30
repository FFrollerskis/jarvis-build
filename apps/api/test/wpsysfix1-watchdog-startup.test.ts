import { afterEach, describe, expect, it, vi } from "vitest";
import { KillSwitch } from "@jarvis/policy";
import { MemoryAlertSink, Watchdog, type HealthCheck } from "@jarvis/watchdog";
import type { PingFn } from "../src/heartbeat-sender.ts";
import { WATCHDOG_HEARTBEAT_URL_ENV, startWatchdogHeartbeat, watchdogTickMaxAgeMs } from "../src/watchdog-heartbeat.ts";

/**
 * WP-SYSFIX1: hjerteslagets første sjekk (15 s) går før vakthundens første tikk (60 s). Før det første tikket finnes ingenting å bevise, så stillheten i oppstartsvinduet telles og logges ikke som feil.
 * Vakthunden svekkes ikke: uten et fullført tikk pinges det ALDRI, og uteblir tikket lenger enn grensen en hengt vakthund får, logges det som før.
 */
const ENV = { [WATCHDOG_HEARTBEAT_URL_ENV]: "https://hc-ping.example/not-real-not-real-not-real" };
const FAILED = "watchdog_heartbeat_selfcheck_failed";
const stops: Array<() => void> = [];
afterEach(() => { for (const stop of stops.splice(0)) stop(); vi.useRealTimers(); });

function setup(age: () => number | null, clock: () => number, dbPing: () => Promise<unknown> = async () => undefined) {
  const sent: string[] = [];
  const events: Array<Record<string, unknown>> = [];
  const send: PingFn = async (url) => { sent.push(url); return { ok: true, status: 200, reason: null }; };
  const heartbeat = startWatchdogHeartbeat({
    env: ENV, watchdog: { lastCompletedTickAgeMs: age }, watchdogIntervalMs: 60_000, dbPing, send, log: (e) => events.push(e), now: clock
  })!;
  stops.push(() => heartbeat.stop());
  return { heartbeat, sent, failures: () => events.filter((e) => e["msg"] === FAILED) };
}

describe("oppstartsvinduet før vakthundens første tikk", () => {
  it("ingen ping og ingen feillinje så lenge vinduet varer", async () => {
    const clock = { t: 1_000 };
    const s = setup(() => null, () => clock.t);
    for (const after of [15_000, 60_000, 120_000, watchdogTickMaxAgeMs(60_000) - 1]) {
      clock.t = 1_000 + after;
      expect(await s.heartbeat.tick(), `etter ${after} ms`).toBe("silent");
    }
    expect(s.sent).toEqual([]);
    expect(s.failures()).toEqual([]);
    expect(s.heartbeat.status().silent_ticks).toBe(0);
  });

  it("uteblir tikket helt: feillinjen kommer når vinduet er ute (nøyaktig grensen teller), og det pinges aldri", async () => {
    const clock = { t: 1_000 };
    const s = setup(() => null, () => clock.t);
    clock.t = 1_000 + watchdogTickMaxAgeMs(60_000);
    expect(await s.heartbeat.tick()).toBe("silent");
    expect(s.failures()).toEqual([expect.objectContaining({ silent_ticks: 1 })]);
    expect(s.sent).toEqual([]);
  });

  it("etter første fullførte tikk gjelder vinduet ikke lenger: en feil logges straks", async () => {
    const clock = { t: 1_000 };
    const s = setup(() => 1_000, () => clock.t, () => Promise.reject(new Error("database borte")));
    clock.t += 30_000;
    expect(await s.heartbeat.tick()).toBe("silent");
    expect(s.failures()).toHaveLength(1);
  });

  it("en leser som kaster regnes aldri som ventet stillhet", async () => {
    const s = setup(() => { throw new Error("boom"); }, () => 1_000);
    expect(await s.heartbeat.tick()).toBe("silent");
    expect(s.failures()).toHaveLength(1);
  });
});

describe("workerens oppstartsrekkefølge med en ekte vakthund", () => {
  /** Som worker-main: tikk-intervallet settes opp FØR hjerteslaget startes. */
  async function boot(check: HealthCheck, runForMs: number) {
    vi.useFakeTimers();
    const clock = () => Date.now();
    const watchdog = new Watchdog(new MemoryAlertSink(), new KillSwitch(), 3_600_000, 0, clock, clock);
    watchdog.register(check);
    const interval = setInterval(() => void watchdog.tick(), 60_000);
    stops.push(() => clearInterval(interval));
    const s = setup(() => watchdog.lastCompletedTickAgeMs(), clock);
    await vi.advanceTimersByTimeAsync(runForMs);
    return s;
  }

  it("frisk vakthund: ingen feillinje ved oppstart, og pingen går innen to intervaller", async () => {
    const s = await boot({ name: "frisk", runbook: "r", run: async () => ({ ok: true, severity: "info", message: "" }) }, 125_000);
    expect(s.failures()).toEqual([]);
    expect(s.sent.length).toBeGreaterThan(0);
  });

  it("hengt første tikk: aldri ping, og feillinjen kommer etter grensen", async () => {
    const s = await boot({ name: "henger", runbook: "r", run: () => new Promise(() => undefined) }, watchdogTickMaxAgeMs(60_000) + 1_000);
    expect(s.sent).toEqual([]);
    expect(s.failures().length).toBeGreaterThan(0);
  });
});
