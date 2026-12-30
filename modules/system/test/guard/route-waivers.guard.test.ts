import { describe, expect, it } from "vitest";
import { readCoverage, type CoverageFile } from "../support/route-coverage.ts";
import { deferredSessions, routeWaiverDigestLines, routeWaiverViolations, type RouteWaiverRegister } from "../support/route-waiver-rules.ts";
import { MAX_EXPIRY, digestOf, knownOwnerWps, readConfig, todayUtc } from "../support/waivers.ts";

/**
 * WP-CRIT1 AC5: hver rute er klassifisert av `owner-ui-route-coverage.guard` (den vakten står urørt). Utsatte ruter må dessuten ha en waiver per økt med utløp. Hvert regelbrudd har et rødbevis mot en brutt kopi.
 */
const PINNED = {
  digest: "75ea18c74686140be4c6167a389e554c798476629be5c0a19e26fa10a8a8a895"
};

const coverage = readCoverage();
const register = readConfig<RouteWaiverRegister>("route-waivers.json");
const rules = { today: todayUtc(), maxExpiry: MAX_EXPIRY, owners: knownOwnerWps() };
const violations = (c: CoverageFile = coverage, r: RouteWaiverRegister = register, today: string = rules.today): string[] => routeWaiverViolations(c, r, { ...rules, today });

describe("AC5: utløp for utsatte ruter (ekte kilder)", () => {
  it("ingen brudd: hver økt med utsatte ruter har en gyldig waiver, og ingen waiver er foreldet", () => {
    expect(violations()).toEqual([]);
  });

  it("det finnes utsatte ruter (ingen tom kontroll) og waiverene er pinnet", () => {
    expect([...deferredSessions(coverage).values()].reduce((n, keys) => n + keys.length, 0)).toBeGreaterThan(0);
    expect(digestOf(routeWaiverDigestLines(register))).toBe(PINNED.digest);
  });
});

describe("AC5: rødbevis", () => {
  it("en ny utsatt rute i en økt uten waiver feller, og en utsatt rute uten økt likeså", () => {
    const added: CoverageFile = { ...coverage, routes: [...coverage.routes, { key: "POST /zz/new", category: "deferred", session: "MC99", reason: "testrad for rødbevis" }] };
    expect(violations(added)).toEqual(["session_without_waiver:MC99:1"]);
    const bare: CoverageFile = { ...coverage, routes: [...coverage.routes, { key: "POST /zz/bare", category: "deferred", reason: "testrad for rødbevis" }] };
    expect(violations(bare)).toEqual(["session_without_waiver:(uten økt):1"]);
  });

  it("en utsatt rutefamilie teller også: en ny familie i en økt uten waiver feller", () => {
    const family: CoverageFile = { ...coverage, families: [...coverage.families, { prefix: "/zz/", category: "deferred", session: "MC99", reason: "testrad for rødbevis" }] };
    expect(violations(family)).toEqual(["session_without_waiver:MC99:1"]);
  });

  it("utløpt waiver feller (utløpsdagen er siste gyldige dag)", () => {
    expect(violations(coverage, register, "2027-03-31")).toEqual([]);
    expect(violations(coverage, register, "2027-04-01").filter((v) => v.startsWith("waiver_expired:")).length).toBe(8);
  });

  it("når øktens siste rute kobles, er waiveren foreldet", () => {
    const wired: CoverageFile = { ...coverage, routes: coverage.routes.map((r) => (r.session === "UI1g" ? { ...r, category: "owner_ui" as const, session: undefined } : r)) };
    expect(violations(wired)).toEqual(["route_waiver_stale:UI1g"]);
  });

  it("dobbel økt, feil eier, ukjent eier, kort begrunnelse og horisont feller", () => {
    const patch = (session: string, change: Record<string, string>): RouteWaiverRegister => ({ ...register, waivers: register.waivers.map((w) => (w.session === session ? { ...w, ...change } : w)) });
    expect(violations(coverage, { ...register, waivers: [...register.waivers, register.waivers[0] as RouteWaiverRegister["waivers"][number]] })).toEqual(["waiver_duplicate_session:UI1b"]);
    expect(violations(coverage, patch("UI1b", { owner_wp: "UI1c" }))).toEqual(["waiver_owner_mismatch:UI1b:UI1c"]);
    expect(violations(coverage, patch("UI1b", { owner_wp: "UI1z" }))).toEqual(["waiver_owner_unknown:UI1b:UI1z", "waiver_owner_mismatch:UI1b:UI1z"]);
    expect(violations(coverage, patch("UI1b", { reason: "kort" }))).toEqual(["waiver_reason_short:UI1b"]);
    expect(violations(coverage, patch("UI1b", { expires: "2028-01-01" }))).toEqual(["waiver_horizon:UI1b:2028-01-01"]);
    expect(digestOf(routeWaiverDigestLines(patch("UI1b", { expires: "2027-12-31" })))).not.toBe(PINNED.digest);
  });
});
