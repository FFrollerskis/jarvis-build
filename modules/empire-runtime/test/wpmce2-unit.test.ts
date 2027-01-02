import { describe, expect, it } from "vitest";
import { entityDenial, grantRole, hasRestrictedFinance, type EntityFacts } from "../src/grant-eligibility.ts";

/** WP-MCE2: de rene reglene bak grantet (uten database). */
const facts = (overrides: Partial<EntityFacts> = {}): EntityFacts => ({
  exists: true,
  active: true,
  started: true,
  not_expired: true,
  membership_epoch: 1,
  role: "owner",
  org_roles: [],
  lifecycle_state: "active",
  ownership_relation: "owner_controlled",
  tenant_kind: "business",
  ...overrides
});

describe("MCE2 rene regler", () => {
  it("kvalifisering: medlemskapet avgjør først, deretter profil, eierforhold og livssyklus", () => {
    expect(entityDenial(facts())).toBeUndefined();
    for (const broken of [{ exists: false }, { active: false }, { started: false }, { not_expired: false }]) {
      // Uten brukbart medlemskap er det alltid medlemskapet som nektes, uansett hva profilen sier.
      expect(entityDenial(facts({ ...broken, lifecycle_state: null, ownership_relation: "external" })), JSON.stringify(broken)).toBe("membership_inactive");
    }
    expect(entityDenial(facts({ lifecycle_state: null, ownership_relation: null }))).toBe("not_a_business");
    // En profil alene er ikke nok: tenanten må selv være en virksomhet.
    for (const tenant_kind of ["person", null]) expect(entityDenial(facts({ tenant_kind })), String(tenant_kind)).toBe("not_a_business");
    expect(entityDenial(facts({ ownership_relation: "external", lifecycle_state: "suspended" }))).toBe("external_entity");
    expect(entityDenial(facts({ ownership_relation: null }))).toBe("external_entity");
    for (const state of ["suspended", "offboarding", "archived", "delete_pending", "deleted"]) expect(entityDenial(facts({ lifecycle_state: state })), state).toBe("entity_not_active");
  });

  it("restricted finans: hver av de fem nøklene merker, andre ressurser og dataklasser gjør ikke", () => {
    const inputs = (resources: string[], data_classes: string[]) => ({ resources, data_classes }) as unknown as Parameters<typeof hasRestrictedFinance>[0];
    for (const resource of ["financial_read", "payment_write", "payroll_system"]) expect(hasRestrictedFinance(inputs([resource], [])), resource).toBe(true);
    for (const dataClass of ["financial_reporting", "payroll_data"]) expect(hasRestrictedFinance(inputs([], [dataClass])), dataClass).toBe(true);
    expect(hasRestrictedFinance(inputs(["production_system", "business_app", "recovery_root"], ["customer_data", "high_sensitivity", "confidential_ip"]))).toBe(false);
    expect(hasRestrictedFinance(inputs([], []))).toBe(false);
  });

  it("rollen i grantet er den første effektive rollen, ellers «member» (informasjon, aldri autorisasjon)", () => {
    expect(grantRole(facts({ role: "owner", org_roles: [] }))).toBe("owner");
    expect(grantRole(facts({ role: "owner", org_roles: ["finance"] }))).toBe("finance");
    // Typede roller vinner over den eldre `owner`-etiketten, også når ingen av dem er kjent.
    expect(grantRole(facts({ role: "owner", org_roles: ["ukjent_rolle"] }))).toBe("member");
    expect(grantRole(facts({ role: "member", org_roles: [] }))).toBe("member");
    expect(grantRole(facts({ role: "", org_roles: [] }))).toBe("member");
  });
});
