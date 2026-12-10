import { describe, expect, it } from "vitest";
import {
  COMPANY_LOCK_DEFAULT_THRESHOLDS,
  COMPANY_LOCK_REASONS,
  NO_COMPANY_LOCK_RISK,
  UNAVAILABLE_COMPANY_LOCK_RISK,
  evaluateCompanyLock,
  type CompanyLockEvent,
  type CompanyLockInput,
  type CompanyLockRisk,
  type TierThresholds
} from "../src/index.ts";

/**
 * WP-MC4b fiks-runde 1 (B-M5 = A-L5, A-M4): risikoreglene i `evaluateCompanyLock` etter beslutningen «risikosignal krever step-up».
 *  1. et FERSKT signert step-up fjerner ALLE risk_*-årsaker (open, switch, resume, request; alle tier): en ny enhet er ikke lenger utestengt i 24 timer;
 *  2. uten et ferskt step-up (gammelt eller manglende) gjelder reglene som før (`request` med et gammelt step-up er den ene hendelsen der risiko kan nås);
 *  3. en risikokilde som SVIKTET (`unavailable`) er `step_up_required` i `high` (fail closed) og ignoreres i `elevated`; et ferskt step-up fjerner det også;
 *  4. et UAVHENGIG ORAKEL (skrevet fra reglene, ikke fra koden; samme teknikk som reviewer B) mot 20 000 tilfeldige tilfeller.
 */
const D = COMPANY_LOCK_DEFAULT_THRESHOLDS;
const risk = (patch: Partial<CompanyLockRisk> = {}): CompanyLockRisk => ({ ...NO_COMPANY_LOCK_RISK, ...patch });
const base = (tier: "elevated" | "high", over: Partial<CompanyLockInput> = {}): CompanyLockInput => ({
  tier, event: "request", auth_strength: "signed", step_up_age_s: 10, idle_s: 5, session_age_s: 20, device_trust: "trusted", risk: NO_COMPANY_LOCK_RISK, thresholds: D[tier], step_up_satisfied: true, ...over
});
const dec = (i: CompanyLockInput): string => {
  const r = evaluateCompanyLock(i);
  return `${r.decision}/${r.reason}`;
};
const EVENTS: readonly CompanyLockEvent[] = ["open", "switch", "resume", "request"];
/** Risiko som, uten et ferskt step-up, ville gitt en risikoårsak i den tieren og hendelsen (hver rad er håndskrevet). */
const RISKS: ReadonlyArray<{ label: string; risk: CompanyLockRisk; tier: "elevated" | "high"; events: readonly CompanyLockEvent[]; expected: string }> = [
  { label: "klasse D-avslag (elevated: 3)", risk: risk({ recent_class_d_denials: 3 }), tier: "elevated", events: EVENTS, expected: "step_up_required/risk_class_d_denials" },
  { label: "klasse D-avslag (high: 2 gir lås)", risk: risk({ recent_class_d_denials: 2 }), tier: "high", events: EVENTS, expected: "lock/risk_class_d_denials" },
  { label: "ny enhet (elevated: kun åpning/bytte)", risk: risk({ device_age_s: 60 }), tier: "elevated", events: ["open", "switch"], expected: "step_up_required/risk_new_device" },
  { label: "ny enhet (high: alltid)", risk: risk({ device_age_s: 60 }), tier: "high", events: EVENTS, expected: "step_up_required/risk_new_device" },
  { label: "trust-avslag (elevated: kun bytte)", risk: risk({ trust_would_deny_count: 5 }), tier: "elevated", events: ["switch"], expected: "step_up_required/risk_trust_denials" },
  { label: "trust-avslag (high: alltid)", risk: risk({ trust_would_deny_count: 3 }), tier: "high", events: EVENTS, expected: "step_up_required/risk_trust_denials" }
];

describe("A: et ferskt signert step-up fjerner risikoårsakene", () => {
  it("hver risikoårsak (alle tre) i hver tier og hendelse er `allow` med et ferskt step-up (alder under grensen), og gir årsaken uten et ferskt step-up", () => {
    let rows = 0;
    for (const row of RISKS) {
      for (const event of row.events) {
        const max = D[row.tier].step_up_max_age_s as number;
        const common = { event, risk: row.risk, idle_s: event === "open" ? null : 5, session_age_s: event === "open" ? null : 10 };
        // fersk: ett sekund under grensen (grensen er ekskluderende: `>=` er gammelt)
        expect(dec(base(row.tier, { ...common, step_up_age_s: max - 1 })), `${row.label} ${event} fersk`).toBe("allow/allowed");
        expect(dec(base(row.tier, { ...common, step_up_age_s: 0 })), `${row.label} ${event} alder 0`).toBe("allow/allowed");
        // gammelt eller manglende step-up: `switch` og `resume` stoppes av step-up-regelen FØR risikoen (step_up_stale / step_up_missing); `open` og `request` når risikoen
        const stale = dec(base(row.tier, { ...common, step_up_age_s: max }));
        const missing = dec(base(row.tier, { ...common, step_up_age_s: null }));
        if (event === "switch" || event === "resume") {
          expect(stale, `${row.label} ${event} nøyaktig ved grensen`).toBe("step_up_required/step_up_stale");
          expect(missing, `${row.label} ${event} uten step-up`).toBe("step_up_required/step_up_missing");
        } else {
          expect(stale, `${row.label} ${event} nøyaktig ved grensen er IKKE fersk`).toBe(row.expected);
          expect(missing, `${row.label} ${event} uten step-up`).toBe(row.expected);
          expect(dec(base(row.tier, { ...common, step_up_age_s: max + 1_000 })), `${row.label} ${event} gammelt`).toBe(row.expected);
        }
        rows += 1;
      }
    }
    // 4 + 4 (klasse D) + 2 + 4 (ny enhet) + 1 + 4 (trust-avslag) kombinasjoner av tier og hendelse
    expect(rows).toBe(19);
  });

  it("en NY enhet (yngre enn 24 timer) kan åpne en sesjon med et ferskt signert step-up i `high` og `elevated` (R5: ikke lenger utestengt), men en åpning uten step-up-bevis (alder ukjent) når risikoen", () => {
    for (const tier of ["elevated", "high"] as const) {
      expect(dec(base(tier, { event: "open", idle_s: null, session_age_s: null, step_up_age_s: 0, risk: risk({ device_age_s: 1 }) })), `${tier} open signert`).toBe("allow/allowed");
      expect(dec(base(tier, { event: "open", idle_s: null, session_age_s: null, step_up_age_s: null, risk: risk({ device_age_s: 1 }) })), `${tier} open uten alder`).toBe("step_up_required/risk_new_device");
    }
  });

  it("uten grense for step-up-alder (`null`) er et signert step-up med kjent alder alltid ferskt, og et step-up uten alder er det aldri", () => {
    const t: TierThresholds = { ...D.high, step_up_max_age_s: null };
    const r = risk({ device_age_s: 60 });
    expect(dec(base("high", { thresholds: t, step_up_age_s: 1_000_000, risk: r }))).toBe("allow/allowed");
    expect(dec(base("high", { thresholds: t, step_up_age_s: null, risk: r }))).toBe("step_up_required/risk_new_device");
  });

  it("rekkefølgen foran risikoen er uendret: lås, avgrensede step-up-regler og styrke går foran, og et ferskt step-up fjerner aldri dem", () => {
    const r = risk({ device_age_s: 60, recent_class_d_denials: 9, trust_would_deny_count: 9 });
    expect(dec(base("high", { auth_strength: "active", step_up_age_s: null, risk: r }))).toBe("step_up_required/auth_strength_insufficient");
    expect(dec(base("high", { idle_s: 120, risk: r }))).toBe("lock/idle_exceeded");
    expect(dec(base("high", { session_age_s: 600, risk: r }))).toBe("lock/max_session_exceeded");
    expect(dec(base("high", { device_trust: "limited", risk: r }))).toBe("lock/device_limited");
    expect(dec(base("high", { risk: risk({ ...r, recovery_open: true }) }))).toBe("lock/recovery_open");
    expect(dec(base("high", { event: "open", idle_s: null, session_age_s: null, step_up_satisfied: false, risk: r }))).toBe("step_up_required/switch_step_up");
  });

  it("`standard` er alltid allow, med eller uten risiko og med en sviktet kilde", () => {
    for (const r of [risk({ device_age_s: 1, recent_class_d_denials: 99 }), UNAVAILABLE_COMPANY_LOCK_RISK]) {
      expect(dec({ ...base("elevated"), tier: "standard", thresholds: D.standard, risk: r })).toBe("allow/standard_tier");
    }
  });
});

describe("B: en risikokilde som sviktet (`unavailable`) er fail closed i high og fail-open i elevated (A-M4)", () => {
  const gone = UNAVAILABLE_COMPANY_LOCK_RISK;
  it("konstanten har nullrisiko og `unavailable: true`; en kilde uten risiko er IKKE unavailable (uten en kilde er risikoen null)", () => {
    expect(gone).toEqual({ ...NO_COMPANY_LOCK_RISK, unavailable: true });
    expect(NO_COMPANY_LOCK_RISK.unavailable).toBeUndefined();
    expect(Object.isFrozen(gone)).toBe(true);
    expect(COMPANY_LOCK_REASONS).toContain("risk_source_unavailable");
  });

  it("high: uten et ferskt step-up er `unavailable` step_up_required/risk_source_unavailable (request med gammelt step-up, åpning uten alder); med et ferskt step-up fjernes den", () => {
    expect(dec(base("high", { step_up_age_s: 300, risk: gone }))).toBe("step_up_required/risk_source_unavailable");
    expect(dec(base("high", { step_up_age_s: 299, risk: gone }))).toBe("allow/allowed");
    expect(dec(base("high", { step_up_age_s: null, risk: gone }))).toBe("step_up_required/risk_source_unavailable");
    expect(dec(base("high", { event: "open", idle_s: null, session_age_s: null, step_up_age_s: null, risk: gone }))).toBe("step_up_required/risk_source_unavailable");
    expect(dec(base("high", { event: "open", idle_s: null, session_age_s: null, step_up_age_s: 0, risk: gone }))).toBe("allow/allowed");
  });

  it("elevated ignorerer flagget (fail-open; signalet sendes av tjenesten); en ukjent tier-verdi er high og dermed fail closed", () => {
    expect(dec(base("elevated", { step_up_age_s: 9_999, risk: gone }))).toBe("allow/allowed");
    expect(dec(base("elevated", { step_up_age_s: null, risk: gone }))).toBe("allow/allowed");
    expect(dec({ ...base("high", { step_up_age_s: 9_999, risk: gone }), tier: "ukjent" })).toBe("step_up_required/risk_source_unavailable");
    expect(evaluateCompanyLock({ ...base("high", { step_up_age_s: 9_999, risk: gone }), tier: "ukjent" }).tier_unknown).toBe(true);
  });

  it("`unavailable` går foran de andre risikoårsakene (kilden er ikke lesbar, så tellene er ikke til å stole på), og et ikke-boolsk flagg er ugyldig input", () => {
    expect(dec(base("high", { step_up_age_s: 9_999, risk: risk({ unavailable: true, recent_class_d_denials: 5, device_age_s: 1 }) }))).toBe("step_up_required/risk_source_unavailable");
    for (const bad of ["true", 1, null, {}]) {
      expect(dec(base("high", { risk: { ...NO_COMPANY_LOCK_RISK, unavailable: bad as unknown as boolean } })), String(bad)).toBe("deny/invalid_input");
    }
    expect(dec(base("high", { risk: { ...NO_COMPANY_LOCK_RISK, unavailable: false } }))).toBe("allow/allowed");
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// uavhengig orakel
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const nnum = (v: unknown): boolean => v === null || num(v);

/** Skrevet fra reglene (runbook 3.3), aldri fra koden: samme resultat som `evaluateCompanyLock` for ALLE inputs, inkludert ugyldige. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- orakelet mottar bevisst ugyldige og ikke-objekt-input (garbage in); å typet hvert felt ville bare duplisert evaluatoren
function oracle(i: any): { decision: string; reason: string; client: string; tier: string; unknown: boolean } {
  const raw = i?.tier;
  const known = raw === "standard" || raw === "elevated" || raw === "high";
  const tier = raw === null || raw === undefined ? "standard" : known ? raw : "high";
  const unknown = !(raw === null || raw === undefined || known);
  const client: Record<string, string> = { allow: "allow", step_up_required: "step_up_required", lock: "reauthorization_required", deny: "action_not_permitted" };
  const out = (decision: string, reason: string) => ({ decision, reason, client: client[decision] as string, tier, unknown });
  if (typeof i !== "object" || i === null) return { ...out("deny", "invalid_input"), tier: "high", unknown: true };
  const t = i.thresholds;
  const r = i.risk;
  const ev = i.event;
  const evOk = ev === "open" || ev === "switch" || ev === "resume" || ev === "request";
  const valid =
    evOk && typeof t === "object" && t !== null && typeof r === "object" && r !== null && nnum(i.step_up_age_s) && nnum(i.idle_s) && nnum(i.session_age_s) &&
    nnum(t.step_up_max_age_s) && nnum(t.idle_lock_s) && nnum(t.max_session_s) && nnum(t.risk_new_device_window_s) && nnum(t.risk_class_d_denials) && nnum(t.risk_trust_would_deny) && typeof t.switch_requires_step_up === "boolean" &&
    num(r.recent_class_d_denials) && num(r.trust_would_deny_count) && typeof r.recovery_open === "boolean" && nnum(r.device_age_s) && typeof i.step_up_satisfied === "boolean" && (r.unavailable === undefined || typeof r.unavailable === "boolean");
  if (!valid) return out("deny", "invalid_input");
  if (tier === "standard") return out("allow", "standard_tier");
  const openSwitch = ev === "open" || ev === "switch";
  if (i.device_trust === "limited") return out(openSwitch ? "deny" : "lock", "device_limited");
  if (i.device_trust !== "trusted") return out("deny", "device_revoked");
  if (r.recovery_open) return out(openSwitch ? "deny" : "lock", "recovery_open");
  if (ev !== "open" && i.session_age_s !== null && t.max_session_s !== null && i.session_age_s >= t.max_session_s) return out("lock", "max_session_exceeded");
  if (!openSwitch && i.idle_s !== null && t.idle_lock_s !== null && i.idle_s >= t.idle_lock_s) return out("lock", "idle_exceeded");
  if (openSwitch && t.switch_requires_step_up && !i.step_up_satisfied) return out("step_up_required", "switch_step_up");
  if (i.auth_strength !== "signed") return out("step_up_required", "auth_strength_insufficient");
  if ((ev === "switch" || ev === "resume") && t.step_up_max_age_s !== null) {
    if (i.step_up_age_s === null) return out("step_up_required", "step_up_missing");
    if (i.step_up_age_s >= t.step_up_max_age_s) return out("step_up_required", "step_up_stale");
  }
  // risiko: kun uten et ferskt signert step-up
  const fresh = i.step_up_age_s !== null && (t.step_up_max_age_s === null || i.step_up_age_s < t.step_up_max_age_s);
  if (!fresh) {
    if (r.unavailable === true && tier === "high") return out("step_up_required", "risk_source_unavailable");
    if (t.risk_class_d_denials !== null && r.recent_class_d_denials >= t.risk_class_d_denials) return out(tier === "high" ? "lock" : "step_up_required", "risk_class_d_denials");
    if (t.risk_new_device_window_s !== null && r.device_age_s !== null && r.device_age_s < t.risk_new_device_window_s && (tier === "high" || openSwitch)) return out("step_up_required", "risk_new_device");
    if (t.risk_trust_would_deny !== null && r.trust_would_deny_count >= t.risk_trust_would_deny && (tier === "high" || ev === "switch")) return out("step_up_required", "risk_trust_denials");
  }
  return out("allow", "allowed");
}

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T,>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
function nearThreshold(r: () => number, baseValue: number | null): number | null {
  if (r() < 0.12) return null;
  const b = baseValue ?? 300;
  return pick(r, [0, 1, b - 1, b, b + 1, b * 2, 1e9]);
}
const TIERS = ["standard", "elevated", "high", null, undefined, "x", "High", " high", "", "STANDARD", 5, {}] as const;
const EVENT_VALUES = ["open", "switch", "resume", "request", "bogus", undefined] as const;
const STRENGTHS = ["signed", "active", "passive", "x", null, undefined] as const;
const TRUSTS = ["trusted", "limited", "revoked", null, undefined, "x"] as const;

function randomInput(r: () => number): CompanyLockInput {
  const tier = pick(r, TIERS);
  const tierKey = (tier === "standard" || tier === "elevated" || tier === "high" ? tier : "high") as "standard" | "elevated" | "high";
  const baseThr: TierThresholds = r() < 0.7 ? D[tierKey] : D[pick(r, ["standard", "elevated", "high"] as const)];
  const thresholds: TierThresholds = {
    ...baseThr,
    step_up_max_age_s: r() < 0.5 ? baseThr.step_up_max_age_s : nearThreshold(r, baseThr.step_up_max_age_s),
    idle_lock_s: r() < 0.5 ? baseThr.idle_lock_s : nearThreshold(r, baseThr.idle_lock_s),
    max_session_s: r() < 0.5 ? baseThr.max_session_s : nearThreshold(r, baseThr.max_session_s),
    risk_new_device_window_s: r() < 0.5 ? baseThr.risk_new_device_window_s : nearThreshold(r, baseThr.risk_new_device_window_s),
    risk_class_d_denials: r() < 0.6 ? baseThr.risk_class_d_denials : r() < 0.3 ? null : pick(r, [0, 1, 2, 3, 4]),
    risk_trust_would_deny: r() < 0.6 ? baseThr.risk_trust_would_deny : r() < 0.3 ? null : pick(r, [0, 2, 3, 4, 5, 6]),
    switch_requires_step_up: r() < 0.7 ? baseThr.switch_requires_step_up : r() < 0.5
  };
  const bad = r() < 0.04;
  return {
    tier: tier as unknown,
    event: pick(r, EVENT_VALUES) as CompanyLockEvent,
    auth_strength: pick(r, STRENGTHS),
    step_up_age_s: bad ? (pick(r, [-1, Number.NaN, Number.POSITIVE_INFINITY, "5" as unknown as number]) as number) : nearThreshold(r, thresholds.step_up_max_age_s),
    idle_s: bad ? null : nearThreshold(r, thresholds.idle_lock_s),
    session_age_s: nearThreshold(r, thresholds.max_session_s),
    device_trust: pick(r, TRUSTS),
    risk: {
      recent_class_d_denials: pick(r, [0, 1, 2, 3, 4, 10]),
      recovery_open: r() < 0.12,
      device_age_s: r() < 0.2 ? null : pick(r, [0, 1, 86_399, 86_400, 86_401, 1e7]),
      trust_would_deny_count: pick(r, [0, 1, 2, 3, 4, 5, 6]),
      ...(r() < 0.25 ? { unavailable: pick(r, [true, false, "ja" as unknown as boolean]) } : {})
    },
    thresholds,
    step_up_satisfied: r() < 0.5
  };
}

describe("C: uavhengig orakel (decision, reason, client, tier, tier_unknown) mot 20 000 tilfeldige tilfeller", () => {
  it("evaluateCompanyLock gir NØYAKTIG orakelets svar for hvert tilfelle (gyldige og ugyldige, alle tier, hendelser, styrker, tillit, terskler og risiko inkl. unavailable)", () => {
    const r = rng(20261211);
    let mismatches = 0;
    const samples: unknown[] = [];
    const reasons = new Set<string>();
    for (let n = 0; n < 20_000; n += 1) {
      const input = randomInput(r);
      const got = evaluateCompanyLock(input);
      const want = oracle(input);
      reasons.add(got.reason);
      const same = got.decision === want.decision && got.reason === want.reason && got.client === want.client && got.tier === want.tier && got.tier_unknown === want.unknown;
      if (!same) {
        mismatches += 1;
        if (samples.length < 5) samples.push({ input, got, want });
      }
    }
    expect(mismatches, JSON.stringify(samples, null, 1)).toBe(0);
    // dekningen: ALLE årsakskodene er nådd av de tilfeldige tilfellene (ingen regel er død kode)
    for (const reason of COMPANY_LOCK_REASONS) expect(reasons.has(reason), `årsak ${reason} ble aldri nådd`).toBe(true);
  });
});
