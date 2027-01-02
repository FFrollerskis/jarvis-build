// WP-DX1b del a: produsenten `TaskCompleted` mot ekte Postgres: innholdet i konvolutten, utvalget (CI1a sine regler), tenantfilteret og at en feil i produsenten aldri rører jobben.
import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { legacySpanToW3c, legacyTraceToW3c, TaskCompletedPayloadSchema, type JobContract } from "@jarvis/contracts";
import { appendEventV2, createPool, runMigrations, withTenantTransaction } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { PgTaskQueue } from "@jarvis/tasks";
import { createTaskEventHooks } from "../src/event-backbone.ts";

const T = "tenant-prod";
const EXTERN = "tenant-ekstern";
const OWNER = "person-prod-owner";

let stop: (() => Promise<void>) | undefined;
let admin: pg.Pool;
let app: pg.Pool;
const lines: string[] = [];
let queue: PgTaskQueue;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-dx1b-prod-"));
  const leased = await startLeasedEmbeddedPostgres((port) =>
    new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false })
  );
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  admin = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  admin.on("error", () => undefined);
  await runMigrations(admin);
  await admin.query("CREATE ROLE jarvis_dx1b_prod LOGIN PASSWORD 'pw2'");
  await admin.query("GRANT jarvis_app TO jarvis_dx1b_prod");
  for (const tenant of [T, EXTERN]) await admin.query("INSERT INTO tenants (tenant_id, name, kind) VALUES ($1, $1, 'person')", [tenant]);
  await admin.query("INSERT INTO people (person_id, display_name) VALUES ($1, 'Eier')", [OWNER]);
  for (const tenant of [T, EXTERN]) await admin.query("INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2)", [OWNER, tenant]);
  app = createPool({ ...base, user: "jarvis_dx1b_prod", password: "pw2" });
  queue = new PgTaskQueue(app, createTaskEventHooks({ ownerTenants: [T], log: (line) => lines.push(line) }));
}, 240_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await stop?.();
}, 120_000);

interface Shape {
  tenant?: string;
  profile?: JobContract["agent_profile"];
  spaces?: string[];
  tools?: string[];
  data?: JobContract["input"]["data"];
  goal?: string;
  attempts?: number;
}

const contract = (shape: Shape = {}): JobContract => ({
  task_id: `task-${randomUUID()}`, owner_person_id: OWNER, tenant_id: shape.tenant ?? T, goal: shape.goal ?? "Planlegg hagearbeidet til helgen",
  acceptance_criteria: ["fullfører"], input: { data: shape.data ?? {}, trust_level: "internal", provenance: "test" },
  allowed_tools: shape.tools ?? [], allowed_memory_spaces: shape.spaces ?? ["personal"], allowed_network_targets: [], agent_profile: shape.profile ?? "executive",
  model_budget_ore: 100, retry_policy: { max_attempts: shape.attempts ?? 1, backoff_seconds: 0 }, max_steps: 3
});

/** Enqueue og claim AKKURAT denne jobben (andre ventende jobber av profilen fullføres uten hendelseskrok). */
async function running(shape: Shape = {}, edit?: (taskId: string) => Promise<unknown>): Promise<{ taskId: string; workerId: string; tenant: string }> {
  const plain = new PgTaskQueue(app);
  const job = contract(shape);
  await plain.enqueue(job.tenant_id, job);
  await edit?.(job.task_id);
  const workerId = `w-${randomUUID()}`;
  for (;;) {
    const row = await plain.claimNext(workerId, 60, ["executive", "coding", "research", "verifier", "mystery"]);
    if (row === null) throw new Error("claim_failed");
    if (row.task_id === job.task_id) return { taskId: job.task_id, workerId, tenant: job.tenant_id };
    await plain.complete(row.tenant_id, row.task_id, workerId, {});
  }
}

interface Event {
  event_id: string;
  envelope_version: number;
  type: string;
  source: string;
  actor_ref: string;
  person_id: string | null;
  task_id: string;
  session_id: string | null;
  trust_level: string;
  trace_id: string;
  span_id: string;
  idempotency_key: string;
  memory_space_id: string | null;
  payload: Record<string, unknown>;
  occurred_at: Date;
  component_id: string;
}

const eventsFor = async (taskId: string): Promise<Event[]> =>
  (await admin.query("SELECT * FROM events WHERE task_id = $1 ORDER BY seq", [taskId])).rows as Event[];

const finishedAt = async (taskId: string): Promise<string> => ((await admin.query("SELECT finished_at FROM tasks WHERE task_id = $1", [taskId])).rows[0].finished_at as Date).toISOString();

describe("TaskCompleted: konvolutten", () => {
  it("fullført jobb gir én hendelse i samme transaksjon, med kun referanser og lukkede verdier", async () => {
    const job = await running({ goal: "Bestill hemmelig-canary-mål til hytta" });
    expect(await queue.complete(T, job.taskId, job.workerId, { text: "canary-resultat-tekst" })).toBe(true);
    const events = await eventsFor(job.taskId);
    expect(events).toHaveLength(1);
    const e = events[0]!;
    const done = await finishedAt(job.taskId);
    expect(e).toMatchObject({
      envelope_version: 2, type: "TaskCompleted", source: "core.tasks", component_id: "core.tasks", actor_ref: "service:core.tasks", person_id: null, task_id: job.taskId, session_id: null,
      trust_level: "internal", trace_id: legacyTraceToW3c(`task:${job.taskId}`), span_id: legacySpanToW3c(`task:${job.taskId}:completed`), idempotency_key: `task:${job.taskId}:completed`,
      memory_space_id: "personal"
    });
    expect(e.occurred_at.toISOString()).toBe(done);
    expect(e.payload).toEqual({ task_family: "agent.mutating", outcome: "UNKNOWN", outcome_ref: { kind: "task", id: job.taskId }, risk_class: "D", completed_at: done });
    expect(TaskCompletedPayloadSchema.safeParse(e.payload).success).toBe(true);
    const row = JSON.stringify((await admin.query("SELECT row_to_json(events)::text AS t FROM events WHERE task_id = $1", [job.taskId])).rows[0].t);
    expect(row).not.toMatch(/canary|hytta/);
  });

  it("utfall: feilet siste forsøk = FAILED, avbrutt = ABORTED; et nytt forsøk gir ingen hendelse; familie og risiko følger profilen", async () => {
    const failing = await running({ profile: "research", attempts: 2, spaces: ["business", "project"] });
    expect(await queue.fail(T, failing.taskId, failing.workerId, "canary-feiltekst 1")).toBe("created");
    expect(await eventsFor(failing.taskId)).toEqual([]);
    const plain = new PgTaskQueue(app);
    expect((await plain.claimNext(failing.workerId, 60, ["research"]))?.task_id).toBe(failing.taskId);
    expect(await queue.fail(T, failing.taskId, failing.workerId, "canary-feiltekst 2")).toBe("failed");
    const [failed] = await eventsFor(failing.taskId);
    expect([failed!.payload["outcome"], failed!.payload["task_family"], failed!.payload["risk_class"], failed!.memory_space_id]).toEqual(["FAILED", "agent.readonly", "A", "project"]);
    expect(JSON.stringify(failed!.payload)).not.toContain("canary");

    const cancelled = await running({ profile: "verifier", spaces: ["home"] });
    expect(await queue.markCancelled(T, cancelled.taskId, cancelled.workerId)).toBe(true);
    const pending = contract({ spaces: ["shared"] });
    await new PgTaskQueue(app).enqueue(T, pending);
    expect(await queue.requestCancel(T, pending.task_id, OWNER)).toBe("cancelled");
    for (const [taskId, space] of [[cancelled.taskId, "home"], [pending.task_id, "shared"]] as const) {
      const [e] = await eventsFor(taskId);
      expect([e!.payload["outcome"], e!.memory_space_id, e!.span_id]).toEqual(["ABORTED", space, legacySpanToW3c(`task:${taskId}:cancelled`)]);
    }
  });

  it("ukjent familie (profil utenfor registeret) gir family UNKNOWN og risikoklasse D", async () => {
    const job = await running({}, (taskId) => admin.query("UPDATE tasks SET contract = jsonb_set(contract, '{agent_profile}', '\"mystery\"') WHERE task_id = $1", [taskId]));
    await queue.complete(T, job.taskId, job.workerId, {});
    const [e] = await eventsFor(job.taskId);
    expect([e!.payload["task_family"], e!.payload["risk_class"]]).toEqual(["UNKNOWN", "D"]);
  });

  it("samme overgang to ganger gir `duplicate` (ingen ny rad, ingen logglinje); annet innhold på samme nøkkel logges som lukket konfliktkode og feiler ikke", async () => {
    const job = await running();
    await queue.complete(T, job.taskId, job.workerId, {});
    const hooks = createTaskEventHooks({ ownerTenants: [T], log: (line) => lines.push(line) });
    const before = lines.length;
    await withTenantTransaction(app, T, (client) => hooks.onTerminal(client, { tenantId: T, taskId: job.taskId, status: "completed" }));
    expect(await eventsFor(job.taskId)).toHaveLength(1);
    expect(lines.slice(before)).toEqual([]);

    const clash = await running();
    const key = `task:${clash.taskId}:completed`;
    await appendEventV2(app, {
      event_id: randomUUID(), event_type: "TaskCompleted", payload_schema_version: "1.0.0", trace_id: legacyTraceToW3c("annet"), span_id: legacySpanToW3c("annet"), tenant_id: T,
      actor_ref: "service:core.tasks", source_system: "core.tasks", task_id: clash.taskId, occurred_at: new Date().toISOString(), dedupe_key: key, trust_level: "internal",
      payload: { task_family: "UNKNOWN", outcome: "UNKNOWN", outcome_ref: { kind: "task", id: clash.taskId }, risk_class: "D", completed_at: new Date().toISOString() }
    });
    expect(await queue.complete(T, clash.taskId, clash.workerId, {})).toBe(true);
    expect(await eventsFor(clash.taskId)).toHaveLength(1);
    expect(lines.slice(before).map((l) => JSON.parse(l))).toEqual([{ msg: "task_event_conflict", reason: "content_differs", status: "completed" }]);
  });

  it("en jobb-id som ikke kan representeres i en konvolutt hoppes over med lukket kode; jobben fullføres", async () => {
    const plain = new PgTaskQueue(app);
    const job = { ...contract(), task_id: `jobb med mellomrom ${randomUUID()}` };
    await plain.enqueue(T, job);
    const workerId = "w-uvanlig";
    for (;;) {
      const row = await plain.claimNext(workerId, 60, ["executive"]);
      if (row?.task_id === job.task_id) break;
      if (row === null) throw new Error("claim_failed");
      await plain.complete(row.tenant_id, row.task_id, workerId, {});
    }
    const before = lines.length;
    expect(await queue.complete(T, job.task_id, workerId, {})).toBe(true);
    expect((await admin.query("SELECT 1 FROM events WHERE type = 'TaskCompleted' AND task_id = $1", [job.task_id])).rowCount).toBe(0);
    expect(lines.slice(before).map((l) => JSON.parse(l))).toEqual([{ msg: "task_event_skipped", reason: "task_id_not_representable", status: "completed" }]);
  });
});

describe("utvalget: slettet, helse, begrenset eller ukjent område og eksterne tenanter gir ingen hendelse", () => {
  const excluded: Array<[string, Shape, (((taskId: string) => Promise<unknown>) | undefined)?, Record<string, unknown>?]> = [
    ["helse", { spaces: ["personal", "health"] }],
    ["gjesterom", { spaces: ["guest"] }],
    ["ukjent område", { spaces: ["kjeller"] }],
    ["bestilt fra en låst tur", { data: { restricted_origin: true } }],
    ["bestilt fra en tur med merkede rader", { data: { history_origin: "locked" } }],
    ["resultatet er merket begrenset", {}, undefined, { text: "ok", restricted: true }],
    ["svaret har helseinnhold", {}, undefined, { text: "Legen sier at blodtrykket er høyt og at medisinen må justeres" }],
    ["verktøyet er utelatt fra læring", { tools: ["health.get_health_summary"] }],
    // Samme form som slettingen selv lager (`jsonb_build_object('erased', true, 'agent_profile', ...)`).
    ["slettet (tømt) kontrakt", {}, (taskId) => admin.query("UPDATE tasks SET contract = jsonb_build_object('erased', true, 'agent_profile', contract->'agent_profile') WHERE task_id = $1", [taskId])]
  ];
  for (const [name, shape, edit, result] of excluded) {
    it(`${name}`, async () => {
      const job = await running(shape, edit);
      expect(await queue.complete(T, job.taskId, job.workerId, result ?? {})).toBe(true);
      expect(await eventsFor(job.taskId)).toEqual([]);
    });
  }

  it("feilteksten med helseinnhold utelater også (samme regel som erfaringsregisteret)", async () => {
    const job = await running();
    expect(await queue.fail(T, job.taskId, job.workerId, "Legen sier at blodtrykket er høyt og at medisinen må justeres")).toBe("failed");
    expect(await eventsFor(job.taskId)).toEqual([]);
  });

  it("en fullført sletting etter at jobben ble opprettet undertrykker hendelsen (person og område); en eldre sletting gjør det ikke", async () => {
    const erase = (scope: "person" | "memory_space", summary: Record<string, string>, at: string) =>
      admin.query(
        `INSERT INTO erasure_requests (request_id, tenant_id, scope_type, scope_summary, status, started_at, completed_at) VALUES ($1, $2, $3, $4::jsonb, 'completed', ${at}, ${at})`,
        [`er-${randomUUID()}`, T, scope, JSON.stringify(summary)]
      );
    const older = await running({ spaces: ["business"] });
    await erase("memory_space", { memory_space_id: "business" }, "now() - interval '1 day'");
    await queue.complete(T, older.taskId, older.workerId, {});
    expect(await eventsFor(older.taskId)).toHaveLength(1);

    const space = await running({ spaces: ["project"] });
    await erase("memory_space", { memory_space_id: "project" }, "now() + interval '1 minute'");
    await queue.complete(T, space.taskId, space.workerId, {});
    expect(await eventsFor(space.taskId)).toEqual([]);

    const person = await running({ spaces: ["home"] });
    await erase("person", { person_id: OWNER }, "now() + interval '1 minute'");
    await queue.complete(T, person.taskId, person.workerId, {});
    expect(await eventsFor(person.taskId)).toEqual([]);
    await admin.query("DELETE FROM erasure_requests WHERE tenant_id = $1", [T]);
  });

  it("ekstern tenant (ikke blant eierens) får aldri en hendelse, og egen tenant ser ikke den andres", async () => {
    const foreign = await running({ tenant: EXTERN });
    expect(await queue.complete(EXTERN, foreign.taskId, foreign.workerId, {})).toBe(true);
    expect(await eventsFor(foreign.taskId)).toEqual([]);
    const own = await running();
    await queue.complete(T, own.taskId, own.workerId, {});
    const seenByOther = await withTenantTransaction(app, EXTERN, (client) => client.query("SELECT 1 FROM events WHERE task_id = $1", [own.taskId]));
    expect(seenByOther.rowCount).toBe(0);
  });
});

describe("en feil i produsenten rører aldri jobben", () => {
  it("en database-feil i hendelsesskrivingen ruller kun kroken tilbake: jobben er fullført og committet, og kun lukkede koder logges", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await admin.query(`CREATE FUNCTION dx1b_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'innhold-som-ikke-skal-logges'; END $$`);
    await admin.query("CREATE TRIGGER dx1b_refuse_trg BEFORE INSERT ON events FOR EACH ROW EXECUTE FUNCTION dx1b_refuse()");
    try {
      const job = await running();
      const before = lines.length;
      expect(await queue.complete(T, job.taskId, job.workerId, { ok: true })).toBe(true);
      expect((await admin.query("SELECT status FROM tasks WHERE task_id = $1", [job.taskId])).rows[0].status).toBe("completed");
      expect(await eventsFor(job.taskId)).toEqual([]);
      const logged = [...lines.slice(before), ...errors.mock.calls.map((c) => String(c[0]))].join("\n");
      expect(logged).toContain("task_terminal_hook_failed");
      expect(logged).not.toContain("innhold-som-ikke-skal-logges");
    } finally {
      await admin.query("DROP TRIGGER dx1b_refuse_trg ON events");
      await admin.query("DROP FUNCTION dx1b_refuse()");
      errors.mockRestore();
    }
  });
});
