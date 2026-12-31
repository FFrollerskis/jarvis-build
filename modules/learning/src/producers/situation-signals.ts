// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { classifyTaskFamily } from "@jarvis/contracts";
import { combinedSensitivity, exclusionOf, isLearningSpace } from "../classify.ts";
import { erasedSince } from "../erasure-cutoffs.ts";
import { buildFeatures, identFeature, safeRef, scopeId } from "../features.ts";
import { experienceIdFor, keyDigest, sqlKeyDigest } from "../ids.ts";
import { SITUATION_OUTCOME } from "../outcome.ts";
import { writeExperience } from "../store.ts";
import type { LearningClient } from "../types.ts";
import { done, type Candidate, type Processed, type ProducerContext } from "./candidate.ts";

/**
 * Situasjonsloggen (`situation_signal_log`, 30 d): vurderinger uten handling. Radene er uforanderlige, så tilstanden er fast. `facts`, `source_ref` og `detection_key` leses ALDRI. Helse- og gjesterom er
 * usynlige allerede i RLS (området settes til læringsområdene). `observed_at` er når signalet ble KJENT (`recorded_at`): grensen unnlatelser vurderes mot.
 */
interface Row {
  signal_id: string;
  memory_space_id: string;
  person_id: string;
  task_id: string | null;
  session_id: string | null;
  situation_id: string;
  source: string;
  event_type: string;
  domain: string;
  outcome: string;
  stage_after: string;
  priority: string;
  notified: boolean;
  occurred_at: string;
  recorded_at: string;
  recorded_ms: number;
}

const CANDIDATES_SQL = `
  SELECT s.signal_id, s.memory_space_id, s.person_id, s.task_id, s.session_id, s.situation_id, s.source, s.event_type, s.domain, s.outcome, s.stage_after, s.priority, s.notified,
         s.occurred_at::text AS occurred_at, s.recorded_at::text AS recorded_at, (extract(epoch FROM s.recorded_at) * 1000)::float8 AS recorded_ms
    FROM situation_signal_log s
    LEFT JOIN ci_capture_marks m ON m.tenant_id = s.tenant_id AND m.source_id = 'situation_signal_log' AND m.source_digest = ${sqlKeyDigest("s.signal_id")}
   WHERE s.tenant_id = $1
     AND s.recorded_at > now() - make_interval(days => $2)
     AND m.source_digest IS NULL
   ORDER BY s.recorded_at, s.signal_id
   LIMIT $3`;

export async function situationSignalCandidates(client: LearningClient, ctx: ProducerContext): Promise<readonly Candidate[]> {
  const { rows } = await client.query<Row>(CANDIDATES_SQL, [ctx.tenantId, ctx.windows.situation_signal_log, ctx.batch]);
  return rows.map((row) => ({
    sourceId: "situation_signal_log" as const,
    sourceDigest: keyDigest(row.signal_id),
    state: "logged",
    anchorAt: row.recorded_at,
    process: (c: LearningClient) => processRow(c, ctx, row)
  }));
}

async function processRow(client: LearningClient, ctx: ProducerContext, row: Row): Promise<Processed> {
  const space = row.memory_space_id;
  if (!isLearningSpace(space)) return done("excluded_restricted");
  if (erasedSince(ctx.cutoffs, row.recorded_ms, [row.person_id], space)) return done("suppressed");
  const facts = ctx.ports.signalFacts({ source: row.source, event_type: row.event_type, domain: row.domain, memory_space: space });
  if (facts.restricted) return done("excluded_restricted");

  const sensitivity = combinedSensitivity([facts.data_sensitivity, ctx.ports.spaceSensitivity(space)]);
  const decision = classifyTaskFamily({ source: "situation_assessment", situation_stage: row.stage_after, memory_space: space, data_sensitivity: sensitivity });
  const excluded = exclusionOf(decision);
  if (excluded !== null) return done(excluded);

  const digest = keyDigest(row.signal_id);
  const write = await writeExperience(client, {
    tenantId: ctx.tenantId,
    experienceId: experienceIdFor(ctx.tenantId, "situation_signal_log", row.signal_id),
    space,
    personId: scopeId(row.person_id),
    taskId: scopeId(row.task_id),
    sessionId: scopeId(row.session_id),
    sourceId: "situation_signal_log",
    sourceDigest: digest,
    sourceRef: safeRef(row.signal_id) ?? digest,
    situationDigest: keyDigest(row.situation_id),
    traceRef: null,
    experienceType: "situation_observed",
    taskFamily: decision.task_family,
    familyReason: decision.reason,
    riskCeiling: decision.risk_ceiling,
    dataSensitivity: sensitivity ?? null,
    learningBlocks: decision.learning_blocks,
    missingFacts: decision.missing_facts,
    features: buildFeatures({
      signal_source: identFeature(row.source),
      event_type: identFeature(row.event_type),
      domain: identFeature(row.domain),
      stage: identFeature(row.stage_after),
      priority: identFeature(row.priority),
      notified: row.notified === true,
      signal_outcome: identFeature(row.outcome)
    }),
    outcome: SITUATION_OUTCOME,
    outcomeObservedAt: row.recorded_at,
    occurredAt: row.occurred_at,
    observedAt: row.recorded_at,
    retentionDays: ctx.windows.situation_signal_log
  });
  return { disposition: "captured", write };
}
