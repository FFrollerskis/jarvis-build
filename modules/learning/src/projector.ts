// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { withTenantTransaction } from "@jarvis/core";
import { lockExperienceLedger, setLearningSpaces } from "./db.ts";
import { readErasureCutoffs } from "./erasure-cutoffs.ts";
import { detectMissedOpportunities } from "./missed.ts";
import { sessionDeltaCandidates } from "./producers/session-deltas.ts";
import { situationSignalCandidates } from "./producers/situation-signals.ts";
import { taskCandidates } from "./producers/tasks.ts";
import { toolExecutionCandidates } from "./producers/tool-executions.ts";
import type { Candidate, Processed, Producer, ProducerContext } from "./producers/candidate.ts";
import { withdrawRestrictedJobs, type ContentVerdicts } from "./restricted-jobs.ts";
import { setMark } from "./store.ts";
import { emptyReport, type ExperiencePorts, type LearningClient, type LearningPool, type ProjectionReport, type RetentionWindows } from "./types.ts";

/**
 * Prosjektoren: én transaksjon per runde og tenant. Rekkefølge: slettevernet (delt lås) -> læringsområdene (RLS) -> prosjektorlåsen (aldri to samtidige runder) -> tilbaketrekking av erfaringer fra jobber med
 * begrenset-merke -> slettegrensene -> produsentene, hver rad i sitt eget savepoint -> unnlatelser -> revisjon (kun tellere). Idempotent: en avbrutt runde rulles tilbake og gjentas uten duplikater. En rad med
 * datafeil (SQLSTATE 22/23) merkes `invalid` og vurderes ikke på nytt; alle andre feil prøves igjen neste runde (aldri et stille datatap på grunn av en forbigående eller systematisk feil).
 */
export const DEFAULT_BATCH = 200;
const PRODUCERS: readonly Producer[] = Object.freeze([toolExecutionCandidates, taskCandidates, situationSignalCandidates, sessionDeltaCandidates]);

export interface ProjectorDeps {
  pool: LearningPool;
  tenantId: string;
  ports: ExperiencePorts;
  windows: RetentionWindows;
  batch?: number;
  /** Husker innholdsvurderingene mellom rundene; utelatt klassifiseres alt på nytt. */
  contentVerdicts?: ContentVerdicts;
}

export async function runExperienceProjection(deps: ProjectorDeps): Promise<ProjectionReport> {
  const batch = deps.batch ?? DEFAULT_BATCH;
  return withTenantTransaction(deps.pool, deps.tenantId, async (client) => {
    await deps.ports.fence(client, deps.tenantId);
    await setLearningSpaces(client);
    await lockExperienceLedger(client, deps.tenantId);
    const report = emptyReport();
    report.withdrawn = await withdrawRestrictedJobs(client, deps.tenantId, deps.ports, deps.contentVerdicts ?? new Map());
    const ctx: ProducerContext = { tenantId: deps.tenantId, ports: deps.ports, windows: deps.windows, batch, cutoffs: await readErasureCutoffs(client, deps.tenantId) };
    for (const producer of PRODUCERS) {
      for (const candidate of await producer(client, ctx)) await processCandidate(client, deps.tenantId, candidate, report);
    }
    report.missed = await detectMissedOpportunities(client, deps.tenantId, batch);
    if (Object.values(report).some((n) => n > 0)) await deps.ports.audit(client, deps.tenantId, { type: "ci.projection", counts: { ...report } });
    return report;
  });
}

async function processCandidate(client: LearningClient, tenantId: string, candidate: Candidate, report: ProjectionReport): Promise<void> {
  const mark = { sourceId: candidate.sourceId, sourceDigest: candidate.sourceDigest, state: candidate.state, anchorAt: candidate.anchorAt };
  await client.query("SAVEPOINT ci_row");
  let processed: Processed;
  try {
    processed = await candidate.process(client);
    await setMark(client, tenantId, { ...mark, disposition: processed.disposition });
    await client.query("RELEASE SAVEPOINT ci_row");
  } catch (err) {
    await client.query("ROLLBACK TO SAVEPOINT ci_row");
    await client.query("RELEASE SAVEPOINT ci_row");
    if (!isDataError(err)) {
      report.failed += 1;
      return;
    }
    await setMark(client, tenantId, { ...mark, disposition: "invalid" });
    report.invalid += 1;
    return;
  }
  tally(report, processed);
}

function isDataError(err: unknown): boolean {
  const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^2[23][0-9A-Z]{3}$/.test(code);
}

function tally(report: ProjectionReport, processed: Processed): void {
  if (processed.write === "inserted") report.captured += 1;
  else if (processed.write === "upgraded") report.upgraded += 1;
  else if (processed.write === "delta") report.deltas += 1;
  if (processed.disposition === "excluded_restricted") report.excluded_restricted += 1;
  else if (processed.disposition === "excluded_untrusted") report.excluded_untrusted += 1;
  else if (processed.disposition === "space_unknown") report.space_unknown += 1;
  else if (processed.disposition === "invalid") report.invalid += 1;
  else if (processed.disposition === "suppressed") report.suppressed += 1;
}
