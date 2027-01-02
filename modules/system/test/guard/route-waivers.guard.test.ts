import { describe, expect, it } from "vitest";
import { readCoverage, type CoverageFile, type CoverageRow } from "../support/route-coverage.ts";
import { deferredDigestLines, routeWaiverDigestLines, routeWaiverViolations, type RouteWaiver, type RouteWaiverRegister } from "../support/route-waiver-rules.ts";
import { MAX_EXPIRY, digestOf, knownOwnerWps, readConfig, todayUtc, type WaiverRules } from "../support/waivers.ts";
import { SYNTHETIC_RULES, syntheticWaiver } from "../support/synthetic.ts";

/**
 * WP-CRIT1 AC5: hver rute er klassifisert av `owner-ui-route-coverage.guard` (den vakten står urørt). Utsatte ruter må dessuten ha en waiver per økt med utløp, og hvilken økt hver rute hører til er pinnet.
 * Hvert regelbrudd har et rødbevis mot SYNTETISK dekning, egne økter og egen dato.
 */
const PINNED = {
  digest: "0c1841cc81cd812579e6ff31d541002c1f3107019d40fce345ef766a401a370e",
  // WP-JX6a: de to identitetsprofil-rutene og WP-JX7a: de to kunnskapshull-rutene (alle UNASSIGNED, ingen skjermflate ennå): 80 -> 84.
  // WP-MCE1: POST /empire/tier og /empire/tier/change (UNASSIGNED; flettet inn etter de over): 84 -> 86.
  // WP-CI1b: de to erfaringsregister-rutene har fått en flate (owner_ui): 86 -> 84.
  deferred: 84,
  deferredDigest: "ffda91f4e021e85a4a99ef894ea33e116a43b5fc04de29fa4fcad3f45748eb43"
};

const register = readConfig<RouteWaiverRegister>("route-waivers.json");

describe("AC5: utløp for utsatte ruter (ekte kilder)", () => {
  it("ingen brudd: hver økt med utsatte ruter har en gyldig waiver, og ingen waiver er foreldet", () => {
    expect(routeWaiverViolations(readCoverage(), register, { today: todayUtc(), maxExpiry: MAX_EXPIRY, owners: knownOwnerWps() })).toEqual([]);
  });

  it("dekningen er lest (ingen tom kontroll), og waiverene og hver utsatt rutes økt er pinnet", () => {
    const coverage = readCoverage();
    expect(coverage.routes.length).toBeGreaterThan(50);
    expect(digestOf(routeWaiverDigestLines(register))).toBe(PINNED.digest);
    expect(deferredDigestLines(coverage).length).toBe(PINNED.deferred);
    expect(digestOf(deferredDigestLines(coverage))).toBe(PINNED.deferredDigest);
  });
});

const RULES: WaiverRules = { ...SYNTHETIC_RULES, owners: new Set(["ZZ1", "ZZ2", "ZZ3", "UNASSIGNED"]) };
const deferred = (key: string, session?: string): CoverageRow => ({ key, category: "deferred", session, reason: "syntetisk utsatt rute" });
const COVERAGE: CoverageFile = {
  schema_version: "1.0.0",
  routes: [deferred("POST /zz/a", "ZZ1"), deferred("POST /zz/b", "ZZ1"), { key: "GET /zz/dev", category: "dev", reason: "syntetisk utviklerrute" }],
  families: [{ prefix: "/zz/dav/", category: "deferred", session: "ZZ2", reason: "syntetisk familie" }]
};
const waive = (session: string, change: Partial<RouteWaiver> = {}): RouteWaiver => ({ session, ...syntheticWaiver({ owner_wp: session }), ...change });
const rows = (...waivers: RouteWaiver[]): RouteWaiverRegister => ({ schema_version: "1.0.0", waivers });
const BOTH = rows(waive("ZZ1"), waive("ZZ2"));
const violations = (coverage: CoverageFile = COVERAGE, waivers: RouteWaiverRegister = BOTH): string[] => routeWaiverViolations(coverage, waivers, RULES);
const withRoutes = (...routes: CoverageRow[]): CoverageFile => ({ ...COVERAGE, routes: [...COVERAGE.routes, ...routes] });

describe("AC5: rødbevis", () => {
  it("det syntetiske grunnlaget er grønt; en utsatt rute i en økt uten waiver feller, og en utsatt rute uten økt likeså", () => {
    expect(violations()).toEqual([]);
    expect(violations(withRoutes(deferred("POST /zz/new", "ZZ3")))).toEqual(["session_without_waiver:ZZ3:1"]);
    expect(violations(withRoutes(deferred("POST /zz/bare")))).toEqual(["session_without_waiver:(uten økt):1"]);
  });

  it("en utsatt rutefamilie teller også", () => {
    expect(violations(COVERAGE, rows(waive("ZZ1")))).toEqual(["session_without_waiver:ZZ2:1"]);
  });

  it("utløpt waiver feller (utløpsdagen er siste gyldige dag)", () => {
    expect(violations(COVERAGE, rows(waive("ZZ1", { expires: "2026-06-15" }), waive("ZZ2")))).toEqual([]);
    expect(violations(COVERAGE, rows(waive("ZZ1", { expires: "2026-06-14" }), waive("ZZ2")))).toEqual(["waiver_expired:ZZ1:2026-06-14"]);
  });

  it("når øktens siste rute kobles, er waiveren foreldet", () => {
    const wired: CoverageFile = { ...COVERAGE, routes: COVERAGE.routes.map((r) => (r.session === "ZZ1" ? { ...r, category: "owner_ui" as const, session: undefined } : r)) };
    expect(violations(wired)).toEqual(["route_waiver_stale:ZZ1"]);
  });

  it("dobbel økt, feil eier, ukjent eier, kort begrunnelse, horisont og skjema feller", () => {
    expect(violations(COVERAGE, rows(waive("ZZ1"), waive("ZZ1"), waive("ZZ2")))).toEqual(["waiver_duplicate_session:ZZ1"]);
    expect(violations(COVERAGE, rows(waive("ZZ1", { owner_wp: "ZZ2" }), waive("ZZ2")))).toEqual(["waiver_owner_mismatch:ZZ1:ZZ2"]);
    expect(violations(COVERAGE, rows(waive("ZZ1", { owner_wp: "ZZ9" }), waive("ZZ2")))).toEqual(["waiver_owner_unknown:ZZ1:ZZ9", "waiver_owner_mismatch:ZZ1:ZZ9"]);
    expect(violations(COVERAGE, rows(waive("ZZ1", { reason: "kort" }), waive("ZZ2")))).toEqual(["waiver_reason_short:ZZ1"]);
    expect(violations(COVERAGE, rows(waive("ZZ1", { expires: "2028-01-01" }), waive("ZZ2")))).toEqual(["waiver_horizon:ZZ1:2028-01-01"]);
    expect(violations(COVERAGE, { ...BOTH, schema_version: "9" })).toEqual(["schema_version:9"]);
  });

  it("pinnen biter: å flytte en rute til en annen økt, omklassifisere den eller bytte den ut gir et annet fingeravtrykk selv om waiverne er uendret", () => {
    const base = digestOf(deferredDigestLines(COVERAGE));
    const moved: CoverageFile = { ...COVERAGE, routes: COVERAGE.routes.map((r) => (r.key === "POST /zz/b" ? { ...r, session: "ZZ2" } : r)) };
    const dev: CoverageFile = { ...COVERAGE, routes: COVERAGE.routes.map((r) => (r.key === "POST /zz/b" ? { key: r.key, category: "dev" as const, reason: r.reason } : r)) };
    const swapped: CoverageFile = { ...dev, routes: [...dev.routes, deferred("POST /zz/new", "ZZ1")] };
    const family: CoverageFile = { ...COVERAGE, families: [{ ...(COVERAGE.families[0] as CoverageFile["families"][number]), session: "ZZ1" }] };
    for (const [name, coverage] of [["flyttet", moved], ["omklassifisert", dev], ["byttet", swapped], ["familie flyttet", family]] as const) expect(digestOf(deferredDigestLines(coverage)), name).not.toBe(base);
    // Flytting mellom to økter som begge har waiver er ellers usynlig.
    expect(violations(moved)).toEqual([]);
    expect(digestOf(routeWaiverDigestLines(rows(waive("ZZ1", { expires: "2027-01-01" }))))).not.toBe(digestOf(routeWaiverDigestLines(rows(waive("ZZ1")))));
  });
});
