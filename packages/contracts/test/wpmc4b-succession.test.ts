import { describe, expect, it } from "vitest";
import {
  SUCCESSION_AUDIT_TYPES,
  SUCCESSION_CAPABILITIES,
  SUCCESSION_CAPABILITY_DEFAULT_DAYS,
  SUCCESSION_CAPABILITY_MAX_DAYS,
  SUCCESSION_CHECK_CODES,
  SUCCESSION_MIN_CUSTODIANS,
  SUCCESSION_PROOF_KINDS,
  SUCCESSION_TRIGGERS,
  evaluateSuccessionCapabilities,
  evaluateSuccessionStart,
  isSuccessionCapability,
  isSuccessionProofKind,
  isSuccessionProofRef,
  isSuccessionTrigger,
  simulateSuccession,
  successionCapabilityActive,
  type SuccessionSimulationInput,
  type SuccessionStartFacts
} from "../src/index.ts";

/** Hver rad er HÅNDSKREVET. Succession er samme maskin som recovery, men strengere (K7). */
const NOW = Date.parse("2026-12-03T06:00:00.000Z");
const DAY = 86_400_000;
const start = (patch: Partial<SuccessionStartFacts> = {}): SuccessionStartFacts => ({
  recovery_enabled: true, tenant_enabled: true, trigger: "owner_unreachable", proof_kind: "custodian_attestation", proof_ref: "attest-2026-001", subject_is_owner: true, custodians_active: 2, owners_total: 2, owners_notifiable: 2, cooling_off_s: null, ...patch
});

describe("A: lukkede lister (håndskrevet)", () => {
  it("triggere, bevis og capabilities er nøyaktig disse, og capabilities inneholder ALDRI en rolle eller «alt»", () => {
    expect([...SUCCESSION_TRIGGERS]).toEqual(["owner_deceased", "owner_incapacitated", "owner_unreachable", "legal_ownership_transfer", "continuity_drill"]);
    expect([...SUCCESSION_PROOF_KINDS]).toEqual(["custodian_attestation", "legal_document_reference", "independent_contact_confirmation"]);
    expect([...SUCCESSION_CAPABILITIES]).toEqual(["tenant_data_export", "backup_verify", "backup_restore", "credential_rotation", "audit_read", "device_enrollment"]);
    for (const capability of SUCCESSION_CAPABILITIES) expect(capability).not.toMatch(/owner|admin|manage|all|root|super|permanent/);
    expect(SUCCESSION_MIN_CUSTODIANS).toBe(2);
    expect(SUCCESSION_CAPABILITY_MAX_DAYS).toBe(30);
    expect(SUCCESSION_CAPABILITY_DEFAULT_DAYS).toBe(14);
  });

  it("revisjonstypene er faste og alle under succession.*", () => {
    expect(SUCCESSION_AUDIT_TYPES).toEqual({
      tenant_enabled: "succession.tenant_enabled", tenant_disabled: "succession.tenant_disabled", custodian_added: "succession.custodian_added", custodian_removed: "succession.custodian_removed",
      started: "succession.started", completed: "succession.completed", capabilities_revoked: "succession.capabilities_revoked", simulated: "succession.simulated"
    });
  });

  it.each([undefined, null, "", "Owner_Deceased", "owner_deceased ", "other", 3, {}])("en verdi utenfor listene (%j) er aldri en trigger, et bevis eller en capability", (value) => {
    expect(isSuccessionTrigger(value)).toBe(false);
    expect(isSuccessionProofKind(value)).toBe(false);
    expect(isSuccessionCapability(value)).toBe(false);
  });

  it("proof_ref er en kort referanse: positivt mønster, aldri en lang alfanumerisk streng (kan være en hemmelighet)", () => {
    for (const ok of ["attest-2026-001", "A", "doc_ref:2026.12", "a".repeat(24), `${"a".repeat(24)}-${"b".repeat(24)}`]) expect(isSuccessionProofRef(ok), ok).toBe(true);
    for (const bad of ["", " x", "x ", "-start", "a".repeat(25), `x${"b".repeat(25)}`, "x".repeat(65), "med mellomrom", "æøå", 5, null, undefined]) expect(isSuccessionProofRef(bad), String(bad)).toBe(false);
  });
});

describe("B: startkontrollen (første brudd vinner)", () => {
  it("en gyldig start gir standard nedkjøling (72 t); en konfigurert (>= 24 t) brukes", () => {
    expect(evaluateSuccessionStart(start())).toEqual({ ok: true, cooling_off_s: 259_200 });
    expect(evaluateSuccessionStart(start({ cooling_off_s: 86_400 }))).toEqual({ ok: true, cooling_off_s: 86_400 });
  });

  it("hvert krav har sin kode, i fast rekkefølge", () => {
    expect(evaluateSuccessionStart(start({ recovery_enabled: false, tenant_enabled: false }))).toEqual({ ok: false, code: "recovery_flag_off" });
    expect(evaluateSuccessionStart(start({ tenant_enabled: false }))).toEqual({ ok: false, code: "tenant_not_enabled" });
    expect(evaluateSuccessionStart(start({ trigger: "owner_on_vacation" }))).toEqual({ ok: false, code: "trigger_invalid" });
    expect(evaluateSuccessionStart(start({ proof_kind: "vibes" }))).toEqual({ ok: false, code: "proof_kind_invalid" });
    expect(evaluateSuccessionStart(start({ proof_ref: "x".repeat(30) }))).toEqual({ ok: false, code: "proof_ref_invalid" });
    expect(evaluateSuccessionStart(start({ subject_is_owner: false }))).toEqual({ ok: false, code: "subject_not_owner" });
    expect(evaluateSuccessionStart(start({ custodians_active: 1 }))).toEqual({ ok: false, code: "custodians_insufficient" });
    expect(evaluateSuccessionStart(start({ custodians_active: 0 }))).toEqual({ ok: false, code: "custodians_insufficient" });
    expect(evaluateSuccessionStart(start({ custodians_active: Number.NaN }))).toEqual({ ok: false, code: "custodians_insufficient" });
    // ALLE eiere må kunne varsles: en eier uten kontakt kan ikke avbryte, så start nektes (også ved ugyldige tall: fail closed)
    expect(evaluateSuccessionStart(start({ owners_notifiable: 1 }))).toEqual({ ok: false, code: "owner_not_notifiable" });
    expect(evaluateSuccessionStart(start({ owners_total: 0, owners_notifiable: 0 }))).toEqual({ ok: false, code: "owner_not_notifiable" });
    expect(evaluateSuccessionStart(start({ owners_total: 3, owners_notifiable: 4 }))).toEqual({ ok: false, code: "owner_not_notifiable" });
    expect(evaluateSuccessionStart(start({ owners_total: Number.NaN, owners_notifiable: Number.NaN }))).toEqual({ ok: false, code: "owner_not_notifiable" });
    expect(evaluateSuccessionStart(start({ owners_total: 1, owners_notifiable: 1 })).ok).toBe(true);
    expect(evaluateSuccessionStart(start({ cooling_off_s: 86_399 }))).toEqual({ ok: false, code: "cooling_off_invalid" });
    expect(evaluateSuccessionStart(start({ cooling_off_s: 3_600 }))).toEqual({ ok: false, code: "cooling_off_invalid" });
    expect(evaluateSuccessionStart(start({ cooling_off_s: 2_592_001 }))).toEqual({ ok: false, code: "cooling_off_invalid" });
    // rekkefølge: flagget før alt annet, aktiveringen før triggeren
    expect(evaluateSuccessionStart(start({ recovery_enabled: false, trigger: "x", custodians_active: 0 }))).toEqual({ ok: false, code: "recovery_flag_off" });
    expect(evaluateSuccessionStart(start({ trigger: "x", custodians_active: 0 }))).toEqual({ ok: false, code: "trigger_invalid" });
  });

  it("minst to custodians (2 er ok, 1 er ikke)", () => {
    expect(evaluateSuccessionStart(start({ custodians_active: 2 })).ok).toBe(true);
    expect(evaluateSuccessionStart(start({ custodians_active: 3 })).ok).toBe(true);
    expect(evaluateSuccessionStart(start({ custodians_active: 1 })).ok).toBe(false);
  });
});

describe("C: capabilities (lukket sett, utløper alltid)", () => {
  it("en gyldig liste og 1-30 døgn er ok; tom, ukjent, duplikat og ugyldig levetid avvises; aldri varig", () => {
    expect(evaluateSuccessionCapabilities(["audit_read", "backup_verify"], 14)).toEqual({ ok: true, capabilities: ["audit_read", "backup_verify"], days: 14 });
    expect(evaluateSuccessionCapabilities(["audit_read"], 1).ok).toBe(true);
    expect(evaluateSuccessionCapabilities(["audit_read"], 30).ok).toBe(true);
    expect(evaluateSuccessionCapabilities(["audit_read"], 31)).toEqual({ ok: false, code: "days_above_max" });
    for (const days of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "14", null, undefined]) expect(evaluateSuccessionCapabilities(["audit_read"], days), String(days)).toEqual({ ok: false, code: "days_invalid" });
    expect(evaluateSuccessionCapabilities([], 14)).toEqual({ ok: false, code: "capabilities_empty" });
    expect(evaluateSuccessionCapabilities("audit_read", 14)).toEqual({ ok: false, code: "capabilities_empty" });
    expect(evaluateSuccessionCapabilities(["owner"], 14)).toEqual({ ok: false, code: "capability_unknown" });
    expect(evaluateSuccessionCapabilities(["audit_read", "audit_read"], 14)).toEqual({ ok: false, code: "capability_duplicate" });
  });

  it("en tildeling er aktiv til (og IKKE med) utløpet; en tilbakekalt er aldri aktiv; en ødelagt klokke er aldri aktiv", () => {
    const grant = { revoked_at_ms: null, expires_at_ms: NOW + DAY };
    expect(successionCapabilityActive(grant, NOW)).toBe(true);
    expect(successionCapabilityActive(grant, NOW + DAY - 1)).toBe(true);
    expect(successionCapabilityActive(grant, NOW + DAY)).toBe(false);
    expect(successionCapabilityActive(grant, NOW + DAY + 1)).toBe(false);
    expect(successionCapabilityActive({ ...grant, revoked_at_ms: NOW }, NOW)).toBe(false);
    expect(successionCapabilityActive(grant, Number.NaN)).toBe(false);
    expect(successionCapabilityActive({ revoked_at_ms: null, expires_at_ms: Number.NaN }, NOW)).toBe(false);
  });
});

describe("D: simulate (tørrkjøring med injisert klokke)", () => {
  const sim = (patch: Partial<SuccessionSimulationInput> = {}): SuccessionSimulationInput => ({
    now_ms: NOW, recovery_enabled: true, tenant_enabled: true, trigger: "continuity_drill", proof_kind: "custodian_attestation", proof_ref: "drill-2026", subject_is_owner: true, custodians_active: 2, custodian_keys_distinct: 2,
    owners_total: 2, owners_notifiable: 2, platform_channel_ready: true, cooling_off_s: null, ...patch
  });
  const failed = (result: ReturnType<typeof simulateSuccession>): string[] => result.checks.filter((c) => !c.ok).map((c) => c.code);

  it("klar: tidslinjen er deterministisk fra klokken (nedkjøling 72 t, godkjenning 1 t etter, fullført ved godkjenning), og utløpet er nedkjøling + 14 døgn", () => {
    const out = simulateSuccession(sim({ capabilities: ["audit_read"], capability_days: 14 }));
    expect(out.ready).toBe(true);
    expect(failed(out)).toEqual([]);
    expect(out.timeline).toEqual([
      { state: "requested", at_ms: NOW }, { state: "notifying", at_ms: NOW }, { state: "cooling_off", at_ms: NOW },
      { state: "awaiting_approval", at_ms: NOW + 3 * DAY }, { state: "approved", at_ms: NOW + 3 * DAY + 3_600_000 }, { state: "completed", at_ms: NOW + 3 * DAY + 3_600_000 }
    ]);
    expect(out.earliest_completion_ms).toBe(NOW + 3 * DAY + 3_600_000);
    expect(out.expires_at_ms).toBe(NOW + 3 * DAY + 14 * DAY);
    expect(out.capabilities_expire_at_ms).toBe(NOW + 3 * DAY + 3_600_000 + 14 * DAY);
    expect(out.checks.map((c) => c.code)).toEqual(expect.arrayContaining([...SUCCESSION_CHECK_CODES]));
  });

  it("samme klokke gir SAMME resultat (ren), og en annen klokke forskyver alt likt", () => {
    expect(simulateSuccession(sim())).toEqual(simulateSuccession(sim()));
    const shifted = simulateSuccession(sim({ now_ms: NOW + 10 * DAY }));
    const base = simulateSuccession(sim());
    expect(shifted.timeline.map((t) => t.at_ms - 10 * DAY)).toEqual(base.timeline.map((t) => t.at_ms));
  });

  it("hver BLOKKERENDE feil gir ready=false, ingen tidslinje og nøyaktig den feilende koden", () => {
    const cases: Array<[Partial<SuccessionSimulationInput>, string]> = [
      [{ recovery_enabled: false }, "recovery_flag_on"], [{ tenant_enabled: false }, "tenant_enabled"], [{ trigger: "x" }, "trigger_valid"], [{ proof_kind: "x" }, "proof_valid"], [{ proof_ref: "x".repeat(30) }, "proof_valid"],
      [{ subject_is_owner: false }, "subject_is_owner"], [{ custodians_active: 1 }, "custodians_min_two"], [{ custodian_keys_distinct: 1 }, "custodian_keys_distinct"], [{ platform_channel_ready: false }, "platform_channel_ready"],
      [{ cooling_off_s: 3_600 }, "cooling_off_valid"], [{ capabilities: ["owner"] }, "capabilities_valid"], [{ capabilities: ["audit_read"], capability_days: 31 }, "capabilities_valid"]
    ];
    for (const [patch, code] of cases) {
      const out = simulateSuccession(sim(patch));
      expect(out.ready, code).toBe(false);
      expect(failed(out), code).toContain(code);
      expect(out.timeline, code).toEqual([]);
      expect(out.earliest_completion_ms, code).toBeNull();
    }
  });

  it("en eier uten kontakt BLOKKERER (ingen advarsel): ikke klar, ingen tidslinje, og kun all_owners_notifiable svikter; ingen eiere er også blokkerende", () => {
    const out = simulateSuccession(sim({ owners_notifiable: 1 }));
    expect(out.ready).toBe(false);
    expect(failed(out)).toEqual(["all_owners_notifiable"]);
    expect(out.timeline).toEqual([]);
    expect(failed(simulateSuccession(sim({ owners_total: 0, owners_notifiable: 0 })))).toEqual(["all_owners_notifiable"]);
    expect(simulateSuccession(sim({ owners_total: 3, owners_notifiable: 3 })).ready).toBe(true);
  });

  it("hver kontroll er bare ok/ikke ok (ingen alvorlighetsgrad som kan nedgradere en feil)", () => {
    const out = simulateSuccession(sim());
    for (const check of out.checks) expect(Object.keys(check).sort()).toEqual(["code", "ok"]);
  });

  it("en godkjenningstid som ligger etter levetiden er ikke gjennomførbar: expired i tidslinjen, ready=false", () => {
    const out = simulateSuccession(sim({ approvals_after_cooling_s: 14 * 86_400 }));
    expect(out.ready).toBe(false);
    expect(failed(out)).toEqual(["completion_feasible"]);
    expect(out.timeline.at(-1)).toEqual({ state: "expired", at_ms: NOW + 3 * DAY + 14 * DAY });
    expect(out.earliest_completion_ms).toBeNull();
    // 1 ms før utløpet er gjennomførbart
    const edge = simulateSuccession(sim({ approvals_after_cooling_s: 14 * 86_400 - 1 }));
    expect(edge.ready).toBe(true);
  });

  it("en ødelagt klokke blokkerer (aldri en tidslinje med NaN)", () => {
    const out = simulateSuccession(sim({ now_ms: Number.NaN }));
    expect(out.ready).toBe(false);
    expect(out.timeline).toEqual([]);
  });

  it("minimumskravet: kvorumet er to, og et kvorum på to krever to forskjellige nøkler", () => {
    expect(SUCCESSION_MIN_CUSTODIANS).toBe(2);
    expect(simulateSuccession(sim({ custodians_active: 2, custodian_keys_distinct: 1 })).ready).toBe(false);
    expect(simulateSuccession(sim({ custodians_active: 3, custodian_keys_distinct: 2 })).ready).toBe(true);
  });
});
