import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { JobContract } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import {
  InProcessWorker, PgTaskQueue, createCodingHandler, type ArtifactStore, type ClaimedTask, type CodingAgentAdapter, type JobContext, type SandboxRunner
} from "@jarvis/tasks";

/**
 * WP-SECFIX7 M6 (F5 I-2): en kodejobb starter aldri flere ganger enn `max_attempts`. Køen gir ETT forsøk ekstra etter en utløpt lease (`claim_next_task`, D-446): handleren nekter det forsøket FØR credential, sandbox
 * og agent, så en krasjet worker kan aldri få agenten (og modellbudsjettet) kjørt en gang til.
 */

const TENANT = "tenant-secfix7-attempts";

const contract = (maxAttempts: number): JobContract => ({
  task_id: `task-${randomUUID()}`, owner_person_id: "person-secfix7", tenant_id: TENANT, goal: "forsøksgrense",
  acceptance_criteria: ["fullfører"], input: { data: { repo_url: "https://github.com/acme/widget" }, trust_level: "internal", provenance: "test" },
  allowed_tools: ["github"], allowed_memory_spaces: ["personal"], allowed_network_targets: [], agent_profile: "coding",
  model_budget_ore: 1000, retry_policy: { max_attempts: maxAttempts, backoff_seconds: 0 }, max_steps: 3
});

/** Teller hva handleren faktisk rører. `create` kaster en merkelig feil: kom handleren så langt, ble forsøket IKKE nektet. */
function spies() {
  const seen = { sandboxCreates: 0, agentRuns: 0, keyReads: 0, revocationChecks: 0 };
  const runner: SandboxRunner = {
    name: "spy",
    create: async () => {
      seen.sandboxCreates += 1;
      throw new Error("sandbox_reached");
    }
  };
  const agent: CodingAgentAdapter = {
    name: "spy-agent",
    modify: async () => {
      seen.agentRuns += 1;
      return "";
    }
  };
  const handler = createCodingHandler({
    sandbox: runner,
    agent,
    artifacts: { save: async () => undefined, list: async () => [] } as unknown as ArtifactStore,
    policy: new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), mandates: new Set(["git:push_branch"]) }),
    identityFor: (t) => ({ person_id: t.contract.owner_person_id, tenant_id: t.tenant_id, memory_space_id: "personal", session_id: "s-secfix7", device_id: "jarvis-core", channel: "system", auth_strength: "active" }),
    claudeCodeCredential: {
      secretProvider: { get: async () => { seen.keyReads += 1; return "fake-value-for-test"; } },
      isRevoked: async () => { seen.revocationChecks += 1; return false; }
    }
  });
  return { seen, handler };
}

const ctxWith = (attempts: number): JobContext => ({ attempts, checkpoint: null, saveCheckpoint: async () => undefined, assertNotCancelled: async () => undefined });
const claimedWith = (maxAttempts: number): ClaimedTask => {
  const job = contract(maxAttempts);
  return { task_id: job.task_id, tenant_id: TENANT, contract: job, attempts: 1, checkpoint: null };
};

describe("M6: handleren nekter forsøk utover max_attempts før den rører noe", () => {
  for (const [maxAttempts, attempts] of [[1, 2], [2, 3], [3, 4]] as const) {
    it(`max_attempts=${maxAttempts}, forsøk ${attempts}: nektet uten sandbox, agent eller nøkkellesing`, async () => {
      const { seen, handler } = spies();
      await expect(handler(claimedWith(maxAttempts), ctxWith(attempts))).rejects.toThrow("coding_job_attempts_exhausted");
      expect(seen).toEqual({ sandboxCreates: 0, agentRuns: 0, keyReads: 0, revocationChecks: 0 });
    });
  }

  for (const [maxAttempts, attempts] of [[1, 1], [3, 3]] as const) {
    it(`max_attempts=${maxAttempts}, forsøk ${attempts}: ikke nektet (når sandboxen)`, async () => {
      const { seen, handler } = spies();
      await expect(handler(claimedWith(maxAttempts), ctxWith(attempts))).rejects.toThrow("sandbox_reached");
      expect(seen.sandboxCreates).toBe(1);
    });
  }

  it("manglende/ugyldig retry_policy regnes som 1 (samme regel som køens SQL)", async () => {
    const { handler } = spies();
    const job = claimedWith(1);
    const broken = { ...job, contract: { ...job.contract, retry_policy: undefined as unknown as JobContract["retry_policy"] } };
    await expect(handler(broken, ctxWith(2))).rejects.toThrow("coding_job_attempts_exhausted");
    await expect(handler(broken, ctxWith(1))).rejects.toThrow("sandbox_reached");
  });
});

describe("M6 flyt: krasjet worker + ekte kø (claim_next_task) kjører ikke agenten en gang til", () => {
  let stop: (() => Promise<void>) | undefined;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let queue: PgTaskQueue;

  beforeAll(async () => {
    const dir = await mkdtemp(join(tmpdir(), "jarvis-pg-secfix7a-"));
    const leased = await startLeasedEmbeddedPostgres((port) => new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false }));
    stop = leased.stop;
    await leased.postgres.createDatabase("jarvis_test");
    const base = { host: "127.0.0.1", port: leased.port, database: "jarvis_test" };
    adminPool = new pg.Pool({ ...base, user: "postgres", password: "pw" });
    adminPool.on("error", () => undefined);
    await runMigrations(adminPool);
    await adminPool.query("CREATE ROLE jarvis_secfix7a LOGIN PASSWORD 'pw2'");
    await adminPool.query("GRANT jarvis_app TO jarvis_secfix7a");
    await adminPool.query(`
      INSERT INTO tenants (tenant_id, name, kind) VALUES ('${TENANT}','SECFIX7','person');
      INSERT INTO people (person_id, display_name) VALUES ('person-secfix7','Eier');
      INSERT INTO person_tenants (person_id, tenant_id) VALUES ('person-secfix7','${TENANT}');
    `);
    appPool = createPool({ ...base, user: "jarvis_secfix7a", password: "pw2" });
    appPool.on("error", () => undefined);
    queue = new PgTaskQueue(appPool);
  }, 240_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    await stop?.();
  }, 120_000);

  it("krasj etter claim: det ekstra forsøket ender 'failed' med coding_job_attempts_exhausted, uten ny sandbox eller agent", async () => {
    const job = contract(1);
    await queue.enqueue(TENANT, job);
    // Workeren som «kjørte agenten» krasjer: claim uten complete/fail, og leasen utløper.
    expect((await queue.claimNext("worker-krasjet", 60, ["coding"]))?.task_id).toBe(job.task_id);
    await adminPool.query("UPDATE tasks SET lease_expires_at = now() - interval '1 second' WHERE task_id = $1", [job.task_id]);

    const { seen, handler } = spies();
    const second = new InProcessWorker(queue);
    second.register("coding", handler);
    expect(await second.tick()).toBe(job.task_id);

    const row = (await adminPool.query<{ status: string; attempts: number; last_error: string | null }>("SELECT status, attempts, last_error FROM tasks WHERE task_id = $1", [job.task_id])).rows[0]!;
    expect(row).toMatchObject({ status: "failed", attempts: 2, last_error: "coding_job_attempts_exhausted" });
    expect(seen).toEqual({ sandboxCreates: 0, agentRuns: 0, keyReads: 0, revocationChecks: 0 });
    expect(await second.tick()).toBeNull();
  }, 60_000);
});
