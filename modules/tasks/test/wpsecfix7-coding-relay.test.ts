import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import {
  ClaudeCodeAgent, MODEL_RELAY_PREFLIGHT_SCRIPT, ProcessSandboxRunner, assertModelRelayReady, createCodingHandler,
  type ArtifactStore, type ClaimedTask, type CodingAgentAdapter, type CodingAgentContext, type CodingAgentExec, type CodingModelRelay, type ExecResult, type Sandbox, type SandboxRunner
} from "@jarvis/tasks";
import { GITHUB_SHAPED_URL, SLUG, SpyRunner, branchExists, claimed, identity, jobContext, makeKey, makeOrigin, type Call } from "./support/secfix3-job-harness.ts";

/**
 * WP-SECFIX7 M1/M2 i kodejobben: med modellrelé leses modellnøkkelen aldri, billetten finnes bare i env på agentens egne kall (og skanningen av det agenten etterlot), sandboxen må bevise at reléet er eneste vei til
 * modellen FØR agenten kjører, og billetten trekkes tilbake når agenten er ferdig. Ekte git og ekte `ProcessSandboxRunner`; reléet er en falsk port, leverandøren finnes ikke. Verdier bygges ved kjøring.
 */

const makeTicket = (): string => `jrt_${makeKey(22).slice(0, 43)}`;
const isPreflight = (call: { command: string; args: string[] }): boolean => call.command === "node" && call.args[1] === MODEL_RELAY_PREFLIGHT_SCRIPT;
const PREFLIGHT_OK: ExecResult = { code: 0, stdout: "HEALTH:204\nCONNECT:403\nDONE\n", stderr: "" };

/** Slik vertsrunneren gjør: alle env-verdier (også per kall) redigeres ut av stdout/stderr før workeren ser dem. */
const redacting: SandboxRunner = {
  name: "redacting",
  async create(jobEnv): Promise<Sandbox> {
    const inner = await new ProcessSandboxRunner().create(jobEnv);
    const seen = new Set<string>(Object.values(jobEnv ?? {}));
    return {
      workdir: inner.workdir,
      exec: async (command, args, timeoutMs, extraEnv) => {
        for (const value of Object.values(extraEnv ?? {})) seen.add(value);
        const out = await inner.exec(command, args, timeoutMs, extraEnv);
        const clean = (text: string): string => [...seen].filter((v) => v.length >= 8).reduce((t, v) => t.split(v).join("[REDACTED]"), text);
        return { code: out.code, stdout: clean(out.stdout), stderr: clean(out.stderr ?? "") };
      },
      dispose: () => inner.dispose()
    };
  }
};

interface Rig {
  events: string[];
  ticket: string;
  relay: CodingModelRelay;
  opens: Array<{ task_id: string; budget_ore: number; tenant_id: string; person_id: string }>;
  keyReads: number;
  runner: SpyRunner;
  handler: ReturnType<typeof createCodingHandler>;
  saved: Array<{ kind: string; content: string }>;
  origin: string;
  agentContext: CodingAgentContext | undefined;
}

function rig(options: {
  agent?: (exec: CodingAgentExec, r: Rig) => Promise<string | void>;
  relay?: boolean;
  openError?: string;
  preflight?: ExecResult;
  inner?: SandboxRunner;
  testCommand?: string[];
} = {}): Rig {
  const ticket = makeTicket();
  const events: string[] = [];
  const origin = makeOrigin(true);
  const r = { events, ticket, opens: [], keyReads: 0, saved: [], origin, agentContext: undefined } as unknown as Rig;
  r.relay = {
    open: async (input) => {
      r.opens.push({ task_id: input.task_id, budget_ore: input.budget_ore, tenant_id: input.identity.tenant_id, person_id: input.identity.person_id });
      events.push("open");
      if (options.openError) throw new Error(options.openError);
      return { ticket, model: "claude-test-model", close: async () => { events.push("close"); } };
    }
  };
  r.runner = new SpyRunner(options.inner ?? new ProcessSandboxRunner(), origin);
  r.runner.answer = (call: Call) => {
    if (isPreflight(call)) {
      events.push("preflight");
      return options.preflight ?? PREFLIGHT_OK;
    }
    if (call.command === "node" && call.args[0] === "-e" && call.args[1] === "process.exit(0)") events.push("tests");
    return undefined;
  };
  const agent: CodingAgentAdapter = {
    name: "secfix7-agent",
    modify: async (exec, _goal, context) => {
      events.push("agent");
      r.agentContext = context;
      const out = await options.agent?.(exec, r);
      await exec("node", ["-e", "require('fs').writeFileSync('CHANGES.md', 'endret')"]);
      return typeof out === "string" ? out : "endret CHANGES.md";
    }
  };
  const killSwitch = new KillSwitch();
  r.handler = createCodingHandler({
    sandbox: r.runner,
    agent,
    artifacts: { save: async (_t: string, _task: string, kind: string, _n: string, content: string) => { r.saved.push({ kind, content }); }, list: async () => [] } as unknown as ArtifactStore,
    policy: new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch, mandates: new Set(["git:push_branch"]) }),
    identityFor: () => identity,
    allowedRepos: [SLUG],
    claudeCodeCredential: { secretProvider: { get: async () => { r.keyReads += 1; return "fake-vendor-value-for-test"; } } },
    ...(options.relay === false ? {} : { modelRelay: r.relay })
  });
  return r;
}

const run = (r: Rig, task: ClaimedTask = claimed()) => r.handler(task, jobContext);
const withBudget = (task: ClaimedTask, budget: number): ClaimedTask => ({ ...task, contract: { ...task.contract, model_budget_ore: budget } });
const envNames = (call: Call): string[] => Object.keys(call.env ?? {});
const carries = (call: Call, value: string): boolean => Object.values(call.env ?? {}).includes(value) || call.args.some((a) => a.includes(value));

describe("kodejobb med modellrelé", () => {
  it("nøkkelen leses aldri, sandboxen får den ikke, og billetten står kun på agentens kall, preflighten og skanningen", async () => {
    const r = rig();
    const task = claimed();
    const result = (await run(r, task)) as { commit_sha: string };
    expect(result.commit_sha).toMatch(/^[0-9a-f]{40}$/);
    expect(r.keyReads).toBe(0);
    expect(r.runner.createdEnvs).toEqual([{}]);
    expect(r.opens).toEqual([{ task_id: task.task_id, budget_ore: 1000, tenant_id: "tenant-a", person_id: "person-owner" }]);
    const agentCalls = r.runner.calls.filter((c) => c.command === "node" && c.args[1]?.includes("CHANGES.md"));
    expect(agentCalls).toHaveLength(1);
    expect(agentCalls[0]!.env).toEqual({ ANTHROPIC_API_KEY: r.ticket });
    // Alt annet enn agentens kall, preflighten og eksakt-skanningen (node -e <skript> <json>) går uten billett: git, tester og push.
    for (const call of r.runner.calls) {
      const allowed = isPreflight(call) || agentCalls.includes(call) || (call.command === "node" && call.args.length === 3 && call.args[0] === "-e");
      if (!allowed) expect(carries(call, r.ticket), call.args.join(" ").slice(0, 80)).toBe(false);
      expect(call.args.join(" ")).not.toContain(r.ticket);
    }
    const tests = r.runner.calls.find((c) => c.command === "node" && c.args[1] === "process.exit(0)")!;
    expect(envNames(tests)).toEqual([]);
    expect(r.events).toEqual(["open", "preflight", "agent", "close", "tests", "close"]);
    expect(r.agentContext?.model).toBe("claude-test-model");
  });

  it("uten relé er oppførselen uendret: nøkkelen leses inn i jobb-env, ingen preflight, ingen billett, ingen modell til agenten", async () => {
    const r = rig({ relay: false });
    await run(r);
    expect(r.keyReads).toBe(1);
    expect(r.runner.createdEnvs).toEqual([{ ANTHROPIC_API_KEY: "fake-vendor-value-for-test" }]);
    expect(r.opens).toEqual([]);
    expect(r.events).toEqual(["agent", "tests"]);
    expect(r.agentContext?.model).toBeUndefined();
    expect(r.runner.calls.some(isPreflight)).toBe(false);
  });

  it("modellbudsjett 0 stopper før billett, nøkkel og sandbox", async () => {
    const r = rig();
    await expect(run(r, withBudget(claimed(), 0))).rejects.toThrow("coding_job_model_budget_zero");
    expect([r.opens.length, r.keyReads, r.runner.createdEnvs.length, r.events.length]).toEqual([0, 0, 0, 0]);
  });

  it("en stengt port ved utstedelsen stopper jobben før sandboxen finnes", async () => {
    const r = rig({ openError: "job_model_relay_refused:kill_switch_active" });
    await expect(run(r)).rejects.toThrow("job_model_relay_refused:kill_switch_active");
    expect(r.runner.createdEnvs).toEqual([]);
    expect(r.events).toEqual(["open"]);
  });

  const broken: Array<[string, ExecResult, string]> = [
    ["reléet svarer ikke", { code: 0, stdout: "HEALTH:0\nCONNECT:403\nDONE\n", stderr: "" }, "job_model_relay_unavailable health=0"],
    ["vertssiden mangler relé-seksjonen", { code: 0, stdout: "HEALTH:405\nCONNECT:200\nDONE\n", stderr: "" }, "job_model_relay_unavailable health=405"],
    ["leverandøren kan fortsatt nås direkte", { code: 0, stdout: "HEALTH:204\nCONNECT:200\nDONE\n", stderr: "" }, "job_model_relay_unavailable vendor_connect=200"],
    ["skriptet feilet", { code: 1, stdout: "HEALTH:204\nCONNECT:403\nDONE\n", stderr: "" }, "job_model_relay_unavailable"],
    ["avkortet utskrift", { code: 0, stdout: "HEALTH:204\n", stderr: "" }, "job_model_relay_unavailable"],
    ["ingen proxy i sandboxen", { code: 0, stdout: "NOPROXY\n", stderr: "" }, "job_model_relay_unavailable"],
    ["ekstra linjer", { code: 0, stdout: "HEALTH:204\nCONNECT:403\nDONE\nHEALTH:204\n", stderr: "" }, "job_model_relay_unavailable"]
  ];
  it.each(broken)("preflight - %s: agenten kjøres ikke, billetten trekkes tilbake", async (_name, preflight, message) => {
    const r = rig({ preflight });
    const task = claimed();
    await expect(run(r, task)).rejects.toThrow(message);
    expect(r.events).not.toContain("agent");
    expect(r.events).toContain("close");
    expect(branchExists(r.origin, task.task_id)).toBe(false);
  });

  it("agenten feiler: billetten trekkes tilbake, og den gjengis aldri i feilen", async () => {
    const r = rig({ agent: async (_exec, me) => { throw new Error(`claude_code_cli_failed: nøkkel ${me.ticket} avvist`); } });
    const error = await run(r).then(() => null, (e: Error) => e);
    expect(error?.message).toContain("[REDACTED]");
    expect(error?.message).not.toContain(r.ticket);
    expect(r.events).toEqual(["open", "preflight", "agent", "close", "close"]);
  });

  it("agenten skriver billetten inn i en fil: jobben stoppes før commit og push, også når runneren redigerer den ut av all utdata", async () => {
    for (const inner of [undefined, redacting]) {
      const r = rig({ agent: async (exec) => { await exec("node", ["-e", "require('fs').writeFileSync('leak.txt', process.env.ANTHROPIC_API_KEY)"]); }, ...(inner ? { inner } : {}) });
      const task = claimed();
      const error = await run(r, task).then(() => null, (e: Error) => e);
      expect(error?.message).toMatch(/^secret_in_job_output file=(changes|leak\.txt) rule=jobenv:ANTHROPIC_API_KEY$/);
      // Den første skanningen stopper det FØR det finnes en commit (ikke bare den endelige, etterpå).
      expect(r.runner.calls.some((c) => c.command === "git" && c.args.includes("commit"))).toBe(false);
      expect(r.runner.push()).toBeUndefined();
      expect(branchExists(r.origin, task.task_id)).toBe(false);
    }
  });

  it("billetten kommer inn i commiten ETTER den første skanningen: den endelige skanningen stopper pushen, også når runneren redigerer utdata", async () => {
    const r = rig({ inner: redacting });
    r.runner.beforeCommit = async (exec) => {
      await exec("node", ["-e", `require('fs').writeFileSync('late.txt', '${r.ticket}')`]);
      await exec("git", ["add", "late.txt"]);
    };
    const task = claimed();
    const error = await run(r, task).then(() => null, (e: Error) => e);
    expect(error?.message).toMatch(/^secret_in_job_output file=(changes|late\.txt) rule=jobenv:ANTHROPIC_API_KEY$/);
    expect(r.runner.push()).toBeUndefined();
    expect(branchExists(r.origin, task.task_id)).toBe(false);
  });

  it("`GITHUB_SHAPED_URL` står uendret i kontrakten (kontroll av oppsettet)", () => {
    expect(claimed().contract.input.data).toMatchObject({ repo_url: GITHUB_SHAPED_URL });
  });
});

describe("ClaudeCodeAgent", () => {
  it("gir modellen til CLI-en med --model; uten modell er argumentene uendret", async () => {
    const argvs: string[][] = [];
    const exec: CodingAgentExec = async (_bin, args) => { argvs.push(args); return { code: 0, stdout: JSON.stringify({ result: "ok" }), stderr: "" }; };
    const agent = new ClaudeCodeAgent("claude-bin");
    await agent.modify(exec, "mål", { redact: (t) => t, model: "claude-sonnet-5-5" });
    await agent.modify(exec, "mål", { redact: (t) => t });
    expect(argvs[0]!.slice(-2)).toEqual(["--model", "claude-sonnet-5-5"]);
    expect(argvs[1]).not.toContain("--model");
  });
});

/** Selve preflight-skriptet mot en falsk proxy: det kjører `node` med kun `HTTP_PROXY` og billetten i env. */
describe("preflight-skriptet", () => {
  async function fakeProxy(healthStatus: number, connectStatus: number) {
    const seen: Array<{ method: string; url: string; ticket: unknown }> = [];
    const server = createServer((req, res) => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", ticket: req.headers["x-api-key"] });
      res.writeHead(healthStatus);
      res.end();
    });
    server.on("connect", (req, socket) => {
      seen.push({ method: "CONNECT", url: req.url ?? "", ticket: undefined });
      socket.end(`HTTP/1.1 ${connectStatus} X\r\nContent-Length: 0\r\n\r\n`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
  }
  const runPreflight = async (proxyUrl: string, ticket: string): Promise<string | null> => {
    const sandbox = await new ProcessSandboxRunner().create({ HTTP_PROXY: proxyUrl });
    try {
      await assertModelRelayReady((command, args, timeoutMs) => sandbox.exec(command, args, timeoutMs, { ANTHROPIC_API_KEY: ticket }));
      return null;
    } catch (error) {
      return (error as Error).message;
    } finally {
      await sandbox.dispose();
    }
  };

  it("POST til reléets helsesti og CONNECT til leverandøren; 204 + 403 = klar", async () => {
    const ticket = makeTicket();
    const proxy = await fakeProxy(204, 403);
    try {
      expect(await runPreflight(proxy.url, ticket)).toBeNull();
      expect(proxy.seen).toEqual([
        { method: "POST", url: "http://jarvis-model-relay.internal/relay/health", ticket },
        { method: "CONNECT", url: "api.anthropic.com:443", ticket: undefined }
      ]);
    } finally {
      await proxy.close();
    }
  });

  it.each([
    [401, 403, "job_model_relay_unavailable health=401"],
    [204, 200, "job_model_relay_unavailable vendor_connect=200"],
    [204, 502, "job_model_relay_unavailable vendor_connect=502"]
  ])("helse %s og tunnel %s gir %s", async (health, connect, message) => {
    const proxy = await fakeProxy(health, connect);
    try {
      expect(await runPreflight(proxy.url, makeTicket())).toBe(message);
    } finally {
      await proxy.close();
    }
  });

  it("uten proxy i sandboxen: ikke tilgjengelig", async () => {
    const sandbox = await new ProcessSandboxRunner().create({});
    try {
      await expect(assertModelRelayReady((c, a, t) => sandbox.exec(c, a, t))).rejects.toThrow("job_model_relay_unavailable");
    } finally {
      await sandbox.dispose();
    }
  });
});
