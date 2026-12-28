import { FAULT_SIGNATURE_VERSION, type MemorySpace } from "@jarvis/contracts";
import { enterErasureFence, writeAudit } from "@jarvis/core";
import { findSuspectDeploymentIn } from "@jarvis/incidents";
import { withMemoryTransaction } from "@jarvis/memory";
import type pg from "pg";
import { dependsOn, deployedAfter, recurredAs, repairedBy, retryOf, type EdgeDraft } from "./edges.ts";
import { deriveFaultFeatures } from "./fingerprint.ts";
import { findPreviousResolved, insertEdge, insertMatch, listUnlinkedRepairs, listUnlinkedRetries, listUnmatchedIncidents, loadSnapshot, upsertFingerprint, type CandidateIncident, type ProjectionScope } from "./store.ts";

/**
 * WP-DX3a (HF6 DX-3): PROSJEKTOREN. En intern, deterministisk jobb uten ekstern virkning: den leser hendelser som allerede finnes, gir hver av dem et avtrykk (eller sier ærlig at trekkene er
 * for få), lenker dem til det Jarvis allerede har registrert, og skriver kun de tre diagnosetabellene og revisjonsspor med id-er. Ingen modell, ingen ToolGateway-handling, ingen hendelse åpnes
 * eller endres, og ingenting merkes VERIFIED. Kjører i ÉN transaksjon: erasure-vernet tas først, så en rådgivende lås per tenant (samtidige kjøringer serialiseres), og hver hendelse har sitt
 * eget savepoint så én feil ikke velter bunken.
 */
export interface DiagnosticProjectionInput {
  tenantId: string;
  spaceId: MemorySpace;
  /** Høyeste antall hendelser (og etterlenkede kanter) pr. kjøring. */
  limit: number;
}

export interface DiagnosticProjectionResult {
  examined: number;
  matched: number;
  insufficient: number;
  edges: number;
  failed: number;
}

const MAX_LIMIT = 500;

export async function runDiagnosticProjection(deps: { pool: pg.Pool; log?: (line: string) => void }, input: DiagnosticProjectionInput): Promise<DiagnosticProjectionResult> {
  const log = deps.log ?? ((line: string): void => console.error(line));
  const limit = Math.min(Math.max(Math.trunc(input.limit), 1), MAX_LIMIT);
  const scope: ProjectionScope = { tenantId: input.tenantId, spaceId: input.spaceId };
  const result: DiagnosticProjectionResult = { examined: 0, matched: 0, insufficient: 0, edges: 0, failed: 0 };

  await withMemoryTransaction(
    deps.pool,
    input.tenantId,
    [input.spaceId],
    async (client) => {
      // FØRSTE setning: erasure-vernet (en sletting kommer enten helt før eller helt etter denne kjøringen, aldri midt i).
      await enterErasureFence(client, input.tenantId);
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`jarvis_diagnostic_projection:${input.tenantId}`]);
      const candidates = await listUnmatchedIncidents(client, scope, FAULT_SIGNATURE_VERSION, limit);
      for (const incident of candidates) {
        result.examined += 1;
        await client.query("SAVEPOINT dx_incident");
        try {
          const done = await projectIncident(client, scope, incident);
          await client.query("RELEASE SAVEPOINT dx_incident");
          if (done === null) continue;
          result[done.outcome] += 1;
          result.edges += done.edges;
        } catch (err) {
          await client.query("ROLLBACK TO SAVEPOINT dx_incident");
          await client.query("RELEASE SAVEPOINT dx_incident");
          result.failed += 1;
          log(JSON.stringify({ msg: "diagnostic_projection_failed", incident_id: incident.incident_id, error: err instanceof Error ? err.name : "non_error" }));
        }
      }
      result.edges += await linkLaterRows(client, scope, limit);
    },
    { isolation: "read committed" }
  );
  return result;
}

/** `null` = en annen kjøring rakk hendelsen først (alt denne kjøringen skrev for den rulles tilbake). */
async function projectIncident(client: pg.PoolClient, scope: ProjectionScope, incident: CandidateIncident): Promise<{ outcome: "matched" | "insufficient"; edges: number } | null> {
  const loaded = await loadSnapshot(client, scope, incident);
  const derived = deriveFaultFeatures(loaded.snapshot);
  const fingerprintId = derived.outcome === "matched" ? await upsertFingerprint(client, scope, FAULT_SIGNATURE_VERSION, derived.signature, derived.features) : null;
  const fresh = await insertMatch(client, scope, { incidentId: incident.incident_id, version: FAULT_SIGNATURE_VERSION, outcome: derived.outcome, fingerprintId });
  if (!fresh) {
    // Tellerøkningen må ikke stå igjen uten treffraden.
    await client.query("ROLLBACK TO SAVEPOINT dx_incident");
    return null;
  }

  const drafts: Array<EdgeDraft | null> = [];
  if (derived.outcome === "matched" && fingerprintId !== null) {
    drafts.push(dependsOn(incident.incident_id, derived.features.dependency));
    const previous = await findPreviousResolved(client, scope, fingerprintId, incident.incident_id);
    if (previous !== null) drafts.push(recurredAs(previous, incident.incident_id));
  }
  if (loaded.deploymentRepo !== null && loaded.earliestObservedAt !== null) {
    const suspect = await findSuspectDeploymentIn(client, scope.tenantId, loaded.deploymentRepo, loaded.earliestObservedAt);
    drafts.push(deployedAfter(incident.incident_id, suspect?.deployment_id ?? null));
  }
  let edges = 0;
  for (const draft of drafts) if (draft !== null && (await insertEdge(client, scope, draft))) edges += 1;

  await writeAudit(
    client,
    { tenant_id: scope.tenantId, person_id: "system" },
    {
      type: derived.outcome === "matched" ? "diagnostic.fingerprint_matched" : "diagnostic.fingerprint_insufficient",
      payload: { incident_id: incident.incident_id, fingerprint_id: fingerprintId, signature_version: FAULT_SIGNATURE_VERSION, edges },
      ...(incident.correlation_id !== null ? { trace_id: incident.correlation_id } : {})
    }
  );
  return { outcome: derived.outcome === "matched" ? "matched" : "insufficient", edges };
}

async function linkLaterRows(client: pg.PoolClient, scope: ProjectionScope, limit: number): Promise<number> {
  const drafts: Array<EdgeDraft | null> = [];
  for (const row of await listUnlinkedRepairs(client, scope, FAULT_SIGNATURE_VERSION, limit)) drafts.push(repairedBy(row.incident_id, row.task_id));
  for (const row of await listUnlinkedRetries(client, scope, FAULT_SIGNATURE_VERSION, limit)) drafts.push(retryOf(row.incident_id, row.execution_id));
  const added: string[] = [];
  for (const draft of drafts) if (draft !== null && (await insertEdge(client, scope, draft))) added.push(draft.from_incident_id);
  if (added.length > 0) {
    await writeAudit(client, { tenant_id: scope.tenantId, person_id: "system" }, { type: "diagnostic.edges_linked", payload: { incident_ids: [...new Set(added)], edges: added.length } });
  }
  return added.length;
}
