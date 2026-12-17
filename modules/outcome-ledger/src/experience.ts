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
 * INGEN tillatelse: resultatet har ingen boolsk verdi som kan leses som en rettighet (det eneste boolske feltet er avkortingsmarkøren `truncated`, L-1), og ingenting i systemet leser det for å endre budsjett, autonominivå, modellvei, porter eller terskler (L6/D-397). Tilliten kan bare SENKES av observerte
 * negative utfall; `review_candidate` krever minst `OUTCOME_REVIEW_CANDIDATE_MIN_CONTROLLED_IMPROVED` KONTROLLERTE `improved` (forhåndsregistrert A/B- eller holdout-evidens) fra like mange ULIKE eksperimenter og ingen negative observasjoner, og er KUN et
 * signal til eieren om at en gjennomgang kan vurderes: aldri en handling, aldri en tillatelse. Funksjonen er ren (ingen klokke, ingen I/O) og tar bare allerede utledede vurderinger (`classifyClaim`).
 *
 * UAVHENGIGHET (F-A6): flere observasjoner av ÉTT eksperiment (duplikater på samme arm, eller én per arm) er ÉN evidens, ikke flere: `controlled_improved` er antallet DISTINKTE `experiment_id` som har minst ett kontrollert `improved`. Påstandstellingen
 * (`claims`, `observations`) er fortsatt per observasjon, slik at duplikater ikke skjules. Et kontrollert `improved` uten eksperiment-id kan ikke vises å være uavhengig og teller ikke (fail-closed: `review_candidate` er et OPPOVER-signal). Ulike
 * eksperiment-ider er et nødvendig, ikke et tilstrekkelig, krav til uavhengighet (to eksperimenter kan teste samme hypotese eller dele publikum): det avgjøres av eieren i gjennomgangen, ikke av tellingen.
 */

export interface ExperienceItem {
  readonly assessment: OutcomeAssessment;
  readonly outcome_state: OutcomeState;
  /** Eksperimentet observasjonen hører til (observasjonens egen `experiment_id`; en kontrollert observasjon har alltid ett). `undefined` = ukjent, og telles ikke som uavhengig evidens. */
  readonly experiment_id: string | undefined;
}

const emptyClaims = (): OutcomeClaimCounts => ({ improved: 0, worsened: 0, no_detectable_change: 0, observed_after: 0, insufficient_evidence: 0 });

export function trustSignalOf(controlledImproved: number, negativeObserved: number): OutcomeTrustSignal {
  if (negativeObserved >= 1) return "lower";
  if (controlledImproved >= OUTCOME_REVIEW_CANDIDATE_MIN_CONTROLLED_IMPROVED) return "review_candidate";
  return "hold";
}

/**
 * Bygger historikken for ÉN nøkkel fra de gjeldende (ikke erstattede) observasjonene. Et negativt utfall er en observert `worsened`-påstand ELLER en verifikator som sa `FAILED`: begge senker (også uten kontrollert evidens: en observert
 * forverring skal gjøre systemet mer forsiktig, aldri mindre). `truncated` (L-1) oppgis av kalleren som vet om historikken ble avkortet (en ren funksjon ser bare elementene den får); standard er `false` = elementene er hele historikken. Det endrer ingen telling.
 */
export function buildTrackRecord(key: OutcomeStrategyKey, items: readonly ExperienceItem[], truncated = false): OutcomeTrackRecord {
  const claims = emptyClaims();
  const controlledExperiments = new Set<string>();
  let negative = 0;
  for (const item of items) {
    claims[item.assessment.claim] += 1;
    if (item.assessment.claim === "improved" && item.assessment.controlled && item.experiment_id !== undefined) controlledExperiments.add(item.experiment_id);
    if (item.assessment.claim === "worsened" || item.outcome_state === "FAILED") negative += 1;
  }
  const controlledImproved = controlledExperiments.size;
  return { key, observations: items.length, claims, controlled_improved: controlledImproved, negative_observed: negative, trust_signal: trustSignalOf(controlledImproved, negative), truncated };
}
