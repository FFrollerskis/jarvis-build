import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { IdentityContext, JobContract } from "@jarvis/contracts";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import {
  GIT_LOCAL_HARDENING_ARGS, HostJobSandboxRunner, createCodingHandler, createJobOutputGuard,
  type ArtifactStore, type ClaimedTask, type CodingAgentAdapter, type CodingAgentExec, type JobContext
} from "@jarvis/tasks";
import { PATCH_ARGS, resolveBaseSha, scanJobChanges } from "../src/job-change-scan.ts";
import { JOB_ENV_SCAN_SCRIPT, scanJobEnvInSandbox } from "../src/job-env-scan.ts";
// @ts-expect-error - .mjs uten typer (ops/job-runner)
import { createHarness, gitSync } from "../../../ops/job-runner/test/support/harness.mjs";

/**
 * WP-SECFIX3: kodejobben mot den EKTE vertsside runner-tjenesten (HTTP over Unix-socket, fake docker, ekte git mot lokalt bare-repo), slik `JARVIS_JOB_RUNNER=host` kjører. Runneren redigerer jobbens env-verdier ut av
 * ALL stdout/stderr før workeren ser dem, så vakten hos workeren leser `[REDACTED]` i stedet for teksten som pushes. Eksakt-testen i containeren (`job-env-scan.ts`) leser verdien der den ligger og svarer kun med indekser og faste ord.
 * Nøkler bygges ved kjøring og nevnes aldri i en feiltekst.
 */

type Harness = Awaited<ReturnType<typeof createHarness>>;
const harnesses: Harness[] = [];
afterEach(async () => { await Promise.all(harnesses.splice(0).map((h) => h.close())); });

const NAME = "ANTHROPIC_API_KEY";
const identity: IdentityContext = { person_id: "person-owner", tenant_id: "tenant-a", memory_space_id: "personal", session_id: "sess-f6", device_id: "dev-pc", channel: "web", auth_strength: "active" };
const makeKey = (): string => `k${randomBytes(16).toString("hex")}`;

function contract(): JobContract {
  return {
    task_id: `task-${randomUUID()}`, owner_person_id: "person-owner", tenant_id: "tenant-a", goal: "legg til CHANGES.md",
    acceptance_criteria: ["fullfører"], input: { data: { repo_url: "https://github.com/owner/repo" }, trust_level: "internal", provenance: "test" } as JobContract["input"],
    allowed_tools: [], allowed_memory_spaces: ["personal"], allowed_network_targets: [], agent_profile: "coding",
    model_budget_ore: 1000, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 3
  } as JobContract;
}
const claimed = (c: JobContract): ClaimedTask => ({ task_id: c.task_id, tenant_id: c.tenant_id, contract: c, attempts: 1, checkpoint: null });
const ctx: JobContext = { attempts: 1, checkpoint: null, saveCheckpoint: async () => undefined, assertNotCancelled: async () => undefined };

/** Agenten kjører `script` i containeren og skriver så en vanlig endring, slik at det alltid finnes noe å committe. */
class ScriptedAgent implements CodingAgentAdapter {
  readonly name = "f6-host-agent";
  constructor(private readonly script: (exec: CodingAgentExec) => Promise<string | void> = async () => undefined) {}
  async modify(exec: CodingAgentExec): Promise<string> {
    const described = await this.script(exec);
    await exec("node", ["-e", "require('fs').writeFileSync('CHANGES.md', 'endret')"]);
    return typeof described === "string" ? described : "endret CHANGES.md";
  }
}

async function wire(agent: CodingAgentAdapter, key: string) {
  const h = (await createHarness()) as Harness;
  harnesses.push(h);
  const runner = new HostJobSandboxRunner({ socketPath: h.socketPath, tokenFile: h.tokenFile });
  const saved: Array<{ kind: string; name: string; content: string }> = [];
  const handler = createCodingHandler({
    sandbox: runner, agent,
    artifacts: { save: async (_t: string, _task: string, kind: string, name: string, content: string) => { saved.push({ kind, name, content }); }, list: async () => [] } as unknown as ArtifactStore,
    policy: new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), mandates: new Set(["git:push_branch"]) }),
    identityFor: () => identity,
    claudeCodeCredential: { secretProvider: { get: async () => key } },
    allowedRepos: ["owner/repo"]
  });
  const origin = h.origins["owner/repo"].dir as string;
  return { h, handler, saved, origin };
}

type DockerCall = { args: string[]; env: Record<string, string> };
const dockerCalls = (h: Harness): DockerCall[] => h.fake.calls as DockerCall[];
const scanCalls = (h: Harness): DockerCall[] => dockerCalls(h).filter((call) => call.args.includes(JOB_ENV_SCAN_SCRIPT));
const published = (h: Harness): boolean => dockerCalls(h).some((call) => call.args.includes("bundle"));
/** Kodejobbens egen `git commit` (meldingen er alltid `jarvis: <mål>`), ikke en commit agenten lager. */
const isHandlerCommit = (args: readonly string[]): boolean => args.includes("commit") && args.some((arg) => arg.startsWith("jarvis: "));
const branchInOrigin = (origin: string, taskId: string): string => gitSync(origin, ["branch", "--list", `jarvis/${taskId}`]);

/**
 * Felles forventning for en stoppet jobb i host-modus: riktig feil uten verdien, ingenting publisert, ingen branch i origin, og verdien står ikke i runnerens logg, i lagrede artefakter eller i eksakt-testens kall.
 * Står den i et annet docker-kall er det fordi agenten selv la den i sin egen kommando (`agentPutsValueInArgv`).
 */
async function expectStoppedOnHost(w: Awaited<ReturnType<typeof wire>>, task: ClaimedTask, key: string, expected: RegExp, agentPutsValueInArgv = false): Promise<void> {
  const error = await w.handler(task, ctx).then(() => null, (err: Error) => err);
  expect(error, "jobben skulle feile").not.toBeNull();
  expect(error?.message).toMatch(expected);
  expect(error?.message).not.toContain(key);
  expect(published(w.h)).toBe(false);
  expect(branchInOrigin(w.origin, task.task_id)).toBe("");
  expect(w.saved.some((a) => a.kind === "pr-proposal")).toBe(false);
  expect(w.h.logLines.join("\n")).not.toContain(key);
  for (const call of scanCalls(w.h)) expect(call.args.join("\n")).not.toContain(key);
  if (!agentPutsValueInArgv) for (const call of dockerCalls(w.h)) expect(call.args.join("\n")).not.toContain(key);
  for (const artifact of w.saved) expect(artifact.content).not.toContain(key);
}

// ---------------------------------------------------------------------------------------------------------------------------------
describe("F6 host a: premissen - runneren redigerer verdien i all utdata, så workeren leser redigert tekst og eksakt-testen i containeren gir treff", () => {
  it("en fil med verdien: diffen workeren leser viser [REDACTED]; eksakt-testen i containeren treffer", async () => {
    const key = makeKey();
    const h = (await createHarness()) as Harness;
    harnesses.push(h);
    const real = new HostJobSandboxRunner({ socketPath: h.socketPath, tokenFile: h.tokenFile });
    const sandbox = await real.create({ [NAME]: key }, { task_id: "task-f6-premise", tenant_id: "tenant-a" });
    try {
      await (sandbox.gitCheckout as NonNullable<typeof sandbox.gitCheckout>)({ repoUrl: "https://github.com/owner/repo.git" });
      const localGit = (args: string[]) => sandbox.exec("git", [...GIT_LOCAL_HARDENING_ARGS, ...args]);
      const baseSha = await resolveBaseSha(localGit);
      const branch = "jarvis/task-f6-premise";
      expect((await localGit(["checkout", "-b", branch])).code).toBe(0);
      expect((await sandbox.exec("node", ["-e", `require('fs').writeFileSync('LEAK.txt', process.env.${NAME})`])).code).toBe(0);
      expect((await localGit(["add", "-A"])).code).toBe(0);

      const diff = (await localGit(["diff", "--cached", ...PATCH_ARGS, baseSha])).stdout;
      expect(diff).toContain("+[REDACTED]");
      expect(diff).not.toContain(key);
      const guard = createJobOutputGuard({ [NAME]: key });
      expect(await scanJobChanges({ git: localGit, guard, baseSha, branch })).toBeNull(); // vakten hos workeren leser det runneren slipper ut
      expect(await scanJobEnvInSandbox({ exec: (command, args, timeoutMs) => sandbox.exec(command, args, timeoutMs), jobEnv: { [NAME]: key }, baseSha })).toEqual({ file: "changes", rule: `jobenv:${NAME}` });
      expect(h.logLines.join("\n")).not.toContain(key);
    } finally {
      await sandbox.dispose();
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("F6 host b: hele kodejobben mot den ekte runner-tjenesten", () => {
  it("verdien skrevet til en fil: jobben stopper FØR publisering, og verdien når aldri origin", async () => {
    const key = makeKey();
    const w = await wire(new ScriptedAgent(async (exec) => { await exec("node", ["-e", `require('fs').writeFileSync('LEAK.txt', process.env.${NAME})`]); }), key);
    const c = contract();
    await expectStoppedOnHost(w, claimed(c), key, /^secret_in_job_output file=changes rule=jobenv:ANTHROPIC_API_KEY$/);
    expect(scanCalls(w.h)).toHaveLength(1);
    expect(() => gitSync(w.origin, ["show", `jarvis/${c.task_id}:LEAK.txt`])).toThrow();
  }, 60_000);

  it("verdien i agentens egen commit-melding: feilen peker på commit-melding", async () => {
    const key = makeKey();
    const w = await wire(new ScriptedAgent(async (exec) => { await exec("git", ["commit", "--allow-empty", "-m", `fiks ${key}`]); }), key);
    await expectStoppedOnHost(w, claimed(contract()), key, /^secret_in_job_output file=commit-message rule=jobenv:ANTHROPIC_API_KEY$/, true);
  }, 60_000);

  it("verdien i et filnavn", async () => {
    const key = makeKey();
    const w = await wire(new ScriptedAgent(async (exec) => { await exec("node", ["-e", `require('fs').writeFileSync(process.env.${NAME} + '.txt', 'x')`]); }), key);
    await expectStoppedOnHost(w, claimed(contract()), key, /^secret_in_job_output file=changes rule=jobenv:ANTHROPIC_API_KEY$/);
  }, 60_000);

  it("verdien i en tidligere commit (fjernet i neste commit): historikken pushes, så jobben stopper", async () => {
    const key = makeKey();
    const w = await wire(new ScriptedAgent(async (exec) => {
      await exec("node", ["-e", `require('fs').writeFileSync('LEAK.txt', process.env.${NAME})`]);
      await exec("git", ["add", "-A"]);
      await exec("git", ["commit", "-m", "legg til"]);
      await exec("git", ["rm", "-q", "LEAK.txt"]);
      await exec("git", ["commit", "-m", "fjern"]);
    }), key);
    await expectStoppedOnHost(w, claimed(contract()), key, /^secret_in_job_output file=changes rule=jobenv:ANTHROPIC_API_KEY$/);
  }, 60_000);

  it("en ren jobb fullføres: eksakt-testen kjører to ganger i containeren (før commit og mot den endelige commiten) uten per-kall-env og uten verdien i kommandoen, og nøyaktig den commiten pushes", async () => {
    const key = makeKey();
    const w = await wire(new ScriptedAgent(), key);
    const c = contract();
    const result = await w.handler(claimed(c), ctx);
    expect(result).toMatchObject({ branch: `jarvis/${c.task_id}`, tests: "passed" });
    expect(gitSync(w.origin, ["rev-parse", `jarvis/${c.task_id}`])).toBe(result["commit_sha"]);

    const scans = scanCalls(w.h);
    expect(scans).toHaveLength(2);
    for (const scan of scans) {
      expect(scan.args[0]).toBe("exec");
      expect(Object.keys(scan.env)).toEqual([]); // ingen per-kall-env: jobb-env er allerede containerens miljø (runnerens tillatelsesliste gjelder ikke her)
      expect(scan.args.join("\n")).not.toContain(key);
    }
    const [before, after] = scans as [DockerCall, DockerCall];
    const calls = dockerCalls(w.h);
    const commitAt = calls.findIndex((call) => isHandlerCommit(call.args));
    expect(commitAt).toBeGreaterThan(-1);
    expect(calls.indexOf(before)).toBeLessThan(commitAt); // første skanning før kodejobbens egen commit
    expect(calls.indexOf(after)).toBeGreaterThan(commitAt); // andre mot den endelige commiten ...
    expect(calls.indexOf(after)).toBeLessThan(calls.findIndex((call) => call.args.includes("bundle"))); // ... og før publisering
    const configOf = (call: DockerCall): { base: string; tip?: string } => JSON.parse(call.args[call.args.indexOf(JOB_ENV_SCAN_SCRIPT) + 1] as string) as { base: string; tip?: string };
    expect(configOf(before).tip).toBeUndefined(); // før commit: HEAD og indeksen
    expect(configOf(after).tip).toBe(result["commit_sha"]); // etter commit: den endelige SHA-en som øvre ende, ikke HEAD
    expect(configOf(after).base).toBe(configOf(before).base);
    expect(w.h.logLines.join("\n")).not.toContain(key);
  }, 60_000);

  it("uten jobb-env-verdi (ingen modellnøkkel) kjører ingen eksakt-test, og jobben fullføres", async () => {
    const h = (await createHarness()) as Harness;
    harnesses.push(h);
    const saved: unknown[] = [];
    const handler = createCodingHandler({
      sandbox: new HostJobSandboxRunner({ socketPath: h.socketPath, tokenFile: h.tokenFile }), agent: new ScriptedAgent(),
      artifacts: { save: async (...args: unknown[]) => { saved.push(args); }, list: async () => [] } as unknown as ArtifactStore,
      policy: new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), mandates: new Set(["git:push_branch"]) }),
      identityFor: () => identity, allowedRepos: ["owner/repo"]
    });
    const c = contract();
    const result = await handler(claimed(c), ctx);
    expect(gitSync(h.origins["owner/repo"].dir as string, ["rev-parse", `jarvis/${c.task_id}`])).toBe(result["commit_sha"]);
    expect(scanCalls(h)).toHaveLength(0);
  }, 60_000);

  it("svar fra containeren som ikke er ren protokoll (tom utskrift) stopper lukket: ingenting publiseres", async () => {
    const key = makeKey();
    const w = await wire(new ScriptedAgent(), key);
    w.h.fake.state.onExec = ({ argv }: { argv: string[] }) => (argv.includes(JOB_ENV_SCAN_SCRIPT) ? { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) } : undefined);
    await expectStoppedOnHost(w, claimed(contract()), key, /^secret_scan_incomplete$/);
    expect(scanCalls(w.h)).toHaveLength(1);
  }, 60_000);

  it("containeren svarer med en feilkode og uten utskrift (docker exec avvises): jobben stopper lukket", async () => {
    const key = makeKey();
    const w = await wire(new ScriptedAgent(), key);
    w.h.fake.state.onExec = ({ argv }: { argv: string[] }) => (argv.includes(JOB_ENV_SCAN_SCRIPT) ? { status: 125, stdout: Buffer.alloc(0), stderr: Buffer.from("Error response from daemon: container is not running") } : undefined);
    await expectStoppedOnHost(w, claimed(contract()), key, /^secret_scan_incomplete$/);
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("F1 host: commiten som publiseres er den som er skannet (workeren leser redigert tekst, så kun eksakt-testen i containeren leser den endelige commiten)", () => {
  /** Et signeringsprogram som skriver jobb-env-verdien som signatur. */
  const SIGN_PROGRAM = [
    "#!/bin/sh", "cat > /dev/null", 'printf "\\n[GNUPG:] SIG_CREATED D 1 8 00 1700000000 00 FP\\n" >&2',
    'printf -- "-----BEGIN PGP SIGNATURE-----\\n\\n%s\\n-----END PGP SIGNATURE-----\\n" "$ANTHROPIC_API_KEY"', ""
  ].join("\n");
  const signingAgent = (): ScriptedAgent => new ScriptedAgent(async (exec) => {
    const script = [
      "const fs = require('fs'); const cp = require('child_process'); const path = require('path');",
      `fs.writeFileSync('.git/sign.sh', ${JSON.stringify(SIGN_PROGRAM)}); fs.chmodSync('.git/sign.sh', 0o755);`,
      "const set = (key, value) => cp.execFileSync('git', ['config', key, value]);",
      "set('gpg.program', path.resolve('.git/sign.sh')); set('user.signingkey', 'FP'); set('commit.gpgsign', 'true');"
    ].join("\n");
    const result = await exec("node", ["-e", script]);
    expect(result.code, result.stderr).toBe(0);
  });
  /** Kjører `script` (med verdien i `$K`) i containerens arbeidskatalog rett FØR kodejobbens egen commit, så indeksen endres mellom skanningen og commit-steget. */
  const changeBeforeCommit = (key: string, script: string) => ({ argv, cwd }: { argv: string[]; cwd: string }): undefined => {
    if (isHandlerCommit(argv)) { // i host-modus står `env NAVN=verdi` foran `git` i argv
      const result = spawnSync("sh", ["-c", script], { cwd, encoding: "utf8", env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", K: key } });
      expect(result.status, result.stderr).toBe(0);
    }
    return undefined;
  };

  it("a: signeringskonfig i repoet: commiten som publiseres er usignert og uten verdien, og er den runneren pushet", async () => {
    const key = makeKey();
    const w = await wire(signingAgent(), key);
    const c = contract();
    const result = await w.handler(claimed(c), ctx);
    const sha = String(result["commit_sha"]);
    expect(gitSync(w.origin, ["rev-parse", `jarvis/${c.task_id}`])).toBe(sha);
    const object = gitSync(w.origin, ["cat-file", "commit", sha]);
    expect(object).not.toMatch(/^gpgsig /m);
    expect(object).not.toContain(key);
    expect(w.h.logLines.join("\n")).not.toContain(key);
  }, 60_000);

  it("b: indeksen endres etter skanningen og før kodejobbens commit: skanningen av den endelige commiten i containeren stopper, ingenting publiseres", async () => {
    const key = makeKey();
    const w = await wire(new ScriptedAgent(), key);
    w.h.fake.state.onExec = changeBeforeCommit(key, 'printf %s "$K" > LATE.txt && git add -f LATE.txt');
    await expectStoppedOnHost(w, claimed(contract()), key, /^secret_in_job_output file=changes rule=jobenv:ANTHROPIC_API_KEY$/);
    expect(scanCalls(w.h)).toHaveLength(2); // den første (før commit) var ren; den andre (mot den endelige commiten) traff
  }, 60_000);

  it("kontroll: en sen endring uten verdien fullføres, og nøyaktig den skannede commiten publiseres (med den sene filen)", async () => {
    const key = makeKey();
    const w = await wire(new ScriptedAgent(), key);
    w.h.fake.state.onExec = changeBeforeCommit(key, "printf sen > LATE.txt && git add -f LATE.txt");
    const c = contract();
    const result = await w.handler(claimed(c), ctx);
    const sha = String(result["commit_sha"]);
    expect(gitSync(w.origin, ["rev-parse", `jarvis/${c.task_id}`])).toBe(sha);
    expect(gitSync(w.origin, ["ls-tree", "-r", "--name-only", sha])).toContain("LATE.txt");
    expect(scanCalls(w.h)).toHaveLength(2);
  }, 60_000);
});
