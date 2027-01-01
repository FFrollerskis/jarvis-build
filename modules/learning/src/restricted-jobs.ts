// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { correctionRefsOf, sqlKeyDigest } from "./ids.ts";
import { markExcludedRestricted } from "./store.ts";
import type { LearningClient } from "./types.ts";

/**
 * Jobber systemet SELV har merket begrenset (samme merker som `holdsRestrictedContent`): kontraktens `restricted_origin` (bestilt fra en låst tur) og `history_origin` (bestilt fra en tur med merkede eller uferdige
 * rader) og resultatets `restricted` (svaret bygger på begrensede data). Kun disse flaggene leses; svar- og feiltekst leses aldri. Jobben og verktøykallene under den utelates helt (D-378).
 */
export const jobMarkedRestrictedSql = (alias: string): string =>
  `coalesce(${alias}.contract #>> '{input,data,restricted_origin}' = 'true' OR ${alias}.contract #>> '{input,data,history_origin}' IS NOT NULL OR ${alias}.result ->> 'restricted' = 'true', false)`;

/** Kan jobben ennå få merket? `result.restricted` settes når jobben er ferdig, og bare en jobb med verktøyløkke (`input.data.tools`) leser data underveis: kallene under en slik jobb venter til den er avsluttet. */
export const jobMayStillBeMarkedSql = (alias: string): string =>
  `(${alias}.status NOT IN ('completed', 'failed', 'cancelled') AND coalesce(${alias}.contract #>> '{input,data,tools}', 'false') <> 'false')`;

/**
 * Trekker tilbake erfaringer fra merkede jobber som alt er lagret (merket kom etter fangsten, eller ble ikke lest da): erfaringene (unnlatelsene følger med), korreksjonene som peker på dem, og kildemerkene settes
 * til `excluded_restricted`. Kjøres hver runde før produsentene. Returnerer antallet erfaringer.
 */
export async function withdrawRestrictedJobs(client: LearningClient, tenantId: string): Promise<number> {
  // Koblingen går via jobb-id-en på erfaringen og via kildeidentiteten: en jobb-id uten scope-form finnes ikke på erfaringen, og en ny utførelse av samme kall kan mangle jobben i kilden.
  const { rows } = await client.query<{ experience_id: string; source_id: string; source_digest: string }>(
    `WITH marked AS (SELECT k.task_id FROM tasks k WHERE k.tenant_id = $1 AND ${jobMarkedRestrictedSql("k")}),
          sources AS (
            SELECT 'tasks' AS source_id, ${sqlKeyDigest("task_id")} AS source_digest FROM marked
            UNION ALL
            SELECT 'tool_executions', ${sqlKeyDigest("t.idempotency_key")} FROM tool_executions t WHERE t.tenant_id = $1 AND t.task_id IN (SELECT task_id FROM marked))
     SELECT e.experience_id, e.source_id, e.source_digest FROM ci_experiences e
      WHERE e.tenant_id = $1 AND (e.task_id IN (SELECT task_id FROM marked) OR (e.source_id, e.source_digest) IN (SELECT source_id, source_digest FROM sources))`,
    [tenantId]
  );
  if (rows.length === 0) return 0;
  const refs = rows.flatMap((row) => correctionRefsOf(row.experience_id, row.source_id, row.source_digest));
  await client.query("DELETE FROM ci_session_deltas WHERE tenant_id = $1 AND (prior_ref = ANY($2::text[]) OR target_ref = ANY($2::text[]))", [tenantId, refs]);
  await markExcludedRestricted(client, tenantId, rows);
  await client.query("DELETE FROM ci_experiences WHERE tenant_id = $1 AND experience_id = ANY($2::text[])", [tenantId, rows.map((row) => row.experience_id)]);
  return rows.length;
}
