// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { CorrectionReceivedPayloadSchema } from "@jarvis/contracts";
import { isLearningSpace } from "../classify.ts";
import { erasedSince } from "../erasure-cutoffs.ts";
import { scopeId } from "../features.ts";
import { CORRECTION_EVENT_TYPE, correctionBlockMark, deltaIdFor, isExperienceId, keyDigest, outcomeRef, ownerCorrectionOf, sqlKeyDigest, storedCorrectionRef } from "../ids.ts";
import type { LearningClient } from "../types.ts";
import { done, type Candidate, type Processed, type ProducerContext } from "./candidate.ts";

/**
 * Korreksjoner i samme økt (`CorrectionReceived`, v2-hendelser): det Jarvis ble rettet på, som referanser og lukkede felt - aldri korreksjonsteksten. Ubetrodde hendelser ignoreres (utrygt innhold er data).
 * Referansene lagres som erfarings-id eller digest (aldri en rå kildenøkkel), og «glem» gjelder begge. Produsenten i drift er eierrettelsen «dette stemmer ikke» (WP-CI1b, `apps/api/src/experience-correction.ts`).
 *
 * To vilkår for senere konsumenter av `ci_session_deltas` (eieren kan rette et ANNET medlems erfaring): deltaets `person_id` er RETTEREN, ikke eieren av erfaringen (den utledes av erfaringen `prior_ref` peker på),
 * og medlemsinnsynet avgjøres før rettelser får påvirke gjenbruk.
 */
interface Row {
  event_id: string;
  source: string;
  idempotency_key: string;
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
  SELECT e.event_id::text AS event_id, e.source, e.idempotency_key, e.person_id, e.session_id, e.task_id, e.memory_space_id, e.trust_level, e.payload, e.recorded_at::text AS recorded_at,
         (extract(epoch FROM e.recorded_at) * 1000)::float8 AS recorded_ms
    FROM events e
    LEFT JOIN ci_capture_marks m ON m.tenant_id = e.tenant_id AND m.source_id = 'events' AND m.source_digest = ${sqlKeyDigest("e.event_id::text")}
   WHERE e.tenant_id = $1
     AND e.type = $4
     AND e.envelope_version = 2
     AND e.recorded_at > now() - make_interval(days => $2)
     AND m.source_digest IS NULL
   ORDER BY e.recorded_at, e.event_id
   LIMIT $3`;

export async function sessionDeltaCandidates(client: LearningClient, ctx: ProducerContext): Promise<readonly Candidate[]> {
  const { rows } = await client.query<Row>(CANDIDATES_SQL, [ctx.tenantId, ctx.windows.events, ctx.batch, CORRECTION_EVENT_TYPE]);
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
  const { experience_ref: prior, target_ref: target } = parsed.data;
  // Eieren har glemt det korreksjonen peker på (gravstein eller kildens sperremerke): den skal heller ikke læres av gjennom korreksjonen. Begge referansene sjekkes.
  const blocks = [prior, ...(target === undefined ? [] : [target])].map(correctionBlockMark).filter((mark) => mark !== undefined);
  if (blocks.length > 0) {
    const forgotten = await client.query(
      "SELECT 1 FROM ci_capture_marks WHERE tenant_id = $1 AND disposition = 'suppressed' AND (source_id, source_digest) IN (SELECT * FROM unnest($2::text[], $3::text[])) LIMIT 1",
      [ctx.tenantId, blocks.map((mark) => mark.sourceId), blocks.map((mark) => mark.sourceDigest)]
    );
    if ((forgotten.rowCount ?? 0) > 0) return done("suppressed");
  }
  // En erfarings-id som ikke (lenger) finnes (slettet eller ryddet bort mellom rettelsen og denne runden) skal heller ikke læres av: hendelsens person er den som RETTET, ikke nødvendigvis den slettede.
  // Referanser til kilder (verktøykall, jobb) og til økter/meldinger har ingen slik rad å slå opp, og går videre som før.
  const experienceIds = [...new Set([prior, ...(target === undefined ? [] : [target])].filter((ref) => ref.kind === "experience" && isExperienceId(ref.id)).map((ref) => ref.id))];
  const sources = blocks.filter((mark) => mark.sourceId !== "events");
  // Deltaet lever aldri lenger enn erfaringene det peker på (med id eller kildens referanse): etter oppryddingen finner ingen sletting det igjen gjennom dem.
  const pointed = await client.query<{ present: number; cap: string | null }>(
    `SELECT count(*) FILTER (WHERE experience_id = ANY($2::text[]))::int AS present, min(retain_until)::text AS cap FROM ci_experiences
      WHERE tenant_id = $1 AND (experience_id = ANY($2::text[]) OR (source_id, source_digest) IN (SELECT * FROM unnest($3::text[], $4::text[])))`,
    [ctx.tenantId, experienceIds, sources.map((mark) => mark.sourceId), sources.map((mark) => mark.sourceDigest)]
  );
  if (pointed.rows[0]!.present < experienceIds.length) return done("suppressed");
  // Eierens hendelser bærer i nøkkelen hvilket utfall de gjaldt; deltaet husker det, så rettelsen aldri flyttes over på et senere utfall.
  const owner = ownerCorrectionOf(row.source, row.idempotency_key);
  const ownerTarget = owner !== undefined && target === undefined && prior.kind === "experience" && prior.id === owner.experienceId ? outcomeRef(owner.version) : undefined;

  const inserted = await client.query(
    `INSERT INTO ci_session_deltas (tenant_id, delta_id, memory_space_id, person_id, session_id, task_id, event_digest, correction_type, correction_scope, confirmation, prior_ref, target_ref, corrected_at, retain_until)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'correction', $8, $9, $10, $11, $12::timestamptz, LEAST($13::timestamptz + make_interval(days => $14), $15::timestamptz))
     ON CONFLICT (tenant_id, event_digest) DO NOTHING`,
    [
      ctx.tenantId, deltaIdFor(ctx.tenantId, row.event_id), space, scopeId(row.person_id), scopeId(row.session_id), scopeId(row.task_id), keyDigest(row.event_id),
      parsed.data.correction_scope, parsed.data.confirmation, storedCorrectionRef(prior), ownerTarget ?? (target === undefined ? null : storedCorrectionRef(target)), parsed.data.corrected_at, row.recorded_at, ctx.windows.events,
      pointed.rows[0]!.cap
    ]
  );
  return (inserted.rowCount ?? 0) > 0 ? { disposition: "captured", write: "delta" } : done("captured");
}
