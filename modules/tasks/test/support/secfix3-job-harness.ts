import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import type { JobContract } from "@jarvis/contracts";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, OwnerControls, PolicyGateway } from "@jarvis/policy";
import {
  GIT_LOCAL_HARDENING_ARGS, ProcessSandboxRunner, createCodingHandler,
  type ArtifactStore, type ClaimedTask, type CodingAgentAdapter, type CodingAgentExec, type ExecResult, type JobContext, type Sandbox, type SandboxRunner
} from "@jarvis/tasks";

/**
 * Felles oppsett for WP-SECFIX3-testene av kodejobbens hemmelighetsvakt: ekte `git` mot lokale bare-repoer og ekte `ProcessSandboxRunner`; ingen nettverk og ingen Postgres.
 * Nøkler bygges ved kjøring (`makeKey`) og nevnes aldri i en feiltekst.
 */

export const GITHUB_SHAPED_URL = "https://github.com/example-org/secfix3-gitstate.git";
export const SLUG = "example-org/secfix3-gitstate";
export const identity = { person_id: "person-owner", tenant_id: "tenant-a", memory_space_id: "personal", session_id: "sess-gitstate", device_id: "dev-pc", channel: "web", auth_strength: "active" } as const;

export function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} feilet: ${result.stderr}`);
  return result.stdout.trim();
}

/** Et bare-repo som origin: med én commit på `main` (`seeded`), eller helt tomt. `files` legges i den første commiten (sti -> innhold). */
export function makeOrigin(seeded: boolean, files: Readonly<Record<string, string>> = { "README.md": "# repo" }): string {
  const bare = mkdtempSync(join(tmpdir(), "jarvis-secfix3gs-origin-"));
  git(bare, "init", "--bare", "--initial-branch=main", ".");
  if (seeded) {
    const seed = mkdtempSync(join(tmpdir(), "jarvis-secfix3gs-seed-"));
    git(seed, "init", "--initial-branch=main", ".");
    git(seed, "config", "user.email", "seed@test");
    git(seed, "config", "user.name", "seed");
    for (const [path, content] of Object.entries(files)) {
      spawnSync("node", ["-e", `require('fs').writeFileSync(${JSON.stringify(path)}, ${JSON.stringify(content)})`], { cwd: seed });
    }
    git(seed, "add", "-A");
    git(seed, "commit", "-m", "init");
    git(seed, "push", bare, "main");
  }
  return bare;
}

export const makeKey = (bytes = 16): string => `k${randomBytes(bytes).toString("hex")}`;

/** `env` er den ekstra env-en kallet fikk (`undefined` når ingen ble gitt). */
export interface Call { command: string; args: string[]; env?: Record<string, string> }
export type SandboxRun = (command: string, args: string[]) => Promise<ExecResult>;

/** Meldingsprefikset kodejobbens egen commit alltid har (`jarvis: <mål>`): slik skilles den fra commits agenten selv lager. */
export const HANDLER_COMMIT_MESSAGE_PREFIX = "jarvis: ";
/** Er dette kodejobbens egen `git commit` (ikke en commit agenten lager)? */
export const isHandlerCommit = (args: readonly string[]): boolean => args.includes("commit") && args.some((a) => a.startsWith(HANDLER_COMMIT_MESSAGE_PREFIX));
/** Underkommandoen til et git-kall med de faste verdiene: i arbeidskopien eller (`clean`) i det rene repoet (`--git-dir=… -c core.attributesFile=/dev/null` foran). `null` for andre kall. */
export function fixedGitCall(call: { command: string; args: readonly string[] }): { clean: boolean; args: string[] } | null {
  if (call.command !== "git") return null;
  const clean = call.args[0]?.startsWith("--git-dir=") === true && call.args[1] === "-c" && call.args[2] === "core.attributesFile=/dev/null";
  const rest = clean ? call.args.slice(3) : call.args;
  return GIT_LOCAL_HARDENING_ARGS.every((a, i) => rest[i] === a) ? { clean, args: rest.slice(GIT_LOCAL_HARDENING_ARGS.length) } : null;
}

/** Sandbox som redirigerer den github-formede URL-en til et lokalt bare-repo og husker alle kall. `beforeCommit` og `beforePush` kjører i sandboxen rett FØR henholdsvis kodejobbens egen commit og push-kallet videresendes. */
export class SpyRunner implements SandboxRunner {
  readonly name = "secfix3-gitstate-spy";
  readonly calls: Call[] = [];
  readonly createdEnvs: Array<Record<string, string>> = [];
  beforeCommit?: (run: SandboxRun) => Promise<void>;
  beforePush?: (run: SandboxRun) => Promise<void>;
  /** Gir et svar i stedet for å kjøre kallet (tester som trenger at git svarer noe bestemt). Får kallet og alle tidligere kall. */
  answer?: (call: Call, earlier: Call[]) => ExecResult | undefined;
  constructor(private readonly inner: SandboxRunner, private readonly origin: string) {}
  async create(jobEnv?: Record<string, string>): Promise<Sandbox> {
    this.createdEnvs.push({ ...(jobEnv ?? {}) });
    const sandbox = await this.inner.create(jobEnv);
    const exec = async (command: string, args: string[], timeoutMs?: number, extraEnv?: Record<string, string>): Promise<ExecResult> => {
      let rewritten = args.map((a) => (a === GITHUB_SHAPED_URL ? this.origin : a));
      if (command === "git") {
        if (isHandlerCommit(rewritten)) await this.beforeCommit?.((c, a) => Promise.resolve(sandbox.exec(c, a)));
        const idx = rewritten.findIndex((a) => a === "clone" || a === "push");
        if (idx >= 0) {
          if (rewritten[idx] === "push") await this.beforePush?.((c, a) => Promise.resolve(sandbox.exec(c, a)));
          rewritten = [...rewritten.slice(0, idx), "-c", "protocol.file.allow=always", ...rewritten.slice(idx)];
        }
      }
      const call = { command, args: rewritten, ...(extraEnv ? { env: extraEnv } : {}) };
      const answered = this.answer?.(call, this.calls);
      this.calls.push(call);
      return answered ?? sandbox.exec(command, rewritten, timeoutMs, extraEnv);
    };
    return { workdir: sandbox.workdir, exec, dispose: () => sandbox.dispose() };
  }
  push(): Call | undefined { return this.calls.find((c) => c.args.includes("push")); }
}

export const writeFileViaNode = (exec: CodingAgentExec, file: string, js: string): Promise<ExecResult> | ExecResult => exec("node", ["-e", `require('fs').writeFileSync(${JSON.stringify(file)}, ${js})`]);

export class ScriptAgent implements CodingAgentAdapter {
  readonly name = "secfix3-gitstate-agent";
  constructor(private readonly script: (exec: CodingAgentExec) => Promise<string | void> | string | void = async () => undefined, private readonly writeChange = true) {}
  async modify(exec: CodingAgentExec): Promise<string> {
    const described = await this.script(exec);
    if (this.writeChange) await writeFileViaNode(exec, "CHANGES.md", "'endret'");
    return typeof described === "string" ? described : "endret CHANGES.md";
  }
}

export function claimed(options: { testCommand?: string[] } = {}): ClaimedTask {
  const taskId = `task-gitstate-${randomBytes(4).toString("hex")}`;
  const contract = {
    task_id: taskId, owner_person_id: "person-owner", tenant_id: "tenant-a", goal: "secfix3 git-tilstand", acceptance_criteria: ["fullforer"],
    input: { data: { repo_url: GITHUB_SHAPED_URL, ...(options.testCommand ? { test_command: options.testCommand } : {}) }, trust_level: "internal", provenance: "test" }, allowed_tools: ["github"], allowed_memory_spaces: ["personal"],
    allowed_network_targets: [], agent_profile: "coding", model_budget_ore: 1000, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 3
  } as JobContract;
  return { task_id: taskId, tenant_id: "tenant-a", contract, attempts: 1, checkpoint: null };
}

export const jobContext: JobContext = { attempts: 1, checkpoint: null, saveCheckpoint: async () => undefined, assertNotCancelled: async () => undefined };

export function setup(options: { agent?: CodingAgentAdapter; origin: string; credential?: { value: string; ref?: string }; inner?: SandboxRunner }) {
  const runner = new SpyRunner(options.inner ?? new ProcessSandboxRunner(), options.origin);
  const killSwitch = new KillSwitch();
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch, mandates: new Set(["git:push_branch"]), controls: new OwnerControls(killSwitch) });
  const saved: Array<{ kind: string; name: string; content: string }> = [];
  const artifacts = { save: async (_t: string, _task: string, kind: string, name: string, content: string) => { saved.push({ kind, name, content }); }, list: async () => [] } as unknown as ArtifactStore;
  const credential = options.credential;
  const handler = createCodingHandler({
    sandbox: runner, agent: options.agent ?? new ScriptAgent(), artifacts, policy, identityFor: () => identity, allowedRepos: [SLUG],
    ...(credential ? { claudeCodeCredential: { secretProvider: { get: async () => credential.value }, ...(credential.ref ? { ref: credential.ref } : {}) } } : {})
  });
  return { runner, handler, saved };
}

export type Harness = ReturnType<typeof setup>;

export const branchExists = (origin: string, taskId: string): boolean => git(origin, "branch", "--list", `jarvis/${taskId}`) !== "";

/** Felles forventning for en stoppet jobb: riktig feil uten verdien, ingen push-kall og ingen jobb-branch i origin. */
export async function expectStopped(harness: Harness, origin: string, task: ClaimedTask, values: string[], expected: RegExp): Promise<void> {
  const error = await harness.handler(task, jobContext).then(() => null, (err: Error) => err);
  expect(error, "jobben skulle feile").not.toBeNull();
  expect(error?.message).toMatch(expected);
  for (const value of values) expect(error?.message).not.toContain(value);
  expect(harness.runner.push()).toBeUndefined();
  expect(branchExists(origin, task.task_id)).toBe(false);
  expect(harness.saved.some((a) => a.kind === "pr-proposal")).toBe(false);
}

/** Felles forventning for en fullført jobb: origin har nøyaktig den skannede commiten på jobb-branchen, og push-kallet navngir den commiten. */
export function expectPushedExactly(harness: Harness, origin: string, task: ClaimedTask, result: Record<string, unknown>): string {
  const commit = String(result["commit_sha"]);
  expect(commit).toMatch(/^[0-9a-f]{40}$/);
  expect(git(origin, "rev-parse", `jarvis/${task.task_id}`)).toBe(commit);
  expect(harness.runner.push()?.args).toContain(`${commit}:refs/heads/jarvis/${task.task_id}`);
  return commit;
}
