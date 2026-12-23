import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityContext, JobContract } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { PgTaskQueue, TaskService } from "@jarvis/tasks";

/**
 * WP-SECFIX6 (R9, R10): mot ekte Postgres som den vanlige runtime-rollen. `ownerOf` leser kontraktens eier, `TaskService.get` leser kun egne jobber (eieren: alle i egen tenant, aldri på tvers av tenanter),
 * og en delegert identitet legger aldri en jobb i køen (avvisningen står i revisjonssporet). Policyen er en spion som alltid sier ALLOW: det er skopingen under policyen som prøves.
 */
let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;
let queue: PgTaskQueue;
let service: TaskService;

const TENANT_A = "tenant-sf6-scope-a";
const TENANT_B = "tenant-sf6-scope-b";
const OWNER = "person-sf6-scope-owner";
const MEMBER = "person-sf6-scope-member";
const OTHER = "person-sf6-scope-other";
const OUTSIDER = "person-sf6-scope-outsider";

const identity = (person: string, tenant: string, extra: Partial<IdentityContext> = {}): IdentityContext => ({
  person_id: person, tenant_id: tenant, memory_space_id: "personal", session_id: `sess-${person}`, device_id: "dev-sf6", channel: "web", auth_strength: "signed", ...extra
});

const contractFor = (person: string, tenant: string): JobContract => ({
  task_id: `task-${randomUUID()}`, owner_person_id: person, tenant_id: tenant, goal: "mål", acceptance_criteria: ["ok"],
  input: { data: {}, trust_level: "internal", provenance: "test" }, allowed_tools: [], allowed_memory_spaces: ["personal"], allowed_network_targets: [],
  agent_profile: "executive", model_budget_ore: 0, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 1
});

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-sf6-scope-"));
  const leased = await startLeasedEmbeddedPostgres((port) =>
    new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false })
  );
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  adminPool = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_sf6_scope LOGIN PASSWORD 'pw2'");
  await adminPool.query("GRANT jarvis_app TO jarvis_sf6_scope");
  await adminPool.query(`
    INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT_A}','Scope A','person'), ('${TENANT_B}','Scope B','person');
    INSERT INTO people (person_id, display_name) VALUES ('${OWNER}','Eier'), ('${MEMBER}','Medlem'), ('${OTHER}','Annen'), ('${OUTSIDER}','Utenforstående');
    INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}','${TENANT_A}'), ('${MEMBER}','${TENANT_A}'), ('${OTHER}','${TENANT_A}'), ('${OUTSIDER}','${TENANT_B}');
  `);
  appPool = createPool({ ...base, user: "jarvis_sf6_scope", password: "pw2" });
  appPool.on("error", () => undefined);
  queue = new PgTaskQueue(appPool);
  const policy = { authorize: async () => ({ decision: "ALLOW" as const, reason: "ok" }) };
  service = new TaskService(appPool, queue, policy as never, { mayReadAllTasks: (id) => id.person_id === OWNER && id.delegation_id === undefined });
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

describe("PgTaskQueue.ownerOf mot ekte tabell", () => {
  it("gir kontraktens eier, og null for ukjent jobb-id", async () => {
    const job = contractFor(MEMBER, TENANT_A);
    await queue.enqueue(TENANT_A, job);
    expect(await queue.ownerOf(TENANT_A, job.task_id)).toBe(MEMBER);
    expect(await queue.ownerOf(TENANT_A, "task-finnes-ikke")).toBeNull();
  });

  it("ser ikke en jobb i en annen tenant (radnivåsikkerhet)", async () => {
    const job = contractFor(OUTSIDER, TENANT_B);
    await queue.enqueue(TENANT_B, job);
    expect(await queue.ownerOf(TENANT_B, job.task_id)).toBe(OUTSIDER);
    expect(await queue.ownerOf(TENANT_A, job.task_id)).toBeNull();
  });
});

describe("TaskService.get mot ekte kø", () => {
  it("en person leser sin egen jobb, men ikke en annens (samme svar som for en jobb som ikke finnes)", async () => {
    const mine = contractFor(MEMBER, TENANT_A);
    const theirs = contractFor(OTHER, TENANT_A);
    await queue.enqueue(TENANT_A, mine);
    await queue.enqueue(TENANT_A, theirs);
    const own = await service.get(identity(MEMBER, TENANT_A), mine.task_id);
    expect(own.ok).toBe(true);
    const foreign = await service.get(identity(MEMBER, TENANT_A), theirs.task_id);
    const missing = await service.get(identity(MEMBER, TENANT_A), "task-finnes-ikke");
    expect(foreign).toEqual({ ok: false, reason: "task_not_found" });
    expect(missing).toEqual(foreign);
  });

  it("eieren leser alle jobber i egen tenant, men ikke en jobb i en annen tenant", async () => {
    const inOwnTenant = contractFor(MEMBER, TENANT_A);
    const inOtherTenant = contractFor(OUTSIDER, TENANT_B);
    await queue.enqueue(TENANT_A, inOwnTenant);
    await queue.enqueue(TENANT_B, inOtherTenant);
    expect((await service.get(identity(OWNER, TENANT_A), inOwnTenant.task_id)).ok).toBe(true);
    expect(await service.get(identity(OWNER, TENANT_A), inOtherTenant.task_id)).toEqual({ ok: false, reason: "task_not_found" });
  });

  it("en delegert identitet regnes ikke som eieren", async () => {
    const job = contractFor(MEMBER, TENANT_A);
    await queue.enqueue(TENANT_A, job);
    const delegatedOwner = identity(OWNER, TENANT_A, { delegation_id: "dlg-sf6-scope-0001" });
    expect(await service.get(delegatedOwner, job.task_id)).toEqual({ ok: false, reason: "task_not_found" });
  });
});

describe("TaskService.submit og create med en delegert identitet", () => {
  it("avvises FØR køen og står i revisjonssporet; samme kall uten delegasjon lagrer jobben", async () => {
    const delegatedCaller = identity(OWNER, TENANT_A, { delegation_id: "dlg-sf6-scope-0002" });
    const denied = contractFor(OWNER, TENANT_A);
    expect(await service.submit(delegatedCaller, denied)).toEqual({ ok: false, reason: "delegated_submit_denied" });
    expect(await service.create(delegatedCaller, "et mål")).toEqual({ ok: false, reason: "delegated_submit_denied" });
    const stored = await adminPool.query("SELECT task_id FROM tasks WHERE task_id = $1", [denied.task_id]);
    expect(stored.rowCount).toBe(0);
    const audit = await adminPool.query("SELECT type, reason FROM audit_events WHERE tenant_id = $1 AND reason = 'delegated_submit_denied'", [TENANT_A]);
    expect(audit.rows.length).toBeGreaterThanOrEqual(2);
    expect(audit.rows.every((r: { type: string }) => r.type === "task.rejected")).toBe(true);

    const accepted = contractFor(OWNER, TENANT_A);
    expect((await service.submit(identity(OWNER, TENANT_A), accepted)).ok).toBe(true);
    expect((await adminPool.query("SELECT owner_person_id FROM tasks WHERE task_id = $1", [accepted.task_id])).rows[0]).toEqual({ owner_person_id: OWNER });
  });
});
