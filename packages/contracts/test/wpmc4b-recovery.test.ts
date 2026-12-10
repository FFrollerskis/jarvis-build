import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  RECOVERY_APPROVAL_WINDOW_S,
  RECOVERY_AUDIT_TYPES,
  RECOVERY_CANCEL_TOKEN_RE,
  RECOVERY_COOLING_OFF_DEFAULT_S,
  RECOVERY_COOLING_OFF_FLOOR_S,
  RECOVERY_COOLING_OFF_MAX_S,
  RECOVERY_CONTACT_CHANGE_COOLING_OFF_S,
  RECOVERY_CONTACT_STATES,
  RECOVERY_INITIATION_CHANNELS,
  RECOVERY_KINDS,
  RECOVERY_MAX_LIFETIME_S,
  RECOVERY_NOTIFICATION_PURPOSES,
  RECOVERY_NOTIFICATION_ROLES,
  RECOVERY_OPEN_STATES,
  RECOVERY_RATE_DEFAULTS,
  RECOVERY_REASON_CODES,
  RECOVERY_SIGNAL_KINDS,
  RECOVERY_STATES,
  RECOVERY_TERMINAL_STATES,
  RECOVERY_TRANSITIONS,
  RecoveryMessageError,
  SELF_SERVICE_RECOVERY_KINDS,
  SUCCESSION_APPROVAL_WINDOW_S,
  SUCCESSION_COOLING_OFF_DEFAULT_S,
  SUCCESSION_COOLING_OFF_FLOOR_S,
  approvalsNeeded,
  configuredCoolingOffS,
  coolingOffSeconds,
  evaluateRecoveryRateLimits,
  evaluateRecoveryTransition,
  hashRecoveryCancelToken,
  isRecoveryKind,
  isRecoveryOpenState,
  isSelfServiceRecoveryKind,
  newRecoveryCancelToken,
  recoveryAuditPayload,
  recoveryConfigProblems,
  recoveryContactTransition,
  recoveryLifetimeSeconds,
  recoveryMode,
  recoveryRef,
  recoverySignalOf,
  recoveryTransition,
  renderRecoveryContactChangeMessage,
  renderRecoveryContactTestMessage,
  renderRecoveryMessage,
  type RecoveryKind,
  type RecoveryState,
  type RecoveryTransitionFacts
} from "../src/index.ts";

/** Hver rad er HÅNDSKREVET (aldri utledet av koden under test). */
const REC = "rec-0f0e0d0c-0b0a-0908-0706-050403020100";
const TOKEN = `rct_${"a1".repeat(24)}`;
const AT = "2026-12-03T06:00:00.123Z";

describe("A: flagget JARVIS_MC_RECOVERY (eksakte verdier) og oppstartsregler", () => {
  it.each([[undefined, "off"], ["", "off"], ["off", "off"], ["on", "on"], ["On", "off"], ["ON", "off"], [" on", "off"], ["on ", "off"], ["true", "off"], ["1", "off"], ["enforce", "off"]])("modus %j -> %s", (raw, expected) => {
    expect(recoveryMode({ JARVIS_MC_RECOVERY: raw })).toBe(expected);
  });

  it("usatt, tom og off er ok uten noe annet; en ukjent verdi er en oppstartsfeil (aldri verdien i meldingen)", () => {
    for (const raw of [undefined, "", "off"]) expect(recoveryConfigProblems({ JARVIS_MC_RECOVERY: raw })).toEqual([]);
    for (const raw of ["On", "ON", "true", "1", " on", "on ", "yes", "enforce", "x"]) expect(recoveryConfigProblems({ JARVIS_MC_RECOVERY: raw }), raw).toEqual(["recovery_mode_invalid"]);
    expect(JSON.stringify(recoveryConfigProblems({ JARVIS_MC_RECOVERY: "hemmelig-verdi" }))).not.toContain("hemmelig");
  });

  it("PÅ krever medlemskap v2 og device trust observe/enforce", () => {
    expect(recoveryConfigProblems({ JARVIS_MC_RECOVERY: "on" })).toEqual(["recovery_requires_membership_v2", "recovery_requires_device_trust"]);
    expect(recoveryConfigProblems({ JARVIS_MC_RECOVERY: "on", JARVIS_MC_MEMBERSHIP_V2: "true" })).toEqual(["recovery_requires_device_trust"]);
    expect(recoveryConfigProblems({ JARVIS_MC_RECOVERY: "on", JARVIS_MC_MEMBERSHIP_V2: "true", JARVIS_MC_DEVICE_TRUST: "off" })).toEqual(["recovery_requires_device_trust"]);
    expect(recoveryConfigProblems({ JARVIS_MC_RECOVERY: "on", JARVIS_MC_MEMBERSHIP_V2: "true", JARVIS_MC_DEVICE_TRUST: "observe" })).toEqual([]);
    expect(recoveryConfigProblems({ JARVIS_MC_RECOVERY: "on", JARVIS_MC_MEMBERSHIP_V2: "true", JARVIS_MC_DEVICE_TRUST: "enforce" })).toEqual([]);
    expect(recoveryConfigProblems({ JARVIS_MC_RECOVERY: "on", JARVIS_MC_MEMBERSHIP_V2: "1", JARVIS_MC_DEVICE_TRUST: "enforce" })).toEqual(["recovery_requires_membership_v2"]);
  });

  it("nedkjølingsvarigheten: heltall mellom gulvet (3600) og taket (2592000); ellers oppstartsfeil; usatt/tom = standard", () => {
    const base = { JARVIS_MC_RECOVERY: "on", JARVIS_MC_MEMBERSHIP_V2: "true", JARVIS_MC_DEVICE_TRUST: "enforce" };
    for (const ok of [undefined, "", "3600", "86400", "2592000"]) expect(recoveryConfigProblems({ ...base, JARVIS_MC_RECOVERY_COOLING_OFF_S: ok }), String(ok)).toEqual([]);
    for (const bad of ["3599", "2592001", "0", "-1", "1.5", "1e3", "abc", " 3600", "3600 ", "0x10", "9999999999"]) expect(recoveryConfigProblems({ ...base, JARVIS_MC_RECOVERY_COOLING_OFF_S: bad }), bad).toEqual(["recovery_cooling_off_invalid"]);
    expect(configuredCoolingOffS({ JARVIS_MC_RECOVERY_COOLING_OFF_S: "7200" })).toBe(7200);
    expect(configuredCoolingOffS({})).toBeNull();
    expect(configuredCoolingOffS({ JARVIS_MC_RECOVERY_COOLING_OFF_S: "" })).toBeNull();
    // AV leser ikke varigheten (en ugyldig verdi er ikke en feil før recovery slås PÅ).
    expect(recoveryConfigProblems({ JARVIS_MC_RECOVERY: "off", JARVIS_MC_RECOVERY_COOLING_OFF_S: "x" })).toEqual([]);
  });
});

describe("B: lukkede lister (håndskrevet)", () => {
  it("kindene, tilstandene og kanalene er nøyaktig disse", () => {
    expect([...RECOVERY_KINDS]).toEqual(["lost_device", "new_passkey", "account_recovery", "succession"]);
    expect([...SELF_SERVICE_RECOVERY_KINDS]).toEqual(["lost_device", "new_passkey", "account_recovery"]);
    expect([...RECOVERY_STATES]).toEqual(["requested", "notifying", "cooling_off", "awaiting_approval", "approved", "completed", "denied", "cancelled", "expired", "blocked_notification"]);
    expect([...RECOVERY_OPEN_STATES]).toEqual(["requested", "notifying", "cooling_off", "awaiting_approval", "approved"]);
    expect([...RECOVERY_TERMINAL_STATES]).toEqual(["completed", "denied", "cancelled", "expired", "blocked_notification"]);
    expect([...RECOVERY_INITIATION_CHANNELS]).toEqual(["authenticated_session", "unauthenticated_web", "operator_cli"]);
    expect([...RECOVERY_NOTIFICATION_ROLES]).toEqual(["subject", "org_owner", "platform"]);
    expect([...RECOVERY_NOTIFICATION_PURPOSES]).toEqual(["requested", "cancelled", "approved", "completed", "succession_requested"]);
    expect([...RECOVERY_CONTACT_STATES]).toEqual(["pending_test", "pending_change", "active", "superseded", "removed"]);
  });

  it("succession er aldri en selvbetjent kind", () => {
    expect(isSelfServiceRecoveryKind("succession")).toBe(false);
    for (const kind of ["lost_device", "new_passkey", "account_recovery"]) expect(isSelfServiceRecoveryKind(kind)).toBe(true);
    for (const bad of [undefined, null, "", "Lost_Device", "lost_device ", 3, {}]) { expect(isRecoveryKind(bad)).toBe(false); expect(isSelfServiceRecoveryKind(bad)).toBe(false); }
  });

  it("åpne og terminale tilstander er disjunkte og dekker alle ti", () => {
    expect([...RECOVERY_OPEN_STATES, ...RECOVERY_TERMINAL_STATES].sort()).toEqual([...RECOVERY_STATES].sort());
    for (const s of RECOVERY_OPEN_STATES) expect(isRecoveryOpenState(s)).toBe(true);
    for (const s of RECOVERY_TERMINAL_STATES) expect(isRecoveryOpenState(s)).toBe(false);
    expect(isRecoveryOpenState("approved ")).toBe(false);
  });

  it("årsakskodene og signalene er lukkede, og alle er `^[a-z0-9_]+$`", () => {
    for (const code of RECOVERY_REASON_CODES) expect(code).toMatch(/^[a-z][a-z0-9_]*$/);
    expect(RECOVERY_REASON_CODES).toHaveLength(16);
    expect([...RECOVERY_SIGNAL_KINDS]).toEqual([
      "recovery_started", "recovery_cancelled", "recovery_denied", "recovery_completed", "recovery_expired", "recovery_blocked_notification", "recovery_rate_limited", "recovery_conflict", "recovery_approval_recorded",
      "contact_changed", "contact_change_cancelled", "succession_started", "succession_completed", "succession_simulated"
    ]);
  });

  it("revisjonstypene er faste", () => {
    expect(RECOVERY_AUDIT_TYPES).toEqual({
      requested: "recovery.requested", notified: "recovery.notified", cooling_off: "recovery.cooling_off", awaiting_approval: "recovery.awaiting_approval", cancelled: "recovery.cancelled", denied: "recovery.denied",
      approved: "recovery.approved", completed: "recovery.completed", blocked: "recovery.blocked", expired: "recovery.expired", rate_limited: "recovery.rate_limited",
      contact_changed: "recovery_contact.changed", contact_activated: "recovery_contact.activated", contact_change_cancelled: "recovery_contact.change_cancelled"
    });
  });
});

describe("C: tilstandsmaskinen (alle 10 x 10 par, håndskrevet fasit)", () => {
  /** Fasit: hver KANT i planen (K5), skrevet ut. Alt annet er ulovlig. */
  const LEGAL = new Set([
    "requested>notifying", "requested>cancelled", "requested>denied", "requested>expired",
    "notifying>cooling_off", "notifying>blocked_notification", "notifying>cancelled", "notifying>denied", "notifying>expired",
    "cooling_off>awaiting_approval", "cooling_off>cancelled", "cooling_off>denied", "cooling_off>expired",
    "awaiting_approval>approved", "awaiting_approval>cancelled", "awaiting_approval>denied", "awaiting_approval>expired",
    "approved>completed", "approved>cancelled", "approved>denied", "approved>expired"
  ]);
  const OPEN = new Set(["requested", "notifying", "cooling_off", "awaiting_approval", "approved"]);

  it("nøyaktig 21 lovlige kanter; ingen annen kombinasjon av de 100 parene er lovlig", () => {
    expect(LEGAL.size).toBe(21);
    let legal = 0;
    for (const from of RECOVERY_STATES) for (const to of RECOVERY_STATES) {
      const verdict = recoveryTransition(from, to);
      expect(verdict.ok, `${from} -> ${to}`).toBe(LEGAL.has(`${from}>${to}`));
      if (verdict.ok) legal += 1;
    }
    expect(legal).toBe(21);
  });

  it("årsakskoden for en ulovlig kant er presis: ukjent tilstand, terminal kilde, samme tilstand, ellers ulovlig overgang", () => {
    for (const from of RECOVERY_STATES) for (const to of RECOVERY_STATES) {
      const verdict = recoveryTransition(from, to);
      if (verdict.ok) continue;
      expect(verdict.code, `${from} -> ${to}`).toBe(!OPEN.has(from) ? "terminal_state" : from === to ? "same_state" : "illegal_transition");
    }
    for (const bad of [undefined, null, "", "Requested", "requested ", 1, {}, "done"]) {
      expect(recoveryTransition(bad, "notifying")).toEqual({ ok: false, code: "unknown_state" });
      expect(recoveryTransition("requested", bad)).toEqual({ ok: false, code: "unknown_state" });
    }
  });

  it("terminale tilstander har INGEN utgående kanter (heller ikke til seg selv), og hver åpen tilstand kan avbrytes, avslås og utløpe", () => {
    for (const s of RECOVERY_TERMINAL_STATES) expect(RECOVERY_TRANSITIONS[s]).toEqual([]);
    for (const s of RECOVERY_OPEN_STATES) for (const side of ["cancelled", "denied", "expired"] as const) expect(RECOVERY_TRANSITIONS[s]).toContain(side);
    expect(RECOVERY_TRANSITIONS.requested).not.toContain("completed");
    expect(RECOVERY_TRANSITIONS.approved).not.toContain("blocked_notification");
    expect(RECOVERY_TRANSITIONS.notifying).toContain("blocked_notification");
  });

  it("den lineære stien er den eneste veien til `completed` (ingen hopp): requested -> notifying -> cooling_off -> awaiting_approval -> approved -> completed", () => {
    const path: RecoveryState[] = ["requested", "notifying", "cooling_off", "awaiting_approval", "approved", "completed"];
    for (let i = 0; i < path.length - 1; i += 1) expect(recoveryTransition(path[i], path[i + 1]).ok).toBe(true);
    for (let i = 0; i < path.length; i += 1) for (let j = i + 2; j < path.length; j += 1) expect(recoveryTransition(path[i], path[j]).ok, `${path[i]} -> ${path[j]}`).toBe(false);
  });
});

describe("D: forutsetningene per målets tilstand (samme regler som databasetriggeren)", () => {
  const NOW = Date.parse("2026-12-03T06:00:00.000Z");
  const facts = (patch: Partial<RecoveryTransitionFacts> & { from: RecoveryState; to: RecoveryState }): RecoveryTransitionFacts => ({
    kind: "lost_device", now_ms: NOW, expires_at_ms: NOW + 10_000, cooling_off_until_ms: NOW - 1, notifications: { delivered: 1, undelivered: 0 },
    approvals: { approve: 1, deny: 0, non_custodian_approve: 1 }, completion: { action: "issue_enrollment_ticket", result: "ok" }, ...patch
  });

  it("utløp: kun når utløpstidspunktet er nådd (>=; ±1 ms)", () => {
    expect(evaluateRecoveryTransition(facts({ from: "cooling_off", to: "expired", now_ms: NOW, expires_at_ms: NOW + 1 }))).toEqual({ ok: false, code: "expiry_not_reached" });
    expect(evaluateRecoveryTransition(facts({ from: "cooling_off", to: "expired", now_ms: NOW, expires_at_ms: NOW }))).toEqual({ ok: true });
    expect(evaluateRecoveryTransition(facts({ from: "cooling_off", to: "expired", now_ms: NOW, expires_at_ms: NOW - 1 }))).toEqual({ ok: true });
  });

  it("cooling_off: varslene må være levert (ingen i kø/feilet, minst ett levert)", () => {
    expect(evaluateRecoveryTransition(facts({ from: "notifying", to: "cooling_off" }))).toEqual({ ok: true });
    expect(evaluateRecoveryTransition(facts({ from: "notifying", to: "cooling_off", notifications: { delivered: 0, undelivered: 0 } }))).toEqual({ ok: false, code: "notifications_not_delivered" });
    expect(evaluateRecoveryTransition(facts({ from: "notifying", to: "cooling_off", notifications: { delivered: 3, undelivered: 1 } }))).toEqual({ ok: false, code: "notifications_not_delivered" });
    expect(evaluateRecoveryTransition(facts({ from: "notifying", to: "cooling_off", notifications: { delivered: 0, undelivered: 2 } }))).toEqual({ ok: false, code: "notifications_not_delivered" });
  });

  it("awaiting_approval: nedkjølingen må være utløpt (>=; ±1 ms), og en manglende sluttid nekter", () => {
    expect(evaluateRecoveryTransition(facts({ from: "cooling_off", to: "awaiting_approval", cooling_off_until_ms: NOW + 1 }))).toEqual({ ok: false, code: "cooling_off_not_elapsed" });
    expect(evaluateRecoveryTransition(facts({ from: "cooling_off", to: "awaiting_approval", cooling_off_until_ms: NOW }))).toEqual({ ok: true });
    expect(evaluateRecoveryTransition(facts({ from: "cooling_off", to: "awaiting_approval", cooling_off_until_ms: NOW - 1 }))).toEqual({ ok: true });
    expect(evaluateRecoveryTransition(facts({ from: "cooling_off", to: "awaiting_approval", cooling_off_until_ms: null }))).toEqual({ ok: false, code: "cooling_off_not_elapsed" });
    expect(evaluateRecoveryTransition(facts({ from: "cooling_off", to: "awaiting_approval", cooling_off_until_ms: Number.NaN }))).toEqual({ ok: false, code: "cooling_off_not_elapsed" });
  });

  it("approved: vanlig recovery trenger 1, succession 2 distinkte custodians; et avslag blokkerer; succession godtar ikke en godkjenning fra en annen kategori", () => {
    expect(approvalsNeeded("lost_device")).toBe(1);
    expect(approvalsNeeded("new_passkey")).toBe(1);
    expect(approvalsNeeded("account_recovery")).toBe(1);
    expect(approvalsNeeded("succession")).toBe(2);
    expect(evaluateRecoveryTransition(facts({ from: "awaiting_approval", to: "approved", approvals: { approve: 1, deny: 0, non_custodian_approve: 1 } }))).toEqual({ ok: true });
    expect(evaluateRecoveryTransition(facts({ from: "awaiting_approval", to: "approved", approvals: { approve: 0, deny: 0, non_custodian_approve: 0 } }))).toEqual({ ok: false, code: "approvals_insufficient" });
    expect(evaluateRecoveryTransition(facts({ from: "awaiting_approval", to: "approved", approvals: { approve: 2, deny: 1, non_custodian_approve: 0 } }))).toEqual({ ok: false, code: "approvals_insufficient" });
    expect(evaluateRecoveryTransition(facts({ from: "awaiting_approval", to: "approved", kind: "succession", approvals: { approve: 1, deny: 0, non_custodian_approve: 0 } }))).toEqual({ ok: false, code: "approvals_insufficient" });
    expect(evaluateRecoveryTransition(facts({ from: "awaiting_approval", to: "approved", kind: "succession", approvals: { approve: 2, deny: 0, non_custodian_approve: 0 } }))).toEqual({ ok: true });
    expect(evaluateRecoveryTransition(facts({ from: "awaiting_approval", to: "approved", kind: "succession", approvals: { approve: 2, deny: 0, non_custodian_approve: 1 } }))).toEqual({ ok: false, code: "approvals_insufficient" });
  });

  it("completed: kun med en fullføringshandling OG resultatet ok", () => {
    expect(evaluateRecoveryTransition(facts({ from: "approved", to: "completed" }))).toEqual({ ok: true });
    expect(evaluateRecoveryTransition(facts({ from: "approved", to: "completed", completion: { action: null, result: "ok" } }))).toEqual({ ok: false, code: "completion_incomplete" });
    expect(evaluateRecoveryTransition(facts({ from: "approved", to: "completed", completion: { action: "reset_passkey", result: null } }))).toEqual({ ok: false, code: "completion_incomplete" });
    for (const result of ["ticket_failed", "idp_unavailable", "idp_failed", "membership_changed"] as const) {
      expect(evaluateRecoveryTransition(facts({ from: "approved", to: "completed", completion: { action: "reset_passkey", result } })), result).toEqual({ ok: false, code: "completion_incomplete" });
    }
  });

  it("avbrutt og avslått har ingen forutsetninger; kanten avgjør først (en ulovlig kant gir kantkoden, ikke forutsetningskoden)", () => {
    expect(evaluateRecoveryTransition(facts({ from: "cooling_off", to: "cancelled", notifications: { delivered: 0, undelivered: 0 } }))).toEqual({ ok: true });
    expect(evaluateRecoveryTransition(facts({ from: "awaiting_approval", to: "denied", approvals: { approve: 0, deny: 0, non_custodian_approve: 0 } }))).toEqual({ ok: true });
    expect(evaluateRecoveryTransition(facts({ from: "requested", to: "completed" }))).toEqual({ ok: false, code: "illegal_transition" });
    expect(evaluateRecoveryTransition(facts({ from: "completed", to: "cancelled" }))).toEqual({ ok: false, code: "terminal_state" });
    expect(evaluateRecoveryTransition(facts({ from: "requested", to: "notifying", now_ms: Number.NaN }))).toEqual({ ok: false, code: "illegal_transition" });
  });
});

describe("E: nedkjølingens gulv og levetid", () => {
  it("konstantene er pinnet: 1 t / 24 t gulv, 24 t / 72 t standard, 30 d tak, 7 d / 14 d godkjenningsvindu", () => {
    expect(RECOVERY_COOLING_OFF_FLOOR_S).toBe(3600);
    expect(SUCCESSION_COOLING_OFF_FLOOR_S).toBe(86_400);
    expect(RECOVERY_COOLING_OFF_DEFAULT_S).toBe(86_400);
    expect(SUCCESSION_COOLING_OFF_DEFAULT_S).toBe(259_200);
    expect(RECOVERY_COOLING_OFF_MAX_S).toBe(2_592_000);
    expect(RECOVERY_APPROVAL_WINDOW_S).toBe(604_800);
    expect(SUCCESSION_APPROVAL_WINDOW_S).toBe(1_209_600);
  });

  it("standard uten konfigurasjon; en vanlig recovery kan være 3600 men aldri 3599; succession aldri under 86400; aldri over 30 døgn", () => {
    expect(coolingOffSeconds("lost_device", null)).toEqual({ ok: true, seconds: 86_400 });
    expect(coolingOffSeconds("succession", null)).toEqual({ ok: true, seconds: 259_200 });
    expect(coolingOffSeconds("new_passkey", 3600)).toEqual({ ok: true, seconds: 3600 });
    expect(coolingOffSeconds("account_recovery", 3599)).toEqual({ ok: false, code: "cooling_off_below_floor" });
    expect(coolingOffSeconds("succession", 86_400)).toEqual({ ok: true, seconds: 86_400 });
    expect(coolingOffSeconds("succession", 86_399)).toEqual({ ok: false, code: "cooling_off_below_floor" });
    expect(coolingOffSeconds("succession", 3600)).toEqual({ ok: false, code: "cooling_off_below_floor" });
    expect(coolingOffSeconds("lost_device", 2_592_000)).toEqual({ ok: true, seconds: 2_592_000 });
    expect(coolingOffSeconds("lost_device", 2_592_001)).toEqual({ ok: false, code: "cooling_off_above_max" });
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 3600.5, -1]) expect(coolingOffSeconds("lost_device", bad).ok, String(bad)).toBe(false);
    expect(coolingOffSeconds("lost_device", Number.NaN)).toEqual({ ok: false, code: "cooling_off_invalid" });
  });

  it("levetiden er nedkjøling + godkjenningsvindu, aldri over databasens tak (60 døgn)", () => {
    expect(recoveryLifetimeSeconds("lost_device", 86_400)).toBe(86_400 + 604_800);
    expect(recoveryLifetimeSeconds("succession", 259_200)).toBe(259_200 + 1_209_600);
    expect(recoveryLifetimeSeconds("lost_device", 2_592_000)).toBe(2_592_000 + 604_800);
    for (const kind of RECOVERY_KINDS) expect(recoveryLifetimeSeconds(kind as RecoveryKind, 2_592_000)).toBeLessThanOrEqual(5_184_000);
  });

  it("taket på 60 døgn er en bokstavelig grense (ikke bare konstanten) og binder for en nedkjøling utenfor det konfigurerbare området; kontaktbyttet er 24 timer", () => {
    expect(RECOVERY_MAX_LIFETIME_S).toBe(60 * 86_400);
    expect(RECOVERY_CONTACT_CHANGE_COOLING_OFF_S).toBe(24 * 3_600);
    // 59 døgn nedkjøling + 7 døgn vindu = 66 døgn > 60: kuttes til nøyaktig 60 døgn (databasens CHECK ville ellers avvise raden)
    expect(recoveryLifetimeSeconds("lost_device", 59 * 86_400)).toBe(5_184_000);
    expect(recoveryLifetimeSeconds("succession", 59 * 86_400)).toBe(5_184_000);
    // rett under taket er uberørt
    expect(recoveryLifetimeSeconds("lost_device", 53 * 86_400)).toBe(60 * 86_400);
    expect(recoveryLifetimeSeconds("lost_device", 52 * 86_400)).toBe(59 * 86_400);
  });
});

describe("F: rategrenser (>= og pause, ±1)", () => {
  const limits = RECOVERY_RATE_DEFAULTS;
  const facts = (patch: Partial<{ subject_recent: number; source_recent: number; seconds_since_last_subject_attempt: number | null }> = {}) => ({ subject_recent: 0, source_recent: 0, seconds_since_last_subject_attempt: null, ...patch });

  it("standardene er pinnet (3 per subjekt per døgn, 5 per kilde per time, 600 s pause)", () => {
    expect(RECOVERY_RATE_DEFAULTS).toEqual({ per_subject: { max: 3, window_s: 86_400 }, per_source: { max: 5, window_s: 3_600 }, floor_pause_s: 600 });
  });

  it("subjekt: 2 er ok, 3 er nådd; kilde: 4 er ok, 5 er nådd", () => {
    expect(evaluateRecoveryRateLimits(facts({ subject_recent: 2 }))).toEqual({ ok: true });
    expect(evaluateRecoveryRateLimits(facts({ subject_recent: 3 }))).toEqual({ ok: false, code: "recovery_subject_rate_limited" });
    expect(evaluateRecoveryRateLimits(facts({ source_recent: 4 }))).toEqual({ ok: true });
    expect(evaluateRecoveryRateLimits(facts({ source_recent: 5 }))).toEqual({ ok: false, code: "recovery_source_rate_limited" });
  });

  it("pausen: under 600 s siden forrige forsøk er pause, 600 s og over er ok; ingen forrige er ok", () => {
    expect(evaluateRecoveryRateLimits(facts({ seconds_since_last_subject_attempt: 599.999 }))).toEqual({ ok: false, code: "recovery_pause" });
    expect(evaluateRecoveryRateLimits(facts({ seconds_since_last_subject_attempt: 600 }))).toEqual({ ok: true });
    expect(evaluateRecoveryRateLimits(facts({ seconds_since_last_subject_attempt: 0 }))).toEqual({ ok: false, code: "recovery_pause" });
    expect(evaluateRecoveryRateLimits(facts({ seconds_since_last_subject_attempt: null }))).toEqual({ ok: true });
  });

  it("rekkefølgen er pause, subjekt, kilde; ugyldige tall nekter (fail closed)", () => {
    expect(evaluateRecoveryRateLimits(facts({ subject_recent: 9, source_recent: 9, seconds_since_last_subject_attempt: 1 }))).toEqual({ ok: false, code: "recovery_pause" });
    expect(evaluateRecoveryRateLimits(facts({ subject_recent: 9, source_recent: 9 }))).toEqual({ ok: false, code: "recovery_subject_rate_limited" });
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(evaluateRecoveryRateLimits(facts({ subject_recent: bad })).ok, `subject ${bad}`).toBe(false);
      expect(evaluateRecoveryRateLimits(facts({ source_recent: bad })).ok, `source ${bad}`).toBe(false);
    }
    expect(evaluateRecoveryRateLimits(facts({ seconds_since_last_subject_attempt: Number.NaN })).ok).toBe(false);
    expect(evaluateRecoveryRateLimits(facts({ subject_recent: 4 }), { ...limits, per_subject: { max: 5, window_s: 60 } })).toEqual({ ok: true });
  });
});

describe("G: engangs-token for avbrudd", () => {
  it("formen er `rct_` + 48 hex (192 bit), forskjellig hver gang, og hashen er sha256 (hex)", () => {
    const a = newRecoveryCancelToken();
    const b = newRecoveryCancelToken();
    expect(a).toMatch(RECOVERY_CANCEL_TOKEN_RE);
    expect(a).not.toBe(b);
    expect(hashRecoveryCancelToken(TOKEN)).toBe(createHash("sha256").update(TOKEN).digest("hex"));
    expect(hashRecoveryCancelToken(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashRecoveryCancelToken(a)).not.toBe(hashRecoveryCancelToken(b));
  });

  it.each([undefined, null, "", "rct_", `rct_${"a".repeat(47)}`, `rct_${"a".repeat(49)}`, `rct_${"A".repeat(48)}`, `rcx_${"a".repeat(48)}`, ` rct_${"a".repeat(48)}`, `rct_${"a".repeat(48)} `, `rct_${"g".repeat(48)}`, 5, {}])("et ugyldig token (%j) gir ingen hash", (value) => {
    expect(hashRecoveryCancelToken(value)).toBeNull();
  });
});

describe("H: faste varselmaler (ren ASCII, én linje, ingen detaljer)", () => {
  const base = { kind: "lost_device" as const, recovery_id: REC, tenant_id: "t-org-1", occurred_at: AT };

  it("plattform og org-eier: fast mal uten tenant, person, enhet eller kontakt; referansen er en hash (aldri id-en)", () => {
    for (const role of ["platform", "org_owner"] as const) {
      const text = renderRecoveryMessage({ ...base, purpose: "requested", role });
      expect(text).toBe(`JARVIS GJENOPPRETTING; STARTET; type: lost_device; tid: 2026-12-03T06:00:00Z; ref: ${createHash("sha256").update(REC).digest("hex").slice(0, 12)}`);
      expect(text).not.toContain("t-org-1");
      expect(text).not.toContain(REC);
      expect(text).not.toMatch(/rct_/);
      expect(text).toMatch(/^[\x20-\x7e]{1,160}$/);
    }
  });

  it("subjektet får organisasjonen, recovery-id-en og avbryt-koden KUN ved opprettelse; ellers den korte malen", () => {
    expect(renderRecoveryMessage({ ...base, purpose: "requested", role: "subject", cancel_token: TOKEN })).toBe(
      `JARVIS GJENOPPRETTING; STARTET; type: lost_device; org: t-org-1; ref: ${REC}; avbryt-kode: ${TOKEN}; tid: 2026-12-03T06:00:00Z; ikke deg? avbryt na`
    );
    expect(renderRecoveryMessage({ ...base, kind: "succession", purpose: "succession_requested", role: "subject", cancel_token: TOKEN })).toContain("ARV STARTET");
    for (const purpose of ["cancelled", "approved", "completed"] as const) {
      const text = renderRecoveryMessage({ ...base, purpose, role: "subject" });
      expect(text).not.toContain("avbryt-kode");
      expect(text).not.toContain("t-org-1");
    }
  });

  it("hver hendelse har sin faste etikett", () => {
    const label = (purpose: (typeof RECOVERY_NOTIFICATION_PURPOSES)[number]) => renderRecoveryMessage({ ...base, purpose, role: "platform" }).split("; ")[1];
    expect(RECOVERY_NOTIFICATION_PURPOSES.map(label)).toEqual(["STARTET", "AVBRUTT", "GODKJENT", "FULLFORT", "ARV STARTET"]);
  });

  it("en ugyldig form kaster `RecoveryMessageError` (aldri en melding med rå verdier): id, tidspunkt, token, tenant, kind, rolle og hendelse", () => {
    const bad = (patch: Record<string, unknown>) => () => renderRecoveryMessage({ ...base, purpose: "requested", role: "subject", cancel_token: TOKEN, ...patch } as never);
    for (const patch of [
      { recovery_id: "rec-x" }, { recovery_id: `${REC} ` }, { occurred_at: "2026-12-03 06:00:00" }, { occurred_at: "2026-12-03T06:00:00+01:00" }, { occurred_at: "nope" }, { occurred_at: "2026-13-45T99:99:99Z" },
      { cancel_token: undefined }, { cancel_token: "rct_kort" }, { cancel_token: `${TOKEN}0` }, { tenant_id: "T-Org" }, { tenant_id: "t org" }, { tenant_id: "x" }, { tenant_id: "t-org-1\nfalsk" },
      { kind: "other" }, { role: "admin" }, { purpose: "other" }
    ]) expect(bad(patch), JSON.stringify(patch)).toThrow(RecoveryMessageError);
    // et token til en annen mottaker enn subjektet (eller for en annen hendelse) er en feil
    expect(() => renderRecoveryMessage({ ...base, purpose: "requested", role: "platform", cancel_token: TOKEN })).toThrow(RecoveryMessageError);
    expect(() => renderRecoveryMessage({ ...base, purpose: "cancelled", role: "subject", cancel_token: TOKEN })).toThrow(RecoveryMessageError);
    expect(() => renderRecoveryMessage(null as never)).toThrow(RecoveryMessageError);
  });

  it("kontaktmeldingene: testkoden (10 tegn Crockford) og endringsvarselet til den gamle kontakten har faste former", () => {
    expect(renderRecoveryContactTestMessage("7K3M9QWX2P")).toBe("JARVIS TEST av gjenopprettingskontakt; bekreftelseskode: 7K3M9QWX2P");
    for (const bad of ["", "7k3m9qwx2p", "7K3M9QWX2", "7K3M9QWX2PP", "7K3M9QWX2I", "7K3M9QWX2O", "7K3M9QWX2U", "7K3M9QWX2L"]) expect(() => renderRecoveryContactTestMessage(bad), bad).toThrow(RecoveryMessageError);
    const contact = "rcn-0f0e0d0c-0b0a-0908-0706-050403020100";
    expect(renderRecoveryContactChangeMessage({ occurred_at: AT, cancel_token: TOKEN, contact_id: contact })).toBe(`JARVIS GJENOPPRETTING; KONTAKT ENDRES; ref: ${contact}; avbryt-kode: ${TOKEN}; tid: 2026-12-03T06:00:00Z; ikke deg? avbryt na`);
    expect(() => renderRecoveryContactChangeMessage({ occurred_at: AT, cancel_token: "rct_x", contact_id: contact })).toThrow(RecoveryMessageError);
    expect(() => renderRecoveryContactChangeMessage({ occurred_at: AT, cancel_token: TOKEN, contact_id: "rcn-x" })).toThrow(RecoveryMessageError);
    expect(() => renderRecoveryContactChangeMessage({ occurred_at: "nope", cancel_token: TOKEN, contact_id: contact })).toThrow(RecoveryMessageError);
  });

  it("recoveryRef er de 12 første hex-tegnene av sha256", () => {
    expect(recoveryRef(REC)).toBe(createHash("sha256").update(REC).digest("hex").slice(0, 12));
    expect(recoveryRef(REC)).toHaveLength(12);
  });
});

describe("I: kontaktens tilstandsmaskin", () => {
  const LEGAL = new Set(["pending_test>active", "pending_test>removed", "pending_change>active", "pending_change>removed", "active>superseded", "active>removed"]);
  it("nøyaktig 6 lovlige kanter av 25 par; superseded og removed er terminale", () => {
    let legal = 0;
    for (const from of RECOVERY_CONTACT_STATES) for (const to of RECOVERY_CONTACT_STATES) {
      const verdict = recoveryContactTransition(from, to);
      expect(verdict.ok, `${from} -> ${to}`).toBe(LEGAL.has(`${from}>${to}`));
      if (verdict.ok) legal += 1;
    }
    expect(legal).toBe(6);
    expect(recoveryContactTransition("nope", "active")).toEqual({ ok: false, code: "unknown_state" });
    expect(recoveryContactTransition("active", undefined)).toEqual({ ok: false, code: "unknown_state" });
  });
});

describe("J: signaler og revisjonsnyttelast (kun faste koder)", () => {
  it("et signal har kun koder og id-er; ukjent kode blir `unknown`, ugyldig id utelates, og ingen rå verdi slipper gjennom", () => {
    const signal = recoverySignalOf("recovery_started", "t-org-1", "recovery_started", 1_000, { recovery_id: REC, person_id: "p-1", count: 2 });
    expect(signal).toEqual({ kind: "recovery_started", tenant_id: "t-org-1", at_ms: 1_000, code: "recovery_started", recovery_id: REC, person_id: "p-1", count: 2 });
    const dirty = recoverySignalOf("recovery_started", "t-org-1", "Ikke Kode! med mellomrom", 5, { recovery_id: "hemmelig", person_id: "", count: 1.5 });
    expect(dirty).toEqual({ kind: "recovery_started", tenant_id: "t-org-1", at_ms: 5, code: "unknown" });
    expect(JSON.stringify(dirty)).not.toContain("hemmelig");
  });

  it("revisjonsnyttelasten har kun lukkede verdier; alt ukjent er `unknown` og ingen mottaker, token eller kilde kan komme med", () => {
    expect(recoveryAuditPayload({ kind: "lost_device", state: "cooling_off", via: "authenticated_session", code: "notifications_delivered", recovery_id: REC, steps: ["platform_notified", "x"] })).toEqual({
      kind: "lost_device", state: "cooling_off", via: "authenticated_session", code: "notifications_delivered", recovery_id: REC, steps: ["platform_notified"]
    });
    const dirty = recoveryAuditPayload({ kind: "x", state: "y", via: "z", code: "Hemmelig Kode", recovery_id: TOKEN, steps: "ikke-liste" });
    expect(dirty).toEqual({ kind: "unknown", state: "unknown", via: "unknown", code: "unknown", recovery_id: "unknown", steps: [] });
    expect(JSON.stringify(dirty)).not.toMatch(/Hemmelig|rct_/);
    expect(recoveryAuditPayload({ kind: "succession", state: "requested" })).toEqual({ kind: "succession", state: "requested" });
  });
});
