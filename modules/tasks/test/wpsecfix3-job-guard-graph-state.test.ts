import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { IdentityContext, JobContract } from "@jarvis/contracts";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import {
  GIT_LOCAL_HARDENING_ARGS, HostJobSandboxRunner, ProcessSandboxRunner, createCodingHandler,
  type ArtifactStore, type ClaimedTask, type CodingAgentAdapter, type CodingAgentExec, type JobContext, type Sandbox, type SandboxRunner
} from "@jarvis/tasks";
import { GIT_GRAPH_ENV } from "../src/job-container-spec.mjs";
import { credentialFreeEnvs } from "./support/job-call-env.ts";
import { DockerJobSandboxRunner, type DockerExec, type JobContainerPolicy } from "../src/job-container.ts";
import { scanJobEnvInSandbox } from "../src/job-env-scan.ts";
// @ts-expect-error - .mjs uten typer (ops/job-runner)
import { createFakeDocker } from "../../../ops/job-runner/test/support/fake-docker.mjs";
// @ts-expect-error - .mjs uten typer (ops/job-runner)
import { createHarness, gitSync } from "../../../ops/job-runner/test/support/harness.mjs";
import { ScriptAgent, claimed, expectPushedExactly, expectStopped, git, isHandlerCommit, jobContext, makeKey, makeOrigin, setup, type Call, type SandboxRun } from "./support/secfix3-job-harness.ts";

/**
 * WP-SECFIX3: skanningen og publiseringen følger foreldrene commit-objektene selv oppgir. Git leser også hvilke foreldre en commit har fra filer i `.git` (grafinfo, avgrensningsfil, commit-graph), og de kan agenten skrive;
 * uten at de er lukket kan det som leses være noe annet enn det som sendes. Ekte `git` i alle tre kjøremoduser: prosess (`ProcessSandboxRunner`), container (`DockerJobSandboxRunner` mot den fiktive `docker`-en
 * vertstjenestens tester bruker) og vert (den ekte runner-tjenesten over Unix-socket). Nøkler og mønsterverdier bygges ved kjøring.
 */

const NAME = "ANTHROPIC_API_KEY";
/** Verdiene kodejobbens egne git-kall, skanneskriptet og publiseringen går med (pinnet her som tekst, ikke importert). */
const GRAPH_ENV = { GIT_GRAFT_FILE: "/dev/null", GIT_SHALLOW_FILE: "/dev/null" };
const GRAPH_ENV_ARGV = ["GIT_GRAFT_FILE=/dev/null", "GIT_SHALLOW_FILE=/dev/null"];
const identity: IdentityContext = { person_id: "person-owner", tenant_id: "tenant-a", memory_space_id: "personal", session_id: "sess-graph", device_id: "dev-pc", channel: "web", auth_strength: "active" };
const IDENTITY = ["GIT_AUTHOR_NAME=jarvis-worker", "GIT_AUTHOR_EMAIL=worker@jarvis.invalid", "GIT_COMMITTER_NAME=jarvis-worker", "GIT_COMMITTER_EMAIL=worker@jarvis.invalid"];
const POLICY: JobContainerPolicy = { image: `node:22-bookworm-slim@sha256:${"a".repeat(64)}`, network: "jarvis-jobs", egressProxyUrl: "http://job-egress:3128" };

/** Endrer foreldrelisten for `HEAD~1` i en commit-graph som allerede er skrevet (den får `HEAD~3` som eneste forelder), med gyldig sjekksum. */
const REWRITE_GRAPH_PARENT = [
  'const fs = require("node:fs"), cp = require("node:child_process"), crypto = require("node:crypto");',
  'const rev = (r) => cp.execFileSync("git", ["rev-parse", r], { encoding: "utf8" }).trim();',
  'const file = ".git/objects/info/commit-graph";',
  "const data = Buffer.from(fs.readFileSync(file));",
  'const chunks = Array.from({ length: data[6] + 1 }, (_, i) => ({ id: data.toString("latin1", 8 + 12 * i, 12 + 12 * i), at: Number(data.readBigUInt64BE(12 + 12 * i)) }));',
  "const at = (id) => chunks.find((c) => c.id === id).at;",
  'const from = at("OIDL");',
  "const to = Math.min(...chunks.filter((c) => c.at > from).map((c) => c.at));",
  "const oids = [];",
  'for (let p = from; p < to; p += 20) oids.push(data.toString("hex", p, p + 20));',
  'const entry = at("CDAT") + 36 * oids.indexOf(rev("HEAD~1"));',
  'data.writeUInt32BE(oids.indexOf(rev("HEAD~3")), entry + 20);',
  "data.writeUInt32BE(0x70000000, entry + 24);",
  'crypto.createHash("sha1").update(data.subarray(0, data.length - 20)).digest().copy(data, data.length - 20);',
  "fs.rmSync(file);",
  "fs.writeFileSync(file, data);"
].join(" ");

interface GraphState { name: string; path: string; write: string }
/** Tilstandene: `write` kjøres i arbeidskopien etter `history` og tar commiten `L` (to under toppen) ut av det et git-kall uten lukking leser. */
const STATES: GraphState[] = [
  { name: "lokal grafinfo", path: ".git/info/grafts", write: `mkdir -p .git/info && printf '%s %s\\n' "$(git rev-parse HEAD~1)" "$(git rev-parse HEAD~3)" > .git/info/grafts` },
  { name: "avgrensningsfil", path: ".git/shallow", write: "git rev-parse HEAD~1 > .git/shallow" },
  { name: "commit-graph", path: ".git/objects/info/commit-graph", write: `git commit-graph write --reachable && node -e '${REWRITE_GRAPH_PARENT}'` }
];

/**
 * Tre commits på jobb-branchen: `L` legger til en fil med `content` (et sh-uttrykk), `A` fjerner den og `T` ligger på toppen (tom). Bare den filen committes (og `T` tar ingenting fra indeksen),
 * så indeksen ellers står urørt.
 */
const history = (content: string): string => `printf %s ${content} > LEAK.txt && git add -f LEAK.txt && git commit -q -m L -- LEAK.txt && git rm -q LEAK.txt && git commit -q -m A -- LEAK.txt && git commit -q --allow-empty --only -m T`;
/** Kontroll av forutsetningen: tilstanden tar faktisk `L` ut av et vanlig git-kall (ellers beviser testen ingenting). */
const STATE_EFFECTIVE = "! git log --format=%s | grep -qx L";
const historyWithState = (state: GraphState, content: string): string => `${history(content)} && ${state.write} && ${STATE_EFFECTIVE}`;

const sh = async (exec: CodingAgentExec | SandboxRun, script: string): Promise<void> => {
  const r = await exec("sh", ["-c", script]);
  expect(r.code, `${r.stderr}${r.stdout}`).toBe(0);
};

const LEAK_IN_FILE = /^secret_in_job_output file=LEAK\.txt rule=jobenv:ANTHROPIC_API_KEY$/;
const LEAK_IN_CHANGES = /^secret_in_job_output file=changes rule=jobenv:ANTHROPIC_API_KEY$/;
const KEY_EXPRESSION = `"$${NAME}"`;

// ---------------------------------------------------------------------------------------------------------------------------------
const fakes: Array<{ dispose: () => void }> = [];
afterEach(() => { for (const fake of fakes.splice(0)) fake.dispose(); });

/** `DockerJobSandboxRunner` mot den fiktive `docker`-en (ekte kommandoer i jobbkatalogen). Commit-identiteten kommer fra jobb-imaget i produksjon og legges her inn ved `create`. */
function containerRunner(): DockerJobSandboxRunner {
  const fake = createFakeDocker();
  fakes.push(fake);
  const exec: DockerExec = async (_bin, args, options) => {
    const argv = args[0] === "create" ? ["create", ...IDENTITY.flatMap((entry) => ["-e", entry]), ...args.slice(1)] : args;
    const r = await fake.exec(argv, { ...(options.env ? { env: options.env } : {}), ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}) });
    return { status: r.status, stdout: r.stdout.toString("utf8"), stderr: r.stderr.toString("utf8"), timedOut: r.timedOut };
  };
  return new DockerJobSandboxRunner(POLICY, exec);
}

const LOCAL_MODES: Array<{ mode: string; inner: () => SandboxRunner }> = [
  { mode: "prosess", inner: () => new ProcessSandboxRunner() },
  { mode: "container", inner: containerRunner }
];

describe.each(LOCAL_MODES)("kjøremodus $mode: skanningen og pushen følger foreldrene i commit-objektene", ({ inner }) => {
  const origin = makeOrigin(true);
  const job = (agent: ScriptAgent, key: string) => setup({ agent, origin, credential: { value: key }, inner: inner() });

  describe.each(STATES)("$name", (state) => {
    it("skanningen leser hele historikken som pushes, når tilstanden kommer fra agentens kjøring", async () => {
      const key = makeKey();
      const harness = job(new ScriptAgent(async (exec) => { await sh(exec, historyWithState(state, KEY_EXPRESSION)); }), key);
      harness.runner.beforePush = async (exec) => { await sh(exec, `rm -f ${state.path}`); };
      await expectStopped(harness, origin, claimed(), [key], LEAK_IN_FILE);
    }, 60_000);

    it("skanningen av den endelige commiten leser hele historikken, også når tilstanden kommer etter den første skanningen", async () => {
      const key = makeKey();
      const harness = job(new ScriptAgent(), key);
      harness.runner.beforeCommit = async (exec) => { await sh(exec, historyWithState(state, KEY_EXPRESSION)); };
      harness.runner.beforePush = async (exec) => { await sh(exec, `rm -f ${state.path}`); };
      await expectStopped(harness, origin, claimed(), [key], LEAK_IN_FILE);
    }, 60_000);

    it("tilstand som blir liggende i arbeidskopien endrer ikke det en ren jobb publiserer: hele historikken pushes", async () => {
      const harness = job(new ScriptAgent(async (exec) => { await sh(exec, historyWithState(state, "ufarlig")); }), makeKey());
      const task = claimed();
      const commit = expectPushedExactly(harness, origin, task, await harness.handler(task, jobContext));
      expect(git(origin, "log", "--format=%s", `main..${commit}`).split("\n")).toEqual(["jarvis: secfix3 git-tilstand", "T", "A", "L"]);
    }, 60_000);
  });

  it("kodejobbens egne git-kall og pushen går uten grafinfo og avgrensningsfil (faste verdier); agentens egne git-kall går uten dem", async () => {
    const harness = job(new ScriptAgent(async (exec) => { await exec("git", ["rev-list", "--count", "HEAD"]); }), makeKey());
    const task = claimed();
    expectPushedExactly(harness, origin, task, await harness.handler(task, jobContext));
    const agentArgs = [...GIT_LOCAL_HARDENING_ARGS, "rev-list", "--count", "HEAD"];
    const gitCalls = harness.runner.calls.filter((call) => call.command === "git" && !call.args.includes("clone"));
    const isAgentCall = (call: Call): boolean => JSON.stringify(call.args) === JSON.stringify(agentArgs);
    const own = gitCalls.filter((call) => !isAgentCall(call));
    expect(own.length).toBeGreaterThan(10); // utsjekk, lesing, commit og push
    const isCleanCall = (call: Call): boolean => call.args[0] === "init" || call.args.some((a) => a.startsWith("--git-dir="));
    expect(own.filter(isCleanCall).length).toBeGreaterThan(5); // det rene repoet: init, uthenting, lesing og push
    for (const call of own) {
      if (!isCleanCall(call)) expect(call.env, call.args.join(" ")).toEqual(GRAPH_ENV);
      else {
        expect(call.env?.["GIT_SHALLOW_FILE"], call.args.join(" ")).toMatch(/jarvis-clean-[^/]+\/shallow$/);
        expect(credentialFreeEnvs(call.env), call.args.join(" ")).toContainEqual(call.env);
      }
    }
    expect(gitCalls.filter(isAgentCall)).toHaveLength(1);
    expect(gitCalls.find(isAgentCall)?.env).toBeUndefined();
    const push = harness.runner.push()?.args ?? [];
    expect(push).toEqual(expect.arrayContaining(["push.followTags=false", "core.commitGraph=false", "advice.graftFileDeprecated=false"]));
    expect(push.indexOf("core.commitGraph=false")).toBeLessThan(push.indexOf("push"));
    expect(push.indexOf("advice.graftFileDeprecated=false")).toBeLessThan(push.indexOf("push"));
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe("eksakt-testen i sandboxen setter selv verdiene: skriptets git-kall følger foreldrene i commit-objektene", () => {
  const sandboxes: Sandbox[] = [];
  afterEach(async () => { await Promise.all(sandboxes.splice(0).map((sandbox) => sandbox.dispose())); });

  /** Et repo med en base-commit i en prosess-sandbox med `jobEnv` som miljø, og `history` med tilstanden `state` lagt oppå. */
  async function repoWith(jobEnv: Record<string, string>, state: Pick<GraphState, "write">) {
    const sandbox = await new ProcessSandboxRunner().create(jobEnv);
    sandboxes.push(sandbox);
    const must = async (script: string): Promise<string> => {
      const r = await sandbox.exec("sh", ["-c", script]);
      expect(r.code, r.stderr).toBe(0);
      return r.stdout.trim();
    };
    await must("git init --quiet --initial-branch=main . && printf '# repo\\n' > README.md && git add -A && git commit -q -m seed");
    const baseSha = await must("git rev-parse HEAD");
    await must(historyWithState({ name: "", path: "", write: state.write }, KEY_EXPRESSION));
    const tip = await must("git rev-parse HEAD");
    const exec = (command: string, args: string[], timeoutMs?: number) => sandbox.exec(command, args, timeoutMs);
    return { exec, baseSha, tip };
  }

  it.each(STATES)("tilstanden ligger i arbeidskopien ($name)", async (state) => {
    const jobEnv = { [NAME]: makeKey() };
    const r = await repoWith(jobEnv, state);
    expect(await scanJobEnvInSandbox({ exec: r.exec, jobEnv, baseSha: r.baseSha, commitSha: r.tip })).toEqual({ file: "changes", rule: `jobenv:${NAME}` });
  }, 60_000);

  it("skriptets egne verdier gjelder foran sandboxens miljø (her en variabel som peker på en annen avgrensningsfil)", async () => {
    const jobEnv = { [NAME]: makeKey(), GIT_SHALLOW_FILE: ".git/avg" }; // under 9 tegn: ikke en verdi vakten sammenligner
    const r = await repoWith(jobEnv, { write: "git rev-parse HEAD~1 > .git/avg" });
    expect(await scanJobEnvInSandbox({ exec: r.exec, jobEnv, baseSha: r.baseSha, commitSha: r.tip })).toEqual({ file: "changes", rule: `jobenv:${NAME}` });
  }, 60_000);

  it("de faste verdiene er de to /dev/null-variablene, og kan ikke endres etter innlasting", () => {
    expect(GIT_GRAPH_ENV).toEqual(GRAPH_ENV);
    expect(Object.isFrozen(GIT_GRAPH_ENV)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
type HostHarness = Awaited<ReturnType<typeof createHarness>>;
const hosts: HostHarness[] = [];
afterEach(async () => { await Promise.all(hosts.splice(0).map((h) => h.close())); });

type Exec = { argv: string[]; cwd: string; container: { env: Record<string, string> } };
/** Kjører `script` i containerens arbeidskatalog med containerens miljø (jobb-env og commit-identitet), slik en prosess i containeren ville gjort. */
const shellIn = ({ cwd, container }: Exec, script: string): void => {
  const r = spawnSync("sh", ["-c", script], { cwd, encoding: "utf8", env: { ...container.env, PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
  expect(r.status, `${r.stderr}${r.stdout}`).toBe(0);
};
const isBundle = (args: readonly string[]): boolean => args.includes("bundle");

const hostCtx: JobContext = { attempts: 1, checkpoint: null, saveCheckpoint: async () => undefined, assertNotCancelled: async () => undefined };
function hostTask(): ClaimedTask {
  const contract = {
    task_id: `task-${randomUUID()}`, owner_person_id: "person-owner", tenant_id: "tenant-a", goal: "secfix3 grafinfo", acceptance_criteria: ["fullfører"],
    input: { data: { repo_url: "https://github.com/owner/repo" }, trust_level: "internal", provenance: "test" } as JobContract["input"], allowed_tools: [], allowed_memory_spaces: ["personal"],
    allowed_network_targets: [], agent_profile: "coding", model_budget_ore: 1000, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 3
  } as JobContract;
  return { task_id: contract.task_id, tenant_id: contract.tenant_id, contract, attempts: 1, checkpoint: null };
}

async function hostJob(agent: CodingAgentAdapter, key: string, options: Record<string, unknown> = {}) {
  const h = (await createHarness(options)) as HostHarness;
  hosts.push(h);
  const handler = createCodingHandler({
    sandbox: new HostJobSandboxRunner({ socketPath: h.socketPath, tokenFile: h.tokenFile }), agent,
    artifacts: { save: async () => undefined, list: async () => [] } as unknown as ArtifactStore,
    policy: new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), mandates: new Set(["git:push_branch"]) }),
    identityFor: () => identity, claudeCodeCredential: { secretProvider: { get: async () => key } }, allowedRepos: ["owner/repo"]
  });
  return { h, handler, origin: h.origins["owner/repo"].dir as string };
}

/** Stoppet før publisering: riktig feil uten verdien, ingen bundle laget og ingen jobb-branch i origin. */
async function expectHostStopped(job: Awaited<ReturnType<typeof hostJob>>, value: string, expected: RegExp): Promise<void> {
  const task = hostTask();
  const error = await job.handler(task, hostCtx).then(() => null, (err: Error) => err);
  expect(error, "jobben skulle feile").not.toBeNull();
  expect(error?.message).toMatch(expected);
  expect(error?.message).not.toContain(value);
  expect((job.h.fake.calls as Array<{ args: string[] }>).some((call) => isBundle(call.args))).toBe(false);
  expect(gitSync(job.origin, ["branch", "--list", `jarvis/${task.task_id}`])).toBe("");
}

describe("kjøremodus vert: skanningen og publiseringen følger foreldrene i commit-objektene", () => {
  describe.each(STATES)("$name", (state) => {
    it("skanningen leser hele historikken som publiseres, når tilstanden kommer fra agentens kjøring", async () => {
      const key = makeKey();
      const job = await hostJob(new ScriptAgent(async (exec) => { await sh(exec, historyWithState(state, KEY_EXPRESSION)); }), key);
      job.h.fake.state.onExec = (ctx: Exec) => { if (isBundle(ctx.argv)) rmSync(join(ctx.cwd, state.path), { force: true }); return undefined; };
      await expectHostStopped(job, key, LEAK_IN_CHANGES);
    }, 60_000);

    it("skanningen av den endelige commiten leser hele historikken, også når tilstanden kommer etter den første skanningen", async () => {
      const key = makeKey();
      const job = await hostJob(new ScriptAgent(), key);
      job.h.fake.state.onExec = (ctx: Exec) => {
        if (isHandlerCommit(ctx.argv)) shellIn(ctx, historyWithState(state, KEY_EXPRESSION));
        if (isBundle(ctx.argv)) rmSync(join(ctx.cwd, state.path), { force: true });
        return undefined;
      };
      await expectHostStopped(job, key, LEAK_IN_CHANGES);
    }, 60_000);

    it("tilstand som blir liggende i arbeidskopien endrer ikke det en ren jobb publiserer: hele historikken publiseres", async () => {
      const job = await hostJob(new ScriptAgent(async (exec) => { await sh(exec, historyWithState(state, "ufarlig")); }), makeKey());
      const task = hostTask();
      const result = await job.handler(task, hostCtx);
      const commit = String(result["commit_sha"]);
      expect(gitSync(job.origin, ["rev-parse", `jarvis/${task.task_id}`])).toBe(commit);
      expect(gitSync(job.origin, ["log", "--format=%s", `main..${commit}`]).split("\n")).toEqual(["jarvis: secfix3 grafinfo", "T", "A", "L"]);
    }, 60_000);
  });

  /** Mønsterverdien er ikke en jobb-env-verdi: bare mønsterskanneren hos workeren (git-kallene i containeren) kan finne den, ikke eksakt-testen. */
  it.each(STATES)("mønsterskanneren leser hele historikken som publiseres ($name)", async (state) => {
    const token = ["ghp", "_", randomBytes(18).toString("hex")].join("");
    const job = await hostJob(new ScriptAgent(async (exec) => { await sh(exec, historyWithState(state, `'${token}'`)); }), makeKey());
    job.h.fake.state.onExec = (ctx: Exec) => { if (isBundle(ctx.argv)) rmSync(join(ctx.cwd, state.path), { force: true }); return undefined; };
    await expectHostStopped(job, token, /^secret_in_job_output file=LEAK\.txt rule=(?!jobenv:)\S+$/);
  }, 60_000);

  it("kodejobbens egne git-kall får verdiene i argv (ingen env per kall gjennom runneren), bundle-kallet får dem som env; agentens egne git-kall får ingen av delene", async () => {
    const job = await hostJob(new ScriptAgent(async (exec) => { await exec("git", ["rev-list", "--count", "HEAD"]); }), makeKey());
    const task = hostTask();
    const result = await job.handler(task, hostCtx);
    expect(gitSync(job.origin, ["rev-parse", `jarvis/${task.task_id}`])).toBe(result["commit_sha"]);

    const execs = (job.h.fake.calls as Array<{ args: string[]; env: Record<string, string> }>)
      .filter((call) => call.args[0] === "exec")
      .map((call) => ({ argv: call.args.slice(call.args.findIndex((a) => a.startsWith("jarvis-job-")) + 1), env: call.env }));
    const gitExecs = execs.filter((call) => call.argv[0] === "git" || call.argv[0] === "env");
    const agentArgv = ["git", ...GIT_LOCAL_HARDENING_ARGS, "rev-list", "--count", "HEAD"];
    const agent = gitExecs.filter((call) => JSON.stringify(call.argv) === JSON.stringify(agentArgv));
    expect(agent).toHaveLength(1);
    expect(agent[0]?.env).toEqual({});

    const own = gitExecs.filter((call) => call.argv[0] === "env");
    expect(own.length).toBeGreaterThan(10); // utsjekk, lesing og commit
    const isClean = (argv: string[]): boolean => argv.includes("GIT_CONFIG_GLOBAL=/dev/null");
    for (const call of own.filter((c) => !isClean(c.argv))) {
      expect(call.argv.slice(0, 4), call.argv.join(" ")).toEqual(["env", ...GRAPH_ENV_ARGV, "git"]);
      expect(call.argv.slice(4, 4 + GIT_LOCAL_HARDENING_ARGS.length)).toEqual([...GIT_LOCAL_HARDENING_ARGS]);
      expect(call.env).toEqual({});
    }
    // Det rene repoet (init, uthenting, lesing): isolasjonen står i argv, og ingenting går som env per kall.
    const clean = own.filter((c) => isClean(c.argv));
    expect(clean.length).toBeGreaterThan(5);
    for (const call of clean) {
      const variables = Object.fromEntries(call.argv.slice(1, call.argv.indexOf("git")).map((v) => [v.slice(0, v.indexOf("=")), v.slice(v.indexOf("=") + 1)]));
      expect(credentialFreeEnvs(variables), call.argv.join(" ")).toContainEqual(variables);
      expect(variables["GIT_SHALLOW_FILE"]).toMatch(/jarvis-clean-[^/]+\/shallow$/);
      expect(call.env).toEqual({});
    }

    const bundles = execs.filter((call) => isBundle(call.argv));
    expect(bundles).toHaveLength(1);
    expect(bundles[0]?.env).toEqual(GRAPH_ENV);
    expect(bundles[0]?.argv.indexOf("core.commitGraph=false")).toBeGreaterThan(0);
    expect(bundles[0]?.argv.indexOf("core.commitGraph=false")).toBeLessThan(bundles[0]?.argv.indexOf("bundle") as number);
    // Ingen annen git-kjøring i containeren enn de tre slagene over.
    expect(gitExecs).toHaveLength(own.length + agent.length + bundles.length);
  }, 60_000);

  it("kontroll: en grunn arbeidskopi (avgrenset klonedybde) går som vanlig, og agenten kan fortsatt lese hele sin egen historikk", async () => {
    let agentLog = "";
    const agent = new ScriptAgent(async (exec) => {
      await sh(exec, "test -f .git/shallow");
      const log = await exec("git", ["log", "--oneline"]);
      expect(log.code, log.stderr).toBe(0);
      agentLog = log.stdout;
    });
    const job = await hostJob(agent, makeKey(), { runner: { clone_depth: 1 }, origins: { "owner/repo": { commits: 4 } } });
    const task = hostTask();
    const result = await job.handler(task, hostCtx);
    const commit = String(result["commit_sha"]);
    expect(agentLog.trim().split("\n")).toHaveLength(1); // den grunne kopien har kun tuppen
    expect(gitSync(job.origin, ["rev-parse", `jarvis/${task.task_id}`])).toBe(commit);
    expect(gitSync(job.origin, ["rev-parse", `${commit}^`])).toBe(job.h.origins["owner/repo"].head);
  }, 60_000);
});
