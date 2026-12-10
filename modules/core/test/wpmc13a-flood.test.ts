import { describe, expect, it } from "vitest";
import { SECURITY_RISK_LEVELS, type SecurityRisk } from "@jarvis/contracts";
import {
  DEFAULT_SECURITY_FLOOD_CONFIG, SecurityFloodConfigError, decideSecurityFlood, resolveSecurityFloodConfig, securityFloodHardCap, securityFloodHighCap, securityFloodMarkerId, type SecurityFloodConfig
} from "../src/security-events/flood.ts";

/**
 * WP-MC13a K5: de rene flomreglene (ingen database). Grenseverdier (tak-1/tak/tak+1), reservene (NF-5: én per nivå, høy og kritisk), konfigurasjonens grenser og at flom-hendelsens id er deterministisk og tenant-/vindusbundet.
 */
const CFG: SecurityFloodConfig = { window_ms: 3_600_000, per_action_cap: 10, tenant_cap: 20, high_reserve: 3, critical_reserve: 5 };
const recent = (n: number, action = "org.switch"): string[] => Array.from({ length: n }, () => action);
const mixed = (counts: Record<string, number>): string[] => Object.entries(counts).flatMap(([a, n]) => recent(n, a));

describe("standarder og konfigurasjon", () => {
  it("standardene er dokumentert: 1 time, 200 per handling, 1000 per tenant, 100 høy-reserve og 200 kritisk reserve (hardt tak 1300)", () => {
    expect(DEFAULT_SECURITY_FLOOD_CONFIG).toEqual({ window_ms: 3_600_000, per_action_cap: 200, tenant_cap: 1_000, high_reserve: 100, critical_reserve: 200 });
    expect(Object.isFrozen(DEFAULT_SECURITY_FLOOD_CONFIG)).toBe(true);
    expect(resolveSecurityFloodConfig(undefined)).toEqual(DEFAULT_SECURITY_FLOOD_CONFIG);
    expect(resolveSecurityFloodConfig({})).toEqual(DEFAULT_SECURITY_FLOOD_CONFIG);
    expect(securityFloodHardCap(DEFAULT_SECURITY_FLOOD_CONFIG)).toBe(1_300);
    expect(securityFloodHighCap(DEFAULT_SECURITY_FLOOD_CONFIG)).toBe(1_100);
    expect(securityFloodHardCap(CFG)).toBe(28);
    expect(securityFloodHighCap(CFG)).toBe(23);
  });

  it("gyldige overstyringer brukes; resultatet er en kopi (standarden kan ikke endres gjennom den)", () => {
    const cfg = resolveSecurityFloodConfig({ per_action_cap: 50, tenant_cap: 400, critical_reserve: 0, window_ms: 120_000 });
    expect(cfg).toEqual({ window_ms: 120_000, per_action_cap: 50, tenant_cap: 400, high_reserve: 100, critical_reserve: 0 });
    expect(resolveSecurityFloodConfig({ high_reserve: 7 })).toEqual({ ...DEFAULT_SECURITY_FLOOD_CONFIG, high_reserve: 7 });
    (cfg as { per_action_cap: number }).per_action_cap = 1;
    expect(DEFAULT_SECURITY_FLOOD_CONFIG.per_action_cap).toBe(200);
  });

  it("ugyldige verdier avvises: utenfor intervall, ikke-heltall, ukjent nøkkel, handlingstak over tenanttak, ikke-objekt", () => {
    const bad: unknown[] = [
      { window_ms: 59_999 }, { window_ms: 86_400_001 }, { window_ms: 1.5 }, { window_ms: "3600000" }, { window_ms: Number.NaN }, { window_ms: Infinity },
      { per_action_cap: 9 }, { per_action_cap: 5_001 }, { tenant_cap: 19 }, { tenant_cap: 20_001 }, { critical_reserve: -1 }, { critical_reserve: 5_001 }, { high_reserve: -1 }, { high_reserve: 5_001 }, { high_reserve: 1.5 }, { high_reserve: "3" },
      { per_action_cap: 300, tenant_cap: 200 }, { enabled: false }, { cap: 5 }, [], "x", 5, null
    ];
    for (const c of bad) expect(() => resolveSecurityFloodConfig(c), JSON.stringify(c)).toThrow(SecurityFloodConfigError);
    expect(() => resolveSecurityFloodConfig({ per_action_cap: 20, tenant_cap: 20 })).not.toThrow(); // lik er lov
    expect(() => resolveSecurityFloodConfig({ critical_reserve: 0 })).not.toThrow();
    expect(() => resolveSecurityFloodConfig({ high_reserve: 0 })).not.toThrow();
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
    expect(decideSecurityFlood(CFG, base(21), { action: "finance.threshold", risk: "medium" })).toEqual({ admit: false, reason: "tenant_cap" });
  });

  it("tenanttaket vinner over handlingstaket når begge er nådd (årsaken er tenant_cap)", () => {
    expect(decideSecurityFlood(CFG, recent(20), { action: "org.switch", risk: "low" })).toEqual({ admit: false, reason: "tenant_cap" });
  });

  it("kritisk: slipper inn forbi handlings- og tenanttaket, helt til det harde taket (27 inn, 28 ut, 29 ut) - årsak hard_cap", () => {
    expect(decideSecurityFlood(CFG, recent(10), { action: "org.switch", risk: "critical" })).toEqual({ admit: true }); // handlingstaket ignoreres
    expect(decideSecurityFlood(CFG, recent(20), { action: "recovery.request", risk: "critical" })).toEqual({ admit: true }); // tenanttaket ignoreres
    expect(decideSecurityFlood(CFG, recent(23), { action: "recovery.request", risk: "critical" })).toEqual({ admit: true }); // høy-taket (23) gjelder IKKE kritiske
    expect(decideSecurityFlood(CFG, recent(27), { action: "recovery.request", risk: "critical" })).toEqual({ admit: true });
    expect(decideSecurityFlood(CFG, recent(28), { action: "recovery.request", risk: "critical" })).toEqual({ admit: false, reason: "hard_cap" });
    expect(decideSecurityFlood(CFG, recent(29), { action: "recovery.request", risk: "critical" })).toEqual({ admit: false, reason: "hard_cap" });
  });

  it("NF-5: høy får SIN reserve (22 inn, 23 ut med årsak high_cap, helt til det harde taket gir hard_cap), og den siste kritiske delen er aldri høyes", () => {
    expect(decideSecurityFlood(CFG, recent(10), { action: "org.switch", risk: "high" })).toEqual({ admit: true }); // handlingstaket ignoreres
    expect(decideSecurityFlood(CFG, recent(20), { action: "tenant.escape_attempt", risk: "high" })).toEqual({ admit: true }); // tenanttaket ignoreres
    expect(decideSecurityFlood(CFG, recent(22), { action: "tenant.escape_attempt", risk: "high" })).toEqual({ admit: true }); // tak - 1
    expect(decideSecurityFlood(CFG, recent(23), { action: "tenant.escape_attempt", risk: "high" })).toEqual({ admit: false, reason: "high_cap" }); // tak
    expect(decideSecurityFlood(CFG, recent(24), { action: "tenant.escape_attempt", risk: "high" })).toEqual({ admit: false, reason: "high_cap" }); // tak + 1
    expect(decideSecurityFlood(CFG, recent(27), { action: "tenant.escape_attempt", risk: "high" })).toEqual({ admit: false, reason: "high_cap" }); // fortsatt kritisk plass igjen
    expect(decideSecurityFlood(CFG, recent(28), { action: "tenant.escape_attempt", risk: "high" })).toEqual({ admit: false, reason: "hard_cap" });
    for (let total = 23; total < 28; total += 1) {
      expect(decideSecurityFlood(CFG, recent(total), { action: "recovery.request", risk: "critical" }), `kritisk ved ${total}`).toEqual({ admit: true });
    }
  });

  it("NF-5 (reproduksjon av reviewerens F1): 20 lav + høy-flom fyller høy-taket, og en kritisk hendelse slippes likevel inn (før: hard_cap uten lagring)", () => {
    // simulerer recorderen: hver innslupne hendelse blir en del av `recent`
    const stored: string[] = recent(20, "org.switch");
    let highAdmitted = 0;
    for (let i = 0; i < 40; i += 1) {
      const d = decideSecurityFlood(CFG, stored, { action: "tenant.escape_attempt", risk: "high" });
      if (d.admit) {
        stored.push("tenant.escape_attempt");
        highAdmitted += 1;
      }
    }
    expect(highAdmitted).toBe(3); // høy-reserven, ikke mer
    expect(stored).toHaveLength(23);
    for (let i = 0; i < 5; i += 1) {
      const d = decideSecurityFlood(CFG, stored, { action: "recovery.request", risk: "critical" });
      expect(d, `kritisk nr ${i}`).toEqual({ admit: true });
      stored.push("recovery.request");
    }
    expect(decideSecurityFlood(CFG, stored, { action: "recovery.request", risk: "critical" })).toEqual({ admit: false, reason: "hard_cap" });
  });

  it("lav og middels får ingen reserve: de stopper ved tenanttaket; høy og kritisk slippes inn", () => {
    for (const risk of SECURITY_RISK_LEVELS) {
      const expected = risk === "critical" || risk === "high" ? { admit: true } : { admit: false, reason: "tenant_cap" };
      expect(decideSecurityFlood(CFG, recent(20, "a.b"), { action: "recovery.request", risk }), risk).toEqual(expected);
    }
  });

  it("uten reserver (0) er det harde taket lik tenanttaket, også for kritiske og høye", () => {
    const cfg = resolveSecurityFloodConfig({ ...CFG, critical_reserve: 0, high_reserve: 0 });
    expect(securityFloodHardCap(cfg)).toBe(20);
    expect(securityFloodHighCap(cfg)).toBe(20);
    expect(decideSecurityFlood(cfg, recent(19, "a.b"), { action: "x.y", risk: "critical" })).toEqual({ admit: true });
    expect(decideSecurityFlood(cfg, recent(19, "a.b"), { action: "x.y", risk: "high" })).toEqual({ admit: true });
    expect(decideSecurityFlood(cfg, recent(20, "a.b"), { action: "x.y", risk: "critical" })).toEqual({ admit: false, reason: "hard_cap" });
    expect(decideSecurityFlood(cfg, recent(20, "a.b"), { action: "x.y", risk: "high" })).toEqual({ admit: false, reason: "hard_cap" });
  });

  it("kun en kritisk reserve (høy-reserve 0): høy stopper ved tenanttaket med årsak high_cap, kritisk slipper inn til det harde taket", () => {
    const cfg = resolveSecurityFloodConfig({ ...CFG, high_reserve: 0 });
    expect(decideSecurityFlood(cfg, recent(20, "a.b"), { action: "x.y", risk: "high" })).toEqual({ admit: false, reason: "high_cap" });
    expect(decideSecurityFlood(cfg, recent(24, "a.b"), { action: "x.y", risk: "high" })).toEqual({ admit: false, reason: "high_cap" });
    expect(decideSecurityFlood(cfg, recent(25, "a.b"), { action: "x.y", risk: "high" })).toEqual({ admit: false, reason: "hard_cap" });
    expect(decideSecurityFlood(cfg, recent(24, "a.b"), { action: "x.y", risk: "critical" })).toEqual({ admit: true });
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
