import { describe, expect, it } from "vitest";
import {
  AuthStrengthSchema,
  HEALTHY_IDP_HEALTH,
  IDP_HEALTH_STATES,
  IdentityContextSchema,
  MC_ORG_SESSIONS_ENV,
  MC_SWITCH_STEPUP_ENV,
  ORG_LIFECYCLE_STATES,
  ORG_SESSION_GRANT_DENIAL_REASONS,
  ORG_SWITCH_DENIAL_CODES,
  REAUTHORIZATION_REQUIRED,
  SessionGrantDenialReasonSchema,
  clientSafeGrantReason,
  clientSafeSwitchCode,
  defaultSwitchMemorySpace,
  derivedGrantExpiryMs,
  evaluateOrgSessionBinding,
  evaluatePolicyVersionBinding,
  isHighRiskAuthStrength,
  newSessionDecision,
  normalizeIdpHealthState,
  orgSessionCapabilities,
  orgSessionIdentityFields,
  orgSessionsConfigProblems,
  orgSessionsEnabled,
  resolveIdpHealthState,
  switchRequiresStepUp,
  switchStepUpMode,
  type CurrentMembershipFacts,
  type IdpHealthSource,
  type OrgSwitchDenialCode
} from "../src/index.ts";

/**
 * WP-MC3 (HF3 MC-3): REN logikk for org-sesjoner. ALLE forventede matriser er skrevet for hånd HER (uavhengig av implementasjonen), så en stille endring av en regelrad, en grense eller et vokabular gir en rød test.
 * Databasen (kolonnene, epoke-sammenligningen) og rutene dekkes av `modules/core/test/wpmc3-*` og `apps/api/test/wpmc3-*`.
 */

const BASE_IDENTITY = { person_id: "p1", tenant_id: "t1", memory_space_id: "personal", session_id: "s1", device_id: "d1", channel: "web", auth_strength: "signed" } as const;

describe("A: flagget JARVIS_MC_ORG_SESSIONS er kun PÅ for den eksakte verdien «true»", () => {
  it("navnet er stabilt og leses fra miljøet", () => {
    expect(MC_ORG_SESSIONS_ENV).toBe("JARVIS_MC_ORG_SESSIONS");
    expect(MC_SWITCH_STEPUP_ENV).toBe("JARVIS_MC_SWITCH_STEPUP");
    expect(orgSessionsEnabled({ JARVIS_MC_ORG_SESSIONS: "true" })).toBe(true);
  });

  it.each([["TRUE"], ["True"], [" true"], ["true "], ["1"], ["on"], ["yes"], ["false"], [""], ["tru"]])("verdien %j er AV (ingen trim, ingen store bokstaver, ingen sannhetsverdier)", (value) => {
    expect(orgSessionsEnabled({ JARVIS_MC_ORG_SESSIONS: value })).toBe(false);
  });

  it("usatt er AV, og andre nøkler påvirker ikke", () => {
    expect(orgSessionsEnabled({})).toBe(false);
    expect(orgSessionsEnabled({ JARVIS_MC_MEMBERSHIP_V2: "true" })).toBe(false);
  });
});

describe("B: konfigurasjonskontroll (api og worker nekter å starte)", () => {
  it("AV: ingen problemer uansett hva annet som står (prosessen er identisk med main)", () => {
    expect(orgSessionsConfigProblems({})).toEqual([]);
    expect(orgSessionsConfigProblems({ JARVIS_MC_SWITCH_STEPUP: "alway" })).toEqual([]);
    expect(orgSessionsConfigProblems({ JARVIS_MC_ORG_SESSIONS: "TRUE" })).toEqual([]);
  });

  it("PÅ uten medlemskap v2 PÅ er en ugyldig konfigurasjon (også med `TRUE`/`1` på medlemskapsflagget: kun eksakt `true` teller)", () => {
    expect(orgSessionsConfigProblems({ JARVIS_MC_ORG_SESSIONS: "true" })).toEqual(["org_sessions_requires_membership_v2"]);
    expect(orgSessionsConfigProblems({ JARVIS_MC_ORG_SESSIONS: "true", JARVIS_MC_MEMBERSHIP_V2: "TRUE" })).toEqual(["org_sessions_requires_membership_v2"]);
    expect(orgSessionsConfigProblems({ JARVIS_MC_ORG_SESSIONS: "true", JARVIS_MC_MEMBERSHIP_V2: "1" })).toEqual(["org_sessions_requires_membership_v2"]);
  });

  it("PÅ med medlemskap v2 PÅ er gyldig", () => {
    expect(orgSessionsConfigProblems({ JARVIS_MC_ORG_SESSIONS: "true", JARVIS_MC_MEMBERSHIP_V2: "true" })).toEqual([]);
  });

  it.each([[undefined], [""], ["default"], ["always"]])("step-up-valget %j er gyldig", (value) => {
    expect(orgSessionsConfigProblems({ JARVIS_MC_ORG_SESSIONS: "true", JARVIS_MC_MEMBERSHIP_V2: "true", ...(value === undefined ? {} : { JARVIS_MC_SWITCH_STEPUP: value }) })).toEqual([]);
  });

  it.each([["alway"], ["Always"], ["ALWAYS"], [" always"], ["never"], ["true"], ["1"]])("en feilskrevet step-up-verdi %j stopper oppstarten (aldri i stillhet den løsere standarden)", (value) => {
    expect(orgSessionsConfigProblems({ JARVIS_MC_ORG_SESSIONS: "true", JARVIS_MC_MEMBERSHIP_V2: "true", JARVIS_MC_SWITCH_STEPUP: value })).toEqual(["switch_stepup_value_invalid"]);
  });

  it("begge feil rapporteres, og problemene er koder (aldri verdier)", () => {
    const problems = orgSessionsConfigProblems({ JARVIS_MC_ORG_SESSIONS: "true", JARVIS_MC_SWITCH_STEPUP: "hemmelig-verdi" });
    expect(problems).toEqual(["org_sessions_requires_membership_v2", "switch_stepup_value_invalid"]);
    expect(JSON.stringify(problems)).not.toContain("hemmelig-verdi");
  });

  it("switchStepUpMode: kun eksakt `always` skjerper", () => {
    expect(switchStepUpMode({ JARVIS_MC_SWITCH_STEPUP: "always" })).toBe("always");
    for (const value of ["", "default", "ALWAYS", " always", "alway", undefined]) expect(switchStepUpMode(value === undefined ? {} : { JARVIS_MC_SWITCH_STEPUP: value })).toBe("default");
  });
});

describe("C: IdP-porten (fail closed)", () => {
  it("tilstandene er nøyaktig tre", () => {
    expect([...IDP_HEALTH_STATES]).toEqual(["healthy", "degraded_short", "degraded_long"]);
  });

  it.each([["healthy", "healthy"], ["degraded_short", "degraded_short"], ["degraded_long", "degraded_long"], ["Healthy", "degraded_long"], ["", "degraded_long"], ["down", "degraded_long"], [undefined, "degraded_long"], [null, "degraded_long"], [1, "degraded_long"], [{}, "degraded_long"]])("normalizeIdpHealthState(%j) = %s", (value, expected) => {
    expect(normalizeIdpHealthState(value)).toBe(expected);
  });

  it("resolveIdpHealthState: ingen kilde = healthy; en kilde gir sin verdi; kastet feil eller ukjent verdi = degraded_long med fail_closed", async () => {
    expect(await resolveIdpHealthState(undefined)).toEqual({ state: "healthy", fail_closed: false });
    expect(await resolveIdpHealthState(HEALTHY_IDP_HEALTH)).toEqual({ state: "healthy", fail_closed: false });
    const mk = (fn: () => unknown): IdpHealthSource => ({ current: fn as IdpHealthSource["current"] });
    expect(await resolveIdpHealthState(mk(() => "degraded_short"))).toEqual({ state: "degraded_short", fail_closed: false });
    expect(await resolveIdpHealthState(mk(() => Promise.resolve("degraded_long")))).toEqual({ state: "degraded_long", fail_closed: false });
    expect(await resolveIdpHealthState(mk(() => { throw new Error("nede"); }))).toEqual({ state: "degraded_long", fail_closed: true });
    expect(await resolveIdpHealthState(mk(() => Promise.reject(new Error("nede"))))).toEqual({ state: "degraded_long", fail_closed: true });
    expect(await resolveIdpHealthState(mk(() => "kanskje"))).toEqual({ state: "degraded_long", fail_closed: true });
    expect(await resolveIdpHealthState(mk(() => undefined))).toEqual({ state: "degraded_long", fail_closed: true });
  });

  it("standardkilden er healthy og frosset", async () => {
    expect(await HEALTHY_IDP_HEALTH.current()).toBe("healthy");
    expect(Object.isFrozen(HEALTHY_IDP_HEALTH)).toBe(true);
  });
});

describe("D: orgSessionCapabilities per IdP-tilstand (tak for handlingsklasser, forbudte felt)", () => {
  const grant = { auth_strength: "signed" } as const;
  const FORBIDDEN_WHEN_DEGRADED = [
    "new_high_risk_sessions",
    "new_memberships",
    "recovery",
    "finance",
    "new_connections",
    "role_changes",
    "passkey_enrollment"
  ] as const;
  const ALL_CLASSES = [
    "A",
    "B",
    "C",
    "D"
  ];

  it("IdP frisk: intet tak fra regelen (alle fire klasser etter policy) og alt tillatt som før", () => {
    const c = orgSessionCapabilities(grant, "healthy");
    expect(c.idp_state).toBe("healthy");
    expect(c.fail_closed).toBe(false);
    expect([...c.class_ceiling]).toEqual(ALL_CLASSES);
    for (const key of FORBIDDEN_WHEN_DEGRADED) expect(c[key], key).toBe(true);
  });

  it("kort IdP-nedetid: taket er klasse A og B for en eksisterende sesjon, alle de syv forbudte feltene er usanne, og klasse C og D er ikke på listen (tillatt-liste, fail closed)", () => {
    const c = orgSessionCapabilities(grant, "degraded_short");
    expect(c.idp_state).toBe("degraded_short");
    expect(c.fail_closed).toBe(false);
    expect([...c.class_ceiling]).toEqual(["A", "B"]);
    expect(c.new_memberships).toBe(false);
    expect(c.recovery).toBe(false);
    expect(c.new_high_risk_sessions).toBe(false);
    for (const key of FORBIDDEN_WHEN_DEGRADED) expect(c[key], key).toBe(false);
  });

  it("IdP lengre nede: kun A (lesing); klasse D, finans, nye connections, rolleendringer og passkey-innrullering nektes, og alt som var forbudt ved kort nedetid er fortsatt forbudt", () => {
    const c = orgSessionCapabilities(grant, "degraded_long");
    expect(c.idp_state).toBe("degraded_long");
    expect(c.fail_closed).toBe(false);
    expect([...c.class_ceiling]).toEqual(["A"]);
    for (const key of FORBIDDEN_WHEN_DEGRADED) expect(c[key], key).toBe(false);
  });

  it.each([[undefined], [null], [""], ["down"], ["HEALTHY"], [0], [{}]])("ukjent IdP-tilstand %j = degraded_long og fail_closed (aldri healthy ved tvil)", (state) => {
    const c = orgSessionCapabilities(grant, state);
    expect(c.idp_state).toBe("degraded_long");
    expect(c.fail_closed).toBe(true);
    expect([...c.class_ceiling]).toEqual(["A"]);
    for (const key of FORBIDDEN_WHEN_DEGRADED) expect(c[key], key).toBe(false);
  });

  it.each([[undefined], [null], ["super"], [""], [1]])("ukjent styrke på sesjonen %j gjør taket strengere, aldri løsere (også med frisk IdP)", (strength) => {
    for (const state of ["healthy", "degraded_short", "degraded_long"] as const) {
      const c = orgSessionCapabilities({ auth_strength: strength }, state);
      expect(c.idp_state, state).toBe("degraded_long");
      expect(c.fail_closed, state).toBe(true);
      expect([...c.class_ceiling], state).toEqual(["A"]);
    }
    expect(orgSessionCapabilities(null, "healthy").class_ceiling).toEqual(["A"]);
    expect(orgSessionCapabilities(undefined, "healthy").class_ceiling).toEqual(["A"]);
  });

  it("alle tre kjente styrker gir samme tak (taket avhenger av IdP-tilstanden, ikke av styrken)", () => {
    for (const strength of AuthStrengthSchema.options) {
      expect([...orgSessionCapabilities({ auth_strength: strength }, "degraded_short").class_ceiling]).toEqual(["A", "B"]);
      expect([...orgSessionCapabilities({ auth_strength: strength }, "degraded_long").class_ceiling]).toEqual(["A"]);
      expect([...orgSessionCapabilities({ auth_strength: strength }, "healthy").class_ceiling]).toEqual(ALL_CLASSES);
    }
  });

  it("resultatet er uforanderlig (frosset): en kaller får ikke endre taket", () => {
    const c = orgSessionCapabilities(grant, "degraded_short");
    expect(Object.isFrozen(c)).toBe(true);
    expect(Object.isFrozen(c.class_ceiling)).toBe(true);
    expect(() => { (c.class_ceiling as string[]).push("D"); }).toThrow();
  });
});

describe("E: nye sesjoner under en degradert IdP (newSessionDecision)", () => {
  const BLOCKED = { allowed: false, code: "idp_degraded_new_high_risk_session" } as const;

  it("frisk IdP: alle styrker kan utstedes (også ukjente: policyen/kontrakten avgjør det andre steder)", () => {
    for (const strength of ["passive", "active", "signed", "weird", undefined]) expect(newSessionDecision(strength, "healthy"), String(strength)).toEqual({ allowed: true });
  });

  it.each([["degraded_short"], ["degraded_long"], ["ukjent"], [undefined], [null]])("under %j: `signed` (og alt ukjent) nektes, `passive`/`active` utstedes", (state) => {
    expect(newSessionDecision("signed", state)).toEqual(BLOCKED);
    expect(newSessionDecision("weird", state)).toEqual(BLOCKED);
    expect(newSessionDecision(undefined, state)).toEqual(BLOCKED);
    expect(newSessionDecision("passive", state)).toEqual({ allowed: true });
    expect(newSessionDecision("active", state)).toEqual({ allowed: true });
  });

  it("høyrisiko = alt utenom passive og active", () => {
    expect(isHighRiskAuthStrength("signed")).toBe(true);
    expect(isHighRiskAuthStrength("passive")).toBe(false);
    expect(isHighRiskAuthStrength("active")).toBe(false);
    expect(isHighRiskAuthStrength("")).toBe(true);
    expect(isHighRiskAuthStrength(null)).toBe(true);
    expect(isHighRiskAuthStrength("Active")).toBe(true);
  });
});

describe("F: switchRequiresStepUp (hele tabellen, skrevet for hånd)", () => {
  const member = { status: "active" } as const;
  const own = { ownership_relation: "owner_controlled", security_tier: null } as const;
  const external = { ownership_relation: "external", security_tier: null } as const;
  const tiered = { ownership_relation: "owner_controlled", security_tier: "high" } as const;
  const unknownRelation = { ownership_relation: "joint_venture", security_tier: null } as const;
  const noRelation = { ownership_relation: null, security_tier: null } as const;

  // [kilde-styrke, måltenantens profil, modus, forventet krav]
  const TABLE: ReadonlyArray<readonly [string, string, unknown, unknown, "default" | "always", boolean]> = [
    ["eierens egen org, uten tier, active", "x", { auth_strength: "active" }, own, "default", false],
    ["eierens egen org, uten tier, signed", "x", { auth_strength: "signed" }, own, "default", false],
    ["eierens egen org, uten tier, passive", "x", { auth_strength: "passive" }, own, "default", true],
    ["ekstern org, active", "x", { auth_strength: "active" }, external, "default", true],
    ["ekstern org, signed", "x", { auth_strength: "signed" }, external, "default", true],
    ["ekstern org, passive", "x", { auth_strength: "passive" }, external, "default", true],
    ["org med tier, active", "x", { auth_strength: "active" }, tiered, "default", true],
    ["org med tier, signed", "x", { auth_strength: "signed" }, tiered, "default", true],
    ["org med tier, passive", "x", { auth_strength: "passive" }, tiered, "default", true],
    ["ukjent relasjon, signed", "x", { auth_strength: "signed" }, unknownRelation, "default", true],
    ["relasjon null (men profil finnes), signed", "x", { auth_strength: "signed" }, noRelation, "default", true],
    ["ingen profil (personlig tenant), active", "x", { auth_strength: "active" }, null, "default", false],
    ["ingen profil (personlig tenant), signed", "x", { auth_strength: "signed" }, null, "default", false],
    ["ingen profil (personlig tenant), passive", "x", { auth_strength: "passive" }, null, "default", true],
    ["ukjent kilde-styrke, egen org", "x", { auth_strength: "super" }, own, "default", true],
    ["manglende kilde-styrke, egen org", "x", {}, own, "default", true],
    ["ukjent kilde-styrke, ingen profil", "x", { auth_strength: null }, null, "default", true],
    ["always: egen org, signed", "x", { auth_strength: "signed" }, own, "always", true],
    ["always: egen org, active", "x", { auth_strength: "active" }, own, "always", true],
    ["always: ingen profil, signed", "x", { auth_strength: "signed" }, null, "always", true],
    ["always: ekstern, signed", "x", { auth_strength: "signed" }, external, "always", true]
  ];

  it.each(TABLE)("%s", (_name, _x, source, org, mode, expected) => {
    expect(switchRequiresStepUp(source as { auth_strength: unknown }, member, org as never, mode)).toBe(expected);
  });

  it("modus utelatt = default", () => {
    expect(switchRequiresStepUp({ auth_strength: "active" }, member, own)).toBe(false);
    expect(switchRequiresStepUp({ auth_strength: "active" }, member, external)).toBe(true);
  });

  it("ukjent medlemskap (null) krever step-up (regelen kan ikke vurderes: fail closed), også for eierens egen org med signed", () => {
    expect(switchRequiresStepUp({ auth_strength: "signed" }, null, own)).toBe(true);
    expect(switchRequiresStepUp({ auth_strength: "signed" }, null, null)).toBe(true);
  });

  it("tier er satt når verdien er noe som helst som ikke er null (også tom streng)", () => {
    expect(switchRequiresStepUp({ auth_strength: "signed" }, member, { ownership_relation: "owner_controlled", security_tier: "" })).toBe(true);
    expect(switchRequiresStepUp({ auth_strength: "signed" }, member, { ownership_relation: "owner_controlled", security_tier: "x" })).toBe(true);
  });
});

describe("G: evaluateOrgSessionBinding (epoke, medlemskap og organisasjon)", () => {
  const ok: CurrentMembershipFacts = { exists: true, status: "active", started: true, not_expired: true, membership_epoch: 5, lifecycle_state: "active" };
  const bound = { membership_epoch: 5, policy_version: null } as const;

  it("grant UTEN epoke valideres som før: alltid ok, uansett hva databasen sier", () => {
    const unbound = { membership_epoch: null, policy_version: null } as const;
    for (const current of [ok, { ...ok, exists: false, status: null, membership_epoch: null }, { ...ok, status: "revoked" }, { ...ok, lifecycle_state: "deleted" }, { ...ok, membership_epoch: 99 }]) {
      expect(evaluateOrgSessionBinding(unbound, current)).toEqual({ ok: true });
    }
  });

  it("samme epoke, aktivt medlem innenfor vindu, org som tar imot sesjoner: ok", () => {
    expect(evaluateOrgSessionBinding(bound, ok)).toEqual({ ok: true });
    expect(evaluateOrgSessionBinding(bound, { ...ok, lifecycle_state: null })).toEqual({ ok: true });
  });

  it("epoke økt (status/roller/grenser/vindu endret): grant_membership_changed", () => {
    expect(evaluateOrgSessionBinding(bound, { ...ok, membership_epoch: 6 })).toEqual({ ok: false, reason: "grant_membership_changed", detail: "epoch_mismatch" });
    expect(evaluateOrgSessionBinding(bound, { ...ok, membership_epoch: 4 })).toEqual({ ok: false, reason: "grant_membership_changed", detail: "epoch_mismatch" });
    expect(evaluateOrgSessionBinding(bound, { ...ok, membership_epoch: 1 })).toEqual({ ok: false, reason: "grant_membership_changed", detail: "epoch_mismatch" });
  });

  it.each([[null], [0], [-1], [1.5], [Number.NaN], [Number.POSITIVE_INFINITY], [2 ** 60]])("ugyldig nåværende epoke %j: grant_membership_changed (fail closed)", (epoch) => {
    expect(evaluateOrgSessionBinding(bound, { ...ok, membership_epoch: epoch })).toEqual({ ok: false, reason: "grant_membership_changed", detail: "epoch_invalid" });
  });

  it("raden finnes ikke (slettet): grant_membership_changed", () => {
    expect(evaluateOrgSessionBinding(bound, { ...ok, exists: false, status: null, membership_epoch: null })).toEqual({ ok: false, reason: "grant_membership_changed", detail: "membership_missing" });
    expect(evaluateOrgSessionBinding(bound, { ...ok, exists: true, status: null })).toEqual({ ok: false, reason: "grant_membership_changed", detail: "membership_missing" });
  });

  it("medlemskap som ikke er brukbart NÅ gir grant_membership_changed selv om epoken er uendret (et utløp endrer ingen rad)", () => {
    expect(evaluateOrgSessionBinding(bound, { ...ok, status: "invited" })).toEqual({ ok: false, reason: "grant_membership_changed", detail: "membership_invited" });
    expect(evaluateOrgSessionBinding(bound, { ...ok, status: "suspended" })).toEqual({ ok: false, reason: "grant_membership_changed", detail: "membership_suspended" });
    expect(evaluateOrgSessionBinding(bound, { ...ok, status: "revoked" })).toEqual({ ok: false, reason: "grant_membership_changed", detail: "membership_revoked" });
    expect(evaluateOrgSessionBinding(bound, { ...ok, status: "kanskje" })).toEqual({ ok: false, reason: "grant_membership_changed", detail: "membership_unknown_status" });
    expect(evaluateOrgSessionBinding(bound, { ...ok, started: false })).toEqual({ ok: false, reason: "grant_membership_changed", detail: "membership_not_started" });
    expect(evaluateOrgSessionBinding(bound, { ...ok, not_expired: false })).toEqual({ ok: false, reason: "grant_membership_changed", detail: "membership_expired" });
  });

  it("organisasjonstilstand: kun active/suspended/offboarding tar imot sesjoner; alt annet (og ukjent) gir grant_org_not_active", () => {
    const expected: Record<string, boolean> = { active: true, suspended: true, offboarding: true, archived: false, delete_pending: false, deleted: false };
    for (const state of ORG_LIFECYCLE_STATES) {
      const verdict = evaluateOrgSessionBinding(bound, { ...ok, lifecycle_state: state });
      if (expected[state]) expect(verdict, state).toEqual({ ok: true });
      else expect(verdict, state).toEqual({ ok: false, reason: "grant_org_not_active", detail: "org_not_session_capable" });
    }
    expect(evaluateOrgSessionBinding(bound, { ...ok, lifecycle_state: "frozen" })).toEqual({ ok: false, reason: "grant_org_not_active", detail: "org_not_session_capable" });
    expect(evaluateOrgSessionBinding(bound, { ...ok, lifecycle_state: "" })).toEqual({ ok: false, reason: "grant_org_not_active", detail: "org_not_session_capable" });
  });

  it("organisasjonen sjekkes FØR medlemskapet (en arkivert org med et endret medlemskap er grant_org_not_active)", () => {
    expect(evaluateOrgSessionBinding(bound, { ...ok, lifecycle_state: "archived", status: "revoked", membership_epoch: 9 })).toEqual({ ok: false, reason: "grant_org_not_active", detail: "org_not_session_capable" });
  });
});

describe("H: evaluatePolicyVersionBinding (kun når grantet bærer en versjon)", () => {
  it("ingen versjon i grantet: upåvirket uansett hva kilden sier", () => {
    for (const current of [null, 1, "unavailable", undefined] as const) expect(evaluatePolicyVersionBinding(null, current)).toEqual({ ok: true });
  });

  it("lik versjon: ok", () => {
    expect(evaluatePolicyVersionBinding(3, 3)).toEqual({ ok: true });
  });

  it("annen versjon, ingen policy ennå (null), kilden utilgjengelig eller manglende kilde: nektes (fail closed)", () => {
    const denied = { ok: false, reason: "grant_policy_version_changed" };
    expect(evaluatePolicyVersionBinding(3, 4)).toEqual(denied);
    expect(evaluatePolicyVersionBinding(3, 2)).toEqual(denied);
    expect(evaluatePolicyVersionBinding(3, null)).toEqual(denied);
    expect(evaluatePolicyVersionBinding(3, "unavailable")).toEqual(denied);
    expect(evaluatePolicyVersionBinding(3, undefined)).toEqual(denied);
    expect(evaluatePolicyVersionBinding(3, Number.NaN)).toEqual(denied);
  });
});

describe("I: klientsikre avslag", () => {
  it("de tre nye grunnene er internt registrert og er del av kontrakten", () => {
    expect([...ORG_SESSION_GRANT_DENIAL_REASONS]).toEqual(["grant_membership_changed", "grant_org_not_active", "grant_policy_version_changed"]);
    for (const reason of ORG_SESSION_GRANT_DENIAL_REASONS) expect(SessionGrantDenialReasonSchema.safeParse(reason).success, reason).toBe(true);
  });

  it("de seks eldre grunnene står uendret først i kontrakten (additivt)", () => {
    expect(SessionGrantDenialReasonSchema.options.slice(0, 6)).toEqual(["grant_malformed", "grant_not_found", "grant_expired", "grant_revoked", "device_authority_revoked", "channel_not_allowed_for_device_kind"]);
    // WP-MC4a: fire nye interne grunner (device trust) kommer additivt ETTER de tre fra MC-3 (9 -> 13); en test i wpmc4a-device-trust holder dem like `DEVICE_TRUST_DENIAL_REASONS`.
    expect(SessionGrantDenialReasonSchema.options.slice(6, 9)).toEqual(["grant_membership_changed", "grant_org_not_active", "grant_policy_version_changed"]);
    // WP-MC4b: to nye interne grunner (Company Lock) kommer additivt ETTER device-trust-grunnene (13 -> 15); en test i wpmc4b-company-lock holder dem like `COMPANY_LOCK_GRANT_DENIAL_REASONS`.
    expect(SessionGrantDenialReasonSchema.options.slice(13)).toEqual(["grant_company_locked", "grant_company_step_up"]);
    expect(SessionGrantDenialReasonSchema.options).toHaveLength(15);
  });

  it("klienten får aldri hvorfor: alle tre nye grunnene blir `reauthorization_required`; alle eldre er uendret", () => {
    expect(REAUTHORIZATION_REQUIRED).toBe("reauthorization_required");
    for (const reason of ORG_SESSION_GRANT_DENIAL_REASONS) expect(clientSafeGrantReason(reason), reason).toBe("reauthorization_required");
    for (const reason of SessionGrantDenialReasonSchema.options.slice(0, 6)) expect(clientSafeGrantReason(reason), reason).toBe(reason);
    for (const reason of ["unknown_membership", "unknown_device", "unknown_memory_space", "rate_limited", ""]) expect(clientSafeGrantReason(reason), reason).toBe(reason);
  });

  it("det klientsikre svaret inneholder aldri ord som røper medlemskap, epoke, organisasjonstilstand eller policy", () => {
    for (const reason of ORG_SESSION_GRANT_DENIAL_REASONS) expect(clientSafeGrantReason(reason)).not.toMatch(/member|epoch|org|policy|suspend|revok|archiv|status/i);
  });

  it("org-switch: kun step-up og IdP-degradering er handlingsbare; alt annet er ÉN kode (ingen orakel)", () => {
    const expected: Record<OrgSwitchDenialCode, string> = {
      same_tenant: "switch_denied",
      target_membership_missing: "switch_denied",
      target_membership_unusable: "switch_denied",
      target_org_not_active: "switch_denied",
      step_up_required: "step_up_required",
      idp_degraded: "idp_degraded",
      target_device_not_enrolled: "switch_denied",
      target_authorization_failed: "switch_denied",
      source_grant_expired: "switch_denied",
      policy_version_unavailable: "switch_denied",
      // HF3 MC-4 del b: Company Lock nekter et org-bytte (additiv, kun med JARVIS_MC_COMPANY_LOCK=enforce); klienten får den samme nøytrale koden (ingen orakel).
      company_locked: "switch_denied"
    };
    expect([...ORG_SWITCH_DENIAL_CODES].sort()).toEqual(Object.keys(expected).sort());
    for (const code of ORG_SWITCH_DENIAL_CODES) expect(clientSafeSwitchCode(code), code).toBe(expected[code]);
  });
});

describe("J: små rene hjelpere", () => {
  it("måltenantens standard memory space: business for bedrift, personal for person, ellers ingen (nektes)", () => {
    expect(defaultSwitchMemorySpace("business")).toBe("business");
    expect(defaultSwitchMemorySpace("person")).toBe("personal");
    for (const kind of ["", "Business", "health", "home", "guest", "other"]) expect(defaultSwitchMemorySpace(kind), kind).toBeNull();
  });

  it("avledet utløp: aldri senere enn kilden, aldri lengre enn standardlevetiden", () => {
    expect(derivedGrantExpiryMs(1_000, 900_000, undefined)).toBe(901_000);
    expect(derivedGrantExpiryMs(1_000, 900_000, 500_000)).toBe(500_000);
    expect(derivedGrantExpiryMs(1_000, 900_000, 5_000_000)).toBe(901_000);
    expect(derivedGrantExpiryMs(1_000, 900_000, 901_000)).toBe(901_000);
  });

  it("org-feltene på identiteten finnes kun når grantet bærer dem (ellers et tomt objekt)", () => {
    expect(orgSessionIdentityFields(undefined)).toEqual({});
    expect(orgSessionIdentityFields({})).toEqual({});
    expect(orgSessionIdentityFields({ membership_epoch: null, policy_version: null })).toEqual({});
    expect(orgSessionIdentityFields({ membership_epoch: 4 })).toEqual({ membership_epoch: 4 });
    expect(orgSessionIdentityFields({ membership_epoch: 4, policy_version: 2 })).toEqual({ membership_epoch: 4, policy_version: 2 });
    expect(orgSessionIdentityFields({ policy_version: 2 })).toEqual({ policy_version: 2 });
    expect(Object.keys(orgSessionIdentityFields({ membership_epoch: null, policy_version: null }))).toEqual([]);
  });
});

describe("K: IdentityContext får VALGFRIE felt uten å endre noe eksisterende (.strict() bevart)", () => {
  it("en identitet uten de nye feltene parses uendret og får aldri nøklene (objekt-likhet mot main)", () => {
    const parsed = IdentityContextSchema.parse(BASE_IDENTITY);
    expect(parsed).toEqual(BASE_IDENTITY);
    expect(Object.keys(parsed).sort()).toEqual(Object.keys(BASE_IDENTITY).sort());
    expect("membership_epoch" in parsed).toBe(false);
    expect("policy_version" in parsed).toBe(false);
  });

  it("gyldige epoke og policyversjon aksepteres", () => {
    const parsed = IdentityContextSchema.parse({ ...BASE_IDENTITY, membership_epoch: 3, policy_version: 2 });
    expect(parsed.membership_epoch).toBe(3);
    expect(parsed.policy_version).toBe(2);
    expect(IdentityContextSchema.safeParse({ ...BASE_IDENTITY, membership_epoch: 1 }).success).toBe(true);
    expect(IdentityContextSchema.safeParse({ ...BASE_IDENTITY, membership_epoch: Number.MAX_SAFE_INTEGER }).success).toBe(true);
  });

  it.each([[0], [-1], [1.5], ["3"], [null], [Number.NaN], [Number.MAX_SAFE_INTEGER + 1], [true]])("ugyldig epoke %j avvises", (value) => {
    expect(IdentityContextSchema.safeParse({ ...BASE_IDENTITY, membership_epoch: value }).success).toBe(false);
    expect(IdentityContextSchema.safeParse({ ...BASE_IDENTITY, policy_version: value }).success).toBe(false);
  });

  it("ukjente nøkler avvises fortsatt (.strict()), også slike som ligner de nye", () => {
    for (const key of [
      "epoch",
      "membership_id",
      "org_id",
      "idp_state",
      "membershipEpoch",
      "policyVersion"
    ]) {
      expect(IdentityContextSchema.safeParse({ ...BASE_IDENTITY, [key]: 1 }).success, key).toBe(false);
    }
  });
});
