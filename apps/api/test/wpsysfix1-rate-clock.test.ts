import { afterEach, describe, expect, it, vi } from "vitest";
import { RateLimiter } from "../src/http-guard.ts";
import { createDavRateLimit } from "../src/personal-dav.ts";

/**
 * WP-SYSFIX1: rategrensene måles med en monoton klokke. Et hopp i veggklokken (NTP-justering, manuell retting, omstart av klokketjenesten) skal verken gi vedvarende 429 eller slippe gjennom mer enn grensen.
 */
const who = { tenant_id: "t-a", person_id: "p-a", device_id: "d-a" };
const clockAt = (start = 5_000_000) => { let t = start; return { now: () => t, jump: (ms: number) => { t += ms; } }; };

afterEach(() => vi.restoreAllMocks());

describe("RateLimiter: klokke bakover gir ikke vedvarende 429", () => {
  it("injisert klokke: et hopp en time bakover holder sperren i høyst ett vindu, og tellingen beholdes (ikke en gratis ny kvote)", () => {
    const clock = clockAt();
    const limiter = new RateLimiter(2, 60_000, clock.now);
    expect([limiter.take("a"), limiter.take("a"), limiter.take("a")]).toEqual([true, true, false]);
    clock.jump(-3_600_000);
    expect(limiter.take("a")).toBe(false); // ingen ny kvote bare fordi klokken hoppet
    expect(limiter.retryAfterSeconds("a")).toBeLessThanOrEqual(60);
    clock.jump(60_000);
    expect(limiter.take("a")).toBe(true);
  });

  it("injisert klokke: full nøkkeltabell låses heller ikke ute i mer enn ett vindu etter et hopp bakover", () => {
    const clock = clockAt();
    const limiter = new RateLimiter(1, 60_000, clock.now, 2);
    expect([limiter.take("a"), limiter.take("b"), limiter.take("c")]).toEqual([true, true, false]); // tabellen er full
    clock.jump(-3_600_000);
    expect(limiter.take("c")).toBe(false); // hoppet gir ikke plass av seg selv
    clock.jump(60_000);
    expect(limiter.take("c")).toBe(true); // gamle nøkler utløper etter ett vindu målt fra den nye tiden
  });

  it("standardklokken er ikke veggklokken: et stort hopp i Date.now verken åpner eller stenger vinduet", () => {
    let wall = 1_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => wall);
    const limiter = new RateLimiter(1, 60_000);
    expect(limiter.take("a")).toBe(true);
    wall += 24 * 3_600_000;
    expect(limiter.take("a")).toBe(false);
    wall -= 48 * 3_600_000;
    expect(limiter.take("a")).toBe(false);
    expect(limiter.retryAfterSeconds("a")).toBeLessThanOrEqual(60);
  });
});

describe("createDavRateLimit: klokke bakover gir ikke vedvarende avslag", () => {
  const fill = (limit: ReturnType<typeof createDavRateLimit>, n: number) => Array.from({ length: n }, () => limit.check(who, false).ok);

  it("injisert klokke: etter et hopp en time bakover er sperren borte etter høyst ett vindu, uten ny kvote i mellomtiden", () => {
    const clock = clockAt();
    const limit = createDavRateLimit({ perDevicePerMinute: 3 }, clock.now);
    expect(fill(limit, 4)).toEqual([true, true, true, false]);
    clock.jump(-3_600_000);
    const denied = limit.check(who, false);
    expect(denied.ok).toBe(false);
    expect((denied as { retry_after_seconds: number }).retry_after_seconds).toBeLessThanOrEqual(60);
    clock.jump(60_000);
    expect(limit.check(who, false).ok).toBe(true);
  });

  it("standardklokken er ikke veggklokken: et hopp fram i Date.now frigjør ikke kvoten", () => {
    let wall = 1_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => wall);
    const limit = createDavRateLimit({ perDevicePerMinute: 1 });
    expect(fill(limit, 2)).toEqual([true, false]);
    wall += 24 * 3_600_000;
    expect(limit.check(who, false).ok).toBe(false);
  });
});
