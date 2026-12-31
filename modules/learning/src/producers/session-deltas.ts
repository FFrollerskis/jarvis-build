// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { CorrectionReceivedPayloadSchema, refFromScopedRef } from "@jarvis/contracts";
import { isLearningSpace } from "../classify.ts";
import { erasedSince } from "../erasure-cutoffs.ts";
import { scopeId } from "../features.ts";
import { deltaIdFor, keyDigest, sqlKeyDigest } from "../ids.ts";
import type { LearningClient } from "../types.ts";
import { done, type Candidate, type Processed, type ProducerContext } from "./candidate.ts";

/**
 * Korreksjoner i samme økt (`CorrectionReceived`, v2-hendelser): det Jarvis ble rettet på, som referanser og lukkede felt - aldri korreksjonsteksten. Ubetrodde hendelser ignoreres (utrygt innhold er data).
 * Ingen produsent sender hendelsen ennå; lesingen er klar når den finnes.
 */
interface Row {
  event_id: string;
  person_id: string | null;
  session_id: string | null;
  task_id: string | null;
  memory_space_id: string | null;
  trust_level: string;
  payload: unknown;
  recorded_at: string;
  recorded_ms: number;
}

const CANDIDATES_SQL = `
  SELECT e.event_id::text AS event_id, e.person_id, e.session_id, e.task_id, e.memory_space_id, e.trust_level, e.payload, e.recorded_at::text AS recorded_at,
         (extract(epoch FROM e.recorded_at) * 1000)::float8 AS recorded_ms
    FROM events e
    LEFT JOIN ci_capture_marks m ON m.tenant_id = e.tenant_id AND m.source_id = 'events' AND m.source_digest = ${sqlKeyDigest("e.event_id::text")}
   WHERE e.tenant_id = $1
     AND e.type = 'CorrectionReceived'
     AND e.envelope_version = 2
     AND e.recorded_at > now() - make_interval(days => $2)
     AND m.source_digest IS NULL
   ORDER BY e.recorded_at, e.event_id
   LIMIT $3`;

export async function sessionDeltaCandidates(client: LearningClient, ctx: ProducerContext): Promise<readonly Candidate[]> {
  const { rows } = await client.query<Row>(CANDIDATES_SQL, [ctx.tenantId, ctx.windows.events, ctx.batch]);
  return rows.map((row) => ({
    sourceId: "events" as const,
    sourceDigest: keyDigest(row.event_id),
    state: "logged",
    anchorAt: row.recorded_at,
    process: (c: LearningClient) => processRow(c, ctx, row)
  }));
}

async function processRow(client: LearningClient, ctx: ProducerContext, row: Row): Promise<Processed> {
  if (row.trust_level !== "trusted" && row.trust_level !== "internal") return done("excluded_untrusted");
  const space = row.memory_space_id;
  if (space === "health" || space === "guest") return done("excluded_restricted");
  if (!isLearningSpace(space)) return done("space_unknown");
  if (erasedSince(ctx.cutoffs, row.recorded_ms, [row.person_id], space)) return done("suppressed");

  const parsed = CorrectionReceivedPayloadSchema.safeParse(row.payload);
  if (!parsed.success) return done("invalid");
  const prior = refFromScopedRef(parsed.data.experience_ref);
  const target = parsed.data.target_ref === undefined ? null : refFromScopedRef(parsed.data.target_ref);
  if (prior === null || (parsed.data.target_ref !== undefined && target === null)) return done("invalid");
  // Eieren har glemt erfaringen korreksjonen peker på (gravstein fra `forgetExperience`): den skal heller ikke læres av gjennom korreksjonen.
  const forgotten = await client.query("SELECT 1 FROM ci_capture_marks WHERE tenant_id = $1 AND source_id = 'events' AND source_digest = $2 AND disposition = 'suppressed'", [ctx.tenantId, keyDigest(prior)]);
  if ((forgotten.rowCount ?? 0) > 0) return done("suppressed");

  const inserted = await client.query(
    `INSERT INTO ci_session_deltas (tenant_id, delta_id, memory_space_id, person_id, session_id, task_id, event_digest, correction_type, correction_scope, confirmation, prior_ref, target_ref, corrected_at, retain_until)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'correction', $8, $9, $10, $11, $12::timestamptz, $13::timestamptz + make_interval(days => $14))
     ON CONFLICT (tenant_id, event_digest) DO NOTHING`,
    [
      ctx.tenantId, deltaIdFor(ctx.tenantId, row.event_id), space, scopeId(row.person_id), scopeId(row.session_id), scopeId(row.task_id), keyDigest(row.event_id),
      parsed.data.correction_scope, parsed.data.confirmation, prior, target, parsed.data.corrected_at, row.recorded_at, ctx.windows.events
    ]
  );
  return (inserted.rowCount ?? 0) > 0 ? { disposition: "captured", write: "delta" } : done("captured");
}
