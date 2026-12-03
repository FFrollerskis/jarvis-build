import { describe, expect, it } from "vitest";
import { SECURITY_RISK_LEVELS, type SecurityRisk } from "@jarvis/contracts";
import {
  DEFAULT_SECURITY_FLOOD_CONFIG, SecurityFloodConfigError, decideSecurityFlood, resolveSecurityFloodConfig, securityFloodHardCap, securityFloodMarkerId, type SecurityFloodConfig
} from "../src/security-events/flood.ts";

/**
 * WP-MC13a K5: de rene flomreglene (ingen database). Grenseverdier (tak-1/tak/tak+1), reserven for kritiske hendelser, konfigurasjonens grenser og at flom-hendelsens id er deterministisk og tenant-/vindusbundet.
 */
const CFG: SecurityFloodConfig = { window_ms: 3_600_000, per_action_cap: 10, tenant_cap: 20, critical_reserve: 5 };
const recent = (n: number, action = "org.switch"): string[] => Array.from({ length: n }, () => action);
const mixed = (counts: Record<string, number>): string[] => Object.entries(counts).flatMap(([a, n]) => recent(n, a));

describe("standarder og konfigurasjon", () => {
  it("standardene er dokumentert: 1 time, 200 per handling, 1000 per tenant, 200 reserve", () => {
    expect(DEFAULT_SECURITY_FLOOD_CONFIG).toEqual({ window_ms: 3_600_000, per_action_cap: 200, tenant_cap: 1_000, critical_reserve: 200 });
    expect(Object.isFrozen(DEFAULT_SECURITY_FLOOD_CONFIG)).toBe(true);
    expect(resolveSecurityFloodConfig(undefined)).toEqual(DEFAULT_SECURITY_FLOOD_CONFIG);
    expect(resolveSecurityFloodConfig({})).toEqual(DEFAULT_SECURITY_FLOOD_CONFIG);
    expect(securityFloodHardCap(DEFAULT_SECURITY_FLOOD_CONFIG)).toBe(1_200);
    expect(securityFloodHardCap(CFG)).toBe(25);
  });

  it("gyldige overstyringer brukes; resultatet er en kopi (standarden kan ikke endres gjennom den)", () => {
    const cfg = resolveSecurityFloodConfig({ per_action_cap: 50, tenant_cap: 400, critical_reserve: 0, window_ms: 120_000 });
    expect(cfg).toEqual({ window_ms: 120_000, per_action_cap: 50, tenant_cap: 400, critical_reserve: 0 });
    (cfg as { per_action_cap: number }).per_action_cap = 1;
    expect(DEFAULT_SECURITY_FLOOD_CONFIG.per_action_cap).toBe(200);
  });

  it("ugyldige verdier avvises: utenfor intervall, ikke-heltall, ukjent nøkkel, handlingstak over tenanttak, ikke-objekt", () => {
    const bad: unknown[] = [
      { window_ms: 59_999 }, { window_ms: 86_400_001 }, { window_ms: 1.5 }, { window_ms: "3600000" }, { window_ms: Number.NaN }, { window_ms: Infinity },
      { per_action_cap: 9 }, { per_action_cap: 5_001 }, { tenant_cap: 19 }, { tenant_cap: 20_001 }, { critical_reserve: -1 }, { critical_reserve: 5_001 },
      { per_action_cap: 300, tenant_cap: 200 }, { enabled: false }, { cap: 5 }, [], "x", 5, null
    ];
    for (const c of bad) expect(() => resolveSecurityFloodConfig(c), JSON.stringify(c)).toThrow(SecurityFloodConfigError);
    expect(() => resolveSecurityFloodConfig({ per_action_cap: 20, tenant_cap: 20 })).not.toThrow(); // lik er lov
    expect(() => resolveSecurityFloodConfig({ critical_reserve: 0 })).not.toThrow();
  });

  it("feilen har en kode og feltnavn, aldri verdien", () => {
    try {
      resolveSecurityFloodConfig({ per_action_cap: 99_999 });
      throw new Error("skulle kastet");
    } catch (err) {
      expect((err as SecurityFloodConfigError).code).toBe("out_of_range");
      expect((err as SecurityFloodConfigError).field).toBe("per_action_cap");
      expect((err as Error).message).toBe("security_flood_config_invalid:out_of_range:per_action_cap");
      expect((err as Error).message).not.toContain("99999");
    }
  });
});

describe("decideSecurityFlood: tak-1 / tak / tak+1 og reserven", () => {
  it("handlingstaket: 9 slipper inn (tak-1), 10 stopper (tak), 11 stopper (tak+1) - med årsak action_cap", () => {
    expect(decideSecurityFlood(CFG, recent(9), { action: "org.switch", risk: "low" })).toEqual({ admit: true });
    expect(decideSecurityFlood(CFG, recent(10), { action: "org.switch", risk: "low" })).toEqual({ admit: false, reason: "action_cap" });
    expect(decideSecurityFlood(CFG, recent(11), { action: "org.switch", risk: "low" })).toEqual({ admit: false, reason: "action_cap" });
  });

  it("handlingstaket er per handling: en annen handling slippes inn selv om en tredje er full", () => {
    expect(decideSecurityFlood(CFG, recent(10), { action: "auth.login_failed", risk: "low" })).toEqual({ admit: true });
  });

  it("tenanttaket: 19 slipper inn (tak-1), 20 stopper (tak), 21 stopper - med årsak tenant_cap (selv om handlingen har plass)", () => {
    const base = (n: number): string[] => mixed({ "org.switch": Math.min(n, 5), "auth.login_failed": Math.min(Math.max(n - 5, 0), 5), "device.revoke": Math.min(Math.max(n - 10, 0), 5), "class_d.deny": Math.max(n - 15, 0) });
    expect(base(19)).toHaveLength(19);
    expect(decideSecurityFlood(CFG, base(19), { action: "finance.threshold", risk: "medium" })).toEqual({ admit: true });
    expect(decideSecurityFlood(CFG, base(20), { action: "finance.threshold", risk: "medium" })).toEqual({ admit: false, reason: "tenant_cap" });
    expect(decideSecurityFlood(CFG, base(21), { action: "finance.threshold", risk: "high" })).toEqual({ admit: false, reason: "tenant_cap" });
  });

  it("tenanttaket vinner over handlingstaket når begge er nådd (årsaken er tenant_cap)", () => {
    expect(decideSecurityFlood(CFG, recent(20), { action: "org.switch", risk: "low" })).toEqual({ admit: false, reason: "tenant_cap" });
  });

  it("kritisk: slipper inn forbi handlings- og tenanttaket, helt til det harde taket (24 inn, 25 ut, 26 ut) - årsak hard_cap", () => {
    expect(decideSecurityFlood(CFG, recent(10), { action: "org.switch", risk: "critical" })).toEqual({ admit: true }); // handlingstaket ignoreres
    expect(decideSecurityFlood(CFG, recent(20), { action: "recovery.request", risk: "critical" })).toEqual({ admit: true }); // tenanttaket ignoreres
    expect(decideSecurityFlood(CFG, recent(24), { action: "recovery.request", risk: "critical" })).toEqual({ admit: true });
    expect(decideSecurityFlood(CFG, recent(25), { action: "recovery.request", risk: "critical" })).toEqual({ admit: false, reason: "hard_cap" });
    expect(decideSecurityFlood(CFG, recent(26), { action: "recovery.request", risk: "critical" })).toEqual({ admit: false, reason: "hard_cap" });
  });

  it("kun `critical` får reserven: low, medium og high stopper ved tenanttaket", () => {
    for (const risk of SECURITY_RISK_LEVELS) {
      const expected = risk === "critical" ? { admit: true } : { admit: false, reason: "tenant_cap" };
      expect(decideSecurityFlood(CFG, recent(20, "a.b"), { action: "recovery.request", risk }), risk).toEqual(expected);
    }
  });

  it("uten reserve (0) er det harde taket lik tenanttaket, også for kritiske", () => {
    const cfg = resolveSecurityFloodConfig({ ...CFG, critical_reserve: 0 });
    expect(decideSecurityFlood(cfg, recent(19, "a.b"), { action: "x.y", risk: "critical" })).toEqual({ admit: true });
    expect(decideSecurityFlood(cfg, recent(20, "a.b"), { action: "x.y", risk: "critical" })).toEqual({ admit: false, reason: "hard_cap" });
  });

  it("tom historikk slipper alt inn; ingen risiko er stengt ute når det er plass", () => {
    for (const risk of SECURITY_RISK_LEVELS as readonly SecurityRisk[]) expect(decideSecurityFlood(CFG, [], { action: "org.switch", risk }), risk).toEqual({ admit: true });
  });
});

describe("securityFloodMarkerId: deterministisk, tenant-, scope- og vindusbundet UUID", () => {
  it("samme (tenant, scope, vindu) gir samme id; en annen tenant, et annet scope eller et annet vindu gir en annen", () => {
    const a = securityFloodMarkerId("t-a", 100, "org");
    expect(securityFloodMarkerId("t-a", 100, "org")).toBe(a);
    expect(securityFloodMarkerId("t-b", 100, "org")).not.toBe(a);
    expect(securityFloodMarkerId("t-a", 101, "org")).not.toBe(a);
    expect(securityFloodMarkerId("t-a", 99, "org")).not.toBe(a);
    expect(securityFloodMarkerId("t-a:", 100, "org")).not.toBe(securityFloodMarkerId("t-a", 100, "org"));
    // organisasjonens egne hendelser og plattformhendelser i systemtenanten har hver sin markør
    expect(securityFloodMarkerId("t-a", 100, "platform")).not.toBe(a);
  });

  it("formen er en liten-bokstav UUID (passer kontrakten og databasens CHECK)", () => {
    for (const [t, w] of [["t-a", 0], ["t-a", 491_000], ["tenant.with:chars_1", 7], ["x".repeat(100), 1]] as const) {
      expect(securityFloodMarkerId(t, w, "org")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(securityFloodMarkerId(t, w, "platform")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
    }
  });

  it("id-en avslører ikke tenanten (en hash) og kolliderer ikke på tvers av 1000 vinduer", () => {
    const ids = new Set(Array.from({ length: 1000 }, (_, i) => securityFloodMarkerId("t-a", i, "org")));
    expect(ids.size).toBe(1000);
    expect([...ids].some((id) => id.includes("t-a"))).toBe(false);
  });
});
