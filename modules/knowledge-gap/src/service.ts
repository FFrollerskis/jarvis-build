// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { randomUUID } from "node:crypto";
import type { DataSensitivity } from "@jarvis/contracts";
import { redactForLog, writeAudit } from "@jarvis/core";
import { DEFAULT_THRESHOLDS, detectGaps, type DetectorThresholds, type GapFact, type SkipReason } from "./detector.ts";
import { readGapErasureCutoffs, signalErasedSince } from "./erasure-cutoffs.ts";
import { NOOP_EXPERT_ROUTER, type ExpertRouteRequest, type ExpertRouterPort } from "./router-port.ts";
import { gatherSignals, type SignalLimits, type SignalPorts } from "./signals.ts";
import { expireRecoveredSourceGaps, insertGap, lockKnowledgeGaps, markGapRouted, withGapTransaction } from "./store.ts";
import { REF_FORMAT, type GapCandidate, type GapPool, type GapSpace } from "./types.ts";

/**
 * WP-JX7a: ÉN DETEKSJONSRUNDE. I én transaksjon (slettevern, rådgivningslås): les signalene, utelat dem som er slettet, kjør den rene detektoren og lagre kandidatene (ett savepunkt per rad, så en dårlig rad ikke
 * stopper resten). ETTER commit sendes NYE hull til Expert Router-porten: et svar markerer kun `routed` når ruteren har godtatt hullet og gitt en gyldig referanse. Runden utfører aldri noe, sender aldri noe til eieren
 * og gjør aldri modellkall eller nettkall (porten er no-op til HF4).
 */
export interface KnowledgeGapPorts extends SignalPorts {
  /** Sensitivitetsgulvet området gir (samme regel som modellgatewayen). */
  spaceSensitivity(space: GapSpace): DataSensitivity;
}

export interface DetectionDeps {
  readonly pool: GapPool;
  readonly tenantId: string;
  /** Eieren: signaler uten egen person tilskrives eieren. */
  readonly ownerPersonId: string;
  readonly now: () => number;
  readonly ports: KnowledgeGapPorts;
  readonly router?: ExpertRouterPort;
  readonly thresholds?: DetectorThresholds;
  readonly limits?: SignalLimits;
  readonly ttl_ms?: number;
  readonly log?: (line: string) => void;
}

export interface DetectionReport {
  readonly facts: number;
  readonly erased: number;
  readonly invalid: number;
  readonly truncated: number;
  readonly candidates: number;
  readonly inserted: number;
  readonly duplicates: number;
  readonly failed: number;
  /** Kildehull lukket fordi kilden er frisk igjen. */
  readonly recovered: number;
  readonly routed: number;
  readonly router_errors: number;
  readonly skipped: Readonly<Record<SkipReason, number>>;
}

const erasedFact = (cutoffs: Awaited<ReturnType<typeof readGapErasureCutoffs>>, fact: GapFact, ownerPersonId: string): boolean =>
  signalErasedSince(cutoffs, fact.at_ms, fact.person_id ?? ownerPersonId, fact.space, fact.session_id);

export async function runKnowledgeGapDetection(deps: DetectionDeps): Promise<DetectionReport> {
  const now = deps.now();
  const runSessionId = `kgsweep_${randomUUID()}`;
  const thresholds = deps.thresholds ?? DEFAULT_THRESHOLDS;
  const router = deps.router ?? NOOP_EXPERT_ROUTER;
  const log = deps.log ?? ((line: string): void => console.log(line));

  const stored = await withGapTransaction(deps.pool, deps.tenantId, async (client) => {
    await lockKnowledgeGaps(client, deps.tenantId);
    const cutoffs = await readGapErasureCutoffs(client, deps.tenantId);
    const gathered = await gatherSignals(client, deps.tenantId, { now_ms: now, thresholds, ports: deps.ports, ...(deps.limits ? { limits: deps.limits } : {}) });
    const facts = gathered.facts.filter((fact) => !erasedFact(cutoffs, fact, deps.ownerPersonId));
    const { candidates, skipped } = detectGaps(facts, { now_ms: now, run_session_id: runSessionId, default_person_id: deps.ownerPersonId, spaceSensitivity: deps.ports.spaceSensitivity.bind(deps.ports), thresholds });

    const inserted: GapCandidate[] = [];
    let duplicates = 0;
    let failed = 0;
    for (const candidate of candidates) {
      await client.query("SAVEPOINT knowledge_gap_row");
      try {
        const outcome = await insertGap(client, deps.tenantId, candidate, { now_ms: now, ...(deps.ttl_ms === undefined ? {} : { ttl_ms: deps.ttl_ms }) });
        if (outcome === "inserted") inserted.push(candidate);
        else duplicates += 1;
        await client.query("RELEASE SAVEPOINT knowledge_gap_row");
      } catch (err) {
        await client.query("ROLLBACK TO SAVEPOINT knowledge_gap_row");
        failed += 1;
        log(JSON.stringify({ msg: "knowledge_gap_insert_failed", gap_id: candidate.gap_id, source_kind: candidate.source_kind, error: redactForLog(err, 200) }));
      }
    }
    if (inserted.length > 0 || failed > 0) {
      await writeAudit(client, { tenant_id: deps.tenantId, person_id: "system", session_id: runSessionId }, {
        type: "knowledge_gap.detected",
        payload: { inserted: inserted.length, duplicates, failed, sources: inserted.map((c) => c.source_kind) }
      });
    }
    // Kilder som er friske igjen lukker hullene sine. Et avkortet tilstandssett sier ingenting om hvem som er frisk: da lukkes ingen.
    const recovered = gathered.sources_truncated ? 0 : await expireRecoveredSourceGaps(client, deps.tenantId, gathered.unhealthy_sources, now);
    if (recovered > 0) await writeAudit(client, { tenant_id: deps.tenantId, person_id: "system", session_id: runSessionId }, { type: "knowledge_gap.recovered", payload: { recovered } });
    if (gathered.truncated > 0) log(JSON.stringify({ msg: "knowledge_gap_signals_truncated", sources: gathered.truncated }));
    return { facts: gathered.facts.length, erased: gathered.facts.length - facts.length, invalid: gathered.invalid, truncated: gathered.truncated, candidates: candidates.length, inserted, duplicates, failed, recovered, skipped };
  });

  let routed = 0;
  let routerErrors = 0;
  for (const candidate of stored.inserted) {
    const request: ExpertRouteRequest = {
      gap_id: candidate.gap_id,
      tenant_id: deps.tenantId,
      memory_space_id: candidate.memory_space_id,
      person_id: candidate.person_id,
      trigger: candidate.trigger_kind,
      impact: candidate.impact,
      urgency: candidate.urgency,
      scope: candidate.scope,
      sensitivity: candidate.sensitivity,
      question: candidate.question,
      question_ref: candidate.question_ref
    };
    try {
      const result = await router.route(request);
      if (result.accepted === true && REF_FORMAT.test(result.ex_ref) && (await markGapRouted(deps.pool, deps.tenantId, candidate.gap_id, result.ex_ref, { now_ms: deps.now() }))) routed += 1;
    } catch (err) {
      routerErrors += 1;
      log(JSON.stringify({ msg: "knowledge_gap_route_failed", gap_id: candidate.gap_id, error: redactForLog(err, 200) }));
    }
  }

  return {
    facts: stored.facts,
    erased: stored.erased,
    invalid: stored.invalid,
    truncated: stored.truncated,
    candidates: stored.candidates,
    inserted: stored.inserted.length,
    duplicates: stored.duplicates,
    failed: stored.failed,
    recovered: stored.recovered,
    routed,
    router_errors: routerErrors,
    skipped: stored.skipped
  };
}
