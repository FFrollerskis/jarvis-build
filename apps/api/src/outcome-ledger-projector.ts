// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import { z } from "zod";
import {
  OUTCOME_ID_FORMAT,
  OUTCOME_MIN_SAMPLE_PER_ARM_FLOOR,
  OUTCOME_REJECT_REASONS,
  OUTCOME_SLUG_FORMAT,
  type OutcomeArmSummary,
  type OutcomeDecisionInput,
  type OutcomeExperimentInput,
  type OutcomeLedgerReader,
  type OutcomeMetricKind,
  type OutcomeObservationInput,
  type OutcomeRecorderPort,
  type OutcomeState,
  type OutcomeWriteContext
} from "@jarvis/contracts";
import { withMemoryTransaction } from "@jarvis/memory";

/**
 * WP-EV11 punkt 9: DEN FØRSTE DETERMINISTISKE PRODUSENTEN til utfalls- og evidenslageret. Den leser vekst-eksperimentregisteret (migrasjon 112/113: plan, varianter, observasjoner og `marketing_experiment_outcomes`) og FØRER et avgjort
 * eksperiment som lagerets eksperiment (metode ab_test), en beslutning per behandlingsvariant og en observasjon per behandlingsvariant med OPPSUMMERTE tall (visninger, klikk, konverteringer, utgift og omsetning summert over målevinduet: tallene
 * er de SAMME som verdiktet bygde på, lest fra utfallets egen lagrede evaluering, aldri regnet om fra levende data).
 *
 * Ingen modell, ingen tilfeldighet og ingen klokke i selve avbildningen (`buildProjection` er ren). Kildens dom (winner, no_winner, inconclusive, abandoned) lagres som en PEKER (`measurement_source_kind` + utfalls-id), aldri som sannhet: lagerets
 * EGEN vakt (`classifyClaim`) utleder tillit og påstand fra tallene og designet. Produsenten kan ikke heve en påstand: den oppgir aldri kausal tillit, og tallene den ikke kan representere (klikk over visninger) føres ikke i det hele tatt.
 *
 * Valg som avgjør hva lagerets vakt kan si (hvert er konservativt):
 *  - registreringstiden er den SENESTE av planens `updated_at` og variantenes `created_at` (ikke planens opprettelse: `setPlan` er en upsert som kan flytte vindu og metrikk etter at tall finnes, så `created_at` ville latt en omskrevet plan
 *    stå som forhåndsregistrert). Et design som endres etter at det ble ført i lageret gir `design_changed` (ingenting føres på nytt: lageret beholder det opprinnelig registrerte designet);
 *  - `source_trust` er `deterministic` KUN når utfallet er avgjort av en regel (ikke eieren) OG alle observasjonsrader i vinduet er maskinkilder (`provider_sync`, `derived_from_campaign`); ellers `owner_confirmed` (påstanden blir da aldri mer enn `observed_after`);
 *  - utfallstilstanden er PER ARM og vekstens dom er en øvre grense (F-A2): `SUCCESS` KUN for varianten utfallet pekte ut som vinner; `UNKNOWN` for alle andre armer (også alle armer ved `no_winner`) og når regelen eller eieren sa ikke avgjort; `ABORTED` (forlatt). Lageret setter aldri `FAILED` (og heller ikke `PARTIAL`);
 *  - lagerets eksperiment føres alltid som `running` og flyttes deretter FREMOVER til `closed` (konkludert) eller `aborted` (forlatt) etter kildens egen status, så `registerExperiment` er idempotent selv når statusen senere endres;
 *  - bare utfall yngre enn oppbevaringsgrensen leses (ellers ville produsenten ført gamle rader tilbake etter at oppbevaringen slettet dem) og høyst `MAX_EXPERIMENTS_PER_TENANT_RUN` eksperimenter per tenant per kjøring (de nyeste først).
 *
 * Idempotent på kilde-id: hver rad har en nøkkel utledet av eksperiment-/utfalls-/variant-id, så en gjentakelse gir 0 nye rader og en avbrutt kjøring fortsetter uten duplikater. Hver skriving er sin egen transaksjon (lagerets skriveport); det
 * finnes ingen skriving tilbake til vekst-tabellene. Feil logges aldri med feilteksten (kun faste koder), og én tenants feil stopper aldri de andre (se `outcome-ledger-wiring.ts`).
 */

export const PROJECTOR_SOURCE = "growth_experiment_projector";
export const PROJECTOR_PERSON = "system";
export const MEASUREMENT_SOURCE_KIND = "growth_experiment_outcome";
export const DECISION_KIND = "ad_variant_test";
export const SUBJECT_KIND = "experiment_variant";
export const PROJECTOR_SPACE = "business" as const;
/** Høyst så mange eksperimenter per tenant per kjøring (de nyeste utfallene først). Taket er synlig i oppsummeringen (`capped`), aldri en stille avkorting. */
export const MAX_EXPERIMENTS_PER_TENANT_RUN = 200;
/** Lagerets øvre grense for `min_sample_per_arm` (kontrakten); en plan med et høyere krav kan ikke føres uten å svekke kravet, så den hoppes over (det samme gjelder et krav under gulvet, `OUTCOME_MIN_SAMPLE_PER_ARM_FLOOR`). */
const MAX_MIN_SAMPLE = 1_000_000_000;
/** Lagerets øvre grense for behandlingsarmer per eksperiment (kontrakten). */
const MAX_TREATMENT_ARMS = 8;
const MAX_WINDOW_DAYS = 366;
const DAY_MS = 86_400_000;
/** Utfallets lagringstid fra vekstregisteret har ALLTID denne faste formen (seks desimaler, UTC): bare da kan den sammenlignes leksikografisk med planens vindusslutt, og en annen form føres ikke. */
const MICRO_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export const SKIP_REASONS = Object.freeze([
  "plan_missing", "evidence_unreadable", "evidence_mismatch", "no_control", "no_treatment", "too_many_arms", "variant_missing", "id_unusable", "min_sample_out_of_range", "window_unusable", "design_changed", "status_conflict"
] as const);
export type SkipReason = (typeof SKIP_REASONS)[number];

// ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Lesemodellen (det SQL leverer) og evalueringen utfallet lagret
// ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface GrowthSource {
  readonly experiment_id: string;
  /** `marketing_experiments.status`: draft | running | concluded | abandoned. */
  readonly experiment_status: string;
  readonly outcome: {
    readonly id: string;
    readonly verdict: string;
    /** Variant-id til vinneren utfallet pekte ut (`marketing_experiment_outcomes.winner_variant_id`; satt bare ved verdikt `winner`, og kan være kontrollen når eieren valgte den). Leses fra utfallets EGEN kolonne, aldri fra evalueringen i evidensen (eieren kan overstyre avgjørelsen). */
    readonly winner_variant_id: string | null;
    readonly decided_by: string;
    readonly primary_metric: string;
    /** `marketing_experiment_outcomes.evidence` (jsonb), uparset. */
    readonly evidence: unknown;
    /** Når utfallet ble lagret i vekstregisteret (UTC, alltid seks desimaler). Observasjonens vindu slutter aldri etter dette. */
    readonly created_at: string;
  };
  readonly plan: {
    readonly primary_metric: string;
    readonly metric_direction: string;
    /** `YYYY-MM-DD` (inklusiv). */
    readonly window_start: string;
    /** Dagen ETTER siste måledag, `YYYY-MM-DD` (eksklusiv slutt). */
    readonly window_end_exclusive: string;
    readonly window_days: number;
    readonly min_impressions: string;
    /** UTC ISO med mikrosekunder. */
    readonly updated_at: string;
  } | null;
  readonly variants: ReadonlyArray<{ readonly variant_id: string; readonly variant_key: string; readonly variant_kind: string; readonly is_control: boolean; readonly created_at: string }>;
  /** Observasjonsradene i målevinduet: antall og om ALLE er maskinkilder. */
  readonly observations: { readonly rows: number; readonly machine_sourced: boolean };
}

const Count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const Totals = z.object({ impressions: Count, clicks: Count, conversions: Count, spend_ore: Count, revenue_ore: Count });
const EvaluationVariant = z.object({ variant_id: z.string().min(1).max(200), variant_key: z.string().min(1).max(64), is_control: z.boolean(), totals: Totals });
const Evidence = z.object({
  evaluation: z.object({
    metric: z.enum(["ctr", "cvr", "cpc", "cpa", "roas"]),
    verdict: z.enum(["winner", "no_winner", "inconclusive"]),
    data_quality: z.array(z.string().max(200)).max(200),
    variants: z.array(EvaluationVariant).min(1).max(64)
  })
});
type Metric = "ctr" | "cvr" | "cpc" | "cpa" | "roas";
type Totals = z.infer<typeof Totals>;

const KIND_OF: Readonly<Record<Metric, OutcomeMetricKind>> = { ctr: "proportion", cvr: "proportion", cpc: "ratio_of_sums", cpa: "ratio_of_sums", roas: "ratio_of_sums" };

/** Tallene for én arm i metrikkens egne enheter (nevneren er utvalget). Forholdstall (kost per klikk o.l.) bærer `n` = nevneren og `value` = forholdet; lagerets vakt støtter dem ikke og gir `insufficient_evidence`. */
function armOf(metric: Metric, t: Totals): OutcomeArmSummary {
  switch (metric) {
    case "ctr": return { n: t.impressions, value: t.clicks };
    case "cvr": return { n: t.clicks, value: t.conversions };
    case "cpc": return { n: t.clicks, value: t.clicks > 0 ? t.spend_ore / t.clicks : 0 };
    case "cpa": return { n: t.conversions, value: t.conversions > 0 ? t.spend_ore / t.conversions : 0 };
    case "roas": return { n: t.spend_ore, value: t.spend_ore > 0 ? t.revenue_ore / t.spend_ore : 0 };
  }
}

/** Kan tallene representeres i lagerets kontrakt? (Andel: heltall treff 0..n; forholdstall: endelig og ikke-negativt.) Klikk over visninger er en kildefeil som føres ikke. */
function armRepresentable(kind: OutcomeMetricKind, arm: OutcomeArmSummary): boolean {
  if (kind === "proportion") return Number.isInteger(arm.value) && arm.value >= 0 && arm.value <= arm.n;
  return Number.isFinite(arm.value) && arm.value >= 0;
}

// ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Avbildningen (ren)
// ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface ProjectedArm {
  readonly variant_key: string;
  readonly decision: Omit<OutcomeDecisionInput, "experiment_id">;
  /** `null` = tallene kan ikke representeres (kildefeil); beslutningen føres, men ingen observasjon. */
  readonly observation: Omit<OutcomeObservationInput, "decision_id" | "experiment_id" | "supersedes"> | null;
}

export interface Projection {
  readonly experiment: OutcomeExperimentInput;
  readonly target_status: "running" | "closed" | "aborted";
  readonly outcome_id: string;
  readonly arms: readonly ProjectedArm[];
}

export type BuildResult = { readonly ok: true; readonly projection: Projection } | { readonly ok: false; readonly reason: SkipReason };

const skip = (reason: SkipReason): BuildResult => ({ ok: false, reason });
const byKey = (a: { variant_key: string }, b: { variant_key: string }): number => (a.variant_key < b.variant_key ? -1 : a.variant_key > b.variant_key ? 1 : 0);
const armKeyOf = (variantKey: string): string => `arm_${variantKey}`;
const validId = (value: string): boolean => OUTCOME_ID_FORMAT.test(value);

/** Vekstregisterets avgjører og målekildene til kildetilliten (se filhodet). */
function trustOf(source: GrowthSource): "deterministic" | "owner_confirmed" {
  return source.outcome.decided_by === "rule" && source.observations.rows > 0 && source.observations.machine_sourced ? "deterministic" : "owner_confirmed";
}

/**
 * Utfallstilstanden er PER ARM (F-A2): vekstens dom er en øvre grense for hva lageret kan påstå. Vakten påstår `improved` fra tallene alene (Wald-intervall og samlet-varians-z på 95 %), mens vekst avgjør strengere (flerhetskorreksjon, praktisk terskel og planens eget nivå). En arm er derfor
 * bare målt (`SUCCESS`) når kilden selv pekte ut akkurat DENNE varianten som vinner. Alt annet er `UNKNOWN` (ikke avgjort til denne armens fordel): `no_winner` for alle armer, `inconclusive`, alle andre armer i en `winner`, og et verdikt lageret ikke kjenner (feiler lukket).
 * `abandoned` er `ABORTED` uansett evaluering. En eier kan avgjøre `winner` mot en evaluering som selv sa `inconclusive`: da er ingen arm målt. Lageret setter aldri `FAILED` på egen hånd.
 */
function outcomeStateOf(source: GrowthSource, evaluationVerdict: string, variantId: string): OutcomeState {
  const outcome = source.outcome;
  if (outcome.verdict === "abandoned") return "ABORTED";
  if (evaluationVerdict === "inconclusive") return "UNKNOWN";
  return outcome.verdict === "winner" && outcome.winner_variant_id === variantId ? "SUCCESS" : "UNKNOWN";
}

const riskClassOf = (variantKind: string): "B" | "C" => (variantKind === "budget" || variantKind === "bid" ? "C" : "B");

/**
 * Ren avbildning fra det vekstregisteret leverer til det lagerets skriveport tar imot. Gir en lukket hoppe-årsak i stedet for å gjette når kilden ikke kan føres (ingen kontroll, uleselig evaluering, uforenlig design).
 * `registered_at` er den seneste av planens `updated_at` og variantenes `created_at` (ISO-strenger med fast format sammenlignes leksikografisk).
 */
export function buildProjection(source: GrowthSource): BuildResult {
  const plan = source.plan;
  if (plan === null) return skip("plan_missing");
  const parsed = Evidence.safeParse(source.outcome.evidence);
  if (!parsed.success) return skip("evidence_unreadable");
  const evaluation = parsed.data.evaluation;
  const metric: Metric = evaluation.metric;
  if (metric !== plan.primary_metric || source.outcome.primary_metric !== plan.primary_metric) return skip("evidence_mismatch");
  const controls = evaluation.variants.filter((v) => v.is_control);
  if (controls.length !== 1) return skip("no_control");
  const control = controls[0]!;
  const treatments = evaluation.variants.filter((v) => !v.is_control).sort(byKey);
  if (treatments.length === 0) return skip("no_treatment");
  if (treatments.length > MAX_TREATMENT_ARMS) return skip("too_many_arms");
  const known = new Map(source.variants.map((v) => [v.variant_id, v]));
  for (const v of evaluation.variants) if (!known.has(v.variant_id)) return skip("variant_missing");
  // Planens eget krav føres uendret eller ikke i det hele tatt: et krav under lagerets gulv (30 per arm) heves ALDRI stille til gulvet (lageret ville da hevde et strengere design enn det kilden registrerte), og et krav over taket kan ikke føres.
  const minSample = Number(plan.min_impressions);
  if (!Number.isSafeInteger(minSample) || minSample < OUTCOME_MIN_SAMPLE_PER_ARM_FLOOR || minSample > MAX_MIN_SAMPLE) return skip("min_sample_out_of_range");
  const keys = [control.variant_key, ...treatments.map((t) => t.variant_key)];
  const ids = [source.experiment_id, source.outcome.id, ...evaluation.variants.map((v) => v.variant_id)];
  const composed = [`grw-exp:${source.experiment_id}`, ...treatments.flatMap((t) => [`grw-dec:${source.experiment_id}:${t.variant_key}`, `grw-obs:${source.outcome.id}:${t.variant_key}`])];
  if (!ids.every(validId) || !composed.every(validId) || !keys.every((k) => OUTCOME_SLUG_FORMAT.test(armKeyOf(k)))) return skip("id_unusable");

  const kind = KIND_OF[metric];
  const direction = plan.metric_direction === "lower_is_better" ? "decrease" : "increase";
  const windowStart = `${plan.window_start}T00:00:00Z`;
  const windowEnd = `${plan.window_end_exclusive}T00:00:00Z`;
  // Designets vindu er det PLANLAGTE (høyst 366 døgn, og fremover). Observasjonens vindu er MÅLT og er derfor over når utfallet ble lagret: en måling som ble avgjort før planlagt slutt dekker ikke resten (slutten klippes til lagringstidspunktet).
  // Kan ingen av dem føres (over 366 døgn, en lagringstid uten fast form, eller et målt vindu uten bredde: det dekker også et planlagt vindu uten bredde) hoppes eksperimentet over i stedet for å gjette.
  if (Date.parse(windowEnd) - Date.parse(windowStart) > MAX_WINDOW_DAYS * DAY_MS || !MICRO_ISO.test(source.outcome.created_at)) return skip("window_unusable");
  const observedEnd = source.outcome.created_at < `${plan.window_end_exclusive}T00:00:00.000000Z` ? source.outcome.created_at : windowEnd;
  if (!(Date.parse(observedEnd) > Date.parse(windowStart))) return skip("window_unusable");
  const registeredAt = [plan.updated_at, ...source.variants.map((v) => v.created_at)].reduce((latest, at) => (at > latest ? at : latest));
  const trust = trustOf(source);
  const quality = evaluation.data_quality.length === 0 ? "ok" : "degraded";
  const targetStatus = source.experiment_status === "concluded" ? "closed" : source.experiment_status === "abandoned" ? "aborted" : "running";
  const controlArm = armOf(metric, control.totals);

  const experiment: OutcomeExperimentInput = {
    idempotency_key: `grw-exp:${source.experiment_id}`,
    domain: "ads",
    method: "ab_test",
    control_arm_key: armKeyOf(control.variant_key),
    treatment_arm_keys: treatments.map((t) => armKeyOf(t.variant_key)),
    // Kilden registrerer ikke fordelingen av trafikk mellom variantene; en nominell, lik fordeling er det eneste ærlige design-tallet (vakten bruker det ikke i noen påstand).
    control_share_bp: Math.floor(10_000 / (treatments.length + 1)),
    min_sample_per_arm: minSample,
    primary_metric_key: metric,
    primary_metric_kind: kind,
    expected_direction: direction,
    window_start: windowStart,
    window_end: windowEnd,
    registered_at: registeredAt,
    status: "running"
  };

  const arms: ProjectedArm[] = treatments.map((t) => {
    const variant = known.get(t.variant_id)!;
    const treatmentArm = armOf(metric, t.totals);
    const representable = armRepresentable(kind, treatmentArm) && armRepresentable(kind, controlArm);
    return {
      variant_key: t.variant_key,
      decision: {
        idempotency_key: `grw-dec:${source.experiment_id}:${t.variant_key}`,
        domain: "ads",
        decision_kind: DECISION_KIND,
        strategy_key: variant.variant_kind,
        subject_kind: SUBJECT_KIND,
        subject_id: variant.variant_id,
        risk_class: riskClassOf(variant.variant_kind),
        expected_metric_key: metric,
        expected_direction: direction,
        expected_window_days: Math.min(MAX_WINDOW_DAYS, Math.max(1, plan.window_days)),
        arm: armKeyOf(t.variant_key),
        decided_at: variant.created_at
      },
      observation: representable
        ? {
            idempotency_key: `grw-obs:${source.outcome.id}:${t.variant_key}`,
            arm_key: armKeyOf(t.variant_key),
            metric_key: metric,
            metric_kind: kind,
            treatment: treatmentArm,
            control: controlArm,
            window_start: windowStart,
            window_end: observedEnd,
            measurement_source_kind: MEASUREMENT_SOURCE_KIND,
            measurement_source_id: source.outcome.id,
            source_trust: trust,
            verifier_kind: source.outcome.decided_by === "owner" ? "owner" : "rule",
            outcome_state: outcomeStateOf(source, evaluation.verdict, t.variant_id),
            data_quality: quality,
            confounders: [],
            method: "ab_test"
          }
        : null
    };
  });
  return { ok: true, projection: { experiment, target_status: targetStatus, outcome_id: source.outcome.id, arms } };
}

// ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Lesing av vekstregisteret (kun SELECT; tenant OG rom `business` satt, ellers gir rom-RLS stille 0 rader)
// ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface ReadOptions {
  /** Bare utfall yngre enn dette leses (oppbevaringsgrensen). */
  readonly retention_days: number;
  readonly limit?: number;
}

const TS = (column: string): string => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

interface CandidateRow {
  experiment_id: string;
  experiment_status: string;
  outcome_id: string;
  verdict: string;
  winner_variant_id: string | null;
  decided_by: string;
  primary_metric: string;
  evidence: unknown;
  outcome_created_at: string;
}

/** Siste utfall per eksperiment (de nyeste først) innenfor oppbevaringsgrensen, med plan, varianter og observasjonenes kildetyper. Leser aldri hypotese, navn, begrunnelse eller annen fritekst. */
export async function readGrowthSources(pool: pg.Pool, tenantId: string, options: ReadOptions): Promise<GrowthSource[]> {
  const limit = options.limit ?? MAX_EXPERIMENTS_PER_TENANT_RUN;
  return withMemoryTransaction(pool, tenantId, [PROJECTOR_SPACE], async (client) => {
    const candidates = (
      await client.query<CandidateRow>(
        `SELECT e.experiment_id, e.status AS experiment_status, o.outcome_id, o.verdict, o.winner_variant_id, o.decided_by, o.primary_metric, o.evidence, ${TS("o.created_at")} AS outcome_created_at
           FROM marketing_experiments e
           JOIN LATERAL (
             SELECT x.* FROM marketing_experiment_outcomes x
              WHERE x.tenant_id = e.tenant_id AND x.experiment_id = e.experiment_id
              ORDER BY x.created_at DESC, x.outcome_id DESC LIMIT 1
           ) o ON true
          WHERE e.tenant_id = $1 AND e.memory_space_id = 'business' AND o.created_at >= now() - ($2::int * interval '1 day')
          ORDER BY o.created_at DESC, o.outcome_id DESC
          LIMIT $3`,
        [tenantId, options.retention_days, limit]
      )
    ).rows;
    const out: GrowthSource[] = [];
    for (const c of candidates) {
      const planRows = (
        await client.query<{ primary_metric: string; metric_direction: string; window_start: string; window_end_exclusive: string; window_days: number; min_impressions: string; updated_at: string }>(
          `SELECT p.primary_metric, p.metric_direction, to_char(p.window_start, 'YYYY-MM-DD') AS window_start, to_char(p.window_end + 1, 'YYYY-MM-DD') AS window_end_exclusive,
                  (p.window_end - p.window_start + 1)::int AS window_days, p.min_impressions_per_variant::text AS min_impressions, ${TS("p.updated_at")} AS updated_at
             FROM marketing_experiment_plans p WHERE p.tenant_id = $1 AND p.experiment_id = $2`,
          [tenantId, c.experiment_id]
        )
      ).rows;
      const plan = planRows[0] ?? null;
      const variants = (
        await client.query<{ variant_id: string; variant_key: string; variant_kind: string; is_control: boolean; created_at: string }>(
          `SELECT variant_id, variant_key, variant_kind, is_control, ${TS("created_at")} AS created_at FROM marketing_experiment_variants WHERE tenant_id = $1 AND experiment_id = $2 ORDER BY variant_key`,
          [tenantId, c.experiment_id]
        )
      ).rows;
      let observations = { rows: 0, machine_sourced: false };
      if (plan !== null) {
        const obs = (
          await client.query<{ rows: number; machine_sourced: boolean | null }>(
            `SELECT count(*)::int AS rows, bool_and(source_type IN ('provider_sync', 'derived_from_campaign')) AS machine_sourced
               FROM marketing_experiment_observations
              WHERE tenant_id = $1 AND experiment_id = $2 AND observed_on BETWEEN $3::date AND ($4::date - 1)`,
            [tenantId, c.experiment_id, plan.window_start, plan.window_end_exclusive]
          )
        ).rows[0];
        observations = { rows: obs?.rows ?? 0, machine_sourced: obs?.machine_sourced === true };
      }
      out.push({
        experiment_id: c.experiment_id,
        experiment_status: c.experiment_status,
        outcome: { id: c.outcome_id, verdict: c.verdict, winner_variant_id: c.winner_variant_id, decided_by: c.decided_by, primary_metric: c.primary_metric, evidence: c.evidence, created_at: c.outcome_created_at },
        plan,
        variants,
        observations
      });
    }
    return out;
  });
}

// ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Føring (skriveporten) og oppsummering
// ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface ProjectorDeps {
  readonly pool: pg.Pool;
  readonly recorder: OutcomeRecorderPort;
  readonly reader: OutcomeLedgerReader;
}

export interface ProjectionRun {
  readonly task_id: string;
  readonly session_id: string;
}

export interface TenantProjectionSummary {
  readonly tenant_id: string;
  /** Eksperimenter med et utfall innenfor oppbevaringsgrensen (høyst taket). */
  readonly candidates: number;
  /** Taket ble nådd: det kan finnes flere. */
  readonly capped: boolean;
  /** Eksperimenter der alle rader nå finnes (nye eller fra før). */
  readonly projected: number;
  readonly skipped: Readonly<Record<string, number>>;
  /** Observasjoner som ikke kunne representeres (kildefeil) og derfor ikke føres. */
  readonly observations_unrepresentable: number;
  readonly rows_new: { readonly experiments: number; readonly decisions: number; readonly observations: number; readonly status_advances: number };
  /** Eksperimenter som feilet uventet (nytt forsøk neste kjøring). */
  readonly failed: number;
  readonly first_failure_code: string | null;
}

interface Tally {
  experiments: number;
  decisions: number;
  observations: number;
  status_advances: number;
}

/**
 * Kun faste koder i logg og feilrapport (aldri meldingsteksten: den kan bære driverdetaljer). Lagerets egen lukkede avslagsgrunn (`reason`) bæres med SQLSTATE når modulen oppgir den; ellers SQLSTATE fra serveren (`pg_42P01`) eller feilens navn.
 */
export function failureCode(error: unknown): string {
  const e = (typeof error === "object" && error !== null ? error : {}) as { name?: unknown; code?: unknown; reason?: unknown; sqlstate?: unknown };
  if (typeof e.reason === "string" && (OUTCOME_REJECT_REASONS as readonly string[]).includes(e.reason)) return typeof e.sqlstate === "string" && /^[0-9A-Z]{5}$/.test(e.sqlstate) ? `${e.reason}/pg_${e.sqlstate}` : e.reason;
  if (typeof e.code === "string" && /^[0-9A-Z]{5}$/.test(e.code)) return `pg_${e.code}`;
  return typeof e.name === "string" && /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(e.name) ? e.name : "error";
}

class Skip extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "OutcomeLedgerSkip";
  }
}

class Rejected extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "OutcomeLedgerRejected";
  }
}

type Written<T> = { readonly ok: true; readonly replayed: boolean; readonly record: T } | { readonly ok: false; readonly reason: string };

/** Samme nøkkel med en annen digest (designet er endret siden det ble ført) og en ugyldig statusovergang er deterministiske hopp: et nytt forsøk ville gitt det samme. */
const SKIP_ON_DESIGN: Readonly<Record<string, SkipReason>> = { idempotency_conflict: "design_changed" };
const SKIP_ON_STATUS: Readonly<Record<string, SkipReason>> = { status_transition_invalid: "status_conflict" };

/** Pakker ut et skriveresultat. En avvisning er enten et hopp (se over), en telt avvisning (alle andre lukkede koder; `ledger_unavailable` er forbigående og gir nytt forsøk) eller aldri en stille suksess. */
function unwrap<T>(result: Written<T>, skipOn: Readonly<Record<string, SkipReason>>): T & { readonly __new: boolean } {
  if (result.ok) return Object.assign({}, result.record, { __new: !result.replayed }) as T & { __new: boolean };
  const skipReason = skipOn[result.reason];
  if (skipReason !== undefined) throw new Skip(skipReason);
  throw new Rejected(result.reason);
}

/**
 * Observasjonen en ny observasjon erstatter: den SISTE andre målingen AV DET SAMME i beslutningstreet (F-A7/L2). Lageret godtar bare en erstatning med samme metrikk (nøkkel og slag), samme målevindu (start), samme målekilde-type og samme skriver,
 * så en annen skrivers observasjon i samme tre (f.eks. eierens egen) er aldri et mål: projektoren erstatter bare sin EGEN forrige måling av denne armen. Finnes ingen slik, føres observasjonen uten `supersedes`. `null` = ingen.
 */
async function priorObservation(reader: OutcomeLedgerReader, tenantId: string, decisionId: string, outcomeId: string, next: NonNullable<ProjectedArm["observation"]>): Promise<string | null> {
  const tree = await reader.decisionTree({ tenant_id: tenantId, memory_space_id: PROJECTOR_SPACE }, decisionId);
  if (tree === null) return null;
  const others = tree.observations
    .map((o) => o.record)
    .filter(
      (r) =>
        r.measurement_source_id !== outcomeId &&
        r.actor_person_id === PROJECTOR_PERSON &&
        r.measurement_source_kind === next.measurement_source_kind &&
        r.metric_key === next.metric_key &&
        r.metric_kind === next.metric_kind &&
        Date.parse(r.window_start) === Date.parse(next.window_start)
    );
  if (others.length === 0) return null;
  others.sort((a, b) => (a.recorded_at < b.recorded_at ? -1 : a.recorded_at > b.recorded_at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return others[others.length - 1]!.id;
}

async function writeProjection(deps: ProjectorDeps, ctx: OutcomeWriteContext, projection: Projection, tally: Tally): Promise<{ unrepresentable: number }> {
  const registered = unwrap(await deps.recorder.registerExperiment(ctx, projection.experiment), SKIP_ON_DESIGN);
  if (registered.__new) tally.experiments += 1;
  const decisionIds = new Map<string, string>();
  for (const arm of projection.arms) {
    const decision = unwrap(await deps.recorder.recordDecision(ctx, { ...arm.decision, experiment_id: registered.id }), SKIP_ON_DESIGN);
    if (decision.__new) tally.decisions += 1;
    decisionIds.set(arm.variant_key, decision.id);
  }
  // Statusen flyttes FREMOVER før observasjonene føres, så den lagrede kausale tilliten ser det avsluttede eksperimentet.
  if (projection.target_status !== "running" && registered.status !== projection.target_status) {
    const advanced = unwrap(await deps.recorder.advanceExperimentStatus(ctx, { experiment_id: registered.id, status: projection.target_status }), SKIP_ON_STATUS);
    if (advanced.__new) tally.status_advances += 1;
  }
  let unrepresentable = 0;
  for (const arm of projection.arms) {
    if (arm.observation === null) {
      unrepresentable += 1;
      continue;
    }
    const decisionId = decisionIds.get(arm.variant_key) as string;
    const prior = await priorObservation(deps.reader, ctx.tenant_id, decisionId, projection.outcome_id, arm.observation);
    const observation = unwrap(
      await deps.recorder.recordObservation(ctx, { ...arm.observation, decision_id: decisionId, experiment_id: registered.id, ...(prior === null ? {} : { supersedes: prior }) }),
      SKIP_ON_DESIGN
    );
    if (observation.__new) tally.observations += 1;
  }
  return { unrepresentable };
}

/**
 * Fører ÉN tenants nye, avgjorte eksperimenter. Hvert eksperiment er isolert (et uventet kast i ett stopper ikke de andre; det telles og gir nytt forsøk neste kjøring). Kast fra SELVE lesingen av vekstregisteret går opp til kalleren
 * (hele tenanten feilet).
 */
export async function projectTenant(deps: ProjectorDeps, tenantId: string, run: ProjectionRun, options: ReadOptions): Promise<TenantProjectionSummary> {
  const limit = options.limit ?? MAX_EXPERIMENTS_PER_TENANT_RUN;
  const sources = await readGrowthSources(deps.pool, tenantId, { ...options, limit });
  const ctx: OutcomeWriteContext = { tenant_id: tenantId, memory_space_id: PROJECTOR_SPACE, person_id: PROJECTOR_PERSON, source: PROJECTOR_SOURCE, task_id: run.task_id, session_id: run.session_id };
  const tally: Tally = { experiments: 0, decisions: 0, observations: 0, status_advances: 0 };
  const skipped: Record<string, number> = {};
  const bump = (key: string): void => {
    skipped[key] = (skipped[key] ?? 0) + 1;
  };
  let projected = 0;
  let unrepresentable = 0;
  let failed = 0;
  let firstFailure: string | null = null;
  for (const source of sources) {
    try {
      const built = buildProjection(source);
      if (!built.ok) {
        bump(built.reason);
        continue;
      }
      const written = await writeProjection(deps, ctx, built.projection, tally);
      unrepresentable += written.unrepresentable;
      projected += 1;
    } catch (error) {
      if (error instanceof Skip) bump(error.reason);
      else if (error instanceof Rejected && error.reason !== "ledger_unavailable") bump(`rejected_${error.reason}`);
      else {
        failed += 1;
        firstFailure ??= error instanceof Rejected ? error.reason : failureCode(error);
      }
    }
  }
  return {
    tenant_id: tenantId, candidates: sources.length, capped: sources.length >= limit, projected, skipped, observations_unrepresentable: unrepresentable,
    rows_new: { experiments: tally.experiments, decisions: tally.decisions, observations: tally.observations, status_advances: tally.status_advances }, failed, first_failure_code: firstFailure
  };
}
