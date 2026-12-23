import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { IdentityContext, JobContract } from "@jarvis/contracts";
import { PgApprovalStore } from "@jarvis/core";
import { KnowledgeSyncRunner, parseKnowledgeSources, type ConfiguredKnowledgeSource } from "@jarvis/knowledge";
import { LocalHashEmbedding } from "@jarvis/memory";
import { MemoryTraceSink, ModelGateway } from "@jarvis/model-gateway";
import { InMemoryDeviceRegistry, KillSwitch, PolicyGateway } from "@jarvis/policy";
import type { ModelProviderAdapter, ModelRequest, ModelResult, ToolCallRequest } from "@jarvis/provider-adapters";
import { InProcessWorker, PgTaskQueue, TaskService } from "@jarvis/tasks";
import { MeshToolExecutor, ToolGateway, allMeshTools, type SecretProvider } from "@jarvis/tool-gateway";
import { MemoryAlertSink, Watchdog, costExplosionCheck, databaseCheck } from "@jarvis/watchdog";
import { executiveHandler } from "../src/executive.ts";
import { EXECUTIVE_DRAIN_JOB, EXECUTIVE_DRAIN_LOG_EVERY_MS, executiveDrainTick, underBrake } from "../src/kill-switch-brake.ts";
import { seedTenants, startH0Db, type H0Db } from "./support/h0-db.ts";

/**
 * WP-SECFIX4b (R-MED): hva nødbremsen faktisk stanser i worker-containeren for oppgaver som ALLEREDE kjører, og hva `costExplosionCheck` (nødstoppen som slår den durable bryteren på) stanser etter denne pakken. Alt mot EKTE Postgres (app-rolle, RLS),
 * den EKTE durable `KillSwitch`, EKTE `PolicyGateway`/`TaskService`/`ToolGateway`/`MeshToolExecutor`, den EKTE executive-handleren og en EKTE `ModelGateway` (kun leverandøren er en teller). Bremsen slås på/av som en annen prosess (rad i `owner_control_state`).
 * Funnene som testene fastslår (og som runbook §7 og registerets `deferred` gjengir med status PARTIAL):
 *  - verktøykall fra en kjørende oppgave nektes av Policy Gateway (`kill_switch_active`), og oppgavetjenesten (opprett/send inn/les/avbryt) nekter også, så en kjørende oppgave kan ikke avbrytes via den veien mens bryteren er på,
 *  - modellkall er IKKE stoppet (ModelGateway har ingen bremsesjekk): et kall som starter etter at bryteren er slått på, og et som allerede pågår, fullføres og oppgaven blir ferdig,
 *  - en oppgave som kjører avbrytes ikke, men ingen NY claimes (hverken senere i runden eller ved neste tikk), og `costExplosionCheck` stanser dermed nye claim og ny synk i workeren; vakthunden fortsetter å varsle.
 * Ikke dekket (NOT VERIFIED): sandkassearbeid midt i et steg (ingen sandkasse her) og den ekte worker-PROSESSEN i Docker (DEFERRED til SYS-INT-harnessen).
 */
let db: H0Db;
const TENANT = "tenant-sfx4r";
const OWNER = "person-sfx4r";
const authority = { owner_person_id: OWNER, owner_tenants: [TENANT] };
const identity: IdentityContext = { person_id: OWNER, tenant_id: TENANT, memory_space_id: "personal", session_id: "s-sfx4r", device_id: "dev-sfx4r", channel: "web", auth_strength: "signed" };
const secrets: SecretProvider = { name: "test", async get() { return "test-token"; } };
let killSwitch: KillSwitch;
let queue: PgTaskQueue;
let taskService: TaskService;
let toolGateway: ToolGateway;
let logSpy: ReturnType<typeof vi.spyOn>;
const transportCalls: string[] = [];
let base = "";
let root = "";

async function setBrake(on: boolean): Promise<void> {
  if (on) {
    await db.adminPool.query(
      `INSERT INTO owner_control_state (control_kind, control_target, reason, actor_person_id, changed_at) VALUES ('kill_switch', 'GLOBAL', 'secfix4b-test', $1, now())
       ON CONFLICT (control_kind, control_target) DO UPDATE SET reason = EXCLUDED.reason, changed_at = now()`, [OWNER]);
  } else {
    await db.adminPool.query(`DELETE FROM owner_control_state WHERE control_kind = 'kill_switch' AND control_target = 'GLOBAL'`);
  }
}
const promptContract = (prompt: string): JobContract => ({
  task_id: `task-${randomUUID()}`, owner_person_id: OWNER, tenant_id: TENANT, goal: "løpende oppgave", acceptance_criteria: ["fullfører"], input: { data: { prompt }, trust_level: "internal", provenance: "test" },
  allowed_tools: [], allowed_memory_spaces: ["personal"], allowed_network_targets: [], agent_profile: "executive", model_budget_ore: 1000, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 3
});
async function submitPrompt(prompt = "hei"): Promise<string> {
  const result = await taskService.submit(identity, promptContract(prompt));
  if (!result.ok) throw new Error(`submit feilet: ${result.reason}`);
  return result.value.task_id;
}
const statusOf = async (id: string): Promise<string> => ((await db.adminPool.query("SELECT status FROM tasks WHERE task_id = $1", [id])).rows[0] as { status: string }).status;
const taskCount = async (): Promise<number> => Number(((await db.adminPool.query("SELECT count(*) AS n FROM tasks WHERE tenant_id = $1", [TENANT])).rows[0] as { n: string }).n);
const hop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const until = async (cond: () => boolean | Promise<boolean>, timeoutMs = 8_000): Promise<void> => {
  const t0 = Date.now();
  while (!(await cond())) {
    if (Date.now() - t0 > timeoutMs) throw new Error("until: tidsavbrudd");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};
const skipLines = (job: string): Array<Record<string, unknown>> => logSpy.mock.calls
  .map((c: unknown[]) => { try { return JSON.parse(String(c[0])) as Record<string, unknown>; } catch { return {}; } })
  .filter((l: Record<string, unknown>) => l["msg"] === "sweep_skipped_kill_switch" && l["job"] === job);

type Spy = ModelProviderAdapter & { calls: ModelRequest[] };
function spyProvider(onCall?: (n: number) => Promise<void>): Spy {
  const calls: ModelRequest[] = [];
  return {
    name: "gemma_local", model: "gemma-local", calls, available: () => true,
    complete: async (request: ModelRequest): Promise<ModelResult> => {
      calls.push(request);
      await onCall?.(calls.length);
      return { text: "svar fra den lokale modellen", usage: { input_tokens: 10, output_tokens: 5 }, provider: "gemma_local", model: "gemma-local", finish_reason: "stop" };
    }
  };
}
const gatewayFor = (provider: Spy): ModelGateway => new ModelGateway({ pool: db.appPool, trace: new MemoryTraceSink(), providers: [provider] });

beforeAll(async () => {
  db = await startH0Db("sfx4r");
  await seedTenants(db.adminPool, [{ tenant_id: TENANT, person_id: OWNER }]);
  killSwitch = new KillSwitch(db.appPool, authority);
  queue = new PgTaskQueue(db.appPool);
  const policy = new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new PgApprovalStore(db.appPool), killSwitch, authority });
  taskService = new TaskService(db.appPool, queue, policy);
  toolGateway = new ToolGateway(db.appPool, policy, secrets);
  toolGateway.register({
    tool_id: "probe", action: "read_status", description: "Les en statusverdi (klasse A, kun test)", input_schema: z.object({}).strict() as never, capability_class: "A", scopes: [], reversible: true,
    rollback_procedure: "ingen (lesing)", idempotent_external: true, timeout_ms: 5_000, rate_limit_per_minute: 600, credential_ref: "PROBE_REF", output_trust: "internal",
    transport: { async invoke(action) { transportCalls.push(action); return { data: { ok: true } }; } }
  });
  base = await realpath(await mkdtemp(join(tmpdir(), "jarvis-sfx4r-")));
  root = join(base, "notater");
  await mkdir(root);
}, 240_000);

afterAll(async () => { await db?.stop(); }, 120_000);

beforeEach(async () => {
  logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  await setBrake(false);
  await underBrake(killSwitch, EXECUTIVE_DRAIN_JOB, async () => undefined); // nullstiller demperen for hopp-loggen
  await underBrake(killSwitch, "knowledge-sync-runner", async () => undefined);
  transportCalls.length = 0;
});
afterEach(async () => {
  logSpy.mockRestore();
  await setBrake(false);
  await db.adminPool.query("UPDATE tasks SET status = 'cancelled' WHERE status = 'created'");
});

describe("kjørende oppgaver når bryteren slås på: hva som stoppes og hva som IKKE stoppes (PARTIAL)", () => {
  it("modellkall etter at bryteren er slått på er IKKE nektet (ModelGateway har ingen bremsesjekk): den EKTE executive-handleren kaller modellen mens bryteren er PÅ, og oppgaven blir ferdig", async () => {
    const provider = spyProvider();
    const executive = executiveHandler({ gateway: gatewayFor(provider) });
    const worker = new InProcessWorker(queue, 60);
    worker.register("executive", async (task, ctx) => { await setBrake(true); return executive(task, ctx); }); // eieren trykker på bremsen mens oppgaven kjører
    const id = await submitPrompt();
    expect(await worker.drain(1)).toBe(1);
    expect(await killSwitch.isActiveDurable(), "bremsen står PÅ").toBe(true);
    expect(provider.calls, "modellkallet gikk gjennom").toHaveLength(1);
    expect(await statusOf(id)).toBe("completed");
  });

  it("et modellkall som allerede pågår når bryteren slås på stoppes ikke: det fullføres, oppgaven blir ferdig, og NESTE oppgave i køen claimes ikke", async () => {
    const provider = spyProvider(async () => { await setBrake(true); }); // bryteren slås på MIDT i modellkallet
    const worker = new InProcessWorker(queue, 60);
    worker.register("executive", executiveHandler({ gateway: gatewayFor(provider) }));
    const first = await submitPrompt("første");
    const second = await submitPrompt("andre");
    const tick = executiveDrainTick(killSwitch, (mayContinue) => worker.drain(undefined, mayContinue), (err) => { throw err; }); // samme sammensetning som worker-main
    tick();
    await until(async () => (await statusOf(first)) === "completed" || (await statusOf(second)) === "completed");
    await hop();
    await until(() => skipLines(EXECUTIVE_DRAIN_JOB).length > 0);
    expect(provider.calls, "kun ett modellkall ble gjort").toHaveLength(1);
    const statuses = [await statusOf(first), await statusOf(second)].sort();
    expect(statuses, "ett fullført, ett urørt i køen").toEqual(["completed", "created"]);
    expect(skipLines(EXECUTIVE_DRAIN_JOB).map((l) => l["reason"])).toEqual(["kill_switch_active"]);
  });

  it("verktøykall: den kjørende oppgavens NESTE verktøykall (EKTE MeshToolExecutor -> ToolGateway -> PolicyGateway) nektes med kill_switch_active og verktøyet nås aldri; kontroll: samme kall med bremsen AV går gjennom", async () => {
    const executor = new MeshToolExecutor(toolGateway, identity, 20_000, allMeshTools(toolGateway));
    const call = (n: number): ToolCallRequest => ({ tool_call_id: `kall-${n}`, tool_name: "probe__read_status", arguments: {}, provider: "gemma_local", model: "gemma-local" });
    const context = (n: number) => ({ tenant_id: TENANT, task_id: "task-kjorende", idempotency_key: `idem-sfx4r-${n}` });
    const before = await executor.execute(call(1), context(1));
    expect(before.success, "kontroll: bremsen AV").toBe(true);
    expect(transportCalls).toEqual(["read_status"]);
    await setBrake(true);
    const denied = await executor.execute(call(2), context(2));
    expect(denied.success).toBe(false);
    expect(denied.error_category).toBe("kill_switch_active");
    expect(transportCalls, "transporten ble ikke kalt").toEqual(["read_status"]);
    await setBrake(false);
    const after = await executor.execute(call(3), context(3));
    expect(after.success, "bremsen AV igjen: går gjennom").toBe(true);
    expect(transportCalls).toEqual(["read_status", "read_status"]);
  });

  it("oppgavetjenesten (EKTE TaskService + PolicyGateway): opprett, send inn, les og avbryt nektes med kill_switch_active, ingenting settes i kø, og en kjørende oppgave kan derfor IKKE avbrytes via denne veien mens bryteren er på", async () => {
    const running = await submitPrompt("kjører");
    await db.adminPool.query("UPDATE tasks SET status = 'running' WHERE task_id = $1", [running]);
    const countBefore = await taskCount();
    await setBrake(true);
    expect(await taskService.create(identity, "nytt mål")).toEqual({ ok: false, reason: "kill_switch_active" });
    expect(await taskService.submit(identity, promptContract("ny"))).toEqual({ ok: false, reason: "kill_switch_active" });
    expect(await taskService.get(identity, running)).toEqual({ ok: false, reason: "kill_switch_active" });
    expect(await taskService.cancel(identity, running)).toEqual({ ok: false, reason: "kill_switch_active" });
    expect(await taskCount(), "ingen ny oppgave i køen").toBe(countBefore);
    const row = (await db.adminPool.query("SELECT status, cancel_requested FROM tasks WHERE task_id = $1", [running])).rows[0];
    expect(row).toEqual({ status: "running", cancel_requested: false });
    await setBrake(false);
    expect(await taskService.cancel(identity, running), "bremsen AV: avbrudd forespørres igjen").toMatchObject({ ok: true, value: { outcome: "requested" } });
  });
});

describe("costExplosionCheck: hva nødstoppen stanser i workeren (ekte vakthund, ekte bryter, ekte drenering og synk)", () => {
  const identityFor = (source: ConfiguredKnowledgeSource): IdentityContext => ({ ...identity, memory_space_id: source.memory_space, session_id: `sess-${source.id}` });

  it("overskredet hardgrense: vakthunden slår den durable bryteren PÅ (ett kall); den kjørende oppgaven fullføres, men ingen ny oppgave claimes og ingen ny synk startes; og vakthunden fortsetter å varsle mens bremsen står på", async () => {
    // drenering slik worker-main bygger den, med en oppgave som kjører til testen slipper den
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const worker = new InProcessWorker(queue, 60);
    const started: string[] = [];
    worker.register("executive", async (task) => { started.push(task.task_id); await gate; return { ok: true }; });
    const tick = executiveDrainTick(killSwitch, (mayContinue) => worker.drain(undefined, mayContinue), (err) => { throw err; });
    const first = await submitPrompt("første");
    const second = await submitPrompt("andre");
    tick();
    await until(() => started.length === 1);
    expect(await killSwitch.isActiveDurable(), "før nødstoppen er bremsen AV").toBe(false);

    // kunnskapssynken slik worker-main bygger den
    const preflightCalls: string[] = [];
    const clock = { now: new Date("2026-12-01T12:00:00Z") };
    const runner = new KnowledgeSyncRunner({
      pool: db.appPool, embeddings: new LocalHashEmbedding(), identityFor,
      sources: parseKnowledgeSources(JSON.stringify([{ id: "kilde-a", kind: "filesystem", memory_space: "personal", path: root }]), { tenant_id: TENANT, fs_roots: [base], google_account: "konto@example.invalid", github_repo: "eier/repo", github_unlocked: false }),
      shouldRun: () => underBrake(killSwitch, "knowledge-sync-runner", async () => undefined, { logEveryMs: EXECUTIVE_DRAIN_LOG_EVERY_MS }),
      buildSource: () => { throw new Error("buildSource skal ikke nås i denne testen"); },
      preflight: async (source) => { preflightCalls.push(source.id); return "test_hold"; },
      now: () => clock.now, log: () => undefined, tickMs: 1_000, firstRunDelayMs: 0, staggerMs: 0
    });
    runner.start();
    runner.stop();

    // vakthunden slik worker-main bygger den: kostnadssjekken er den ekte, mot cost_events i databasen
    const sink = new MemoryAlertSink();
    const watchdog = new Watchdog(sink, killSwitch);
    watchdog.register(databaseCheck(db.appPool));
    watchdog.register(costExplosionCheck(db.appPool, killSwitch, OWNER, TENANT, 1_000));
    await db.adminPool.query(
      "INSERT INTO cost_events (tenant_id, kind, amount_ore, provider, model, purpose, success, critic, input_tokens, output_tokens, at) VALUES ($1,'model:anthropic',5000,'anthropic','m','CHAT',true,false,1,1,now())", [TENANT]);
    const alerts = await watchdog.tick();
    expect(alerts.map((a) => a.check), "nødstoppen utløst").toEqual(["cost_explosion"]);
    expect(alerts[0]?.message).toContain("kill switch aktivert");
    expect(await killSwitch.isActiveDurable(), "bryteren er nå PÅ i databasen").toBe(true);

    // den kjørende oppgaven avbrytes ikke: den får gå ferdig. Ingen ny claim i samme runde.
    release();
    await until(async () => (await statusOf(first)) === "completed" || (await statusOf(second)) === "completed");
    await hop();
    expect([await statusOf(first), await statusOf(second)].sort(), "den kjørende fullførte, den andre står urørt").toEqual(["completed", "created"]);
    expect(started).toHaveLength(1);

    // senere tikk: dreneringen og synken hopper over (fail closed på en bryter som står PÅ), uten omstart
    tick();
    await until(() => skipLines(EXECUTIVE_DRAIN_JOB).length > 0);
    await runner.tick();
    await runner.idle();
    expect(started, "ingen ny oppgave startet").toHaveLength(1);
    expect(preflightCalls, "ingen ny synk startet").toEqual([]);
    expect(skipLines("knowledge-sync-runner").map((l) => l["reason"])).toEqual(["kill_switch_active"]);

    // vakthunden fortsetter (exempt): neste tikk fullføres og melder at hardgrensen fortsatt er overskredet mens bremsen står PÅ
    const second2 = await watchdog.tick();
    expect(second2.map((a) => a.message), "meldingen er en annen enn den første, så den sendes").toEqual(["over hardgrense (kill switch allerede aktiv)"]);
    expect(sink.alerts).toHaveLength(2);
    expect(await killSwitch.isActiveDurable()).toBe(true);

    // slippes bremsen (eieren), tas den ventende oppgaven og synken inn igjen ved første tikk
    await setBrake(false);
    release();
    tick();
    await until(async () => (await statusOf(first)) === "completed" && (await statusOf(second)) === "completed");
    await runner.tick();
    await runner.idle();
    expect(preflightCalls).toEqual(["kilde-a"]);
    await db.adminPool.query("DELETE FROM cost_events WHERE tenant_id = $1", [TENANT]);
  }, 40_000);
});
