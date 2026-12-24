import { describe, expect, it } from "vitest";
import type { JobContract } from "@jarvis/contracts";
import { InProcessWorker, type ClaimedTask, type WorkflowAdapter } from "../src/index.ts";

/**
 * WP-SECFIX4b: `InProcessWorker.drain(limit, mayContinue)`. En drain-runde tar opptil `limit` oppgaver etter hverandre og hver oppgave kan ta minutter. Den valgfrie porten `mayContinue` spørres FØR hvert nytt claim ETTER det første (kalleren har selv
 * bestemt at runden starter), slik at en nødbrems som slås på midt i runden stanser de neste claimene. Ingen database: køen er en minnekø som teller claim. Det som vises:
 *  - utelatt port = uendret atferd (alle køede oppgaver tas, opptil `limit`), og en port som svarer `true` hele veien gir samme resultat;
 *  - stengt port midt i runden: ingen nye claim (oppgavene blir stående i køen), og runden returnerer antallet som faktisk kjørte;
 *  - alt som ikke er nøyaktig `true` (annet svar, avvisning, synkron kast) stopper runden (fail closed);
 *  - den første oppgaven er kallerens avgjørelse (porten spørres ikke før den), og en oppgave som allerede kjører avbrytes ikke;
 *  - overlappvernet (D-393) og `limit` gjelder som før.
 */
function contract(id: string): JobContract {
  return {
    task_id: id, owner_person_id: "person-x", tenant_id: "tenant-x", goal: "test", acceptance_criteria: ["ok"], input: { data: {}, trust_level: "internal", provenance: "test" },
    allowed_tools: [], allowed_memory_spaces: ["personal"], allowed_network_targets: [], agent_profile: "executive", model_budget_ore: 0, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 1
  };
}

/** En minnekø: `claimNext` gir neste ventende oppgave og teller claim. Resten er minimale stubber. */
function memoryQueue(ids: string[]): { queue: WorkflowAdapter; claims: string[]; completed: string[]; waiting: () => string[] } {
  const pending = ids.map((id) => contract(id));
  const claims: string[] = [];
  const completed: string[] = [];
  const queue: WorkflowAdapter = {
    enqueue: async () => undefined,
    claimNext: async (): Promise<ClaimedTask | null> => {
      const next = pending.shift();
      if (next === undefined) return null;
      claims.push(next.task_id);
      return { task_id: next.task_id, tenant_id: next.tenant_id, contract: next, attempts: 1, checkpoint: null };
    },
    saveCheckpoint: async () => true,
    complete: async (_tenant, taskId) => { completed.push(taskId); return true; },
    fail: async () => "failed",
    markCancelled: async () => true,
    renewLease: async () => true,
    get: async () => null,
    requestCancel: async () => "not_cancellable",
    isCancelRequested: async () => false
  };
  return { queue, claims, completed, waiting: () => pending.map((p) => p.task_id) };
}

function workerOn(ids: string[], onRun?: (taskId: string) => Promise<void> | void) {
  const q = memoryQueue(ids);
  const worker = new InProcessWorker(q.queue, 60);
  const started: string[] = [];
  worker.register("executive", async (task) => { started.push(task.task_id); await onRun?.(task.task_id); return { ok: true }; });
  return { worker, started, ...q };
}

describe("drain: valgfri port mayContinue", () => {
  it("utelatt port: alle køede oppgaver tas (opptil limit), uendret", async () => {
    const w = workerOn(["t1", "t2", "t3"]);
    expect(await w.worker.drain()).toBe(3);
    expect(w.started).toEqual(["t1", "t2", "t3"]);
    const limited = workerOn(["a", "b", "c", "d"]);
    expect(await limited.worker.drain(2)).toBe(2);
    expect(limited.waiting()).toEqual(["c", "d"]);
  });

  it("åpen port hele veien gir samme resultat, og porten spørres før hvert claim ETTER det første (3 oppgaver + tom kø = 3 spørsmål)", async () => {
    const w = workerOn(["t1", "t2", "t3"]);
    let asked = 0;
    expect(await w.worker.drain(10, async () => { asked += 1; return true; })).toBe(3);
    expect(w.started).toEqual(["t1", "t2", "t3"]);
    expect(asked).toBe(3);
  });

  it("stengt port midt i runden: de neste oppgavene claimes ikke og blir stående i køen; runden returnerer antallet som kjørte", async () => {
    let open = true;
    const w = workerOn(["t1", "t2", "t3", "t4"], (id) => { if (id === "t1") open = false; }); // bryteren slås på mens første oppgave kjører
    expect(await w.worker.drain(10, async () => open)).toBe(1);
    expect(w.started).toEqual(["t1"]);
    expect(w.claims).toEqual(["t1"]);
    expect(w.waiting()).toEqual(["t2", "t3", "t4"]);
    expect(w.completed, "oppgaven som allerede kjørte fullførte (den avbrytes ikke herfra)").toEqual(["t1"]);
    open = true;
    expect(await w.worker.drain(10, async () => open), "tar igjen i neste runde når porten er åpen").toBe(3);
    expect(w.started).toEqual(["t1", "t2", "t3", "t4"]);
  });

  for (const [navn, gate] of [
    ["false", async () => false],
    ["undefined", async () => undefined as unknown as boolean],
    ["strengen «true»", async () => "true" as unknown as boolean],
    ["1", async () => 1 as unknown as boolean],
    ["en avvist port", async () => { throw new Error("gate_down"); }],
    ["en port som kaster synkront", () => { throw new Error("gate_sync"); }]
  ] as const) {
    it(`fail closed: porten svarer ${navn} etter første oppgave: kun den første kjører`, async () => {
      const w = workerOn(["t1", "t2", "t3"]);
      expect(await w.worker.drain(10, gate as () => Promise<boolean>)).toBe(1);
      expect(w.claims).toEqual(["t1"]);
      expect(w.waiting()).toEqual(["t2", "t3"]);
    });
  }

  it("den første oppgaven er kallerens avgjørelse: porten spørres ikke før første claim (en port som alltid sier nei slipper likevel én oppgave gjennom)", async () => {
    const w = workerOn(["t1", "t2"]);
    let asked = 0;
    expect(await w.worker.drain(10, async () => { asked += 1; return false; })).toBe(1);
    expect(asked).toBe(1); // spurt ÉN gang: etter første oppgave, før den andre
    expect(w.claims).toEqual(["t1"]);
  });

  it("overlappvernet gjelder som før: en drain som pågår gir 0 til et nytt kall, også med port", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const w = workerOn(["t1"], async () => { await gate; });
    const first = w.worker.drain(10, async () => true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await w.worker.drain(10, async () => true)).toBe(0);
    release?.();
    expect(await first).toBe(1);
  });
});
