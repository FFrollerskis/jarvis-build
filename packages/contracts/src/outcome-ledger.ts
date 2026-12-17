import { z } from "zod";
import { EventPayloadRefSchema, type EventPayloadRef } from "./event-types.ts";
import { MemorySpaceSchema, type MemorySpace } from "./identity.ts";
import { IsoTimeSchema, OutcomeStateSchema, RiskClassSchema } from "./learning-events.ts";
import { CORRELATION_ID_FORMAT } from "./trace-context.ts";

/**
 * WP-EV11 (HF2 EV-11, PCF-6-10): UTFALLS- OG EVIDENSLAGERET. En beslutning -> en handling -> en MÅLT observasjon, med en kausalitets- og påstandsvakt som er den ENESTE som får gi en påstand om effekt.
 * DORMANT bak `JARVIS_EV_OUTCOME_LEDGER` (api). Lageret er EVIDENS, aldri myndighet: ingenting i denne filen gir en rettighet, en autonominivå-endring, et budsjett eller en modellvei (L6/D-397).
 *
 * Alt som lagres er ID-er, slugs, lukkede enums, endelige tall og ISO-tider: INGEN fritekst (L3). En peker (`EventPayloadRef`, `measurement_source_*`) peker inn i et kjent lager; den bærer aldri innhold.
 * Påstanden (`OutcomeClaim`) lagres ALDRI: den UTLEDES ved lesing av `classifyClaim` i modulen (L5: `improved` krever et forhåndsregistrert A/B- eller holdout-eksperiment). Kontrakten importerer aldri modulen.
 * Utfallstilstanden gjenbruker `CI_OUTCOME_STATES` (HF6), referansene gjenbruker `EventPayloadRefSchema` (en observasjon refereres som `{kind: "evidence", id}`).
 */

export const OUTCOME_LEDGER_CONTRACT_VERSION = 1 as const;

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Lukkede ordforråd (hvert ordforråd har en CHECK-liste i migrasjon 285; `wpev11-vocabulary-parity.test.ts` pinner likheten)
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Domenene lageret kan romme. Bare `ads` har en produsent i EV-11; de andre er forberedt (DEFERRED: UA-3/4/7, EV12/EV13). */
export const OUTCOME_DOMAINS = Object.freeze(["ads", "sales", "coding", "models", "voice", "personal"] as const);
export type OutcomeDomain = (typeof OUTCOME_DOMAINS)[number];
export const OutcomeDomainSchema = z.enum(OUTCOME_DOMAINS);

/** Hvordan effekten ble isolert. `ab_test`/`holdout` er de ENESTE som kan gi en kausal påstand; `control_period` (før/etter) og `none` er observasjon. */
export const OUTCOME_CAUSAL_METHODS = Object.freeze(["ab_test", "holdout", "control_period", "none"] as const);
export type OutcomeCausalMethod = (typeof OUTCOME_CAUSAL_METHODS)[number];
export const OutcomeCausalMethodSchema = z.enum(OUTCOME_CAUSAL_METHODS);
/** Metodene et FORHÅNDSREGISTRERT design kan ha (`none` har ikke et design). */
export const OUTCOME_DESIGN_METHODS = Object.freeze(["ab_test", "holdout", "control_period"] as const);
export type OutcomeDesignMethod = (typeof OUTCOME_DESIGN_METHODS)[number];
export const OutcomeDesignMethodSchema = z.enum(OUTCOME_DESIGN_METHODS);
/** De to metodene som er KONTROLLERTE (tilfeldig/deterministisk tilordning med en kontroll- eller holdout-arm). */
export const OUTCOME_CONTROLLED_METHODS = Object.freeze(["ab_test", "holdout"] as const);

export const OUTCOME_CAUSAL_CONFIDENCE = Object.freeze(["none", "low", "medium", "high"] as const);
export type OutcomeCausalConfidence = (typeof OUTCOME_CAUSAL_CONFIDENCE)[number];
export const OutcomeCausalConfidenceSchema = z.enum(OUTCOME_CAUSAL_CONFIDENCE);

/** Påstandene vakten kan utlede. Rekkefølgen er IKKE en rangering. */
export const OUTCOME_CLAIMS = Object.freeze(["improved", "worsened", "no_detectable_change", "observed_after", "insufficient_evidence"] as const);
export type OutcomeClaim = (typeof OUTCOME_CLAIMS)[number];
export const OutcomeClaimSchema = z.enum(OUTCOME_CLAIMS);

/** Hvem målingen kan komme fra (L4). Bare to: deterministisk kode eller eierens bekreftelse. Modelltekst, e-post, web og verktøyoutput er aldri en målekilde. */
export const OUTCOME_SOURCE_TRUST = Object.freeze(["deterministic", "owner_confirmed"] as const);
export type OutcomeSourceTrust = (typeof OUTCOME_SOURCE_TRUST)[number];
export const OutcomeSourceTrustSchema = z.enum(OUTCOME_SOURCE_TRUST);

/** Kjente forstyrrende faktorer (lukkede koder; ingen fritekst). */
export const OUTCOME_CONFOUNDERS = Object.freeze([
  "seasonality",
  "concurrent_change",
  "traffic_mix_shift",
  "budget_change",
  "tracking_change",
  "external_event",
  "novelty_effect",
  "selection_bias",
  "data_gap"
] as const);
export type OutcomeConfounder = (typeof OUTCOME_CONFOUNDERS)[number];
export const OutcomeConfounderSchema = z.enum(OUTCOME_CONFOUNDERS);
export const OUTCOME_MAX_CONFOUNDERS = 8;

export const OUTCOME_EXPERIMENT_STATUSES = Object.freeze(["registered", "running", "closed", "aborted"] as const);
export type OutcomeExperimentStatus = (typeof OUTCOME_EXPERIMENT_STATUSES)[number];
export const OutcomeExperimentStatusSchema = z.enum(OUTCOME_EXPERIMENT_STATUSES);
/** Statusen kan bare gå FREMOVER (trigger i migrasjon 285): rang registered 0 < running 1 < closed = aborted 2; closed og aborted er endelige. */
export const OUTCOME_EXPERIMENT_STATUS_RANK: Readonly<Record<OutcomeExperimentStatus, number>> = Object.freeze({ registered: 0, running: 1, closed: 2, aborted: 2 });

export const OUTCOME_ACTION_STATUSES = Object.freeze(["planned", "executed", "skipped", "failed"] as const);
export type OutcomeActionStatus = (typeof OUTCOME_ACTION_STATUSES)[number];
export const OutcomeActionStatusSchema = z.enum(OUTCOME_ACTION_STATUSES);

export const OUTCOME_DATA_QUALITIES = Object.freeze(["ok", "degraded", "unknown"] as const);
export type OutcomeDataQuality = (typeof OUTCOME_DATA_QUALITIES)[number];
export const OutcomeDataQualitySchema = z.enum(OUTCOME_DATA_QUALITIES);

export const OUTCOME_DIRECTIONS = Object.freeze(["increase", "decrease"] as const);
export type OutcomeDirection = (typeof OUTCOME_DIRECTIONS)[number];
export const OutcomeDirectionSchema = z.enum(OUTCOME_DIRECTIONS);

/** `proportion` = treff/n (samme formel som vekst-modulens `twoProportionTest`); `mean` = n/snitt/standardavvik; `ratio_of_sums` (kost per klikk o.l.) er IKKE støttet av estimatoren og gir `insufficient_evidence`. */
export const OUTCOME_METRIC_KINDS = Object.freeze(["proportion", "mean", "ratio_of_sums"] as const);
export type OutcomeMetricKind = (typeof OUTCOME_METRIC_KINDS)[number];
export const OutcomeMetricKindSchema = z.enum(OUTCOME_METRIC_KINDS);

export const OUTCOME_VERIFIER_KINDS = Object.freeze(["rule", "owner"] as const);
export type OutcomeVerifierKind = (typeof OUTCOME_VERIFIER_KINDS)[number];
export const OutcomeVerifierKindSchema = z.enum(OUTCOME_VERIFIER_KINDS);

/** Kildene en skriver kan oppgi (`source`-merkingen, regel 4). En ny produsent = en bevisst endring av denne listen. */
export const OUTCOME_WRITE_SOURCES = Object.freeze(["growth_experiment_projector", "owner_confirmed_entry"] as const);
export type OutcomeWriteSource = (typeof OUTCOME_WRITE_SOURCES)[number];
export const OutcomeWriteSourceSchema = z.enum(OUTCOME_WRITE_SOURCES);

/** Rom som IKKE kan læres av (L8): helse og gjest. Skriving avvises med `space_not_learnable`; ingen lesing, ingen eksport. */
export const OUTCOME_NON_LEARNABLE_SPACES = Object.freeze(["health", "guest"] as const);
export const OUTCOME_LEARNABLE_SPACES = Object.freeze(["personal", "business", "project", "home", "shared"] as const);
export type OutcomeLearnableSpace = (typeof OUTCOME_LEARNABLE_SPACES)[number];
export const OutcomeLearnableSpaceSchema = z.enum(OUTCOME_LEARNABLE_SPACES);
export function isOutcomeLearnableSpace(space: string): space is OutcomeLearnableSpace {
  return (OUTCOME_LEARNABLE_SPACES as readonly string[]).includes(space);
}

/** Erfaringsmotorens signal (RÅDGIVENDE): kan bare senkes automatisk; `review_candidate` er et signal til eieren, aldri en tillatelse. */
export const OUTCOME_TRUST_SIGNALS = Object.freeze(["lower", "hold", "review_candidate"] as const);
export type OutcomeTrustSignal = (typeof OUTCOME_TRUST_SIGNALS)[number];
export const OutcomeTrustSignalSchema = z.enum(OUTCOME_TRUST_SIGNALS);
/** `review_candidate` krever minst så mange KONTROLLERTE `improved` (og ingen negative observasjoner). */
export const OUTCOME_REVIEW_CANDIDATE_MIN_CONTROLLED_IMPROVED = 3;

/** Hvorfor vakten ga akkurat denne påstanden (lukkede koder; vises i rapporter, aldri som fritekst). */
export const OUTCOME_CLAIM_REASONS = Object.freeze([
  "controlled_effect",
  "method_not_controlled",
  "not_preregistered",
  "sample_too_small",
  "control_missing",
  "data_quality",
  "source_not_deterministic",
  "metric_unsupported",
  "superseded",
  "experiment_aborted",
  "experiment_not_closed",
  "outcome_unusable",
  "interval_includes_zero",
  "no_numbers",
  "estimators_disagree",
  "metric_not_primary"
] as const);
export type OutcomeClaimReason = (typeof OUTCOME_CLAIM_REASONS)[number];
export const OutcomeClaimReasonSchema = z.enum(OUTCOME_CLAIM_REASONS);

/** Lukkede avslagsgrunner for skrivestien (aldri rå databasetekst, aldri innhold). */
export const OUTCOME_REJECT_REASONS = Object.freeze([
  "invalid_input",
  "source_not_allowed",
  "space_not_learnable",
  "secret_detected",
  "idempotency_conflict",
  "parent_not_found",
  "design_invalid",
  "status_transition_invalid",
  "scope_denied",
  "cross_space_denied",
  "ledger_unavailable"
] as const);
export type OutcomeRejectReason = (typeof OUTCOME_REJECT_REASONS)[number];
export const OutcomeRejectReasonSchema = z.enum(OUTCOME_REJECT_REASONS);

/** De fire tabellene (alle `ORG_OWNED`; migrasjon 285). Barn først = sletterekkefølge. */
export const OUTCOME_LEDGER_TABLES = Object.freeze(["outcome_ledger_actions", "outcome_ledger_observations", "outcome_ledger_decisions", "outcome_ledger_experiments"] as const);
export type OutcomeLedgerTable = (typeof OUTCOME_LEDGER_TABLES)[number];

/** Oppbevaring av beslutningstrær (`JARVIS_EV_OUTCOME_RETENTION_DAYS`): standard 365, heltall 30-3650; ugyldig verdi nekter oppstart. */
export const OUTCOME_RETENTION_DEFAULT_DAYS = 365;
export const OUTCOME_RETENTION_MIN_DAYS = 30;
export const OUTCOME_RETENTION_MAX_DAYS = 3650;

/** Fast konfidensnivå (95 %). Z-verdien er `normalQuantile(0.975)` i vekst-modulen; likheten er pinnet av en kryss-test i `apps/api/test`. */
export const OUTCOME_CONFIDENCE_LEVEL = 0.95;
export const OUTCOME_Z_95 = 1.959963984540054;

/**
 * GULVET for utvalget per arm (D-497, tatt av lead etter review): under 30 enheter per arm bærer verken Wald-intervallet eller z-testen en påstand (normaltilnærmingen). `min_sample_per_arm` kan ikke oppgis lavere (zod, CHECK i migrasjon 285),
 * og vakten bruker det STRENGESTE av det oppgitte minimumet og gulvet (belte: også en rad satt inn utenom skriveporten blir aldri en påstand under gulvet). ÆRLIG GRENSE: selv ved 30 per arm er Wald-intervallet for andeler anti-konservativt;
 * gulvet fjerner det grove (n = 1-3), ikke alt (omfanget står i runbooken).
 */
export const OUTCOME_MIN_SAMPLE_PER_ARM_FLOOR = 30;
/** For andeler: minst så mange treff OG bom per arm før vakten gir en påstand (n·p >= 5 og n·(1-p) >= 5, den vanlige regelen for normaltilnærming av en andel). */
export const OUTCOME_MIN_EVENTS_PER_ARM = 5;
/** Høyeste vindusbredde i døgn for et design og for en observasjon (ett år og en skuddag; zod og CHECK i migrasjon 285). Et lengre vindu er ikke ett målevindu, og hindrer at en måling dekker «hele fremtiden». */
export const OUTCOME_MAX_WINDOW_DAYS = 366;
const MS_PER_DAY = 86_400_000;
/** Et holdout holder tilbake et MINDRETALL: kontrollandelen er høyst 50 % (zod, CHECK i migrasjon 285 og `validateDesign` på skrivestien). */
export const OUTCOME_HOLDOUT_MAX_CONTROL_SHARE_BP = 5000;
/**
 * Hvor langt FØR lagringstidspunktet `registered_at` og `decided_at` kan ligge (CHECK i migrasjon 285): høyeste oppbevaring (3650 døgn) pluss høyeste vindu (366 døgn) = 4016 døgn. Et strammere gulv (for eksempel 366 døgn) ville avvist ekte data: vekstregisteret kan avgjøre et utfall
 * lenge etter at planen ble satt, og lageret leser utfall opp til oppbevaringsgrensen. ÆRLIG GRENSE: gulvet stopper det grove (år 2000), ikke bakdatering innenfor 4016 døgn; det som hindrer bakdatering er at BARE vekst-projektoren (en instans bundet til sin kilde) kan oppgi `registered_at`,
 * og at databasen setter `registered_at` lik lagringstidspunktet for alle andre kilder.
 */
export const OUTCOME_BACKDATE_LIMIT_DAYS = OUTCOME_RETENTION_MAX_DAYS + OUTCOME_MAX_WINDOW_DAYS;
/** Eldste tidspunkt en oppgitt `registered_at` eller `decided_at` kan ha i zod (zod kjenner ikke DB-klokka; det RELATIVE gulvet over er databasens). Ingen data i et system fra 2026 er eldre. */
export const OUTCOME_EARLIEST_TIME = "2015-01-01T00:00:00.000Z";

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Formater (låst: ingen fritekst i noe som lagres eller sendes)
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** ID-alfabetet (samme som korrelasjonskontrakten). */
export const OUTCOME_ID_FORMAT = CORRELATION_ID_FORMAT;
export const OUTCOME_SLUG_FORMAT = /^[a-z][a-z0-9_.-]{1,63}$/;
export const OUTCOME_DIGEST_FORMAT = /^[0-9a-f]{64}$/;
export const OUTCOME_EXPERIMENT_ID_FORMAT = /^oex_[0-9a-f]{32}$/;
export const OUTCOME_DECISION_ID_FORMAT = /^odc_[0-9a-f]{32}$/;
export const OUTCOME_ACTION_ID_FORMAT = /^oac_[0-9a-f]{32}$/;
export const OUTCOME_OBSERVATION_ID_FORMAT = /^oob_[0-9a-f]{32}$/;

const IdSchema = z.string().regex(OUTCOME_ID_FORMAT);
const SlugSchema = z.string().regex(OUTCOME_SLUG_FORMAT);
const DigestSchema = z.string().regex(OUTCOME_DIGEST_FORMAT);
const ExperimentIdSchema = z.string().regex(OUTCOME_EXPERIMENT_ID_FORMAT);
const DecisionIdSchema = z.string().regex(OUTCOME_DECISION_ID_FORMAT);
const ActionIdSchema = z.string().regex(OUTCOME_ACTION_ID_FORMAT);
const ObservationIdSchema = z.string().regex(OUTCOME_OBSERVATION_ID_FORMAT);
const CountSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const FiniteSchema = z.number().finite();

/** Observasjonen som `EventPayloadRef` (kind `evidence`): det andre lag (CI-1, JX) bruker for å peke på en observasjon. */
export function outcomeObservationRef(observationId: string): EventPayloadRef {
  return EventPayloadRefSchema.parse({ kind: "evidence", id: observationId });
}

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Skrivekontekst (regel 4: person, tenant, rom, kilde, task_id/session_id) og felles postfelt
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Konteksten KALLEREN bærer (utledet av økten/jobben, aldri av nyttelasten). `memory_space_id` valideres mot `OUTCOME_LEARNABLE_SPACES` av skriveren, så `health`/`guest` får den lukkede grunnen `space_not_learnable`. */
export const OutcomeWriteContextSchema = z
  .object({
    tenant_id: IdSchema,
    memory_space_id: MemorySpaceSchema,
    person_id: IdSchema,
    source: OutcomeWriteSourceSchema,
    task_id: IdSchema,
    session_id: IdSchema
  })
  .strict();
export type OutcomeWriteContext = z.infer<typeof OutcomeWriteContextSchema>;

/** Merkingen hver lagret rad bærer (kolonnene `tenant_id`, `memory_space_id`, `actor_person_id`, `source`, `task_id`, `session_id`). */
const StoredTagFields = {
  tenant_id: IdSchema,
  memory_space_id: OutcomeLearnableSpaceSchema,
  actor_person_id: IdSchema,
  source: SlugSchema,
  task_id: IdSchema,
  session_id: IdSchema,
  recorded_at: IsoTimeSchema,
  content_digest: DigestSchema
};

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Eksperiment (forhåndsregistrert design)
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const ExperimentFields = {
  idempotency_key: IdSchema,
  domain: OutcomeDomainSchema,
  method: OutcomeDesignMethodSchema,
  control_arm_key: SlugSchema,
  treatment_arm_keys: z.array(SlugSchema).min(1).max(8),
  /** Andelen enheter som blir i kontroll-/holdout-armen, i basispoeng (1-9999). Resten deles likt på behandlingsarmene. */
  control_share_bp: z.number().int().min(1).max(9999),
  /** Minst `OUTCOME_MIN_SAMPLE_PER_ARM_FLOOR` (30) per arm; se konstanten. */
  min_sample_per_arm: z.number().int().min(OUTCOME_MIN_SAMPLE_PER_ARM_FLOOR).max(1_000_000_000),
  primary_metric_key: SlugSchema,
  primary_metric_kind: OutcomeMetricKindSchema,
  expected_direction: OutcomeDirectionSchema,
  window_start: IsoTimeSchema,
  window_end: IsoTimeSchema,
  /** Når designet ble registrert. Utelatt = DB-klokka. En deterministisk produsent som projiserer fra en kilde sender kildens eget registreringstidspunkt; lagret begrenser det til `<= recorded_at` (aldri fremtid). */
  registered_at: IsoTimeSchema.optional(),
  status: OutcomeExperimentStatusSchema
};

/** Vinduet går fremover og er høyst `OUTCOME_MAX_WINDOW_DAYS` døgn. Millisekund-presis (`Date.parse`): aldri strengere enn CHECK-en i databasen, som regner på mikrosekund. */
function windowIssues(value: { window_start: string; window_end: string }, ctx: z.RefinementCtx): void {
  const span = Date.parse(value.window_end) - Date.parse(value.window_start);
  if (span <= 0) ctx.addIssue({ code: "custom", path: ["window_end"], message: "window_not_forward" });
  else if (span > OUTCOME_MAX_WINDOW_DAYS * MS_PER_DAY) ctx.addIssue({ code: "custom", path: ["window_end"], message: "window_too_long" });
}

function experimentIssues(value: { method: OutcomeDesignMethod; control_share_bp: number; control_arm_key: string; treatment_arm_keys: string[]; window_start: string; window_end: string }, ctx: z.RefinementCtx): void {
  if (new Set(value.treatment_arm_keys).size !== value.treatment_arm_keys.length) ctx.addIssue({ code: "custom", path: ["treatment_arm_keys"], message: "duplicate_arm" });
  if (value.treatment_arm_keys.includes(value.control_arm_key)) ctx.addIssue({ code: "custom", path: ["control_arm_key"], message: "control_is_also_treatment" });
  if (value.method === "holdout" && value.control_share_bp > OUTCOME_HOLDOUT_MAX_CONTROL_SHARE_BP) ctx.addIssue({ code: "custom", path: ["control_share_bp"], message: "holdout_share_too_large" });
  windowIssues(value, ctx);
}

/** Skrivesiden: en oppgitt tid kan ikke være eldre enn `OUTCOME_EARLIEST_TIME` (et år 2000 er ikke en forhåndsregistrering). Gjelder INPUT, aldri lagrede poster: databasen har det relative gulvet. */
function notBeforeEarliest(value: string | undefined, path: string, ctx: z.RefinementCtx): void {
  if (value !== undefined && Date.parse(value) < Date.parse(OUTCOME_EARLIEST_TIME)) ctx.addIssue({ code: "custom", path: [path], message: "time_before_floor" });
}

export const OutcomeExperimentInputSchema = z
  .object(ExperimentFields)
  .strict()
  .superRefine((value, ctx) => {
    experimentIssues(value, ctx);
    notBeforeEarliest(value.registered_at, "registered_at", ctx);
  });
export type OutcomeExperimentInput = z.infer<typeof OutcomeExperimentInputSchema>;

export const OutcomeExperimentRecordSchema = z
  .object({
    ...ExperimentFields,
    ...StoredTagFields,
    id: ExperimentIdSchema,
    registered_at: IsoTimeSchema,
    status_changed_at: IsoTimeSchema.nullable()
  })
  .strict()
  .superRefine(experimentIssues);
export type OutcomeExperimentRecord = z.infer<typeof OutcomeExperimentRecordSchema>;

/** Den ENE endringen en eksperimentrad tåler etter innsetting: status FREMOVER. */
export const OutcomeExperimentStatusUpdateSchema = z.object({ experiment_id: ExperimentIdSchema, status: OutcomeExperimentStatusSchema }).strict();
export type OutcomeExperimentStatusUpdate = z.infer<typeof OutcomeExperimentStatusUpdateSchema>;

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Beslutning
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const DecisionFields = {
  idempotency_key: IdSchema,
  domain: OutcomeDomainSchema,
  decision_kind: SlugSchema,
  strategy_key: SlugSchema,
  /** Subjektet beslutningen gjelder (kampanje, repo, ...) som slug-type + id: en peker, aldri et navn. */
  subject_kind: SlugSchema,
  subject_id: IdSchema,
  risk_class: RiskClassSchema,
  expected_metric_key: SlugSchema,
  expected_direction: OutcomeDirectionSchema,
  expected_window_days: z.number().int().min(1).max(366),
  /** Eksperimentet og armen beslutningen hører til (begge eller ingen). En holdout-arm er et REGISTRERT valg om IKKE å handle. */
  experiment_id: ExperimentIdSchema.optional(),
  arm: SlugSchema.optional(),
  /** Det som var kjent da beslutningen ble tatt (ikke DB-tid). `recorded_at` settes av DB-klokka. */
  decided_at: IsoTimeSchema
};

function decisionIssues(value: { experiment_id?: string | undefined; arm?: string | undefined }, ctx: z.RefinementCtx): void {
  if ((value.experiment_id === undefined) !== (value.arm === undefined)) ctx.addIssue({ code: "custom", path: ["arm"], message: "experiment_and_arm_together" });
}

export const OutcomeDecisionInputSchema = z
  .object(DecisionFields)
  .strict()
  .superRefine((value, ctx) => {
    decisionIssues(value, ctx);
    notBeforeEarliest(value.decided_at, "decided_at", ctx);
  });
export type OutcomeDecisionInput = z.infer<typeof OutcomeDecisionInputSchema>;

export const OutcomeDecisionRecordSchema = z
  .object({ ...DecisionFields, ...StoredTagFields, id: DecisionIdSchema })
  .strict()
  .superRefine(decisionIssues);
export type OutcomeDecisionRecord = z.infer<typeof OutcomeDecisionRecordSchema>;

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Handling (beslutning -> handlingspeker, tid, status)
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const ActionFields = {
  idempotency_key: IdSchema,
  decision_id: DecisionIdSchema,
  action_ref: EventPayloadRefSchema,
  status: OutcomeActionStatusSchema,
  acted_at: IsoTimeSchema
};

export const OutcomeActionInputSchema = z.object(ActionFields).strict();
export type OutcomeActionInput = z.infer<typeof OutcomeActionInputSchema>;

export const OutcomeActionRecordSchema = z
  .object({ ...ActionFields, ...StoredTagFields, id: ActionIdSchema })
  .strict();
export type OutcomeActionRecord = z.infer<typeof OutcomeActionRecordSchema>;

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Observasjon (målt utfall; tall er OPPSUMMERTE per arm)
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Oppsummerte tall for én arm. `proportion`: `value` = antall treff (heltall 0..n); `mean`: `value` = snitt og `spread` = utvalgsstandardavvik; `ratio_of_sums`: `value` = forholdstallet (ikke støttet av estimatoren). */
export const OutcomeArmSummarySchema = z
  .object({ n: CountSchema, value: FiniteSchema, spread: z.number().finite().min(0).optional() })
  .strict();
export type OutcomeArmSummary = z.infer<typeof OutcomeArmSummarySchema>;

function armIssues(kind: OutcomeMetricKind, arm: OutcomeArmSummary | undefined, path: string, ctx: z.RefinementCtx): void {
  if (arm === undefined) return;
  if (kind === "proportion") {
    if (!Number.isInteger(arm.value) || arm.value < 0 || arm.value > arm.n) ctx.addIssue({ code: "custom", path: [path, "value"], message: "proportion_hits_out_of_range" });
    if (arm.spread !== undefined) ctx.addIssue({ code: "custom", path: [path, "spread"], message: "spread_not_allowed" });
  } else if (kind === "mean") {
    if (arm.spread === undefined) ctx.addIssue({ code: "custom", path: [path, "spread"], message: "spread_required" });
  } else {
    if (arm.value < 0) ctx.addIssue({ code: "custom", path: [path, "value"], message: "ratio_negative" });
    if (arm.spread !== undefined) ctx.addIssue({ code: "custom", path: [path, "spread"], message: "spread_not_allowed" });
  }
}

const ObservationFields = {
  idempotency_key: IdSchema,
  decision_id: DecisionIdSchema,
  experiment_id: ExperimentIdSchema.optional(),
  /** Behandlingsarmen tallene gjelder (en variant i eksperimentet). */
  arm_key: SlugSchema.optional(),
  metric_key: SlugSchema,
  metric_kind: OutcomeMetricKindSchema,
  treatment: OutcomeArmSummarySchema,
  control: OutcomeArmSummarySchema.optional(),
  window_start: IsoTimeSchema,
  window_end: IsoTimeSchema,
  /** Pekeren til der tallene kommer fra (slug-type + id). Kildens eget dom er en PEKER, aldri sannhet. */
  measurement_source_kind: SlugSchema,
  measurement_source_id: IdSchema,
  source_trust: OutcomeSourceTrustSchema,
  verifier_kind: OutcomeVerifierKindSchema,
  verifier_ref: IdSchema.optional(),
  outcome_state: OutcomeStateSchema,
  data_quality: OutcomeDataQualitySchema,
  confounders: z.array(OutcomeConfounderSchema).max(OUTCOME_MAX_CONFOUNDERS),
  method: OutcomeCausalMethodSchema,
  /** Observasjonen dette erstatter (samme beslutning). En erstattet observasjon gir aldri en påstand. */
  supersedes: ObservationIdSchema.optional()
};

type ObservationShape = {
  metric_kind: OutcomeMetricKind;
  treatment: OutcomeArmSummary;
  control?: OutcomeArmSummary | undefined;
  window_start: string;
  window_end: string;
  confounders: string[];
  method: OutcomeCausalMethod;
  experiment_id?: string | undefined;
  arm_key?: string | undefined;
};

function observationIssues(value: ObservationShape, ctx: z.RefinementCtx): void {
  armIssues(value.metric_kind, value.treatment, "treatment", ctx);
  armIssues(value.metric_kind, value.control, "control", ctx);
  windowIssues(value, ctx);
  if (new Set(value.confounders).size !== value.confounders.length) ctx.addIssue({ code: "custom", path: ["confounders"], message: "duplicate_confounder" });
  if ((value.method === "ab_test" || value.method === "holdout") && (value.experiment_id === undefined || value.arm_key === undefined)) ctx.addIssue({ code: "custom", path: ["experiment_id"], message: "controlled_method_needs_experiment_and_arm" });
  if ((value.experiment_id === undefined) !== (value.arm_key === undefined)) ctx.addIssue({ code: "custom", path: ["arm_key"], message: "experiment_and_arm_together" });
}

/** Skrivesiden: produsenten oppgir ALDRI kausal tillit; skriveren utleder den (`deriveCausalConfidence`) så ingen produsent kan hevde mer enn vakten gir. */
export const OutcomeObservationInputSchema = z.object(ObservationFields).strict().superRefine(observationIssues);
export type OutcomeObservationInput = z.infer<typeof OutcomeObservationInputSchema>;

export const OutcomeObservationRecordSchema = z
  .object({ ...ObservationFields, ...StoredTagFields, id: ObservationIdSchema, causal_confidence: OutcomeCausalConfidenceSchema })
  .strict()
  .superRefine((value, ctx) => {
    observationIssues(value, ctx);
    if ((value.method === "none" || value.method === "control_period") && value.causal_confidence !== "none" && value.causal_confidence !== "low") ctx.addIssue({ code: "custom", path: ["causal_confidence"], message: "uncontrolled_method_confidence_capped" });
  });
export type OutcomeObservationRecord = z.infer<typeof OutcomeObservationRecordSchema>;

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Utledet vurdering (lagres ALDRI), erfaringshistorikk og tellinger
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const OutcomeEffectSchema = z
  .object({ diff: FiniteSchema, ci_low: FiniteSchema, ci_high: FiniteSchema, level: z.literal(OUTCOME_CONFIDENCE_LEVEL) })
  .strict();
export type OutcomeEffect = z.infer<typeof OutcomeEffectSchema>;

/** Det vakten utleder for én observasjon. `controlled` = metode ab_test/holdout OG forhåndsregistrert OG kontrollarm med nok utvalg (det som kreves for å telle som kontrollert evidens). */
export const OutcomeAssessmentSchema = z
  .object({
    claim: OutcomeClaimSchema,
    reason: OutcomeClaimReasonSchema,
    causal_confidence: OutcomeCausalConfidenceSchema,
    controlled: z.boolean(),
    effect: OutcomeEffectSchema.nullable()
  })
  .strict();
export type OutcomeAssessment = z.infer<typeof OutcomeAssessmentSchema>;

export const OutcomeStrategyKeySchema = z.object({ domain: OutcomeDomainSchema, decision_kind: SlugSchema, strategy_key: SlugSchema }).strict();
export type OutcomeStrategyKey = z.infer<typeof OutcomeStrategyKeySchema>;

const ClaimCountsSchema = z
  .object({ improved: CountSchema, worsened: CountSchema, no_detectable_change: CountSchema, observed_after: CountSchema, insufficient_evidence: CountSchema })
  .strict();
export type OutcomeClaimCounts = z.infer<typeof ClaimCountsSchema>;

/**
 * Historikk per (domene, beslutningsslag, strategi). `observations` og `claims` er per OBSERVASJON; `controlled_improved` er antallet DISTINKTE eksperimenter med minst ett kontrollert `improved` (F-A6: duplikater og flere armer av ett eksperiment er én evidens).
 * `trust_signal` er RÅDGIVENDE: ingen boolsk verdi her kan leses som tillatelse, og ingenting endrer budsjett, autonominivå, modellvei, porter eller terskler.
 * `truncated` (L-1) er den ENESTE boolske verdien og er en avkortingsmarkør, aldri en tillatelse: den er `true` når strategien har flere beslutninger enn leseren leser per kall (de `STRATEGY_DECISION_CAP` nyeste). De eldste beslutningene og observasjonene deres er da IKKE
 * med i tellingene eller i `trust_signal`: en eldre negativ observasjon kan mangle, så `hold` og `review_candidate` er da ikke et bevis på at ingen negative finnes (signalet kan fortsatt bare senke tillit). En forbruker MÅ lese feltet før den bruker signalet.
 */
export const OutcomeTrackRecordSchema = z
  .object({
    key: OutcomeStrategyKeySchema,
    observations: CountSchema,
    claims: ClaimCountsSchema,
    controlled_improved: CountSchema,
    negative_observed: CountSchema,
    trust_signal: OutcomeTrustSignalSchema,
    truncated: z.boolean()
  })
  .strict();
export type OutcomeTrackRecord = z.infer<typeof OutcomeTrackRecordSchema>;

/** Tellinger for rapportseksjonen: bare tall, aldri radinnhold. */
export const OutcomeLedgerCountsSchema = z
  .object({
    experiments_by_status: z.object({ registered: CountSchema, running: CountSchema, closed: CountSchema, aborted: CountSchema }).strict(),
    decisions: CountSchema,
    actions: CountSchema,
    observations: CountSchema,
    claims_by_domain_method: z.array(z.object({ domain: OutcomeDomainSchema, method: OutcomeCausalMethodSchema, claims: ClaimCountsSchema }).strict()).max(OUTCOME_DOMAINS.length * OUTCOME_CAUSAL_METHODS.length),
    last_registered_at: IsoTimeSchema.nullable(),
    truncated: z.boolean()
  })
  .strict();
export type OutcomeLedgerCounts = z.infer<typeof OutcomeLedgerCountsSchema>;

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Porter (kontrakten eier grensesnittene; modulen implementerer dem; `apps/*` og andre lag avhenger av disse)
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Skriveresultat: enten raden (nylig skrevet eller en idempotent gjentakelse) eller en lukket avslagsgrunn. */
export type OutcomeWriteResult<T> = { readonly ok: true; readonly replayed: boolean; readonly record: T } | { readonly ok: false; readonly reason: OutcomeRejectReason };

/** SKRIVEPORTEN. Kun `apps/api/src/outcome-ledger-wiring.ts` og projektoren får importere implementasjonen (`@jarvis/outcome-ledger/writer`). */
export interface OutcomeRecorderPort {
  registerExperiment(ctx: OutcomeWriteContext, input: OutcomeExperimentInput): Promise<OutcomeWriteResult<OutcomeExperimentRecord>>;
  advanceExperimentStatus(ctx: OutcomeWriteContext, update: OutcomeExperimentStatusUpdate): Promise<OutcomeWriteResult<OutcomeExperimentRecord>>;
  recordDecision(ctx: OutcomeWriteContext, input: OutcomeDecisionInput): Promise<OutcomeWriteResult<OutcomeDecisionRecord>>;
  recordAction(ctx: OutcomeWriteContext, input: OutcomeActionInput): Promise<OutcomeWriteResult<OutcomeActionRecord>>;
  recordObservation(ctx: OutcomeWriteContext, input: OutcomeObservationInput): Promise<OutcomeWriteResult<OutcomeObservationRecord>>;
}

/** Hver lesing tar NØYAKTIG ett (tenant, rom). Aldri en liste av rom, aldri aggregering på tvers. */
export const OutcomeReadScopeSchema = z.object({ tenant_id: IdSchema, memory_space_id: OutcomeLearnableSpaceSchema }).strict();
export type OutcomeReadScope = z.infer<typeof OutcomeReadScopeSchema>;

/** Monoton markør (`recorded_at`, `id`) for projektorer. ÆRLIG GRENSE: `recorded_at` er DB-tid ved innsetting, ikke commit-rekkefølge; en forbruker må være idempotent og kan lese på nytt fra en sikkerhetsmargin. */
export const OutcomeCursorSchema = z.object({ recorded_at: IsoTimeSchema, id: IdSchema }).strict();
export type OutcomeCursor = z.infer<typeof OutcomeCursorSchema>;

export type OutcomeLedgerRow =
  | { readonly table: "outcome_ledger_experiments"; readonly record: OutcomeExperimentRecord }
  | { readonly table: "outcome_ledger_decisions"; readonly record: OutcomeDecisionRecord }
  | { readonly table: "outcome_ledger_actions"; readonly record: OutcomeActionRecord }
  | { readonly table: "outcome_ledger_observations"; readonly record: OutcomeObservationRecord; readonly assessment: OutcomeAssessment };

export interface OutcomeCursorPage {
  readonly rows: readonly OutcomeLedgerRow[];
  /** Markøren å sende neste gang (null når ingenting ble lest). */
  readonly next: OutcomeCursor | null;
}

export interface OutcomeDecisionTree {
  readonly decision: OutcomeDecisionRecord;
  readonly experiment: OutcomeExperimentRecord | null;
  readonly actions: readonly OutcomeActionRecord[];
  readonly observations: readonly { readonly record: OutcomeObservationRecord; readonly assessment: OutcomeAssessment }[];
}

/** LESEPORTEN (det CI-1/JX/EX og rapporten får). Påstanden i `assessment` er utledet ved lesing; ingen metode her skriver, og ingen returnerer en tillatelse. */
export interface OutcomeLedgerReader {
  decisionTree(scope: OutcomeReadScope, decisionId: string): Promise<OutcomeDecisionTree | null>;
  listByCursor(scope: OutcomeReadScope, cursor: OutcomeCursor | null, limit: number): Promise<OutcomeCursorPage>;
  trackRecord(scope: OutcomeReadScope, key: OutcomeStrategyKey): Promise<OutcomeTrackRecord>;
  counts(scope: OutcomeReadScope): Promise<OutcomeLedgerCounts>;
}

export type OutcomeCrossSpacePurpose = "read" | "aggregate" | "learn";

export interface OutcomeCrossSpaceRequest {
  readonly tenant_id: string;
  readonly source_space: MemorySpace;
  readonly target_space: MemorySpace;
  readonly purpose: OutcomeCrossSpacePurpose;
}

/** Svaret er TYPET til alltid å avslå: en tillatende policy kan ikke uttrykkes uten en kontraktendring (L8: tverr-rom er deny-all til eieren har besluttet noe annet). */
export interface OutcomeCrossSpaceDecision {
  readonly allowed: false;
  readonly reason: "cross_space_denied";
}

export interface CrossSpaceLearningPolicyPort {
  evaluate(request: OutcomeCrossSpaceRequest): OutcomeCrossSpaceDecision;
}

export const DENY_ALL_CROSS_SPACE: CrossSpaceLearningPolicyPort = Object.freeze({
  evaluate: (): OutcomeCrossSpaceDecision => Object.freeze({ allowed: false as const, reason: "cross_space_denied" as const })
});

// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Eksport (eierens rett til innsyn; én tenant og ett rom per kall)
// ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const OUTCOME_EXPORT_KIND = "jarvis.outcome_ledger_export" as const;
/** Tak per tabell i én eksport (en lang historikk gir `truncated: true`, aldri en stille avkorting). */
export const OUTCOME_EXPORT_MAX_ROWS = 20_000;

export const OutcomeLedgerExportSchema = z
  .object({
    kind: z.literal(OUTCOME_EXPORT_KIND),
    contract_version: z.literal(OUTCOME_LEDGER_CONTRACT_VERSION),
    tenant_id: IdSchema,
    memory_space_id: OutcomeLearnableSpaceSchema,
    exported_at: IsoTimeSchema,
    truncated: z.boolean(),
    experiments: z.array(OutcomeExperimentRecordSchema).max(OUTCOME_EXPORT_MAX_ROWS),
    decisions: z.array(OutcomeDecisionRecordSchema).max(OUTCOME_EXPORT_MAX_ROWS),
    actions: z.array(OutcomeActionRecordSchema).max(OUTCOME_EXPORT_MAX_ROWS),
    observations: z.array(OutcomeObservationRecordSchema).max(OUTCOME_EXPORT_MAX_ROWS)
  })
  .strict();
export type OutcomeLedgerExport = z.infer<typeof OutcomeLedgerExportSchema>;
