import { describe, expect, it } from "vitest";
import {
  AuthStrengthSchema, IdentityContextSchema, ORG_SESSION_GRANT_DENIAL_REASONS, REAUTHORIZATION_REQUIRED, SessionGrantDenialReasonSchema,
  clientSafeGrantReason, derivedGrantExpiryMs, evaluateOrgSessionBinding, evaluatePolicyVersionBinding, isHighRiskAuthStrength, membershipUsabilityFromWindow, newSessionDecision, normalizeIdpHealthState,
  orgLifecycleCapabilities, orgSessionCapabilities, orgSessionIdentityFields, orgSessionsConfigProblems, resolveIdpHealthState, switchRequiresStepUp, switchStepUpMode,
  type CurrentMembershipFacts
} from "@jarvis/contracts";

/**
 * WP-MC3 fiks-runde 1: rene kontraktegenskaper som ingen eldre test låste eller som er prøvd mot et UAVHENGIG orakel (ikke en kopi av implementasjonen).
 *  A. IdentityContext (strict) med de valgfrie feltene · B. bindingen mot et uttømmende orakel · C. policyversjon · D. avledet utløp · E. klientsikre avslag · F. oppstartsregler · G. IdP-regelen så langt den berører utstedelsen · H. step-up-tabellen.
 */
const baseIdentity = { person_id: "p", tenant_id: "t", memory_space_id: "personal", session_id: "s", device_id: "d", channel: "web", auth_strength: "signed" } as const;

describe("A: IdentityContextSchema (strict) med de nye valgfrie feltene", () => {
  it("tillater utelatt, avviser alt som ikke er et positivt trygt heltall, og avviser ukjente nøkler", () => {
    expect(IdentityContextSchema.safeParse({ ...baseIdentity }).success).toBe(true);
    expect(IdentityContextSchema.safeParse({ ...baseIdentity, membership_epoch: 1, policy_version: 1 }).success).toBe(true);
    expect(IdentityContextSchema.safeParse({ ...baseIdentity, membership_epoch: Number.MAX_SAFE_INTEGER }).success).toBe(true);
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "1", null, true, [], {}, 2 ** 53, 2 ** 53 + 2]) {
      expect(IdentityContextSchema.safeParse({ ...baseIdentity, membership_epoch: bad }).success, `epoch ${String(bad)}`).toBe(false);
      expect(IdentityContextSchema.safeParse({ ...baseIdentity, policy_version: bad }).success, `policy ${String(bad)}`).toBe(false);
    }
    expect(IdentityContextSchema.safeParse({ ...baseIdentity, org_id: "x" }).success).toBe(false);
    const proto = JSON.parse(`{"person_id":"p","tenant_id":"t","memory_space_id":"m","session_id":"s","device_id":"d","channel":"web","auth_strength":"signed","__proto__":{"membership_epoch":5}}`);
    const parsed = IdentityContextSchema.safeParse(proto);
    if (parsed.success) expect((parsed.data as Record<string, unknown>)["membership_epoch"]).toBeUndefined();
  });

  it("zod beholder en eksplisitt undefined-nøkkel: «nøkkelen finnes ikke» holdes av at produsenten (orgSessionIdentityFields) aldri sender undefined", () => {
    const parsed = IdentityContextSchema.parse({ ...baseIdentity, membership_epoch: undefined, policy_version: undefined });
    expect(Object.keys(parsed).sort()).toEqual(["auth_strength", "channel", "device_id", "membership_epoch", "memory_space_id", "person_id", "policy_version", "session_id", "tenant_id"]);
    expect(Object.keys(IdentityContextSchema.parse({ ...baseIdentity, ...orgSessionIdentityFields({ membership_epoch: null, policy_version: undefined }) })).sort()).toEqual(["auth_strength", "channel", "device_id", "memory_space_id", "person_id", "session_id", "tenant_id"]);
  });

  it("orgSessionIdentityFields: kun tallverdier følger med; null/undefined/streng gir ingenting", () => {
    expect(orgSessionIdentityFields(undefined)).toEqual({});
    expect(orgSessionIdentityFields({})).toEqual({});
    expect(orgSessionIdentityFields({ membership_epoch: null, policy_version: null })).toEqual({});
    expect(orgSessionIdentityFields({ membership_epoch: 3, policy_version: undefined })).toEqual({ membership_epoch: 3 });
    expect(orgSessionIdentityFields({ membership_epoch: "3" as unknown as number })).toEqual({});
    expect(Object.keys(orgSessionIdentityFields({ membership_epoch: 3, policy_version: 2 })).sort()).toEqual(["membership_epoch", "policy_version"]);
  });
});

describe("B: evaluateOrgSessionBinding mot et uavhengig orakel (inkl. rare strenger)", () => {
  const states = [null, "active", "suspended", "offboarding", "archived", "delete_pending", "deleted", "", "ACTIVE", "weird", "__proto__", "constructor", "toString", " active"] as const;
  const statuses = [null, "active", "invited", "suspended", "revoked", "", "ACTIVE", "weird", "__proto__", "constructor", "hasOwnProperty", " active"] as const;
  const epochs = [null, 0, -1, 1, 2, 7, Number.NaN, 1.5, Number.MAX_SAFE_INTEGER, 2 ** 53, Number.POSITIVE_INFINITY] as const;

  it("alle kombinasjoner (over 10 000)", () => {
    const sessionStates = new Set(["active", "suspended", "offboarding"]);
    const oracle = (bound: number | null, f: CurrentMembershipFacts): string => {
      if (bound === null) return "ok";
      if (f.lifecycle_state !== null && !sessionStates.has(f.lifecycle_state)) return "grant_org_not_active";
      if (!f.exists || f.status === null) return "grant_membership_changed";
      if (f.status !== "active") return "grant_membership_changed";
      if (!f.started || !f.not_expired) return "grant_membership_changed";
      const e = f.membership_epoch;
      if (e === null || !Number.isSafeInteger(e) || e < 1) return "grant_membership_changed";
      if (e !== bound) return "grant_membership_changed";
      return "ok";
    };
    const bad: string[] = [];
    let n = 0;
    for (const lifecycle_state of states) for (const status of statuses) for (const started of [true, false]) for (const not_expired of [true, false]) for (const exists of [true, false]) for (const cur of epochs) for (const bound of [null, 1, 2, 7]) {
      const facts: CurrentMembershipFacts = { exists, status, started, not_expired, membership_epoch: cur, lifecycle_state };
      const got = evaluateOrgSessionBinding({ membership_epoch: bound, policy_version: null }, facts);
      const gotKey = got.ok ? "ok" : got.reason;
      n += 1;
      if (gotKey !== oracle(bound, facts)) bad.push(JSON.stringify({ bound, facts, gotKey }));
    }
    expect(n).toBeGreaterThan(10000);
    expect(bad.slice(0, 5)).toEqual([]);
  });

  it("membershipUsabilityFromWindow er trygg mot prototype-nøkler som status", () => {
    for (const s of ["__proto__", "constructor", "hasOwnProperty", "toString", "valueOf"]) {
      expect(membershipUsabilityFromWindow(s, true, true)).toEqual({ usable: false, detail: "membership_unknown_status" });
    }
  });
});

describe("C: evaluatePolicyVersionBinding", () => {
  it("fail closed for alt som ikke er et trygt heltall lik grantets; et grant uten versjon er upåvirket", () => {
    expect(evaluatePolicyVersionBinding(null, undefined)).toEqual({ ok: true });
    expect(evaluatePolicyVersionBinding(null, "unavailable")).toEqual({ ok: true });
    for (const cur of [undefined, null, "unavailable", 0, 1, 3, Number.NaN, 2 ** 53, 2.5] as const) {
      expect(evaluatePolicyVersionBinding(2, cur).ok, String(cur)).toBe(false);
    }
    expect(evaluatePolicyVersionBinding(2, 2)).toEqual({ ok: true });
  });
});

describe("D: derivedGrantExpiryMs", () => {
  it("min(nå + levetid, kilde); et NaN-tak gir NaN (utstederen avviser NaN FØR kallet)", () => {
    expect(derivedGrantExpiryMs(1000, 500, undefined)).toBe(1500);
    expect(derivedGrantExpiryMs(1000, 500, 1200)).toBe(1200);
    expect(derivedGrantExpiryMs(1000, 500, 9000)).toBe(1500);
    expect(Number.isNaN(derivedGrantExpiryMs(1000, 500, Number.NaN))).toBe(true);
  });
});

describe("E: klientsikker mapping av grant-avslag", () => {
  it("nøyaktig de tre nye grunnene (og, fra WP-MC4a, de fire device-trust-grunnene) blir reauthorization_required; alle andre og ukjente er uendret", () => {
    const all = SessionGrantDenialReasonSchema.options as readonly string[];
    const mapped = all.filter((r) => clientSafeGrantReason(r) !== r);
    // WP-MC4b (additivt): de to Company Lock-grunnene er også interne og blir `reauthorization_required`.
    expect(mapped.sort()).toEqual([...ORG_SESSION_GRANT_DENIAL_REASONS, "device_trust_limited", "device_trust_revoked", "device_posture_missing", "device_posture_stale", "grant_company_locked", "grant_company_step_up"].sort());
    for (const r of mapped) expect(clientSafeGrantReason(r)).toBe(REAUTHORIZATION_REQUIRED);
    expect(clientSafeGrantReason("something_else")).toBe("something_else");
    expect(clientSafeGrantReason("__proto__")).toBe("__proto__");
    expect(clientSafeGrantReason("")).toBe("");
  });
});

describe("F: oppstartsregler (kun koder)", () => {
  it("matrise for flagg x medlemskap v2 x step-up-verdi", () => {
    const cases: Array<[Record<string, string | undefined>, string[]]> = [
      [{}, []],
      [{ JARVIS_MC_ORG_SESSIONS: "false", JARVIS_MC_SWITCH_STEPUP: "bogus" }, []],
      [{ JARVIS_MC_ORG_SESSIONS: "TRUE" }, []],
      [{ JARVIS_MC_ORG_SESSIONS: " true" }, []],
      [{ JARVIS_MC_ORG_SESSIONS: "true" }, ["org_sessions_requires_membership_v2"]],
      [{ JARVIS_MC_ORG_SESSIONS: "true", JARVIS_MC_MEMBERSHIP_V2: "TRUE" }, ["org_sessions_requires_membership_v2"]],
      [{ JARVIS_MC_ORG_SESSIONS: "true", JARVIS_MC_MEMBERSHIP_V2: "true" }, []],
      [{ JARVIS_MC_ORG_SESSIONS: "true", JARVIS_MC_MEMBERSHIP_V2: "true", JARVIS_MC_SWITCH_STEPUP: "always" }, []],
      [{ JARVIS_MC_ORG_SESSIONS: "true", JARVIS_MC_MEMBERSHIP_V2: "true", JARVIS_MC_SWITCH_STEPUP: "default" }, []],
      [{ JARVIS_MC_ORG_SESSIONS: "true", JARVIS_MC_MEMBERSHIP_V2: "true", JARVIS_MC_SWITCH_STEPUP: "ALWAYS" }, ["switch_stepup_value_invalid"]],
      [{ JARVIS_MC_ORG_SESSIONS: "true", JARVIS_MC_MEMBERSHIP_V2: "true", JARVIS_MC_SWITCH_STEPUP: "always " }, ["switch_stepup_value_invalid"]],
      [{ JARVIS_MC_ORG_SESSIONS: "true", JARVIS_MC_SWITCH_STEPUP: "x" }, ["org_sessions_requires_membership_v2", "switch_stepup_value_invalid"]]
    ];
    for (const [env, expected] of cases) expect(orgSessionsConfigProblems(env), JSON.stringify(env)).toEqual(expected);
    expect(switchStepUpMode({ JARVIS_MC_SWITCH_STEPUP: "always" })).toBe("always");
    expect(switchStepUpMode({ JARVIS_MC_SWITCH_STEPUP: "ALWAYS" })).toBe("default");
  });
});

describe("G: IdP-regelen så langt den berører utstedelsen", () => {
  it("newSessionDecision: kun passive/active slipper gjennom under en degradert eller ukjent IdP; healthy slipper alt, også ukjent styrke", () => {
    for (const state of ["degraded_short", "degraded_long", "nope", undefined, null, 5]) {
      expect(newSessionDecision("signed", state).allowed).toBe(false);
      expect(newSessionDecision("active", state).allowed).toBe(true);
      expect(newSessionDecision("passive", state).allowed).toBe(true);
      expect(newSessionDecision("weird", state).allowed).toBe(false);
      expect(newSessionDecision(undefined, state).allowed).toBe(false);
    }
    expect(newSessionDecision("signed", "healthy").allowed).toBe(true);
    expect(newSessionDecision("weird", "healthy").allowed).toBe(true);
    expect(isHighRiskAuthStrength("signed")).toBe(true);
    expect(normalizeIdpHealthState("healthy")).toBe("healthy");
    expect(normalizeIdpHealthState("HEALTHY")).toBe("degraded_long");
  });

  it("resolveIdpHealthState: kast, ukjent verdi og synkron feil gir degraded_long med fail_closed", async () => {
    expect(await resolveIdpHealthState(undefined)).toEqual({ state: "healthy", fail_closed: false });
    expect(await resolveIdpHealthState({ current: () => { throw new Error("x"); } })).toEqual({ state: "degraded_long", fail_closed: true });
    expect(await resolveIdpHealthState({ current: async () => "weird" as never })).toEqual({ state: "degraded_long", fail_closed: true });
    expect(await resolveIdpHealthState({ current: () => Promise.reject(new Error("x")) })).toEqual({ state: "degraded_long", fail_closed: true });
    expect(await resolveIdpHealthState({ current: () => "degraded_short" })).toEqual({ state: "degraded_short", fail_closed: false });
  });

  it("orgSessionCapabilities: ukjent styrke eller null-grant er degraded_long med fail_closed; healthy er uten tak", () => {
    expect(orgSessionCapabilities(null, "healthy").fail_closed).toBe(true);
    expect(orgSessionCapabilities(undefined, "degraded_short").class_ceiling).toEqual(["A"]);
    expect(orgSessionCapabilities({ auth_strength: "signed" }, "healthy").class_ceiling).toEqual([
      "A",
      "B",
      "C",
      "D"
    ]);
    expect(orgSessionCapabilities({ auth_strength: "signed" }, "degraded_short").class_ceiling).toEqual(["A", "B"]);
    expect(orgSessionCapabilities({ auth_strength: "signed" }, "degraded_long").class_ceiling).toEqual(["A"]);
    expect(AuthStrengthSchema.options).toEqual(["passive", "active", "signed"]);
  });
});

describe("H: switchRequiresStepUp (uavhengig tabell)", () => {
  type Row = [string, unknown, { status: string } | null, { ownership_relation: string | null; security_tier: string | null } | null, "default" | "always", boolean];
  const own = { ownership_relation: "owner_controlled", security_tier: null };
  const rows: Row[] = [
    ["eier-org, active, ingen tier", "active", { status: "active" }, own, "default", false],
    ["eier-org, signed, ingen tier", "signed", { status: "active" }, own, "default", false],
    ["eier-org, passive", "passive", { status: "active" }, own, "default", true],
    ["eier-org, ukjent styrke", "weird", { status: "active" }, own, "default", true],
    ["eier-org, undefined styrke", undefined, { status: "active" }, own, "default", true],
    ["eier-org med tier", "active", { status: "active" }, { ownership_relation: "owner_controlled", security_tier: "high" }, "default", true],
    ["eier-org med tom tier", "active", { status: "active" }, { ownership_relation: "owner_controlled", security_tier: "" }, "default", true],
    ["ekstern", "signed", { status: "active" }, { ownership_relation: "external", security_tier: null }, "default", true],
    ["ukjent relasjon", "signed", { status: "active" }, { ownership_relation: "weird", security_tier: null }, "default", true],
    ["null relasjon", "signed", { status: "active" }, { ownership_relation: null, security_tier: null }, "default", true],
    ["uten profil", "active", { status: "active" }, null, "default", false],
    ["uten profil, passive", "passive", { status: "active" }, null, "default", true],
    ["always", "signed", { status: "active" }, own, "always", true],
    ["ukjent medlemskap (null)", "signed", null, own, "default", true],
    ["medlemskap suspended (status ignoreres)", "signed", { status: "suspended" }, own, "default", false]
  ];
  it.each(rows)("%s", (_n, strength, membership, org, mode, expected) => {
    expect(switchRequiresStepUp({ auth_strength: strength }, membership, org, mode)).toBe(expected);
  });
  it("organisasjonens livssyklus ligger ikke i denne funksjonen (kun relasjon og tier): en arkivert organisasjon gir fortsatt false, og må håndheves av kalleren", () => {
    expect(orgLifecycleCapabilities("archived").sessions_allowed).toBe(false);
    expect(switchRequiresStepUp({ auth_strength: "signed" }, { status: "active" }, { ownership_relation: "owner_controlled", security_tier: null })).toBe(false);
  });
});
