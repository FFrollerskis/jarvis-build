import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { AiEgressCheck, AiEgressPort, AiEgressSubject, JobContract } from "@jarvis/contracts";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, OwnerControls, PolicyGateway } from "@jarvis/policy";
import { createCodingHandler, type ArtifactStore, type ClaimedTask, type CodingAgentAdapter, type JobContext, type SandboxRunner } from "@jarvis/tasks";

/**
 * WP-MC6b (K3): den DIREKTE nøkkelveien for kodeagenten (nøkkelen i sandbox-env, utenom ModelGateway) går gjennom AI-grensen FØR nøkkelen leses og før sandboxen finnes. Nektet (`enforce`) = jobben feiler `ai_egress_denied` uten å
 * lese nøkkelen; med reléet spørres porten i stedet på hvert kall i gatewayen (`wpmc6b-gateway-egress`); uten opsjonen uendret.
 */
const identity = { person_id: "person-owner", tenant_id: "tenant-a", memory_space_id: "personal", session_id: "s-mc6b", device_id: "dev-pc", channel: "web", auth_strength: "active" } as const;
const URL = "https://github.com/example-org/mc6b-coding.git";

class StopRunner implements SandboxRunner {
  readonly name = "mc6b-stop";
  created = 0;
  async create(): Promise<never> {
    this.created += 1;
    throw new Error("sandbox_stop");
  }
}

function claimed(): ClaimedTask {
  const taskId = `task-mc6b-${randomBytes(4).toString("hex")}`;
  const contract = {
    task_id: taskId, owner_person_id: "person-owner", tenant_id: "tenant-a", goal: "mc6b egress", acceptance_criteria: ["fullforer"],
    input: { data: { repo_url: URL }, trust_level: "internal", provenance: "test" }, allowed_tools: ["github"], allowed_memory_spaces: ["personal"],
    allowed_network_targets: [], agent_profile: "coding", model_budget_ore: 1000, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 3
  } as JobContract;
  return { task_id: taskId, tenant_id: "tenant-a", contract, attempts: 1, checkpoint: null };
}
const jobContext: JobContext = { attempts: 1, checkpoint: null, saveCheckpoint: async () => undefined, assertNotCancelled: async () => undefined };

function setup(egress?: AiEgressPort, relay = false) {
  const runner = new StopRunner();
  const reads: string[] = [];
  const killSwitch = new KillSwitch();
  const controls = new OwnerControls(killSwitch);
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch, mandates: new Set(["git:push_branch"]), controls });
  const handler = createCodingHandler({
    sandbox: runner,
    agent: { name: "a", modify: async () => "" } as CodingAgentAdapter,
    artifacts: { save: async () => undefined, list: async () => [] } as unknown as ArtifactStore,
    policy, identityFor: () => identity, allowedRepos: ["example-org/mc6b-coding"],
    claudeCodeCredential: { secretProvider: { get: async (ref: string) => { reads.push(ref); return "k-synthetic"; } } },
    ...(egress ? { aiEgress: egress } : {}),
    ...(relay ? { modelRelay: { open: async () => { throw new Error("relay_stop"); } } as never } : {})
  });
  return { handler, runner, reads };
}

function port(block: boolean): { port: AiEgressPort; seen: Array<{ check: AiEgressCheck; subject: AiEgressSubject; surface: string }> } {
  const seen: Array<{ check: AiEgressCheck; subject: AiEgressSubject; surface: string }> = [];
  return {
    seen,
    port: {
      mode: block ? "enforce" : "observe",
      evaluate: async () => ({ block, allowed: !block, data_class: "S2" }),
      authorize: async (check, subject, context) => {
        seen.push({ check, subject, surface: context.surface });
        return { block, allowed: false, reason: "provider_terms_not_approved", data_class: "S2" };
      }
    }
  };
}

const run = async (h: ReturnType<typeof setup>): Promise<string> => h.handler(claimed(), jobContext).then(() => "ok", (e: Error) => e.message);

describe("WP-MC6b: kodeagentens direkte modellnøkkel", () => {
  it("enforce-nekt: jobben feiler ai_egress_denied; nøkkelen leses aldri og ingen sandbox opprettes", async () => {
    const p = port(true);
    const h = setup(p.port);
    expect(await run(h)).toBe("ai_egress_denied");
    expect(h.reads).toEqual([]);
    expect(h.runner.created).toBe(0);
    expect(p.seen).toHaveLength(1);
    expect(p.seen[0]).toMatchObject({ check: { tenant_id: "tenant-a", provider_id: "anthropic", service: "llm", locality: "external" }, subject: { tenant_id: "tenant-a", person_id: "person-owner" }, surface: "coding_agent" });
    expect(p.seen[0]!.check.sensitivity).toBeUndefined(); // udeklarert = S2
    expect(p.seen[0]!.subject.task_id).toMatch(/^task-mc6b-/);
  });

  it("observe: porten spørres, og jobben går videre som før", async () => {
    const p = port(false);
    const h = setup(p.port);
    expect(await run(h)).toBe("sandbox_stop");
    expect(p.seen).toHaveLength(1);
    expect(h.reads).toEqual(["ANTHROPIC_API_KEY"]);
    expect(h.runner.created).toBe(1);
  });

  it("uten opsjonen (flagg av) spørres ingenting; med relé spørres porten ikke her (gatewayen gjør det)", async () => {
    const off = setup();
    expect(await run(off)).toBe("sandbox_stop");
    expect(off.reads).toEqual(["ANTHROPIC_API_KEY"]);
    const p = port(true);
    const relayed = setup(p.port, true);
    expect(await run(relayed)).not.toBe("ai_egress_denied");
    expect(p.seen).toEqual([]);
    expect(relayed.reads).toEqual([]);
  });
});
