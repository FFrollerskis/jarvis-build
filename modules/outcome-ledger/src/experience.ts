import {
  OUTCOME_REVIEW_CANDIDATE_MIN_CONTROLLED_IMPROVED,
  type OutcomeAssessment,
  type OutcomeClaimCounts,
  type OutcomeState,
  type OutcomeStrategyKey,
  type OutcomeTrackRecord,
  type OutcomeTrustSignal
} from "@jarvis/contracts";

/**
 * WP-EV11 punkt 5: ERFARINGSMOTOREN (RÅDGIVENDE). Historikk per (domene, beslutningsslag, strategi): antall per påstand og et `trust_signal` i (lower, hold, review_candidate).
 *
 * INGEN tillatelse: resultatet har ingen boolsk verdi som kan leses som en rettighet, og ingenting i systemet leser det for å endre budsjett, autonominivå, modellvei, porter eller terskler (L6/D-397). Tilliten kan bare SENKES av observerte
 * negative utfall; `review_candidate` krever minst `OUTCOME_REVIEW_CANDIDATE_MIN_CONTROLLED_IMPROVED` KONTROLLERTE `improved` (forhåndsregistrert A/B- eller holdout-evidens) og ingen negative observasjoner, og er KUN et signal til eieren om at en
 * gjennomgang kan vurderes: aldri en handling, aldri en tillatelse. Funksjonen er ren (ingen klokke, ingen I/O) og tar bare allerede utledede vurderinger (`classifyClaim`).
 */

export interface ExperienceItem {
  readonly assessment: OutcomeAssessment;
  readonly outcome_state: OutcomeState;
}

const emptyClaims = (): OutcomeClaimCounts => ({ improved: 0, worsened: 0, no_detectable_change: 0, observed_after: 0, insufficient_evidence: 0 });

export function trustSignalOf(controlledImproved: number, negativeObserved: number): OutcomeTrustSignal {
  if (negativeObserved >= 1) return "lower";
  if (controlledImproved >= OUTCOME_REVIEW_CANDIDATE_MIN_CONTROLLED_IMPROVED) return "review_candidate";
  return "hold";
}

/**
 * Bygger historikken for ÉN nøkkel fra de gjeldende (ikke erstattede) observasjonene. Et negativt utfall er en observert `worsened`-påstand ELLER en verifikator som sa `FAILED`: begge senker (også uten kontrollert evidens: en observert
 * forverring skal gjøre systemet mer forsiktig, aldri mindre).
 */
export function buildTrackRecord(key: OutcomeStrategyKey, items: readonly ExperienceItem[]): OutcomeTrackRecord {
  const claims = emptyClaims();
  let controlledImproved = 0;
  let negative = 0;
  for (const item of items) {
    claims[item.assessment.claim] += 1;
    if (item.assessment.claim === "improved" && item.assessment.controlled) controlledImproved += 1;
    if (item.assessment.claim === "worsened" || item.outcome_state === "FAILED") negative += 1;
  }
  return { key, observations: items.length, claims, controlled_improved: controlledImproved, negative_observed: negative, trust_signal: trustSignalOf(controlledImproved, negative) };
}
