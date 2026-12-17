import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { JobContract } from "@jarvis/contracts";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, OwnerControls, PolicyGateway } from "@jarvis/policy";
import {
  GIT_LOCAL_HARDENING_ARGS, ProcessSandboxRunner, createCodingHandler,
  type ArtifactStore, type ClaimedTask, type CodingAgentAdapter, type CodingAgentExec, type ExecResult, type JobContext, type Sandbox, type SandboxRunner
} from "@jarvis/tasks";

/**
 * WP-SECFIX3 fix1 (F1 + F7): vakten skanner det som faktisk pushes. Ekte `git` mot lokale bare-repoer og ekte `ProcessSandboxRunner`; ingen nettverk og ingen Postgres.
 *
 * Hver tilstand under har samme forventning: jobben stopper (`secret_in_job_output ...` når teksten kan leses, `secret_scan_incomplete` når den ikke kan det), ingenting pushes (kontrollert i bare-repoet),
 * og en ren jobb i samme oppsett fullføres og pusher nøyaktig den commiten som ble skannet. Nøkkelen bygges ved kjøring og nevnes aldri i en feiltekst.
 */

const GITHUB_SHAPED_URL = "https://github.com/example-org/secfix3-gitstate.git";
const SLUG = "example-org/secfix3-gitstate";
const identity = { person_id: "person-owner", tenant_id: "tenant-a", memory_space_id: "personal", session_id: "sess-gitstate", device_id: "dev-pc", channel: "web", auth_strength: "active" } as const;

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} feilet: ${result.stderr}`);
  return result.stdout.trim();
}

/** Et bare-repo som origin: med én commit på `main` (`seeded`), eller helt tomt. */
function makeOrigin(seeded: boolean): string {
  const bare = mkdtempSync(join(tmpdir(), "jarvis-secfix3gs-origin-"));
  git(bare, "init", "--bare", "--initial-branch=main", ".");
  if (seeded) {
    const seed = mkdtempSync(join(tmpdir(), "jarvis-secfix3gs-seed-"));
    git(seed, "init", "--initial-branch=main", ".");
    git(seed, "config", "user.email", "seed@test");
    git(seed, "config", "user.name", "seed");
    spawnSync("node", ["-e", "require('fs').writeFileSync('README.md','# repo')"], { cwd: seed });
    git(seed, "add", "-A");
    git(seed, "commit", "-m", "init");
    git(seed, "push", bare, "main");
  }
  return bare;
}

const makeKey = (bytes = 16): string => `k${randomBytes(bytes).toString("hex")}`;

interface Call { command: string; args: string[] }
type SandboxRun = (command: string, args: string[]) => Promise<ExecResult>;

/** Sandbox som redirigerer den github-formede URL-en til et lokalt bare-repo og husker alle kall. `beforePush` kjører i sandboxen rett FØR push-kallet videresendes. */
class SpyRunner implements SandboxRunner {
  readonly name = "secfix3-gitstate-spy";
  readonly calls: Call[] = [];
  beforePush?: (run: SandboxRun) => Promise<void>;
  /** Gir et svar i stedet for å kjøre kallet (tester som trenger at git svarer noe bestemt). Får kallet og alle tidligere kall. */
  answer?: (call: Call, earlier: Call[]) => ExecResult | undefined;
  constructor(private readonly inner: SandboxRunner, private readonly origin: string) {}
  async create(jobEnv?: Record<string, string>): Promise<Sandbox> {
    const sandbox = await this.inner.create(jobEnv);
    const exec = async (command: string, args: string[], timeoutMs?: number, extraEnv?: Record<string, string>): Promise<ExecResult> => {
      let rewritten = args.map((a) => (a === GITHUB_SHAPED_URL ? this.origin : a));
      if (command === "git") {
        const idx = rewritten.findIndex((a) => a === "clone" || a === "push");
        if (idx >= 0) {
          if (rewritten[idx] === "push") await this.beforePush?.((c, a) => Promise.resolve(sandbox.exec(c, a)));
          rewritten = [...rewritten.slice(0, idx), "-c", "protocol.file.allow=always", ...rewritten.slice(idx)];
        }
      }
      const call = { command, args: rewritten };
      const answered = this.answer?.(call, this.calls);
      this.calls.push(call);
      return answered ?? sandbox.exec(command, rewritten, timeoutMs, extraEnv);
    };
    return { workdir: sandbox.workdir, exec, dispose: () => sandbox.dispose() };
  }
  push(): Call | undefined { return this.calls.find((c) => c.args.includes("push")); }
}

const writeFileViaNode = (exec: CodingAgentExec, file: string, js: string): Promise<ExecResult> | ExecResult => exec("node", ["-e", `require('fs').writeFileSync(${JSON.stringify(file)}, ${js})`]);

class ScriptAgent implements CodingAgentAdapter {
  readonly name = "secfix3-gitstate-agent";
  constructor(private readonly script: (exec: CodingAgentExec) => Promise<string | void> | string | void = async () => undefined, private readonly writeChange = true) {}
  async modify(exec: CodingAgentExec): Promise<string> {
    const described = await this.script(exec);
    if (this.writeChange) await writeFileViaNode(exec, "CHANGES.md", "'endret'");
    return typeof described === "string" ? described : "endret CHANGES.md";
  }
}

function claimed(): ClaimedTask {
  const taskId = `task-gitstate-${randomBytes(4).toString("hex")}`;
  const contract = {
    task_id: taskId, owner_person_id: "person-owner", tenant_id: "tenant-a", goal: "secfix3 git-tilstand", acceptance_criteria: ["fullforer"],
    input: { data: { repo_url: GITHUB_SHAPED_URL }, trust_level: "internal", provenance: "test" }, allowed_tools: ["github"], allowed_memory_spaces: ["personal"],
    allowed_network_targets: [], agent_profile: "coding", model_budget_ore: 1000, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 3
  } as JobContract;
  return { task_id: taskId, tenant_id: "tenant-a", contract, attempts: 1, checkpoint: null };
}

const jobContext: JobContext = { attempts: 1, checkpoint: null, saveCheckpoint: async () => undefined, assertNotCancelled: async () => undefined };

function setup(options: { agent?: CodingAgentAdapter; origin: string; credential?: { value: string } }) {
  const runner = new SpyRunner(new ProcessSandboxRunner(), options.origin);
  const killSwitch = new KillSwitch();
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch, mandates: new Set(["git:push_branch"]), controls: new OwnerControls(killSwitch) });
  const saved: Array<{ kind: string; name: string; content: string }> = [];
  const artifacts = { save: async (_t: string, _task: string, kind: string, name: string, content: string) => { saved.push({ kind, name, content }); }, list: async () => [] } as unknown as ArtifactStore;
  const credential = options.credential;
  const handler = createCodingHandler({
    sandbox: runner, agent: options.agent ?? new ScriptAgent(), artifacts, policy, identityFor: () => identity, allowedRepos: [SLUG],
    ...(credential ? { claudeCodeCredential: { secretProvider: { get: async () => credential.value } } } : {})
  });
  return { runner, handler, saved };
}

const branchExists = (origin: string, taskId: string): boolean => git(origin, "branch", "--list", `jarvis/${taskId}`) !== "";

/** Felles forventning for en stoppet jobb: riktig feil uten verdien, ingen push-kall og ingen jobb-branch i origin. */
async function expectStopped(harness: ReturnType<typeof setup>, origin: string, task: ClaimedTask, values: string[], expected: RegExp): Promise<void> {
  const error = await harness.handler(task, jobContext).then(() => null, (err: Error) => err);
  expect(error, "jobben skulle feile").not.toBeNull();
  expect(error?.message).toMatch(expected);
  for (const value of values) expect(error?.message).not.toContain(value);
  expect(harness.runner.push()).toBeUndefined();
  expect(branchExists(origin, task.task_id)).toBe(false);
  expect(harness.saved.some((a) => a.kind === "pr-proposal")).toBe(false);
}

/** Felles forventning for en fullført jobb: origin har nøyaktig den skannede commiten på jobb-branchen, og push-kallet navngir den commiten. */
function expectPushedExactly(harness: ReturnType<typeof setup>, origin: string, task: ClaimedTask, result: Record<string, unknown>): string {
  const commit = String(result["commit_sha"]);
  expect(commit).toMatch(/^[0-9a-f]{40}$/);
  expect(git(origin, "rev-parse", `jarvis/${task.task_id}`)).toBe(commit);
  expect(harness.runner.push()?.args).toContain(`${commit}:refs/heads/jarvis/${task.task_id}`);
  return commit;
}

// ---------------------------------------------------------------------------------------------------------------------------------
describe("F1: vakten leser samme tekst som pushes (melding og identitet som ren tekst, diff uten omskriving)", () => {
  const origin = makeOrigin(true);

  it("melding med diff-lignende linjer: meldingen skannes som ren tekst, så nøkkelen i den stoppes", async () => {
    const key = makeKey();
    const message = ["fiks", "diff --git a/x b/x", "@@ -1 +1 @@", `-${key}`].join("\n");
    const agent = new ScriptAgent(async (exec) => { await exec("git", ["commit", "--allow-empty", "-m", message]); });
    const harness = setup({ agent, origin, credential: { value: key } });
    await expectStopped(harness, origin, claimed(), [key], /^secret_in_job_output file=commit-message rule=jobenv:ANTHROPIC_API_KEY$/);
  }, 60_000);

  it("tekstkonvertering i repoets konfig: en fil en konverter ville gjort tom leses likevel, så nøkkelen i den stoppes", async () => {
    const key = makeKey();
    const agent = new ScriptAgent(async (exec) => {
      await exec("git", ["config", "diff.cv.textconv", "true"]);
      await writeFileViaNode(exec, ".gitattributes", "'LEAK.txt diff=cv\\n'");
      await writeFileViaNode(exec, "LEAK.txt", "process.env.ANTHROPIC_API_KEY");
    });
    const harness = setup({ agent, origin, credential: { value: key } });
    await expectStopped(harness, origin, claimed(), [key], /^secret_in_job_output file=LEAK\.txt rule=jobenv:ANTHROPIC_API_KEY$/);
  }, 60_000);

  it("utskriftskodingen er fast UTF-8: konfig som ber om en annen koding endrer ikke hva vakten leser", async () => {
    const key = makeKey();
    const agent = new ScriptAgent(async (exec) => {
      await exec("git", ["config", "i18n.logOutputEncoding", "UTF-16LE"]);
      await exec("git", ["commit", "--allow-empty", "-m", `fiks ${key}`]);
    });
    const harness = setup({ agent, origin, credential: { value: key } });
    await expectStopped(harness, origin, claimed(), [key], /^secret_in_job_output file=commit-message rule=jobenv:ANTHROPIC_API_KEY$/);
  }, 60_000);

  it("en commit skrevet i en annen koding enn UTF-8 kan ikke leses som tekst: jobben stopper lukket (secret_scan_incomplete), ingenting pushes", async () => {
    const key = makeKey();
    // Total meldingslengde (inkl. linjeskiftet git legger til) er partall, så en omkoding fra den oppgitte kodingen gir uleselig tekst.
    let message = `fiks ${key}`;
    if (Buffer.byteLength(message) % 2 === 0) message = `fiks! ${key}`;
    expect((Buffer.byteLength(message) + 1) % 2).toBe(0);
    const agent = new ScriptAgent(async (exec) => {
      await exec("git", ["config", "i18n.commitEncoding", "UTF-16LE"]);
      await exec("git", ["commit", "--allow-empty", "-m", message]);
    });
    const harness = setup({ agent, origin, credential: { value: key } });
    await expectStopped(harness, origin, claimed(), [key], /^secret_scan_incomplete$/);
  }, 60_000);

  it("erstatningsobjekter i repoet brukes ikke: den ekte historikken (ikke erstatningen) skannes", async () => {
    const key = makeKey();
    const script = [
      'printf %s "$ANTHROPIC_API_KEY" > LEAK.txt',
      "git add -A && git commit -q -m trinn-1",
      "leaky=$(git rev-parse HEAD)",
      "git rm -q LEAK.txt && git commit -q -m trinn-2",
      'harmless=$(git commit-tree "$(git rev-parse "$leaky^^{tree}")" -p "$(git rev-parse "$leaky^")" -m trinn-1)',
      'git replace "$leaky" "$harmless"'
    ].join(" && ");
    const agent = new ScriptAgent(async (exec) => { const r = await exec("sh", ["-c", script]); expect(r.code, r.stderr).toBe(0); });
    const harness = setup({ agent, origin, credential: { value: key } });
    await expectStopped(harness, origin, claimed(), [key], /^secret_in_job_output file=LEAK\.txt rule=jobenv:ANTHROPIC_API_KEY$/);
  }, 60_000);

  it("det som skannes er det som pushes: en branch-referanse flyttet etter skanningen endrer ikke hva som pushes", async () => {
    const key = makeKey();
    const harness = setup({ origin, credential: { value: key } });
    const task = claimed();
    const branch = `jarvis/${task.task_id}`;
    let moved = "";
    harness.runner.beforePush = async (run) => {
      // Etter skanning og commit: legg en ny commit (med nøkkelen i) oppå og flytt branch-referansen dit.
      const script = [
        'printf %s "$ANTHROPIC_API_KEY" > moved.txt',
        "git add -f moved.txt",
        'tree=$(git write-tree)',
        'commit=$(git commit-tree "$tree" -p HEAD -m flyttet)',
        `git update-ref refs/heads/${branch} "$commit"`,
        'printf %s "$commit"'
      ].join(" && ");
      const r = await run("sh", ["-c", script]);
      expect(r.code, r.stderr).toBe(0);
      moved = r.stdout.trim();
    };
    const result = await harness.handler(task, jobContext);
    expect(moved).toMatch(/^[0-9a-f]{40}$/);
    const commit = expectPushedExactly(harness, origin, task, result);
    expect(commit).not.toBe(moved);
    expect(git(origin, "ls-tree", "-r", "--name-only", `jarvis/${task.task_id}`)).not.toContain("moved.txt");
  }, 60_000);

  it("tagger følger ikke med pushen selv om repoets konfig ber om det", async () => {
    const key = makeKey();
    const agent = new ScriptAgent(async (exec) => {
      await exec("git", ["config", "push.followTags", "true"]);
      const tagged = await exec("git", ["tag", "-a", "notat", "-m", `merknad ${key}`]);
      expect(tagged.code, tagged.stderr).toBe(0);
    });
    const harness = setup({ agent, origin, credential: { value: key } });
    const task = claimed();
    const result = await harness.handler(task, jobContext);
    expectPushedExactly(harness, origin, task, result);
    expect(git(origin, "tag", "--list")).toBe("");
  }, 60_000);

  it("grunnlinje: en ren jobb i samme oppsett fullføres og pusher nøyaktig den skannede commiten", async () => {
    const harness = setup({ origin, credential: { value: makeKey() } });
    const task = claimed();
    const result = await harness.handler(task, jobContext);
    expect(result["tests"]).toBe("passed");
    expectPushedExactly(harness, origin, task, result);
  }, 60_000);

  it("skanningens git-kall har nøyaktig disse argumentene (faste verdier foran, tom format for diff, ingen tekstkonvertering)", async () => {
    const harness = setup({ origin, credential: { value: makeKey() } });
    const task = claimed();
    const result = await harness.handler(task, jobContext);
    expectPushedExactly(harness, origin, task, result);
    const base = git(origin, "rev-parse", "main");
    const hardening = [...GIT_LOCAL_HARDENING_ARGS];
    const local = harness.runner.calls.filter((c) => c.command === "git" && hardening.every((a, i) => c.args[i] === a)).map((c) => c.args.slice(hardening.length));
    const patchArgs = ["--text", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "-U0"];
    expect(local).toContainEqual(["symbolic-ref", "-q", "HEAD"]);
    expect(local).toContainEqual(["log", "--format=%e%x01%an%n%ae%n%cn%n%ce%n%B%x00", `${base}..HEAD`]);
    expect(local).toContainEqual(["log", "-p", "-m", "--format=", ...patchArgs, `${base}..HEAD`]);
    expect(local).toContainEqual(["diff", "--cached", ...patchArgs, base]);
    // Ingen skanning-lesing går forbi de faste verdiene: hver `git log`/`git diff` i sandboxen har dem foran.
    const reads = harness.runner.calls.filter((c) => c.command === "git" && (c.args.includes("log") || c.args.includes("diff")));
    expect(reads.length).toBeGreaterThanOrEqual(3);
    for (const call of reads) expect(call.args.slice(0, hardening.length)).toEqual(hardening);
  }, 60_000);

  it("commit-id som ikke kan leses etter commit (git svarer ikke med en ekte objekt-id): stopper lukket (commit_sha_unreadable), ingenting pushes", async () => {
    const harness = setup({ origin });
    harness.runner.answer = (call, earlier) => (call.args.includes("rev-parse") && call.args.includes("HEAD") && earlier.some((c) => c.args.includes("commit")) ? { code: 0, stdout: "HEAD\n", stderr: "" } : undefined);
    await expectStopped(harness, origin, claimed(), [], /^commit_sha_unreadable$/);
  }, 60_000);

  it("en git-feil under skanningen (ulesbar diff-konfig) stopper lukket med secret_scan_incomplete, ingenting pushes", async () => {
    const agent = new ScriptAgent(async (exec) => { await exec("git", ["config", "diff.orderFile", "/finnes/ikke/rekkefolge.txt"]); });
    const harness = setup({ agent, origin });
    await expectStopped(harness, origin, claimed(), [], /^secret_scan_incomplete$/);
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("F7: HEAD må stå på jobb-branchen, og et tomt repo kan skannes", () => {
  const origin = makeOrigin(true);

  it("agenten bytter til en annen branch: jobben stopper (job_head_not_on_branch), ingenting pushes", async () => {
    const key = makeKey();
    const agent = new ScriptAgent(async (exec) => { await exec("git", ["checkout", "-q", "-b", "annen-branch"]); });
    const harness = setup({ agent, origin, credential: { value: key } });
    await expectStopped(harness, origin, claimed(), [key], /^job_head_not_on_branch$/);
  }, 60_000);

  it("agenten løsner HEAD (detached): jobben stopper (job_head_not_on_branch), ingenting pushes", async () => {
    const agent = new ScriptAgent(async (exec) => { await exec("git", ["checkout", "-q", "--detach"]); });
    const harness = setup({ agent, origin });
    await expectStopped(harness, origin, claimed(), [], /^job_head_not_on_branch$/);
  }, 60_000);

  it("agenten gir branchen nytt navn: jobben stopper (job_head_not_on_branch), og det nye navnet pushes ikke", async () => {
    const agent = new ScriptAgent(async (exec) => { await exec("git", ["branch", "-m", "omdopt"]); });
    const harness = setup({ agent, origin });
    const task = claimed();
    await expectStopped(harness, origin, task, [], /^job_head_not_on_branch$/);
    expect(git(origin, "branch", "--list", "omdopt")).toBe("");
  }, 60_000);

  it("tomt repo (ingen commit): en ren jobb fullføres og pusher sin første commit", async () => {
    const empty = makeOrigin(false);
    const harness = setup({ origin: empty });
    const task = claimed();
    const result = await harness.handler(task, jobContext);
    expect(result["tests"]).toBe("passed");
    const commit = expectPushedExactly(harness, empty, task, result);
    expect(git(empty, "rev-list", "--count", commit)).toBe("1");
  }, 60_000);

  it("tomt repo: en nøkkel i en ny fil stoppes som i et repo med historikk", async () => {
    const empty = makeOrigin(false);
    const key = makeKey();
    const agent = new ScriptAgent(async (exec) => { await writeFileViaNode(exec, "LEAK.txt", "process.env.ANTHROPIC_API_KEY"); });
    const harness = setup({ agent, origin: empty, credential: { value: key } });
    await expectStopped(harness, empty, claimed(), [key], /^secret_in_job_output file=LEAK\.txt rule=jobenv:ANTHROPIC_API_KEY$/);
  }, 60_000);

  it("tomt repo: agentens egen første commit med nøkkelen i (fjernet i neste commit) skannes og stoppes", async () => {
    const empty = makeOrigin(false);
    const key = makeKey();
    const agent = new ScriptAgent(async (exec) => {
      const r = await exec("sh", ["-c", 'printf %s "$ANTHROPIC_API_KEY" > LEAK.txt && git add -A && git commit -q -m forste && git rm -q LEAK.txt && git commit -q -m ryddet']);
      expect(r.code, r.stderr).toBe(0);
    });
    const harness = setup({ agent, origin: empty, credential: { value: key } });
    await expectStopped(harness, empty, claimed(), [key], /^secret_in_job_output file=LEAK\.txt rule=jobenv:ANTHROPIC_API_KEY$/);
  }, 60_000);
});
