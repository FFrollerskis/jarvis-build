import type { OpportunityInput, RadarFacts, RadarKind, RadarNextStep, RadarOpportunityType, RadarPrimaryStatus, RadarSeverity } from "@jarvis/contracts";
import { improvementOpportunityScore, radarProposalClass } from "@jarvis/self-modification/radar";
import { radarEvidenceReady } from "./verify.ts";

/**
 * MULIGHETSKØEN: deterministisk kartlegging fra radartype + fakta til (type, neste steg, faktorer, score). Ren funksjon uten modell. Dette er RANGERING, aldri autorisasjon: ingenting her utfører, foreslår eller
 * godkjenner en endring (EV5 gjør det senere, med egne porter). Faktorene er faste standardverdier per type, justert av primærkildestatus og (kun når den er bekreftet) alvorlighet.
 */
interface Profile {
  readonly type: RadarOpportunityType;
  /** Neste steg når påstanden er verifisert (eller når typen ikke krever primærkilde). */
  readonly next: RadarNextStep;
  /** Varsler og avhengighetsoppdateringer må bekreftes hos primærkilden før noe annet. */
  readonly needsPrimary: boolean;
  /** Stiene en endring ville berørt: gir klassehintet via sonens `radarProposalClass` (avhengigheter er alltid minst E2). */
  readonly touches: readonly string[];
  readonly factors: Readonly<OpportunityInput>;
}

const factors = (
  quality_gain: number, cost_reduction: number, reliability_gain: number, security_urgency: number, business_value: number,
  complexity: number, reversibility: number, blast_radius: number, credential_or_external_dependency: number, evidence_quality: number
): Readonly<OpportunityInput> =>
  Object.freeze({ quality_gain, cost_reduction, reliability_gain, security_urgency, business_value, complexity, reversibility, blast_radius, credential_or_external_dependency, evidence_quality });

/** Handling per radartype som DATA. */
const PROFILES: Readonly<Record<RadarKind, Profile>> = Object.freeze({
  model: { type: "model_candidate", next: "evaluate_in_model_lab", needsPrimary: false, touches: [], factors: factors(0.6, 0.4, 0.3, 0.1, 0.4, 0.4, 0.8, 0.3, 0.5, 0.4) },
  api: { type: "api_deprecation", next: "review_api_change", needsPrimary: false, touches: [], factors: factors(0.2, 0.2, 0.7, 0.3, 0.5, 0.4, 0.6, 0.4, 0.4, 0.4) },
  integration: { type: "integration_option", next: "run_core_vs_adapter_gate", needsPrimary: false, touches: [], factors: factors(0.4, 0.3, 0.3, 0.1, 0.6, 0.6, 0.6, 0.4, 0.7, 0.3) },
  dependency: { type: "dependency_update", next: "plan_dependency_update", needsPrimary: true, touches: ["package.json"], factors: factors(0.3, 0.1, 0.5, 0.4, 0.2, 0.3, 0.7, 0.4, 0.2, 0.4) },
  security: { type: "security_advisory", next: "assess_security_exposure", needsPrimary: true, touches: ["package.json"], factors: factors(0.1, 0, 0.4, 0.6, 0.4, 0.3, 0.8, 0.3, 0.1, 0.4) },
  hardware: { type: "hardware_option", next: "assess_hardware_need", needsPrimary: false, touches: [], factors: factors(0.4, 0.3, 0.4, 0.1, 0.3, 0.5, 0.5, 0.3, 0.2, 0.3) }
});

const URGENCY_BY_SEVERITY: Readonly<Partial<Record<RadarSeverity, number>>> = Object.freeze({ low: 0.3, medium: 0.5, high: 0.8, critical: 1 });

/** Evidenskvaliteten følger primærkilden: verifisert løftes, uverifisert dempes; uten påstand beholdes typens standard. */
const EVIDENCE_BY_STATUS: Readonly<Partial<Record<RadarPrimaryStatus, number>>> = Object.freeze({ verified: 0.9, unverified: 0.3 });

export interface RadarOpportunityDraft {
  readonly opportunity_type: RadarOpportunityType;
  readonly next_step: RadarNextStep;
  readonly factors: OpportunityInput;
  readonly score: number;
  readonly primary_status: RadarPrimaryStatus;
  readonly evidence_ready: boolean;
  readonly class_hint: string;
}

/** `status` er aldri `mismatch` her (et motsagt element settes i karantene og gir ingen mulighet). */
export function buildOpportunity(kind: RadarKind, facts: RadarFacts, status: RadarPrimaryStatus): RadarOpportunityDraft {
  if (status === "mismatch") throw new Error("radar_opportunity_from_mismatch");
  const profile = PROFILES[kind];
  // Graden hever hastegraden kun for en påstand primærkilden har bekreftet.
  const urgency = profile.needsPrimary && status === "verified" && facts.severity !== undefined ? URGENCY_BY_SEVERITY[facts.severity] : undefined;
  const input: OpportunityInput = {
    ...profile.factors,
    ...(urgency === undefined ? {} : { security_urgency: urgency }),
    evidence_quality: EVIDENCE_BY_STATUS[status] ?? profile.factors.evidence_quality
  };
  return {
    opportunity_type: profile.type,
    next_step: profile.needsPrimary && status !== "verified" ? "verify_with_primary_source" : profile.next,
    factors: input,
    score: improvementOpportunityScore(input).score,
    primary_status: status,
    evidence_ready: radarEvidenceReady(status),
    class_hint: radarProposalClass(profile.touches)
  };
}
