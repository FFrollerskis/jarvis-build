import { SLO_CATALOG } from "./definitions.ts";
import { BASE_DRIFT_SERIES_COUNT } from "./drift.ts";
import type { DriftFinding, DriftReport, DriftSeriesId, SeriesWindow, SloDefinition, SloResult } from "./types.ts";

/**
 * WP-EV2 (HF2 EV-2): de utvidede tjenestemålene, de to nye baselinene og «ikke målt»-teksten bak `JARVIS_EV_SLO_EXTENDED`. ALLE mål og terskler er FORSLAG (ikke eier-godkjente).
 * Rene regler: ingen I/O, ingen klokke, ingen LLM. For få målinger er UKJENT (aldri OK), og en produsent som mangler (brukerkorrigeringer) er UKJENT, aldri null.
 */
export const EXTENDED_SLOS: readonly SloDefinition[] = [
  { id: "worker_availability", label: "Prosesser: hjerteslag (svakeste rolle)", series: "workers", metric: "success_rate", target: 0.95, window_hours: 24, min_samples: 12 },
  // Navnene sier hva som faktisk måles: journalen fører bare skrivehandlinger (B-D), og uttrekksmålet teller modellkall med formål EXTRACT (ikke uttrekkenes innhold).
  { id: "integration_success", label: "Integrasjoner: skrivehandlinger lykkes (svakeste verktøy)", series: "integrations", metric: "success_rate", target: 0.9, window_hours: 168, min_samples: 5 },
  { id: "memory_extract_success", label: "Minne: modellkall til uttrekk lykkes", series: "model:EXTRACT", metric: "success_rate", target: 0.9, window_hours: 24, min_samples: 10 }
];
export const EXTENDED_SLO_CATALOG: readonly SloDefinition[] = [...SLO_CATALOG, ...EXTENDED_SLOS];

/**
 * Teller dette ENE målet som observerbarhet i en change freeze? Kun et grunnmål med en ekte måling (OK eller BREACH). De utvidede målene teller aldri alene (et nytt flagg skal ikke løse en freeze); brudd på dem teller derimot
 * med i `slo_breaches`. Ikke eksportert: kallerne bruker hele regelen (`releaseObservabilityOk`).
 */
function countsAsObservability(slo: Pick<SloResult, "id" | "status"> | null | undefined): boolean {
  return (slo?.status === "OK" || slo?.status === "BREACH") && !EXTENDED_SLOS.some((d) => d.id === slo.id);
}

/** Er dette den utvidede rapporten (`JARVIS_EV_SLO_EXTENDED=on`)? Grunnrapporten har ingen av de utvidede målene. */
export function hasExtendedSlos(slos: ReadonlyArray<Pick<SloResult, "id"> | null | undefined>): boolean {
  return slos.some((s) => EXTENDED_SLOS.some((d) => d.id === s?.id));
}

/**
 * Observerbarheten slik endringsfrysen måler den: minst ett grunnmål med en ekte måling (`countsAsObservability`) og ingen mål hvis LESING feilet (`read_failed`). ÉN regel for utgivelsessignalene (CLI og senter), verdikretsløpets
 * sveip og, for den utvidede rapporten, evolusjonsrapportens frysvurdering, så de ikke kan gli fra hverandre.
 */
export function releaseObservabilityOk(slos: ReadonlyArray<SloResult | null | undefined>): boolean {
  return slos.some(countsAsObservability) && !slos.some((s) => s?.read_failed === true);
}

export const EXTENDED_THRESHOLDS = {
  integration_min_calls: 5,
  integration_target: 0.9,
  /** Så mange mislykkede eller uavklarte kall på et verktøy med for få kall til å vurderes, gjør et ellers innfridd mål UKJENT. */
  integration_weak_calls: 2,
  /** 12 fullførte 5-minutters bøtter = en time. */
  worker_min_buckets: 12,
  eval_recent_days: 7,
  eval_baseline_days: 28,
  eval_min_recent_scored: 10,
  eval_min_baseline_scored: 20,
  eval_score_drop: 0.1,
  cost_recent_days: 7,
  cost_baseline_days: 28,
  cost_min_recent_outcomes: 5,
  cost_min_baseline_outcomes: 10,
  cost_increase: 0.5,
  cost_min_delta_ore: 100
} as const;
const X = EXTENDED_THRESHOLDS;

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const emptyWindow = (from: Date, to: Date): SeriesWindow => ({ from: from.toISOString(), to: to.toISOString(), count: 0, ok: 0, p50_ms: null, p95_ms: null, ttft_p95_ms: null, cost_ore: 0 });
const pct = (x: number): string => `${Math.round(x * 100)} %`;
const round1 = (x: number): number => Math.round(x * 10) / 10;

export interface IntegrationRow {
  tool_id: string;
  ok: number;
  failed: number;
  /** Kall uten fastslått utfall (timeout, ukjent, uverifisert). */
  uncertain: number;
}

/**
 * Det svakeste verktøyet MED nok kall (målt brudd først, så «kan være brutt» på grunn av uavklarte utfall, så ellers laveste andel). Uten noe verktøy med nok kall: ingen subjekt og for få målinger (UKJENT).
 * Et verktøy med for få kall til å vurderes, men med flere mislykkede eller uavklarte, merkes (kun antall verktøy): et friskt verktøy skal verken skjule det eller lukke en hendelse som det ga.
 */
export function pickIntegrationWindow(rows: readonly IntegrationRow[], from: Date, to: Date): SeriesWindow {
  const stats = rows.map((r) => {
    const known = r.ok + r.failed;
    const total = known + r.uncertain;
    return { ...r, known, total, pessimistic: total === 0 ? 0 : r.ok / total };
  });
  const weak = stats.filter((r) => r.total < X.integration_min_calls && r.failed + r.uncertain >= X.integration_weak_calls).length;
  const unmeasured = weak === 0 ? {} : { unmeasured: `${weak} verktøy har flere mislykkede eller uavklarte kall, men for få kall til å vurderes` };
  const ranked = stats
    .filter((r) => r.total >= X.integration_min_calls)
    .map((r) => {
      const rate = r.known === 0 ? null : r.ok / r.known;
      if (r.known >= X.integration_min_calls && rate !== null && rate < X.integration_target) return { ...r, rank: 0, score: rate };
      if (r.pessimistic < X.integration_target || rate === null) return { ...r, rank: 1, score: r.pessimistic };
      return { ...r, rank: 2, score: rate };
    })
    .sort((a, b) => a.rank - b.rank || a.score - b.score || b.known - a.known || byText(a.tool_id, b.tool_id));
  const worst = ranked[0];
  if (worst) return { ...emptyWindow(from, to), count: worst.known, ok: worst.ok, uncertain: worst.uncertain, subject: worst.tool_id, ...unmeasured };
  const most = [...stats].sort((a, b) => b.known - a.known || byText(a.tool_id, b.tool_id))[0];
  return { ...emptyWindow(from, to), count: most?.known ?? 0, ok: most?.ok ?? 0, ...unmeasured };
}

export interface RoleAvailability {
  role: string;
  percent: number | null;
  ok_buckets: number;
  total_buckets: number;
}

/** Laveste forventede rolle. En forventet rolle uten (minst en times) måling merkes, så et ellers innfridd mål blir UKJENT. */
export function pickWorkerWindow(availability: readonly RoleAvailability[], expectedRoles: readonly string[], from: Date, to: Date): SeriesWindow {
  const judged: RoleAvailability[] = [];
  const short: RoleAvailability[] = [];
  const missing: string[] = [];
  for (const role of expectedRoles) {
    const a = availability.find((x) => x.role === role);
    if (a && a.percent !== null && a.total_buckets >= X.worker_min_buckets) judged.push(a);
    else {
      missing.push(role);
      if (a) short.push(a);
    }
  }
  const unmeasured = missing.length > 0 ? `rollen(e) ${missing.join(", ")} har under en times måling eller ingen` : undefined;
  const worst = [...judged].sort((a, b) => a.ok_buckets / a.total_buckets - b.ok_buckets / b.total_buckets || byText(a.role, b.role))[0];
  if (worst) return { ...emptyWindow(from, to), count: worst.total_buckets, ok: worst.ok_buckets, subject: worst.role, ...(unmeasured === undefined ? {} : { unmeasured }) };
  const most = [...short].sort((a, b) => b.total_buckets - a.total_buckets)[0];
  return { ...emptyWindow(from, to), count: most?.total_buckets ?? 0, ok: most?.ok_buckets ?? 0, ...(unmeasured === undefined ? {} : { unmeasured }) };
}

export interface EvalWindow {
  /** Svar med en score (pass/fail). */
  scored: number;
  score_sum: number;
  /** Holdt utenfor scoren, men telt. */
  needs_human: number;
  errors: number;
}

/** Ett sammenliknbart grunnlag: samme rom, suite (samme innhold) og modell. */
export interface EvalSuiteWindows {
  space: string;
  suite_id: string;
  model?: string;
  baseline: EvalWindow;
  recent: EvalWindow;
}

export interface BaselineDrift {
  series: DriftSeriesId;
  findings: DriftFinding[];
  /** `false`: ingen av datasettene hadde nok til å vurdere (UKJENT, ikke stabilt). */
  sufficient: boolean;
  /** Grunnlag (suite og modell, eller minnerom) med data som likevel ikke kunne vurderes: de sies i «ikke målt», aldri stilt som stabile fordi et annet grunnlag kunne vurderes. */
  skipped: number;
}

/** Fall i eval-score per sammenliknbart grunnlag, siste `eval_recent_days` mot de `eval_baseline_days` før. */
export function detectEvalDrift(suites: readonly EvalSuiteWindows[]): BaselineDrift {
  const findings: DriftFinding[] = [];
  let sufficient = false;
  let skipped = 0;
  for (const s of [...suites].sort((a, b) => byText(a.space, b.space) || byText(a.suite_id, b.suite_id) || byText(a.model ?? "", b.model ?? ""))) {
    if (s.recent.scored < X.eval_min_recent_scored || s.baseline.scored < X.eval_min_baseline_scored) {
      skipped += 1;
      continue;
    }
    sufficient = true;
    const before = s.baseline.score_sum / s.baseline.scored;
    const after = s.recent.score_sum / s.recent.scored;
    if (before - after < X.eval_score_drop - 1e-9) continue;
    findings.push({
      series: "eval:score", metric: "eval_score", baseline: before, recent: after, change: before - after, baseline_samples: s.baseline.scored, recent_samples: s.recent.scored,
      source: "eval_runs/eval_results (lukkede kjøringer)", subject: s.suite_id,
      detail: `Eval-suite ${s.suite_id} (${s.space}${s.model === undefined ? "" : `, ${s.model}`}): score falt fra ${pct(before)} til ${pct(after)} (siste ${X.eval_recent_days} døgn mot de ${X.eval_baseline_days} før).`,
      cloud_detail: `En eval-suite: eval-score falt fra ${pct(before)} til ${pct(after)}.`
    });
  }
  return { series: "eval:score", findings, sufficient, skipped };
}

export interface OutcomeCostWindow {
  /** Vellykkede utfall MED kostnadsføring på oppgaven. */
  outcomes: number;
  cost_ore: number;
  /** Vellykkede utfall uten kostnadsføring (holdt utenfor). */
  without_cost: number;
  truncated: boolean;
}

export interface OutcomeCostSpaceWindows {
  space: string;
  baseline: OutcomeCostWindow;
  recent: OutcomeCostWindow;
}

/** Økning i kostnad per vellykket utfall per minnerom. Krever nok oppgaver i begge vinduer, en positiv basis og et utvalg som ikke er avkortet. */
export function detectOutcomeCostDrift(spaces: readonly OutcomeCostSpaceWindows[]): BaselineDrift {
  const findings: DriftFinding[] = [];
  let sufficient = false;
  let skipped = 0;
  for (const s of [...spaces].sort((a, b) => byText(a.space, b.space))) {
    const hasData = s.baseline.outcomes + s.recent.outcomes > 0;
    if (s.recent.truncated || s.baseline.truncated || s.recent.outcomes < X.cost_min_recent_outcomes || s.baseline.outcomes < X.cost_min_baseline_outcomes) {
      if (hasData) skipped += 1;
      continue;
    }
    const before = s.baseline.cost_ore / s.baseline.outcomes;
    const after = s.recent.cost_ore / s.recent.outcomes;
    // Uten en positiv basis finnes det ingen relativ endring: en økning fra null kan ikke vurderes (UKJENT), null til null er uendret.
    if (before <= 0 && after > 0) {
      skipped += 1;
      continue;
    }
    sufficient = true;
    if (before <= 0) continue;
    const rel = (after - before) / before;
    if (rel < X.cost_increase || after - before < X.cost_min_delta_ore) continue;
    findings.push({
      series: "outcome:cost", metric: "cost_per_outcome_ore", baseline: before, recent: after, change: rel, baseline_samples: s.baseline.outcomes, recent_samples: s.recent.outcomes,
      source: "utfallslageret (vellykkede) og cost_events", subject: s.space,
      detail: `Kostnad per vellykket utfall (${s.space}) økte fra ${round1(before)} til ${round1(after)} øre (+${pct(rel)}), siste ${X.cost_recent_days} døgn mot de ${X.cost_baseline_days} før.`
    });
  }
  return { series: "outcome:cost", findings, sufficient, skipped };
}

/** Driftseriene utvidelsen legger til. De gjør aldri alene forverring «uendret»: det krever minst én grunnserie med data. */
export const EXTENDED_DRIFT_SERIES: readonly DriftSeriesId[] = ["eval:score", "outcome:cost", "user:corrections"];

/** Slår baselinene sammen med grunnseriene. Brukerkorrigeringer har ingen produsent: alltid for lite data. */
export function mergeDrift(base: DriftReport, extra: readonly BaselineDrift[]): DriftReport {
  const findings = [...base.findings, ...extra.flatMap((e) => e.findings).sort((a, b) => byText(a.series, b.series) || byText(a.subject ?? "", b.subject ?? ""))];
  const insufficient: DriftSeriesId[] = [...base.insufficient, ...extra.filter((e) => !e.sufficient).map((e) => e.series), "user:corrections"];
  return { ...base, findings, insufficient: insufficient.sort(), series_total: BASE_DRIFT_SERIES_COUNT + extra.length + 1 };
}

/** Prefikset som `shapeSloReportForCloud` bruker til å fjerne kostnadsavledede linjer. */
export const OUTCOME_COST_NOTE_PREFIX = "Kost per vellykket utfall:";

export interface ExtendedCoverage {
  outcomes: "on" | "off" | "failed";
  outcomes_with_cost: number;
  outcomes_without_cost: number;
  outcomes_truncated: boolean;
  outcomes_skipped: number;
  evals: "on" | "failed";
  eval_needs_human: number;
  eval_errors: number;
  eval_skipped: number;
}

/** Hva rapporten IKKE måler, med årsak (erstatter `SLO_NOT_MEASURED` når utvidelsen er på). Aldri stille utelatt, og aldri et tall der det ikke finnes en måling. */
export function extendedNotMeasured(c: ExtendedCoverage): string[] {
  const lines = [
    "Voice (tale): ingen latens- eller suksessmåling lagres ennå (DEFERRED til den nye talekjeden)",
    "Mobil/Watch: ingen telemetri finnes ennå (DEFERRED)",
    "Core-latens: ingen lagret telemetri (DEFERRED)",
    "Integrasjoner: bare skrivehandlinger (klasse B-D) journalføres, så lesekall (klasse A) er ikke målt; sendinger via Jarvis' egne verktøy (comms, telefoni) er heller ikke med",
    "Forretningsflyter: bare jobs_success dekker dem; sveipekjøringer lagres ikke",
    "Brukerkorrigeringsrate: UKJENT, ingen produsent registrerer korrigeringer ennå (WP-DX1b); at ingen er registrert betyr ikke null korrigeringer",
    "Hallusinasjon: ikke målt direkte (eval-score for lukkede kjøringer følges bare som forverring)",
    "Dataskvalitet i health-/guest-minne: bevisst ikke målt (rommene er isolert)"
  ];
  if (c.outcomes === "off") lines.push(`${OUTCOME_COST_NOTE_PREFIX} utfallslageret er av (JARVIS_EV_OUTCOME_LEDGER)`);
  else if (c.outcomes === "failed") lines.push(`${OUTCOME_COST_NOTE_PREFIX} utfallene kunne ikke leses`);
  else if (c.outcomes_with_cost === 0) lines.push(`${OUTCOME_COST_NOTE_PREFIX} kan ikke vurderes ennå: ingen vellykkede utfall har kostnadsføring, og dagens produsent fører utfallssveipets task_id i stedet for arbeidsoppgavens`);
  if (c.outcomes_without_cost > 0) lines.push(`${OUTCOME_COST_NOTE_PREFIX} ${c.outcomes_without_cost} vellykkede utfall uten kostnadsføring er holdt utenfor`);
  if (c.outcomes_truncated) lines.push(`${OUTCOME_COST_NOTE_PREFIX} utvalget er avkortet, så det vurderes ikke`);
  if (c.outcomes_skipped > 0) lines.push(`${OUTCOME_COST_NOTE_PREFIX} ${c.outcomes_skipped} minnerom har for lite grunnlag til å vurdere forverring`);
  if (c.evals === "failed") lines.push("Eval-score: kunne ikke leses");
  else {
    if (c.eval_needs_human + c.eval_errors > 0) lines.push(`Eval-score: ${c.eval_needs_human} merket for manuell vurdering (eierens vurdering leses ikke) og ${c.eval_errors} feil er holdt utenfor scoren`);
    if (c.eval_skipped > 0) lines.push(`Eval-score: ${c.eval_skipped} sammenlikningsgrunnlag (suite og modell) har for få svar til å vurdere forverring`);
  }
  return lines;
}
