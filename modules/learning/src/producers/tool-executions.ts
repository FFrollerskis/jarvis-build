// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { classifyTaskFamily } from "@jarvis/contracts";
import { combinedSensitivity, exclusionOf, learningSpace } from "../classify.ts";
import { erasedSince } from "../erasure-cutoffs.ts";
import { buildFeatures, identFeature, safeRef, scopeId } from "../features.ts";
import { experienceIdFor, keyDigest, sqlKeyDigest } from "../ids.ts";
import { toolOutcome } from "../outcome.ts";
import { jobMarkedRestrictedSql, jobMayStillBeMarkedSql } from "../restricted-jobs.ts";
import { updateOutcome, writeExperience } from "../store.ts";
import type { LearningClient } from "../types.ts";
import { done, type Candidate, type Processed, type ProducerContext } from "./candidate.ts";

/**
 * Verktøyutførelser (`tool_executions`, 180 d). Av utførelsen leses kun scope-, ref- og feature-kolonnene i kildekartet; før-/ettertilstand, begrunnelser, ekstern id og avklaringstekst leses ALDRI. Minneområdet finnes
 * ikke i ledgeren: det hentes fra jobbens kontrakt (utledet i flukt). Jobbens svar og feiltekst klassifiseres i flukt (`jobContentRestricted`) og lagres aldri. Kall uten jobb har ukjent område og fanges ikke (dokumentert PARTIAL). En fersk `reserved`-rad venter til den er avsluttet eller en time gammel,
 * og kall under en jobb som ennå kan få begrenset-merket venter til jobben er avsluttet (se `restricted-jobs.ts`).
 */
interface Row {
  idempotency_key: string;
  tool_id: string;
  action: string;
  status: string;
  executed_at: string;
  executed_ms: number;
  state: string;
  resolved: boolean;
  actor_person_id: string | null;
  actor_session_id: string | null;
  actor_kind: string | null;
  task_id: string | null;
  trace_id: string | null;
  contract: unknown;
  task_owner: string | null;
  task_created_ms: number | null;
  task_marked: boolean;
  /** Jobbens svar og feil, kun til `jobContentRestricted` i flukt; lagres aldri. */
  task_result: unknown;
  task_error: string | null;
}

const STATE = "t.status || '@' || extract(epoch FROM t.executed_at)::text";

const CANDIDATES_SQL = `
  SELECT t.idempotency_key, t.tool_id, t.action, t.status, t.executed_at::text AS executed_at, (extract(epoch FROM t.executed_at) * 1000)::float8 AS executed_ms, ${STATE} AS state,
         (t.resolved_at IS NOT NULL) AS resolved, t.actor_person_id, t.actor_session_id, t.actor_kind, t.task_id, t.trace_id,
         k.contract AS contract, k.owner_person_id AS task_owner, (extract(epoch FROM k.created_at) * 1000)::float8 AS task_created_ms, ${jobMarkedRestrictedSql("k")} AS task_marked,
         k.result AS task_result, k.last_error AS task_error
    FROM tool_executions t
    LEFT JOIN tasks k ON k.tenant_id = t.tenant_id AND k.task_id = t.task_id
    LEFT JOIN ci_capture_marks m ON m.tenant_id = t.tenant_id AND m.source_id = 'tool_executions' AND m.source_digest = ${sqlKeyDigest("t.idempotency_key")}
   WHERE t.tenant_id = $1
     AND t.executed_at > now() - make_interval(days => $2)
     AND (t.status <> 'reserved' OR t.executed_at < now() - interval '1 hour')
     AND (k.task_id IS NULL OR NOT ${jobMayStillBeMarkedSql("k")})
     AND (m.source_digest IS NULL OR (m.disposition <> 'suppressed' AND m.source_state <> ${STATE}))
   ORDER BY t.executed_at, t.idempotency_key
   LIMIT $3`;

export async function toolExecutionCandidates(client: LearningClient, ctx: ProducerContext): Promise<readonly Candidate[]> {
  const { rows } = await client.query<Row>(CANDIDATES_SQL, [ctx.tenantId, ctx.windows.tool_executions, ctx.batch]);
  return rows.map((row) => ({
    sourceId: "tool_executions" as const,
    sourceDigest: keyDigest(row.idempotency_key),
    state: row.state,
    anchorAt: row.executed_at,
    process: (c: LearningClient) => processRow(c, ctx, row)
  }));
}

async function processRow(client: LearningClient, ctx: ProducerContext, row: Row): Promise<Processed> {
  const digest = keyDigest(row.idempotency_key);
  const tool = ctx.ports.toolFacts(row.tool_id, row.action);
  const outcome = toolOutcome({ status: row.status, resolved: row.resolved }, tool);
  // En erfaring som finnes følger kildens utfall; rom, familie og trekk ble satt ved fangsten. (En re-arm er en ny utførelse som kan mangle jobbkoblingen.)
  const known = await updateOutcome(client, { tenantId: ctx.tenantId, sourceId: "tool_executions", sourceDigest: digest }, outcome, row.executed_at);
  if (known !== "missing") return { disposition: "captured", write: known };
  if (row.task_id === null || row.contract === null || row.contract === undefined) return done("space_unknown");
  const facts = ctx.ports.taskFacts(row.contract);
  if (facts.erased) return done("suppressed");
  if (row.task_marked || ctx.ports.jobContentRestricted({ result: row.task_result, last_error: row.task_error })) return done("excluded_restricted");
  const choice = learningSpace(facts.memory_spaces);
  if (choice.kind !== "space") return done(choice.kind === "restricted" ? "excluded_restricted" : "space_unknown");
  if (erasedSince(ctx.cutoffs, row.task_created_ms ?? row.executed_ms, [row.actor_person_id, row.task_owner], choice.space)) return done("suppressed");

  const sensitivity = combinedSensitivity([tool?.data_sensitivity, facts.data_sensitivity, ctx.ports.spaceSensitivity(choice.space)]);
  const decision = classifyTaskFamily({
    source: "tool_execution",
    action_class: tool?.action_class,
    tool_name: row.tool_id,
    action: row.action,
    memory_space: choice.space,
    data_sensitivity: sensitivity
  });
  const excluded = exclusionOf(decision);
  if (excluded !== null) return done(excluded);

  const write = await writeExperience(client, {
    tenantId: ctx.tenantId,
    experienceId: experienceIdFor(ctx.tenantId, "tool_executions", row.idempotency_key),
    space: choice.space,
    personId: scopeId(row.actor_person_id) ?? scopeId(row.task_owner),
    taskId: scopeId(row.task_id),
    sessionId: scopeId(row.actor_session_id),
    sourceId: "tool_executions",
    sourceDigest: digest,
    // Idempotensnøkkelen kan være satt av en kaller: kun digesten lagres.
    sourceRef: digest,
    situationDigest: null,
    traceRef: safeRef(row.trace_id) ?? null,
    experienceType: "tool_outcome",
    taskFamily: decision.task_family,
    familyReason: decision.reason,
    riskCeiling: decision.risk_ceiling,
    dataSensitivity: sensitivity ?? null,
    learningBlocks: decision.learning_blocks,
    missingFacts: decision.missing_facts,
    // Kun trekk som er faste for raden: status og eierens avklaring endres senere i kilden og ville stått som foreldede motsigelser av utfallet.
    features: buildFeatures({
      tool_id: identFeature(row.tool_id),
      action: identFeature(row.action),
      action_class: tool?.action_class,
      effect: tool?.effect,
      actor_kind: identFeature(row.actor_kind)
    }),
    outcome,
    outcomeObservedAt: row.executed_at,
    occurredAt: row.executed_at,
    observedAt: row.executed_at,
    retentionDays: ctx.windows.tool_executions
  });
  return { disposition: "captured", write };
}
