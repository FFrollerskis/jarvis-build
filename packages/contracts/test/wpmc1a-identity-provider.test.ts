import { describe, expect, it } from "vitest";
import {
  AuthStrengthPolicySchema, AuthStrengthRuleSchema, AuthStrengthSchema, DEFAULT_AUTH_STRENGTH_POLICY, IdentityAssertionSchema, IdentityContextSchema, IdpAuthStrengthSchema, IdpFailureCodeSchema,
  idpAuthStrengthAtLeast, idpFailureCategory
} from "../src/index.ts";

/**
 * WP-MC1a: kontrakten for identitetsbevis fra en ekstern IdP. Det som beskyttes her er GRENSEN mellom beviset og authority (D-MC-26): beviset kan aldri bære roller/organisasjon/tenant, aldri være sterkere enn `active`
 * (`signed` er enhetssignert), og e-post er kun visning. `IdentityContext` er uendret (kun rene tillegg i `identity-provider.ts`).
 */
const VALID = { issuer: "https://idp.example.test", subject: "u-1", auth_strength: "active", issued_at: 1_700_000_000, expires_at: 1_700_000_300 };

describe("IdpAuthStrength: aldri sterkere enn active", () => {
  it("godtar passive og active, avviser signed og alt annet", () => {
    expect(IdpAuthStrengthSchema.parse("passive")).toBe("passive");
    expect(IdpAuthStrengthSchema.parse("active")).toBe("active");
    for (const bad of ["signed", "SIGNED", "admin", "", undefined, null, 2]) expect(IdpAuthStrengthSchema.safeParse(bad).success, String(bad)).toBe(false);
  });

  it("verdiene er en ekte delmengde av AuthStrength (og `signed` er den eneste som mangler)", () => {
    const all = AuthStrengthSchema.options;
    expect([...IdpAuthStrengthSchema.options].every((v) => (all as readonly string[]).includes(v))).toBe(true);
    expect(all.filter((v) => !(IdpAuthStrengthSchema.options as readonly string[]).includes(v))).toEqual(["signed"]);
  });

  it("idpAuthStrengthAtLeast sorterer passive < active", () => {
    expect(idpAuthStrengthAtLeast("active", "active")).toBe(true);
    expect(idpAuthStrengthAtLeast("active", "passive")).toBe(true);
    expect(idpAuthStrengthAtLeast("passive", "passive")).toBe(true);
    expect(idpAuthStrengthAtLeast("passive", "active")).toBe(false);
  });
});

describe("IdentityAssertion: bevis, ikke authority", () => {
  it("godtar et minimalt gyldig bevis og de valgfrie visningsfeltene", () => {
    expect(IdentityAssertionSchema.parse(VALID)).toEqual(VALID);
    const full = { ...VALID, auth_time: 1_699_999_990, acr: "phr", amr: ["hwk", "mfa"], email: "someone@example.test", email_verified: true };
    expect(IdentityAssertionSchema.parse(full)).toEqual(full);
  });

  it("er .strict(): roller, grupper, organisasjon, tenant, person og andre authority-lignende felt avvises (D-MC-26)", () => {
    for (const key of ["roles", "groups", "org", "org_id", "organization", "tenant_id", "person_id", "memberships", "scope", "permissions", "is_admin", "urn:zitadel:iam:org:id", "hd"]) {
      expect(IdentityAssertionSchema.safeParse({ ...VALID, [key]: "x" }).success, key).toBe(false);
    }
    expect(Object.keys(IdentityAssertionSchema.shape).sort()).toEqual(["acr", "amr", "auth_strength", "auth_time", "email", "email_verified", "expires_at", "issued_at", "issuer", "subject"]);
  });

  it("auth_strength `signed` kan ikke ligge i et bevis fra en IdP", () => {
    expect(IdentityAssertionSchema.safeParse({ ...VALID, auth_strength: "signed" }).success).toBe(false);
  });

  it("subject er maks 255 tegn (OIDC Core §2) og aldri tom; issuer aldri tom", () => {
    expect(IdentityAssertionSchema.safeParse({ ...VALID, subject: "a".repeat(255) }).success).toBe(true);
    expect(IdentityAssertionSchema.safeParse({ ...VALID, subject: "a".repeat(256) }).success).toBe(false);
    expect(IdentityAssertionSchema.safeParse({ ...VALID, subject: "" }).success).toBe(false);
    expect(IdentityAssertionSchema.safeParse({ ...VALID, issuer: "" }).success).toBe(false);
  });

  it("amr og acr er begrenset i størrelse (ingen ubegrenset ubetrodd liste inn i revisjonen)", () => {
    expect(IdentityAssertionSchema.safeParse({ ...VALID, amr: Array.from({ length: 17 }, (_, i) => `m${i}`) }).success).toBe(false);
    expect(IdentityAssertionSchema.safeParse({ ...VALID, acr: "a".repeat(257) }).success).toBe(false);
    expect(IdentityAssertionSchema.safeParse({ ...VALID, amr: [""] }).success).toBe(false);
  });
});

describe("AuthStrengthPolicy (acr/amr-tabell)", () => {
  it("standardtabellen er gyldig, konservativ og gir aldri en regel uten betingelse", () => {
    expect(AuthStrengthPolicySchema.parse(DEFAULT_AUTH_STRENGTH_POLICY)).toEqual(DEFAULT_AUTH_STRENGTH_POLICY);
    for (const rule of DEFAULT_AUTH_STRENGTH_POLICY.active) expect(Object.values(rule).every((v) => Array.isArray(v) && v.length > 0)).toBe(true);
    // `pwd` alene (kun passord) og `sms` alene gir aldri active i standardtabellen
    expect(JSON.stringify(DEFAULT_AUTH_STRENGTH_POLICY)).not.toContain("\"sms\"");
  });

  it("en regel uten betingelse avvises (den ville truffet alt), og tomme lister og ukjente nøkler også", () => {
    expect(AuthStrengthRuleSchema.safeParse({}).success).toBe(false);
    expect(AuthStrengthRuleSchema.safeParse({ acr: [] }).success).toBe(false);
    expect(AuthStrengthRuleSchema.safeParse({ amr_any: ["a"], extra: 1 }).success).toBe(false);
    expect(AuthStrengthPolicySchema.safeParse({ active: [{}] }).success).toBe(false);
    expect(AuthStrengthPolicySchema.safeParse({ active: [], signed: [] }).success).toBe(false);
  });

  it("tabellen kan ikke uttrykke signed (ingen styrke-felt i en regel)", () => {
    expect(AuthStrengthRuleSchema.safeParse({ acr: ["x"], strength: "signed" }).success).toBe(false);
    expect(AuthStrengthPolicySchema.safeParse({ active: [{ acr: ["x"] }], default: "signed" }).success).toBe(false);
  });
});

describe("IdpFailureCode", () => {
  it("hver kode har en av de fire grove kategoriene (ingen valideringsdetaljer mot nettleseren)", () => {
    const categories = new Set(IdpFailureCodeSchema.options.map((code) => idpFailureCategory(code)));
    expect([...categories].sort()).toEqual(["callback_invalid", "configuration", "idp_unavailable", "token_invalid"]);
    expect(idpFailureCategory("idp_timeout")).toBe("idp_unavailable");
    expect(idpFailureCategory("state_mismatch")).toBe("callback_invalid");
    expect(idpFailureCategory("id_token_nonce_mismatch")).toBe("token_invalid");
    expect(idpFailureCategory("endpoint_not_allowed")).toBe("configuration");
  });

  it("alle id_token-feilkoder faller i kategorien token_invalid (en angriper lærer ikke hvilken sjekk som slo inn)", () => {
    for (const code of IdpFailureCodeSchema.options.filter((c) => c.startsWith("id_token_"))) expect(idpFailureCategory(code), code).toBe("token_invalid");
  });
});

describe("IdentityContext er uendret av MC1a (kun rene tillegg i identity-provider.ts)", () => {
  it("de ti feltene og de tre styrkene er nøyaktig som før (+ de to VALGFRIE org-sesjonsfeltene fra WP-MC3 K3, `membership_epoch` og `policy_version`: eneste tillegg, pinnet her)", () => {
    expect(Object.keys(IdentityContextSchema.shape).sort()).toEqual(["auth_strength", "channel", "delegation_id", "device_id", "membership_epoch", "memory_space_id", "person_id", "policy_version", "room_id", "session_id", "site_id", "tenant_id"]);
    expect([...AuthStrengthSchema.options]).toEqual(["passive", "active", "signed"]);
  });
});
