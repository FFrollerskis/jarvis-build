import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { IdentityContext, JobContract } from "@jarvis/contracts";
import { PgWorkerRegistry } from "@jarvis/core";
import { KnowledgeSyncRunner, parseKnowledgeSources, type ConfiguredKnowledgeSource } from "@jarvis/knowledge";
import { LocalHashEmbedding } from "@jarvis/memory";
import { budgetWindow, claudeBudgetConfigFromEnv } from "@jarvis/model-gateway";
import { KillSwitch } from "@jarvis/policy";
import { InProcessWorker, PgTaskQueue } from "@jarvis/tasks";
import { MemoryAlertSink, Watchdog, costExplosionCheck, databaseCheck, type HealthCheck } from "@jarvis/watchdog";
import { ClaudeBudgetAlerter } from "../src/claude-budget-surfaces.ts";
import { EXECUTIVE_DRAIN_JOB, EXECUTIVE_DRAIN_LOG_EVERY_MS, executiveDrainTick, underBrake, type BrakeReader } from "../src/kill-switch-brake.ts";
import { poolPing, startWatchdogHeartbeat } from "../src/watchdog-heartbeat.ts";
import { startWorkerRegistry } from "../src/worker-registry-wiring.ts";
import { seedTenants, startH0Db, type H0Db } from "./support/h0-db.ts";

/**
 * WP-SECFIX4b (R-MED): nødbremsen i worker-containeren mot en EKTE Postgres (app-rolle, RLS) og den EKTE, durable `KillSwitch` (leser `owner_control_state` ved hvert kall, akkurat som PolicyGateway). Bremsen slås på/av ved å skrive/slette
 * raden som admin (= en annen prosess eller eierruten), aldri via en prosess-lokal speiling. Sammensetningen er den SAMME som `worker-main.ts` bygger (teksten i worker-main er låst av `secfix4-worker-register-guard`):
 *  - dreneringen: `setInterval(executiveDrainTick(killSwitch, (mayContinue) => worker.drain(undefined, mayContinue), onError), 2_000)` - her kalles tikket direkte (uten å vente 2 sekunder) mot den ekte køen og den ekte `InProcessWorker`,
 *  - kunnskapssynken: `new KnowledgeSyncRunner({ ..., shouldRun: () => underBrake(killSwitch, "knowledge-sync-runner", async () => undefined, { logEveryMs }) })`.
 * Titlene `[jobb] PÅ / AV / ULESBAR / tar igjen` (effect) og `[jobb] fortsetter med bremsen PÅ` (exempt) er navnene vakten leter etter: en effekt-løper uten disse feller `secfix4-worker-register-guard`.
 * Det som IKKE er bevist her: den ekte worker-PROSESSEN (Docker) med ekte oppstart - prosess-til-prosess er DEFERRED til SYS-INT-harnessen (runbook §7).
 */
let db: H0Db;
const TENANT = "tenant-sfx4b";
const OWNER = "person-sfx4b";
const authority = { owner_person_id: OWNER, owner_tenants: [TENANT] };
let killSwitch: KillSwitch;
let queue: PgTaskQueue;
let base = "";
let root = "";
let logSpy: ReturnType<typeof vi.spyOn>;

/** Slår bremsen PÅ/AV som en annen prosess ville gjort det (rad i `owner_control_state`). */
async function setBrake(on: boolean): Promise<void> {
  if (on) {
    await db.adminPool.query(
      `INSERT INTO owner_control_state (control_kind, control_target, reason, actor_person_id, changed_at) VALUES ('kill_switch', 'GLOBAL', 'secfix4b-test', $1, now())
       ON CONFLICT (control_kind, control_target) DO UPDATE SET reason = EXCLUDED.reason, changed_at = now()`, [OWNER]);
  } else {
    await db.adminPool.query(`DELETE FROM owner_control_state WHERE control_kind = 'kill_switch' AND control_target = 'GLOBAL'`);
  }
}

const contract = (): JobContract => ({
  task_id: `task-${randomUUID()}`, owner_person_id: OWNER, tenant_id: TENANT, goal: "worker-bremsetest", acceptance_criteria: ["fullfører"], input: { data: {}, trust_level: "internal", provenance: "test" },
  allowed_tools: [], allowed_memory_spaces: ["personal"], allowed_network_targets: [], agent_profile: "executive", model_budget_ore: 1000, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 3
});
async function enqueue(n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const c = contract();
    await queue.enqueue(TENANT, c);
    ids.push(c.task_id);
  }
  return ids;
}
const statusOf = async (id: string): Promise<string> => ((await db.adminPool.query("SELECT status FROM tasks WHERE task_id = $1", [id])).rows[0] as { status: string }).status;
const statuses = async (ids: string[]): Promise<string[]> => Promise.all(ids.map(statusOf));

const until = async (cond: () => boolean, timeoutMs = 8_000): Promise<void> => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error("until: tidsavbrudd");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
};
const hop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const skipLines = (job: string): Array<Record<string, unknown>> => logSpy.mock.calls
  .map((c: unknown[]) => { try { return JSON.parse(String(c[0])) as Record<string, unknown>; } catch { return {}; } })
  .filter((l: Record<string, unknown>) => l["msg"] === "sweep_skipped_kill_switch" && l["job"] === job);

/** Bremseleseren som kan byttes mens testen kjører (frisk, ødelagt, hengende) og teller hvor mange avlesninger som er gjort. */
function switchableReader(initial: BrakeReader): { reader: BrakeReader; use(next: BrakeReader): void; reads(): number } {
  let current = initial;
  let reads = 0;
  return {
    reader: { isActiveDurable: async (bound) => { try { return await current.isActiveDurable(bound); } finally { reads += 1; } } },
    use: (next) => { current = next; },
    reads: () => reads
  };
}
/** En ekte `KillSwitch` over en pool som ikke kan koble til (ingen lytter på porten): leseren KASTER, den svarer aldri «av». */
function brokenKillSwitch(): { ks: KillSwitch; close(): Promise<void> } {
  const pool = new pg.Pool({ host: "127.0.0.1", port: 1, database: "jarvis_test", user: "nobody", password: "x", connectionTimeoutMillis: 500 });
  pool.on("error", () => undefined);
  return { ks: new KillSwitch(pool, authority), close: () => pool.end() };
}
const hanging: BrakeReader = { isActiveDurable: () => new Promise<boolean>(() => undefined) };

/** Dreneringen slik worker-main bygger den: SAMME `executiveDrainTick`-kall, mot den ekte køen og den ekte `InProcessWorker`. */
function drainRig(reader: BrakeReader) {
  const worker = new InProcessWorker(queue, 60);
  const ran: string[] = [];
  const hook: { fn: ((taskId: string) => Promise<void>) | undefined } = { fn: undefined };
  worker.register("executive", async (task) => { ran.push(task.task_id); await hook.fn?.(task.task_id); return { ok: true }; });
  const sw = switchableReader(reader);
  const errors: unknown[] = [];
  let lastDrain: Promise<unknown> = Promise.resolve();
  const tick = executiveDrainTick(sw.reader, (mayContinue) => { lastDrain = worker.drain(undefined, mayContinue); return lastDrain; }, (err) => errors.push(err));
  /** Ett tikk, og vent til bremselesingen og en eventuell drenering er ferdig. */
  async function runTick(): Promise<void> {
    const before = sw.reads();
    tick();
    await until(() => sw.reads() > before);
    await hop();
    await lastDrain;
  }
  return { runTick, ran, errors, hook, sw };
}

beforeAll(async () => {
  db = await startH0Db("sfx4b");
  await seedTenants(db.adminPool, [{ tenant_id: TENANT, person_id: OWNER }]);
  killSwitch = new KillSwitch(db.appPool, authority);
  queue = new PgTaskQueue(db.appPool);
  base = await realpath(await mkdtemp(join(tmpdir(), "jarvis-sfx4b-brake-")));
  root = join(base, "notater");
  await mkdir(root);
}, 240_000);

afterAll(async () => { await db?.stop(); }, 120_000);

beforeEach(async () => {
  logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  await setBrake(false);
  // Hopp-loggen demmes per jobbnavn og prosess: en kjøring med bremsen AV nullstiller demperen, så hver test starter med en ren tilstand.
  await underBrake(killSwitch, EXECUTIVE_DRAIN_JOB, async () => undefined);
  await underBrake(killSwitch, "knowledge-sync-runner", async () => undefined);
});
afterEach(async () => {
  logSpy.mockRestore();
  await setBrake(false);
  await db.adminPool.query("UPDATE tasks SET status = 'cancelled' WHERE status = 'created'"); // rydd: ingen test arver ventende oppgaver
});

describe("[worker-executive-drain] dreneringen av oppgavekøen står under bremsen (ekte KillSwitch, ekte kø, ekte worker)", () => {
  it("[worker-executive-drain] PÅ: bremsen på = ingen oppgave claimes eller kjøres (de står urørt i køen), og tikk etter tikk gir ÉN dempet logglinje (ikke én hvert 2. sekund)", async () => {
    const ids = await enqueue(3);
    await setBrake(true);
    const rig = drainRig(killSwitch);
    for (let i = 0; i < 5; i += 1) await rig.runTick();
    expect(rig.ran, "ingen handler kjørte").toEqual([]);
    expect(await statuses(ids), "oppgavene står urørt").toEqual(["created", "created", "created"]);
    expect(skipLines(EXECUTIVE_DRAIN_JOB), "fem tikk innenfor ett vindu gir ÉN linje").toEqual([{ msg: "sweep_skipped_kill_switch", job: EXECUTIVE_DRAIN_JOB, reason: "kill_switch_active" }]);
    expect(rig.errors).toEqual([]);
  });

  it("[worker-executive-drain] AV: bremsen av = alle køede oppgaver drenes og fullføres, uten hopp-logg (uendret oppførsel)", async () => {
    const ids = await enqueue(3);
    const rig = drainRig(killSwitch);
    await rig.runTick();
    expect(rig.ran.sort()).toEqual([...ids].sort());
    expect(await statuses(ids)).toEqual(["completed", "completed", "completed"]);
    expect(skipLines(EXECUTIVE_DRAIN_JOB)).toEqual([]);
    expect(rig.errors).toEqual([]);
  });

  it("[worker-executive-drain] ULESBAR: en bryter som ikke kan leses (databasen svarer ikke, ugyldig svar, kast) stanser dreneringen (fail closed), og hoppet logges som kill_switch_unreadable", async () => {
    const ids = await enqueue(2);
    const broken = brokenKillSwitch();
    try {
      const rig = drainRig(broken.ks);
      await rig.runTick();
      expect(rig.ran).toEqual([]);
      expect(await statuses(ids)).toEqual(["created", "created"]);
      expect(skipLines(EXECUTIVE_DRAIN_JOB).map((l) => l["reason"])).toEqual(["kill_switch_unreadable"]);
      // et svar som ikke er et sant/usant (ugyldig) og et kast fra leseren gir samme utfall
      for (const bad of [{ isActiveDurable: async () => "ja" as unknown as boolean }, { isActiveDurable: async () => { throw new Error("pg down"); } }]) {
        const r = drainRig(bad);
        await r.runTick();
        expect(r.ran).toEqual([]);
      }
      expect(await statuses(ids)).toEqual(["created", "created"]);
    } finally {
      await broken.close();
    }
  });

  it("[worker-executive-drain] ULESBAR: en leser som aldri svarer gir fail closed etter lesefristen (3 s), uten å henge tikket evig og uten å claime noe", async () => {
    const ids = await enqueue(1);
    const rig = drainRig(hanging);
    rig.runTick().catch(() => undefined); // leseren svarer aldri: avlesningen teller ikke før fristen, så vi venter på hopp-loggen
    await until(() => skipLines(EXECUTIVE_DRAIN_JOB).length > 0, 10_000);
    expect(skipLines(EXECUTIVE_DRAIN_JOB).map((l) => l["reason"])).toEqual(["kill_switch_unreadable"]);
    expect(rig.ran).toEqual([]);
    expect(await statuses(ids)).toEqual(["created"]);
  }, 20_000);

  it("[worker-executive-drain] ULESBAR: en LÅST bryter-tabell (lesingen henger) holder høyst ÉN tilkobling uansett antall tikk, resten av poolen virker, og køen tas igjen når låsen slippes", async () => {
    const ids = await enqueue(1);
    const locker = await db.adminPool.connect();
    const rig = drainRig(killSwitch);
    let ticks = 0;
    try {
      await locker.query("BEGIN");
      await locker.query("LOCK TABLE owner_control_state IN ACCESS EXCLUSIVE MODE");
      const tick = executiveDrainTick(killSwitch, (mayContinue) => new InProcessWorker(queue, 60).drain(undefined, mayContinue), () => undefined);
      for (; ticks < 20; ticks += 1) tick(); // i drift: 40 s med ett tikk hvert 2. sekund
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(db.appPool.totalCount - db.appPool.idleCount, "høyst én tilkobling venter på bremselesingen").toBeLessThanOrEqual(1);
      expect(db.appPool.waitingCount, "ingen står i kø for en tilkobling").toBe(0);
      await expect(queue.get(TENANT, ids[0]!), "en urelatert spørring virker mens låsen holdes").resolves.toMatchObject({ status: "created" });
      await until(() => skipLines(EXECUTIVE_DRAIN_JOB).length > 0, 10_000);
      expect(skipLines(EXECUTIVE_DRAIN_JOB).map((l) => l["reason"])).toEqual(["kill_switch_unreadable"]);
      // utover flere levetider på lesingen: nye lesinger startes (ingen død lesing henger igjen), og verken poolen eller databaseserveren samler opp ventende
      const lockWaiters = async (): Promise<number> => Number((await db.adminPool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%owner_control_state%'")).rows[0]!.n);
      for (const until_ = Date.now() + 7_000; Date.now() < until_; ticks += 1) {
        tick();
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(db.appPool.totalCount - db.appPool.idleCount, "fortsatt høyst én tilkobling til bremselesingen").toBeLessThanOrEqual(1);
        expect(await lockWaiters(), "høyst én spørring venter på låsen i databasen").toBeLessThanOrEqual(1);
      }
    } finally {
      await locker.query("ROLLBACK");
      locker.release();
    }
    await rig.runTick();
    expect(await statuses(ids), "etter at låsen er sluppet leses bryteren igjen og oppgaven tas").toEqual(["completed"]);
  }, 30_000);

  it("[worker-executive-drain] tar igjen: bremsen slått AV midt i driften gir fullføring ved FØRSTE tikk etter åpningen, uten omstart av workeren (samme instans, samme tikk)", async () => {
    const ids = await enqueue(3);
    await setBrake(true);
    const rig = drainRig(killSwitch);
    await rig.runTick();
    await rig.runTick();
    expect(await statuses(ids)).toEqual(["created", "created", "created"]);
    await setBrake(false);
    await rig.runTick();
    expect(await statuses(ids)).toEqual(["completed", "completed", "completed"]);
    // og en ulesbar periode som tar slutt (databasen er tilbake) gir samme innhenting
    const more = await enqueue(2);
    const broken = brokenKillSwitch();
    try {
      const sw = drainRig(broken.ks);
      await sw.runTick();
      expect(await statuses(more)).toEqual(["created", "created"]);
      sw.sw.use(killSwitch);
      await sw.runTick();
      expect(await statuses(more)).toEqual(["completed", "completed"]);
    } finally {
      await broken.close();
    }
  });

  it("[worker-executive-drain] PÅ midt i runden: en bryter slått på mens én oppgave kjører stanser de NESTE claimene i samme runde (oppgaven som kjører fullfører, resten står i køen)", async () => {
    const ids = await enqueue(3);
    const rig = drainRig(killSwitch);
    rig.hook.fn = async () => { await setBrake(true); }; // eieren trykker på bremsen mens første oppgave kjører
    await rig.runTick();
    expect(rig.ran, "kun den første oppgaven ble tatt").toHaveLength(1);
    const after = await statuses(ids);
    expect(after.filter((s) => s === "completed")).toHaveLength(1);
    expect(after.filter((s) => s === "created")).toHaveLength(2);
    expect(skipLines(EXECUTIVE_DRAIN_JOB).map((l) => l["reason"])).toEqual(["kill_switch_active"]);
    // slippes bremsen, tas resten ved neste tikk
    rig.hook.fn = undefined;
    await setBrake(false);
    await rig.runTick();
    expect(await statuses(ids)).toEqual(["completed", "completed", "completed"]);
  });

  it("[worker-executive-drain] PÅ ulesbar midt i runden: kaster bremsen under en pågående runde, stanser runden (fail closed) i stedet for å fortsette å claime", async () => {
    const ids = await enqueue(3);
    const rig = drainRig(killSwitch);
    rig.hook.fn = async () => { rig.sw.use({ isActiveDurable: async () => { throw new Error("pg down"); } }); };
    await rig.runTick();
    expect(rig.ran).toHaveLength(1);
    expect((await statuses(ids)).filter((s) => s === "created")).toHaveLength(2);
    expect(skipLines(EXECUTIVE_DRAIN_JOB).map((l) => l["reason"])).toEqual(["kill_switch_unreadable"]);
  });
});

describe("[knowledge-sync-runner] kunnskapssynken står under bremsen (shouldRun = underBrake med den delte bryteren)", () => {
  const identityFor = (source: ConfiguredKnowledgeSource): IdentityContext => ({
    person_id: OWNER, tenant_id: TENANT, memory_space_id: source.memory_space, session_id: `sess-${source.id}`, device_id: "dev-sfx4b", channel: "api", auth_strength: "active"
  });
  /** Løperen slik worker-main bygger den (porten er SAMME uttrykk), men kilden hoppes over av `preflight` så ingen ekte synk kjører. */
  function runnerRig(reader: BrakeReader, extra: Record<string, unknown> = {}) {
    const sw = switchableReader(reader);
    const preflightCalls: string[] = [];
    const clock = { now: new Date("2026-12-01T12:00:00Z") };
    const sources = parseKnowledgeSources(JSON.stringify([{ id: "kilde-a", kind: "filesystem", memory_space: "personal", path: root, ...extra }]), {
      tenant_id: TENANT, fs_roots: [base], google_account: "konto@example.invalid", github_repo: "eier/repo", github_unlocked: false
    });
    const runner = new KnowledgeSyncRunner({
      pool: db.appPool, embeddings: new LocalHashEmbedding(), sources, identityFor,
      shouldRun: () => underBrake(sw.reader, "knowledge-sync-runner", async () => undefined, { logEveryMs: EXECUTIVE_DRAIN_LOG_EVERY_MS }),
      buildSource: () => { throw new Error("buildSource skal ikke nås i denne testen"); },
      preflight: async (source) => { preflightCalls.push(source.id); return "test_hold"; },
      now: () => clock.now, log: () => undefined, tickMs: 1_000, firstRunDelayMs: 0, staggerMs: 0
    });
    runner.start(); // seeder tidsplanen (kilden er forfalt nå); tidtakeren stoppes, testen kaller tick() selv
    runner.stop();
    return { runner, preflightCalls, clock, sw };
  }

  it("[knowledge-sync-runner] PÅ: bremsen på = ingen kilde startes (ingen preflight, ingen databasetilgang fra synken), tidsplanen er urørt, og tikk etter tikk gir ÉN dempet logglinje", async () => {
    await setBrake(true);
    const rig = runnerRig(killSwitch);
    const before = JSON.stringify(rig.runner.status());
    for (let i = 0; i < 4; i += 1) { await rig.runner.tick(); await rig.runner.idle(); }
    expect(rig.preflightCalls).toEqual([]);
    expect(JSON.stringify(rig.runner.status())).toBe(before);
    expect(skipLines("knowledge-sync-runner")).toEqual([{ msg: "sweep_skipped_kill_switch", job: "knowledge-sync-runner", reason: "kill_switch_active" }]);
  });

  it("[knowledge-sync-runner] AV: bremsen av = kilden startes som før, uten hopp-logg", async () => {
    const rig = runnerRig(killSwitch);
    await rig.runner.tick();
    await rig.runner.idle();
    expect(rig.preflightCalls).toEqual(["kilde-a"]);
    expect(skipLines("knowledge-sync-runner")).toEqual([]);
  });

  it("[knowledge-sync-runner] ULESBAR: en bryter som ikke kan leses (ekte KillSwitch uten database, ugyldig svar, hengende leser) starter ingen kilde (fail closed)", async () => {
    const broken = brokenKillSwitch();
    try {
      for (const reader of [broken.ks as BrakeReader, { isActiveDurable: async () => 1 as unknown as boolean } as BrakeReader]) {
        const rig = runnerRig(reader);
        await rig.runner.tick();
        await rig.runner.idle();
        expect(rig.preflightCalls).toEqual([]);
      }
      expect(skipLines("knowledge-sync-runner").length).toBeGreaterThanOrEqual(1);
      expect(skipLines("knowledge-sync-runner").every((l) => l["reason"] === "kill_switch_unreadable")).toBe(true);
      const hung = runnerRig(hanging);
      await hung.runner.tick(); // venter lesefristen (3 s) og hopper så
      await hung.runner.idle();
      expect(hung.preflightCalls).toEqual([]);
    } finally {
      await broken.close();
    }
  }, 20_000);

  it("[knowledge-sync-runner] PÅ og ULESBAR: utløpt innhold (retention_days) slettes likevel, uten at kilden preflightes eller bygges (sletting er ikke en utadrettet effekt)", async () => {
    const insertExpired = async (): Promise<void> => {
      await db.adminPool.query(
        `INSERT INTO knowledge_documents (knowledge_document_id, tenant_id, memory_space_id, source_type, source_instance_id, external_id, canonical_uri, title, content, content_type, content_hash, modified_at)
         VALUES ($1, $2, 'personal', 'filesystem', 'kilde-a', $1, $1, 'Testnotat', 'Testtekst.', 'text/markdown', 'h', '2026-01-01T00:00:00Z')`,
        [`doc-${randomUUID()}`, TENANT]
      );
    };
    const remaining = async (): Promise<number> => ((await db.adminPool.query("SELECT count(*)::int AS n FROM knowledge_documents WHERE tenant_id = $1", [TENANT])).rows[0] as { n: number }).n;

    await insertExpired();
    await setBrake(true);
    const on = runnerRig(killSwitch, { retention_days: 30 });
    await on.runner.tick();
    await on.runner.idle();
    expect(await remaining(), "PÅ: utløpt innhold slettet").toBe(0);
    expect(on.preflightCalls).toEqual([]);

    await setBrake(false);
    await insertExpired();
    const broken = brokenKillSwitch();
    try {
      const unreadable = runnerRig(broken.ks, { retention_days: 30 });
      await unreadable.runner.tick();
      await unreadable.runner.idle();
      expect(await remaining(), "ULESBAR: utløpt innhold slettet").toBe(0);
      expect(unreadable.preflightCalls).toEqual([]);
    } finally {
      await broken.close();
    }
  });

  it("[knowledge-sync-runner] tar igjen: en kilde som ble forfalt mens bremsen var på, startes på FØRSTE tikk etter at bremsen er av (uten omstart, tidsplanen ble ikke skjøvet)", async () => {
    await setBrake(true);
    const rig = runnerRig(killSwitch);
    const dueBefore = rig.runner.status()[0]?.next_due_at;
    for (let i = 0; i < 3; i += 1) {
      rig.clock.now = new Date(rig.clock.now.getTime() + 10 * 60_000);
      await rig.runner.tick();
    }
    await rig.runner.idle();
    expect(rig.preflightCalls).toEqual([]);
    expect(rig.runner.status()[0]?.next_due_at).toBe(dueBefore);
    await setBrake(false);
    await rig.runner.tick();
    await rig.runner.idle();
    expect(rig.preflightCalls).toEqual(["kilde-a"]);
  });
});

describe("exempt: overvåkingen virker også med bremsen på (stillhet er alarmen)", () => {
  it("[worker-watchdog-tick] fortsetter med bremsen PÅ: vakthundens tikk fullføres og flytter lastCompletedTickAt, en feilende sjekk og kostnadsgrensen varsles over alarmkanalen, og bremsen står PÅ hele tiden", async () => {
    await setBrake(true);
    expect(await killSwitch.isActiveDurable(), "bremsen er PÅ i databasen").toBe(true);
    const sink = new MemoryAlertSink();
    const watchdog = new Watchdog(sink, killSwitch);
    watchdog.register(databaseCheck(db.appPool));
    watchdog.register(costExplosionCheck(db.appPool, killSwitch, OWNER, TENANT, 1_000)); // samme sjekk som worker-main registrerer
    const failing: HealthCheck = { name: "probe_feiler", runbook: "docs/runbooks/TIER1_RUNBOOKS.md#kostnad", run: async () => ({ ok: false, severity: "critical", message: "prøve" }) };
    watchdog.register(failing);
    await db.adminPool.query(
      "INSERT INTO cost_events (tenant_id, kind, amount_ore, provider, model, purpose, success, critic, input_tokens, output_tokens, at) VALUES ($1,'model:anthropic',5000,'anthropic','m','CHAT',true,false,1,1,now())", [TENANT]);
    expect(watchdog.lastCompletedTickAt()).toBeNull();
    const alerts = await watchdog.tick();
    const first = watchdog.lastCompletedTickAt();
    expect(first, "tikket fullførte").not.toBeNull();
    expect(alerts.map((a) => a.check).sort(), "begge avvikene varslet mens bremsen var PÅ").toEqual(["cost_explosion", "probe_feiler"]);
    expect(sink.alerts.map((a) => a.check).sort()).toEqual(["cost_explosion", "probe_feiler"]);
    expect(sink.alerts.find((a) => a.check === "cost_explosion")?.message).toContain("kill switch allerede aktiv");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await watchdog.tick();
    expect(watchdog.lastCompletedTickAt()).toBeGreaterThanOrEqual(first as number);
    expect(await killSwitch.isActiveDurable(), "vakthunden rørte ikke bryteren").toBe(true);
    await db.adminPool.query("DELETE FROM cost_events WHERE tenant_id = $1", [TENANT]);
  });

  it("[worker-watchdog-heartbeat] fortsetter med bremsen PÅ: den eksterne oppetidsmeldingen sendes (ping) mens bremsen er på, så stillhet fortsatt betyr at workeren er død", async () => {
    await setBrake(true);
    const watchdog = new Watchdog(new MemoryAlertSink(), killSwitch);
    watchdog.register(databaseCheck(db.appPool));
    await watchdog.tick();
    const sent: string[] = [];
    const sender = startWatchdogHeartbeat({
      env: { JARVIS_WATCHDOG_HEARTBEAT_URL: "https://hc.example/p/sfx4b" }, watchdog, watchdogIntervalMs: 60_000, dbPing: poolPing(db.appPool), log: () => undefined,
      send: async (url) => { sent.push(url); return { ok: true, status: 200, reason: null }; }
    });
    try {
      expect(sender, "heartbeaten er konfigurert og startet").not.toBeNull();
      expect(await killSwitch.isActiveDurable()).toBe(true);
      expect(await sender?.tick()).toBe("sent");
      expect(sent).toEqual(["https://hc.example/p/sfx4b"]);
    } finally {
      sender?.stop();
    }
  });

  it("[claude-budget-alerts] fortsetter med bremsen PÅ: kostnadsvarselet leveres over alarmkanalen og markøren skrives, mens bremsen er på", async () => {
    await setBrake(true);
    const config = claudeBudgetConfigFromEnv({ JARVIS_CLAUDE_BUDGET_USD: "100" });
    if (config === null) throw new Error("test-oppsett");
    const NOW = Date.UTC(2026, 11, 14, 22, 59, 59);
    const window = budgetWindow(NOW, 15);
    const tenant = "tenant-sfx4b-budget";
    const owner = "person-sfx4b-budget";
    await seedTenants(db.adminPool, [{ tenant_id: tenant, person_id: owner }]);
    await db.adminPool.query(
      "INSERT INTO cost_events (tenant_id, kind, amount_ore, provider, model, purpose, success, critic, input_tokens, output_tokens, at) VALUES ($1,'model:anthropic',80000,'anthropic','m','CHAT',true,false,100,50,$2)",
      [tenant, new Date(window.start_ms + 5 * 86_400_000)]);
    const sink = new MemoryAlertSink();
    const alerter = new ClaudeBudgetAlerter({ pool: db.appPool, config, tenantId: tenant, ownerPersonId: owner, sink, now: () => NOW });
    expect(await killSwitch.isActiveDurable()).toBe(true);
    const result = await alerter.tick();
    expect(result.sent, "terskler passert: varslet").toEqual(["pct:50", "pct:75"]);
    expect(sink.alerts).toHaveLength(1);
    const markers = await db.adminPool.query("SELECT payload->>'key' AS key FROM audit_events WHERE type = 'claude_budget.alert' AND tenant_id = $1 ORDER BY audit_id", [tenant]);
    expect(markers.rows.map((r) => (r as { key: string }).key)).toEqual(["pct:50", "pct:75"]);
  });

  it("[worker-registry-heartbeat] fortsetter med bremsen PÅ: prosessens hjerteslag skrives til worker-registeret (teller opp) mens bremsen er på, så Drift-senteret ser at prosessen lever", async () => {
    await setBrake(true);
    const workerId = `worker-sfx4b${randomUUID().slice(0, 4)}`;
    const handle = startWorkerRegistry({
      registry: new PgWorkerRegistry(db.appPool), role: "worker", workerId, tenants: [TENANT], config: { intervalMs: 10_000, diskTargets: [], build: "unknown" },
      timers: { setInterval: () => ({ unref: () => undefined }), clearInterval: () => undefined }, log: () => undefined, observeCounters: false
    });
    const beats = async (): Promise<number> => Number(((await db.adminPool.query("SELECT beats FROM worker_registry WHERE tenant_id = $1 AND worker_id = $2", [TENANT, workerId])).rows[0] as { beats: string } | undefined)?.beats ?? 0);
    try {
      const t0 = Date.now();
      while ((await beats()) < 1) {
        if (Date.now() - t0 > 8_000) throw new Error("første hjerteslag uteble");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(await killSwitch.isActiveDurable()).toBe(true);
      const before = await beats();
      expect(await handle.beatNow(), "slaget gikk gjennom").toBe(true);
      expect(await beats()).toBe(before + 1);
    } finally {
      await handle.stop();
    }
  });
});
