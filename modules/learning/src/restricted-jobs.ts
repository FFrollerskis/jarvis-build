// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { correctionRefsOf, sqlKeyDigest } from "./ids.ts";
import { markExcludedRestricted } from "./store.ts";
import type { ExperiencePorts, LearningClient } from "./types.ts";

/**
 * Jobber med begrenset innhold utelates helt: jobben og verktøykallene under den (D-378). Det er samme avgjørelse som i jobblisten (`holdsRestrictedContent`), i to deler:
 * 1. Merker systemet SELV har satt: kontraktens `restricted_origin` (bestilt fra en låst tur) og `history_origin` (bestilt fra en tur med merkede eller uferdige rader), resultatets `restricted` (svaret bygger på
 *    begrensede data) og sjekkpunktets `restricted` (samme merke, satt mens jobben kjører, så det også finnes når jobben feiler eller avbrytes).
 * 2. Innholdet i svaret og feilteksten (porten `jobContentRestricted`). Teksten leses kun i minnet: den lagres, logges og returneres aldri.
 */
export const jobMarkedRestrictedSql = (alias: string): string =>
  `coalesce(${alias}.contract #>> '{input,data,restricted_origin}' = 'true' OR ${alias}.contract #>> '{input,data,history_origin}' IS NOT NULL OR ${alias}.result ->> 'restricted' = 'true' OR ${alias}.checkpoint ->> 'restricted' = 'true', false)`;

/** Kan jobben ennå få merket eller innholdet? Svaret finnes når jobben er ferdig, og bare en jobb med verktøyløkke (`input.data.tools`) leser data underveis: kallene under en slik jobb venter til den er avsluttet. */
export const jobMayStillBeMarkedSql = (alias: string): string =>
  `(${alias}.status NOT IN ('completed', 'failed', 'cancelled') AND coalesce(${alias}.contract #>> '{input,data,tools}', 'false') <> 'false')`;

/** Vurderingen av innholdet per jobb, husket mellom rundene så teksten kun klassifiseres på nytt når den er endret. Kun jobb-id, avtrykk og ja/nei; ingen tekst. */
export type ContentVerdicts = Map<string, { readonly digest: string; readonly restricted: boolean }>;

const CONTENT_CHUNK = 50;
const contentDigestSql = (alias: string): string => `md5(coalesce(${alias}.result::text, '') || chr(1) || coalesce(${alias}.last_error, ''))`;

/** Jobbene som har erfaringer i registeret (jobben selv eller kall under den) og et svar eller en feiltekst med begrenset innhold. */
async function jobsWithRestrictedContent(client: LearningClient, tenantId: string, ports: Pick<ExperiencePorts, "jobContentRestricted">, verdicts: ContentVerdicts): Promise<string[]> {
  const linked = await client.query<{ task_id: string; digest: string }>(
    `SELECT k.task_id, ${contentDigestSql("k")} AS digest FROM tasks k
      WHERE k.tenant_id = $1 AND (k.result IS NOT NULL OR k.last_error IS NOT NULL) AND (
            k.task_id IN (SELECT e.task_id FROM ci_experiences e WHERE e.tenant_id = $1 AND e.task_id IS NOT NULL)
         OR ${sqlKeyDigest("k.task_id")} IN (SELECT e.source_digest FROM ci_experiences e WHERE e.tenant_id = $1 AND e.source_id = 'tasks')
         OR k.task_id IN (SELECT t.task_id FROM tool_executions t WHERE t.tenant_id = $1 AND ${sqlKeyDigest("t.idempotency_key")} IN (
              SELECT e.source_digest FROM ci_experiences e WHERE e.tenant_id = $1 AND e.source_id = 'tool_executions')))`,
    [tenantId]
  );
  const unknown = linked.rows.filter((row) => verdicts.get(row.task_id)?.digest !== row.digest).map((row) => row.task_id);
  for (let at = 0; at < unknown.length; at += CONTENT_CHUNK) {
    const { rows } = await client.query<{ task_id: string; digest: string; result: unknown; last_error: string | null }>(
      `SELECT k.task_id, ${contentDigestSql("k")} AS digest, k.result, k.last_error FROM tasks k WHERE k.tenant_id = $1 AND k.task_id = ANY($2::text[])`,
      [tenantId, unknown.slice(at, at + CONTENT_CHUNK)]
    );
    for (const row of rows) verdicts.set(row.task_id, { digest: row.digest, restricted: ports.jobContentRestricted(row) });
  }
  return linked.rows.filter((row) => verdicts.get(row.task_id)?.restricted === true).map((row) => row.task_id);
}

/**
 * Trekker tilbake erfaringer fra begrensede jobber som alt er lagret (merket eller innholdet kom etter fangsten): erfaringene (unnlatelsene følger med), korreksjonene som peker på dem, og kildemerkene settes
 * til `excluded_restricted`. Kjøres hver runde før produsentene. Returnerer antallet erfaringer.
 */
export async function withdrawRestrictedJobs(
  client: LearningClient,
  tenantId: string,
  ports: Pick<ExperiencePorts, "jobContentRestricted">,
  verdicts: ContentVerdicts
): Promise<number> {
  const byContent = await jobsWithRestrictedContent(client, tenantId, ports, verdicts);
  // Koblingen går via jobb-id-en på erfaringen og via kildeidentiteten: en jobb-id uten scope-form finnes ikke på erfaringen, og en ny utførelse av samme kall kan mangle jobben i kilden.
  const { rows } = await client.query<{ experience_id: string; source_id: string; source_digest: string }>(
    `WITH marked AS (SELECT k.task_id FROM tasks k WHERE k.tenant_id = $1 AND (${jobMarkedRestrictedSql("k")} OR k.task_id = ANY($2::text[]))),
          sources AS (
            SELECT 'tasks' AS source_id, ${sqlKeyDigest("task_id")} AS source_digest FROM marked
            UNION ALL
            SELECT 'tool_executions', ${sqlKeyDigest("t.idempotency_key")} FROM tool_executions t WHERE t.tenant_id = $1 AND t.task_id IN (SELECT task_id FROM marked))
     SELECT e.experience_id, e.source_id, e.source_digest FROM ci_experiences e
      WHERE e.tenant_id = $1 AND (e.task_id IN (SELECT task_id FROM marked) OR (e.source_id, e.source_digest) IN (SELECT source_id, source_digest FROM sources))`,
    [tenantId, byContent]
  );
  if (rows.length === 0) return 0;
  const refs = rows.flatMap((row) => correctionRefsOf(row.experience_id, row.source_id, row.source_digest));
  await client.query("DELETE FROM ci_session_deltas WHERE tenant_id = $1 AND (prior_ref = ANY($2::text[]) OR target_ref = ANY($2::text[]))", [tenantId, refs]);
  await markExcludedRestricted(client, tenantId, rows);
  await client.query("DELETE FROM ci_experiences WHERE tenant_id = $1 AND experience_id = ANY($2::text[])", [tenantId, rows.map((row) => row.experience_id)]);
  return rows.length;
}
