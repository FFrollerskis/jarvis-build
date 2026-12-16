import { describe, expect, it } from "vitest";
import {
  APPROVAL_PROMPT_VIEW_KEYS,
  COMPANY_LOCK_AUDIT_TYPES,
  COMPANY_LOCK_DEFAULT_THRESHOLDS,
  COMPANY_LOCK_GRANT_DENIAL_REASONS,
  COMPANY_LOCK_REASONS,
  COMPANY_LOCK_RESUME_AFTER_S,
  ClientGrantDenialReasonSchema,
  DEFAULT_ORG_LOCK_POLICY,
  INTERNAL_GRANT_DENIAL_REASONS,
  NO_COMPANY_LOCK_RISK,
  ORG_SWITCH_DENIAL_CODES,
  REAUTHORIZATION_REQUIRED,
  SECURITY_TIERS,
  SESSION_GRANT_TTL_MS,
  SessionGrantDenialReasonSchema,
  approvalPromptViewProblems,
  clientCodeForLockDecision,
  clientSafeGrantReason,
  clientSafeSwitchCode,
  companyLockAuditPayload,
  companyLockConfigProblems,
  companyLockMode,
  evaluateApprovalPromptGuard,
  evaluateCompanyLock,
  lockTimesFromGrant,
  normalizeSecurityTier,
  orgLockPolicyDigest,
  parseOrgLockPolicy,
  readOrgLockPolicyRow,
  thresholdsFor,
  verifyLockEvent,
  type CompanyLockDecisionKind,
  type CompanyLockEvent,
  type CompanyLockInput,
  type CompanyLockReason,
  type TierThresholds
} from "../src/index.ts";

/** Hver rad er HÅNDSKREVET (aldri utledet av koden under test): standardtersklene er pinnet her. */
describe("A: flagget JARVIS_MC_COMPANY_LOCK (eksakte verdier)", () => {
  it.each([
    [undefined, "off"], ["", "off"], ["off", "off"], ["observe", "observe"], ["enforce", "enforce"],
    ["Observe", "off"], [" enforce", "off"], ["true", "off"], ["1", "off"], ["ENFORCE", "off"], ["enforce ", "off"]
  ])("modus %j -> %s", (raw, expected) => {
    expect(companyLockMode({ JARVIS_MC_COMPANY_LOCK: raw })).toBe(expected);
  });

  it("usatt miljø er off", () => {
    expect(companyLockMode({})).toBe("off");
  });

  it.each(["Observe", " enforce", "true", "1", "ENFORCE", "enforce ", "on", "observe;"])("ukjent verdi %j er en oppstartsfeil (kun koden)", (raw) => {
    expect(companyLockConfigProblems({ JARVIS_MC_COMPANY_LOCK: raw, JARVIS_MC_ORG_SESSIONS: "true" })).toEqual(["company_lock_mode_invalid"]);
  });

  it("av/tom/usatt har aldri en konfigurasjonsfeil (heller ikke uten org-sesjoner)", () => {
    expect(companyLockConfigProblems({})).toEqual([]);
    expect(companyLockConfigProblems({ JARVIS_MC_COMPANY_LOCK: "" })).toEqual([]);
    expect(companyLockConfigProblems({ JARVIS_MC_COMPANY_LOCK: "off" })).toEqual([]);
  });

  it("observe og enforce krever org-sesjoner (eksakt `true`)", () => {
    for (const mode of ["observe", "enforce"]) {
      expect(companyLockConfigProblems({ JARVIS_MC_COMPANY_LOCK: mode })).toEqual(["company_lock_requires_org_sessions"]);
      expect(companyLockConfigProblems({ JARVIS_MC_COMPANY_LOCK: mode, JARVIS_MC_ORG_SESSIONS: "TRUE" })).toEqual(["company_lock_requires_org_sessions"]);
      expect(companyLockConfigProblems({ JARVIS_MC_COMPANY_LOCK: mode, JARVIS_MC_ORG_SESSIONS: "true" })).toEqual([]);
    }
  });

  it("meldingen bærer aldri verdien", () => {
    expect(JSON.stringify(companyLockConfigProblems({ JARVIS_MC_COMPANY_LOCK: "Hemmelig" }))).not.toContain("Hemmelig");
  });
});

describe("B: security_tier-vokabularet", () => {
  it("er lukket: standard, elevated, high", () => {
    expect([...SECURITY_TIERS]).toEqual(["standard", "elevated", "high"]);
  });

  it("NULL og undefined er standard (dagens regler)", () => {
    expect(normalizeSecurityTier(null)).toEqual({ tier: "standard", unknown: false });
    expect(normalizeSecurityTier(undefined)).toEqual({ tier: "standard", unknown: false });
  });

  it.each(["standard", "elevated", "high"])("kjent verdi %s er seg selv", (v) => {
    expect(normalizeSecurityTier(v)).toEqual({ tier: v, unknown: false });
  });

  it.each(["", "Standard", "HIGH", "platinum", "elevated ", 1, true, {}, []])("alt annet (%j) er high og ukjent (aldri slakkere enn dagens regler)", (v) => {
    expect(normalizeSecurityTier(v)).toEqual({ tier: "high", unknown: true });
  });
});

describe("C: kode-standardtersklene (pinnet)", () => {
  it("standard har ingen lock-terskler (ingen ny friksjon) men prompt-vern", () => {
    expect(COMPANY_LOCK_DEFAULT_THRESHOLDS.standard).toEqual({
      step_up_max_age_s: null, idle_lock_s: null, max_session_s: null, switch_requires_step_up: false,
      risk_class_d_denials: null, risk_trust_would_deny: null, risk_new_device_window_s: null,
      prompt_rate_max: 5, prompt_rate_window_s: 600, prompt_cooldown_s: 900
    });
  });

  it("elevated", () => {
    expect(COMPANY_LOCK_DEFAULT_THRESHOLDS.elevated).toEqual({
      step_up_max_age_s: 600, idle_lock_s: 300, max_session_s: 900, switch_requires_step_up: true,
      risk_class_d_denials: 3, risk_trust_would_deny: 5, risk_new_device_window_s: 86_400,
      prompt_rate_max: 5, prompt_rate_window_s: 600, prompt_cooldown_s: 900
    });
  });

  it("high", () => {
    expect(COMPANY_LOCK_DEFAULT_THRESHOLDS.high).toEqual({
      step_up_max_age_s: 300, idle_lock_s: 120, max_session_s: 600, switch_requires_step_up: true,
      risk_class_d_denials: 2, risk_trust_would_deny: 3, risk_new_device_window_s: 86_400,
      prompt_rate_max: 3, prompt_rate_window_s: 600, prompt_cooldown_s: 1_800
    });
  });

  it("high er minst like streng som elevated på hver lock-terskel", () => {
    const e = COMPANY_LOCK_DEFAULT_THRESHOLDS.elevated;
    const h = COMPANY_LOCK_DEFAULT_THRESHOLDS.high;
    expect(h.step_up_max_age_s as number).toBeLessThanOrEqual(e.step_up_max_age_s as number);
    expect(h.idle_lock_s as number).toBeLessThanOrEqual(e.idle_lock_s as number);
    expect(h.max_session_s as number).toBeLessThanOrEqual(e.max_session_s as number);
    expect(h.risk_class_d_denials as number).toBeLessThanOrEqual(e.risk_class_d_denials as number);
    expect(h.prompt_rate_max).toBeLessThanOrEqual(e.prompt_rate_max);
    expect(h.prompt_cooldown_s).toBeGreaterThanOrEqual(e.prompt_cooldown_s);
  });

  it("grant-levetiden er 15 minutter (det opprinnelige beviset er expires_at minus denne)", () => {
    expect(SESSION_GRANT_TTL_MS).toBe(900_000);
  });
});

const DEFAULT_THRESHOLDS = COMPANY_LOCK_DEFAULT_THRESHOLDS;

function input(overrides: Partial<CompanyLockInput> & { tier?: unknown } = {}): CompanyLockInput {
  const tierKey = overrides.tier === "high" ? "high" : "elevated";
  return {
    tier: "elevated", event: "request", auth_strength: "signed", step_up_age_s: 10, idle_s: 5, session_age_s: 10, device_trust: "trusted",
    risk: NO_COMPANY_LOCK_RISK, thresholds: DEFAULT_THRESHOLDS[tierKey], step_up_satisfied: true, ...overrides
  };
}

function expectDecision(i: CompanyLockInput, decision: CompanyLockDecisionKind, reason: CompanyLockReason): void {
  const result = evaluateCompanyLock(i);
  expect({ decision: result.decision, reason: result.reason }).toEqual({ decision, reason });
}

describe("D: evaluateCompanyLock, rad for rad", () => {
  it("D-41: standard og NULL gir alltid allow, uansett resten (ingen ny friksjon for eierens egne tenanter)", () => {
    for (const tier of ["standard", null, undefined]) {
      for (const event of ["open", "switch", "resume", "request"] as CompanyLockEvent[]) {
        const result = evaluateCompanyLock(input({
          tier, event, auth_strength: "passive", device_trust: "revoked", step_up_age_s: null, idle_s: 99_999, session_age_s: 99_999, step_up_satisfied: false,
          risk: { recent_class_d_denials: 99, recovery_open: true, device_age_s: 0, trust_would_deny_count: 99 }, thresholds: DEFAULT_THRESHOLDS.standard
        }));
        expect({ decision: result.decision, reason: result.reason, tier: result.tier }).toEqual({ decision: "allow", reason: "standard_tier", tier: "standard" });
      }
    }
  });

  it("en ukjent tier-verdi er high (og markert ukjent), aldri standard", () => {
    const result = evaluateCompanyLock(input({ tier: "platinum", thresholds: DEFAULT_THRESHOLDS.high }));
    expect(result).toMatchObject({ decision: "allow", reason: "allowed", tier: "high", tier_unknown: true });
    expectDecision(input({ tier: "platinum", thresholds: DEFAULT_THRESHOLDS.high, idle_s: 120 }), "lock", "idle_exceeded");
  });

  describe("1. ugyldig input er deny", () => {
    it.each([
      ["ukjent hendelse", { event: "bogus" as unknown as CompanyLockEvent }],
      ["NaN i idle", { idle_s: Number.NaN }],
      ["negativ step-up-alder", { step_up_age_s: -1 }],
      ["Infinity i sesjonsalder", { session_age_s: Number.POSITIVE_INFINITY }],
      ["streng som tall", { idle_s: "5" as unknown as number }],
      ["manglende terskler", { thresholds: undefined as unknown as TierThresholds }],
      ["manglende risiko", { risk: undefined as unknown as CompanyLockInput["risk"] }],
      ["negativt antall avslag", { risk: { ...NO_COMPANY_LOCK_RISK, recent_class_d_denials: -1 } }],
      ["recovery_open ikke boolsk", { risk: { ...NO_COMPANY_LOCK_RISK, recovery_open: "yes" as unknown as boolean } }],
      ["step_up_satisfied ikke boolsk", { step_up_satisfied: 1 as unknown as boolean }],
      ["ugyldig terskel", { thresholds: { ...DEFAULT_THRESHOLDS.elevated, idle_lock_s: -5 } }],
      ["switch_requires_step_up ikke boolsk", { thresholds: { ...DEFAULT_THRESHOLDS.elevated, switch_requires_step_up: "true" as unknown as boolean } }]
    ])("%s", (_name, overrides) => {
      expectDecision(input(overrides), "deny", "invalid_input");
    });

    it("null som hele input gir deny (kaster aldri)", () => {
      expect(evaluateCompanyLock(null as unknown as CompanyLockInput)).toMatchObject({ decision: "deny", reason: "invalid_input" });
      expect(evaluateCompanyLock(undefined as unknown as CompanyLockInput)).toMatchObject({ decision: "deny", reason: "invalid_input" });
    });

    it("også for standard-tier er ugyldig input deny (garbage er aldri allow)", () => {
      expectDecision(input({ tier: "standard", event: "bogus" as unknown as CompanyLockEvent }), "deny", "invalid_input");
    });
  });

  describe("2. enhetens tillit", () => {
    it.each(["open", "switch", "resume", "request"] as CompanyLockEvent[])("revoked er deny ved %s", (event) => {
      expectDecision(input({ event, device_trust: "revoked" }), "deny", "device_revoked");
    });
    it.each(["weird", null, undefined, 3])("ukjent tillit %j er deny (fail closed)", (trust) => {
      expectDecision(input({ device_trust: trust }), "deny", "device_revoked");
    });
    it.each([["open", "deny"], ["switch", "deny"], ["resume", "lock"], ["request", "lock"]] as Array<[CompanyLockEvent, CompanyLockDecisionKind]>)("limited ved %s er %s", (event, decision) => {
      expectDecision(input({ event, device_trust: "limited" }), decision, "device_limited");
    });
  });

  describe("3. åpen recovery", () => {
    const open = { ...NO_COMPANY_LOCK_RISK, recovery_open: true };
    it.each([["open", "deny"], ["switch", "deny"], ["resume", "lock"], ["request", "lock"]] as Array<[CompanyLockEvent, CompanyLockDecisionKind]>)("ved %s er %s", (event, decision) => {
      expectDecision(input({ event, risk: open }), decision, "recovery_open");
    });
    it("enhetens tillit går foran recovery", () => {
      expectDecision(input({ device_trust: "limited", risk: open }), "lock", "device_limited");
      expectDecision(input({ device_trust: "revoked", risk: open }), "deny", "device_revoked");
    });
  });

  describe("4. total sesjonsalder (grense >= , ±1 s)", () => {
    it.each([
      ["elevated", 899, "allow"], ["elevated", 900, "lock"], ["elevated", 901, "lock"], ["high", 599, "allow"], ["high", 600, "lock"], ["high", 601, "lock"]
    ] as Array<[string, number, string]>)("%s alder %i er %s", (tier, age, decision) => {
      const result = evaluateCompanyLock(input({ tier, session_age_s: age, step_up_age_s: 10 }));
      expect(result.decision).toBe(decision);
      if (decision === "lock") expect(result.reason).toBe("max_session_exceeded");
    });
    it("gjelder ikke `open` (ingen sesjon ennå)", () => {
      expectDecision(input({ event: "open", session_age_s: 99_999, idle_s: null }), "allow", "allowed");
    });
    it("gjelder `switch`, `resume` og `request`", () => {
      for (const event of ["switch", "resume", "request"] as CompanyLockEvent[]) expectDecision(input({ event, session_age_s: 900 }), "lock", "max_session_exceeded");
    });
    it("null alder eller null terskel hopper over", () => {
      expectDecision(input({ session_age_s: null }), "allow", "allowed");
      expectDecision(input({ session_age_s: 99_999, thresholds: { ...DEFAULT_THRESHOLDS.elevated, max_session_s: null } }), "allow", "allowed");
    });
  });

  describe("5. inaktivitet (grense >= , ±1 s)", () => {
    it.each([
      ["elevated", 299, "allow"], ["elevated", 300, "lock"], ["elevated", 301, "lock"], ["high", 119, "allow"], ["high", 120, "lock"], ["high", 121, "lock"]
    ] as Array<[string, number, string]>)("%s inaktiv %i s er %s ved request", (tier, idle, decision) => {
      const result = evaluateCompanyLock(input({ tier, idle_s: idle }));
      expect(result.decision).toBe(decision);
      if (decision === "lock") expect(result.reason).toBe("idle_exceeded");
    });
    it("gjelder resume, men ikke open og ikke switch", () => {
      expectDecision(input({ event: "resume", idle_s: 300 }), "lock", "idle_exceeded");
      expectDecision(input({ event: "switch", idle_s: 99_999 }), "allow", "allowed");
      expectDecision(input({ event: "open", idle_s: 99_999 }), "allow", "allowed");
    });
    it("null inaktivitet eller null terskel hopper over", () => {
      expectDecision(input({ idle_s: null }), "allow", "allowed");
      expectDecision(input({ idle_s: 99_999, thresholds: { ...DEFAULT_THRESHOLDS.elevated, idle_lock_s: null } }), "allow", "allowed");
    });
    it("sesjonsalder går foran inaktivitet", () => {
      expectDecision(input({ session_age_s: 900, idle_s: 300 }), "lock", "max_session_exceeded");
    });
  });

  describe("6. step-up", () => {
    it("switch og open krever en signert eier-økt når tieren sier det", () => {
      expectDecision(input({ event: "switch", step_up_satisfied: false }), "step_up_required", "switch_step_up");
      expectDecision(input({ event: "open", step_up_satisfied: false, idle_s: null, session_age_s: null }), "step_up_required", "switch_step_up");
      expectDecision(input({ event: "switch", step_up_satisfied: true }), "allow", "allowed");
    });
    it("kravet gjelder ikke resume/request (kun åpning og bytte)", () => {
      expectDecision(input({ event: "resume", step_up_satisfied: false }), "allow", "allowed");
      expectDecision(input({ event: "request", step_up_satisfied: false }), "allow", "allowed");
    });
    it("en tier uten switch-krav hopper over", () => {
      expectDecision(input({ event: "switch", step_up_satisfied: false, thresholds: { ...DEFAULT_THRESHOLDS.elevated, switch_requires_step_up: false } }), "allow", "allowed");
    });
    it.each(["active", "passive", "x", undefined])("styrke %j er step_up_required ved alle hendelser", (strength) => {
      for (const event of ["open", "switch", "resume", "request"] as CompanyLockEvent[]) {
        expectDecision(input({ event, auth_strength: strength, idle_s: null, session_age_s: null }), "step_up_required", "auth_strength_insufficient");
      }
    });
    it.each([
      ["elevated", 599, "allow"], ["elevated", 600, "step_up_required"], ["elevated", 601, "step_up_required"], ["high", 299, "allow"], ["high", 300, "step_up_required"], ["high", 301, "step_up_required"]
    ] as Array<[string, number, string]>)("%s step-up-alder %i er %s ved resume og switch", (tier, age, decision) => {
      for (const event of ["resume", "switch"] as CompanyLockEvent[]) {
        const result = evaluateCompanyLock(input({ tier, event, step_up_age_s: age, session_age_s: 10 }));
        expect(result.decision).toBe(decision);
        if (decision !== "allow") expect(result.reason).toBe("step_up_stale");
      }
    });
    it("manglende step-up på rekord er step_up_missing ved resume og switch", () => {
      expectDecision(input({ event: "resume", step_up_age_s: null }), "step_up_required", "step_up_missing");
      expectDecision(input({ event: "switch", step_up_age_s: null }), "step_up_required", "step_up_missing");
    });
    it("freshet kreves ikke ved request og open (pågående rekke / nytt bevis)", () => {
      expectDecision(input({ event: "request", step_up_age_s: 99_999, session_age_s: 10 }), "allow", "allowed");
      expectDecision(input({ event: "request", step_up_age_s: null }), "allow", "allowed");
      expectDecision(input({ event: "open", step_up_age_s: null, idle_s: null, session_age_s: null }), "allow", "allowed");
    });
    it("null terskel for step-up-alder hopper over", () => {
      expectDecision(input({ event: "resume", step_up_age_s: 99_999, thresholds: { ...DEFAULT_THRESHOLDS.elevated, step_up_max_age_s: null } }), "allow", "allowed");
    });
    it("lås går foran step-up", () => {
      expectDecision(input({ event: "resume", auth_strength: "active", idle_s: 300 }), "lock", "idle_exceeded");
    });
  });

  /**
   * 7. risiko (fiks-runde 1, B-M5: «risikosignal krever step-up»): risikoreglene gjelder KUN uten et FERSKT signert step-up (alder under `step_up_max_age_s`; ekskluderende grense). Radene under bruker derfor et step-up som er nøyaktig PÅ grensen (gammelt) for å nå risikoen, og
   * `switch`/`resume` stoppes av step-up-regelen (`step_up_stale`) før risikoen kan nås. At et ferskt step-up fjerner risikoen er låst i `wpmc4b-fix1-company-lock` (inkl. det uavhengige orakelet).
   */
  describe("7. risiko", () => {
    const risk = (patch: Partial<CompanyLockInput["risk"]>): CompanyLockInput["risk"] => ({ ...NO_COMPANY_LOCK_RISK, ...patch });
    /** Step-up-alderen som er NØYAKTIG grensen (600 s elevated, 300 s high): gammelt. */
    const STALE: Record<string, number> = { elevated: 600, high: 300 };
    it.each([
      ["elevated", 2, "allow", "allowed"], ["elevated", 3, "step_up_required", "risk_class_d_denials"], ["elevated", 4, "step_up_required", "risk_class_d_denials"],
      ["high", 1, "allow", "allowed"], ["high", 2, "lock", "risk_class_d_denials"], ["high", 3, "lock", "risk_class_d_denials"]
    ] as Array<[string, number, CompanyLockDecisionKind, CompanyLockReason]>)("%s med %i klasse D-avslag er %s (gammelt step-up)", (tier, count, decision, reason) => {
      expectDecision(input({ tier, step_up_age_s: STALE[tier] as number, risk: risk({ recent_class_d_denials: count }) }), decision, reason);
    });
    it.each([
      // [tier, hendelse, enhetens alder (s), step-up-alder, forventet]: open når risikoen kun uten step-up-bevis (alder `null`); request når den med et gammelt step-up; switch/resume stoppes av step-up-regelen
      ["elevated", "open", 86_399, null, "step_up_required/risk_new_device"], ["elevated", "open", 86_400, null, "allow/allowed"], ["elevated", "open", 86_399, 0, "allow/allowed"],
      ["elevated", "switch", 0, 10, "allow/allowed"], ["elevated", "switch", 0, 600, "step_up_required/step_up_stale"], ["elevated", "request", 0, 600, "allow/allowed"], ["elevated", "resume", 0, 600, "step_up_required/step_up_stale"],
      ["high", "request", 86_399, 300, "step_up_required/risk_new_device"], ["high", "request", 86_399, 299, "allow/allowed"], ["high", "request", 86_400, 300, "allow/allowed"], ["high", "resume", 0, 10, "allow/allowed"], ["high", "resume", 0, 300, "step_up_required/step_up_stale"]
    ] as Array<[string, CompanyLockEvent, number, number | null, string]>)("%s ved %s med enhet %i s gammel og step-up-alder %s gir %s", (tier, event, ageS, stepUp, expected) => {
      const result = evaluateCompanyLock(input({ tier, event, risk: risk({ device_age_s: ageS }), idle_s: event === "open" ? null : 5, session_age_s: event === "open" ? null : 10, step_up_age_s: stepUp }));
      expect(`${result.decision}/${result.reason}`).toBe(expected);
    });
    it("ukjent enhetsalder (null) er ingen risiko", () => {
      expectDecision(input({ tier: "high", step_up_age_s: 300, risk: risk({ device_age_s: null }) }), "allow", "allowed");
    });
    it.each([
      ["elevated", "switch", 4, 10, "allow/allowed"], ["elevated", "switch", 5, 10, "allow/allowed"], ["elevated", "request", 99, 600, "allow/allowed"], ["elevated", "resume", 99, 10, "allow/allowed"],
      ["high", "request", 2, 300, "allow/allowed"], ["high", "request", 3, 300, "step_up_required/risk_trust_denials"], ["high", "request", 3, 299, "allow/allowed"], ["high", "resume", 3, 10, "allow/allowed"], ["high", "resume", 3, 300, "step_up_required/step_up_stale"]
    ] as Array<[string, CompanyLockEvent, number, number, string]>)("%s ved %s med %i trust-avslag og step-up-alder %i gir %s", (tier, event, count, stepUp, expected) => {
      const result = evaluateCompanyLock(input({ tier, event, step_up_age_s: stepUp, risk: risk({ trust_would_deny_count: count }) }));
      expect(`${result.decision}/${result.reason}`).toBe(expected);
    });
    it("`switch` med trust-avslag når risikoen kun når step-up-alderen ikke er kontrollert (grensen `null`): elevated 5 avslag er step_up_required, 4 er allow", () => {
      const t = { ...DEFAULT_THRESHOLDS.elevated, step_up_max_age_s: null };
      expectDecision(input({ event: "switch", thresholds: t, step_up_age_s: null, risk: risk({ trust_would_deny_count: 5 }) }), "step_up_required", "risk_trust_denials");
      expectDecision(input({ event: "switch", thresholds: t, step_up_age_s: null, risk: risk({ trust_would_deny_count: 4 }) }), "allow", "allowed");
    });
    it("null risikoterskel hopper over", () => {
      expectDecision(input({ step_up_age_s: 600, risk: risk({ recent_class_d_denials: 99, trust_would_deny_count: 99, device_age_s: 0 }), thresholds: { ...DEFAULT_THRESHOLDS.elevated, risk_class_d_denials: null, risk_trust_would_deny: null, risk_new_device_window_s: null } }), "allow", "allowed");
    });
    it("rekkefølge: klasse D-avslag går foran ny enhet, som går foran trust-avslag", () => {
      expectDecision(input({ tier: "high", step_up_age_s: 300, risk: risk({ recent_class_d_denials: 2, device_age_s: 0, trust_would_deny_count: 9 }) }), "lock", "risk_class_d_denials");
      expectDecision(input({ tier: "high", step_up_age_s: 300, risk: risk({ device_age_s: 0, trust_would_deny_count: 9 }) }), "step_up_required", "risk_new_device");
    });
  });

  it("allow for en sunn forespørsel i hver tier og hendelse", () => {
    for (const tier of ["elevated", "high"]) {
      for (const event of ["open", "switch", "resume", "request"] as CompanyLockEvent[]) {
        expectDecision(input({ tier, event, idle_s: event === "open" ? null : 5, session_age_s: event === "open" ? null : 10, step_up_age_s: 10 }), "allow", "allowed");
      }
    }
  });

  it("er ren: samme input gir samme svar og input endres ikke", () => {
    const i = input({ tier: "high", idle_s: 120 });
    const frozen = JSON.stringify(i);
    expect(evaluateCompanyLock(i)).toEqual(evaluateCompanyLock(i));
    expect(JSON.stringify(i)).toBe(frozen);
  });

  it("klientkoden følger beslutningen (aldri hvorfor)", () => {
    expect(clientCodeForLockDecision("allow")).toBe("allow");
    expect(clientCodeForLockDecision("step_up_required")).toBe("step_up_required");
    expect(clientCodeForLockDecision("lock")).toBe("reauthorization_required");
    expect(clientCodeForLockDecision("deny")).toBe("action_not_permitted");
    expect(clientCodeForLockDecision("bogus" as CompanyLockDecisionKind)).toBe("action_not_permitted");
    expect(evaluateCompanyLock(input({ idle_s: 300 })).client).toBe("reauthorization_required");
  });

  it("alle kodene en vurdering kan gi står i den lukkede listen", () => {
    const seen = new Set<string>();
    const events: CompanyLockEvent[] = ["open", "switch", "resume", "request"];
    for (const tier of [null, "elevated", "high", "x"]) for (const event of events) for (const trust of ["trusted", "limited", "revoked"]) for (const strength of ["signed", "active"]) {
      for (const idle of [5, 500]) for (const age of [10, 5_000]) for (const su of [0, 5_000, null]) for (const ok of [true, false]) {
        const t = thresholdsFor(normalizeSecurityTier(tier).tier, null);
        seen.add(evaluateCompanyLock({ tier, event, auth_strength: strength, step_up_age_s: su, idle_s: idle, session_age_s: age, device_trust: trust, risk: NO_COMPANY_LOCK_RISK, thresholds: t, step_up_satisfied: ok }).reason);
      }
    }
    for (const reason of seen) expect(COMPANY_LOCK_REASONS as readonly string[]).toContain(reason);
  });
});

describe("E: lockTimesFromGrant og hendelsen verify vurderer", () => {
  const root = 1_000_000_000_000;
  const expires = root + SESSION_GRANT_TTL_MS;
  it("det opprinnelige beviset er expires_at minus TTL (også for et avledet grant)", () => {
    expect(lockTimesFromGrant({ now_ms: root + 120_000, expires_at_ms: expires, issued_at_ms: root + 60_000, last_seen_ms: null, auth_strength: "signed" })).toEqual({ session_age_s: 120, step_up_age_s: 120, idle_s: 60 });
  });
  it("kun en signed økt har step-up på rekord", () => {
    expect(lockTimesFromGrant({ now_ms: root + 120_000, expires_at_ms: expires, issued_at_ms: root, last_seen_ms: root + 100_000, auth_strength: "active" })).toEqual({ session_age_s: 120, step_up_age_s: null, idle_s: 20 });
  });
  it("sist brukt går foran utstedelsen for inaktivitet", () => {
    expect(lockTimesFromGrant({ now_ms: root + 200_000, expires_at_ms: expires, issued_at_ms: root, last_seen_ms: root + 199_000, auth_strength: "signed" }).idle_s).toBe(1);
  });
  it("sekunder rundes ned og klokkeavvik klemmes til 0", () => {
    expect(lockTimesFromGrant({ now_ms: root + 1_999, expires_at_ms: expires, issued_at_ms: root, last_seen_ms: null, auth_strength: "signed" })).toEqual({ session_age_s: 1, step_up_age_s: 1, idle_s: 1 });
    expect(lockTimesFromGrant({ now_ms: root - 5_000, expires_at_ms: expires, issued_at_ms: root, last_seen_ms: null, auth_strength: "signed" })).toEqual({ session_age_s: 0, step_up_age_s: 0, idle_s: 0 });
  });
  it("hendelsen: en pause på minst 60 s er resume, ellers request (±1 s)", () => {
    expect(COMPANY_LOCK_RESUME_AFTER_S).toBe(60);
    expect(verifyLockEvent(59)).toBe("request");
    expect(verifyLockEvent(60)).toBe("resume");
    expect(verifyLockEvent(61)).toBe("resume");
    expect(verifyLockEvent(0)).toBe("request");
  });
});

describe("F: versjonerte terskler kan kun stramme", () => {
  const clone = () => JSON.parse(JSON.stringify(DEFAULT_ORG_LOCK_POLICY)) as { policy_format: number; tiers: Record<string, Record<string, unknown>> };

  it("kode-standarden er en gyldig policy", () => {
    expect(parseOrgLockPolicy(DEFAULT_ORG_LOCK_POLICY).ok).toBe(true);
  });

  it("strammere verdier godtas (ned for aldre og antall, opp for vindu og nedkjøling)", () => {
    const p = clone();
    p.tiers["elevated"] = { ...p.tiers["elevated"], idle_lock_s: 200, step_up_max_age_s: 599, max_session_s: 899, risk_class_d_denials: 2, risk_trust_would_deny: 4, risk_new_device_window_s: 86_401, prompt_rate_max: 4, prompt_rate_window_s: 601, prompt_cooldown_s: 901 };
    p.tiers["standard"] = { ...p.tiers["standard"], prompt_rate_max: 2, prompt_cooldown_s: 3_600 };
    expect(parseOrgLockPolicy(p).ok).toBe(true);
  });

  it.each([
    ["idle 301", "elevated", { idle_lock_s: 301 }], ["step-up 601", "elevated", { step_up_max_age_s: 601 }], ["sesjon 901", "elevated", { max_session_s: 901 }],
    ["idle null", "elevated", { idle_lock_s: null }], ["step-up null", "elevated", { step_up_max_age_s: null }], ["sesjon null", "high", { max_session_s: null }],
    ["switch-krav av", "elevated", { switch_requires_step_up: false }], ["klasse D-avslag 4", "elevated", { risk_class_d_denials: 4 }], ["klasse D-avslag null", "high", { risk_class_d_denials: null }],
    ["trust 6", "elevated", { risk_trust_would_deny: 6 }], ["ny enhet 86399", "elevated", { risk_new_device_window_s: 86_399 }], ["ny enhet null", "high", { risk_new_device_window_s: null }],
    ["prompt-rate 6", "elevated", { prompt_rate_max: 6 }], ["prompt-vindu 599", "elevated", { prompt_rate_window_s: 599 }], ["nedkjøling 899", "elevated", { prompt_cooldown_s: 899 }],
    ["high prompt-rate 4", "high", { prompt_rate_max: 4 }], ["high nedkjøling 1799", "high", { prompt_cooldown_s: 1_799 }],
    ["standard idle 300", "standard", { idle_lock_s: 300 }], ["standard switch-krav", "standard", { switch_requires_step_up: true }], ["standard step-up", "standard", { step_up_max_age_s: 600 }],
    ["standard prompt-rate 6", "standard", { prompt_rate_max: 6 }], ["standard nedkjøling 899", "standard", { prompt_cooldown_s: 899 }]
  ])("løsere eller ulovlig: %s avvises som policy_looser_than_default", (_name, tier, patch) => {
    const p = clone();
    p.tiers[tier] = { ...p.tiers[tier], ...patch };
    expect(parseOrgLockPolicy(p)).toEqual({ ok: false, code: "policy_looser_than_default" });
  });

  // (fiks-runde 1, CL12) `standard` skal ikke kunne få NOEN låsegrense: hver av de sju feltene alene (en `||`-kjede i koden; en mutant som fjernet ett ledd overlevde fordi bare tre av dem var dekket).
  it.each([
    ["step_up_max_age_s", 600], ["idle_lock_s", 300], ["max_session_s", 900], ["switch_requires_step_up", true],
    ["risk_class_d_denials", 3], ["risk_trust_would_deny", 5], ["risk_new_device_window_s", 86_400]
  ])("standard avviser hver låsegrense for seg (%s = %s) som policy_looser_than_default; resten uendret", (field, value) => {
    const p = clone();
    p.tiers["standard"] = { ...p.tiers["standard"], [field]: value };
    expect(parseOrgLockPolicy(p)).toEqual({ ok: false, code: "policy_looser_than_default" });
    // Kontroll: akkurat denne ene endringen er årsaken (uten den godtas policyen).
    expect(parseOrgLockPolicy(clone()).ok).toBe(true);
  });

  it.each([
    ["ukjent nøkkel på toppnivå", (p: ReturnType<typeof clone>) => ({ ...p, extra: 1 })],
    ["ukjent nøkkel i tier", (p: ReturnType<typeof clone>) => { p.tiers["high"] = { ...p.tiers["high"], x: 1 }; return p; }],
    ["manglende tier", (p: ReturnType<typeof clone>) => { delete p.tiers["high"]; return p; }],
    ["feil format", (p: ReturnType<typeof clone>) => ({ ...p, policy_format: 2 })],
    ["tall som streng", (p: ReturnType<typeof clone>) => { p.tiers["elevated"] = { ...p.tiers["elevated"], idle_lock_s: "300" }; return p; }],
    ["under gulv (29 s)", (p: ReturnType<typeof clone>) => { p.tiers["high"] = { ...p.tiers["high"], idle_lock_s: 29 }; return p; }],
    ["brøk", (p: ReturnType<typeof clone>) => { p.tiers["high"] = { ...p.tiers["high"], idle_lock_s: 100.5 }; return p; }],
    ["over tak", (p: ReturnType<typeof clone>) => { p.tiers["elevated"] = { ...p.tiers["elevated"], prompt_cooldown_s: 2_592_001 }; return p; }],
    ["null", () => null], ["tom streng", () => ""], ["liste", () => []]
  ])("ugyldig form: %s er policy_invalid", (_name, mutate) => {
    expect(parseOrgLockPolicy(mutate(clone()))).toEqual({ ok: false, code: "policy_invalid" });
  });

  it("kontrollsummen er stabil og rad-lesingen verifiserer den (en endret rad er uleselig)", () => {
    const policy = parseOrgLockPolicy(DEFAULT_ORG_LOCK_POLICY);
    if (!policy.ok) throw new Error("expected ok");
    const digest = orgLockPolicyDigest(policy.policy);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(orgLockPolicyDigest(JSON.parse(JSON.stringify(policy.policy)))).toBe(digest);
    expect(readOrgLockPolicyRow({ tenant_id: "t1", version: 1, policy: policy.policy, policy_digest: digest })).toMatchObject({ tenant_id: "t1", version: 1, policy_digest: digest });
    expect(readOrgLockPolicyRow({ tenant_id: "t1", version: "3", policy: policy.policy, policy_digest: digest })).toMatchObject({ version: 3 });
    expect(readOrgLockPolicyRow({ tenant_id: "t1", version: 1, policy: policy.policy, policy_digest: "0".repeat(64) })).toBeNull();
    const tampered = clone();
    tampered.tiers["elevated"] = { ...tampered.tiers["elevated"], idle_lock_s: 200 };
    expect(readOrgLockPolicyRow({ tenant_id: "t1", version: 1, policy: tampered, policy_digest: digest })).toBeNull();
    for (const version of [0, -1, 1.5, 2_147_483_648, "x", null]) expect(readOrgLockPolicyRow({ tenant_id: "t1", version, policy: policy.policy, policy_digest: digest })).toBeNull();
    expect(readOrgLockPolicyRow({ tenant_id: 5, version: 1, policy: policy.policy, policy_digest: digest })).toBeNull();
  });

  it("thresholdsFor bruker policyen når den finnes, ellers kode-standarden", () => {
    expect(thresholdsFor("high", null)).toBe(COMPANY_LOCK_DEFAULT_THRESHOLDS.high);
    const p = clone();
    p.tiers["high"] = { ...p.tiers["high"], idle_lock_s: 60 };
    const parsed = parseOrgLockPolicy(p);
    if (!parsed.ok) throw new Error("expected ok");
    expect(thresholdsFor("high", parsed.policy).idle_lock_s).toBe(60);
    expect(thresholdsFor("elevated", parsed.policy).idle_lock_s).toBe(300);
  });
});

describe("G: prompt-vakten (anti-MFA-fatigue)", () => {
  const t = { prompt_rate_max: 5, prompt_rate_window_s: 600, prompt_cooldown_s: 900 };
  it("en menneskesti nektes aldri (D-41), uansett rate og nedkjøling", () => {
    expect(evaluateApprovalPromptGuard({ path: "human", thresholds: t, issued_in_window: 99, seconds_since_unanswered_end: 0 })).toEqual({ ok: true });
  });
  it.each([[0, true], [4, true], [5, false], [6, false]])("agent med %i utstedte i vinduet: ok=%s (ratetak 5, >=)", (count, ok) => {
    const verdict = evaluateApprovalPromptGuard({ path: "agent", thresholds: t, issued_in_window: count, seconds_since_unanswered_end: null });
    expect(verdict.ok).toBe(ok);
    if (!verdict.ok) expect(verdict.code).toBe("approval_prompt_rate_limited");
  });
  it.each([[0, false], [1, false], [899, false], [900, true], [901, true], [86_400, true]])("agent %i s etter et avvist prompt: ok=%s (nedkjøling 900, >=)", (since, ok) => {
    const verdict = evaluateApprovalPromptGuard({ path: "agent", thresholds: t, issued_in_window: 0, seconds_since_unanswered_end: since });
    expect(verdict.ok).toBe(ok);
    if (!verdict.ok) expect(verdict.code).toBe("approval_prompt_suppressed");
  });
  it("ingen tidligere avvist prompt (null) hindrer ingenting", () => {
    expect(evaluateApprovalPromptGuard({ path: "agent", thresholds: t, issued_in_window: 0, seconds_since_unanswered_end: null })).toEqual({ ok: true });
  });
  it("nedkjøling går foran ratetak når begge gjelder", () => {
    expect(evaluateApprovalPromptGuard({ path: "agent", thresholds: t, issued_in_window: 99, seconds_since_unanswered_end: 10 })).toEqual({ ok: false, code: "approval_prompt_suppressed" });
  });
  it("ugyldig input nekter (fail closed)", () => {
    for (const bad of [
      { path: "x" as unknown as "agent", thresholds: t, issued_in_window: 0, seconds_since_unanswered_end: null },
      { path: "agent" as const, thresholds: { ...t, prompt_rate_max: 0 }, issued_in_window: 0, seconds_since_unanswered_end: null },
      { path: "agent" as const, thresholds: { ...t, prompt_rate_max: 1.5 }, issued_in_window: 0, seconds_since_unanswered_end: null },
      { path: "agent" as const, thresholds: t, issued_in_window: -1, seconds_since_unanswered_end: null },
      { path: "agent" as const, thresholds: t, issued_in_window: Number.NaN, seconds_since_unanswered_end: null },
      { path: "agent" as const, thresholds: { ...t, prompt_cooldown_s: -1 }, issued_in_window: 0, seconds_since_unanswered_end: null }
    ]) {
      expect(evaluateApprovalPromptGuard(bad).ok).toBe(false);
    }
    expect(evaluateApprovalPromptGuard({ path: "agent", thresholds: t, issued_in_window: 0, seconds_since_unanswered_end: Number.NaN })).toEqual({ ok: false, code: "approval_prompt_suppressed" });
  });
  it("visningsformen: organisasjon, handling, mål, beløp og valuta, aldri råparametre", () => {
    expect([...APPROVAL_PROMPT_VIEW_KEYS]).toEqual(["organization", "action", "target", "amount_minor", "currency"]);
    expect(approvalPromptViewProblems({ organization: "t", action: "a.b", target: null, amount_minor: null, currency: null })).toEqual([]);
    expect(approvalPromptViewProblems({ organization: "t", action: "a.b", target: null, amount_minor: null })).toEqual(["missing_currency"]);
    expect(approvalPromptViewProblems({ organization: "t", action: "a.b", target: null, amount_minor: null, currency: null, parameters: { to: "x" } })).toEqual(["unexpected_parameters"]);
    expect(approvalPromptViewProblems(null)).toEqual(["not_an_object"]);
    expect(approvalPromptViewProblems([])).toEqual(["not_an_object"]);
  });
});

describe("H: revisjon", () => {
  it("typene er faste", () => {
    expect(COMPANY_LOCK_AUDIT_TYPES).toEqual({
      would_deny: "company_lock.would_deny", denied: "company_lock.denied", prompt_issued: "approval_prompt.issued", prompt_rate_limited: "approval_prompt.rate_limited",
      prompt_suppressed: "approval_prompt.suppressed", policy_published: "company_lock.policy_published", tier_set: "company_lock.tier_set"
    });
  });
  it("nyttelasten har kun faste koder (ukjent blir unknown, aldri en rå verdi)", () => {
    const decision = evaluateCompanyLock(input({ idle_s: 300 }));
    expect(companyLockAuditPayload({ mode: "enforce", surface: "verify", event: "request", decision })).toEqual({
      mode: "enforce", surface: "verify", event: "request", tier: "elevated", tier_unknown: false, decision: "lock", reason: "idle_exceeded"
    });
    const dirty = companyLockAuditPayload({ mode: "observe", surface: "x" as "verify", event: "y" as "open", decision: { decision: "z" as "lock", reason: "hemmelig" as "allowed", client: "allow", tier: "w" as "high", tier_unknown: true } });
    expect(dirty).toEqual({ mode: "observe", surface: "unknown", event: "unknown", tier: "unknown", tier_unknown: true, decision: "unknown", reason: "unknown" });
    expect(JSON.stringify(dirty)).not.toContain("hemmelig");
  });
});

describe("I: additive utvidelser av MC-3-kontraktene (lukkede lister, ingen orakel)", () => {
  it("de to nye interne grant-grunnene står SIST i grant-kontrakten (indeks 13 og 14) og er nøyaktig `COMPANY_LOCK_GRANT_DENIAL_REASONS`", () => {
    expect([...COMPANY_LOCK_GRANT_DENIAL_REASONS]).toEqual(["grant_company_locked", "grant_company_step_up"]);
    expect([...SessionGrantDenialReasonSchema.options.slice(13)]).toEqual([...COMPANY_LOCK_GRANT_DENIAL_REASONS]);
    for (const reason of COMPANY_LOCK_GRANT_DENIAL_REASONS) expect(SessionGrantDenialReasonSchema.safeParse(reason).success, reason).toBe(true);
  });
  it("klienten får ALDRI hvorfor: begge grunnene blir `reauthorization_required` (samme som alle andre interne grunner), og ordene røper hverken lås, nivå eller org", () => {
    for (const reason of COMPANY_LOCK_GRANT_DENIAL_REASONS) {
      const client = clientSafeGrantReason(reason);
      expect(client, reason).toBe(REAUTHORIZATION_REQUIRED);
      expect(client).not.toMatch(/lock|tier|company|step|org/i);
      expect(ClientGrantDenialReasonSchema.safeParse(client).success, reason).toBe(true);
      expect(ClientGrantDenialReasonSchema.safeParse(reason).success, reason).toBe(false);
    }
    expect(INTERNAL_GRANT_DENIAL_REASONS).toEqual(expect.arrayContaining([...COMPANY_LOCK_GRANT_DENIAL_REASONS]));
  });
  it("org-bytte: `company_locked` er en ny intern kode (sist i listen) som klienten ser som den nøytrale `switch_denied` (ingen orakel om at det er en lås); step-up er uendret den eneste handlingsbare", () => {
    expect([...ORG_SWITCH_DENIAL_CODES].slice(-1)).toEqual(["company_locked"]);
    expect(clientSafeSwitchCode("company_locked")).toBe("switch_denied");
    expect(clientSafeSwitchCode("step_up_required")).toBe("step_up_required");
    expect(clientSafeSwitchCode("idp_degraded")).toBe("idp_degraded");
  });
});
