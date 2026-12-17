import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { JobContract } from "@jarvis/contracts";
import { scanForSecrets } from "@jarvis/core";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, OwnerControls, PolicyGateway } from "@jarvis/policy";
import {
  ProcessSandboxRunner, createCodingHandler,
  type ArtifactStore, type ClaimedTask, type CodingAgentAdapter, type CodingAgentExec, type ExecResult, type JobContext, type Sandbox, type SandboxRunner
} from "@jarvis/tasks";

/**
 * WP-SECFIX3: stoppkontroller som faktisk stopper, for kodejobber.
 *  - Frys: en frossen `github` stopper kodejobben (policy-sporet bruker `git`; `git` er et kjent alias for `github`) - både ved jobbstart (ingen sandbox, ingen clone) og rett før push.
 *  - L3: en tilbakekalt modellnøkkel / pauset leverandør stopper jobben FØR sandboxen opprettes (nøkkelen legges i sandbox-env).
 *  - Hemmelighetsvakt: en hemmelighet i diff/PR-tekst/resultat stopper jobben FØR commit/push (`secret_in_job_output`), uten å nevne verdien.
 * Ekte `git` mot et lokalt bare-repo, ekte `ProcessSandboxRunner`, ekte `PolicyGateway` + `OwnerControls`; ingen nettverk og ingen Postgres.
 */

const GITHUB_SHAPED_URL = "https://github.com/example-org/secfix3-coding.git";
const SLUG = "example-org/secfix3-coding";
const identity = { person_id: "person-owner", tenant_id: "tenant-a", memory_space_id: "personal", session_id: "sess-secfix3", device_id: "dev-pc", channel: "web", auth_strength: "active" } as const;
let bareRepo = "";

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} feilet: ${result.stderr}`);
  return result.stdout.trim();
}

beforeAll(async () => {
  bareRepo = await mkdtemp(join(tmpdir(), "jarvis-secfix3-origin-"));
  git(bareRepo, "init", "--bare", "--initial-branch=main", ".");
  const seed = await mkdtemp(join(tmpdir(), "jarvis-secfix3-seed-"));
  git(seed, "init", "--initial-branch=main", ".");
  git(seed, "config", "user.email", "seed@test");
  git(seed, "config", "user.name", "seed");
  spawnSync("node", ["-e", "require('fs').writeFileSync('README.md','# repo')"], { cwd: seed });
  git(seed, "add", "-A");
  git(seed, "commit", "-m", "init");
  git(seed, "push", bareRepo, "main");
}, 120_000);

/** En kjørbar «leverandørnøkkel» uten leverandørform: bygges ved kjøring, aldri som literal i kilden. */
const makeKey = (bytes = 16): string => `k${randomBytes(bytes).toString("hex")}`;

interface Call { command: string; args: string[] }

/** Sandbox som redirigerer den github-formede URL-en til bare-repoet og husker alle kall. `hostGit` simulerer en vertsside runner (clone/publish skjer hos runneren). */
class SpyRunner implements SandboxRunner {
  readonly name = "secfix3-spy";
  readonly calls: Call[] = [];
  readonly publishes: Array<{ branch: string; expectedSha?: string }> = [];
  created = 0;
  checkouts = 0;
  readonly createdEnvs: Array<Record<string, string>> = [];
  readonly hostGit: boolean;
  constructor(private readonly inner: SandboxRunner, options: { hostGit?: boolean } = {}) { this.hostGit = options.hostGit === true; }
  async create(jobEnv?: Record<string, string>): Promise<Sandbox> {
    this.created += 1;
    this.createdEnvs.push({ ...(jobEnv ?? {}) });
    const sandbox = await this.inner.create(jobEnv);
    const exec = async (command: string, args: string[], timeoutMs?: number, extraEnv?: Record<string, string>): Promise<ExecResult> => {
      let rewritten = args.map((a) => (a === GITHUB_SHAPED_URL ? bareRepo : a));
      if (command === "git") {
        const idx = rewritten.findIndex((a) => a === "clone" || a === "push");
        if (idx >= 0) rewritten = [...rewritten.slice(0, idx), "-c", "protocol.file.allow=always", ...rewritten.slice(idx)];
      }
      this.calls.push({ command, args: rewritten });
      return sandbox.exec(command, rewritten, timeoutMs, extraEnv);
    };
    const base: Sandbox = { workdir: sandbox.workdir, exec, dispose: () => sandbox.dispose() };
    if (!this.hostGit) return base;
    return {
      ...base,
      gitCheckout: async () => {
        this.checkouts += 1;
        const cloned = await exec("git", ["clone", "--", bareRepo, "."]);
        if (cloned.code !== 0) throw new Error(`clone feilet: ${cloned.stderr}`);
        const head = await exec("git", ["rev-parse", "HEAD"]);
        return { headSha: head.stdout.trim(), baseBranch: "main" };
      },
      gitPublish: async (request) => {
        this.publishes.push({ branch: request.branch, ...(request.expectedSha ? { expectedSha: request.expectedSha } : {}) });
        return { branch: request.branch, commitSha: request.expectedSha ?? "", baseSha: "", commits: 1, filesChanged: 1 };
      }
    };
  }
  push(): Call | undefined { return this.calls.find((c) => c.args.includes("push")); }
  clone(): Call | undefined { return this.calls.find((c) => c.args.includes("clone")); }
}

/** Skriver en fil via node i sandboxen (agent-adapteren har kun `exec`). */
const writeFileViaNode = (exec: CodingAgentExec, file: string, js: string): Promise<ExecResult> | ExecResult => exec("node", ["-e", `require('fs').writeFileSync(${JSON.stringify(file)}, ${js})`]);

class ScriptAgent implements CodingAgentAdapter {
  readonly name = "secfix3-script-agent";
  runs = 0;
  constructor(private readonly script: (exec: CodingAgentExec) => Promise<string | void> | string | void = async () => undefined) {}
  async modify(exec: CodingAgentExec): Promise<string> {
    this.runs += 1;
    const described = await this.script(exec);
    await writeFileViaNode(exec, "CHANGES.md", "'endret'");
    return typeof described === "string" ? described : "endret CHANGES.md";
  }
}

function claimed(): ClaimedTask {
  const taskId = `task-secfix3-${randomBytes(4).toString("hex")}`;
  const contract = {
    task_id: taskId, owner_person_id: "person-owner", tenant_id: "tenant-a", goal: "secfix3 stoppkontroller", acceptance_criteria: ["fullforer"],
    input: { data: { repo_url: GITHUB_SHAPED_URL }, trust_level: "internal", provenance: "test" }, allowed_tools: ["github"], allowed_memory_spaces: ["personal"],
    allowed_network_targets: [], agent_profile: "coding", model_budget_ore: 1000, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 3
  } as JobContract;
  return { task_id: taskId, tenant_id: "tenant-a", contract, attempts: 1, checkpoint: null };
}

const jobContext: JobContext = { attempts: 1, checkpoint: null, saveCheckpoint: async () => undefined, assertNotCancelled: async () => undefined };

interface SavedArtifact { kind: string; name: string; content: string }

function setup(options: {
  /** En ferdig agent, eller en fabrikk som får de EKTE `OwnerControls` (slik at agenten kan fryse/tilbakekalle midt i jobben). */
  agent?: CodingAgentAdapter | ((controls: OwnerControls) => CodingAgentAdapter);
  hostGit?: boolean;
  credential?: { value: string; ref?: string; isRevoked?: (ref: string) => Promise<boolean>; onRead?: (ref: string) => void };
  prGateway?: { calls: number };
}) {
  const runner = new SpyRunner(new ProcessSandboxRunner(), options.hostGit ? { hostGit: true } : {});
  const killSwitch = new KillSwitch();
  const ownerControls = new OwnerControls(killSwitch);
  const agent = typeof options.agent === "function" ? options.agent(ownerControls) : (options.agent ?? new ScriptAgent());
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch, mandates: new Set(["git:push_branch"]), controls: ownerControls });
  const saved: SavedArtifact[] = [];
  const artifacts = { save: async (_t: string, _task: string, kind: string, name: string, content: string) => { saved.push({ kind, name, content }); }, list: async () => [] } as unknown as ArtifactStore;
  const credential = options.credential;
  const prGateway = options.prGateway;
  const handler = createCodingHandler({
    sandbox: runner, agent, artifacts, policy, identityFor: () => identity, allowedRepos: [SLUG],
    ...(credential ? {
      claudeCodeCredential: {
        secretProvider: { get: async (ref: string) => { credential.onRead?.(ref); return credential.value; } },
        ...(credential.ref ? { ref: credential.ref } : {}),
        ...(credential.isRevoked ? { isRevoked: credential.isRevoked } : {})
      }
    } : {}),
    ...(prGateway ? { github: { gateway: { execute: async () => { prGateway.calls += 1; throw new Error("pr_gateway_skal_ikke_kalles"); } } } } : {})
  });
  return { runner, handler, ownerControls, killSwitch, saved };
}

const branchExists = (taskId: string): boolean => git(bareRepo, "branch", "--list", `jarvis/${taskId}`) !== "";

// ---------------------------------------------------------------------------------------------------------------------------------
describe("frys: en frossen github stopper kodejobben (clone OG push)", () => {
  it("OwnerControls: git er et kjent alias for github (sync og durabel); uten frys er git ikke frosset", async () => {
    const controls = new OwnerControls(new KillSwitch());
    expect(controls.isFrozen("git")).toBe(false);
    expect(await controls.isFrozenDurable("git")).toBe(false);
    await controls.freezeConnectorDurable("github", "test");
    expect(controls.isFrozen("git")).toBe(true);
    expect(await controls.isFrozenDurable("git")).toBe(true);
    expect(controls.isFrozen("github")).toBe(true);
    await controls.unfreezeConnectorDurable("github");
    expect(controls.isFrozen("git")).toBe(false);
    expect(await controls.isFrozenDurable("git")).toBe(false);
    // Aliaset gjelder KUN git -> github: en frossen git frys ikke github-verktøyet.
    controls.freezeConnector("git");
    expect(controls.isFrozen("github")).toBe(false);
  });

  it("github frosset FØR jobben: policy_denied:connector_frozen, null sandbox.create, ingen clone, ingen jobb-branch", async () => {
    const { handler, runner, ownerControls } = setup({});
    await ownerControls.freezeConnectorDurable("github", "eier fryser github");
    const task = claimed();
    const error = await handler(task, jobContext).then(() => null, (err: Error) => err);
    expect(error?.message).toBe("policy_denied:connector_frozen");
    expect(runner.created).toBe(0);
    expect(runner.calls).toHaveLength(0);
    expect(branchExists(task.task_id)).toBe(false);
  }, 60_000);

  it("github frosset MIDT i jobben (etter clone, før push): ingen push, ingen jobb-branch i origin", async () => {
    const { handler, runner } = setup({ agent: (controls) => new ScriptAgent(async () => { await controls.freezeConnectorDurable("github", "frosset midt i jobben"); }) });
    const task = claimed();
    const error = await handler(task, jobContext).then(() => null, (err: Error) => err);
    expect(error?.message).toBe("policy_denied:connector_frozen");
    expect(runner.clone()).toBeDefined();
    expect(runner.push()).toBeUndefined();
    expect(branchExists(task.task_id)).toBe(false);
  }, 60_000);

  it("vertsside git (hostGit): frosset github gir null sandbox.create og null gitCheckout; frosset midt i jobben gir null gitPublish", async () => {
    const frozenFirst = setup({ hostGit: true });
    await frozenFirst.ownerControls.freezeConnectorDurable("github", "test");
    await expect(frozenFirst.handler(claimed(), jobContext)).rejects.toThrow("policy_denied:connector_frozen");
    expect(frozenFirst.runner.created).toBe(0);
    expect(frozenFirst.runner.checkouts).toBe(0);

    const mid = setup({ hostGit: true, agent: (controls) => new ScriptAgent(async () => { await controls.freezeConnectorDurable("github", "midt i jobben"); }) });
    await expect(mid.handler(claimed(), jobContext)).rejects.toThrow("policy_denied:connector_frozen");
    expect(mid.runner.checkouts).toBe(1);
    expect(mid.runner.publishes).toHaveLength(0);
  }, 60_000);

  it("ikke frosset: jobben fullføres og pusher (grunnlinje - samme oppsett uten frys)", async () => {
    const { handler, runner } = setup({});
    const task = claimed();
    const result = await handler(task, jobContext);
    expect(result["tests"]).toBe("passed");
    expect(runner.push()).toBeDefined();
    expect(branchExists(task.task_id)).toBe(true);
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("L3: tilbakekalt modellnøkkel / pauset leverandør stopper kodejobben FØR sandboxen opprettes", () => {
  it("revokert modellnøkkel: claude_code_credential_revoked, nøkkelen leses ikke, sandbox.create aldri kalt", async () => {
    const asked: string[] = [];
    let reads = 0;
    const { handler, runner } = setup({ credential: { value: makeKey(), isRevoked: async (ref) => { asked.push(ref); return true; }, onRead: () => { reads += 1; } } });
    await expect(handler(claimed(), jobContext)).rejects.toThrow("claude_code_credential_revoked");
    expect(asked).toEqual(["ANTHROPIC_API_KEY"]);
    expect(reads).toBe(0);
    expect(runner.created).toBe(0);
    expect(runner.calls).toHaveLength(0);
  }, 60_000);

  it("sjekken gjelder den KONFIGURERTE refen, ikke en hardkodet", async () => {
    const asked: string[] = [];
    const { handler, runner } = setup({ credential: { value: makeKey(), ref: "JARVIS_ANNEN_MODELLNOKKEL", isRevoked: async (ref) => { asked.push(ref); return false; } } });
    const result = await handler(claimed(), jobContext);
    expect(result["tests"]).toBe("passed");
    expect(asked[0]).toBe("JARVIS_ANNEN_MODELLNOKKEL");
    expect(Object.keys(runner.createdEnvs[0] ?? {})).toEqual(["JARVIS_ANNEN_MODELLNOKKEL"]);
  }, 60_000);

  it("en sjekk som selv feiler stopper lukket (uten kildens feilmelding), sandbox.create aldri kalt", async () => {
    const { handler, runner } = setup({ credential: { value: makeKey(), isRevoked: async () => { throw new Error("db nede: password authentication failed"); } } });
    const error = await handler(claimed(), jobContext).then(() => null, (err: Error) => err);
    expect(error?.message).toBe("claude_code_credential_revocation_check_failed");
    expect(runner.created).toBe(0);
  }, 60_000);

  it("tilbakekalt ETTER clone (før agenten kjører): agenten starter aldri og ingenting pushes", async () => {
    let revoked = false;
    const agent = new ScriptAgent();
    const { handler, runner } = setup({ agent, credential: { value: makeKey(), isRevoked: async () => revoked } });
    const task = claimed();
    // Tilbakekallingen skjer mens sandboxen settes opp: første sjekk (før create) er ren, den neste (før agenten) ikke.
    const originalCreate = runner.create.bind(runner);
    runner.create = async (env?: Record<string, string>) => { const sandbox = await originalCreate(env); revoked = true; return sandbox; };
    await expect(handler(task, jobContext)).rejects.toThrow("claude_code_credential_revoked");
    expect(agent.runs).toBe(0);
    expect(runner.push()).toBeUndefined();
    expect(branchExists(task.task_id)).toBe(false);
  }, 60_000);

  it("ikke tilbakekalt: jobben fullføres som før og nøkkelen når sandbox-env (grunnlinje)", async () => {
    const key = makeKey();
    const { handler, runner } = setup({ credential: { value: key, isRevoked: async () => false } });
    const result = await handler(claimed(), jobContext);
    expect(result["tests"]).toBe("passed");
    expect(runner.createdEnvs[0]).toEqual({ ANTHROPIC_API_KEY: key });
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("hemmelighetsvakt: hemmelighet i diff / PR-tekst / resultat stopper jobben FØR commit og push (secret_in_job_output)", () => {
  /** Felles forventninger for en blokkert jobb: riktig feilkode uten verdien, ingen push, ingen jobb-branch, ingen artefakter som kan bære verdien. */
  async function expectBlocked(harness: ReturnType<typeof setup>, task: ClaimedTask, values: string[], expectedFragment: RegExp) {
    const error = await harness.handler(task, jobContext).then(() => null, (err: Error) => err);
    expect(error, "jobben skulle feile").not.toBeNull();
    expect(error?.message).toMatch(/^secret_in_job_output file=/);
    expect(error?.message).toMatch(expectedFragment);
    // Arbeideren lagrer feilteksten via scanForSecrets (tasks.last_error): fil og regel må overleve den lagrede redigeringen uendret.
    expect(scanForSecrets(error?.message ?? "").text).toBe(error?.message);
    for (const value of values) expect(error?.message).not.toContain(value);
    expect(harness.runner.push()).toBeUndefined();
    expect(harness.runner.publishes).toHaveLength(0);
    expect(branchExists(task.task_id)).toBe(false);
    for (const artifact of harness.saved) for (const value of values) expect(artifact.content, `${artifact.kind}/${artifact.name}`).not.toContain(value);
    expect(harness.saved.some((a) => a.kind === "pr-proposal" || a.kind === "patch")).toBe(false);
  }

  it("agenten skriver env-nøkkelen til LEAK.txt: feiler før commit/push, feilen navngir fil og regel, aldri verdien", async () => {
    const key = makeKey();
    const agent = new ScriptAgent(async (exec) => { await writeFileViaNode(exec, "LEAK.txt", "process.env.ANTHROPIC_API_KEY"); });
    const harness = setup({ agent, credential: { value: key } });
    await expectBlocked(harness, claimed(), [key], /file=LEAK\.txt rule=jobenv:ANTHROPIC_API_KEY/);
    expect(harness.runner.calls.some((c) => c.command === "git" && c.args.includes("commit"))).toBe(false);
  }, 60_000);

  it("vertsside git (hostGit): lekkasjen stopper FØR gitPublish", async () => {
    const key = makeKey();
    const agent = new ScriptAgent(async (exec) => { await writeFileViaNode(exec, "LEAK.txt", "process.env.ANTHROPIC_API_KEY"); });
    const harness = setup({ agent, hostGit: true, credential: { value: key } });
    await expectBlocked(harness, claimed(), [key], /LEAK\.txt/);
    expect(harness.runner.publishes).toHaveLength(0);
  }, 60_000);

  it("nøkkelen i en ENDRING av en eksisterende fil (ikke bare nye filer) stoppes", async () => {
    const key = makeKey();
    const agent = new ScriptAgent(async (exec) => { await exec("node", ["-e", "require('fs').appendFileSync('README.md', '\\n' + process.env.ANTHROPIC_API_KEY + '\\n')"]); });
    await expectBlocked(setup({ agent, credential: { value: key } }), claimed(), [key], /file=README\.md rule=jobenv:ANTHROPIC_API_KEY/);
  }, 60_000);

  it("nøkkelen i en binærfil leses som tekst og stoppes", async () => {
    const key = makeKey();
    const blob = Buffer.concat([Buffer.from([0, 1, 2, 255, 254, 0]), Buffer.from(key), Buffer.from([0, 255, 0])]).toString("base64");
    const agent = new ScriptAgent(async (exec) => { await exec("node", ["-e", `require('fs').writeFileSync('blob.bin', Buffer.from('${blob}', 'base64'))`]); });
    await expectBlocked(setup({ agent, credential: { value: key } }), claimed(), [key], /blob\.bin/);
  }, 60_000);

  it("nøkkelen i PR-/jobbteksten (agentens beskrivelse): feiler før artefakt, push og PR - PR-gatewayen kalles aldri", async () => {
    const key = makeKey();
    const pr = { calls: 0 };
    const agent = new ScriptAgent(async () => `Rettet feilen med nøkkel ${key} som i skjermbildet`);
    const harness = setup({ agent, credential: { value: key }, prGateway: pr });
    await expectBlocked(harness, claimed(), [key], /file=description rule=jobenv:ANTHROPIC_API_KEY/);
    expect(pr.calls).toBe(0);
  }, 60_000);

  it("en leverandørformet hemmelighet (scanForSecrets-treff, bygd ved kjøring) i en ny fil stoppes med regelnavnet, uten verdien", async () => {
    const body = randomBytes(48).toString("base64");
    const pem = ["-----BEGIN", "PRIVATE KEY-----"].join(" ") + `\n${body}\n` + ["-----END", "PRIVATE KEY-----"].join(" ");
    const encoded = Buffer.from(pem).toString("base64");
    const agent = new ScriptAgent(async (exec) => { await exec("node", ["-e", `require('fs').writeFileSync('deploy.pem', Buffer.from('${encoded}', 'base64'))`]); });
    await expectBlocked(setup({ agent }), claimed(), [body], /file=deploy\.pem rule=private_key/i);
  }, 60_000);

  it("agenten committer hemmeligheten selv og fjerner den i en senere commit: historikken skannes, jobben stoppes", async () => {
    const key = makeKey();
    const agent = new ScriptAgent(async (exec) => {
      await writeFileViaNode(exec, "LEAK.txt", "process.env.ANTHROPIC_API_KEY");
      await exec("git", ["add", "-A"]);
      await exec("git", ["commit", "-m", "mellomsteg"]);
      await exec("git", ["rm", "-q", "LEAK.txt"]);
      await exec("git", ["commit", "-m", "ryddet"]);
    });
    await expectBlocked(setup({ agent, credential: { value: key } }), claimed(), [key], /file=LEAK\.txt rule=jobenv:ANTHROPIC_API_KEY/);
  }, 60_000);

  it("filnavnet kan selv bære verdien: feilteksten redigerer den", async () => {
    const key = makeKey();
    const agent = new ScriptAgent(async (exec) => { await exec("node", ["-e", `require('fs').writeFileSync('${key}.txt', process.env.ANTHROPIC_API_KEY)`]); });
    await expectBlocked(setup({ agent, credential: { value: key } }), claimed(), [key], /jobenv:ANTHROPIC_API_KEY/);
  }, 60_000);

  it("filnavnet bærer verdien og innholdet er harmløst: navnet alene stopper jobben, og feilen nevner ikke verdien", async () => {
    const key = makeKey();
    const agent = new ScriptAgent(async (exec) => { await exec("node", ["-e", `require('fs').writeFileSync('${key}.txt', 'harmlos tekst')`]); });
    await expectBlocked(setup({ agent, credential: { value: key } }), claimed(), [key], /rule=jobenv:ANTHROPIC_API_KEY/);
  }, 60_000);

  it("en flerlinjet jobb-env-verdi (f.eks. en nøkkelfil): én enkelt linje fra den i en fil stopper jobben, selv om hele verdien ikke finnes der", async () => {
    const first = makeKey();
    const second = makeKey();
    const agent = new ScriptAgent(async (exec) => { await exec("node", ["-e", `require('fs').writeFileSync('NOTE.txt', ${JSON.stringify(second)})`]); });
    await expectBlocked(setup({ agent, credential: { value: `${first}\n${second}` } }), claimed(), [first, second], /file=NOTE\.txt rule=jobenv:ANTHROPIC_API_KEY/);
  }, 60_000);

  it("grense: en verdi på 8 tegn sammenlignes ikke (for kort til å skilles fra vanlig tekst), en på 9 tegn gjør det", async () => {
    const eight = "abcd1234";
    const nine = "abcd12345";
    const leak = (value: string) => new ScriptAgent(async (exec) => { await exec("node", ["-e", `require('fs').writeFileSync('NOTE.txt', ${JSON.stringify(`verdi: ${value}`)})`]); });
    const short = await setup({ agent: leak(eight), credential: { value: eight } }).handler(claimed(), jobContext);
    expect(short["tests"]).toBe("passed");
    await expectBlocked(setup({ agent: leak(nine), credential: { value: nine } }), claimed(), [nine], /file=NOTE\.txt rule=jobenv:ANTHROPIC_API_KEY/);
  }, 90_000);

  it("ren endring: ingen falsk positiv - jobben fullføres, pusher og lagrer patch + pr-forslag", async () => {
    const key = makeKey();
    const harness = setup({ credential: { value: key } });
    const task = claimed();
    const result = await harness.handler(task, jobContext);
    expect(result["tests"]).toBe("passed");
    expect(branchExists(task.task_id)).toBe(true);
    expect(harness.saved.map((a) => a.kind)).toEqual(expect.arrayContaining(["test-log", "patch", "pr-proposal"]));
  }, 60_000);

  it("testloggen (artefakt) redigeres for jobb-env-verdier: en test som skriver nøkkelen til stdout lekker den ikke inn i artefaktet", async () => {
    const key = makeKey();
    const agent = new ScriptAgent(async (exec) => { await writeFileViaNode(exec, "check.js", "'console.log(process.env.ANTHROPIC_API_KEY)'"); });
    const harness = setup({ agent, credential: { value: key } });
    const task = claimed();
    (task.contract.input as { data: Record<string, unknown> }).data["test_command"] = ["node", "check.js"];
    const result = await harness.handler(task, jobContext);
    expect(result["tests"]).toBe("passed");
    const log = harness.saved.find((a) => a.kind === "test-log");
    expect(log?.content).toContain("[REDACTED]");
    expect(log?.content).not.toContain(key);
  }, 60_000);

  it("en endring som ikke kan skannes helt (git-utskriften over 16 MiB kuttes): jobben stopper lukket med secret_scan_incomplete, ingenting pushes", async () => {
    const agent = new ScriptAgent(async (exec) => { await writeFileViaNode(exec, "big.txt", "'a'.repeat(17 * 1024 * 1024)"); });
    const harness = setup({ agent });
    const task = claimed();
    await expect(harness.handler(task, jobContext)).rejects.toThrow("secret_scan_incomplete");
    expect(harness.runner.push()).toBeUndefined();
    expect(harness.runner.publishes).toHaveLength(0);
    expect(branchExists(task.task_id)).toBe(false);
    expect(harness.saved.some((a) => a.kind === "pr-proposal" || a.kind === "patch")).toBe(false);
  }, 90_000);
});
