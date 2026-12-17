import {
  OUTCOME_CONFIDENCE_LEVEL,
  OUTCOME_CONTROLLED_METHODS,
  OUTCOME_MIN_EVENTS_PER_ARM,
  OUTCOME_MIN_SAMPLE_PER_ARM_FLOOR,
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
  type OutcomeExperimentRecord,
  type OutcomeExperimentStatus,
  type OutcomeMetricKind,
  type OutcomeSourceTrust,
  type OutcomeState
} from "@jarvis/contracts";
import { sha256Hex } from "./json.ts";

/**
 * WP-EV11 punkt 4 (PCF-6-10): KAUSALITETS- OG PÅSTANDSVAKTEN. Rene funksjoner: ingen klokke, ingen tilfeldighet, ingen I/O (kun en deterministisk hash fra `node:crypto`). Samme input gir ALLTID samme tekst.
 *
 * `improved` gis KUN når ALT gjelder: metode ab_test eller holdout; eksperimentet ble registrert FØR første målevindu startet; kontroll-/holdout-arm finnes og n >= det strengeste av `min_sample_per_arm` og gulvet (30) i BEGGE armer, med minst 5 treff og 5 bom per arm
 * for andeler og en standardfeil over 0 for snitt; intervallet utelukker 0 i forventet retning (for andeler OGSÅ z-testen med felles andel: uenighet er `estimators_disagree`); datakvalitet ok; kilde `deterministic`; observasjonen er ikke erstattet av
 * en nyere; og eksperimentet var LUKKET da observasjonen ble skrevet (fast horisont: et midlertidig blikk på et løpende eksperiment er ikke en påstand, og blir det aldri ved at eksperimentet lukkes senere). `control_period` og `none` gir aldri mer enn `observed_after`.
 * En observasjon som ikke oppfyller kravene faller NED (aldri opp): til `observed_after` (tallene finnes, men effekten er ikke kontrollert isolert) eller `insufficient_evidence` (tallene bærer ikke en påstand).
 *
 * ÆRLIG GRENSE (NOT VERIFIED, eierens gjennomgang): estimatoren er en fast 95 %-Wald-test for differansen (samme formel som vekst-modulens `twoProportionTest`); den korrigerer ikke for flere sammenligninger og er ikke en t-test for små utvalg. Det er
 * gulvet, kravet om hendelser per arm, estimatorenes enighet og kravet om et lukket, forhåndsregistrert eksperiment som holder påstanden konservativ, ikke en eksakt test: selv ved 30 per arm kan en påstand komme der Fishers eksakte test ikke
 * ville gitt den (omfanget står i runbooken), og lagerets egen flerhetskorreksjon er `DEFERRED` (eierpunkt E7).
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
  if (!Number.isInteger(design.min_sample_per_arm) || design.min_sample_per_arm < OUTCOME_MIN_SAMPLE_PER_ARM_FLOOR) problems.push("min_sample_invalid");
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

/** Et effektestimat er bare et estimat når differansen og begge grensene er ENDELIGE: en overflyt (Infinity) eller NaN ville ellers sett ut som et intervall som utelukker 0 (en grense på Infinity er større enn 0). Aldri en fabrikkert effekt: `no_numbers`. */
const finiteEffect = (effect: OutcomeEffect): EffectResult => (Number.isFinite(effect.diff) && Number.isFinite(effect.ci_low) && Number.isFinite(effect.ci_high) ? { ok: true, effect } : { ok: false, reason: "no_numbers" });

/**
 * Differansen behandling MINUS kontroll med Wald-intervall på fast 95 %-nivå, fra OPPSUMMERTE tall. `proportion`: treff/n (nøyaktig vekst-modulens `twoProportionTest`: seDiff = sqrt(p1(1-p1)/n1 + p2(1-p2)/n2), z = 1.959963984540054);
 * `mean`: n/snitt/standardavvik (seDiff = sqrt(sd1^2/n1 + sd2^2/n2)). `ratio_of_sums` (kost per klikk o.l.) støttes IKKE: et forholdstall av summer har ikke en egen varians her. Manglende kontroll, tomt utvalg, ugyldige tall eller en ikke-endelig differanse/standardfeil (overflyt, NaN) gir `no_numbers`.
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
    return finiteEffect(interval(p1 - p2, se));
  }
  // mean: utvalgsstandardavvik krever n >= 2 og et oppgitt standardavvik i begge armer.
  if (treatment.n < 2 || control.n < 2 || treatment.spread === undefined || control.spread === undefined) return { ok: false, reason: "no_numbers" };
  const se = welchSe(treatment, control);
  return finiteEffect(interval(treatment.value - control.value, se));
}

/** Standardfeilen for differansen av to snitt (Welch): sqrt(sd1^2/n1 + sd2^2/n2). Kalleren har sjekket at begge standardavvik er oppgitt. */
function welchSe(treatment: OutcomeArmSummary, control: OutcomeArmSummary): number {
  const t = treatment.spread as number;
  const c = control.spread as number;
  return Math.sqrt((t * t) / treatment.n + (c * c) / control.n);
}

/**
 * z-verdien for differansen av to andeler med FELLES (samlet) andel i standardfeilen: nøyaktig vekst-modulens `twoProportionTest` (pooled = (x1 + x2) / (n1 + n2), se = sqrt(pooled (1 - pooled) (1/n1 + 1/n2)), z = (p1 - p2) / se, 0 når se er 0).
 * Wald-intervallet over bruker HVER arms egen andel; de to er ulike estimatorer og er ikke enige i grensetilfeller (Wald alene eller samlet varians alene kan utelukke 0). Vakten krever at begge utelukker 0 (`estimators_disagree` ellers).
 * `null` når tallene ikke kan brukes (tomt utvalg, treff under 0 eller over n).
 */
export function pooledProportionZ(treatment: OutcomeArmSummary, control: OutcomeArmSummary): number | null {
  if (!(treatment.n > 0) || !(control.n > 0)) return null;
  if (treatment.value < 0 || control.value < 0 || treatment.value > treatment.n || control.value > control.n) return null;
  const p1 = treatment.value / treatment.n;
  const p2 = control.value / control.n;
  const pooled = (treatment.value + control.value) / (treatment.n + control.n);
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / treatment.n + 1 / control.n));
  return se === 0 ? 0 : (p1 - p2) / se;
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
  /** Når eksperimentet ble lukket (DB-klokka ved statusendringen; skrivetiden når det ble satt inn som lukket). `null` = ikke lukket, eller ukjent. En observasjon skrevet FØR dette er aldri en påstand (se `closedBeforeWrite`). */
  readonly closed_at: string | null;
  readonly expected_direction: OutcomeDirection;
  /** Den FORHÅNDSREGISTRERTE primærmetrikken (nøkkel og slag): bare en observasjon av den kan bære en kontrollert påstand (en metrikk valgt etterpå er `metric_not_primary`). */
  readonly primary_metric_key: string;
  readonly primary_metric_kind: OutcomeMetricKind;
}

/** Eksperimentets fakta til vakten fra den lagrede raden: ÉN avbildning for leseren og skriveporten (de kan aldri komme ulikt ut). Lukketidspunktet er statusendringen, eller eksperimentets egen skrivetid når det ble satt inn som lukket (da finnes ingen statusendring). */
export function experimentFactsOf(e: Pick<OutcomeExperimentRecord, "method" | "min_sample_per_arm" | "registered_at" | "window_start" | "status" | "status_changed_at" | "recorded_at" | "expected_direction" | "primary_metric_key" | "primary_metric_kind">): ClaimExperimentFacts {
  return {
    method: e.method,
    min_sample_per_arm: e.min_sample_per_arm,
    registered_at: e.registered_at,
    window_start: e.window_start,
    status: e.status,
    closed_at: e.status === "closed" ? (e.status_changed_at ?? e.recorded_at) : null,
    expected_direction: e.expected_direction,
    primary_metric_key: e.primary_metric_key,
    primary_metric_kind: e.primary_metric_kind
  };
}

const ISO_UTC = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/;

/**
 * Sammenligner to UTC-tider på mikrosekund (og nanosekund): lagrede tider kommer med seks desimaler, og `Date.parse` runder ned til millisekund, så to tider i samme millisekund ville ellers vært «like».
 * Gir -1, 0 eller 1, eller `null` når en av dem ikke har den faste UTC-formen `ÅÅÅÅ-MM-DDTHH:MM:SS[.brøk]Z` (aldri en gjetning: kalleren feiler lukket).
 */
export function compareIsoTimes(a: string, b: string): -1 | 0 | 1 | null {
  const left = ISO_UTC.exec(a);
  const right = ISO_UTC.exec(b);
  if (left === null || right === null) return null;
  const leftSecond = Date.parse(`${left[1] as string}Z`);
  const rightSecond = Date.parse(`${right[1] as string}Z`);
  if (!Number.isFinite(leftSecond) || !Number.isFinite(rightSecond)) return null;
  if (leftSecond !== rightSecond) return leftSecond < rightSecond ? -1 : 1;
  const leftFraction = (left[2] ?? "").padEnd(9, "0");
  const rightFraction = (right[2] ?? "").padEnd(9, "0");
  return leftFraction === rightFraction ? 0 : leftFraction < rightFraction ? -1 : 1;
}

/**
 * «Lukket» er en tilstand ved SKRIVING, ikke ved lesing: en observasjon skrevet mens eksperimentet kjørte er et blikk på et løpende eksperiment og blir aldri en påstand ved at eksperimentet lukkes senere (fast horisont).
 * Uten skrivetid (`recorded_at` mangler) skrives observasjonen NÅ, og statusen som akkurat er lest er avgjørende. Med skrivetid må den være ved eller etter lukketidspunktet; et ukjent eller uleselig tidspunkt er ikke bevist og feiler lukket.
 */
const closedBeforeWrite = (e: ClaimExperimentFacts, recordedAt: string | undefined): boolean => {
  if (recordedAt === undefined) return true;
  if (e.closed_at === null) return false;
  const order = compareIsoTimes(recordedAt, e.closed_at);
  return order !== null && order >= 0;
};

export interface ClaimObservationFacts {
  readonly method: OutcomeCausalMethod;
  readonly metric_key: string;
  readonly metric_kind: OutcomeMetricKind;
  readonly treatment: OutcomeArmSummary;
  readonly control?: OutcomeArmSummary | undefined;
  readonly window_start: string;
  /** Når observasjonen ble lagret (DB-klokka). Utelatt = den skrives NÅ (skriveporten): da er statusen som akkurat er lest avgjørende for «lukket». Leseren oppgir alltid den lagrede tiden. */
  readonly recorded_at?: string | undefined;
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
  readonly metricPrimary: boolean;
  readonly controlPresent: boolean;
  readonly sampleOk: boolean;
  readonly trustOk: boolean;
  readonly preregistered: boolean;
  readonly closed: boolean;
}

/** Alt som må gjelde for kontrollert evidens (uten kravet om at eksperimentet er lukket: det skiller `medium` fra `high`). */
const controlledEvidenceOf = (g: Gates): boolean => g.designPresent && !g.aborted && g.qualityOk && g.metricSupported && g.metricPrimary && g.controlPresent && g.sampleOk && g.trustOk && g.preregistered;

const isControlled = (method: OutcomeCausalMethod): boolean => (OUTCOME_CONTROLLED_METHODS as readonly string[]).includes(method);

/** Minst `OUTCOME_MIN_EVENTS_PER_ARM` treff OG like mange bom i armen (andeler): uten det bærer ikke en normaltilnærming en påstand. En ikke-endelig verdi teller aldri som nok. */
const hasEnoughEvents = (arm: OutcomeArmSummary): boolean => arm.value >= OUTCOME_MIN_EVENTS_PER_ARM && arm.n - arm.value >= OUTCOME_MIN_EVENTS_PER_ARM;

/**
 * Utvalgsporten: n i BEGGE armer er minst det STRENGESTE av designets oppgitte minimum og gulvet (belte: en rad satt inn utenom skriveporten med et lavere minimum blir aldri en påstand under gulvet), og
 * andeler har minst 5 treff og 5 bom i begge armer, og snitt har en standardfeil over 0 (begge standardavvik 0 gir en intervallbredde på 0, som ville gjort enhver differanse til «signifikant»). Et manglende standardavvik
 * er IKKE dette: det er `no_numbers` i estimatoren, og en ikke-endelig standardfeil avvises der også.
 */
function sampleGate(o: ClaimObservationFacts, declaredMin: number): boolean {
  const control = o.control;
  if (control === undefined) return false;
  const min = Math.max(declaredMin, OUTCOME_MIN_SAMPLE_PER_ARM_FLOOR);
  if (!(o.treatment.n >= min && control.n >= min)) return false;
  if (o.metric_kind === "proportion") return hasEnoughEvents(o.treatment) && hasEnoughEvents(control);
  if (o.metric_kind === "mean" && o.treatment.spread !== undefined && control.spread !== undefined) return welchSe(o.treatment, control) !== 0;
  return true;
}

function gatesOf(input: ClaimInput): Gates {
  const { observation: o, experiment: e } = input;
  const designPresent = e !== null && e.method === o.method;
  const controlPresent = o.control !== undefined;
  const registered = designPresent ? Date.parse(e.registered_at) : Number.NaN;
  const firstWindow = designPresent ? Math.min(Date.parse(e.window_start), Date.parse(o.window_start)) : Number.NaN;
  return {
    designPresent,
    aborted: designPresent && e.status === "aborted",
    qualityOk: o.data_quality === "ok",
    metricSupported: o.metric_kind !== "ratio_of_sums",
    metricPrimary: designPresent && o.metric_key === e.primary_metric_key && o.metric_kind === e.primary_metric_kind,
    controlPresent,
    sampleOk: designPresent && sampleGate(o, e.min_sample_per_arm),
    trustOk: o.source_trust === "deterministic",
    preregistered: Number.isFinite(registered) && Number.isFinite(firstWindow) && registered < firstWindow,
    closed: designPresent && e.status === "closed" && closedBeforeWrite(e, o.recorded_at)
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
  if (!controlledEvidenceOf(g)) return "low";
  return o.confounders.length === 0 && g.closed ? "high" : "medium";
}

function assessment(claim: OutcomeClaim, reason: OutcomeClaimReason, confidence: OutcomeCausalConfidence, controlled: boolean, effect: OutcomeEffect | null): OutcomeAssessment {
  return { claim, reason, causal_confidence: confidence, controlled, effect };
}

/**
 * PÅSTANDEN (utledet, aldri lagret). Rekkefølgen er en stige som bare faller NED: erstattet/ubrukelig utfall, uten tall, uten kontrollert design (`observed_after`), og for kontrollerte design:
 * avbrutt, datakvalitet, ikke-støttet metrikk, manglende kontroll, for lite utvalg (gulv, hendelser, standardfeil), ikke-deterministisk kilde, ikke forhåndsregistrert, ikke lukket, og først DERETTER selve intervallet
 * (for andeler med estimatorenes enighet som siste port: `estimators_disagree`).
 */
export function classifyClaim(input: ClaimInput): OutcomeAssessment {
  const o = input.observation;
  const confidence = deriveCausalConfidence(input);
  const g = gatesOf(input);
  const controlledEvidence = isControlled(o.method) && controlledEvidenceOf(g);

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
  if (!g.metricPrimary) return assessment("insufficient_evidence", "metric_not_primary", confidence, false, null);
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
  if (o.metric_kind === "proportion") {
    // To estimatorer for samme sammenligning: en påstand (i begge retninger) krever at BEGGE utelukker 0, og at begge er enige om at 0 ikke er utelukket for «ingen påviselig endring».
    // Uenighet er et grensetilfelle som ikke bærer en retningspåstand: tallene er der, men påstanden er det ikke.
    const z = pooledProportionZ(o.treatment, o.control as OutcomeArmSummary);
    const pooledExcludesZero = z !== null && Math.abs(z) > OUTCOME_Z_95;
    if (excludesZero !== pooledExcludesZero) return assessment("insufficient_evidence", "estimators_disagree", confidence, controlledEvidence, effect);
  }
  if (!excludesZero) return assessment("no_detectable_change", "interval_includes_zero", confidence, controlledEvidence, effect);
  const gotBetter = direction === "increase" ? effect.ci_low > 0 : effect.ci_high < 0;
  return assessment(gotBetter ? "improved" : "worsened", "controlled_effect", confidence, controlledEvidence, effect);
}
