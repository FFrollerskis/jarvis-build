import type pg from "pg";
import { PERSON_A, TENANT_A } from "./fixtures.ts";
import { tryQuery, type DbFailure } from "./db.ts";

/**
 * Rå rader for tester som må sette inn utenom skriveporten (negative tester av skjemaet, gamle rader til oppbevaring, rader med token-form til eksporten). Alt går mot tabellene direkte som den tilkoblingen kalleren gir.
 */
export type Row = Record<string, unknown>;

let seq = 0;
export const hex = (n: number): string => n.toString(16).padStart(32, "0");
export const newId = (prefix: string): string => `${prefix}_${hex((seq += 1))}`;
export const base = (tenant = TENANT_A, space = "business"): Row => ({ tenant_id: tenant, memory_space_id: space, actor_person_id: PERSON_A, source: "growth_experiment_projector", task_id: "task-1", session_id: "session-1", content_digest: "a".repeat(64) });

export const experimentRow = (over: Row = {}): Row => ({
  id: newId("oex"), ...base(), idempotency_key: `ek-${seq}`, domain: "ads", method: "ab_test", control_arm_key: "control", treatment_arm_keys: ["variant_b"], control_share_bp: 5000, min_sample_per_arm: 100, primary_metric_key: "ctr",
  primary_metric_kind: "proportion", expected_direction: "increase", window_start: "2026-03-02T00:00:00Z", window_end: "2026-03-09T00:00:00Z", status: "registered", ...over
});
export const decisionRow = (over: Row = {}): Row => ({
  id: newId("odc"), ...base(), idempotency_key: `dk-${seq}`, domain: "ads", decision_kind: "ad_variant_test", strategy_key: "creative", subject_kind: "campaign", subject_id: "campaign-1", risk_class: "B", expected_metric_key: "ctr",
  expected_direction: "increase", expected_window_days: 7, decided_at: "2026-03-02T01:00:00Z", ...over
});
export const actionRow = (decisionId: string, over: Row = {}): Row => ({ id: newId("oac"), ...base(), idempotency_key: `ak-${seq}`, decision_id: decisionId, action_ref_kind: "tool_execution", action_ref_id: "exec-1", status: "executed", acted_at: "2026-03-02T01:05:00Z", ...over });
export const observationRow = (decisionId: string, experimentId: string | null, arm: string | null, over: Row = {}): Row => ({
  id: newId("oob"), ...base(), idempotency_key: `ok-${seq}`, decision_id: decisionId, experiment_id: experimentId, arm_key: arm, metric_key: "ctr", metric_kind: "proportion", treatment_n: 1000, treatment_value: 120, control_n: 1000, control_value: 90,
  window_start: "2026-03-02T00:00:00Z", window_end: "2026-03-09T00:00:00Z", measurement_source_kind: "growth_experiment_outcome", measurement_source_id: "outcome-1", source_trust: "deterministic", verifier_kind: "rule", outcome_state: "SUCCESS",
  data_quality: "ok", confounders: [], method: experimentId === null ? "none" : "ab_test", causal_confidence: experimentId === null ? "none" : "high", ...over
});

/** Forsøker innsettingen i et savepoint (krever en åpen transaksjon) og gir feilen eller null. */
export async function tryInsert(client: pg.ClientBase, table: string, row: Row): Promise<DbFailure | null> {
  const cols = Object.keys(row);
  return tryQuery(client, `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})`, cols.map((c) => row[c]));
}

/** Setter inn en rad som SKAL lykkes (ingen savepoint: virker både i en transaksjon og utenfor). */
export async function mustInsert(client: pg.ClientBase, table: string, row: Row): Promise<string> {
  const cols = Object.keys(row);
  await client.query(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})`, cols.map((c) => row[c]));
  return row["id"] as string;
}

/**
 * WP-EV2: en beslutning med ÉN observasjon rått (utfallstilstand, tidspunkt og `task_id`), for SLO-testene i `apps/api` (tabellnavnet står bare her, i pakken). Krever en superbruker-tilkobling i `replica`-modus
 * (stempeltriggeren og fremmednøklene gjelder da ikke). `supersedes` legger en ERSTATTENDE observasjon i SAMME tre (ingen ny beslutning).
 */
export async function seedOutcomeObservation(
  client: pg.ClientBase,
  input: { tenant: string; space: string; task_id: string; recorded_at: string; outcome_state?: string; supersedes?: { decision: string; observation: string } }
): Promise<{ decision: string; observation: string }> {
  const scope = { ...base(input.tenant, input.space), task_id: input.task_id };
  const recorded = new Date(input.recorded_at).getTime();
  const decision = input.supersedes?.decision ??
    await mustInsert(client, "outcome_ledger_decisions", decisionRow({ ...scope, recorded_at: input.recorded_at, decided_at: new Date(recorded - 60_000).toISOString() }));
  const observation = await mustInsert(
    client,
    "outcome_ledger_observations",
    observationRow(decision, null, null, { ...scope, recorded_at: input.recorded_at, outcome_state: input.outcome_state ?? "SUCCESS", ...(input.supersedes === undefined ? {} : { supersedes: input.supersedes.observation }) })
  );
  return { decision, observation };
}

/** WP-EV2: `copies` rå kopier av en observasjon (nye id-er og idempotensnøkler), for avkortingstesten av lesetaket. Krever en superbruker-tilkobling i `replica`-modus. */
export async function copyObservation(client: pg.ClientBase, observationId: string, copies: number): Promise<void> {
  await client.query(
    `INSERT INTO outcome_ledger_observations
       SELECT (jsonb_populate_record(NULL::outcome_ledger_observations, to_jsonb(o) || jsonb_build_object('id', 'oob_' || md5(o.id || g::text), 'idempotency_key', 'copy-' || g))).*
         FROM outcome_ledger_observations o, generate_series(1, $2::int) AS g WHERE o.id = $1`,
    [observationId, copies]
  );
}

/**
 * WP-MC9a: en UTLØPT beslutning (uten handlinger og observasjoner) i `tenant`/`space`, `ageMs` gammel, satt inn rått utenom skriveporten. Krever en superbruker-tilkobling i `replica`-modus (triggeren som stempler `recorded_at` fra DB-klokka gjelder da ikke; samme teknikk som
 * `wpev11-retention-db.test.ts`). Brukes av fan-out-testen i `apps/api` til å bevise at oppbevaringen faktisk kjørte for en org (raden er borte etterpå) eller IKKE gjorde det (raden står igjen). Tabellnavnet står bare her, i pakken (importgraf-vakten).
 */
export async function seedExpiredDecision(client: pg.ClientBase, tenant: string, space: string, ageMs: number): Promise<string> {
  const recordedAt = Date.now() - ageMs;
  return mustInsert(client, "outcome_ledger_decisions", decisionRow({ ...base(tenant, space), recorded_at: new Date(recordedAt).toISOString(), decided_at: new Date(recordedAt - 60_000).toISOString() }));
}

/** Hvilke av disse beslutningene finnes fortsatt (superbruker; omgår RLS med vilje)? */
export async function decisionsPresent(client: pg.ClientBase, ids: readonly string[]): Promise<string[]> {
  return (await client.query<{ id: string }>("SELECT id FROM outcome_ledger_decisions WHERE id = ANY($1::text[]) ORDER BY id", [ids])).rows.map((r) => r.id);
}

/** Fjerner beslutningene rått (superbruker i `replica`-modus: ingen triggere og ingen FK-sjekk). */
export async function removeDecisions(client: pg.ClientBase, ids: readonly string[]): Promise<void> {
  await client.query("DELETE FROM outcome_ledger_decisions WHERE id = ANY($1::text[])", [ids]);
}
