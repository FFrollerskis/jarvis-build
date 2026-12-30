// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { opportunityIdFor } from "./ids.ts";
import type { LearningClient } from "./types.ts";

/**
 * Unnlatelser: motoren lot være (ignorer/husk), og SAMME situasjon eskalerte innen sju dager. Beslutningsfeltene kommer fra erfaringen fra da det ble bestemt (det som var kjent da); det senere står i egne
 * `later_*`-felt og skrives aldri inn i fortiden. Kun FANGEDE erfaringer brukes som senere bevis, så utelatte, undertrykte og glemte signaler aldri teller. Databasen håndhever grensen (migrasjon 255).
 */
export const HINDSIGHT_WINDOW_DAYS = 7;

interface Row {
  experience_id: string;
  memory_space_id: string;
  person_id: string | null;
  situation_digest: string;
  observed_at: string;
  retain_until: string;
  stage: string;
  priority: string;
  notified: boolean;
  later_digest: string;
  later_stage: string;
  later_priority: string;
  later_observed_at: string;
}

const CANDIDATES_SQL = `
  SELECT DISTINCT ON (e.experience_id)
         e.experience_id, e.memory_space_id, e.person_id, e.situation_digest, e.observed_at::text AS observed_at, e.retain_until::text AS retain_until,
         e.features ->> 'stage' AS stage, e.features ->> 'priority' AS priority, (e.features ->> 'notified')::boolean AS notified,
         l.source_digest AS later_digest, l.features ->> 'stage' AS later_stage, l.features ->> 'priority' AS later_priority, l.observed_at::text AS later_observed_at
    FROM ci_experiences e
    JOIN ci_experiences l
      ON l.tenant_id = e.tenant_id AND l.memory_space_id = e.memory_space_id AND l.source_id = 'situation_signal_log' AND l.situation_digest = e.situation_digest
     AND l.observed_at > e.observed_at AND l.observed_at <= e.observed_at + make_interval(days => $2)
     AND (l.features ->> 'stage' IN ('act', 'act_notify', 'escalate') OR l.features ->> 'priority' = 'high')
   WHERE e.tenant_id = $1 AND e.source_id = 'situation_signal_log' AND e.features ->> 'stage' IN ('ignore', 'remember')
     AND NOT EXISTS (SELECT 1 FROM ci_missed_opportunities o WHERE o.tenant_id = e.tenant_id AND o.experience_id = e.experience_id)
   ORDER BY e.experience_id, l.observed_at, l.experience_id
   LIMIT $3`;

export async function detectMissedOpportunities(client: LearningClient, tenantId: string, batch: number): Promise<number> {
  const { rows } = await client.query<Row>(CANDIDATES_SQL, [tenantId, HINDSIGHT_WINDOW_DAYS, batch]);
  let added = 0;
  for (const row of rows) {
    const severity = row.later_priority === "high" || row.later_stage === "escalate" ? "high" : "normal";
    const inserted = await client.query(
      `INSERT INTO ci_missed_opportunities (tenant_id, opportunity_id, memory_space_id, experience_id, person_id, situation_digest, hindsight_boundary, decision_stage, decision_priority, decision_notified,
                                            why_no_action, later_signal_digest, later_stage, later_priority, later_observed_at, severity, retain_until)
       VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8, $9, $10, $11, $12, $13, $14, $15::timestamptz, $16, $17::timestamptz)
       ON CONFLICT (tenant_id, experience_id) DO NOTHING`,
      [
        tenantId, opportunityIdFor(tenantId, row.experience_id), row.memory_space_id, row.experience_id, row.person_id, row.situation_digest, row.observed_at, row.stage, row.priority, row.notified,
        `engine_stage_${row.stage}`, row.later_digest, row.later_stage, row.later_priority, row.later_observed_at, severity, row.retain_until
      ]
    );
    added += inserted.rowCount ?? 0;
  }
  return added;
}
