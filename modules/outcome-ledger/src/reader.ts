import type pg from "pg";
import {
  OUTCOME_CAUSAL_METHODS,
  OUTCOME_DOMAINS,
  OutcomeCursorSchema,
  OutcomeLedgerCountsSchema,
  OutcomeReadScopeSchema,
  OutcomeStrategyKeySchema,
  type OutcomeAssessment,
  type OutcomeClaimCounts,
  type OutcomeCursor,
  type OutcomeCursorPage,
  type OutcomeDecisionRecord,
  type OutcomeDecisionTree,
  type OutcomeLedgerCounts,
  type OutcomeLedgerReader,
  type OutcomeLedgerRow,
  type OutcomeObservationRecord,
  type OutcomeReadScope,
  type OutcomeStrategyKey,
  type OutcomeTrackRecord
} from "@jarvis/contracts";
import { classifyClaim, experimentFactsOf } from "./causality.ts";
import { OutcomeLedgerError } from "./errors.ts";
import { buildTrackRecord } from "./experience.ts";
import * as store from "./store.ts";
import type { LedgerScope } from "./store.ts";

/**
 * WP-EV11 punkt 3 og 5: LESEPORTEN (`OutcomeLedgerReader`). HVER lesing tar NØYAKTIG ett (tenant, rom): aldri en liste av rom, aldri aggregering på tvers (tverr-rom er deny-all, se `privacy.ts`).
 * Påstanden utledes her ved lesing (`classifyClaim`): den lagres aldri, og ingen metode returnerer en tillatelse. Alle lesinger går gjennom `inScope` (RLS FORCE, tenant OG ett rom satt).
 */

/** Tak for observasjoner som påstandstelling og historikk leser per kall; en lengre historikk gir `truncated: true`, aldri en stille avkorting. */
export const OBSERVATION_SCAN_CAP = 5000;
/** Tak for beslutninger i en strategihistorikk (de nyeste leses; har strategien flere, er `truncated: true` i svaret, L-1). */
export const STRATEGY_DECISION_CAP = 1000;
/** Største side en markørlesing returnerer. */
export const MAX_PAGE = 500;
/** WP-EV2: tak for vellykkede utfall per lesing; flere gir `truncated: true`, aldri en stille avkorting. */
export const SUCCESS_OUTCOME_CAP = 5000;

/** WP-EV2: den smale lesingen av task-id-en til hvert gjeldende SUCCESS-utfall i `[from, to)` (én oppføring per utfall). KUN task-id-er (aldri beslutningsinnhold, måletall eller en tillatelse), ett (tenant, rom) per kall. */
export interface OutcomeSuccessTaskReader {
  successOutcomeTaskIds(scope: OutcomeReadScope, from: Date, to: Date): Promise<{ task_ids: string[]; truncated: boolean }>;
}

function scopeOf(raw: OutcomeReadScope): LedgerScope {
  const parsed = OutcomeReadScopeSchema.safeParse(raw);
  if (!parsed.success) {
    // `health`/`guest` får den lukkede grunnen; alt annet er ugyldig input.
    const space = typeof raw === "object" && raw !== null ? (raw as { memory_space_id?: unknown }).memory_space_id : undefined;
    throw new OutcomeLedgerError(space === "health" || space === "guest" ? "space_not_learnable" : "invalid_input");
  }
  return parsed.data;
}

export interface AssessedObservation {
  readonly record: OutcomeObservationRecord;
  readonly assessment: OutcomeAssessment;
  readonly decision: OutcomeDecisionRecord | null;
  readonly superseded: boolean;
}

/** Utleder påstanden for hver observasjon (beslutning, eksperiment og erstattet-status leses i bulk, innenfor samme (tenant, rom)). */
export async function assessObservations(client: pg.PoolClient, scope: LedgerScope, observations: readonly OutcomeObservationRecord[]): Promise<AssessedObservation[]> {
  if (observations.length === 0) return [];
  const decisionIds = [...new Set(observations.map((o) => o.decision_id))];
  const experimentIds = [...new Set(observations.flatMap((o) => (o.experiment_id === undefined ? [] : [o.experiment_id])))];
  const [decisions, experiments, superseded] = await Promise.all([store.decisionsByIds(client, scope, decisionIds), store.experimentsByIds(client, scope, experimentIds), store.supersededIds(client, scope, decisionIds)]);
  const decisionById = new Map(decisions.map((d) => [d.id, d]));
  const experimentById = new Map(experiments.map((e) => [e.id, e]));
  return observations.map((record) => {
    const experiment = record.experiment_id === undefined ? undefined : experimentById.get(record.experiment_id);
    const isSuperseded = superseded.has(record.id);
    const assessment = classifyClaim({
      observation: { method: record.method, metric_key: record.metric_key, metric_kind: record.metric_kind, treatment: record.treatment, control: record.control, window_start: record.window_start, recorded_at: record.recorded_at, source_trust: record.source_trust, data_quality: record.data_quality, outcome_state: record.outcome_state, confounders: record.confounders },
      experiment: experiment === undefined ? null : experimentFactsOf(experiment),
      superseded: isSuperseded
    });
    return { record, assessment, decision: decisionById.get(record.decision_id) ?? null, superseded: isSuperseded };
  });
}

const emptyClaims = (): OutcomeClaimCounts => ({ improved: 0, worsened: 0, no_detectable_change: 0, observed_after: 0, insufficient_evidence: 0 });

const compareRows = (a: { at: string; id: string }, b: { at: string; id: string }): number => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export class PgOutcomeLedgerReader implements OutcomeLedgerReader, OutcomeSuccessTaskReader {
  constructor(private readonly pool: pg.Pool) {}

  async successOutcomeTaskIds(rawScope: OutcomeReadScope, from: Date, to: Date): Promise<{ task_ids: string[]; truncated: boolean }> {
    const scope = scopeOf(rawScope);
    if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from.getTime() >= to.getTime()) throw new OutcomeLedgerError("invalid_input");
    return store.inScope(this.pool, scope, async (client) => {
      const ids = await store.successOutcomeTaskIds(client, scope, from, to, SUCCESS_OUTCOME_CAP + 1);
      return { task_ids: ids.slice(0, SUCCESS_OUTCOME_CAP), truncated: ids.length > SUCCESS_OUTCOME_CAP };
    });
  }

  async decisionTree(rawScope: OutcomeReadScope, decisionId: string): Promise<OutcomeDecisionTree | null> {
    const scope = scopeOf(rawScope);
    return store.inScope(this.pool, scope, async (client) => {
      const decision = await store.findDecision(client, scope, decisionId);
      if (decision === null) return null;
      const experiment = decision.experiment_id === undefined ? null : await store.findExperiment(client, scope, decision.experiment_id);
      const actions = await store.actionsOfDecision(client, scope, decision.id);
      const assessed = await assessObservations(client, scope, await store.observationsOfDecisions(client, scope, [decision.id]));
      return { decision, experiment, actions, observations: assessed.map((a) => ({ record: a.record, assessment: a.assessment })) };
    });
  }

  async listByCursor(rawScope: OutcomeReadScope, rawCursor: OutcomeCursor | null, limit: number): Promise<OutcomeCursorPage> {
    const scope = scopeOf(rawScope);
    const cursor = rawCursor === null ? null : OutcomeCursorSchema.safeParse(rawCursor);
    if (cursor !== null && !cursor.success) throw new OutcomeLedgerError("invalid_input");
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) throw new OutcomeLedgerError("invalid_input");
    const after = cursor === null ? null : cursor.data;
    return store.inScope(this.pool, scope, async (client) => {
      const [ex, de, ac, ob] = await Promise.all([
        store.pageAfter(client, scope, "experiments", after, limit),
        store.pageAfter(client, scope, "decisions", after, limit),
        store.pageAfter(client, scope, "actions", after, limit),
        store.pageAfter(client, scope, "observations", after, limit)
      ]);
      const merged = [
        ...ex.map((r) => ({ table: "outcome_ledger_experiments" as const, at: r["recorded_at"] as string, id: r["id"] as string, record: store.rowMappers.experiment(r) })),
        ...de.map((r) => ({ table: "outcome_ledger_decisions" as const, at: r["recorded_at"] as string, id: r["id"] as string, record: store.rowMappers.decision(r) })),
        ...ac.map((r) => ({ table: "outcome_ledger_actions" as const, at: r["recorded_at"] as string, id: r["id"] as string, record: store.rowMappers.action(r) })),
        ...ob.map((r) => ({ table: "outcome_ledger_observations" as const, at: r["recorded_at"] as string, id: r["id"] as string, record: store.rowMappers.observation(r) }))
      ].sort(compareRows).slice(0, limit);
      const observations = merged.flatMap((m) => (m.table === "outcome_ledger_observations" ? [m.record] : []));
      const assessed = new Map((await assessObservations(client, scope, observations)).map((a) => [a.record.id, a.assessment]));
      const rows: OutcomeLedgerRow[] = merged.map((m): OutcomeLedgerRow => {
        switch (m.table) {
          case "outcome_ledger_experiments": return { table: m.table, record: m.record };
          case "outcome_ledger_decisions": return { table: m.table, record: m.record };
          case "outcome_ledger_actions": return { table: m.table, record: m.record };
          case "outcome_ledger_observations": return { table: m.table, record: m.record, assessment: assessed.get(m.record.id) as OutcomeAssessment };
        }
      });
      const last = merged[merged.length - 1];
      return { rows, next: last === undefined ? null : { recorded_at: last.at, id: last.id } };
    });
  }

  async trackRecord(rawScope: OutcomeReadScope, rawKey: OutcomeStrategyKey): Promise<OutcomeTrackRecord> {
    const scope = scopeOf(rawScope);
    const parsedKey = OutcomeStrategyKeySchema.safeParse(rawKey);
    if (!parsedKey.success) throw new OutcomeLedgerError("invalid_input");
    const key = parsedKey.data;
    return store.inScope(this.pool, scope, async (client) => {
      // én mer enn taket: er den der, finnes det eldre beslutninger som ikke leses, og svaret sier det (`truncated`) i stedet for å avkorte stille (L-1)
      const fetched = await store.decisionsOfStrategy(client, scope, key, STRATEGY_DECISION_CAP + 1);
      const truncated = fetched.length > STRATEGY_DECISION_CAP;
      const decisions = fetched.slice(0, STRATEGY_DECISION_CAP);
      const observations = await store.observationsOfDecisions(client, scope, decisions.map((d) => d.id));
      const assessed = (await assessObservations(client, scope, observations)).filter((a) => !a.superseded);
      return buildTrackRecord(key, assessed.map((a) => ({ assessment: a.assessment, outcome_state: a.record.outcome_state, experiment_id: a.record.experiment_id })), truncated);
    });
  }

  async counts(rawScope: OutcomeReadScope): Promise<OutcomeLedgerCounts> {
    const scope = scopeOf(rawScope);
    return store.inScope(this.pool, scope, async (client) => {
      const totals = await store.countRows(client, scope);
      const latest = await store.latestObservations(client, scope, OBSERVATION_SCAN_CAP + 1);
      const truncated = latest.length > OBSERVATION_SCAN_CAP;
      const assessed = (await assessObservations(client, scope, latest.slice(0, OBSERVATION_SCAN_CAP))).filter((a) => !a.superseded);
      const groups = new Map<string, { domain: (typeof OUTCOME_DOMAINS)[number]; method: (typeof OUTCOME_CAUSAL_METHODS)[number]; claims: OutcomeClaimCounts }>();
      for (const a of assessed) {
        if (a.decision === null) continue;
        const id = `${a.decision.domain}|${a.record.method}`;
        const group = groups.get(id) ?? { domain: a.decision.domain, method: a.record.method, claims: emptyClaims() };
        group.claims[a.assessment.claim] += 1;
        groups.set(id, group);
      }
      const ordered = [...groups.values()].sort((x, y) => OUTCOME_DOMAINS.indexOf(x.domain) - OUTCOME_DOMAINS.indexOf(y.domain) || OUTCOME_CAUSAL_METHODS.indexOf(x.method) - OUTCOME_CAUSAL_METHODS.indexOf(y.method));
      return OutcomeLedgerCountsSchema.parse({
        experiments_by_status: totals.statuses,
        decisions: totals.decisions,
        actions: totals.actions,
        observations: totals.observations,
        claims_by_domain_method: ordered,
        last_registered_at: totals.last_registered_at,
        truncated
      });
    });
  }
}
