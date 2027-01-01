/**
 * EV-2 (D-417, Evolution Masterplan v1.2 kap. 9): telemetri, SLO-er og drift. Bruker den EKSISTERENDE observerbarheten som autoritativ kilde
 * (`cost_events`, `tool_executions`, `tasks`, `memory_items`) - det bygges INGEN parallell telemetri. Ingen LLM i målingen; ukjent er UNKNOWN,
 * aldri «bra» (samme disiplin som EV-1).
 */

/** Grunnseriene (katalogen og driftsammenlikningen som alltid finnes). */
export type BaseSeriesId = "model:CHAT" | "model:BACKGROUND" | "tools" | "jobs";

/** En serie av målinger Jarvis allerede har. De tre siste finnes bare med de utvidede tjenestemålene (WP-EV2, `JARVIS_EV_SLO_EXTENDED`). */
export type SeriesId = BaseSeriesId | "model:EXTRACT" | "integrations" | "workers";

/** Seriene driftfunnene kan gjelde: grunnseriene pluss baselinene i WP-EV2 (eval-score og kost per vellykket utfall). `user:corrections` har ingen produsent og står derfor alltid som for lite data (aldri 0 korrigeringer). */
export type DriftSeriesId = BaseSeriesId | "eval:score" | "outcome:cost" | "user:corrections";

/** Aggregat for ett tidsvindu. `p*` er null når vinduet er tomt. */
export interface SeriesWindow {
  from: string;
  to: string;
  count: number;
  ok: number;
  p50_ms: number | null;
  p95_ms: number | null;
  ttft_p95_ms: number | null;
  /** Sum øre i vinduet (0 for serier uten kostnad). */
  cost_ore: number;
  /** WP-EV2: kall uten fastslått utfall (ikke med i `count`). Et mål som bare er innfridd når disse holdes utenfor, er UKJENT. */
  uncertain?: number;
  /** WP-EV2: hva som ikke kunne måles (f.eks. en forventet rolle uten data). Et ellers innfridd mål blir UKJENT. */
  unmeasured?: string;
  /** WP-EV2: hvem tallet gjelder (svakeste verktøy eller rolle). */
  subject?: string;
}

export interface SloSource {
  window(series: SeriesId, from: Date, to: Date): Promise<SeriesWindow>;
}

export type SloMetric = "success_rate" | "p95_ms" | "ttft_p95_ms";

export interface SloDefinition {
  id: string;
  label: string;
  series: SeriesId;
  metric: SloMetric;
  /** success_rate: minimum (0-1). p95_ms/ttft_p95_ms: maksimum i ms. */
  target: number;
  window_hours: number;
  /** Færre målinger enn dette gir UNKNOWN (aldri OK ut fra for lite data). */
  min_samples: number;
}

export type SloStatus = "OK" | "BREACH" | "UNKNOWN";

export interface SloResult {
  id: string;
  label: string;
  status: SloStatus;
  value: number | null;
  target: number;
  metric: SloMetric;
  samples: number;
  window_hours: number;
  source: string;
  observed_at: string;
  detail: string;
  /** WP-EV2: hvem tallet gjelder. */
  subject?: string;
  /** WP-EV2: detaljteksten til hendelsesbevis når `detail` navngir et finansverktøy (hendelser har ingen eier-port). */
  evidence_detail?: string;
  /** WP-EV2: det samme målet uten finansverktøy, slik en sky-/ukjent modell får det (`shapeSloReportForCloud` erstatter feltene med dette). */
  cloud_view?: Pick<SloResult, "status" | "value" | "samples" | "detail" | "subject">;
  /** WP-EV2/EV-8: lesingen av målet KASTET (ikke bare «for få målinger»). Settes kun av den utvidede rapporten (`JARVIS_EV_SLO_EXTENDED=on`); endringsfrysen (utgivelser, senter og verdikretsløp) regner da observerbarheten som manglende. */
  read_failed?: true;
}

export interface DriftFinding {
  series: DriftSeriesId;
  metric: "success_rate" | "p95_ms" | "ttft_p95_ms" | "cost_per_call_ore" | "eval_score" | "cost_per_outcome_ore";
  baseline: number;
  recent: number;
  /** success_rate og eval_score: absolutt fall (0-1). Øvrige: relativ økning (0.5 = +50 %). */
  change: number;
  baseline_samples: number;
  recent_samples: number;
  source: string;
  detail: string;
  /** WP-EV2: hvem funnet gjelder (suite eller minnerom). */
  subject?: string;
  /** WP-EV2: teksten uten navn, slik en sky-/ukjent modell får den. */
  cloud_detail?: string;
}

export interface DriftReport {
  findings: DriftFinding[];
  /** Serier der baseline eller siste vindu hadde for få målinger til å vurdere drift. */
  insufficient: DriftSeriesId[];
  baseline_window: { from: string; to: string };
  recent_window: { from: string; to: string };
  /** WP-EV2: antall serier som vurderes når de utvidede baselinene er med (utelatt = de fire grunnseriene). */
  series_total?: number;
}

export type DataQualityKind = "contradictory" | "duplicate" | "expired_but_active" | "stale_quarantine" | "corrupted" | "stale_integration";

export interface DataQualityCheck {
  kind: DataQualityKind;
  label: string;
  /** null = ikke målt (feilet eller bevisst ikke bygget - se `deferred`). */
  count: number | null;
  deferred?: string;
  source: string;
}

export interface DataQualityReport {
  checks: DataQualityCheck[];
  observed_at: string;
}

export interface SloReport {
  as_of: string;
  slos: SloResult[];
  drift: DriftReport | null;
  data_quality: DataQualityReport | null;
  /** Hva som ikke er målt (aldri stille utelatt). */
  not_measured: string[];
  /** Deterministisk norsk oppsummering (ingen LLM). */
  summary_no?: string;
}
