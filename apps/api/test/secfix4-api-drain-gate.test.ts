import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { JobContract } from "@jarvis/contracts";
import { InProcessWorker, type ClaimedTask, type WorkflowAdapter } from "@jarvis/tasks";
import { executiveDrainTick } from "../src/kill-switch-brake.ts";

/**
 * WP-SECFIX4b: api-prosessens egen drenering (kun med JARVIS_API_DRAINS_EXECUTIVE=true) leser nødbremsen før hvert nytt claim i en runde, slik worker-containeren gjør. Drener-argumentet hentes ORDRETT fra `main.ts` og kjøres med ekte
 * `executiveDrainTick` og ekte `InProcessWorker` mot en minnekø; bryteren slås på mens den første oppgaven kjører.
 */
const MAIN = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");

function drainArgumentFromMain(): string {
  const found = /executiveDrainTick\(killSwitch, (.+?), \(err\) => console\.error\(/.exec(MAIN);
  expect(found, "main.ts bygger dreneringstikket med executiveDrainTick(killSwitch, <drener>, ...)").not.toBeNull();
  return found![1]!;
}

function memoryQueue(ids: string[]): { queue: WorkflowAdapter; waiting: () => number } {
  const pending: JobContract[] = ids.map((id) => ({
    task_id: id, owner_person_id: "person-x", tenant_id: "tenant-x", goal: "test", acceptance_criteria: ["ok"], input: { data: {}, trust_level: "internal", provenance: "test" },
    allowed_tools: [], allowed_memory_spaces: ["personal"], allowed_network_targets: [], agent_profile: "executive", model_budget_ore: 0, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 1
  }));
  const queue: WorkflowAdapter = {
    enqueue: async () => undefined,
    claimNext: async (): Promise<ClaimedTask | null> => {
      const next = pending.shift();
      return next === undefined ? null : { task_id: next.task_id, tenant_id: next.tenant_id, contract: next, attempts: 1, checkpoint: null };
    },
    saveCheckpoint: async () => true,
    complete: async () => true,
    fail: async () => "failed",
    markCancelled: async () => true,
    renewLease: async () => true,
    get: async () => null,
    requestCancel: async () => "not_cancellable",
    isCancelRequested: async () => false
  };
  return { queue, waiting: () => pending.length };
}

describe("api-prosessens drenering: bremsen leses før hvert claim i en runde", () => {
  it("bryter slått på mens første oppgave kjører: ingen nye claim i samme runde, og køen tas igjen når bryteren er av", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    let active = false;
    const q = memoryQueue(["t1", "t2", "t3"]);
    const worker = new InProcessWorker(q.queue, 60);
    const started: string[] = [];
    worker.register("executive", async (task) => { started.push(task.task_id); if (task.task_id === "t1") active = true; return { ok: true }; });

    const drain = new Function("worker", `return (${drainArgumentFromMain()});`)(worker) as (mayContinue: () => Promise<boolean>) => Promise<number>;
    let round: Promise<number> | undefined;
    const tick = executiveDrainTick({ isActiveDurable: async () => active }, (mayContinue) => (round = drain(mayContinue)), (err) => { throw err; });

    tick();
    await vi.waitFor(() => expect(round).toBeDefined());
    expect(await round!).toBe(1);
    expect(started).toEqual(["t1"]);
    expect(q.waiting()).toBe(2);

    active = false;
    round = undefined;
    tick();
    await vi.waitFor(() => expect(round).toBeDefined());
    expect(await round!).toBe(2);
    expect(started).toEqual(["t1", "t2", "t3"]);
  });
});
