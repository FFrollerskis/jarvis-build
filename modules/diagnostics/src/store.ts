import { randomUUID } from "node:crypto";
import type { FaultFeatures, FingerprintOutcome, MemorySpace } from "@jarvis/contracts";
import { subjectOf } from "@jarvis/incidents";
import type pg from "pg";
import type { EdgeDraft } from "./edges.ts";
import type { IncidentSnapshot } from "./fingerprint.ts";

/**
 * WP-DX3a (HF6 DX-3): SQL-laget for diagnoseindeksen. Alle funksjoner kjører i kallerens transaksjon (tenant- og minneområde-kontekst satt av `withMemoryTransaction`), leser hendelsene
 * og skriver KUN de tre diagnosetabellene. Ingen tittel eller bevis-sammendrag leses: kun koder, referanser og tidspunkter.
 */
export interface ProjectionScope {
  tenantId: string;
  spaceId: MemorySpace;
}

export interface CandidateIncident {
  incident_id: string;
  source_kind: string;
  dedupe_key: string | null;
  correlation_id: string | null;
  /** Hendelsestid (databasens tekstform, full presisjon): avtrykkets `first_seen_at`/`last_seen_at`. */
  opened_at: string;
}

export interface LoadedSnapshot {
  snapshot: IncidentSnapshot;
  /** Første observerte bevis (databasens tekstform, full presisjon), for tidsnærhet til en utrulling. */
  earliestObservedAt: string | null;
  /** Repoet i et `deployment`-subjekt (`repo@ref`). */
  deploymentRepo: string | null;
}

/** Hendelser som nettopp har feilet (`FailureHoldback`): `held` utelates helt, `due` (tiden er ute) tas etter alle andre. */
export interface FailedIncidents {
  held: readonly string[];
  due: readonly string[];
}

/**
 * Hendelser uten treffrad for signaturversjonen, eldste først. Tilbakeholdte og nylig frigitte hendelser bryter rekkefølgen, så en eldre hendelse kan bli vurdert etter en nyere
 * (derfor slår prosjektoren også opp den NESTE, se `findNextAfterResolved`).
 */
export async function listUnmatchedIncidents(
  client: pg.PoolClient,
  scope: ProjectionScope,
  signatureVersion: number,
  limit: number,
  failed: FailedIncidents = { held: [], due: [] }
): Promise<CandidateIncident[]> {
  const { rows } = await client.query<CandidateIncident>(
    `SELECT i.incident_id, i.source_kind, i.dedupe_key, i.correlation_id, i.opened_at::text AS opened_at
       FROM incidents i
      WHERE i.tenant_id = $1 AND i.memory_space_id = $2
        AND NOT EXISTS (SELECT 1 FROM incident_fingerprint_matches m WHERE m.tenant_id = i.tenant_id AND m.incident_id = i.incident_id AND m.signature_version = $3)
        AND i.incident_id <> ALL($5::text[])
      ORDER BY i.incident_id = ANY($6::text[]), i.opened_at, i.incident_id
      LIMIT $4`,
    [scope.tenantId, scope.spaceId, signatureVersion, limit, failed.held, failed.due]
  );
  return rows;
}

export async function loadSnapshot(client: pg.PoolClient, scope: ProjectionScope, incident: CandidateIncident): Promise<LoadedSnapshot> {
  const evidence = await client.query<{ source_type: string; source_ref: string | null; observed_at: string }>(
    `SELECT source_type, source_ref, observed_at::text AS observed_at FROM incident_evidence
      WHERE tenant_id = $1 AND incident_id = $2 ORDER BY incident_evidence.observed_at, evidence_id LIMIT 100`,
    [scope.tenantId, incident.incident_id]
  );

  let deployment: IncidentSnapshot["deployment"] = null;
  let deploymentRepo: string | null = null;
  if (incident.source_kind === "deployment") {
    const subject = subjectOf("deployment", incident.dedupe_key);
    const at = subject === null ? -1 : subject.lastIndexOf("@");
    deploymentRepo = subject !== null && at > 0 ? subject.slice(0, at) : null;
    const ref = evidence.rows.find((e) => e.source_type === "deployment" && e.source_ref !== null)?.source_ref;
    if (ref !== undefined && ref !== null) {
      const row = await client.query<{ commit_sha: string; source: string }>(`SELECT commit_sha, source FROM deployments WHERE tenant_id = $1 AND deployment_id = $2`, [scope.tenantId, ref]);
      deployment = row.rows[0] ?? null;
    }
  }

  let execution: IncidentSnapshot["execution"] = null;
  if (incident.source_kind === "infra_execution") {
    const id = subjectOf("infra_execution", incident.dedupe_key);
    if (id !== null) {
      const row = await client.query<NonNullable<IncidentSnapshot["execution"]>>(
        `SELECT tool_id, action, verification_outcome, provider, target FROM infra_executions WHERE tenant_id = $1 AND execution_id = $2`,
        [scope.tenantId, id]
      );
      execution = row.rows[0] ?? null;
    }
  }

  return {
    snapshot: {
      source_kind: incident.source_kind,
      dedupe_key: incident.dedupe_key,
      evidence: evidence.rows.map((e) => ({ source_type: e.source_type, source_ref: e.source_ref })),
      deployment,
      execution,
      // Ingen kilderad bærer en registrert feilkode i dag (PARTIAL: produsentene stempler ingen).
      error_code: null
    },
    earliestObservedAt: evidence.rows[0]?.observed_at ?? null,
    deploymentRepo
  };
}

/**
 * Atomisk upsert: samme signatur i samme (tenant, minneområde, versjon) gir SAMME rad med teller +1. `seenAt` er HENDELSENS tid (`incidents.opened_at`), ikke når den ble projisert:
 * `first_seen_at` er den eldste og `last_seen_at` den nyeste hendelsen med avtrykket, uansett rekkefølgen de vurderes i.
 */
export async function upsertFingerprint(client: pg.PoolClient, scope: ProjectionScope, version: number, signature: string, features: FaultFeatures, seenAt: string): Promise<string> {
  const { rows } = await client.query<{ fingerprint_id: string }>(
    `INSERT INTO fault_fingerprints (fingerprint_id, tenant_id, memory_space_id, signature_version, signature_hash, source_kind, subject_ref, failure_class, component_id, error_code, dependency, features, first_seen_at, last_seen_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::timestamptz, $13::timestamptz)
     ON CONFLICT (tenant_id, memory_space_id, signature_version, signature_hash)
       DO UPDATE SET occurrence_count = fault_fingerprints.occurrence_count + 1,
                     first_seen_at = LEAST(fault_fingerprints.first_seen_at, EXCLUDED.first_seen_at),
                     last_seen_at = GREATEST(fault_fingerprints.last_seen_at, EXCLUDED.last_seen_at)
     RETURNING fingerprint_id`,
    [
      `flt-${randomUUID()}`, scope.tenantId, scope.spaceId, version, signature, features.source_kind, features.subject_ref, features.failure_class, features.component_id,
      features.error_code, features.dependency, JSON.stringify(features.context), seenAt
    ]
  );
  return rows[0]!.fingerprint_id;
}

/** `false` når hendelsen allerede har en treffrad for versjonen (kalleren ruller da tilbake sine egne skrivinger). */
export async function insertMatch(
  client: pg.PoolClient,
  scope: ProjectionScope,
  match: { incidentId: string; version: number; outcome: FingerprintOutcome; fingerprintId: string | null }
): Promise<boolean> {
  const { rowCount } = await client.query(
    `INSERT INTO incident_fingerprint_matches (tenant_id, memory_space_id, incident_id, signature_version, outcome, fingerprint_id)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (incident_id, signature_version) DO NOTHING`,
    [scope.tenantId, scope.spaceId, match.incidentId, match.version, match.outcome, match.fingerprintId]
  );
  return (rowCount ?? 0) === 1;
}

/** `true` når kanten er ny. */
export async function insertEdge(client: pg.PoolClient, scope: ProjectionScope, edge: EdgeDraft): Promise<boolean> {
  const { rowCount } = await client.query(
    `INSERT INTO incident_edges (tenant_id, memory_space_id, from_incident_id, kind, to_kind, to_ref, to_incident_id, basis, truth)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (tenant_id, from_incident_id, kind, to_kind, to_ref) DO NOTHING`,
    [scope.tenantId, scope.spaceId, edge.from_incident_id, edge.kind, edge.to_kind, edge.to_ref, edge.to_incident_id, edge.basis, edge.truth]
  );
  return (rowCount ?? 0) === 1;
}

/** Nyeste LØSTE hendelse på samme avtrykk som var løst før `currentId` ble åpnet. */
export async function findPreviousResolved(client: pg.PoolClient, scope: ProjectionScope, fingerprintId: string, currentId: string): Promise<string | null> {
  const { rows } = await client.query<{ incident_id: string }>(
    `SELECT p.incident_id
       FROM incident_fingerprint_matches m
       JOIN incidents p ON p.tenant_id = m.tenant_id AND p.incident_id = m.incident_id
       JOIN incidents n ON n.tenant_id = m.tenant_id AND n.incident_id = $3
      WHERE m.tenant_id = $1 AND m.fingerprint_id = $2 AND m.incident_id <> $3 AND p.memory_space_id = $4
        AND p.status = 'resolved' AND p.resolved_at IS NOT NULL AND p.resolved_at <= n.opened_at
      ORDER BY p.resolved_at DESC, p.incident_id DESC
      LIMIT 1`,
    [scope.tenantId, fingerprintId, currentId, scope.spaceId]
  );
  return rows[0]?.incident_id ?? null;
}

/**
 * Nærmeste NYERE hendelse på samme avtrykk, åpnet etter at `currentId` var løst. Trengs når den eldre indekseres sist (den feilet og ventet): da fant den nyere ingen forrige da den fikk treff.
 */
export async function findNextAfterResolved(client: pg.PoolClient, scope: ProjectionScope, fingerprintId: string, currentId: string): Promise<string | null> {
  const { rows } = await client.query<{ incident_id: string }>(
    `SELECT n.incident_id
       FROM incident_fingerprint_matches m
       JOIN incidents n ON n.tenant_id = m.tenant_id AND n.incident_id = m.incident_id
       JOIN incidents p ON p.tenant_id = m.tenant_id AND p.incident_id = $3
      WHERE m.tenant_id = $1 AND m.fingerprint_id = $2 AND m.incident_id <> $3 AND n.memory_space_id = $4
        AND p.status = 'resolved' AND p.resolved_at IS NOT NULL AND p.resolved_at <= n.opened_at
      ORDER BY n.opened_at, n.incident_id
      LIMIT 1`,
    [scope.tenantId, fingerprintId, currentId, scope.spaceId]
  );
  return rows[0]?.incident_id ?? null;
}

/**
 * Reparasjonsoppgaver og gjenopprettingsforsøk kan komme ETTER at hendelsen fikk treff, så de ettersamles for alle hendelser med treff (avgrenset bunke, kun kanter som mangler).
 * Referanser som ikke består formatgrensen filtreres bort også her, så de ikke kan fylle bunken for alltid.
 */
export async function listUnlinkedRepairs(client: pg.PoolClient, scope: ProjectionScope, version: number, limit: number): Promise<Array<{ incident_id: string; task_id: string }>> {
  const { rows } = await client.query<{ incident_id: string; task_id: string }>(
    `SELECT r.incident_id, r.task_id
       FROM incident_repair_tasks r
       JOIN incidents i ON i.tenant_id = r.tenant_id AND i.incident_id = r.incident_id
      WHERE r.tenant_id = $1 AND i.memory_space_id = $2
        AND r.task_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:@/#+-]*$' AND r.task_id !~ '[A-Za-z0-9]{25,}' AND char_length(r.task_id) <= 200
        AND EXISTS (SELECT 1 FROM incident_fingerprint_matches m WHERE m.tenant_id = r.tenant_id AND m.incident_id = r.incident_id AND m.signature_version = $3)
        AND NOT EXISTS (SELECT 1 FROM incident_edges e WHERE e.tenant_id = r.tenant_id AND e.from_incident_id = r.incident_id AND e.kind = 'repaired_by' AND e.to_ref = r.task_id)
      ORDER BY r.created_at, r.task_id
      LIMIT $4`,
    [scope.tenantId, scope.spaceId, version, limit]
  );
  return rows;
}

export async function listUnlinkedRetries(client: pg.PoolClient, scope: ProjectionScope, version: number, limit: number): Promise<Array<{ incident_id: string; execution_id: string }>> {
  const { rows } = await client.query<{ incident_id: string; execution_id: string }>(
    `SELECT DISTINCT a.incident_id, a.recovery_of_execution_id AS execution_id
       FROM infra_recovery_actions a
       JOIN incidents i ON i.tenant_id = a.tenant_id AND i.incident_id = a.incident_id
       JOIN infra_executions x ON x.tenant_id = a.tenant_id AND x.execution_id = a.recovery_of_execution_id
      WHERE a.tenant_id = $1 AND i.memory_space_id = $2
        AND x.execution_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:@/#+-]*$' AND x.execution_id !~ '[A-Za-z0-9]{25,}' AND char_length(x.execution_id) <= 200
        AND EXISTS (SELECT 1 FROM incident_fingerprint_matches m WHERE m.tenant_id = a.tenant_id AND m.incident_id = a.incident_id AND m.signature_version = $3)
        AND NOT EXISTS (SELECT 1 FROM incident_edges e WHERE e.tenant_id = a.tenant_id AND e.from_incident_id = a.incident_id AND e.kind = 'retry_of' AND e.to_ref = a.recovery_of_execution_id)
      ORDER BY a.incident_id, execution_id
      LIMIT $4`,
    [scope.tenantId, scope.spaceId, version, limit]
  );
  return rows;
}
