import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import type { DataSensitivity } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import type { KnowledgeGapPorts } from "../../src/index.ts";

/**
 * Testoppsett for kunnskapshullene: ekte Postgres med alle migrasjoner, en runtime-rolle uten BYPASSRLS og falske porter. Klokken er en FAST verdi (`NOW`): alle rader får eksplisitte tidspunkter regnet fra den,
 * aldri databasens now(). Alt er syntetisk.
 */
export const NOW = Date.UTC(2031, 4, 20, 12, 0, 0);
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const at = (ms: number): Date => new Date(ms);

export interface GapDb {
  admin: pg.Pool;
  app: pg.Pool;
  stop(): Promise<void>;
}

export async function startGapDb(label: string): Promise<GapDb> {
  const databaseDir = await mkdtemp(join(tmpdir(), `jarvis-pg-${label}-`));
  const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir, user: "postgres", password: "pw", port, persistent: false }));
  await leased.postgres.createDatabase("jarvis_test");
  const admin = new pg.Pool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  const role = `jarvis_${label.replaceAll("-", "_")}`;
  const rolePassword = `rt-${randomBytes(9).toString("hex")}`;
  await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${rolePassword}' NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT jarvis_app TO ${role}`);
  const app = createPool({ host: "127.0.0.1", port: leased.port, database: "jarvis_test", user: role, password: rolePassword });
  app.on("error", () => undefined);
  return {
    admin,
    app,
    async stop() {
      await app.end();
      await admin.end();
      await leased.stop();
    }
  };
}

export interface Org {
  tenant: string;
  person: string;
}

/** En fersk tenant med eier, så et scenario aldri ser et annets rader. */
export async function freshOrg(admin: pg.Pool): Promise<Org> {
  const suffix = randomBytes(5).toString("hex");
  const org = { tenant: `kg-t-${suffix}`, person: `kg-p-${suffix}` };
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'T', 'business')", [org.tenant]);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'P')", [org.person]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'owner')", [org.person, org.tenant]);
  return org;
}

export const testPorts = (overrides: Partial<KnowledgeGapPorts> = {}): KnowledgeGapPorts => ({
  toolSensitivity: (toolId) => (toolId === "finance_ledger" ? "SECRET_RESTRICTED" : toolId.startsWith("unknown") ? undefined : "PRIVATE"),
  taskSensitivity: (contract) => {
    const sensitivity = (contract as { data_sensitivity?: DataSensitivity }).data_sensitivity;
    return sensitivity ?? "PRIVATE";
  },
  spaceSensitivity: (space) => (space === "business" || space === "project" ? "BUSINESS_CONFIDENTIAL" : "PRIVATE"),
  ...overrides
});

// ------------------------------------------------------------------ kilderader (skrevet av admin)

export interface EventSeed {
  tenant: string;
  person?: string | null;
  space?: string | null;
  trust?: "trusted" | "internal" | "untrusted";
  type?: string;
  questionRef?: string;
  trigger?: string;
  impact?: string;
  urgency?: string;
  payload?: Record<string, unknown>;
  recordedAt?: number;
  /** Tidsstempel som tekst med mikrosekunder (overstyrer `recordedAt`): en JS-`Date` har kun millisekunder. */
  recordedText?: string;
  sessionId?: string | null;
  taskId?: string | null;
  key?: string;
}

/**
 * En v2-hendelse skrevet direkte (testprodusent): den ekte produsenten av `KnowledgeNeeded` (WP-CI2) er ikke bygget, og hendelsesregisteret tar ikke imot typen ennå.
 */
export async function insertKnowledgeNeeded(admin: pg.Pool, seed: EventSeed): Promise<string> {
  const eventId = randomUUID();
  const recordedAt = seed.recordedAt ?? NOW - HOUR;
  const payload = seed.payload ?? {
    question_ref: seed.questionRef ?? `kq:${randomBytes(6).toString("hex")}`,
    trigger: seed.trigger ?? "capture_gap",
    impact: seed.impact ?? "medium",
    urgency: seed.urgency ?? "soon"
  };
  await admin.query(
    `INSERT INTO events (event_id, idempotency_key, tenant_id, person_id, session_id, task_id, source, type, trust_level, payload, occurred_at, recorded_at, envelope_version, trace_id, span_id, observed_at,
                         payload_schema_version, actor_ref, component_id, content_digest, memory_space_id)
     VALUES ($1, $2, $3, $4, $5, $6, 'test.producer', $7, $8, $9::jsonb, $10, $10, 2, $11, $12, $10, '1.0.0', $13, 'test.producer', $14, $15)`,
    [
      eventId, seed.key ?? `test-${eventId}`, seed.tenant, seed.person === undefined ? null : seed.person, seed.sessionId === undefined ? "session-producer" : seed.sessionId,
      seed.taskId === undefined ? null : seed.taskId, seed.type ?? "KnowledgeNeeded", seed.trust ?? "internal", JSON.stringify(payload), seed.recordedText ?? at(recordedAt),
      randomBytes(16).toString("hex"), randomBytes(8).toString("hex"), `service:test-producer`, createHash("sha256").update(JSON.stringify(payload)).digest("hex"), seed.space === undefined ? "personal" : seed.space
    ]
  );
  return eventId;
}

export interface TaskSeed {
  tenant: string;
  person: string;
  taskId?: string;
  status?: string;
  spaces?: string[];
  profile?: string;
  sensitivity?: DataSensitivity;
  erased?: boolean;
  finishedAt?: number;
}

export const TASK_CANARY = "KANARI" + "-jobbmål-51c0";

export async function insertTask(admin: pg.Pool, seed: TaskSeed): Promise<string> {
  const taskId = seed.taskId ?? `task-${randomUUID()}`;
  const finished = seed.finishedAt ?? NOW - HOUR;
  const contract = {
    goal: TASK_CANARY,
    agent_profile: seed.profile ?? "research",
    allowed_memory_spaces: seed.spaces ?? ["business"],
    ...(seed.sensitivity === undefined ? {} : { data_sensitivity: seed.sensitivity }),
    ...(seed.erased === true ? { erased: true } : {}),
    input: { data: { prompt: TASK_CANARY } }
  };
  await admin.query(
    `INSERT INTO tasks (task_id, tenant_id, owner_person_id, goal, status, contract, created_at, finished_at, result, last_error)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9::jsonb, $10)`,
    [taskId, seed.tenant, seed.person, TASK_CANARY, seed.status ?? "failed", JSON.stringify(contract), at(finished - HOUR), at(finished), JSON.stringify({ text: TASK_CANARY }), TASK_CANARY]
  );
  return taskId;
}

export interface ToolSeed {
  tenant: string;
  person?: string | null;
  tool?: string;
  action?: string;
  taskId?: string | null;
  executedAt?: number;
  status?: string;
  key?: string;
  sessionId?: string | null;
  /** `postcondition_reason` (standard: kanarien). */
  reason?: string;
  /** Satt = eieren har avgjort raden som ikke utført (`resolved_at`/`resolved_by`/`resolution`). */
  resolvedAt?: number;
}

export async function insertToolExecution(admin: pg.Pool, seed: ToolSeed): Promise<string> {
  const key = seed.key ?? `idem-${TASK_CANARY}-${randomUUID()}`;
  await admin.query(
    `INSERT INTO tool_executions (tenant_id, idempotency_key, tool_id, action, status, executed_at, task_id, actor_person_id, actor_session_id, actor_kind, trace_id, external_id, before_state, after_state, postcondition_reason, resolved_at, resolved_by, resolution)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'person', $10, $11, $12::jsonb, $12::jsonb, $13, $14, $15, $16)`,
    [
      seed.tenant, key, seed.tool ?? "home_devices", seed.action ?? "set_state", seed.status ?? "failed", at(seed.executedAt ?? NOW - HOUR), seed.taskId === undefined ? null : seed.taskId,
      seed.person === undefined ? null : seed.person, seed.sessionId === undefined ? null : seed.sessionId, randomBytes(16).toString("hex"), `${TASK_CANARY}-ext`, JSON.stringify({ text: TASK_CANARY }), seed.reason ?? TASK_CANARY,
      seed.resolvedAt === undefined ? null : at(seed.resolvedAt), seed.resolvedAt === undefined ? null : "person-resolver", seed.resolvedAt === undefined ? null : "not_executed"
    ]
  );
  return key;
}

export interface SyncSeed {
  tenant: string;
  space?: string;
  sourceType?: string;
  instance?: string;
  kind?: "listing_cursor" | "listing_watermark" | "ingest_checkpoint";
  watermarkAt?: number | null;
  invalidatedAt?: number | null;
  reason?: string | null;
}

export async function insertSyncState(admin: pg.Pool, seed: SyncSeed): Promise<void> {
  const invalidated = seed.invalidatedAt ?? null;
  await admin.query(
    `INSERT INTO knowledge_sync_state (tenant_id, memory_space_id, source_type, source_instance_id, state_kind, watermark_at, invalidated_at, invalid_reason, generation, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, $9, $9)`,
    [
      seed.tenant, seed.space ?? "personal", seed.sourceType ?? "file", seed.instance ?? "/synthetic/docs", seed.kind ?? "listing_watermark",
      seed.watermarkAt === undefined || seed.watermarkAt === null ? null : at(seed.watermarkAt), invalidated === null ? null : at(invalidated), invalidated === null ? null : (seed.reason ?? "source_revoked"), at(NOW - HOUR)
    ]
  );
}

/** En vellykket synk (målepunktet flyttes og ugyldig-markeringen fjernes), slik `commit` i synken gjør. */
export async function markSynced(admin: pg.Pool, tenant: string, instance: string, syncedAt: number): Promise<void> {
  await admin.query("UPDATE knowledge_sync_state SET watermark_at = $3, invalidated_at = NULL, invalid_reason = NULL, generation = generation + 1, updated_at = $3 WHERE tenant_id = $1 AND source_instance_id = $2", [tenant, instance, at(syncedAt)]);
}

/** Kilden ugyldiggjøres på nytt (samme vei som `invalidate`: markøren fjernes, markeringen settes). */
export async function markInvalid(admin: pg.Pool, tenant: string, instance: string, invalidatedAt: number): Promise<void> {
  await admin.query("UPDATE knowledge_sync_state SET invalidated_at = $3, invalid_reason = 'cursor_invalid', generation = generation + 1, updated_at = $3 WHERE tenant_id = $1 AND source_instance_id = $2", [tenant, instance, at(invalidatedAt)]);
}

/** Et dokument fra kilden, sist synket `syncedAt` (beviset på at synken kjører, også når tilstanden ikke vedlikeholdes). */
export async function insertSyncedDocument(admin: pg.Pool, seed: { tenant: string; space?: string; sourceType?: string; instance?: string; syncedAt: number }): Promise<void> {
  const id = `kd-${randomUUID()}`;
  await admin.query(
    `INSERT INTO knowledge_documents (knowledge_document_id, tenant_id, memory_space_id, source_type, source_instance_id, external_id, canonical_uri, title, content, content_type, content_hash, last_synced_at, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'file:///synthetic', 'Syntetisk', 'syntetisk innhold', 'text/plain', 'h', $7, $7, $7)`,
    [id, seed.tenant, seed.space ?? "personal", seed.sourceType ?? "file", seed.instance ?? "/synthetic/docs", id, at(seed.syncedAt)]
  );
}

export async function completedErasure(admin: pg.Pool, tenant: string, scope: { type: "tenant" | "person" | "memory_space" | "conversation"; person?: string; space?: string; session?: string }, completedAt: number, startedAt = completedAt): Promise<void> {
  await admin.query(
    `INSERT INTO erasure_requests (request_id, tenant_id, scope_type, scope_summary, status, started_at, completed_at) VALUES ($1, $2, $3, $4::jsonb, 'completed', $5, $6)`,
    [`erase-${randomUUID()}`, tenant, scope.type, JSON.stringify({ ...(scope.person ? { person_id: scope.person } : {}), ...(scope.space ? { memory_space_id: scope.space } : {}), ...(scope.session ? { session_id: scope.session } : {}) }), at(startedAt), at(completedAt)]
  );
}

/** Alle kunnskapshullene til en tenant, lest av admin (hele raden). */
export async function rows(admin: pg.Pool, tenant: string): Promise<Array<Record<string, unknown>>> {
  const { rows: found } = await admin.query("SELECT * FROM knowledge_gap_requests WHERE tenant_id = $1 ORDER BY source_kind, memory_space_id, gap_id", [tenant]);
  return found as Array<Record<string, unknown>>;
}
