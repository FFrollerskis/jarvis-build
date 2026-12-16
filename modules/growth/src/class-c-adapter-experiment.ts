/**
 * WP-AUTH2b: klasse C-adaptere for eksperimentregisteret (JARVIS_CANONICAL, D-64): `growth.set_experiment_status` og `growth.conclude_experiment`. Ingen ny lesehandling og ingen kopi av reglene.
 *
 *   - `growth.set_experiment_status`: samme form som `growth.set_campaign_status`. Den ekte tilstandsmaskinen (`canTransitionExperiment`/`EXPERIMENT_TRANSITIONS`) og den eksisterende lesehandlingen `growth.get_experiment`
 *     (første-bølgens `GrowthTransport`, tenant fra parameteren). Før: eksperimentet finnes og overgangen er lovlig (ellers `invalid_transition:<fra>_to_<til>` FØR noe reserveres). Etter: ønsket status; en oppgitt
 *     resultatoppsummering gir `has_result_summary` (selve teksten er fritekst og lagres aldri i bevis); uten oppsummering er den uendret. `started_at`/`ended_at` er tjenestens bivirkning og står i `context`.
 *   - `growth.conclude_experiment` (eksperimentregister v2, `JARVIS_GROWTH_EXPERIMENTS=on`): identiteten (tenant, memory space, aktør) kommer fra den autentiserte konteksten, ikke fra parametere, og lesingen er den EKSISTERENDE klasse A-handlingen
 *     `growth.get_experiment_report` i samme verktøy. Før: eksperimentet finnes og er åpent (`assertOpen` avviser concluded/abandoned), og en eier-valgt vinner (`decided_by = owner`) må være en variant i eksperimentet; i regelmodus ignorerer
 *     tjenesten en oppgitt vinner, så den brukes verken i preflight eller som forventning (utfallsraden sammenlignes med tjenestens kvittering; fiksrunde 1, F-3). Etter: utfallsraden (id fra mutasjonen) finnes i
 *     rapporten med det forventede verdiktet, og eksperimentstatusen er den tjenesten rapporterte (winner/no_winner gir `concluded`, abandoned gir `abandoned`, inconclusive lar status stå). Rapportens fritekst (hypotese, begrunnelse,
 *     etiketter) leses aldri inn i bevis.
 * Rollback: `set_experiment_status` setter tilbake via samme handling når tilstandsmaskinen tillater overgangen (ellers manuell prosedyre med lovlige overganger). `conclude_experiment` er MANUELL: utfallsraden er append-only og blir stående;
 * avsluttede eksperimenter kan bare gå til `draft` (via `growth.set_experiment_status`, tenant fra identiteten).
 */
import type { JsonValue } from "@jarvis/contracts";
import type { ClassCAdapter, ClassCExpectation, ClassCReads } from "@jarvis/tool-gateway";
import { EXPERIMENT_TRANSITIONS, canTransitionExperiment } from "./state-machine.ts";
import type { ExperimentStatus } from "./types.ts";

type Obj = Record<string, JsonValue>;
const STATUSES = Object.keys(EXPERIMENT_TRANSITIONS) as ExperimentStatus[];
const isStatus = (value: unknown): value is ExperimentStatus => typeof value === "string" && (STATUSES as string[]).includes(value);
const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
const isObj = (value: unknown): value is Obj => value !== null && typeof value === "object" && !Array.isArray(value);
const stringOrNull = (value: JsonValue | undefined): string | null => (typeof value === "string" ? value : null);

/** Tidsstempler fra Postgres er `Date`-objekter (se `growth.set_campaign_status`): ISO-streng, ellers `null`. Kun bevis (`context`). */
function timestampOrNull(value: unknown): string | null {
  if (typeof value === "string") return value;
  return value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : null;
}

function experimentOf(reads: ClassCReads): Obj | null {
  const result = reads["experiment"];
  if (result === undefined || !result.ok) return null;
  return isObj(result.data) ? result.data : null;
}

function readParams(p: Record<string, JsonValue>): Record<string, JsonValue> {
  return { tenant_id: p["tenant_id"] ?? null, ...(p["memory_space"] !== undefined ? { memory_space: p["memory_space"] } : {}), experiment_id: p["experiment_id"] ?? null };
}

const hasSummary = (value: JsonValue | undefined): boolean => typeof value === "string" && value.length > 0;

function setStatusState(experiment: Obj): Obj {
  return { status: stringOrNull(experiment["status"]), has_result_summary: hasSummary(experiment["result_summary"]) };
}

const setStatusContext = (experiment: Obj): Obj => ({ started_at: timestampOrNull(experiment["started_at"]), ended_at: timestampOrNull(experiment["ended_at"]) });

export const growthSetExperimentStatusAdapter: ClassCAdapter = {
  key: "growth.set_experiment_status",

  validate: (p) => (!nonEmpty(p["tenant_id"]) ? "tenant_id_missing" : !nonEmpty(p["experiment_id"]) ? "experiment_id_missing" : !isStatus(p["status"]) ? "status_unknown" : null),

  before: {
    reads: (p) => [{ id: "experiment", action: "get_experiment", parameters: readParams(p) }],
    judge(p, reads) {
      const experiment = experimentOf(reads);
      if (experiment === null) return { block: "experiment_not_found" };
      if (!isStatus(experiment["status"])) return { block: "unknown_current_status" };
      const from = experiment["status"];
      const to = p["status"] as ExperimentStatus;
      if (!canTransitionExperiment(from, to)) return { block: `invalid_transition:${from}_to_${to}` };
      return { block: null, warnings: from === to ? ["status_unchanged"] : [] };
    },
    snapshot(_p, reads) {
      const experiment = experimentOf(reads) ?? {};
      return { state: setStatusState(experiment), context: setStatusContext(experiment) };
    }
  },

  after: {
    reads: (p) => [{ id: "experiment", action: "get_experiment", parameters: readParams(p) }],
    snapshot(_p, _m, reads) {
      const experiment = experimentOf(reads);
      if (experiment === null) throw new Error("class_c_growth_experiment_unreadable");
      return { state: setStatusState(experiment), context: setStatusContext(experiment) };
    }
  },

  expect(p): ClassCExpectation[] {
    // Tjenesten: `result_summary = COALESCE($2, result_summary)` - oppgitt verdi settes (også tom), ellers urørt.
    const summary: ClassCExpectation = typeof p["result_summary"] === "string" ? { path: "has_result_summary", op: "equals", value: p["result_summary"].length > 0 } : { path: "has_result_summary", op: "unchanged" };
    return [{ path: "status", op: "equals", value: String(p["status"]) }, summary];
  },

  rollback(p, _m, before) {
    const was = before.state["status"];
    const now = String(p["status"]);
    // F-5: notatene holdes under sladdegrensen (200 tegn; ellers `rollback.complete = false`) også i det lengste tilfellet (ulovlig overgang + oppsummering): anvisningen står først.
    const summaryNote = typeof p["result_summary"] === "string" ? " Forrige resultatoppsummering ble overskrevet og lagres ikke i bevis." : "";
    if (was === now && summaryNote === "") return { kind: "none", steps: [], note: "Eksperimentet hadde allerede den ønskede statusen; ingenting ble endret." };
    if (!isStatus(was)) return { kind: "manual", steps: [], note: `Forrige status var ukjent; undersøk eksperimenthistorikken.${summaryNote}` };
    if (was === now) return { kind: "manual", steps: [], note: `Statusen var uendret.${summaryNote}` };
    if (!canTransitionExperiment(now as ExperimentStatus, was)) {
      return { kind: "manual", steps: [], note: `Bruk en administrativ korreksjon: ${now} til ${was} er ikke lovlig (fra ${now}: ${EXPERIMENT_TRANSITIONS[now as ExperimentStatus]?.join(", ") ?? "ingen"}).${summaryNote}` };
    }
    return {
      kind: "compensating_action",
      steps: [{ tool_id: "growth", action: "set_experiment_status", parameters: { ...readParams(p), ...(p["actor_person_id"] !== undefined ? { actor_person_id: p["actor_person_id"] } : {}), status: was } }],
      note: `Sett eksperimentet tilbake til forrige status.${summaryNote}`
    };
  }
};

// ---------------------------------------------------------------------------------------------------------------------

const VERDICTS = ["winner", "no_winner", "inconclusive", "abandoned"] as const;
const CLOSED = new Set(["concluded", "abandoned"]);

function reportOf(reads: ClassCReads): { experiment: Obj; plan: Obj | null; variants: Obj[]; outcomes: Obj[] } | null {
  const result = reads["report"];
  if (result === undefined || !result.ok || !isObj(result.data)) return null;
  const experiment = result.data["experiment"];
  if (!isObj(experiment)) return null;
  const plan = result.data["plan"];
  const list = (value: JsonValue | undefined): Obj[] => (Array.isArray(value) ? value.filter(isObj) : []);
  return { experiment, plan: isObj(plan) ? plan : null, variants: list(result.data["variants"]), outcomes: list(result.data["recent_outcomes"]) };
}

const concludeRead = (p: Record<string, JsonValue>) => [{ id: "report", action: "get_experiment_report", parameters: { experiment_id: p["experiment_id"] ?? null } }];

/** Verdiktet som gjelder: det oppgitte, ellers det tjenesten registrerte (regelavgjort). */
function verdictOf(p: Record<string, JsonValue>, mutation: { data: JsonValue | null }): string | null {
  if (typeof p["verdict"] === "string") return p["verdict"];
  const outcome = isObj(mutation.data) ? mutation.data["outcome"] : null;
  return isObj(outcome) && typeof outcome["verdict"] === "string" ? outcome["verdict"] : null;
}

function statusAfter(verdict: string | null, wasStatus: JsonValue | undefined, mutation: { data: JsonValue | null }): string | null {
  if (verdict === "winner" || verdict === "no_winner") return "concluded";
  if (verdict === "abandoned") return "abandoned";
  if (verdict === "inconclusive") return typeof wasStatus === "string" ? wasStatus : null;
  return isObj(mutation.data) && typeof mutation.data["experiment_status"] === "string" ? mutation.data["experiment_status"] : null;
}

/**
 * Vinneren utfallsraden skal ha (fiksrunde 1, F-3). `decided_by = owner`: tjenesten bruker den oppgitte vinneren (kun for dommen `winner`, og den må være en variant). `decided_by = rule`: tjenesten IGNORERER en oppgitt vinner
 * (`registry-service.ts`: `winnerId = evaluation.winner_variant_id`), så en oppgitt id verken skal blokkere i preflight eller være forventningen (da ble et korrekt kall falskt `mismatch`). I regelmodus sammenlignes utfallsraden i stedet
 * med tjenestens egen kvittering (`mutation.data.outcome.winner_variant_id`, `null` = ingen vinner); mangler kvitteringen feltet, er vinneren tolerert som før.
 */
function winnerExpectation(p: Record<string, JsonValue>, mutation: { data: JsonValue | null }): ClassCExpectation[] {
  if (p["decided_by"] === "owner") return typeof p["winner_variant_id"] === "string" ? [{ path: "outcome_winner", op: "equals", value: p["winner_variant_id"] }] : [];
  const receipt = isObj(mutation.data) ? mutation.data["outcome"] : null;
  if (!isObj(receipt) || receipt["winner_variant_id"] === undefined) return [];
  return [{ path: "outcome_winner", op: "equals", value: stringOrNull(receipt["winner_variant_id"]) }];
}

export const growthConcludeExperimentAdapter: ClassCAdapter = {
  key: "growth.conclude_experiment",
  tolerated: ["outcome_winner"],

  validate: (p) =>
    !nonEmpty(p["experiment_id"]) ? "experiment_id_missing"
    : p["decided_by"] !== "owner" && p["decided_by"] !== "rule" ? "decided_by_unknown"
    : p["verdict"] !== undefined && !(VERDICTS as readonly string[]).includes(String(p["verdict"])) ? "verdict_unknown"
    : p["decided_by"] === "owner" && p["winner_variant_id"] !== undefined && !nonEmpty(p["winner_variant_id"]) ? "winner_variant_id_invalid" // regelmodus ignorerer en oppgitt vinner (F-3), så den kan heller ikke være ugyldig
    : null,

  before: {
    reads: concludeRead,
    judge(p, reads) {
      const report = reportOf(reads);
      if (report === null) return { block: "experiment_not_found" };
      const status = report.experiment["status"];
      if (typeof status !== "string") return { block: "unknown_current_status" };
      if (CLOSED.has(status)) return { block: `experiment_closed:${status}` };
      // Registeret evaluerer ALLTID mot planen før et utfall registreres (også `abandoned`): uten plan feiler tjenesten med `experiment_plan_missing`, så kallet blokkeres her i stedet for å feile etter reservasjon.
      if (report.plan === null) return { block: "experiment_plan_missing" };
      // Kun eiermodus bruker den oppgitte vinneren (F-3): i regelmodus ignorerer tjenesten den, så en id utenfor eksperimentet er ingen grunn til å blokkere.
      if (p["decided_by"] === "owner" && typeof p["winner_variant_id"] === "string" && !report.variants.some((v) => v["variant_id"] === p["winner_variant_id"])) return { block: "winner_not_in_experiment" };
      return { block: null };
    },
    snapshot(_p, reads) {
      const report = reportOf(reads);
      return { state: { status: stringOrNull(report?.experiment["status"]), outcome_recorded: false, outcome_verdict: null, outcome_winner: null }, context: { experiment_id: stringOrNull(report?.experiment["experiment_id"]), variant_count: report?.variants.length ?? 0 } };
    }
  },

  after: {
    reads: concludeRead,
    snapshot(_p, mutation, reads) {
      const report = reportOf(reads);
      if (report === null) throw new Error("class_c_growth_experiment_unreadable");
      const row = mutation.external_id === null ? undefined : report.outcomes.find((o) => o["outcome_id"] === mutation.external_id);
      return {
        state: { status: stringOrNull(report.experiment["status"]), outcome_recorded: row !== undefined, outcome_verdict: stringOrNull(row?.["verdict"]), outcome_winner: stringOrNull(row?.["winner_variant_id"]) },
        context: { experiment_id: stringOrNull(report.experiment["experiment_id"]), outcome_id: stringOrNull(row?.["outcome_id"]), decided_by: stringOrNull(row?.["decided_by"]), replayed: isObj(mutation.data) && mutation.data["replayed"] === true }
      };
    }
  },

  expect(p, mutation, before) {
    const verdict = verdictOf(p, mutation);
    const status = statusAfter(verdict, before.state["status"], mutation);
    return [
      status === null ? { path: "status", op: "unobservable", reason: "verdict_and_status_unknown" } : { path: "status", op: "equals", value: status },
      { path: "outcome_recorded", op: "equals", value: true },
      verdict === null ? { path: "outcome_verdict", op: "present" } : { path: "outcome_verdict", op: "equals", value: verdict },
      ...winnerExpectation(p, mutation)
    ];
  },

  rollback(_p, _m, before) {
    const was = before.state["status"];
    // F-5: eksperiment-id-en (`grw-ex-<uuid>`, 43 tegn) står ikke i notatet (den står i `context.experiment_id` i før- og etter-snapshotet og i parameterne), så anvisningen får plass under sladdegrensen (200 tegn) og planen er komplett.
    return {
      kind: "manual",
      steps: [],
      note: `Utfallsraden er append-only og blir stående. Status var ${typeof was === "string" ? was : "ukjent"}. Et avsluttet eksperiment kan bare gå til draft (growth.set_experiment_status); nytt utfall = ny conclude_experiment.`
    };
  }
};

export const growthExperimentClassCAdapters = (): ClassCAdapter[] => [growthSetExperimentStatusAdapter, growthConcludeExperimentAdapter];
