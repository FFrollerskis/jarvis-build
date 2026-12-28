import { describe, expect, it } from "vitest";
import { OpportunityInputSchema, RADAR_KINDS, RADAR_NEXT_STEPS, RADAR_OPPORTUNITY_TYPES, type RadarKind, type RadarOpportunityType } from "@jarvis/contracts";
import { improvementOpportunityScore } from "@jarvis/self-modification/radar";
import { buildOpportunity, examineRadarDocument } from "../src/index.ts";

/** WP-EV3: hver radartype har sin handling som DATA (kartlegging), og scoren er den eksisterende `improvementOpportunityScore`. Aldri autorisasjon. */
const EXPECTED: Readonly<Record<RadarKind, { type: RadarOpportunityType; next: string; klass: string }>> = {
  model: { type: "model_candidate", next: "evaluate_in_model_lab", klass: "E1" },
  api: { type: "api_deprecation", next: "review_api_change", klass: "E1" },
  integration: { type: "integration_option", next: "run_core_vs_adapter_gate", klass: "E1" },
  dependency: { type: "dependency_update", next: "plan_dependency_update", klass: "E2" },
  security: { type: "security_advisory", next: "assess_security_exposure", klass: "E2" },
  hardware: { type: "hardware_option", next: "assess_hardware_need", klass: "E1" }
};

describe("kartlegging per radartype", () => {
  for (const kind of RADAR_KINDS) {
    it(`${kind}: verifisert påstand gir typen, neste steg og klassehint`, () => {
      const o = buildOpportunity(kind, { ecosystem: "npm", package: "p", version: "1.0.0" }, "verified");
      expect(o.opportunity_type).toBe(EXPECTED[kind].type);
      expect(o.next_step).toBe(EXPECTED[kind].next);
      expect(o.class_hint).toBe(EXPECTED[kind].klass);
      expect(o.evidence_ready).toBe(true);
      expect(OpportunityInputSchema.parse(o.factors)).toEqual(o.factors);
      expect(o.score).toBe(improvementOpportunityScore(o.factors).score);
      expect(RADAR_OPPORTUNITY_TYPES).toContain(o.opportunity_type);
      expect(RADAR_NEXT_STEPS).toContain(o.next_step);
    });
  }

  it("varsel og avhengighet må bekreftes hos primærkilden før noe annet; andre typer beholder sitt neste steg", () => {
    for (const status of ["unverified", "not_applicable"] as const) {
      for (const kind of RADAR_KINDS) {
        const o = buildOpportunity(kind, {}, status);
        expect(o.next_step).toBe(kind === "dependency" || kind === "security" ? "verify_with_primary_source" : EXPECTED[kind].next);
        expect(o.evidence_ready).toBe(false);
      }
    }
  });

  it("alvorlighet styrer hastegraden for varsler og avhengigheter, ikke for andre typer", () => {
    const urgency = (kind: RadarKind, severity: "low" | "medium" | "high" | "critical" | "unknown"): number => buildOpportunity(kind, { severity }, "verified").factors.security_urgency;
    expect([urgency("security", "low"), urgency("security", "medium"), urgency("security", "high"), urgency("security", "critical"), urgency("security", "unknown")]).toEqual([0.3, 0.5, 0.8, 1, 0.6]);
    expect(urgency("dependency", "critical")).toBe(1);
    expect(urgency("hardware", "critical")).toBe(0.1);
  });

  it("graden hever hastegraden bare for en bekreftet påstand", () => {
    for (const status of ["unverified", "not_applicable"] as const) {
      expect(buildOpportunity("security", { severity: "critical" }, status).factors.security_urgency).toBe(0.6);
      expect(buildOpportunity("dependency", { severity: "critical" }, status).factors.security_urgency).toBe(0.4);
    }
  });

  it("evidenskvaliteten følger primærkildestatusen, og verifisert rangerer høyere enn uverifisert", () => {
    const verified = buildOpportunity("security", { severity: "high" }, "verified");
    const unverified = buildOpportunity("security", { severity: "high" }, "unverified");
    expect(verified.factors.evidence_quality).toBe(0.9);
    expect(unverified.factors.evidence_quality).toBe(0.3);
    expect(verified.score).toBeGreaterThan(unverified.score);
    expect(buildOpportunity("hardware", {}, "not_applicable").factors.evidence_quality).toBe(0.3);
  });

  it("en motsigelse gir aldri en mulighet", () => {
    expect(() => buildOpportunity("security", {}, "mismatch")).toThrow("radar_opportunity_from_mismatch");
  });

  it("maskinvare-radaren har bare tekstformatet (strukturert maskinvare-adapter er ikke bygget): PARTIAL", () => {
    const examined = examineRadarDocument({ sourceName: "maskinvare", sourceUrl: "https://kilde.example.org/hw", kind: "hardware", format: "text", primaryFor: null, body: "Ny GPU annonsert.", bytes: 17, fetchedAt: "2026-11-01T06:00:00.000Z" });
    expect(examined.elements[0]!.facts).toEqual({});
    const o = buildOpportunity("hardware", examined.elements[0]!.facts, "not_applicable");
    expect(o.opportunity_type).toBe("hardware_option");
    expect(o.score).toBeGreaterThan(0);
  });
});
