import type pg from "pg";
import { OUTCOME_LEARNABLE_SPACES, OUTCOME_RETENTION_MAX_DAYS, OUTCOME_RETENTION_MIN_DAYS, type OutcomeLearnableSpace } from "@jarvis/contracts";
import { writeAudit } from "@jarvis/core";
import { OutcomeLedgerError } from "./errors.ts";
import { inScope, type LedgerScope } from "./store.ts";

/**
 * WP-EV11 punkt 6 (c): OPPBEVARING (skrive-flaten: dette er en av to filer med `DELETE FROM outcome_ledger_...`; den andre er `modules/erasure/src/plan.ts`). Sletter BESLUTNINGSTRÆR (beslutning + handlinger + observasjoner) der
 * den YNGSTE raden er eldre enn grensen, per tenant og rom, i begrensede biter (hver bit i sin egen transaksjon: en lang jobb holder aldri en lang lås), og deretter eksperimenter som ingen beslutning peker på lenger og som selv er eldre
 * enn grensen. Barn slettes FØR forelder (FK-ene er restriktive) og med samme aldersvilkår som utvelgelsen, så en fersk rad en samtidig skriver rekker å committe aldri slettes (F-A9; se `sweepDecisions`). Idempotent: en ny kjøring uten nye gamle rader sletter ingenting. Grensen regnes fra DB-klokka (aldri applikasjonens klokke).
 * Hver bit som faktisk slettet noe skriver en revisjonsrad `outcome_ledger.retention_swept` (kun tall, aldri innhold) i SAMME transaksjon som slettingen, som en systemhandling (klasse A: eierens egen konfigurerte grense, kun modulens egne tabeller).
 */

const RETENTION_AUDIT = { type: "outcome_ledger.retention_swept", decision: "allowed", reason: "retention_expired", tool_id: "outcome_ledger", action: "retention_sweep", capability_class: "A" } as const;

export interface RetentionOptions {
  readonly tenant_id: string;
  readonly retention_days: number;
  /** Beslutninger per bit (standard 200). */
  readonly chunk_size?: number;
  /** Høyst så mange biter per rom per kjøring (standard 50); resten tas ved neste kjøring. */
  readonly max_chunks?: number;
}

export interface RetentionResult {
  readonly tenant_id: string;
  readonly decisions_deleted: number;
  readonly actions_deleted: number;
  readonly observations_deleted: number;
  readonly experiments_deleted: number;
  /** Taket på biter ble nådd i minst ett rom: det kan finnes mer å slette. */
  readonly more_pending: boolean;
}

const CUTOFF = "now() - ($3::int * interval '1 day')";

async function sweepDecisions(pool: pg.Pool, scope: LedgerScope, days: number, chunk: number): Promise<{ decisions: number; actions: number; observations: number }> {
  return inScope(pool, scope, async (client) => {
    const expired = await client.query<{ id: string }>(
      `SELECT d.id FROM outcome_ledger_decisions d
        WHERE d.tenant_id = $1 AND d.memory_space_id = $2 AND d.recorded_at < ${CUTOFF}
          AND NOT EXISTS (SELECT 1 FROM outcome_ledger_actions a WHERE a.tenant_id = d.tenant_id AND a.memory_space_id = d.memory_space_id AND a.decision_id = d.id AND a.recorded_at >= ${CUTOFF})
          AND NOT EXISTS (SELECT 1 FROM outcome_ledger_observations o WHERE o.tenant_id = d.tenant_id AND o.memory_space_id = d.memory_space_id AND o.decision_id = d.id AND o.recorded_at >= ${CUTOFF})
        ORDER BY d.recorded_at, d.id LIMIT $4`,
      [scope.tenant_id, scope.memory_space_id, days, chunk]
    );
    const ids = expired.rows.map((r) => r.id);
    if (ids.length === 0) return { decisions: 0, actions: 0, observations: 0 };
    // F-A9: barna slettes med SAMME aldersvilkår som utvelgelsen (`recorded_at < grensen`), aldri bare på beslutnings-id. Utvelgelsen og slettingen er egne setninger (READ COMMITTED), så en annen skriver kan committe en FERSK observasjon
    // eller handling på en utløpt beslutning imellom. Aldersvilkåret lar den ferske raden stå, og beslutningens DELETE (eller en erstatningskjede) feiler da på FK-en (23503): hele bitten rulles tilbake (`parent_not_found`), og den ferske
    // raden og treet består. Neste kjøring velger ikke lenger beslutningen (den har nå en fersk rad). En fersk rad slettes aldri av oppbevaringen.
    const childParams = [scope.tenant_id, scope.memory_space_id, days, ids];
    const observations = await client.query(`DELETE FROM outcome_ledger_observations WHERE tenant_id = $1 AND memory_space_id = $2 AND decision_id = ANY($4::text[]) AND recorded_at < ${CUTOFF}`, childParams);
    const actions = await client.query(`DELETE FROM outcome_ledger_actions WHERE tenant_id = $1 AND memory_space_id = $2 AND decision_id = ANY($4::text[]) AND recorded_at < ${CUTOFF}`, childParams);
    const decisions = await client.query("DELETE FROM outcome_ledger_decisions WHERE tenant_id = $1 AND memory_space_id = $2 AND id = ANY($3::text[])", [scope.tenant_id, scope.memory_space_id, ids]);
    const done = { decisions: decisions.rowCount ?? 0, actions: actions.rowCount ?? 0, observations: observations.rowCount ?? 0 };
    await writeAudit(client, { tenant_id: scope.tenant_id, person_id: "system" }, { ...RETENTION_AUDIT, payload: { memory_space_id: scope.memory_space_id, retention_days: days, ...done } });
    return done;
  });
}

async function sweepExperiments(pool: pg.Pool, scope: LedgerScope, days: number, chunk: number): Promise<number> {
  return inScope(pool, scope, async (client) => {
    const r = await client.query(
      `DELETE FROM outcome_ledger_experiments WHERE tenant_id = $1 AND memory_space_id = $2 AND id IN (
         SELECT e.id FROM outcome_ledger_experiments e
          WHERE e.tenant_id = $1 AND e.memory_space_id = $2 AND e.recorded_at < ${CUTOFF}
            AND NOT EXISTS (SELECT 1 FROM outcome_ledger_decisions d WHERE d.tenant_id = e.tenant_id AND d.memory_space_id = e.memory_space_id AND d.experiment_id = e.id)
          ORDER BY e.recorded_at, e.id LIMIT $4)`,
      [scope.tenant_id, scope.memory_space_id, days, chunk]
    );
    const deleted = r.rowCount ?? 0;
    if (deleted > 0) await writeAudit(client, { tenant_id: scope.tenant_id, person_id: "system" }, { ...RETENTION_AUDIT, payload: { memory_space_id: scope.memory_space_id, retention_days: days, experiments: deleted } });
    return deleted;
  });
}

/** Kjører oppbevaringen for ÉN tenant over alle lærbare rom. En feil i ett rom avbryter ikke de andre; første feil kastes etter at alle er forsøkt. */
export async function runOutcomeRetention(pool: pg.Pool, options: RetentionOptions): Promise<RetentionResult> {
  const days = options.retention_days;
  if (!Number.isInteger(days) || days < OUTCOME_RETENTION_MIN_DAYS || days > OUTCOME_RETENTION_MAX_DAYS) throw new OutcomeLedgerError("invalid_input");
  const chunk = options.chunk_size ?? 200;
  const maxChunks = options.max_chunks ?? 50;
  if (!Number.isInteger(chunk) || chunk < 1 || chunk > 5000 || !Number.isInteger(maxChunks) || maxChunks < 1 || maxChunks > 10_000) throw new OutcomeLedgerError("invalid_input");
  const total = { decisions: 0, actions: 0, observations: 0, experiments: 0 };
  let morePending = false;
  let firstError: unknown = null;
  for (const space of OUTCOME_LEARNABLE_SPACES as readonly OutcomeLearnableSpace[]) {
    const scope: LedgerScope = { tenant_id: options.tenant_id, memory_space_id: space };
    try {
      let exhausted = false;
      for (let i = 0; i < maxChunks; i += 1) {
        const done = await sweepDecisions(pool, scope, days, chunk);
        total.decisions += done.decisions; total.actions += done.actions; total.observations += done.observations;
        if (done.decisions < chunk) { exhausted = true; break; }
      }
      if (!exhausted) morePending = true;
      let experimentsExhausted = false;
      for (let i = 0; i < maxChunks; i += 1) {
        const n = await sweepExperiments(pool, scope, days, chunk);
        total.experiments += n;
        if (n < chunk) { experimentsExhausted = true; break; }
      }
      if (!experimentsExhausted) morePending = true;
    } catch (error) {
      firstError ??= error;
    }
  }
  if (firstError !== null) throw firstError;
  return { tenant_id: options.tenant_id, decisions_deleted: total.decisions, actions_deleted: total.actions, observations_deleted: total.observations, experiments_deleted: total.experiments, more_pending: morePending };
}
