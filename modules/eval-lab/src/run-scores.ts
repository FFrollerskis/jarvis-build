import type pg from "pg";
import { withTenantTransaction } from "@jarvis/core";
import { EVAL_SPACES } from "./store.ts";

/**
 * WP-EV2: tallene fra LUKKEDE eval-kjøringer til forverringsmålingen (kun lesing: suite-id, modell og score-tall, aldri oppgaver, svar eller merknader). Én transaksjon per rom (RLS FORCE, tenant OG nøyaktig ett rom; `health`/`guest`
 * finnes ikke i `EVAL_SPACES`). Kjøringer i en ÅPEN blindsammenligning utelates (tallene deres er skjult til dommen er skrevet), og `needs_human`/`error` holdes utenfor scoren, men telles.
 */
export interface EvalRunScore {
  readonly memory_space_id: string;
  readonly suite_id: string;
  readonly suite_digest: string;
  readonly provider: string;
  readonly model: string;
  readonly run_id: string;
  /** Svar med en score (pass/fail). */
  readonly scored: number;
  readonly score_sum: number;
  readonly needs_human: number;
  readonly errors: number;
}

export async function readClosedRunScores(pool: pg.Pool, tenantId: string, from: Date, to: Date): Promise<EvalRunScore[]> {
  const out: EvalRunScore[] = [];
  for (const space of EVAL_SPACES) {
    const rows = await withTenantTransaction(pool, tenantId, async (client) => {
      await client.query("SELECT set_config('jarvis.memory_spaces', $1, true)", [space]);
      const result = await client.query<Omit<EvalRunScore, "memory_space_id">>(
        `SELECT r.suite_id, r.suite_digest, r.provider, r.model, r.run_id,
                count(e.score)::int AS scored, coalesce(sum(e.score), 0)::float8 AS score_sum,
                count(*) FILTER (WHERE e.status = 'needs_human')::int AS needs_human,
                count(*) FILTER (WHERE e.status = 'error')::int AS errors
           FROM eval_runs r
           JOIN eval_results e ON e.tenant_id = r.tenant_id AND e.memory_space_id = r.memory_space_id AND e.run_id = r.run_id
          WHERE r.tenant_id = $1 AND r.memory_space_id = $2 AND r.status = 'completed' AND r.updated_at >= $3 AND r.updated_at < $4
            AND NOT EXISTS (SELECT 1 FROM eval_comparisons c WHERE c.tenant_id = r.tenant_id AND c.memory_space_id = r.memory_space_id AND c.choices IS NULL AND (c.current_run_id = r.run_id OR c.candidate_run_id = r.run_id))
          GROUP BY r.suite_id, r.suite_digest, r.provider, r.model, r.run_id`,
        [tenantId, space, from, to]
      );
      return result.rows;
    });
    out.push(...rows.map((row) => ({ memory_space_id: space, ...row })));
  }
  return out;
}
