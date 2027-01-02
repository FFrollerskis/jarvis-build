// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { classifyTaskFamily } from "@jarvis/contracts";
import { combinedSensitivity, exclusionOf, learningSpace } from "../classify.ts";
import { erasedSince } from "../erasure-cutoffs.ts";
import { buildFeatures, identFeature, safeRef, scopeId } from "../features.ts";
import { experienceIdFor, keyDigest, sqlKeyDigest } from "../ids.ts";
import { taskOutcome } from "../outcome.ts";
import { jobMarkedRestrictedSql } from "../restricted-jobs.ts";
import { writeExperience } from "../store.ts";
import type { LearningClient } from "../types.ts";
import { done, type Candidate, type Processed, type ProducerContext } from "./candidate.ts";

/**
 * Avsluttede jobber (`tasks`). Agentprofilen, områdene og sensitiviteten utledes av kontrakten i flukt (porten `taskFacts`), og svaret og feilteksten klassifiseres i flukt (`jobContentRestricted`); mål, kontrakt,
 * resultat, sjekkpunkt og feiltekst lagres aldri. En jobb som melder «ferdig» har ikke bevist noe (UNKNOWN). En tømt (slettet) kontrakt gir aldri en erfaring.
 */
interface Row {
  task_id: string;
  owner_person_id: string;
  status: string;
  contract: unknown;
  cancel_requested: boolean;
  finished_at: string;
  created_ms: number;
  state: string;
  marked: boolean;
  /** Kun til `jobContentRestricted` i flukt; lagres aldri. */
  result: unknown;
  last_error: string | null;
}

const STATE = "k.status || '@' || coalesce(extract(epoch FROM k.finished_at)::text, '0')";

const CANDIDATES_SQL = `
  SELECT k.task_id, k.owner_person_id, k.status, k.contract, k.cancel_requested, coalesce(k.finished_at, k.created_at)::text AS finished_at,
         (extract(epoch FROM k.created_at) * 1000)::float8 AS created_ms, ${STATE} AS state, ${jobMarkedRestrictedSql("k")} AS marked, k.result, k.last_error
    FROM tasks k
    LEFT JOIN ci_capture_marks m ON m.tenant_id = k.tenant_id AND m.source_id = 'tasks' AND m.source_digest = ${sqlKeyDigest("k.task_id")}
   WHERE k.tenant_id = $1
     AND k.status IN ('completed', 'failed', 'cancelled')
     AND coalesce(k.finished_at, k.created_at) > now() - make_interval(days => $2)
     AND (m.source_digest IS NULL OR (m.disposition <> 'suppressed' AND m.source_state <> ${STATE}))
   ORDER BY coalesce(k.finished_at, k.created_at), k.task_id
   LIMIT $3`;

export async function taskCandidates(client: LearningClient, ctx: ProducerContext): Promise<readonly Candidate[]> {
  const { rows } = await client.query<Row>(CANDIDATES_SQL, [ctx.tenantId, ctx.windows.tasks, ctx.batch]);
  return rows.map((row) => ({
    sourceId: "tasks" as const,
    sourceDigest: keyDigest(row.task_id),
    state: row.state,
    anchorAt: row.finished_at,
    process: (c: LearningClient) => processRow(c, ctx, row)
  }));
}

async function processRow(client: LearningClient, ctx: ProducerContext, row: Row): Promise<Processed> {
  const facts = ctx.ports.taskFacts(row.contract);
  if (facts.erased) return done("suppressed");
  if (row.marked || ctx.ports.jobContentRestricted(row)) return done("excluded_restricted");
  const choice = learningSpace(facts.memory_spaces);
  if (choice.kind !== "space") return done(choice.kind === "restricted" ? "excluded_restricted" : "space_unknown");
  if (erasedSince(ctx.cutoffs, row.created_ms, [row.owner_person_id], choice.space)) return done("suppressed");

  const sensitivity = combinedSensitivity([facts.data_sensitivity, ctx.ports.spaceSensitivity(choice.space)]);
  const decision = classifyTaskFamily({ source: "agent_task", agent_profile: facts.agent_profile, memory_space: choice.space, data_sensitivity: sensitivity });
  const excluded = exclusionOf(decision);
  if (excluded !== null) return done(excluded);
  const outcome = taskOutcome(row.status);
  if (outcome === undefined) return done("invalid");

  const digest = keyDigest(row.task_id);
  const write = await writeExperience(client, {
    tenantId: ctx.tenantId,
    experienceId: experienceIdFor(ctx.tenantId, "tasks", row.task_id),
    space: choice.space,
    personId: scopeId(row.owner_person_id),
    taskId: scopeId(row.task_id),
    sessionId: null,
    sourceId: "tasks",
    sourceDigest: digest,
    sourceRef: safeRef(row.task_id) ?? digest,
    situationDigest: null,
    traceRef: null,
    experienceType: "task_outcome",
    taskFamily: decision.task_family,
    familyReason: decision.reason,
    riskCeiling: decision.risk_ceiling,
    dataSensitivity: sensitivity ?? null,
    learningBlocks: decision.learning_blocks,
    missingFacts: decision.missing_facts,
    // Kun trekk som er faste for en avsluttet jobb: antall forsøk og status kan endres hvis jobben kjøres på nytt, mens trekkene står fra første fangst.
    features: buildFeatures({
      profile: identFeature(facts.agent_profile),
      cancel_requested: row.cancel_requested === true
    }),
    outcome,
    outcomeObservedAt: row.finished_at,
    occurredAt: row.finished_at,
    observedAt: row.finished_at,
    retentionDays: ctx.windows.tasks
  });
  return { disposition: "captured", write };
}
