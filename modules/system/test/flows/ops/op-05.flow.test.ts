import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect } from "vitest";
import { OwnerDevice, System, defineFlow, settleDailySchedulers, until, type ApiHandle, type TenantSeed } from "../../../src/index.ts";
import { startHostRunner, type HostRunner } from "../../support/host-runner.ts";

/**
 * OP-05: kodejobb fra eieren til PR med ekte api-, worker- og Postgres-prosesser og den EKTE vertstjenesten (`ops/job-runner` som egen prosess: HTTP over Unix-socket, ekte git mot et lokalt bare-repo,
 * verifisert git-bundle). Faket er kun ytre grenser: Docker-daemonen (riggens fake kjører kommandoene på verten, uten isolasjon), modellen bak `claude` og GitHub-API-et.
 *
 * Bevist: /tasks/submit fra signert eierøkt -> kø -> worker -> klone hos runneren -> agent -> testkommando -> hemmelighetsskann -> commit -> bundle-verifisering -> push av jobb-branch -> PR.
 * Negativt: tale-kanal, fremmed repo, testkommando utenfor allowlisten, agent som bryter testene, agent som skriver modellnøkkelen i repoet, endret CI-arbeidsflyt, commit lagt til etter skannet, annen tenant.
 * IKKE bevist: container-isolasjonen (nettverk, rettigheter, ressursgrenser) og vertsoppsettet (`ops/job-runner/acceptance.sh`), ekte Claude Code CLI, ekte github.com, modellreléet.
 */
const flow = defineFlow("OP-05");

const REPO = "sysflow/code";
const GITHUB_TOKEN = `sys-gh-${randomBytes(12).toString("hex")}`;
const MODEL_KEY = `sys-model-${randomBytes(18).toString("hex")}`;
const FILES = {
  "sum.mjs": "export const sum = (a, b) => a - b;\n",
  "sum.test.mjs": 'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { sum } from "./sum.mjs";\ntest("sum", () => assert.equal(sum(2, 3), 5));\n'
};

interface TaskRow {
  task_id: string;
  status: string;
  last_error: string | null;
  result: unknown;
  owner_person_id: string;
}

describe(`${flow.id} kodejobb: delegert, kjørt hos vertsløperen, publisert som PR`, () => {
  let system: System;
  let api: ApiHandle;
  let runner: HostRunner;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  let device: OwnerDevice;
  let deviceB: OwnerDevice;
  let grant: string;
  let voiceGrant: string;
  let grantB: string;

  const contract = (taskId: string, goal: string, tenant: TenantSeed = owner, extra: { repo?: string; testCommand?: string[] } = {}) => ({
    task_id: taskId,
    owner_person_id: tenant.personId,
    tenant_id: tenant.tenantId,
    goal,
    acceptance_criteria: ["testene består"],
    input: { data: { repo_url: `https://github.com/${extra.repo ?? REPO}.git`, test_command: extra.testCommand ?? ["node", "--test"] }, trust_level: "trusted", provenance: "sys-op05" },
    allowed_tools: ["github"],
    allowed_memory_spaces: [],
    allowed_network_targets: [],
    agent_profile: "coding",
    model_budget_ore: 0,
    retry_policy: { max_attempts: 1, backoff_seconds: 0 },
    max_steps: 1
  });
  const submit = (who: OwnerDevice, token: string, body: ReturnType<typeof contract>) => who.post("/tasks/submit", { grant_token: token, contract: body });
  const tasksOf = async (tenant: TenantSeed): Promise<TaskRow[]> => (await system.rows.of("tasks", tenant.tenantId)) as unknown as TaskRow[];
  const finished = (taskId: string): Promise<TaskRow> =>
    until(`task_${taskId}`, async () => (await tasksOf(owner)).find((t) => t.task_id === taskId && ["completed", "failed", "cancelled"].includes(t.status)), 90_000, 250);
  const jobBranch = (taskId: string): boolean => runner.git("for-each-ref", "--format=%(refname)", `refs/heads/jarvis/${taskId}`) !== "";

  beforeAll(async () => {
    system = await System.create({ label: "op05" });
    system.scanner.addCanary("github_token", GITHUB_TOKEN);
    system.scanner.addCanary("model_key", MODEL_KEY);
    owner = system.db.owner;
    tenantB = await system.db.addTenant("Op05B");
    await settleDailySchedulers(system.db.adminPool);
    runner = await startHostRunner(system.tmp, REPO, FILES);
    // PR-opprettelse godtas bare for en head-gren runneren faktisk har pushet til origin (ellers 422, som GitHub).
    system.vendors.github.setRepo(REPO, { headPushed: (head) => runner.git("for-each-ref", "--format=%(refname)", `refs/heads/${head}`) === `refs/heads/${head}` });
    await system.startWorker({
      flags: {
        JARVIS_JOB_RUNNER: "host",
        JARVIS_JOB_RUNNER_SOCKET: runner.socketPath,
        JARVIS_JOB_RUNNER_TOKEN_FILE: runner.tokenFile,
        JARVIS_CLAUDE_BIN: "claude",
        JARVIS_GIT_ALLOWED_REPOS: REPO,
        JARVIS_GITHUB_TOKEN: GITHUB_TOKEN,
        ANTHROPIC_API_KEY: MODEL_KEY
      }
    });
    api = await system.startApi({ flags: { JARVIS_GIT_ALLOWED_REPOS: REPO } });
    device = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-op05", kind: "windows" });
    grant = await device.authorize();
    const voice = await device.tryAuthorize({ channel: "voice" });
    if (!voice.ok) throw new Error(`voice_grant_refused:${voice.status}`);
    voiceGrant = voice.grant;
    deviceB = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: tenantB, deviceId: "dev-op05-b", kind: "windows" });
    grantB = await deviceB.authorize();
  }, 180_000);

  afterAll(async () => {
    try {
      await system?.stop();
      await runner?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("eieren delegerer en kodejobb: runneren kloner, agenten retter, testene består, den verifiserte committen pushes som jobb-branch og det opprettes en PR", async () => {
    const res = await submit(device, grant, contract("sys-op05-fix", "sys-op05: rett summen"));
    expect(res.status, res.text).toBe(200);
    const task = await finished("sys-op05-fix");
    expect([task.status, task.last_error]).toEqual(["completed", null]);
    const result = task.result as { branch: string; commit_sha: string; tests: string; tests_basis: string; description: string; pr: { status: string; repo: string; pr_number: string } };
    expect(result).toMatchObject({ branch: "jarvis/sys-op05-fix", tests: "passed", tests_basis: "contract_command", pr: { status: "created", repo: REPO, pr_number: "1" } });

    expect(runner.git("rev-parse", "refs/heads/jarvis/sys-op05-fix")).toBe(result.commit_sha);
    expect(runner.git("rev-parse", "refs/heads/main")).toBe(runner.originHead);
    expect(runner.git("rev-list", "--count", "main..jarvis/sys-op05-fix")).toBe("1");
    expect(runner.git("show", "jarvis/sys-op05-fix:sum.mjs")).toBe("export const sum = (a, b) => a + b;");
    expect(runner.git("log", "-1", "--format=%s", "jarvis/sys-op05-fix")).toBe("jarvis: sys-op05: rett summen");
    expect(system.vendors.github.createdPulls).toEqual([{ repo: REPO, number: 1, title: "jarvis: sys-op05: rett summen", head: "jarvis/sys-op05-fix", base: "main", body: "sys-op05: oppdaterte sum.mjs" }]);
    const prCalls = system.vendors.github.requests.filter((r) => r.route === "create_pull");
    expect(prCalls.map((r) => [r.repo, r.authorizationPresent, (r.userAgent ?? "").length > 0])).toEqual([[REPO, true, true]]);

    const calls = runner.agentCalls();
    expect(calls.map((c) => [c.goal, c.keyPresent])).toEqual([["sys-op05: rett summen", true]]);
    expect(calls[0]!.args).toEqual(expect.arrayContaining(["--bare", "--permission-mode", "acceptEdits", "--allowedTools", "Read,Edit"]));
    const artifacts = await system.rows.of("artifacts", owner.tenantId);
    expect(artifacts.map((a) => a["kind"]).sort()).toEqual(["patch", "pr-proposal", "pr-result", "test-log"]);
    expect(String(artifacts.find((a) => a["kind"] === "test-log")!["content"]).startsWith("exit=0")).toBe(true);
  }, 120_000);

  flow.negative("tale uten step-up, et repo utenfor allowlisten og en testkommando utenfor allowlisten stoppes før køen", async () => {
    const byVoice = await submit(device, voiceGrant, contract("sys-op05-voice", "sys-op05: rett summen"));
    expect([byVoice.status, (byVoice.body as { error?: string }).error]).toEqual([403, "step_up_required"]);
    const foreign = await submit(device, grant, contract("sys-op05-foreign", "sys-op05: rett summen", owner, { repo: "sysflow/annet" }));
    expect([foreign.status, (foreign.body as { reason?: string }).reason]).toEqual([400, "coding_input_rejected:git_repo_not_allowlisted"]);
    const shell = await submit(device, grant, contract("sys-op05-shell", "sys-op05: rett summen", owner, { testCommand: ["sh", "-c", "true"] }));
    expect([shell.status, (shell.body as { reason?: string }).reason]).toEqual([400, "coding_input_rejected:test_command_not_allowed"]);
    expect((await tasksOf(owner)).map((t) => t.task_id)).toEqual(["sys-op05-fix"]);
    expect(runner.agentCalls()).toHaveLength(1);
  });

  flow.step("en agent som bryter testene gir en feilet jobb uten push og uten PR", async () => {
    const res = await submit(device, grant, contract("sys-op05-broken", "sys-op05: ødelegg summen"));
    expect(res.status, res.text).toBe(200);
    const task = await finished("sys-op05-broken");
    expect(task.status).toBe("failed");
    expect(String(task.last_error)).toMatch(/^tests_failed/);
    expect(jobBranch("sys-op05-broken")).toBe(false);
    expect(jobBranch("sys-op05-fix")).toBe(true);
    expect(system.vendors.github.createdPulls).toHaveLength(1);
  }, 120_000);

  flow.step("en agent som skriver modellnøkkelen inn i repoet stoppes før commit og push, og verdien lagres ingen steder", async () => {
    const res = await submit(device, grant, contract("sys-op05-leak", "sys-op05: lekk verdien i en fil"));
    expect(res.status, res.text).toBe(200);
    const task = await finished("sys-op05-leak");
    expect(task.status).toBe("failed");
    expect(String(task.last_error)).toContain("secret_in_job_output");
    expect(String(task.last_error)).not.toContain(MODEL_KEY);
    expect(jobBranch("sys-op05-leak")).toBe(false);
    expect(system.vendors.github.createdPulls).toHaveLength(1);
    expect(JSON.stringify(await system.rows.of("artifacts", owner.tenantId))).not.toContain(MODEL_KEY);
  }, 120_000);

  flow.step("vertstjenesten verifiserer bundlen på nytt: en endret CI-arbeidsflyt eller en commit lagt til etter skannet pushes ikke", async () => {
    for (const [taskId, goal, refusal] of [
      ["sys-op05-workflow", "sys-op05: rett summen og endre arbeidsflyt", "path_denied"],
      ["sys-op05-swap", "sys-op05: rett summen og bytt commit", "expected_sha_mismatch"]
    ] as const) {
      const res = await submit(device, grant, contract(taskId, goal));
      expect(res.status, res.text).toBe(200);
      const task = await finished(taskId);
      expect([task.status, String(task.last_error).includes(refusal)], String(task.last_error)).toEqual(["failed", true]);
      expect(jobBranch(taskId), taskId).toBe(false);
    }
    expect(runner.git("rev-parse", "refs/heads/main")).toBe(runner.originHead);
    expect(system.vendors.github.createdPulls).toHaveLength(1);
  }, 120_000);

  flow.tenantProbe("en annen tenant kan ikke delegere kodejobb, verken i egen eller eierens tenant, og får ingen rader", async () => {
    const own = await submit(deviceB, grantB, contract("sys-op05-b", "sys-op05: rett summen", tenantB));
    expect([own.status, (own.body as { error?: string }).error]).toEqual([403, "owner_required"]);
    const forged = await submit(deviceB, grantB, contract("sys-op05-b-forged", "sys-op05: rett summen", owner));
    expect([forged.status, (forged.body as { error?: string }).error]).toEqual([403, "owner_required"]);
    for (const table of ["tasks", "artifacts"]) expect(await system.rows.of(table, tenantB.tenantId), table).toEqual([]);
    const report = await system.rows.isolationReport([owner.tenantId, tenantB.tenantId]);
    expect(report.violations).toEqual([]);
    for (const table of ["tasks", "artifacts"]) expect(report.populated, table).toContain(table);
    expect(runner.agentCalls()).toHaveLength(5);
  });

  flow.step("ingen uventet utgående trafikk, ingen hemmeligheter i logg og ingen udekkede feillinjer", async () => {
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
  });
});
