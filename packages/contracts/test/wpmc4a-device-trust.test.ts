import { describe, expect, it } from "vitest";
import {
  ACTION_RISK_CLASSES, ACTOR_TRUST_SOURCE, ATTESTATION_VALUES, CLIENT_GRANT_DENIAL_REASONS, CLIENT_REPORTABLE_KINDS, ClientGrantDenialReasonSchema, DEFAULT_DEVICE_TRUST_POLICY, DEVICE_TRUST_ACTORS, DEVICE_TRUST_AUDIT_TYPES,
  DEVICE_TRUST_CLASS_TABLE, DEVICE_TRUST_DENIAL_REASONS, DEVICE_TRUST_MODES, DEVICE_TRUST_REASON_CODES, DEVICE_TRUST_REASON_STATE, DEVICE_TRUST_SIGNAL_KINDS, DEVICE_TRUST_SOURCES, DEVICE_TRUST_SOURCE_REASONS, DEVICE_TRUST_STATES, DeviceTrustPolicyInvalid,
  DeviceTrustSignalSchema, DevicePostureEvidenceSchema, DevicePostureReportSchema, ENROLLMENT_METHOD_VALUES, IdentityContextSchema, MC_DEVICE_TRUST_ENV, OS_FAMILIES, POSTURE_EVIDENCE_KINDS, POSTURE_KIND_SOURCES, POSTURE_SOURCES, POSTURE_SOURCE_RANK,
  POSTURE_VALUE_MAX_LENGTH, REAUTHORIZATION_REQUIRED, SIGNAL_REASON, SessionGrantDenialReasonSchema, assembleDeviceEvidence, classForAuthStrength, clientSafeGrantReason, compareVersions, deriveEnrollmentEvidence, deviceTrustConfigProblems,
  deviceTrustMode, evaluateDeviceTrust, evaluateGrantTrust, isDeviceTrustDenialReason, isDeviceTrustState, isLegalTrustTransition, isSafeTrustId, isValidPostureKindSource, isValidTrustSourceReason, parseDeviceTrustPolicy, postureBelowMinimum,
  trustDecisionAllowsGrant, trustTransitionAllowed, validatePostureValue, VoiceAuthorizationDenialReasonSchema,
  type ActionRiskClass, type DeviceTrustDecision, type DeviceTrustPolicy, type DevicePostureEvidence, type DeviceTrustState, type PostureEvidenceKind, type PostureSource
} from "@jarvis/contracts";

/**
 * WP-MC4a: rene kontraktegenskaper for device trust. Alle forventede tabeller er HÅNDSKREVET her (aldri utledet av implementasjonen), og hver grense er prøvd på millisekundet.
 *  A. flagg/oppstart · B. lukkede lister og (kilde, årsak)-parene · C. evidensverdier og -kilder · D. policy · E. evalueringen (tilstand x klasse x posture) · F. grant-grensen (styrke -> klasse) · G. tilstandsmaskinen (uttømmende)
 *  H. porter og signaler · I. klientsikre avslag (MC3-review I6) · J. IdentityContext er uendret.
 */
const NOW = 1_800_000_000_000;
const ev = (kind: PostureEvidenceKind, value: string, source: PostureSource, expiresAt: number, observedAt = NOW - 10_000): DevicePostureEvidence => ({ evidence_kind: kind, value, source, observed_at_ms: observedAt, expires_at_ms: expiresAt });
const ENROLLED = ev("enrollment_method", "enrollment_ticket", "server_observed", NOW + 60_000);
const policyWith = (patch: Partial<DeviceTrustPolicy>): DeviceTrustPolicy => ({ ...DEFAULT_DEVICE_TRUST_POLICY, ...patch });
const evaluate = (state: unknown, evidence: unknown, requiredFor: unknown, policy: DeviceTrustPolicy = DEFAULT_DEVICE_TRUST_POLICY, now = NOW) => evaluateDeviceTrust({ state, evidence, now, requiredFor, policy });

describe("A: flagg og oppstart (K8)", () => {
  it("modusparseren er EKSAKT: usatt og tom streng = off; observe/enforce slår på; alt annet er en feil og aldri en stille modus", () => {
    expect(MC_DEVICE_TRUST_ENV).toBe("JARVIS_MC_DEVICE_TRUST");
    expect([...DEVICE_TRUST_MODES]).toEqual(["off", "observe", "enforce"]);
    const table: Array<[string | undefined, string, boolean]> = [
      [undefined, "off", false], ["", "off", false], ["off", "off", false], ["observe", "observe", false], ["enforce", "enforce", false],
      [" off", "off", true], ["off ", "off", true], [" enforce", "off", true], ["enforce ", "off", true], ["Enforce", "off", true], ["ENFORCE", "off", true], ["Observe", "off", true], ["OFF", "off", true],
      ["true", "off", true], ["1", "off", true], ["on", "off", true], ["enforced", "off", true], ["observer", "off", true], ["false", "off", true], ["\u0000", "off", true], ["enforce\n", "off", true]
    ];
    for (const [raw, mode, invalid] of table) {
      const env = raw === undefined ? {} : { JARVIS_MC_DEVICE_TRUST: raw };
      expect(deviceTrustMode(env), JSON.stringify(raw)).toBe(mode);
      expect(deviceTrustConfigProblems(env), JSON.stringify(raw)).toEqual(invalid ? ["device_trust_mode_invalid"] : []);
    }
  });

  it("feilmeldingen bærer kun koden, aldri verdien", () => {
    // Fiks-runde 1 (A-L4): en hemmelighetslignende verdi bygges ved kjøring (aldri en literal som ser ut som et token i repoet; BUILD-RULES §0/§1).
    const tokenPrefix = ["gh", "p_"].join("");
    const secretLooking = `enforce-${tokenPrefix}${["0123456789", "abcdefghijklmnopqrstuvwxyz", "0123"].join("")}`;
    const problems = deviceTrustConfigProblems({ JARVIS_MC_DEVICE_TRUST: secretLooking });
    expect(JSON.stringify(problems)).not.toContain(tokenPrefix);
    expect(JSON.stringify(problems)).not.toContain(secretLooking);
  });

  it("andre variabler påvirker ikke modusen (kun ÉN ny variabel)", () => {
    expect(deviceTrustMode({ JARVIS_MC_ORG_SESSIONS: "true", JARVIS_MC_MEMBERSHIP_V2: "true", JARVIS_STEPUP_CHANNEL_BINDING: "enforce" })).toBe("off");
  });
});

describe("B: lukkede lister og (kilde, årsak)-parene", () => {
  it("listene er nøyaktig de i byggeordren (rekkefølgen er låst)", () => {
    expect([...DEVICE_TRUST_STATES]).toEqual(["trusted", "limited", "revoked"]);
    expect([...ACTION_RISK_CLASSES]).toEqual(["A", "B", "C", "D"]);
    expect([...DEVICE_TRUST_SOURCES]).toEqual(["default", "migration", "owner", "posture_policy", "signal", "revocation"]);
    expect([...POSTURE_EVIDENCE_KINDS]).toEqual(["app_version", "os_version", "attestation", "enrollment_method", "last_seen"]);
    expect([...POSTURE_SOURCES]).toEqual(["client_reported", "server_observed", "attested"]);
    expect([...DEVICE_TRUST_ACTORS]).toEqual(["device", "owner", "posture_policy", "signal", "revocation"]);
    expect([...DEVICE_TRUST_DENIAL_REASONS]).toEqual(["device_trust_limited", "device_trust_revoked", "device_posture_missing", "device_posture_stale"]);
    expect([...DEVICE_TRUST_SIGNAL_KINDS]).toEqual(["recovery_started", "login_anomaly", "stepup_anomaly", "org_tamper_suspected"]);
    expect(DEVICE_TRUST_REASON_CODES).toHaveLength(16);
    expect(new Set(DEVICE_TRUST_REASON_CODES).size).toBe(16);
  });

  it("(kilde, årsak): nøyaktig disse 16 parene er gyldige av 6 x 16 = 96 kombinasjoner", () => {
    const valid = new Set([
      "default:initial_enrollment", "migration:backfill_active", "migration:backfill_revoked", "owner:owner_downgraded", "owner:owner_restored",
      "posture_policy:app_version_below_minimum", "posture_policy:os_version_below_minimum", "posture_policy:posture_restored",
      "signal:recovery_started", "signal:login_anomaly", "signal:stepup_anomaly", "signal:org_tamper_suspected",
      "revocation:key_revoked", "revocation:legacy_null_key", "revocation:owner_revoked", "revocation:revoke_all"
    ]);
    let seen = 0;
    for (const source of DEVICE_TRUST_SOURCES) {
      for (const reason of DEVICE_TRUST_REASON_CODES) {
        seen += 1;
        expect(isValidTrustSourceReason(source, reason), `${source}:${reason}`).toBe(valid.has(`${source}:${reason}`));
      }
    }
    expect(seen).toBe(96);
    expect(valid.size).toBe(16);
    // hver årsak står i NØYAKTIG én kilde
    for (const reason of DEVICE_TRUST_REASON_CODES) expect(DEVICE_TRUST_SOURCES.filter((s) => (DEVICE_TRUST_SOURCE_REASONS[s] as readonly string[]).includes(reason)), reason).toHaveLength(1);
    for (const bad of [undefined, null, 1, {}, "", "__proto__", "constructor"]) {
      expect(isValidTrustSourceReason(bad, "key_revoked")).toBe(false);
      expect(isValidTrustSourceReason("revocation", bad)).toBe(false);
    }
  });

  it("hver årsak forklarer nøyaktig én tilstand (håndskrevet fasit), og `revoked` nås kun via kilden `revocation` (eller bakfyllingen)", () => {
    const want: Record<string, string> = {
      initial_enrollment: "trusted", backfill_active: "trusted", owner_restored: "trusted", posture_restored: "trusted",
      owner_downgraded: "limited", app_version_below_minimum: "limited", os_version_below_minimum: "limited", recovery_started: "limited", login_anomaly: "limited", stepup_anomaly: "limited", org_tamper_suspected: "limited",
      backfill_revoked: "revoked", key_revoked: "revoked", legacy_null_key: "revoked", owner_revoked: "revoked", revoke_all: "revoked"
    };
    expect(DEVICE_TRUST_REASON_STATE).toEqual(want);
    for (const source of DEVICE_TRUST_SOURCES) {
      if (source === "revocation" || source === "migration") continue;
      for (const reason of DEVICE_TRUST_SOURCE_REASONS[source]) expect(DEVICE_TRUST_REASON_STATE[reason], `${source}:${reason}`).not.toBe("revoked");
    }
    for (const reason of DEVICE_TRUST_SOURCE_REASONS.revocation) expect(DEVICE_TRUST_REASON_STATE[reason], reason).toBe("revoked");
  });

  it("signalene har nøyaktig sin egen årsakskode, og aktørene har nøyaktig sin egen kilde", () => {
    expect(SIGNAL_REASON).toEqual({ recovery_started: "recovery_started", login_anomaly: "login_anomaly", stepup_anomaly: "stepup_anomaly", org_tamper_suspected: "org_tamper_suspected" });
    for (const kind of DEVICE_TRUST_SIGNAL_KINDS) expect(isValidTrustSourceReason("signal", SIGNAL_REASON[kind])).toBe(true);
    expect(ACTOR_TRUST_SOURCE).toEqual({ owner: "owner", posture_policy: "posture_policy", signal: "signal", revocation: "revocation" });
  });

  it("revisjonstypene er faste og uten mellomrom/verdier", () => {
    expect(DEVICE_TRUST_AUDIT_TYPES).toEqual({ changed: "device.trust_changed", would_deny: "device.trust_would_deny", denied: "device.trust_denied", posture_recorded: "device.posture_recorded", devices_revoked_all: "owner_controls.devices_revoked_all" });
  });

  it("isDeviceTrustState og isDeviceTrustDenialReason er fail closed for alt som ikke er en kjent streng", () => {
    for (const s of DEVICE_TRUST_STATES) expect(isDeviceTrustState(s)).toBe(true);
    for (const bad of [undefined, null, 0, "", "Trusted", "TRUSTED", " trusted", "trusted ", "full", {}, [], "__proto__"]) expect(isDeviceTrustState(bad), String(bad)).toBe(false);
    for (const r of DEVICE_TRUST_DENIAL_REASONS) expect(isDeviceTrustDenialReason(r)).toBe(true);
    for (const bad of [undefined, null, "", "grant_revoked", "device_trust"]) expect(isDeviceTrustDenialReason(bad)).toBe(false);
  });
});

describe("C: evidensverdier og -kilder (ingen fritekst, ingen PII)", () => {
  it("app_version: punktdelt tall, maks fire deler à maks seks sifre", () => {
    for (const ok of ["1", "17", "17.2", "17.2.1", "1.2.3.4", "123456.123456.123456.123456", "0", "0.0.1", "007"]) expect(validatePostureValue("app_version", ok), ok).toBe(true);
    for (const bad of ["", "1.2.3.4.5", "1..2", ".1", "1.", "v1", "1.2a", "1.2-beta", "1234567", " 1", "1 ", "1.2\n", "١٢", "1,2", "x".repeat(41), "1.2.3.4.5.6.7.8.9.10.11"]) expect(validatePostureValue("app_version", bad), JSON.stringify(bad)).toBe(false);
  });

  it("os_version: familie:versjon fra en lukket liste", () => {
    for (const family of OS_FAMILIES) expect(validatePostureValue("os_version", `${family}:17.2.1`), family).toBe(true);
    for (const bad of ["17.2", "ios", "ios:", "ios:17.2.1.1.1", "iOS:17", "ios 17", "ios:17 ", "plan9:1", "ios:a", ":17", "ios::17", "other:", `ios:${"1".repeat(7)}`]) expect(validatePostureValue("os_version", bad), JSON.stringify(bad)).toBe(false);
  });

  it("attestation, enrollment_method og last_seen: kun lukkede ord", () => {
    expect([...ATTESTATION_VALUES]).toEqual(["passed", "failed"]);
    expect([...ENROLLMENT_METHOD_VALUES]).toEqual(["enrollment_ticket", "trusted_provisioning", "device_proof"]);
    for (const ok of ATTESTATION_VALUES) expect(validatePostureValue("attestation", ok)).toBe(true);
    for (const ok of ENROLLMENT_METHOD_VALUES) expect(validatePostureValue("enrollment_method", ok)).toBe(true);
    expect(validatePostureValue("last_seen", "seen")).toBe(true);
    for (const [kind, bad] of [["attestation", "ok"], ["attestation", "PASSED"], ["attestation", ""], ["enrollment_method", "ticket"], ["enrollment_method", "legacy_label"], ["last_seen", "2026-01-01"], ["last_seen", "Seen"]] as const) expect(validatePostureValue(kind, bad), `${kind}:${bad}`).toBe(false);
  });

  it("ukjent evidenstype og ikke-strenger er alltid ugyldige; verdien har et tak", () => {
    for (const kind of [undefined, null, "", "firmware", "__proto__", 1]) expect(validatePostureValue(kind, "1"), String(kind)).toBe(false);
    for (const value of [undefined, null, 1, true, {}, [], ["1"]]) expect(validatePostureValue("app_version", value)).toBe(false);
    expect(POSTURE_VALUE_MAX_LENGTH).toBe(40);
  });

  it("kilde per evidenstype: en klient kan KUN oppgi versjoner; innrullingsmåte og sist sett er server-observert; attestering er attestert", () => {
    expect(POSTURE_KIND_SOURCES).toEqual({
      app_version: ["client_reported", "server_observed", "attested"], os_version: ["client_reported", "server_observed", "attested"],
      attestation: ["attested"], enrollment_method: ["server_observed"], last_seen: ["server_observed"]
    });
    expect([...CLIENT_REPORTABLE_KINDS]).toEqual(["app_version", "os_version"]);
    for (const kind of POSTURE_EVIDENCE_KINDS) {
      for (const source of POSTURE_SOURCES) expect(isValidPostureKindSource(kind, source), `${kind}/${source}`).toBe(kind === "attestation" ? source === "attested" : kind === "enrollment_method" || kind === "last_seen" ? source === "server_observed" : true);
    }
    expect(isValidPostureKindSource("__proto__", "attested")).toBe(false);
    expect(isValidPostureKindSource("app_version", "__proto__")).toBe(false);
    expect(isValidPostureKindSource(undefined, undefined)).toBe(false);
    expect(POSTURE_SOURCE_RANK).toEqual({ client_reported: 1, server_observed: 2, attested: 3 });
  });

  it("DevicePostureEvidenceSchema er strict og krever gyldig verdi, lovlig kilde og utløp etter observasjon", () => {
    const ok = ev("app_version", "17.2.1", "client_reported", NOW + 1);
    expect(DevicePostureEvidenceSchema.safeParse(ok).success).toBe(true);
    expect(DevicePostureEvidenceSchema.safeParse({ ...ok, extra: 1 }).success).toBe(false);
    expect(DevicePostureEvidenceSchema.safeParse({ ...ok, value: "v17" }).success).toBe(false);
    expect(DevicePostureEvidenceSchema.safeParse({ ...ok, evidence_kind: "attestation", value: "passed", source: "client_reported" }).success).toBe(false);
    expect(DevicePostureEvidenceSchema.safeParse({ ...ok, expires_at_ms: ok.observed_at_ms }).success).toBe(false);
    expect(DevicePostureEvidenceSchema.safeParse({ ...ok, expires_at_ms: ok.observed_at_ms + 1 }).success).toBe(true);
    for (const bad of [{ observed_at_ms: -1 }, { observed_at_ms: 1.5 }, { expires_at_ms: 0 }, { expires_at_ms: Number.NaN }, { observed_at_ms: "1" }]) expect(DevicePostureEvidenceSchema.safeParse({ ...ok, ...bad }).success, JSON.stringify(bad)).toBe(false);
  });

  it("DevicePostureReportSchema: kun versjoner, minst én, ingen ukjente felt", () => {
    expect(DevicePostureReportSchema.safeParse({ app_version: "1.2.3" }).success).toBe(true);
    expect(DevicePostureReportSchema.safeParse({ os_version: "ios:17.2" }).success).toBe(true);
    expect(DevicePostureReportSchema.safeParse({ app_version: "1.2.3", os_version: "ios:17.2" }).success).toBe(true);
    for (const bad of [{}, { app_version: "1.2.3", extra: "x" }, { app_version: "v1" }, { os_version: "17.2" }, { enrollment_method: "device_proof" }, { attestation: "passed" }, { last_seen: "seen" }, { app_version: "x".repeat(300) }, null, [], "1.2.3"]) {
      expect(DevicePostureReportSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("compareVersions: tallvis, manglende deler er 0, ugyldig er null", () => {
    const table: Array<[string, string, number | null]> = [["1", "1", 0], ["1.0", "1", 0], ["1.0.0.0", "1", 0], ["1.2", "1.10", -1], ["1.10", "1.2", 1], ["2", "1.99.99.99", 1], ["17.2.1", "17.2", 1], ["0.9", "1", -1], ["9", "10", -1], ["007", "7", 0],
      // den KORTE versjonen først (mutant P27: manglende deler i `a` ble regnet som 1, ikke 0)
      ["1", "1.0", 0], ["1", "1.0.0.0", 0], ["17.2", "17.2.0", 0], ["1.2", "1.2.1", -1], ["17.2", "17.2.1", -1], ["1", "1.0.0.1", -1], ["2", "2.0.0.0", 0]];
    for (const [a, b, want] of table) expect(compareVersions(a, b), `${a} vs ${b}`).toBe(want);
    for (const [a, b] of [["", "1"], ["1", ""], ["a", "1"], ["1.2.3.4.5", "1"], [undefined, "1"], ["1", null], [1, 1]]) expect(compareVersions(a, b)).toBeNull();
  });
});

describe("D: policy (fail closed)", () => {
  it("standardpolicyen er gyldig og uendret ved rundtur; ingen minimumsversjoner er konfigurert", () => {
    expect(parseDeviceTrustPolicy(JSON.parse(JSON.stringify(DEFAULT_DEVICE_TRUST_POLICY)))).toEqual(DEFAULT_DEVICE_TRUST_POLICY);
    expect(DEFAULT_DEVICE_TRUST_POLICY.required_evidence).toEqual({ A: [], B: [], C: ["enrollment_method"], D: ["enrollment_method"] });
    expect(DEFAULT_DEVICE_TRUST_POLICY.min_source).toEqual({ A: "client_reported", B: "client_reported", C: "server_observed", D: "server_observed" });
    expect(DEFAULT_DEVICE_TRUST_POLICY.on_missing).toEqual({ A: "allow_limited", B: "allow_limited", C: "allow_limited", D: "deny" });
    expect(DEFAULT_DEVICE_TRUST_POLICY.min_app_version).toBeNull();
    expect(DEFAULT_DEVICE_TRUST_POLICY.min_os_version).toEqual({});
    expect(Object.isFrozen(DEFAULT_DEVICE_TRUST_POLICY)).toBe(true);
    expect(Object.isFrozen(DEFAULT_DEVICE_TRUST_POLICY.required_evidence)).toBe(true);
    expect(Object.isFrozen(DEFAULT_DEVICE_TRUST_POLICY.required_evidence.D)).toBe(true);
    expect(DEFAULT_DEVICE_TRUST_POLICY.evidence_ttl_ms).toEqual({ app_version: 604_800_000, os_version: 604_800_000, attestation: 86_400_000, enrollment_method: 31_536_000_000, last_seen: 86_400_000 });
  });

  it("en gyldig policy med minimumsversjoner godtas", () => {
    const p = parseDeviceTrustPolicy({ ...JSON.parse(JSON.stringify(DEFAULT_DEVICE_TRUST_POLICY)), min_app_version: "2.1", min_os_version: { ios: "17", macos: "14.2" } });
    expect(p.min_app_version).toBe("2.1");
    expect(p.min_os_version).toEqual({ ios: "17", macos: "14.2" });
  });

  it("ugyldige policyer kaster DeviceTrustPolicyInvalid uten å røpe verdier", () => {
    const base = JSON.parse(JSON.stringify(DEFAULT_DEVICE_TRUST_POLICY)) as Record<string, unknown>;
    const mutate = (patch: Record<string, unknown>): unknown => ({ ...base, ...patch });
    const bad: unknown[] = [
      null, 1, "x", [], {}, mutate({ extra: 1 }), mutate({ required_evidence: { A: [], B: [], C: [] } }), mutate({ required_evidence: { A: [], B: [], C: [], D: ["firmware"] } }),
      mutate({ required_evidence: { A: [], B: [], C: [], D: [], E: [] } }), mutate({ min_source: { A: "client_reported", B: "client_reported", C: "server_observed", D: "root" } }),
      mutate({ on_missing: { A: "allow", B: "allow", C: "allow", D: "allow" } }), mutate({ min_app_version: "v2" }), mutate({ min_app_version: 2 }), mutate({ min_os_version: { ios: "17.x" } }), mutate({ min_os_version: { plan9: "1" } }),
      mutate({ evidence_ttl_ms: { ...(base["evidence_ttl_ms"] as object), app_version: 59_999 } }), mutate({ evidence_ttl_ms: { ...(base["evidence_ttl_ms"] as object), app_version: 366 * 86_400_000 + 1 } }),
      mutate({ evidence_ttl_ms: { ...(base["evidence_ttl_ms"] as object), last_seen: 1.5 } }), mutate({ evidence_ttl_ms: { app_version: 60_000 } }),
      // umulig å oppfylle: innrullingsmåte leveres kun av en server-kilde (rang 2), men kravet krever attestert (rang 3)
      mutate({ min_source: { A: "client_reported", B: "client_reported", C: "server_observed", D: "attested" } })
    ];
    for (const raw of bad) {
      let thrown: unknown;
      try { parseDeviceTrustPolicy(raw); } catch (err) { thrown = err; }
      expect(thrown, JSON.stringify(raw)).toBeInstanceOf(DeviceTrustPolicyInvalid);
      expect((thrown as Error).message).toBe("device_trust_policy_invalid");
    }
  });

  it("en attestering kan kreves på høyeste kilde (attestert leverer attestering)", () => {
    const strict = parseDeviceTrustPolicy({ ...JSON.parse(JSON.stringify(DEFAULT_DEVICE_TRUST_POLICY)), required_evidence: { A: [], B: [], C: [], D: ["attestation"] }, min_source: { A: "client_reported", B: "client_reported", C: "client_reported", D: "attested" } });
    expect(strict.required_evidence.D).toEqual(["attestation"]);
  });
});

describe("E: evaluateDeviceTrust (K3)", () => {
  it("tilstand x klasse uten posture-krav (tabellen leses rad for rad)", () => {
    const noPosture = policyWith({ required_evidence: { A: [], B: [], C: [], D: [] } });
    const expected: Record<DeviceTrustState, Record<ActionRiskClass, [DeviceTrustDecision, string | null]>> = {
      trusted: { A: ["allow", null], B: ["allow", null], C: ["allow", null], D: ["allow", null] },
      limited: { A: ["allow_limited", "device_trust_limited"], B: ["deny", "device_trust_limited"], C: ["deny", "device_trust_limited"], D: ["deny", "device_trust_limited"] },
      revoked: { A: ["deny", "device_trust_revoked"], B: ["deny", "device_trust_revoked"], C: ["deny", "device_trust_revoked"], D: ["deny", "device_trust_revoked"] }
    };
    for (const state of DEVICE_TRUST_STATES) {
      for (const cls of ACTION_RISK_CLASSES) {
        const got = evaluate(state, [], cls, noPosture);
        expect([got.decision, got.reason], `${state}/${cls}`).toEqual(expected[state][cls]);
        expect(DEVICE_TRUST_CLASS_TABLE[state][cls], `tabell ${state}/${cls}`).toEqual({ decision: expected[state][cls][0], reason: expected[state][cls][1] });
      }
    }
  });

  it("`limited` betyr kun klasse A: aldri B, C eller D (og dermed aldri finans eller nye connections); `revoked` nektes alltid", () => {
    expect(evaluate("limited", [ENROLLED], "A").decision).toBe("allow_limited");
    for (const cls of ["B", "C", "D"] as const) expect(evaluate("limited", [ENROLLED], cls).decision, cls).toBe("deny");
    for (const cls of ACTION_RISK_CLASSES) expect(evaluate("revoked", [ENROLLED], cls).decision, cls).toBe("deny");
  });

  it("standardpolicy, trusted: A og B krever ingen posture; C uten innrullingsmåte er allow_limited, D uten er deny (device_posture_missing); med verifisert innrulling er alt allow", () => {
    for (const cls of ["A", "B"] as const) expect(evaluate("trusted", [], cls)).toMatchObject({ decision: "allow", reason: null });
    expect(evaluate("trusted", [], "C")).toMatchObject({ decision: "allow_limited", reason: "device_posture_missing", posture: { missing: ["enrollment_method"], stale: [], below_minimum: false } });
    expect(evaluate("trusted", [], "D")).toMatchObject({ decision: "deny", reason: "device_posture_missing", posture: { missing: ["enrollment_method"] } });
    for (const cls of ACTION_RISK_CLASSES) expect(evaluate("trusted", [ENROLLED], cls), cls).toMatchObject({ decision: "allow", reason: null });
  });

  it("posture-utløp på millisekundet: utløpsøyeblikket selv er utløpt (stale); ett ms før er fersk", () => {
    const at = (expires: number) => evaluate("trusted", [ev("enrollment_method", "enrollment_ticket", "server_observed", expires)], "D");
    expect(at(NOW + 1)).toMatchObject({ decision: "allow", reason: null });
    expect(at(NOW)).toMatchObject({ decision: "deny", reason: "device_posture_stale", posture: { stale: ["enrollment_method"], missing: [] } });
    expect(at(NOW - 1)).toMatchObject({ decision: "deny", reason: "device_posture_stale" });
    // samme grense for klasse C (allow_limited)
    expect(evaluate("trusted", [ev("enrollment_method", "enrollment_ticket", "server_observed", NOW)], "C")).toMatchObject({ decision: "allow_limited", reason: "device_posture_stale" });
    // now flytter grensen med nøyaktig 1 ms
    const e = [ev("enrollment_method", "enrollment_ticket", "server_observed", NOW + 5)];
    expect(evaluate("trusted", e, "D", DEFAULT_DEVICE_TRUST_POLICY, NOW + 4).decision).toBe("allow");
    expect(evaluate("trusted", e, "D", DEFAULT_DEVICE_TRUST_POLICY, NOW + 5).decision).toBe("deny");
    expect(evaluate("trusted", e, "D", DEFAULT_DEVICE_TRUST_POLICY, NOW + 6).decision).toBe("deny");
  });

  it("kilderang: klient-oppgitt alene oppfyller ikke en klasse som krever server-observert; server-observert og attestert gjør det", () => {
    const needsAppVersion = policyWith({ required_evidence: { A: [], B: [], C: [], D: ["app_version"] }, min_source: { A: "client_reported", B: "client_reported", C: "client_reported", D: "server_observed" } });
    const withSource = (source: PostureSource) => evaluate("trusted", [ev("app_version", "2.0", source, NOW + 1000)], "D", needsAppVersion);
    expect(withSource("client_reported")).toMatchObject({ decision: "deny", reason: "device_posture_missing" });
    expect(withSource("server_observed")).toMatchObject({ decision: "allow" });
    expect(withSource("attested")).toMatchObject({ decision: "allow" });
    const clientOk = policyWith({ ...needsAppVersion, min_source: { A: "client_reported", B: "client_reported", C: "client_reported", D: "client_reported" } });
    expect(evaluate("trusted", [ev("app_version", "2.0", "client_reported", NOW + 1000)], "D", clientOk).decision).toBe("allow");
  });

  it("en attestering teller kun når den er `passed`; en mislykket attestering er ikke evidens for kravet", () => {
    const needsAttestation = policyWith({ required_evidence: { A: [], B: [], C: [], D: ["attestation"] }, min_source: { A: "client_reported", B: "client_reported", C: "client_reported", D: "attested" } });
    expect(evaluate("trusted", [ev("attestation", "passed", "attested", NOW + 1000)], "D", needsAttestation).decision).toBe("allow");
    expect(evaluate("trusted", [ev("attestation", "failed", "attested", NOW + 1000)], "D", needsAttestation)).toMatchObject({ decision: "deny", reason: "device_posture_missing" });
    expect(evaluate("trusted", [], "D", needsAttestation)).toMatchObject({ decision: "deny", reason: "device_posture_missing" });
  });

  it("manglende og foreldet blandet: `missing` vinner som årsak; begge listes", () => {
    const two = policyWith({ required_evidence: { A: [], B: [], C: [], D: ["app_version", "os_version"] }, min_source: { A: "client_reported", B: "client_reported", C: "client_reported", D: "client_reported" } });
    const r = evaluate("trusted", [ev("os_version", "ios:17", "client_reported", NOW - 5)], "D", two);
    expect(r).toMatchObject({ decision: "deny", reason: "device_posture_missing", posture: { missing: ["app_version"], stale: ["os_version"] } });
    const onlyStale = evaluate("trusted", [ev("os_version", "ios:17", "client_reported", NOW - 5), ev("app_version", "2", "client_reported", NOW - 5)], "D", two);
    expect(onlyStale).toMatchObject({ reason: "device_posture_stale", posture: { missing: [], stale: ["app_version", "os_version"] } });
  });

  it("minimum (regel b): fersk evidens under konfigurert minimum gir limited-oppførsel; lik minimum, over, utløpt eller uten policy-minimum gir det ikke", () => {
    const minApp = policyWith({ min_app_version: "2.1" });
    const app = (v: string, expires = NOW + 1000) => [ENROLLED, ev("app_version", v, "client_reported", expires)];
    expect(evaluate("trusted", app("2.0.9"), "A", minApp)).toMatchObject({ decision: "allow_limited", reason: "device_trust_limited", posture: { below_minimum: true } });
    for (const cls of ["B", "C", "D"] as const) expect(evaluate("trusted", app("2.0.9"), cls, minApp), cls).toMatchObject({ decision: "deny", reason: "device_trust_limited" });
    expect(evaluate("trusted", app("2.1"), "D", minApp).decision).toBe("allow");
    expect(evaluate("trusted", app("2.1.0.0"), "D", minApp).decision).toBe("allow");
    expect(evaluate("trusted", app("3"), "D", minApp).decision).toBe("allow");
    expect(evaluate("trusted", app("1", NOW), "D", minApp).decision).toBe("allow"); // utløpt evidens vurderes ikke mot minimum
    expect(evaluate("trusted", app("1"), "D").decision).toBe("allow"); // ingen minimum konfigurert
    const minOs = policyWith({ min_os_version: { ios: "17.1", macos: "14" } });
    const os = (v: string) => [ENROLLED, ev("os_version", v, "client_reported", NOW + 1000)];
    expect(evaluate("trusted", os("ios:17.0.9"), "D", minOs)).toMatchObject({ decision: "deny", reason: "device_trust_limited" });
    expect(evaluate("trusted", os("ios:17.1"), "D", minOs).decision).toBe("allow");
    expect(evaluate("trusted", os("macos:13.9"), "D", minOs).decision).toBe("deny");
    expect(evaluate("trusted", os("windows:1"), "D", minOs).decision).toBe("allow"); // ingen minimum for familien
    expect(postureBelowMinimum([ev("app_version", "1", "client_reported", NOW + 1), ev("os_version", "ios:16", "client_reported", NOW + 1)], policyWith({ min_app_version: "2", min_os_version: { ios: "17" } }), NOW)).toEqual({ below: true, kinds: ["app_version", "os_version"] });
  });

  it("minimum-grensen på millisekundet: evidens som utløper nå vurderes ikke mot minimum", () => {
    const minApp = policyWith({ min_app_version: "2" });
    expect(evaluate("trusted", [ENROLLED, ev("app_version", "1", "client_reported", NOW + 1)], "D", minApp).decision).toBe("deny");
    expect(evaluate("trusted", [ENROLLED, ev("app_version", "1", "client_reported", NOW)], "D", minApp).decision).toBe("allow");
  });

  it("fail closed: ukjent tilstand eller klasse nektes som revoked; ugyldig evidens teller aldri; now som ikke er et tall gjør all evidens utløpt", () => {
    for (const state of [undefined, null, "", "Trusted", "TRUSTED", "full", 1, {}, "__proto__"]) {
      for (const cls of ACTION_RISK_CLASSES) expect(evaluate(state, [ENROLLED], cls), `${String(state)}/${cls}`).toMatchObject({ decision: "deny", reason: "device_trust_revoked" });
    }
    for (const cls of [undefined, null, "", "a", "E", "AA", 1, "__proto__"]) expect(evaluate("trusted", [ENROLLED], cls), String(cls)).toMatchObject({ decision: "deny", reason: "device_trust_revoked" });
    for (const junk of [null, undefined, 1, "x", {}, [null], [1], [{}], [{ evidence_kind: "enrollment_method" }], [{ ...ENROLLED, value: "legacy_label" }], [{ ...ENROLLED, source: "client_reported" }], [{ ...ENROLLED, expires_at_ms: "9" }], [{ ...ENROLLED, extra: true }]]) {
      expect(evaluate("trusted", junk, "D"), JSON.stringify(junk)).toMatchObject({ decision: "deny", reason: "device_posture_missing" });
    }
    for (const now of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(evaluate("trusted", [ENROLLED], "D", DEFAULT_DEVICE_TRUST_POLICY, now), String(now)).toMatchObject({ decision: "deny", reason: "device_posture_stale" });
      expect(evaluate("trusted", [ENROLLED], "A", DEFAULT_DEVICE_TRUST_POLICY, now).decision).toBe("allow");
    }
  });

  it("evalueringen kaster aldri, uansett hva evidensen er (fuzz over blandede former)", () => {
    const shapes: unknown[] = [null, undefined, 0, "", "x", [], {}, [[]], [{}], [{ a: 1 }], [ENROLLED], [ENROLLED, null, ENROLLED], Object.create(null), new Date(0), () => 1, Symbol.iterator.toString()];
    for (const state of [...DEVICE_TRUST_STATES, "x", null]) for (const cls of [...ACTION_RISK_CLASSES, "x", null]) for (const shape of shapes) {
      const r = evaluate(state, shape, cls);
      expect(["allow", "allow_limited", "deny"]).toContain(r.decision);
    }
  });

  it("årsaken er alltid en intern kode og er null kun for allow", () => {
    for (const state of [...DEVICE_TRUST_STATES, "x"]) for (const cls of ACTION_RISK_CLASSES) for (const evidence of [[], [ENROLLED]]) {
      const r = evaluate(state, evidence, cls);
      if (r.decision === "allow") expect(r.reason).toBeNull();
      else expect(DEVICE_TRUST_DENIAL_REASONS).toContain(r.reason);
    }
  });
});

describe("F: grant-grensen (styrke -> klasse -> vedtak)", () => {
  it("styrke -> klasse: passive = A, active = B, signed = D, alt annet = D (fail closed)", () => {
    expect(classForAuthStrength("passive")).toBe("A");
    expect(classForAuthStrength("active")).toBe("B");
    expect(classForAuthStrength("signed")).toBe("D");
    for (const bad of [undefined, null, "", "Signed", "PASSIVE", "strong", 1, {}]) expect(classForAuthStrength(bad), String(bad)).toBe("D");
  });

  it("vedtak -> grant: allow gir alltid grant; allow_limited kun for klasse A; deny aldri", () => {
    const want = (d: DeviceTrustDecision, c: ActionRiskClass): boolean => (d === "allow" ? true : d === "allow_limited" ? c === "A" : false);
    for (const d of ["allow", "allow_limited", "deny"] as const) for (const c of ACTION_RISK_CLASSES) expect(trustDecisionAllowsGrant(d, c), `${d}/${c}`).toBe(want(d, c));
  });

  it("evaluateGrantTrust: hver (tilstand, styrke, typekilde)-kombinasjon mot en håndskrevet fasit", () => {
    const sources = ["enrollment_ticket", "trusted_provisioning", "legacy_label", "unclassified", "bogus", null, undefined];
    const verified = new Set(["enrollment_ticket", "trusted_provisioning"]);
    for (const source of sources) {
      for (const strength of ["passive", "active", "signed", "bogus"]) {
        // trusted
        const t = evaluateGrantTrust({ state: "trusted", device_kind_source: source, evidence: [] }, strength, NOW, DEFAULT_DEVICE_TRUST_POLICY);
        const wantTrusted = strength === "passive" || strength === "active" ? true : verified.has(String(source));
        expect(t.allowed, `trusted ${String(source)}/${strength}`).toBe(wantTrusted);
        expect(t.class).toBe(classForAuthStrength(strength));
        // limited: kun passive (A)
        const l = evaluateGrantTrust({ state: "limited", device_kind_source: source, evidence: [] }, strength, NOW, DEFAULT_DEVICE_TRUST_POLICY);
        expect(l.allowed, `limited ${String(source)}/${strength}`).toBe(strength === "passive");
        // revoked: aldri
        expect(evaluateGrantTrust({ state: "revoked", device_kind_source: source, evidence: [] }, strength, NOW, DEFAULT_DEVICE_TRUST_POLICY).allowed, `revoked ${String(source)}/${strength}`).toBe(false);
      }
    }
  });

  it("innrullingsmåten er server-observert evidens utledet av typekilden, uten lagring: kun en eier-bekreftet kilde gir evidens", () => {
    expect(deriveEnrollmentEvidence("enrollment_ticket")).toMatchObject({ evidence_kind: "enrollment_method", value: "enrollment_ticket", source: "server_observed" });
    expect(deriveEnrollmentEvidence("trusted_provisioning")).toMatchObject({ evidence_kind: "enrollment_method", value: "trusted_provisioning", source: "server_observed" });
    for (const none of ["legacy_label", "unclassified", "", "Enrollment_Ticket", null, undefined, 1]) expect(deriveEnrollmentEvidence(none), String(none)).toBeNull();
    // utledet evidens utløper aldri og er gyldig evidens
    const derived = deriveEnrollmentEvidence("enrollment_ticket") as DevicePostureEvidence;
    expect(DevicePostureEvidenceSchema.safeParse(derived).success).toBe(true);
    expect(derived.expires_at_ms).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("assembleDeviceEvidence: lagret + utledet; ugyldige elementer droppes; ikke-liste gir kun utledet", () => {
    const stored = [ev("app_version", "1.2", "client_reported", NOW + 1), { junk: true }, null, "x"];
    expect(assembleDeviceEvidence(stored, "enrollment_ticket")).toHaveLength(2);
    expect(assembleDeviceEvidence(stored, "legacy_label")).toHaveLength(1);
    expect(assembleDeviceEvidence("nope", "trusted_provisioning")).toHaveLength(1);
    expect(assembleDeviceEvidence(undefined, "unclassified")).toEqual([]);
  });
});

describe("G: tilstandsmaskinen (uttømmende, uavhengig av implementasjonen)", () => {
  type Verdict = "ok" | "illegal_edge" | "revoked_is_terminal" | "actor_not_allowed" | "client_evidence_cannot_restore" | "unknown_state";
  /** Håndskrevet fasit: [fra][til][aktør][ikke-klient-evidens]. */
  function expected(from: DeviceTrustState, to: DeviceTrustState, actor: string, nonClient: boolean): Verdict {
    if (from === "revoked") return "revoked_is_terminal";
    if (from === to) return "illegal_edge";
    if (from === "trusted" && to === "limited") return actor === "owner" || actor === "posture_policy" || actor === "signal" ? "ok" : "actor_not_allowed";
    if (from === "limited" && to === "trusted") {
      if (actor === "owner") return "ok";
      if (actor === "posture_policy") return nonClient ? "ok" : "client_evidence_cannot_restore";
      return "actor_not_allowed";
    }
    // trusted/limited -> revoked
    return actor === "owner" || actor === "revocation" ? "ok" : "actor_not_allowed";
  }

  it("alle 90 kombinasjoner (fra x til x aktør x ikke-klient-evidens)", () => {
    let count = 0;
    for (const from of DEVICE_TRUST_STATES) for (const to of DEVICE_TRUST_STATES) for (const actor of DEVICE_TRUST_ACTORS) for (const nonClient of [false, true]) {
      const got = trustTransitionAllowed(from, to, actor, { nonClientEvidence: nonClient });
      const want = expected(from, to, actor, nonClient);
      expect(got.ok ? "ok" : got.code, `${from}->${to} av ${actor} (ikke-klient-evidens ${String(nonClient)})`).toBe(want);
      count += 1;
    }
    expect(count).toBe(90);
  });

  it("lovlige KANTER er nøyaktig fire; revoked er terminal og en tilstand til seg selv er ingen overgang", () => {
    const legal: string[] = [];
    for (const from of DEVICE_TRUST_STATES) for (const to of DEVICE_TRUST_STATES) if (isLegalTrustTransition(from, to)) legal.push(`${from}>${to}`);
    expect(legal.sort()).toEqual(["limited>revoked", "limited>trusted", "trusted>limited", "trusted>revoked"]);
    for (const to of DEVICE_TRUST_STATES) expect(isLegalTrustTransition("revoked", to), `revoked>${to}`).toBe(false);
    for (const s of DEVICE_TRUST_STATES) expect(isLegalTrustTransition(s, s), `${s}>${s}`).toBe(false);
  });

  it("enheten selv kan ALDRI endre sin egen tilstand (heller ikke med ikke-klient-evidens)", () => {
    for (const from of DEVICE_TRUST_STATES) for (const to of DEVICE_TRUST_STATES) for (const nonClient of [false, true]) {
      expect(trustTransitionAllowed(from, to, "device", { nonClientEvidence: nonClient }).ok, `${from}->${to}`).toBe(false);
    }
  });

  it("ukjente tilstander og aktører avvises (fail closed); mangler konteksten er evidensen klient-oppgitt", () => {
    for (const bad of [undefined, null, "", "x", "Trusted", 1]) {
      expect(trustTransitionAllowed(bad, "limited", "owner")).toEqual({ ok: false, code: "unknown_state" });
      expect(trustTransitionAllowed("trusted", bad, "owner")).toEqual({ ok: false, code: "unknown_state" });
    }
    for (const bad of [undefined, null, "", "admin", "OWNER", "__proto__", 1]) expect(trustTransitionAllowed("trusted", "limited", bad), String(bad)).toEqual({ ok: false, code: "actor_not_allowed" });
    expect(trustTransitionAllowed("limited", "trusted", "posture_policy")).toEqual({ ok: false, code: "client_evidence_cannot_restore" });
    expect(trustTransitionAllowed("limited", "trusted", "posture_policy", {})).toEqual({ ok: false, code: "client_evidence_cannot_restore" });
    expect(trustTransitionAllowed("limited", "trusted", "posture_policy", { nonClientEvidence: undefined } as unknown as { nonClientEvidence?: boolean })).toEqual({ ok: false, code: "client_evidence_cannot_restore" });
  });
});

describe("H: porter og signaler", () => {
  it("signalskjemaet er strict og tar kun de tre omfangene", () => {
    const ok = { kind: "recovery_started", tenant_id: "tenant-a", scope: { kind: "device", device_id: "dev-1" } };
    expect(DeviceTrustSignalSchema.safeParse(ok).success).toBe(true);
    expect(DeviceTrustSignalSchema.safeParse({ ...ok, scope: { kind: "person", person_id: "p-1" }, correlation: "rec_1" }).success).toBe(true);
    expect(DeviceTrustSignalSchema.safeParse({ ...ok, scope: { kind: "tenant" } }).success).toBe(true);
    // Fiks-runde 1 (A-M2): tenant/person/enhet er OPPSLAG og godtas som innrullingen godtar dem (ikke-tom, uten NUL); kun korrelasjonen (som SKRIVES) har den strenge grammatikken.
    for (const bad of [{ ...ok, kind: "other" }, { ...ok, extra: 1 }, { ...ok, tenant_id: "" }, { ...ok, tenant_id: 5 }, { ...ok, scope: { kind: "tenant", device_id: "x" } }, { ...ok, scope: { kind: "all" } }, { ...ok, scope: { kind: "device" } }, { ...ok, scope: { kind: "device", device_id: "" } }, { ...ok, scope: { kind: "person", person_id: "" } }, { ...ok, correlation: "a b" }, { ...ok, correlation: "x".repeat(65) }, { ...ok, tenant_id: `a${String.fromCharCode(0)}` }, { ...ok, scope: { kind: "device", device_id: `x${String.fromCharCode(0)}y` } }]) {
      expect(DeviceTrustSignalSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    for (const wide of [{ ...ok, tenant_id: "a b" }, { ...ok, scope: { kind: "device", device_id: "../x" } }, { ...ok, scope: { kind: "device", device_id: "x".repeat(5000) } }, { ...ok, scope: { kind: "person", person_id: "Min iPhone æøå" } }]) {
      expect(DeviceTrustSignalSchema.safeParse(wide).success, JSON.stringify(wide).slice(0, 80)).toBe(true);
    }
  });

  it("isSafeTrustId: ASCII-id uten mellomrom, kontrolltegn og stiangrep", () => {
    for (const ok of ["a", "dev-1", "tenant_a", "p:1", "A.b-c_d", "x".repeat(128)]) expect(isSafeTrustId(ok), ok).toBe(true);
    for (const bad of ["", "-a", "a b", "a\n", "../x", "x".repeat(129), "æ", undefined, null, 1]) expect(isSafeTrustId(bad), String(bad)).toBe(false);
  });
});

describe("I: klientsikre avslag (MC3-review I6)", () => {
  it("reauthorization_required er med i en lukket kontrakt-enum, og de seks eldre grunnene står først", () => {
    expect(REAUTHORIZATION_REQUIRED).toBe("reauthorization_required");
    expect([...CLIENT_GRANT_DENIAL_REASONS]).toEqual(["grant_malformed", "grant_not_found", "grant_expired", "grant_revoked", "device_authority_revoked", "channel_not_allowed_for_device_kind", "reauthorization_required"]);
    expect(ClientGrantDenialReasonSchema.safeParse("reauthorization_required").success).toBe(true);
    for (const bad of ["grant_membership_changed", "device_trust_limited", "", "x"]) expect(ClientGrantDenialReasonSchema.safeParse(bad).success, bad).toBe(false);
  });

  it("HVER interne grunn (alle 15, to av dem fra WP-MC4b) gir et medlem av klient-enumen; ingen av dem røper hvorfor", () => {
    expect(SessionGrantDenialReasonSchema.options).toHaveLength(15);
    for (const reason of SessionGrantDenialReasonSchema.options) {
      const client = clientSafeGrantReason(reason);
      expect(ClientGrantDenialReasonSchema.safeParse(client).success, `${reason} -> ${client}`).toBe(true);
    }
    for (const reason of DEVICE_TRUST_DENIAL_REASONS) {
      expect(clientSafeGrantReason(reason), reason).toBe("reauthorization_required");
      expect(clientSafeGrantReason(reason)).not.toMatch(/trust|posture|limited|revok|stale|missing|device/i);
    }
  });

  it("de fire device-trust-grunnene i grant-kontrakten er nøyaktig `DEVICE_TRUST_DENIAL_REASONS` (additivt, etter MC3-grunnene)", () => {
    // WP-MC4b la til to grunner ETTER disse (indeks 13 og 14); de fire device-trust-grunnene er fortsatt nøyaktig indeks 9-12.
    expect([...SessionGrantDenialReasonSchema.options.slice(9, 13)]).toEqual([...DEVICE_TRUST_DENIAL_REASONS]);
  });

  it("talegatewayens strenge svarskjema kjenner `reauthorization_required` (ellers ville et enforce-avslag blitt til «autoriteten utilgjengelig»), og INGEN av de interne device-trust-grunnene står der", () => {
    expect(VoiceAuthorizationDenialReasonSchema.safeParse(REAUTHORIZATION_REQUIRED).success).toBe(true);
    for (const reason of DEVICE_TRUST_DENIAL_REASONS) expect(VoiceAuthorizationDenialReasonSchema.safeParse(reason).success, reason).toBe(false);
    // Alle eldre grunner består uendret (additivt, `reauthorization_required` er siste).
    expect(VoiceAuthorizationDenialReasonSchema.options.at(-1)).toBe("reauthorization_required");
    expect(VoiceAuthorizationDenialReasonSchema.options).toContain("idp_degraded");
    expect(VoiceAuthorizationDenialReasonSchema.options).toContain("channel_not_allowed_for_device_kind");
  });
});

describe("J: IdentityContext er uendret (ingen nye nøkler)", () => {
  it("nøyaktig de tolv nøklene fra main/MC-3; device trust legger ingen nøkkel på identiteten", () => {
    expect(Object.keys(IdentityContextSchema.shape).sort()).toEqual(
      ["auth_strength", "channel", "delegation_id", "device_id", "membership_epoch", "memory_space_id", "person_id", "policy_version", "room_id", "session_id", "site_id", "tenant_id"]
    );
    expect(IdentityContextSchema.safeParse({ person_id: "p", tenant_id: "t", memory_space_id: "personal", session_id: "s", device_id: "d", channel: "web", auth_strength: "signed", device_trust: "trusted" }).success).toBe(false);
  });
});
