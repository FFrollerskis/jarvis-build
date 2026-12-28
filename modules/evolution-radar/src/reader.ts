import type pg from "pg";
import { RadarOpportunitySchema, type RadarCounts, type RadarOpportunity, type RadarOpportunityType, type RadarReader } from "@jarvis/contracts";
import { inTenant } from "./store.ts";

/**
 * LESE-PORTEN (eneste leseren utenom skrivelagets digest-oppslag): tellinger og åpne muligheter som KODER og TALL. Tittel, sammendrag og fakta fra kilder leses ALDRI her: radarinnhold skal aldri nå en prompt,
 * en modell eller en visning (L7). RLS FORCE gjelder, og hver spørring avgrenses i tillegg på tenant.
 */
export const RADAR_OPPORTUNITY_LIMIT = 100;

export function createRadarReader(pool: pg.Pool): RadarReader {
  return Object.freeze({
    async counts(tenantId: string): Promise<RadarCounts> {
      return inTenant(pool, tenantId, async (client) => {
        const items = (await client.query("SELECT count(*)::int AS items, count(*) FILTER (WHERE trust = 'quarantined')::int AS quarantined FROM evolution_radar_items WHERE tenant_id = $1", [tenantId])).rows[0] as { items: number; quarantined: number };
        const byType = (await client.query("SELECT opportunity_type, count(*)::int AS n FROM evolution_radar_opportunities WHERE tenant_id = $1 AND status = 'open' GROUP BY opportunity_type ORDER BY opportunity_type", [tenantId])).rows as Array<{ opportunity_type: RadarOpportunityType; n: number }>;
        return { items: items.items, quarantined: items.quarantined, open_by_type: Object.fromEntries(byType.map((r) => [r.opportunity_type, r.n])) };
      });
    },

    async openOpportunities(tenantId: string, limit: number): Promise<readonly RadarOpportunity[]> {
      const capped = Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 0), RADAR_OPPORTUNITY_LIMIT) : 0;
      return inTenant(pool, tenantId, async (client) => {
        const rows = (
          await client.query(
            `SELECT opportunity_id, tenant_id, item_id, opportunity_type, next_step, quality_gain::float8 AS quality_gain, cost_reduction::float8 AS cost_reduction, reliability_gain::float8 AS reliability_gain,
                    security_urgency::float8 AS security_urgency, business_value::float8 AS business_value, complexity::float8 AS complexity, reversibility::float8 AS reversibility, blast_radius::float8 AS blast_radius,
                    credential_or_external_dependency::float8 AS credential_or_external_dependency, evidence_quality::float8 AS evidence_quality, score::float8 AS score, primary_status, evidence_ready, class_hint, status, created_at
               FROM evolution_radar_opportunities WHERE tenant_id = $1 AND status = 'open' ORDER BY score DESC, created_at DESC, opportunity_id LIMIT $2`,
            [tenantId, capped]
          )
        ).rows as Array<Record<string, unknown>>;
        return rows.map((r) =>
          RadarOpportunitySchema.parse({
            opportunity_id: r["opportunity_id"],
            tenant_id: r["tenant_id"],
            item_id: r["item_id"],
            opportunity_type: r["opportunity_type"],
            next_step: r["next_step"],
            factors: {
              quality_gain: r["quality_gain"],
              cost_reduction: r["cost_reduction"],
              reliability_gain: r["reliability_gain"],
              security_urgency: r["security_urgency"],
              business_value: r["business_value"],
              complexity: r["complexity"],
              reversibility: r["reversibility"],
              blast_radius: r["blast_radius"],
              credential_or_external_dependency: r["credential_or_external_dependency"],
              evidence_quality: r["evidence_quality"]
            },
            score: r["score"],
            primary_status: r["primary_status"],
            evidence_ready: r["evidence_ready"],
            class_hint: r["class_hint"],
            status: r["status"],
            created_at: (r["created_at"] as Date).toISOString()
          })
        );
      });
    }
  });
}
