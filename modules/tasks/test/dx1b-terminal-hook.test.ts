// WP-DX1b: køens terminalkrok. Samme transaksjon som overgangen, eget savepoint, aldri en feil ut av kroken, ingen endring i kø-SQL uten krok.
import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobContract } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { PgTaskQueue, type TaskQueueHooks, type TerminalTransition } from "@jarvis/tasks";

const TENANT = "tenant-hook";
const OWNER = "person-hook-owner";

let stop: (() => Promise<void>) | undefined;
let adminPool: pg.Pool;
let appPool: pg.Pool;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-dx1b-hook-"));
  const leased = await startLeasedEmbeddedPostgres((port) =>
    new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false })
  );
  stop = leased.stop;
  await leased.postgres.createDatabase("jarvis_test");
  const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
  adminPool = new pg.Pool({ ...base, user: "postgres", password: "pw" });
  adminPool.on("error", () => undefined);
  await runMigrations(adminPool);
  await adminPool.query("CREATE ROLE jarvis_dx1b_hook LOGIN PASSWORD 'pw2'");
  await adminPool.query("GRANT jarvis_app TO jarvis_dx1b_hook");
  await adminPool.query(`INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}', 'Hook', 'person')`);
  await adminPool.query(`INSERT INTO people (person_id, display_name) VALUES ('${OWNER}', 'Eier')`);
  await adminPool.query(`INSERT INTO person_tenants (person_id, tenant_id) VALUES ('${OWNER}', '${TENANT}')`);
  appPool = createPool({ ...base, user: "jarvis_dx1b_hook", password: "pw2" });
}, 240_000);

afterAll(async () => {
  await appPool?.end();
  await adminPool?.end();
  await stop?.();
}, 120_000);

beforeEach(() => {
  vi.restoreAllMocks();
});

const contract = (maxAttempts = 1): JobContract => ({
  task_id: `task-${randomUUID()}`, owner_person_id: OWNER, tenant_id: TENANT, goal: "krok",
  acceptance_criteria: ["fullfører"], input: { data: {}, trust_level: "internal", provenance: "test" },
  allowed_tools: [], allowed_memory_spaces: ["personal"], allowed_network_targets: [], agent_profile: "executive",
  model_budget_ore: 1000, retry_policy: { max_attempts: maxAttempts, backoff_seconds: 0 }, max_steps: 3
});

/** Kroken som husker hva den ble kalt med, og hva den så i SIN transaksjon. */
function recordingHooks(seen: Array<TerminalTransition & { statusInTx: string; statusOutside: string }>): TaskQueueHooks {
  return {
    async onTerminal(client, transition) {
      const inTx = await client.query("SELECT status FROM tasks WHERE task_id = $1", [transition.taskId]);
      const outside = await adminPool.query("SELECT status FROM tasks WHERE task_id = $1", [transition.taskId]);
      seen.push({ ...transition, statusInTx: String(inTx.rows[0]?.status), statusOutside: String(outside.rows[0]?.status) });
    }
  };
}

const statusOf = async (taskId: string): Promise<string> => String((await adminPool.query("SELECT status FROM tasks WHERE task_id = $1", [taskId])).rows[0]?.status);

/** Enqueue + claim uten krok, så kroken kun ser selve overgangen under test. */
async function claimed(maxAttempts = 1): Promise<{ taskId: string; workerId: string }> {
  const plain = new PgTaskQueue(appPool);
  const job = contract(maxAttempts);
  await plain.enqueue(TENANT, job);
  const workerId = `w-${randomUUID()}`;
  // claim_next_task tar en vilkårlig eldste jobb av profilen: kjør til vår egen jobb er tatt (andre testers rester er terminale).
  for (;;) {
    const row = await plain.claimNext(workerId, 60, ["executive"]);
    if (row === null) throw new Error("claim_failed");
    if (row.task_id === job.task_id) return { taskId: job.task_id, workerId };
    await plain.complete(row.tenant_id, row.task_id, workerId, {});
  }
}

describe("kroken kjører kun på en overgang som faktisk traff, i samme transaksjon", () => {
  it("complete: kroken ser 'completed' i sin transaksjon mens andre tilkoblinger fortsatt ser 'running', og får tenant, jobb og status", async () => {
    const seen: Array<TerminalTransition & { statusInTx: string; statusOutside: string }> = [];
    const queue = new PgTaskQueue(appPool, recordingHooks(seen));
    const { taskId, workerId } = await claimed();
    expect(await queue.complete(TENANT, taskId, workerId, { ok: true })).toBe(true);
    expect(seen).toEqual([{ tenantId: TENANT, taskId, status: "completed", statusInTx: "completed", statusOutside: "running" }]);
    expect(await statusOf(taskId)).toBe("completed");
  });

  it("complete med feil worker treffer ingen rad og kaller ikke kroken", async () => {
    const seen: Array<TerminalTransition & { statusInTx: string; statusOutside: string }> = [];
    const queue = new PgTaskQueue(appPool, recordingHooks(seen));
    const { taskId } = await claimed();
    expect(await queue.complete(TENANT, taskId, "w-noen-andre", {})).toBe(false);
    expect(seen).toEqual([]);
    expect(await statusOf(taskId)).toBe("running");
    await new PgTaskQueue(appPool).requestCancel(TENANT, taskId);
  });

  it("fail med nytt forsøk kaller IKKE kroken; siste forsøk (failed) gjør det", async () => {
    const seen: Array<TerminalTransition & { statusInTx: string; statusOutside: string }> = [];
    const queue = new PgTaskQueue(appPool, recordingHooks(seen));
    const { taskId, workerId } = await claimed(2);
    expect(await queue.fail(TENANT, taskId, workerId, "første")).toBe("created");
    expect(seen).toEqual([]);
    const again = await new PgTaskQueue(appPool).claimNext(workerId, 60, ["executive"]);
    expect(again?.task_id).toBe(taskId);
    expect(await queue.fail(TENANT, taskId, workerId, "andre")).toBe("failed");
    expect(seen.map((s) => [s.taskId, s.status, s.statusInTx])).toEqual([[taskId, "failed", "failed"]]);
  });

  it("fail uten eid rad er stale og kaller ikke kroken", async () => {
    const seen: Array<TerminalTransition & { statusInTx: string; statusOutside: string }> = [];
    const queue = new PgTaskQueue(appPool, recordingHooks(seen));
    const { taskId, workerId } = await claimed();
    expect(await queue.fail(TENANT, taskId, `${workerId}-x`, "ikke min")).toBe("stale");
    expect(seen).toEqual([]);
    await queue.complete(TENANT, taskId, workerId, {});
  });

  it("markCancelled kaller kroken med cancelled, og bare når raden traff", async () => {
    const seen: Array<TerminalTransition & { statusInTx: string; statusOutside: string }> = [];
    const queue = new PgTaskQueue(appPool, recordingHooks(seen));
    const { taskId, workerId } = await claimed();
    expect(await queue.markCancelled(TENANT, taskId, "w-feil")).toBe(false);
    expect(seen).toEqual([]);
    expect(await queue.markCancelled(TENANT, taskId, workerId)).toBe(true);
    expect(seen.map((s) => [s.taskId, s.status])).toEqual([[taskId, "cancelled"]]);
    expect(await statusOf(taskId)).toBe("cancelled");
  });

  it("requestCancel: direkte kansellering kaller kroken; en løpende jobb (bare flagget), en ferdig jobb og feil eier gjør det ikke", async () => {
    const seen: Array<TerminalTransition & { statusInTx: string; statusOutside: string }> = [];
    const queue = new PgTaskQueue(appPool, recordingHooks(seen));
    const pending = contract();
    await queue.enqueue(TENANT, pending);
    expect(await queue.requestCancel(TENANT, pending.task_id, "person-annen")).toBe("not_cancellable");
    expect(seen).toEqual([]);
    expect(await queue.requestCancel(TENANT, pending.task_id, OWNER)).toBe("cancelled");
    expect(seen.map((s) => [s.taskId, s.status])).toEqual([[pending.task_id, "cancelled"]]);
    expect(await queue.requestCancel(TENANT, pending.task_id, OWNER)).toBe("not_cancellable");
    const { taskId, workerId } = await claimed();
    expect(await queue.requestCancel(TENANT, taskId)).toBe("requested");
    await queue.markCancelled(TENANT, taskId, workerId);
    expect(seen.map((s) => s.taskId)).toEqual([pending.task_id, taskId]);
  });
});

describe("en feilende krok stopper eller feiler ALDRI overgangen", () => {
  /** Kroken skriver først, feiler så: skrivingen skal rulles tilbake, statusen skal bli stående. */
  const badHooks = (fail: (client: pg.PoolClient) => Promise<unknown>): TaskQueueHooks => ({
    async onTerminal(client, { taskId }) {
      await client.query("UPDATE tasks SET goal = 'skrevet av kroken' WHERE task_id = $1", [taskId]);
      await fail(client);
    }
  });
  const goalOf = async (taskId: string): Promise<string> => String((await adminPool.query("SELECT goal FROM tasks WHERE task_id = $1", [taskId])).rows[0]?.goal);
  const loggedLines = (spy: { mock: { calls: unknown[][] } }): string[] => spy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("task_terminal_hook_failed"));

  it("ugyldig SQL i kroken: jobben er fullført og committet, krokens egen skriving er rullet tilbake, og bare en lukket kode logges", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const queue = new PgTaskQueue(appPool, badHooks((client) => client.query("SELECT * FROM finnes_ikke_hemmelig")));
    const { taskId, workerId } = await claimed();
    expect(await queue.complete(TENANT, taskId, workerId, { ok: true })).toBe(true);
    expect(await statusOf(taskId)).toBe("completed");
    expect(await goalOf(taskId)).toBe("krok");
    const lines = loggedLines(errors);
    expect(lines.map((l) => JSON.parse(l))).toEqual([{ msg: "task_terminal_hook_failed", task_id: taskId, status: "completed", code: "42P01" }]);
    expect(lines.join("")).not.toContain("finnes_ikke_hemmelig");
  });

  it("et vanlig unntak (uten SQLSTATE) gir code null, og feilteksten logges aldri", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const queue = new PgTaskQueue(appPool, badHooks(() => Promise.reject(new Error("verdi-som-ikke-skal-logges"))));
    const { taskId, workerId } = await claimed();
    expect(await queue.complete(TENANT, taskId, workerId, {})).toBe(true);
    expect(await statusOf(taskId)).toBe("completed");
    expect(loggedLines(errors).map((l) => JSON.parse(l).code)).toEqual([null]);
    expect(errors.mock.calls.flat().map(String).join("")).not.toContain("verdi-som-ikke-skal-logges");
  });

  it("samme vern gjelder fail, markCancelled og direkte kansellering", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const queue = new PgTaskQueue(appPool, badHooks((client) => client.query("SELECT 1/0")));
    const a = await claimed();
    expect(await queue.fail(TENANT, a.taskId, a.workerId, "x")).toBe("failed");
    const b = await claimed();
    expect(await queue.markCancelled(TENANT, b.taskId, b.workerId)).toBe(true);
    const pending = contract();
    await queue.enqueue(TENANT, pending);
    expect(await queue.requestCancel(TENANT, pending.task_id)).toBe("cancelled");
    expect([await statusOf(a.taskId), await statusOf(b.taskId), await statusOf(pending.task_id)]).toEqual(["failed", "cancelled", "cancelled"]);
  });

  it("en treg krok avbrytes av statement_timeout, jobben committes", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const queue = new PgTaskQueue(appPool, badHooks((client) => client.query("SELECT pg_sleep(30)")));
    const { taskId, workerId } = await claimed();
    const started = Date.now();
    expect(await queue.complete(TENANT, taskId, workerId, {})).toBe(true);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(await statusOf(taskId)).toBe("completed");
  }, 30_000);

  it("en krok som venter på en annens radlås gir seg etter lock_timeout, jobben committes", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { taskId, workerId } = await claimed();
    const victim = contract();
    await new PgTaskQueue(appPool).enqueue(TENANT, victim);
    const holder = await adminPool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM tasks WHERE task_id = $1 FOR UPDATE", [victim.task_id]);
      const queue = new PgTaskQueue(appPool, { async onTerminal(client) { await client.query("UPDATE tasks SET goal = 'x' WHERE task_id = $1", [victim.task_id]); } });
      const started = Date.now();
      expect(await queue.complete(TENANT, taskId, workerId, {})).toBe(true);
      expect(Date.now() - started).toBeLessThan(4_500);
      expect(await statusOf(taskId)).toBe("completed");
      expect(loggedLines(errors).map((l) => JSON.parse(l).code)).toEqual(["55P03"]);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
  }, 30_000);
});

describe("uten krok er kø-SQL uendret", () => {
  /** En pool-erstatning som husker hver setning klienten får. */
  function recordingPool(statements: string[]): pg.Pool {
    return {
      query: (...args: unknown[]) => (appPool.query as (...a: unknown[]) => unknown)(...args),
      connect: async () => {
        const client = await appPool.connect();
        return {
          query: (text: string, values?: unknown[]) => {
            statements.push(text.replace(/\s+/g, " ").trim().split(" ").slice(0, 2).join(" "));
            return client.query(text, values);
          },
          release: () => client.release()
        };
      }
    } as unknown as pg.Pool;
  }

  it("complete, fail, markCancelled og requestCancel sender kun BEGIN/set_config/SELECT/UPDATE/COMMIT: ingen savepoint, ingen SET LOCAL", async () => {
    const statements: string[] = [];
    const queue = new PgTaskQueue(recordingPool(statements));
    const a = await claimed();
    await queue.complete(TENANT, a.taskId, a.workerId, {});
    const b = await claimed();
    await queue.fail(TENANT, b.taskId, b.workerId, "x");
    const c = await claimed();
    await queue.markCancelled(TENANT, c.taskId, c.workerId);
    const pending = contract();
    await new PgTaskQueue(appPool).enqueue(TENANT, pending);
    await queue.requestCancel(TENANT, pending.task_id);
    const tx = (body: string[]) => ["BEGIN", "SELECT set_config('jarvis.tenant_id',", ...body, "COMMIT"];
    expect(statements).toEqual([...tx(["UPDATE tasks"]), ...tx(["SELECT attempts,", "UPDATE tasks"]), ...tx(["UPDATE tasks"]), ...tx(["UPDATE tasks"])]);
  });
});
