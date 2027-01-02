import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import type { DataSensitivity } from "@jarvis/contracts";
import { appendEventV2, createPool, enterErasureFence, runMigrations, writeAudit } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import type { ExperiencePorts, LearningSpace, TaskFacts, ToolFacts } from "../../src/index.ts";

/**
 * Testoppsett for erfaringsregisteret: ekte Postgres med alle migrasjoner, en runtime-rolle uten BYPASSRLS, to tenanter og deterministiske PORT-etterligninger (kun de ytre faktakildene er falske).
 * Alt er syntetisk.
 */
export const TENANT_A = "ci1a-tenant-a";
export const TENANT_B = "ci1a-tenant-b";
export const PERSON_A = "ci1a-person-a";
export const PERSON_B = "ci1a-person-b";
export const CANARY = "KANARI" + "-rå-nyttelast-7f3a";

export interface CiDb {
  admin: pg.Pool;
  app: pg.Pool;
  stop(): Promise<void>;
}

export async function startCiDb(label: string): Promise<CiDb> {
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
  await seed(admin);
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

async function seed(admin: pg.Pool): Promise<void> {
  await admin.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT_A}', 'A', 'business'), ('${TENANT_B}', 'B', 'business');
    INSERT INTO people (person_id, display_name) VALUES ('${PERSON_A}', 'A'), ('${PERSON_B}', 'B');
    INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ('${PERSON_A}', '${TENANT_A}', 'owner'), ('${PERSON_B}', '${TENANT_B}', 'owner');
  `);
  for (const [tenant, suffix] of [[TENANT_A, "a"], [TENANT_B, "b"]] as const) {
    for (const space of ["personal", "business", "project", "home", "shared", "health", "guest"]) {
      await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3)", [`ms-ci-${suffix}-${space}`, tenant, space]);
    }
  }
}

/** En fersk tenant med eier og alle minneområdene, så et scenario aldri ser et annets rader. */
export async function freshTenant(admin: pg.Pool): Promise<{ tenant: string; person: string }> {
  const suffix = randomBytes(5).toString("hex");
  const tenant = `ci1a-t-${suffix}`;
  const person = `ci1a-p-${suffix}`;
  await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, 'T', 'business')", [tenant]);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'P')", [person]);
  await admin.query("INSERT INTO person_tenants (person_id, tenant_id, role) VALUES ($1, $2, 'owner')", [person, tenant]);
  for (const space of ["personal", "business", "project", "home", "shared", "health", "guest"]) {
    await admin.query("INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ($1, $2, $3)", [`ms-ci-${suffix}-${space}`, tenant, space]);
  }
  return { tenant, person };
}

// ------------------------------------------------------------------ porter

export const TOOL_FACTS: Readonly<Record<string, ToolFacts>> = Object.freeze({
  "notes.list": { action_class: "A", effect: "read", data_sensitivity: "PRIVATE", verified_on_success: false },
  "notes.create": { action_class: "B", effect: "write", data_sensitivity: "PRIVATE", verified_on_success: false },
  "notes.purge": { action_class: "D", effect: "delete", data_sensitivity: "PRIVATE", verified_on_success: true },
  "finance_ledger.list": { action_class: "A", effect: "read", data_sensitivity: "SECRET_RESTRICTED", verified_on_success: false },
  "crm.list": { action_class: "A", effect: "read", data_sensitivity: "BUSINESS_CONFIDENTIAL", verified_on_success: false }
});

/** Leser testkontraktens form (`agent_profile`, `allowed_memory_spaces`, `data_sensitivity`, `erased`); produksjonen leser `JobContract` i apps/api. */
export function testTaskFacts(contract: unknown): TaskFacts {
  const c = (typeof contract === "object" && contract !== null ? contract : {}) as Record<string, unknown>;
  const spaces = Array.isArray(c["allowed_memory_spaces"]) ? (c["allowed_memory_spaces"] as string[]) : [];
  return {
    erased: c["erased"] === true,
    memory_spaces: spaces,
    ...(typeof c["agent_profile"] === "string" ? { agent_profile: c["agent_profile"] } : {}),
    ...(typeof c["data_sensitivity"] === "string" ? { data_sensitivity: c["data_sensitivity"] as DataSensitivity } : {})
  };
}

export interface PortOptions {
  onTask?: (contract: unknown) => void;
  auditLog?: Array<Record<string, unknown>>;
}

export function testPorts(options: PortOptions = {}): ExperiencePorts {
  return {
    toolFacts: (toolId, action) => TOOL_FACTS[`${toolId}.${action}`],
    taskFacts: (contract) => {
      options.onTask?.(contract);
      return testTaskFacts(contract);
    },
    // Den virkelige klassifiseringen ligger i koblingen (apps/api); testradenes syntetiske tekst regnes her aldri som begrenset.
    jobContentRestricted: () => false,
    signalFacts: (signal) => (signal.source === "health" || signal.domain === "vision" ? { restricted: true } : { restricted: false, data_sensitivity: "PRIVATE" }),
    spaceSensitivity: (space: LearningSpace) => (space === "business" || space === "project" ? "BUSINESS_CONFIDENTIAL" : "PRIVATE"),
    fence: (client, tenantId) => enterErasureFence(client, tenantId),
    audit: async (client, tenantId, event) => {
      options.auditLog?.push({ tenant_id: tenantId, ...event });
      await writeAudit(client, { tenant_id: tenantId, person_id: event.actor_person_id ?? "system", session_id: "none", device_id: "none" }, {
        type: event.type,
        payload: { ...event.counts, ...(event.experience_id === undefined ? {} : { experience_id: event.experience_id }) }
      });
    }
  };
}

// ------------------------------------------------------------------ kilderader (skrevet av admin)

export async function insertTask(admin: pg.Pool, opts: {
  tenant?: string; person?: string; taskId?: string; status?: string; contract?: Record<string, unknown>; finishedDaysAgo?: number; createdDaysAgo?: number;
} = {}): Promise<string> {
  const taskId = opts.taskId ?? `task-${randomUUID()}`;
  const finished = opts.finishedDaysAgo ?? 0;
  await admin.query(
    `INSERT INTO tasks (task_id, tenant_id, owner_person_id, goal, status, contract, created_at, finished_at, result, last_error)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, now() - make_interval(days => $7), CASE WHEN $5 IN ('completed','failed','cancelled') THEN now() - make_interval(days => $8) END, $9::jsonb, $10)`,
    [
      taskId, opts.tenant ?? TENANT_A, opts.person ?? PERSON_A, `${CANARY} mål`, opts.status ?? "completed",
      JSON.stringify({ goal: `${CANARY} mål`, agent_profile: "research", allowed_memory_spaces: ["business"], data_sensitivity: "PRIVATE", input: { data: { prompt: CANARY } }, ...opts.contract }),
      opts.createdDaysAgo ?? finished, finished, JSON.stringify({ text: CANARY }), CANARY
    ]
  );
  return taskId;
}

export async function insertToolExecution(admin: pg.Pool, opts: {
  tenant?: string; key?: string; tool?: string; action?: string; status?: string; taskId?: string | null; person?: string | null; executedDaysAgo?: number; executedMinutesAgo?: number; resolved?: boolean;
} = {}): Promise<string> {
  const key = opts.key ?? `idem-${randomUUID()}`;
  const status = opts.status ?? "succeeded";
  // De avstemte statusene har alltid en avstemming bak seg (CHECK i ledgeren).
  const reconciledFrom = status === "needs_resolution" ? "unverified" : status === "unknown_outcome" ? "reserved" : null;
  const resolution = opts.resolved === true ? (status === "failed" ? "not_executed" : "executed") : null;
  await admin.query(
    `INSERT INTO tool_executions (tenant_id, idempotency_key, tool_id, action, status, executed_at, task_id, actor_person_id, actor_kind, trace_id, external_id, before_state, after_state, postcondition_reason,
                                  status_before_reconcile, reconciled_at, reconcile_basis, resolved_at, resolved_by, resolution)
     VALUES ($1, $2, $3, $4, $5, now() - make_interval(days => $6, mins => $7), $8, $9, 'person', $10, $11, $12::jsonb, $13::jsonb, $14,
             $15::text, CASE WHEN $15::text IS NOT NULL THEN now() END, CASE WHEN $15::text IS NOT NULL THEN 'ttl_exceeded' END,
             CASE WHEN $16::text IS NOT NULL THEN now() END, CASE WHEN $16::text IS NOT NULL THEN $17::text END, $16::text)`,
    [
      opts.tenant ?? TENANT_A, key, opts.tool ?? "notes", opts.action ?? "list", status, opts.executedDaysAgo ?? 0, opts.executedMinutesAgo ?? 0,
      opts.taskId === undefined ? null : opts.taskId, opts.person === undefined ? PERSON_A : opts.person, randomBytes(16).toString("hex"), `${CANARY}-ext`,
      JSON.stringify({ text: CANARY }), JSON.stringify({ text: CANARY }), CANARY, reconciledFrom, resolution, opts.person ?? PERSON_A
    ]
  );
  return key;
}

/** Samme skriving som ledgeravklaringen gjør. */
export async function resolveToolExecution(admin: pg.Pool, tenant: string, key: string, resolution: "executed" | "not_executed"): Promise<void> {
  await admin.query(
    "UPDATE tool_executions SET status = $3, resolved_at = now(), resolved_by = 'eier', resolution = $4, executed_at = now() WHERE tenant_id = $1 AND idempotency_key = $2",
    [tenant, key, resolution === "executed" ? "succeeded" : "failed", resolution]
  );
}

/** Gatewayens re-arm (`failed` -> `reserved`, en NY utførelse) og ferdigstillingen som følger. */
export async function rearmToolExecution(admin: pg.Pool, tenant: string, key: string, finalStatus: string): Promise<void> {
  await admin.query("UPDATE tool_executions SET status = 'reserved', executed_at = now() WHERE tenant_id = $1 AND idempotency_key = $2 AND status = 'failed'", [tenant, key]);
  await admin.query("UPDATE tool_executions SET status = $3, executed_at = now() WHERE tenant_id = $1 AND idempotency_key = $2 AND status = 'reserved'", [tenant, key, finalStatus]);
}

export async function insertSituation(admin: pg.Pool, opts: { tenant?: string; space?: string; situationId?: string } = {}): Promise<string> {
  const situationId = opts.situationId ?? `sit-${randomUUID()}`;
  await admin.query(
    `INSERT INTO situations (situation_id, tenant_id, memory_space_id, domain, detection_key, stage, priority, reason)
     VALUES ($1, $2, $3, 'home', $4, 'ignore', 'normal', $5)`,
    [situationId, opts.tenant ?? TENANT_A, opts.space ?? "home", `home:${situationId}`, CANARY]
  );
  return situationId;
}

export async function insertSignal(admin: pg.Pool, opts: {
  tenant?: string; person?: string; space?: string; situationId: string; source?: string; eventType?: string; domain?: string; stage?: string; priority?: string; notified?: boolean; recordedDaysAgo?: number; signalId?: string;
}): Promise<string> {
  const signalId = opts.signalId ?? `sig-${randomUUID()}`;
  await admin.query(
    `INSERT INTO situation_signal_log (signal_id, tenant_id, memory_space_id, source, event_type, domain, source_ref, detection_key, situation_id, subscription_id, occurred_at, recorded_at, outcome, stage_after, priority, notified, facts, person_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NULL, now() - make_interval(days => $10), now() - make_interval(days => $10), 'created', $11, $12, $13, $14::jsonb, $15)`,
    [
      signalId, opts.tenant ?? TENANT_A, opts.space ?? "home", opts.source ?? "home_assistant", opts.eventType ?? "door_open_too_long", opts.domain ?? "home", `${CANARY}:${signalId}`, `${CANARY}:key`,
      opts.situationId, opts.recordedDaysAgo ?? 0, opts.stage ?? "ignore", opts.priority ?? "normal", opts.notified ?? false, JSON.stringify({ label: CANARY }), opts.person ?? PERSON_A
    ]
  );
  return signalId;
}

export interface CorrectionOptions {
  tenant?: string; person?: string; space?: string | null; trust?: "trusted" | "internal" | "untrusted"; experienceRef?: { kind: string; id: string }; targetRef?: { kind: string; id: string }; taskId?: string; sessionId?: string;
  /** Idempotensnøkkelen (standard: unik per kall) og kildesystemet. Eierrettelsens egne gis for å teste hendelsesveien i `corrected`. */
  dedupeKey?: string;
  sourceSystem?: string;
  confirmation?: string; scope?: string;
}

/** Skriver en ekte v2-hendelse gjennom utboksen (samme vei en produsent vil bruke). */
export async function appendCorrection(app: pg.Pool, opts: CorrectionOptions = {}): Promise<string> {
  const eventId = randomUUID();
  const hex = (n: number): string => randomBytes(n).toString("hex");
  const result = await appendEventV2(app, {
    event_id: eventId,
    event_type: "CorrectionReceived",
    payload_schema_version: "1.0.0",
    trace_id: hex(16),
    span_id: hex(8),
    tenant_id: opts.tenant ?? TENANT_A,
    actor_ref: `user:${opts.person ?? PERSON_A}`,
    source_system: opts.sourceSystem ?? "core.event-transport",
    occurred_at: new Date().toISOString(),
    session_id: opts.sessionId ?? "session-ci1a",
    ...(opts.space === null ? {} : { memory_space_id: opts.space ?? "personal" }),
    ...(opts.taskId === undefined ? {} : { task_id: opts.taskId }),
    payload: {
      experience_ref: opts.experienceRef ?? { kind: "session", id: "session-ci1a" },
      ...(opts.targetRef === undefined ? {} : { target_ref: opts.targetRef }),
      correction_scope: opts.scope ?? "session",
      confirmation: opts.confirmation ?? "confirmed",
      corrected_at: new Date().toISOString()
    },
    dedupe_key: opts.dedupeKey ?? `ci1a-${eventId}`,
    trust_level: opts.trust ?? "internal"
  });
  if (result.status !== "inserted") throw new Error(`correction: ${result.status}`);
  return eventId;
}

/** En kopi av en av tenantens erfaringer (ny id og digest) med utløpt `retain_until`: en rad som skulle vært ryddet bort. */
export async function insertExpiredExperience(admin: pg.Pool, tenant: string): Promise<string> {
  const columns = "tenant_id, memory_space_id, person_id, task_id, session_id, source_id, source_ref, situation_digest, trace_ref, experience_type, task_family, family_reason, risk_ceiling, data_sensitivity, learning_eligible, " +
    "learning_blocks, missing_facts, features, outcome_status, outcome_basis, outcome_observed_at, occurred_at, observed_at";
  const { rows } = await admin.query(
    `INSERT INTO ci_experiences (experience_id, source_digest, retain_until, ${columns})
     SELECT 'exp_' || md5(random()::text), 'k_' || md5(random()::text), now() - interval '1 day', ${columns} FROM ci_experiences WHERE tenant_id = $1 ORDER BY experience_id LIMIT 1
     RETURNING experience_id`,
    [tenant]
  );
  return (rows[0] as { experience_id: string }).experience_id;
}

/** En utløpt korreksjon (skrevet av admin) i `personal`. */
export async function insertExpiredDelta(admin: pg.Pool, tenant: string): Promise<void> {
  await admin.query(
    `INSERT INTO ci_session_deltas (tenant_id, delta_id, memory_space_id, event_digest, correction_type, correction_scope, confirmation, prior_ref, corrected_at, retain_until)
     VALUES ($1, 'sd_' || md5(random()::text), 'personal', 'k_' || md5(random()::text), 'correction', 'session', 'confirmed', 'session:k_' || md5('utlopt'), now() - interval '200 days', now() - interval '1 day')`,
    [tenant]
  );
}

/** Alle `ci_*`-rader som JSON (admin ser alt): brukes for å bevise at rå nyttelast aldri er lagret. */
export async function dumpCiRows(admin: pg.Pool): Promise<string> {
  const parts: string[] = [];
  for (const table of ["ci_experiences", "ci_missed_opportunities", "ci_session_deltas", "ci_capture_marks"]) {
    const { rows } = await admin.query(`SELECT to_jsonb(t)::text AS j FROM ${table} t`);
    parts.push(...(rows as Array<{ j: string }>).map((r) => `${table}:${r.j}`));
  }
  return parts.join("\n");
}
