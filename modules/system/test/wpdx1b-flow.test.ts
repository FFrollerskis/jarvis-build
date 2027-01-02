import { randomBytes, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OwnerDevice, System, buildServiceEnv, settleDailySchedulers, until, type ApiHandle, type ManagedProcess, type TenantSeed } from "../src/index.ts";

/**
 * WP-DX1b, FLYTTEST med de EKTE prosessene (`main.ts` og `worker-main.ts`, ekte migrering, runtime-rolle under RLS) mot embedded Postgres og en skriptet modell, i systemharnessen.
 * Ikke en rad i flytmatrisen (den er lukket og krever eierens godkjenning), derfor utenfor `flows/` og i standard-suiten.
 * flagget AV = ingen hendelser eller markører og uendret jobbflyt; flagget PÅ = jobb ferdig -> rad i `events` -> utboks-konsumenten -> markøren flyttet -> erfaringen finnes uten å vente på femminuttersløkken.
 * Deretter: et nytt forsøk gir ingen hendelse, en annen tenant leveres aldri, en uleselig rad blokkerer -> vakthunden varsler -> eieren hopper auditert over med kommandolinjen -> leveringen går videre.
 * Modellen og Telegram er lokale fakes; ingenting forlater maskinen. Alt innhold er syntetisk.
 */
const TELEGRAM_TOKEN = `sys-tg-${randomBytes(10).toString("hex")}`;
const TELEGRAM_CHAT_ID = String(41_000_000 + (randomBytes(2).readUInt16BE(0) % 9_000));
const GOAL_MARK = `dx1b-mal-${randomBytes(6).toString("hex")}`;
const PROMPT_MARK = `dx1b-prompt-${randomBytes(6).toString("hex")}`;
const ANSWER = `dx1b-svar-${randomBytes(6).toString("hex")}`;
const CONSUMER = "ci.experience-ledger";
const TERMINAL = ["completed", "failed", "cancelled"];
const EVENT_LOG = ["task_terminal_hook_failed", "task_event_", "event_consumer_run_failed"];

interface EventRow {
  event_id: string;
  task_id: string | null;
  actor_ref: string | null;
  person_id: string | null;
  memory_space_id: string | null;
  idempotency_key: string;
  envelope_version: number | null;
  payload: Record<string, unknown>;
}

describe("WP-DX1b: hendelsesbærebjelken i ekte api- og worker-prosesser", () => {
  let system: System;
  let api: ApiHandle;
  let worker: ManagedProcess;
  let owner: TenantSeed;
  let web: OwnerDevice;
  let cliCount = 0;
  let onStartedAt = 0;

  const modelFlags = (): Record<string, string> => ({ JARVIS_GEMMA_LOCAL_URL: `${system.world.url}/model/gemma-local` });
  const q = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => (await system.db.adminPool.query(sql, params)).rows as T[];
  const eventsOf = (tenantId: string, taskId?: string): Promise<EventRow[]> =>
    q<EventRow>(
      `SELECT event_id, task_id, actor_ref, person_id, memory_space_id, idempotency_key, envelope_version, payload FROM events
        WHERE tenant_id = $1 AND type = 'TaskCompleted' AND ($2::text IS NULL OR task_id = $2) ORDER BY seq`,
      [tenantId, taskId ?? null]
    );
  const taskRow = async (taskId: string): Promise<{ status: string; attempts: number } | undefined> => (await q<{ status: string; attempts: number }>("SELECT status, attempts FROM tasks WHERE task_id = $1", [taskId]))[0];
  const finished = (taskId: string): Promise<{ status: string; attempts: number }> =>
    until(`jobb ${taskId} ferdig`, async () => {
      const row = await taskRow(taskId);
      return row !== undefined && TERMINAL.includes(row.status) ? row : undefined;
    }, 90_000, 200);
  const experienceOf = (taskId: string): Promise<Record<string, unknown>> =>
    until(`erfaring for ${taskId}`, async () => (await q<Record<string, unknown>>("SELECT * FROM ci_experiences WHERE tenant_id = $1 AND source_ref = $2", [owner.tenantId, taskId]))[0], 60_000, 500);
  /** Markøren til eierens konsument står på eller forbi hendelsen. */
  const deliveredPast = (eventId: string): Promise<boolean> =>
    until(`konsumenten forbi ${eventId}`, async () => {
      const rows = await q<{ past: boolean }>(
        `SELECT (c.last_tx, c.last_seq) >= (e.tx_id, e.seq) AS past FROM event_consumer_cursors c JOIN events e ON e.tenant_id = c.tenant_id
          WHERE e.event_id = $1 AND c.consumer_id = $2 AND c.tenant_id = $3`,
        [eventId, CONSUMER, owner.tenantId]
      );
      return rows[0]?.past === true ? true : undefined;
    }, 60_000, 500);
  const blockedOn = async (tenantId: string): Promise<string | null | undefined> =>
    (await q<{ blocked_event_id: string | null }>("SELECT blocked_event_id FROM event_consumer_cursors WHERE tenant_id = $1 AND consumer_id = $2", [tenantId, CONSUMER]))[0]?.blocked_event_id;
  /** En rad som ikke stemmer med sin egen digest (endret eller ødelagt): leveringen stopper på den. Kun admin kan skrive en slik rad. */
  const poison = async (tenantId: string): Promise<string> => {
    const id = randomUUID();
    await q(
      `INSERT INTO events (event_id, idempotency_key, tenant_id, task_id, source, type, trust_level, payload, occurred_at,
          envelope_version, trace_id, span_id, observed_at, payload_schema_version, actor_ref, component_id, content_digest)
       VALUES ($1, $2, $3, 'task-gift', 'core.tasks', 'TaskCompleted', 'internal', $4::jsonb, now(), 2, $5, $6, now(), '1.0.0', 'service:core.tasks', 'core.tasks', $7)`,
      [id, `gift:${id}`, tenantId, JSON.stringify({ task_family: "UNKNOWN", outcome: "UNKNOWN", outcome_ref: { kind: "task", id: "task-gift" }, risk_class: "D", completed_at: new Date().toISOString() }), "a".repeat(32), "b".repeat(16), "0".repeat(64)]
    );
    return id;
  };

  async function submit(device: OwnerDevice, tenant: TenantSeed, label: string, retry: { max_attempts: number; backoff_seconds: number } = { max_attempts: 1, backoff_seconds: 0 }): Promise<string> {
    const taskId = `task-dx1b-${label}`;
    const res = await device.post("/tasks/submit", {
      grant_token: device.grantToken,
      contract: {
        task_id: taskId, owner_person_id: tenant.personId, tenant_id: tenant.tenantId, goal: `${GOAL_MARK} ${label}`, acceptance_criteria: ["jobben leverer et svar"],
        input: { data: { prompt: `${PROMPT_MARK} ${label}`, purpose: "BACKGROUND", sensitivity: "PRIVATE", paid_models_allowed: false }, trust_level: "internal", provenance: `owner_route:${taskId}` },
        allowed_tools: [], allowed_memory_spaces: [tenant.memorySpaceId], allowed_network_targets: [], agent_profile: "executive", model_budget_ore: 300, retry_policy: retry, max_steps: 3
      }
    });
    expect(res.status, res.text).toBe(200);
    return taskId;
  }

  /** Eierens kommandolinje som egen prosess, med nøyaktig env fra `SERVICE_ENV.api` (slik den kjøres i drift). */
  async function cli(args: string[]): Promise<{ code: number | null; out: Record<string, unknown>; text: string }> {
    cliCount += 1;
    const name = `event-consumers-${String(cliCount)}`;
    const cwd = join(system.tmp, `cwd-${name}`);
    await mkdir(cwd, { recursive: true });
    const env = buildServiceEnv({
      service: "api", profile: system.profile, infra: system.db.infraEnv(),
      serviceEnv: { ...system.db.runtimeServiceEnv(), JARVIS_TENANT_ID: owner.tenantId, JARVIS_OWNER_PERSON_ID: owner.personId, JARVIS_OWNER_NAME: owner.name, JARVIS_EVENT_BACKBONE: "on" }
    });
    const proc = system.procs.create({ name, service: "api", entry: "event-consumers-main.ts", args, env, cwd });
    await proc.start();
    const exit = await proc.waitForExit(60_000);
    await proc.stop();
    const text = proc.allOutput();
    const json = text.split("\n").filter((line) => line.startsWith("{")).at(-1);
    return { code: exit.code, out: json === undefined ? {} : (JSON.parse(json) as Record<string, unknown>), text };
  }

  beforeAll(async () => {
    system = await System.create({ label: "dx1b" });
    system.scanner.addCanary("telegram_token", TELEGRAM_TOKEN);
    system.vendors.model.setDefault({ kind: "reply", text: ANSWER });
    await settleDailySchedulers(system.db.adminPool);
    owner = system.db.owner;
    api = await system.startApi({ name: "api-off", flags: { ...modelFlags(), JARVIS_CI_EXPERIENCE: "true" } });
    worker = await system.startWorker({ name: "worker-off", flags: modelFlags() });
    web = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-dx1b-web", kind: "web_browser" });
    await web.authorize({ channel: "web" });
  }, 600_000);

  afterAll(async () => {
    await system?.stop();
  }, 300_000);

  it("flagget AV: jobben kjøres som før; ingen hendelser, ingen markører, ingen konsument og ingen vekking", async () => {
    try {
      const taskId = await submit(web, owner, "av");
      expect(await finished(taskId)).toMatchObject({ status: "completed", attempts: 1 });
      // Kontroll for flagget PÅ: uten konsument finnes ingen erfaring før femminuttersløkken går igjen (én konsumentrunde er 15 s).
      await new Promise((done) => setTimeout(done, 20_000));
      expect(await q("SELECT 1 FROM ci_experiences WHERE source_ref = $1", [taskId])).toEqual([]);
      expect(await eventsOf(owner.tenantId)).toEqual([]);
      expect(await q("SELECT 1 FROM event_consumer_cursors")).toEqual([]);
      expect(api.proc.allOutput()).not.toContain("event_consumers_started");
      for (const marker of EVENT_LOG) expect(api.proc.allOutput() + worker.allOutput(), marker).not.toContain(marker);
    } finally {
      // Alltid stoppet før neste fase: en gammel worker uten krok ville ellers kunne ta neste jobb.
      await api.proc.stop();
      await worker.stop();
    }
  }, 240_000);

  it("flagget PÅ: jobb ferdig -> TaskCompleted i `events` (kun referanser) -> konsumenten vekker prosjektoren -> erfaringen finnes før femminuttersløkken kan ha gått -> markøren flyttet", async () => {
    api = await system.startApi({ name: "api-on", flags: { ...modelFlags(), JARVIS_CI_EXPERIENCE: "true", JARVIS_EVENT_BACKBONE: "on" } });
    onStartedAt = Date.now();
    worker = await system.startWorker({ name: "worker-on", flags: { ...modelFlags(), JARVIS_EVENT_BACKBONE: "on", JARVIS_WATCHDOG_INTERVAL_MS: "2000", JARVIS_TELEGRAM_TOKEN: TELEGRAM_TOKEN, JARVIS_TELEGRAM_CHAT_ID: TELEGRAM_CHAT_ID } });
    web = web.via(api.baseUrl);
    await web.authorize({ channel: "web" });
    await until("konsumenten startet", () => (api.proc.allOutput().includes("event_consumers_started") ? true : undefined), 30_000, 200);
    const taskId = await submit(web, owner, "paa");
    expect(await finished(taskId)).toMatchObject({ status: "completed" });
    const events = await until("hendelsen", async () => {
      const rows = await eventsOf(owner.tenantId, taskId);
      return rows.length > 0 ? rows : undefined;
    }, 10_000, 200);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actor_ref: "service:core.tasks", person_id: null, memory_space_id: owner.memorySpaceId, idempotency_key: `task:${taskId}:completed`, envelope_version: 2 });
    expect(events[0]!.payload).toMatchObject({ outcome: "UNKNOWN", outcome_ref: { kind: "task", id: taskId } });
    await experienceOf(taskId);
    // Femminuttersløkken kjørte første gang da api startet (før jobben fantes) og neste gang tidligst 300 s senere: bare konsumentens vekking kan ha laget erfaringen.
    expect(Date.now() - onStartedAt).toBeLessThan(300_000);
    expect(await deliveredPast(events[0]!.event_id)).toBe(true);
    expect(await blockedOn(owner.tenantId)).toBeNull();
  }, 240_000);

  it("en annen tenant: ingen hendelse for dens jobb, og dens uleselige rad når aldri eierens konsument (tenant-isolasjon)", async () => {
    const other = await system.db.addTenant("b");
    const foreign = await poison(other.tenantId);
    const otherWeb = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: other, deviceId: "dev-dx1b-b", kind: "web_browser" });
    await otherWeb.authorize({ channel: "web" });
    const taskId = await submit(otherWeb, other, "annen-tenant");
    await finished(taskId);
    expect(await eventsOf(other.tenantId, taskId)).toEqual([]);
    // Eieren får en ny hendelse og konsumenten leverer den: den andre tenantens rad har verken blokkert eller flyttet noe.
    const own = await submit(web, owner, "etter-annen");
    await finished(own);
    const [event] = await until("hendelsen", async () => {
      const rows = await eventsOf(owner.tenantId, own);
      return rows.length > 0 ? rows : undefined;
    }, 10_000, 200);
    expect(await deliveredPast(event!.event_id)).toBe(true);
    expect(await blockedOn(owner.tenantId)).toBeNull();
    expect(await blockedOn(other.tenantId)).toBeUndefined();
    expect(api.proc.allOutput()).not.toContain(foreign);
  }, 240_000);

  it("et nytt forsøk gir ingen hendelse; det siste, terminale utfallet gir nøyaktig én", async () => {
    system.vendors.model.setDefault({ kind: "error", status: 500, message: "sys-fake modellfeil" });
    const taskId = await submit(web, owner, "forsok", { max_attempts: 2, backoff_seconds: 3 });
    await until("første forsøk har feilet", async () => {
      const row = await taskRow(taskId);
      return row?.status === "created" && row.attempts === 1 ? true : undefined;
    }, 60_000, 100);
    expect(await eventsOf(owner.tenantId, taskId)).toEqual([]);
    system.vendors.model.setDefault({ kind: "reply", text: ANSWER });
    expect(await finished(taskId)).toMatchObject({ status: "completed", attempts: 2 });
    const events = await eventsOf(owner.tenantId, taskId);
    expect(events).toHaveLength(1);
    expect(events[0]!.idempotency_key).toBe(`task:${taskId}:completed`);
  }, 240_000);

  it("uleselig rad: konsumenten blokkerer (aldri auto-hopp) -> vakthunden varsler én gang -> eieren ser status, tørrkjører og hopper auditert over -> leveringen går videre", async () => {
    const bad = await poison(owner.tenantId);
    await until("konsumenten blokkert", async () => ((await blockedOn(owner.tenantId)) === bad ? true : undefined), 60_000, 500);
    expect(api.proc.allOutput()).toContain(`"msg":"event_consumer_blocked"`);
    const alerts = () => system.vendors.telegram.sent.filter((s) => s.text.includes("event_consumer_lag"));
    await until("vakthunden varsler", () => (alerts().some((a) => a.text.includes(bad) && a.chatId === TELEGRAM_CHAT_ID) ? true : undefined), 60_000, 500);

    const status = await cli(["status", "--tenant", owner.tenantId]);
    expect(status.code, status.text).toBe(0);
    expect(status.text).toContain(bad);
    const dry = await cli(["skip", "--tenant", owner.tenantId, "--consumer", CONSUMER, "--event-id", bad, "--reason", "flyttest"]);
    expect(dry.code, dry.text).toBe(0);
    expect(dry.out).toMatchObject({ dry_run: true });
    expect(await blockedOn(owner.tenantId)).toBe(bad);
    const skipped = await cli(["skip", "--tenant", owner.tenantId, "--consumer", CONSUMER, "--event-id", bad, "--reason", "flyttest", "--confirm", bad]);
    expect(skipped.code, skipped.text).toBe(0);
    expect(await q("SELECT person_id, tenant_id, reason FROM audit_events WHERE type = 'event.consumer_skipped'")).toEqual([{ person_id: owner.personId, tenant_id: owner.tenantId, reason: "flyttest" }]);

    const taskId = await submit(web, owner, "etter-hopp");
    await finished(taskId);
    const [event] = await until("hendelsen", async () => {
      const rows = await eventsOf(owner.tenantId, taskId);
      return rows.length > 0 ? rows : undefined;
    }, 10_000, 200);
    expect(await deliveredPast(event!.event_id)).toBe(true);
    expect(await blockedOn(owner.tenantId)).toBeNull();
    // Uendret tilstand varsles ikke på nytt (6 timers nedkjøling), og ingen ny blokkering.
    expect(alerts()).toHaveLength(1);
  }, 240_000);

  it("en jobb som feiler terminalt gir FAILED; ingen hendelse bærer mål, prompt eller svar, og ingen produsent- eller konsumentfeil i loggene", async () => {
    system.vendors.model.setDefault({ kind: "error", status: 500, message: "sys-fake modellfeil" });
    const taskId = await submit(web, owner, "feiler");
    expect(await finished(taskId)).toMatchObject({ status: "failed" });
    const events = await until("hendelsen", async () => {
      const rows = await eventsOf(owner.tenantId, taskId);
      return rows.length > 0 ? rows : undefined;
    }, 10_000, 200);
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).toMatchObject({ outcome: "FAILED" });
    const stored = JSON.stringify(await q("SELECT to_jsonb(e) AS j FROM events e"));
    for (const raw of [GOAL_MARK, PROMPT_MARK, ANSWER, "modellfeil"]) expect(stored, raw).not.toContain(raw);
    const logs = api.proc.allOutput() + worker.allOutput();
    for (const marker of EVENT_LOG) expect(logs, marker).not.toContain(marker);
    await system.assertClean();
  }, 240_000);
});
