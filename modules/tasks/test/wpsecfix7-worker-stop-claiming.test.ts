import { describe, expect, it } from "vitest";
import { InProcessWorker, type WorkflowAdapter } from "@jarvis/tasks";

/** WP-SECFIX7: en prosess som avslutter (SIGTERM) claimer ingen flere jobber; en ny jobb ville bare blitt avvist av det lukkende modellreléet og brukt et forsøk. */
describe("InProcessWorker.stopClaiming", () => {
  it("jobben som pågår fullføres, drain-løkka claimer ikke den neste, og senere kall claimer ingenting", async () => {
    let claims = 0;
    const completed: string[] = [];
    const queue = {
      claimNext: async () => ({ task_id: `task-${++claims}`, tenant_id: "tenant-test", attempts: 1, checkpoint: null, contract: { agent_profile: "p" } }),
      isCancelRequested: async () => false,
      complete: async (_tenant: string, taskId: string) => void completed.push(taskId)
    } as unknown as WorkflowAdapter;
    const worker = new InProcessWorker(queue);
    worker.register("p", async () => {
      worker.stopClaiming();
      return {};
    });
    expect(await worker.drain(10)).toBe(1);
    expect(await worker.drain(10)).toBe(0);
    expect({ claims, completed }).toEqual({ claims: 1, completed: ["task-1"] });
  });

  it("kommer signalet mens porten mellom to jobber leses, claimes ingen ny jobb selv om porten svarer ja", async () => {
    let claims = 0;
    const queue = {
      claimNext: async () => ({ task_id: `task-${++claims}`, tenant_id: "tenant-test", attempts: 1, checkpoint: null, contract: { agent_profile: "p" } }),
      isCancelRequested: async () => false,
      complete: async () => true
    } as unknown as WorkflowAdapter;
    const worker = new InProcessWorker(queue);
    worker.register("p", async () => ({}));
    const gate = async (): Promise<boolean> => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      worker.stopClaiming();
      return true;
    };
    expect(await worker.drain(10, gate)).toBe(1);
    expect(claims).toBe(1);
  });
});
