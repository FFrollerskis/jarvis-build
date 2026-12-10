import { describe, expect, it } from "vitest";
import { SecurityFloodConfigError, resolveSecurityFloodConfig } from "../src/security-events/flood.ts";
import { securityRateLimitKey } from "../src/security-events/rate-limit.ts";
import { SECURITY_RULE_MAX_EVENTS } from "../src/security-events/rules.ts";

/**
 * WP-MC13a fiks-runde 1: grensetester funnet av mutantkjøringen (ingen database). Hver grense testes for seg: forholdskontrollen mellom handlingstak og tenanttak maskerer ellers en for vid øvre/nedre grense
 * (en for lav tenanttak-grense gir uansett feil fordi standard handlingstak er høyere, og en for høy handlingstak-grense likedan mot standard tenanttak).
 */
function outcome(config: unknown): string {
  try {
    resolveSecurityFloodConfig(config);
    return "ok";
  } catch (err) {
    if (!(err instanceof SecurityFloodConfigError)) throw err;
    return err.field === undefined ? err.code : `${err.code}:${err.field}`;
  }
}

const FLOOD_CASES: Array<[string, unknown, string]> = [
  ["window_ms: nedre grense minus 1", { window_ms: 59_999 }, "out_of_range:window_ms"],
  ["window_ms: nedre grense", { window_ms: 60_000 }, "ok"],
  ["window_ms: øvre grense", { window_ms: 86_400_000 }, "ok"],
  ["window_ms: øvre grense pluss 1", { window_ms: 86_400_001 }, "out_of_range:window_ms"],
  ["per_action_cap: nedre grense minus 1", { per_action_cap: 9 }, "out_of_range:per_action_cap"],
  ["per_action_cap: nedre grense", { per_action_cap: 10 }, "ok"],
  ["per_action_cap: øvre grense (med tenanttak som tillater den)", { per_action_cap: 5_000, tenant_cap: 20_000 }, "ok"],
  ["per_action_cap: øvre grense pluss 1 (med tenanttak som tillater den)", { per_action_cap: 5_001, tenant_cap: 20_000 }, "out_of_range:per_action_cap"],
  ["tenant_cap: nedre grense minus 1 (med et handlingstak som passer)", { per_action_cap: 10, tenant_cap: 19 }, "out_of_range:tenant_cap"],
  ["tenant_cap: nedre grense", { per_action_cap: 10, tenant_cap: 20 }, "ok"],
  ["tenant_cap: øvre grense", { tenant_cap: 20_000 }, "ok"],
  ["tenant_cap: øvre grense pluss 1", { tenant_cap: 20_001 }, "out_of_range:tenant_cap"],
  ["critical_reserve: nedre grense minus 1", { critical_reserve: -1 }, "out_of_range:critical_reserve"],
  ["critical_reserve: nedre grense", { critical_reserve: 0 }, "ok"],
  ["critical_reserve: øvre grense", { critical_reserve: 5_000 }, "ok"],
  ["critical_reserve: øvre grense pluss 1", { critical_reserve: 5_001 }, "out_of_range:critical_reserve"],
  ["high_reserve: nedre grense minus 1", { high_reserve: -1 }, "out_of_range:high_reserve"],
  ["high_reserve: nedre grense", { high_reserve: 0 }, "ok"],
  ["high_reserve: øvre grense", { high_reserve: 5_000 }, "ok"],
  ["high_reserve: øvre grense pluss 1", { high_reserve: 5_001 }, "out_of_range:high_reserve"],
  ["handlingstaket over tenanttaket", { per_action_cap: 21, tenant_cap: 20 }, "per_action_cap_above_tenant_cap"],
  ["handlingstaket lik tenanttaket", { per_action_cap: 20, tenant_cap: 20 }, "ok"]
];

describe("flomkonfigurasjon: hver grense for seg, med feilkode og felt", () => {
  it.each(FLOOD_CASES)("%s", (_name, config, expected) => {
    expect(outcome(config)).toBe(expected);
  });
});

describe("rate-limit-nøkkel: delene kan ikke flyte sammen (B L07)", () => {
  it("skilletegnet inni en del flytter ikke grensen mellom delene, og tomme/enkle deler er forskjellige", () => {
    expect(securityRateLimitKey("a|b", "c")).not.toBe(securityRateLimitKey("a", "b|c"));
    expect(securityRateLimitKey("a|", "b")).not.toBe(securityRateLimitKey("a", "|b"));
    expect(securityRateLimitKey("", "a")).not.toBe(securityRateLimitKey("a"));
    expect(securityRateLimitKey("1:a")).not.toBe(securityRateLimitKey("1", "a"));
    expect(securityRateLimitKey("a", "b")).toBe(securityRateLimitKey("a", "b"));
  });
});

describe("regelmotoren: taket på hendelser (B R34)", () => {
  it("taket er 5000 (verdien er dokumentert; en høyere verdi gjør minne og tid ubegrenset)", () => {
    expect(SECURITY_RULE_MAX_EVENTS).toBe(5_000);
  });
});
