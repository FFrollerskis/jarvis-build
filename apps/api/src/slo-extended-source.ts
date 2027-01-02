// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import { BUSINESS_INTERNAL_CREDENTIAL_REF } from "@jarvis/business";
import { OUTCOME_LEARNABLE_SPACES, type OutcomeReadScope } from "@jarvis/contracts";
import { deriveWorkerOverview, WORKER_EXPECTED_ROLES, withTenantTransaction, type WorkerRegistryReader } from "@jarvis/core";
import { readClosedRunScores, type EvalRunScore } from "@jarvis/eval-lab";
import {
  composeSloReport, computeDataQuality, computeDrift, detectEvalDrift, detectOutcomeCostDrift, evaluateAllSlos, evaluateSlo, extendedNotMeasured, mergeDrift, pickIntegrationWindow, pickWorkerWindow,
  DATA_QUALITY_THRESHOLDS, EXTENDED_SLO_CATALOG, EXTENDED_THRESHOLDS as X, INFRA_TARGETS,
  type DataQualityCounts, type EvalSuiteWindows, type EvalWindow, type IntegrationRow, type OutcomeCostSpaceWindows, type OutcomeCostWindow, type SeriesId, type SeriesWindow, type SloDefinition, type SloReport, type SloResult, type SloSource
} from "@jarvis/executive";
import { GROWTH_WRITE_TOOL_IDS } from "@jarvis/growth";
import { withMemoryTransaction } from "@jarvis/memory";
import { CAR_TOOL_ID, CONNECTOR_REGISTRY, firstWaveTools, isFinanceConnectorId, isFinanceToolId } from "@jarvis/tool-gateway";

/**
 * WP-EV2 (HF2 EV-2): det de utvidede tjenestemålene, baselinene og datakvalitetstellingene LESER, bak `JARVIS_EV_SLO_EXTENDED`. Ingen parallell telemetri og ingen skriving: kun aggregater og antall (aldri innhold) under tenant-RLS,
 * `health`/`guest` aldri. Ukjent er UNKNOWN: en avslått kilde (hjerteslag, utfallslager) gir for lite data, aldri «friskt».
 */
export interface ExtendedSloPorts {
  /** Hjerteslag-lesingen (WP-H3). Utelatt = worker-registeret er av (`JARVIS_WORKER_REGISTRY`). */
  workers?: WorkerRegistryReader;
  /** Lesingen av vellykkede utfall (kun task-id, én per utfall). Utelatt = utfallslageret er avslått. */
  outcomes?: { successOutcomeTaskIds(scope: OutcomeReadScope, from: Date, to: Date): Promise<{ task_ids: string[]; truncated: boolean }> };
}

const DAY_MS = 86_400_000;
const REPLACEMENT_CHARACTER = String.fromCodePoint(0xfffd);
/** C0-kontrolltegn og DEL unntatt tab (09), linjeskift (0A) og vognretur (0D). */
const C0_CONTROL = "[\\x01-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F]";
/** C1-kontrolltegn (bare i en UTF8-database: i SQL_ASCII er det bytene i vanlige flerbytetegn). */
const C1_CONTROL = "[\\x80-\\x9F]";

const CORRUPTED_SQL = `SELECT count(*)::int AS n FROM memory_items
  WHERE status IN ('active', 'quarantined')
    AND (subject !~ '[^[:space:]]' OR content !~ '[^[:space:]]'
      OR position($1 IN subject) > 0 OR position($1 IN content) > 0
      OR subject ~ $2 OR content ~ $2
      OR (current_setting('server_encoding') = 'UTF8' AND (subject ~ $3 OR content ~ $3))
      OR (valid_to IS NOT NULL AND valid_to < valid_from)
      OR NOT (confidence >= 0 AND confidence <= 1))`;

const STALE_SQL = `SELECT count(*)::int AS rows,
         count(DISTINCT (memory_space_id, source_type, source_instance_id)) FILTER (
           WHERE invalidated_at IS NOT NULL
              OR (state_kind = 'listing_watermark' AND (watermark_at IS NULL OR watermark_at < $1 OR full_listing_at IS NULL OR full_listing_at < $2)))::int AS stale
    FROM knowledge_sync_state`;

const isFinance = (toolId: string): boolean => isFinanceToolId(toolId) || isFinanceConnectorId(toolId);

/** En lesing som feiler logges kun med del, feilklasse og kode (aldri feilteksten, som kan bære innhold). */
const readFailed = (part: string, err: unknown): void => {
  console.warn(JSON.stringify({ msg: "ev2_slo_read_failed", part, error: (err as Error).name, code: (err as { code?: unknown }).code }));
};

/**
 * Verktøy-id-ene integrasjonsmålet gjelder (id-en journalen fører kallet under): connector-registeret (`live_test.tool_id`, ellers id-en), infra-målene, annonseleverandørenes synk (`googleads`, `metaads`, bevisst utenfor registeret, D-335) og
 * skrivehandlingene (`growth_*`), og bilen. Interne Jarvis-verktøy (`tasks`, `memory`, `executive`, `finance_spend` ...) er ikke integrasjoner. Vakten i `wpev2-slo-tool-ids` holder listen mot det registrerte verktøyregisteret.
 */
export const INTEGRATION_TOOL_IDS: readonly string[] = [...new Set([...CONNECTOR_REGISTRY.map((c) => c.live_test?.tool_id ?? c.id), ...INFRA_TARGETS.map((t) => t.tool_id), "googleads", "metaads", ...GROWTH_WRITE_TOOL_IDS, CAR_TOOL_ID])];

/**
 * Skrivehandlinger uten leverandørkall (Jarvis sin egen hovedbok: finans-nødbryteren, leverandørregisteret, utkast). Kilden er verktøyregisteret: handlingen har den interne credential-referansen, altså ingen leverandør-nøkkel.
 * De sier ingenting om integrasjonen og holdes utenfor, både som suksess og som feil.
 */
export const LEDGER_ACTIONS: readonly string[] = firstWaveTools({})
  .filter((d) => d.capability_class !== "A" && d.credential_ref === BUSINESS_INTERNAL_CREDENTIAL_REF && !d.credential_ref_resolver)
  .map((d) => `${d.tool_id}.${d.action}`);

interface ExtendedArgs {
  pool: pg.Pool;
  tenantId: string;
  /** Grunnkilden og grunntellingene (uendret). */
  source: SloSource;
  counts: DataQualityCounts;
  /** Rommene dataskvalitet leses fra (aldri `health`/`guest`). */
  spaces: readonly string[];
  ports: ExtendedSloPorts;
}

export function createExtendedSloComposer(args: ExtendedArgs): (at: Date) => Promise<SloReport> {
  const { pool, tenantId, source, counts, ports } = args;
  const spaces = args.spaces as Parameters<typeof withMemoryTransaction>[2];
  const q = <T extends Record<string, unknown>>(sql: string, params: unknown[]): Promise<T[]> =>
    withTenantTransaction(pool, tenantId, async (client) => (await client.query(sql, params)).rows as T[]);
  const inSpaces = <T extends Record<string, unknown>>(sql: string, params: unknown[]): Promise<T[]> =>
    withMemoryTransaction(pool, tenantId, spaces, async (client) => (await client.query(sql, params)).rows as T[]);
  const empty = (from: Date, to: Date): SeriesWindow => ({ from: from.toISOString(), to: to.toISOString(), count: 0, ok: 0, p50_ms: null, p95_ms: null, ttft_p95_ms: null, cost_ore: 0 });

  // Alt annet enn `succeeded`/`failed` er uavklart, også statusene avstemmingssveipet flytter rader til (migrasjon 154: `unknown_outcome`, `needs_resolution`). Bare en FERSK reservasjon (kallet pågår) holdes utenfor.
  const integrationRows = async (from: Date, to: Date): Promise<IntegrationRow[]> =>
    q<IntegrationRow & Record<string, unknown>>(
      `SELECT tool_id,
              count(*) FILTER (WHERE status = 'succeeded')::int AS ok,
              count(*) FILTER (WHERE status = 'failed')::int AS failed,
              count(*) FILTER (WHERE status NOT IN ('succeeded', 'failed') AND NOT (status = 'reserved' AND executed_at >= $3))::int AS uncertain
         FROM tool_executions WHERE executed_at >= $1 AND executed_at < $2 AND tool_id = ANY($4::text[]) AND (tool_id || '.' || action) <> ALL($5::text[]) GROUP BY tool_id`,
      [from, to, new Date(to.getTime() - 5 * 60_000), INTEGRATION_TOOL_IDS, LEDGER_ACTIONS]
    );

  const extendedSource: SloSource = {
    async window(series: SeriesId, from: Date, to: Date): Promise<SeriesWindow> {
      if (series === "model:EXTRACT") {
        const [r] = await q<{ count: number; ok: number }>(`SELECT count(*)::int AS count, count(*) FILTER (WHERE success)::int AS ok FROM cost_events WHERE at >= $1 AND at < $2 AND purpose = 'EXTRACT'`, [from, to]);
        return { ...empty(from, to), count: r?.count ?? 0, ok: r?.ok ?? 0 };
      }
      if (series === "workers") {
        if (ports.workers === undefined) return { ...empty(from, to), unmeasured: "worker-registeret er av (JARVIS_WORKER_REGISTRY)" };
        const overview = deriveWorkerOverview(await ports.workers.read(tenantId, to.getTime()), to.getTime(), WORKER_EXPECTED_ROLES);
        return pickWorkerWindow(overview.availability, WORKER_EXPECTED_ROLES, from, to);
      }
      // Integrasjonsmålet evalueres av `integrationSlo` (det trenger også visningen uten finansverktøy), aldri herfra.
      if (series === "integrations") throw new Error("integrations evalueres av integrationSlo");
      return source.window(series, from, to);
    }
  };

  /** Integrasjonsmålet med en visning uten finansverktøy (alltid til stede, så den ikke røper om finansverktøy finnes). */
  async function integrationSlo(def: SloDefinition, at: Date): Promise<SloResult> {
    const from = new Date(at.getTime() - def.window_hours * 3_600_000);
    const nowIso = at.toISOString();
    try {
      const rows = await integrationRows(from, at);
      const picked = pickIntegrationWindow(rows, from, at);
      const full = evaluateSlo(def, picked, nowIso);
      // Hendelsesbeviset (ingen eier-port) navngir aldri et finansverktøy.
      const neutral = picked.subject !== undefined && isFinance(picked.subject) ? { evidence_detail: evaluateSlo(def, { ...picked, subject: "finansverktøy" }, nowIso).detail } : {};
      const cloud = evaluateSlo(def, pickIntegrationWindow(rows.filter((r) => !isFinance(r.tool_id)), from, at), nowIso);
      return { ...full, ...neutral, cloud_view: { status: cloud.status, value: cloud.value, samples: cloud.samples, detail: cloud.detail, ...(cloud.subject === undefined ? {} : { subject: cloud.subject }) } };
    } catch (err) {
      readFailed("integration", err);
      const failed = { status: "UNKNOWN" as const, value: null, samples: 0, detail: "måling feilet" };
      return { id: def.id, label: def.label, target: def.target, metric: def.metric, window_hours: def.window_hours, source: "tool_executions (skrivehandlinger per leverandørverktøy)", observed_at: nowIso, ...failed, read_failed: true, cloud_view: failed };
    }
  }

  async function evaluateExtended(at: Date): Promise<SloResult[]> {
    // Serier der LESINGEN kastet i denne kjøringen. Målet er UKJENT som før, men merkes `read_failed`, så utgivelsessignalene aldri leser en lesing som ikke kom tilbake som «ikke brutt».
    const failedSeries = new Set<SeriesId>();
    const tracked: SloSource = {
      window: (series, from, to) =>
        extendedSource.window(series, from, to).catch((err: unknown) => {
          failedSeries.add(series);
          readFailed(`series:${series}`, err);
          throw err;
        })
    };
    const defs = EXTENDED_SLO_CATALOG.filter((d) => d.id !== "integration_success");
    const rest = await evaluateAllSlos(tracked, at, defs);
    const byId = new Map(defs.map((def, i): [string, SloResult] => [def.id, failedSeries.has(def.series) ? { ...rest[i]!, read_failed: true } : rest[i]!]));
    return Promise.all(EXTENDED_SLO_CATALOG.map((def) => (def.id === "integration_success" ? integrationSlo(def, at) : Promise.resolve(byId.get(def.id)!))));
  }

  /** Eval-score per sammenliknbart grunnlag (rom, suite-innhold, modell): siste 7 døgn mot de 28 før. */
  async function evalBaseline(at: Date): Promise<{ state: "on" | "failed"; suites: EvalSuiteWindows[]; needs_human: number; errors: number }> {
    const recentFrom = new Date(at.getTime() - X.eval_recent_days * DAY_MS);
    const baselineFrom = new Date(recentFrom.getTime() - X.eval_baseline_days * DAY_MS);
    try {
      const [baseline, recent] = await Promise.all([readClosedRunScores(pool, tenantId, baselineFrom, recentFrom), readClosedRunScores(pool, tenantId, recentFrom, at)]);
      const groups = new Map<string, EvalSuiteWindows>();
      let needs_human = 0;
      let errors = 0;
      const zero = (): EvalWindow => ({ scored: 0, score_sum: 0, needs_human: 0, errors: 0 });
      const add = (run: EvalRunScore, side: "baseline" | "recent"): void => {
        const key = JSON.stringify([run.memory_space_id, run.suite_id, run.suite_digest, run.provider, run.model]);
        const group = groups.get(key) ?? { space: run.memory_space_id, suite_id: run.suite_id, model: `${run.provider}/${run.model}`, baseline: zero(), recent: zero() };
        const window = group[side];
        window.scored += run.scored;
        window.score_sum += run.score_sum;
        window.needs_human += run.needs_human;
        window.errors += run.errors;
        needs_human += run.needs_human;
        errors += run.errors;
        groups.set(key, group);
      };
      for (const run of baseline) add(run, "baseline");
      for (const run of recent) add(run, "recent");
      return { state: "on", suites: [...groups.values()], needs_human, errors };
    } catch (err) {
      readFailed("eval", err);
      return { state: "failed", suites: [], needs_human: 0, errors: 0 };
    }
  }

  /** Kostnad per vellykket utfall per rom: task-id-en til hvert utfall (lesepporten) koblet til `cost_events`. Hvert utfall telles; oppgavens kostnad fordeles likt på oppgavens utfall i de to vinduene. Utfall uten kostnadsføring holdes utenfor og telles. */
  async function outcomeBaseline(at: Date): Promise<{ state: "on" | "off" | "failed"; spaces: OutcomeCostSpaceWindows[]; with_cost: number; without_cost: number; truncated: boolean }> {
    const reader = ports.outcomes;
    const nothing = { spaces: [], with_cost: 0, without_cost: 0, truncated: false };
    if (reader === undefined) return { state: "off", ...nothing };
    const recentFrom = new Date(at.getTime() - X.cost_recent_days * DAY_MS);
    const baselineFrom = new Date(recentFrom.getTime() - X.cost_baseline_days * DAY_MS);
    try {
      const out: OutcomeCostSpaceWindows[] = [];
      let with_cost = 0;
      let without_cost = 0;
      let truncated = false;
      for (const space of OUTCOME_LEARNABLE_SPACES) {
        const scope = { tenant_id: tenantId, memory_space_id: space };
        const base = await reader.successOutcomeTaskIds(scope, baselineFrom, recentFrom);
        const recent = await reader.successOutcomeTaskIds(scope, recentFrom, at);
        const ids = [...new Set([...base.task_ids, ...recent.task_ids])];
        const rows = ids.length === 0 ? [] : await q<{ task_id: string; cost: string }>("SELECT task_id, sum(amount_ore) AS cost FROM cost_events WHERE task_id = ANY($1::text[]) GROUP BY task_id", [ids]);
        const costs = new Map(rows.map((r) => [r.task_id, Number(r.cost)]));
        const perTask = new Map<string, number>();
        for (const id of [...base.task_ids, ...recent.task_ids]) perTask.set(id, (perTask.get(id) ?? 0) + 1);
        const window = (result: { task_ids: string[]; truncated: boolean }): OutcomeCostWindow => {
          const paid = result.task_ids.filter((id) => costs.has(id));
          return { outcomes: paid.length, cost_ore: paid.reduce((sum, id) => sum + costs.get(id)! / perTask.get(id)!, 0), without_cost: result.task_ids.length - paid.length, truncated: result.truncated };
        };
        const entry = { space, baseline: window(base), recent: window(recent) };
        with_cost += entry.baseline.outcomes + entry.recent.outcomes;
        without_cost += entry.baseline.without_cost + entry.recent.without_cost;
        truncated ||= entry.baseline.truncated || entry.recent.truncated;
        out.push(entry);
      }
      return { state: "on", spaces: out, with_cost, without_cost, truncated };
    } catch (err) {
      readFailed("outcomes", err);
      return { state: "failed", ...nothing };
    }
  }

  /** Datakvalitetsberegningen fanger feilen selv («måling feilet»); her logges den bare. */
  const logged = <T>(part: string, work: Promise<T>): Promise<T> =>
    work.catch((err: unknown) => {
      readFailed(part, err);
      throw err;
    });
  const extendedCounts: DataQualityCounts = {
    ...counts,
    corrupted: () => logged("corrupted", inSpaces<{ n: number }>(CORRUPTED_SQL, [REPLACEMENT_CHARACTER, C0_CONTROL, C1_CONTROL]).then((rows) => Number(rows[0]?.n ?? 0))),
    staleIntegration: (now) =>
      logged("stale", inSpaces<{ rows: number; stale: number }>(STALE_SQL, [new Date(now.getTime() - DATA_QUALITY_THRESHOLDS.sync_stale_hours * 3_600_000), new Date(now.getTime() - DATA_QUALITY_THRESHOLDS.full_listing_stale_hours * 3_600_000)])
        .then(([r]) => (r === undefined || Number(r.rows) === 0 ? null : Number(r.stale))))
  };

  return async (at: Date): Promise<SloReport> => {
    const [slos, baseDrift, data_quality, evals, outcomes] = await Promise.all([
      evaluateExtended(at),
      computeDrift(source, at).catch(() => null),
      computeDataQuality(extendedCounts, at).catch(() => null),
      evalBaseline(at),
      outcomeBaseline(at)
    ]);
    const evalDrift = detectEvalDrift(evals.suites);
    const costDrift = detectOutcomeCostDrift(outcomes.spaces);
    const drift = baseDrift === null ? null : mergeDrift(baseDrift, [evalDrift, costDrift]);
    return composeSloReport({
      as_of: at.toISOString(), slos, drift, data_quality,
      not_measured: extendedNotMeasured({
        outcomes: outcomes.state, outcomes_with_cost: outcomes.with_cost, outcomes_without_cost: outcomes.without_cost, outcomes_truncated: outcomes.truncated, outcomes_skipped: costDrift.skipped,
        evals: evals.state, eval_needs_human: evals.needs_human, eval_errors: evals.errors, eval_skipped: evalDrift.skipped
      })
    });
  };
}
