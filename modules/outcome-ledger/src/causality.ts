import {
  OUTCOME_CONFIDENCE_LEVEL,
  OUTCOME_CONTROLLED_METHODS,
  OUTCOME_Z_95,
  type OutcomeArmSummary,
  type OutcomeAssessment,
  type OutcomeCausalConfidence,
  type OutcomeCausalMethod,
  type OutcomeClaim,
  type OutcomeClaimReason,
  type OutcomeDataQuality,
  type OutcomeDirection,
  type OutcomeEffect,
  type OutcomeExperimentStatus,
  type OutcomeMetricKind,
  type OutcomeSourceTrust,
  type OutcomeState
} from "@jarvis/contracts";
import { sha256Hex } from "./json.ts";

/**
 * WP-EV11 punkt 4 (PCF-6-10): KAUSALITETS- OG PÅSTANDSVAKTEN. Rene funksjoner: ingen klokke, ingen tilfeldighet, ingen I/O (kun en deterministisk hash fra `node:crypto`). Samme input gir ALLTID samme tekst.
 *
 * `improved` gis KUN når ALT gjelder: metode ab_test eller holdout; eksperimentet ble registrert FØR første målevindu startet; kontroll-/holdout-arm finnes og n >= `min_sample_per_arm` i BEGGE armer; intervallet utelukker 0 i forventet retning;
 * datakvalitet ok; kilde `deterministic`; observasjonen er ikke erstattet av en nyere; og eksperimentet er LUKKET (fast horisont: et midlertidig blikk på et løpende eksperiment er ikke en påstand). `control_period` og `none` gir aldri mer enn `observed_after`.
 * En observasjon som ikke oppfyller kravene faller NED (aldri opp): til `observed_after` (tallene finnes, men effekten er ikke kontrollert isolert) eller `insufficient_evidence` (tallene bærer ikke en påstand).
 *
 * ÆRLIG GRENSE (NOT VERIFIED, eierens gjennomgang): estimatoren er en fast 95 %-Wald-test for differansen (samme formel som vekst-modulens `twoProportionTest`); den korrigerer ikke for flere sammenligninger og er ikke en t-test for små utvalg. Det er
 * `min_sample_per_arm` og kravet om et lukket, forhåndsregistrert eksperiment som holder påstanden konservativ.
 */

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Design
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface DesignInput {
  readonly experiment_id: string;
  readonly method: "ab_test" | "holdout" | "control_period";
  readonly control_arm_key: string;
  readonly treatment_arm_keys: readonly string[];
  readonly control_share_bp: number;
  readonly min_sample_per_arm: number;
  readonly window_start: string;
  readonly window_end: string;
  readonly registered_at: string;
}

export const DESIGN_PROBLEMS = Object.freeze(["arms_duplicate", "control_is_treatment", "no_treatment_arm", "window_not_forward", "share_out_of_range", "holdout_share_too_large", "min_sample_invalid", "time_invalid"] as const);
export type DesignProblem = (typeof DESIGN_PROBLEMS)[number];

export interface DesignReport {
  /** Ingen BLOKKERENDE problem: designet kan registreres. */
  readonly ok: boolean;
  readonly problems: readonly DesignProblem[];
  /** Registrert STRENGT før vinduet startet. Et design som registreres etterpå er gyldig (en kilde kan projiseres i ettertid), men gir aldri en kausal påstand. */
  readonly preregistered: boolean;
}

/** Et holdout-design holder tilbake et MINDRETALL: kontrollandelen er høyst 50 %. */
export const HOLDOUT_MAX_CONTROL_SHARE_BP = 5000;

export function validateDesign(design: DesignInput): DesignReport {
  const problems: DesignProblem[] = [];
  const registered = Date.parse(design.registered_at);
  const start = Date.parse(design.window_start);
  const end = Date.parse(design.window_end);
  if (!Number.isFinite(registered) || !Number.isFinite(start) || !Number.isFinite(end)) problems.push("time_invalid");
  else if (end <= start) problems.push("window_not_forward");
  if (design.treatment_arm_keys.length === 0) problems.push("no_treatment_arm");
  if (new Set(design.treatment_arm_keys).size !== design.treatment_arm_keys.length) problems.push("arms_duplicate");
  if (design.treatment_arm_keys.includes(design.control_arm_key)) problems.push("control_is_treatment");
  if (!Number.isInteger(design.control_share_bp) || design.control_share_bp < 1 || design.control_share_bp > 9999) problems.push("share_out_of_range");
  else if (design.method === "holdout" && design.control_share_bp > HOLDOUT_MAX_CONTROL_SHARE_BP) problems.push("holdout_share_too_large");
  if (!Number.isInteger(design.min_sample_per_arm) || design.min_sample_per_arm < 1) problems.push("min_sample_invalid");
  const preregistered = !problems.includes("time_invalid") && registered < start;
  return { ok: problems.length === 0, problems, preregistered };
}

/**
 * Deterministisk tilordning: sha256 av eksperiment + enhetspeker (aldri tilfeldighet fra kjøretiden). Samme enhet havner ALLTID i samme arm; tilordningen fordeler enhetene etter `control_share_bp`
 * (kontrollandel i basispoeng), og resten deles likt på behandlingsarmene.
 */
export function assignArm(design: Pick<DesignInput, "experiment_id" | "control_arm_key" | "treatment_arm_keys" | "control_share_bp">, unitRef: string): string {
  if (design.treatment_arm_keys.length === 0) throw new RangeError("no_treatment_arm");
  const bucket = Number.parseInt(sha256Hex(`${design.experiment_id}\u0000${unitRef}`).slice(0, 12), 16) % 10_000;
  if (bucket < design.control_share_bp) return design.control_arm_key;
  const k = design.treatment_arm_keys.length;
  const span = 10_000 - design.control_share_bp;
  const index = Math.min(k - 1, Math.floor(((bucket - design.control_share_bp) * k) / span));
  return design.treatment_arm_keys[index] as string;
}

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Effektestimat
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export type EffectResult = { readonly ok: true; readonly effect: OutcomeEffect } | { readonly ok: false; readonly reason: "metric_unsupported" | "no_numbers" };

const interval = (diff: number, se: number): OutcomeEffect => ({ diff, ci_low: diff - OUTCOME_Z_95 * se, ci_high: diff + OUTCOME_Z_95 * se, level: OUTCOME_CONFIDENCE_LEVEL });

/**
 * Differansen behandling MINUS kontroll med Wald-intervall på fast 95 %-nivå, fra OPPSUMMERTE tall. `proportion`: treff/n (nøyaktig vekst-modulens `twoProportionTest`: seDiff = sqrt(p1(1-p1)/n1 + p2(1-p2)/n2), z = 1.959963984540054);
 * `mean`: n/snitt/standardavvik (seDiff = sqrt(sd1^2/n1 + sd2^2/n2)). `ratio_of_sums` (kost per klikk o.l.) støttes IKKE: et forholdstall av summer har ikke en egen varians her. Manglende kontroll, tomt utvalg eller ugyldige tall gir `no_numbers`.
 */
export function estimateEffect(input: { readonly kind: OutcomeMetricKind; readonly treatment: OutcomeArmSummary; readonly control: OutcomeArmSummary | undefined }): EffectResult {
  const { kind, treatment, control } = input;
  if (kind === "ratio_of_sums") return { ok: false, reason: "metric_unsupported" };
  if (control === undefined || !(treatment.n > 0) || !(control.n > 0)) return { ok: false, reason: "no_numbers" };
  if (kind === "proportion") {
    if (treatment.value < 0 || control.value < 0 || treatment.value > treatment.n || control.value > control.n) return { ok: false, reason: "no_numbers" };
    const p1 = treatment.value / treatment.n;
    const p2 = control.value / control.n;
    const se = Math.sqrt((p1 * (1 - p1)) / treatment.n + (p2 * (1 - p2)) / control.n);
    return { ok: true, effect: interval(p1 - p2, se) };
  }
  // mean: utvalgsstandardavvik krever n >= 2 og et oppgitt standardavvik i begge armer.
  if (treatment.n < 2 || control.n < 2 || treatment.spread === undefined || control.spread === undefined) return { ok: false, reason: "no_numbers" };
  const se = Math.sqrt((treatment.spread * treatment.spread) / treatment.n + (control.spread * control.spread) / control.n);
  return { ok: true, effect: interval(treatment.value - control.value, se) };
}

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Påstand og kausal tillit
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface ClaimExperimentFacts {
  readonly method: "ab_test" | "holdout" | "control_period";
  readonly min_sample_per_arm: number;
  readonly registered_at: string;
  readonly window_start: string;
  readonly status: OutcomeExperimentStatus;
  readonly expected_direction: OutcomeDirection;
}

export interface ClaimObservationFacts {
  readonly method: OutcomeCausalMethod;
  readonly metric_kind: OutcomeMetricKind;
  readonly treatment: OutcomeArmSummary;
  readonly control?: OutcomeArmSummary | undefined;
  readonly window_start: string;
  readonly source_trust: OutcomeSourceTrust;
  readonly data_quality: OutcomeDataQuality;
  readonly outcome_state: OutcomeState;
  readonly confounders: readonly string[];
}

export interface ClaimInput {
  readonly observation: ClaimObservationFacts;
  /** Eksperimentet observasjonen hører til (null = ingen forhåndsregistrert design: aldri en retningspåstand). Den FORHÅNDSREGISTRERTE retningen i designet er den som gjelder. */
  readonly experiment: ClaimExperimentFacts | null;
  readonly superseded: boolean;
}

interface Gates {
  readonly designPresent: boolean;
  readonly aborted: boolean;
  readonly qualityOk: boolean;
  readonly metricSupported: boolean;
  readonly controlPresent: boolean;
  readonly sampleOk: boolean;
  readonly trustOk: boolean;
  readonly preregistered: boolean;
  readonly closed: boolean;
}

const isControlled = (method: OutcomeCausalMethod): boolean => (OUTCOME_CONTROLLED_METHODS as readonly string[]).includes(method);

function gatesOf(input: ClaimInput): Gates {
  const { observation: o, experiment: e } = input;
  const designPresent = e !== null && e.method === o.method;
  const min = designPresent ? e.min_sample_per_arm : Number.POSITIVE_INFINITY;
  const controlPresent = o.control !== undefined;
  const registered = designPresent ? Date.parse(e.registered_at) : Number.NaN;
  const firstWindow = designPresent ? Math.min(Date.parse(e.window_start), Date.parse(o.window_start)) : Number.NaN;
  return {
    designPresent,
    aborted: designPresent && e.status === "aborted",
    qualityOk: o.data_quality === "ok",
    metricSupported: o.metric_kind !== "ratio_of_sums",
    controlPresent,
    sampleOk: controlPresent && o.treatment.n >= min && (o.control as OutcomeArmSummary).n >= min,
    trustOk: o.source_trust === "deterministic",
    preregistered: Number.isFinite(registered) && Number.isFinite(firstWindow) && registered < firstWindow,
    closed: designPresent && e.status === "closed"
  };
}

const noNumbers = (o: ClaimObservationFacts): boolean => !(o.treatment.n > 0);

/**
 * Kausal tillit UTLEDET av fakta (aldri oppgitt av en produsent). none: ingen metode eller ingen tall; low: før/etter-observasjon eller en kontrollert metode som ikke oppfyller alle krav; medium: alle krav for en kontrollert påstand er oppfylt;
 * high: i tillegg ingen kjente konfundere og et lukket eksperiment. Uten kontrollert metode er tilliten aldri over `low` (CHECK i databasen).
 */
export function deriveCausalConfidence(input: ClaimInput): OutcomeCausalConfidence {
  const o = input.observation;
  if (o.method === "none" || noNumbers(o)) return "none";
  if (!isControlled(o.method)) return "low";
  const g = gatesOf(input);
  const evidenceOk = g.designPresent && !g.aborted && g.qualityOk && g.metricSupported && g.controlPresent && g.sampleOk && g.trustOk && g.preregistered;
  if (!evidenceOk) return "low";
  return o.confounders.length === 0 && g.closed ? "high" : "medium";
}

function assessment(claim: OutcomeClaim, reason: OutcomeClaimReason, confidence: OutcomeCausalConfidence, controlled: boolean, effect: OutcomeEffect | null): OutcomeAssessment {
  return { claim, reason, causal_confidence: confidence, controlled, effect };
}

/**
 * PÅSTANDEN (utledet, aldri lagret). Rekkefølgen er en stige som bare faller NED: erstattet/ubrukelig utfall, uten tall, uten kontrollert design (`observed_after`), og for kontrollerte design:
 * avbrutt, datakvalitet, ikke-støttet metrikk, manglende kontroll, for lite utvalg, ikke-deterministisk kilde, ikke forhåndsregistrert, ikke lukket, og først DERETTER selve intervallet.
 */
export function classifyClaim(input: ClaimInput): OutcomeAssessment {
  const o = input.observation;
  const confidence = deriveCausalConfidence(input);
  const g = gatesOf(input);
  const controlledEvidence = isControlled(o.method) && g.designPresent && !g.aborted && g.qualityOk && g.metricSupported && g.controlPresent && g.sampleOk && g.trustOk && g.preregistered;

  if (input.superseded) return assessment("insufficient_evidence", "superseded", confidence, false, null);
  if (o.outcome_state === "UNKNOWN" || o.outcome_state === "ABORTED") return assessment("insufficient_evidence", "outcome_unusable", confidence, false, null);
  if (noNumbers(o)) return assessment("insufficient_evidence", "no_numbers", confidence, false, null);
  if (!isControlled(o.method)) {
    // none/control_period: aldri mer enn `observed_after`, og bare med brukbare data.
    if (!g.qualityOk) return assessment("insufficient_evidence", "data_quality", confidence, false, null);
    return assessment("observed_after", "method_not_controlled", confidence, false, null);
  }
  if (!g.designPresent) return assessment("insufficient_evidence", "control_missing", confidence, false, null);
  if (g.aborted) return assessment("insufficient_evidence", "experiment_aborted", confidence, false, null);
  if (!g.qualityOk) return assessment("insufficient_evidence", "data_quality", confidence, false, null);
  if (!g.metricSupported) return assessment("insufficient_evidence", "metric_unsupported", confidence, false, null);
  if (!g.controlPresent) return assessment("insufficient_evidence", "control_missing", confidence, false, null);
  if (!g.sampleOk) return assessment("insufficient_evidence", "sample_too_small", confidence, false, null);
  if (!g.trustOk) return assessment("observed_after", "source_not_deterministic", confidence, controlledEvidence, null);
  if (!g.preregistered) return assessment("observed_after", "not_preregistered", confidence, controlledEvidence, null);
  if (!g.closed) return assessment("insufficient_evidence", "experiment_not_closed", confidence, controlledEvidence, null);

  const estimate = estimateEffect({ kind: o.metric_kind, treatment: o.treatment, control: o.control });
  if (!estimate.ok) return assessment("insufficient_evidence", estimate.reason === "metric_unsupported" ? "metric_unsupported" : "no_numbers", confidence, controlledEvidence, null);
  const { effect } = estimate;
  const direction = (input.experiment as ClaimExperimentFacts).expected_direction;
  const excludesZero = effect.ci_low > 0 || effect.ci_high < 0;
  if (!excludesZero) return assessment("no_detectable_change", "interval_includes_zero", confidence, controlledEvidence, effect);
  const gotBetter = direction === "increase" ? effect.ci_low > 0 : effect.ci_high < 0;
  return assessment(gotBetter ? "improved" : "worsened", "controlled_effect", confidence, controlledEvidence, effect);
}
