import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect } from "vitest";
import { OwnerDevice, System, defineFlow, settleDailySchedulers, until, type ApiHandle, type Row, type StderrAllow, type TenantSeed } from "../../../src/index.ts";

/**
 * OP-03: vakthunden i worker (tikk, kriterier, nødbrems, hendelse, Telegram) og de to «dead man's switch»-ene. Ekte api- og worker-prosesser og ekte Postgres; kun Telegram og den eksterne heartbeat-monitoren er falske (FakeWorld).
 *
 * Bevist: begge prosessene pinger monitoren (ren GET uten kropp, fast user-agent), og nøkkelen i URL-en står aldri i loggene; en fastlåst jobb i to tenants gir ett varsel med antall (aldri tenant-id eller mål) og en hendelse som løses
 * når den er borte; over varselgrensen varsles det (og et mislykket Telegram-kall sendes på nytt på neste tikk); over hardgrensen slår vakthunden den VARIGE nødbremsen (eierens person som aktør), varsler videre med bryteren på, API-et
 * nekter nye oppgaver og eierens gjenopprettingsflate viser hvorfor, og hjerteslagene fortsetter; når databasen faller bort tier begge hjerteslagene (aldri et «feiler»-ping) og kommer tilbake etterpå.
 * IKKE bevist: at en ekte monitor varsler ved stillhet, en hengt vakthund (stillheten ved gammelt tikk dekkes av enhetstester), kostnaden fra ekte leverandørkall (cost_events settes her direkte, som i CH-02) og klokkestyrt nedkjøling.
 * Ingen kryss-tenant-probe som egen rad: vakthunden ser prosessen, ikke tenant-data (at varselet ikke bærer tenant-id er bevist i jobb-steget).
 */
const flow = defineFlow("OP-03");

const TELEGRAM_TOKEN = `sys-tg-${randomBytes(10).toString("hex")}`;
const TELEGRAM_CHAT_ID = "7300000103";
const UPTIME_KEY = `sys-hb-up-${randomBytes(10).toString("hex")}`;
const WATCHDOG_KEY = `sys-hb-wd-${randomBytes(10).toString("hex")}`;
const UPTIME_PATH = `/hb/uptime/${UPTIME_KEY}`;
const WATCHDOG_PATH = `/hb/watchdog/${WATCHDOG_KEY}`;
/** Varsel 10 kr, godkjenning 20 kr, hardgrense 50 kr (øre). */
const LIMITS = { warn: "1000", approval: "2000", hard: "5000" } as const;
/** En agentprofil ingen worker kan ta: den utløpte leasen blir liggende til flyten fjerner den. */
const UNCLAIMABLE_PROFILE = "sys-op03-ingen-worker";

interface IncidentRow extends Record<string, unknown> {
  readonly tenant_id: string;
  readonly title: string;
  readonly status: string;
  readonly severity: string;
  readonly memory_space_id: string;
}

describe(`${flow.id} vakthund, nødbrems, hendelser, Telegram og dead man's switch`, () => {
  let system: System;
  let api: ApiHandle;
  let owner: TenantSeed;
  let tenantB: TenantSeed;
  let device: OwnerDevice;

  const alerts = (check: string): string[] => system.vendors.telegram.sent.map((m) => m.text).filter((t) => t.includes(`] ${check}: `));
  const incidents = async (): Promise<IncidentRow[]> =>
    (await system.db.adminPool.query("SELECT tenant_id, title, status, severity, memory_space_id FROM incidents WHERE source_kind = 'watchdog' ORDER BY opened_at")).rows as IncidentRow[];
  const incidentOf = async (check: string): Promise<IncidentRow | undefined> => (await incidents()).filter((r) => r.title === `Overvåkingssjekk feilet: ${check}`).at(-1);
  const waitAlert = (check: string, pattern: RegExp): Promise<string> => until(`telegram_${check}`, async () => alerts(check).find((t) => pattern.test(t)), 30_000, 200);
  const spend = (ore: number): Promise<unknown> =>
    system.db.adminPool.query("INSERT INTO cost_events (tenant_id, task_id, session_id, kind, amount_ore, currency) VALUES ($1, 'task-sys-op03', 'sess-sys-op03', 'model:sys-op03', $2, 'NOK')", [owner.tenantId, ore]);
  const stuckTasks = (): Promise<unknown> =>
    system.db.adminPool.query(
      `INSERT INTO tasks (task_id, tenant_id, owner_person_id, goal, status, contract, lease_expires_at)
       VALUES ('task-sys-op03-stuck-a', $1, $2, 'sys-op03-hemmelig-mål-a', 'running', $5, now() - interval '1 hour'),
              ('task-sys-op03-stuck-b', $3, $4, 'sys-op03-hemmelig-mål-b', 'running', $5, now() - interval '1 hour')`,
      [owner.tenantId, owner.personId, tenantB.tenantId, tenantB.personId, JSON.stringify({ agent_profile: UNCLAIMABLE_PROFILE })]
    );
  const pings = (path: string): number => system.vendors.heartbeat.to(path).length;

  beforeAll(async () => {
    system = await System.create({ label: "op03" });
    system.scanner.addCanary("telegram_token", TELEGRAM_TOKEN);
    system.scanner.addCanary("uptime_heartbeat_key", UPTIME_KEY);
    system.scanner.addCanary("watchdog_heartbeat_key", WATCHDOG_KEY);
    owner = system.db.owner;
    tenantB = await system.db.addTenant("Op03B");
    await settleDailySchedulers(system.db.adminPool);
    api = await system.startApi({ flags: { JARVIS_UPTIME_HEARTBEAT_URL: `${system.world.url}${UPTIME_PATH}`, JARVIS_UPTIME_HEARTBEAT_INTERVAL_SEC: "10" } });
    await system.startWorker({
      flags: {
        JARVIS_WATCHDOG_INTERVAL_MS: "1000",
        JARVIS_WATCHDOG_HEARTBEAT_URL: `${system.world.url}${WATCHDOG_PATH}`,
        JARVIS_WATCHDOG_HEARTBEAT_INTERVAL_SEC: "10",
        JARVIS_TELEGRAM_TOKEN: TELEGRAM_TOKEN,
        JARVIS_TELEGRAM_CHAT_ID: TELEGRAM_CHAT_ID,
        JARVIS_INCIDENT_PRODUCERS_ENABLED: "true",
        JARVIS_COST_WARN_ORE: LIMITS.warn,
        JARVIS_COST_APPROVAL_ORE: LIMITS.approval,
        JARVIS_COST_HARD_LIMIT_ORE: LIMITS.hard
      }
    });
    device = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant: owner, deviceId: "dev-op03", kind: "windows" });
    await device.authorize();
  });

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("friskt system: api og worker pinger hver sin monitor med ren GET uten kropp, og vakthunden varsler ingenting og åpner ingen hendelse", async () => {
    const up = await until("uptime_ping", async () => system.vendors.heartbeat.to(UPTIME_PATH)[0], 40_000, 250);
    const watchdog = await until("watchdog_ping", async () => system.vendors.heartbeat.to(WATCHDOG_PATH)[0], 40_000, 250);
    expect(up).toMatchObject({ query: "", bodyLength: 0, userAgent: "jarvis-api-uptime/1" });
    expect(watchdog).toMatchObject({ query: "", bodyLength: 0, userAgent: "jarvis-watchdog-heartbeat/1" });
    for (const ping of [up, watchdog]) {
      expect(ping.headerNames).not.toContain("authorization");
      expect(ping.headerNames).not.toContain("cookie");
    }
    expect(system.vendors.telegram.sent).toEqual([]);
    expect(await incidents()).toEqual([]);
  });

  flow.step("fastlåste jobber i to tenants: ett varsel med antall (aldri tenant-id eller mål), en hendelse i business-rommet, og hendelsen løses når jobbene er borte", async () => {
    await stuckTasks();
    const text = await waitAlert("stuck_tasks", /jobber med utløpt lease/);
    expect(text).toBe("[warning] stuck_tasks: 2 jobber med utløpt lease (i 2 tenants) (docs/runbooks/TIER1_RUNBOOKS.md#worker)");
    expect(text).not.toContain(tenantB.tenantId);
    expect(text).not.toContain(owner.tenantId);
    expect(text).not.toContain("hemmelig");
    const open = await until("hendelse_stuck_tasks", async () => incidentOf("stuck_tasks"), 30_000, 200);
    expect(open).toMatchObject({ tenant_id: owner.tenantId, status: "open", severity: "normal", memory_space_id: "business" });
    await system.db.adminPool.query("DELETE FROM tasks WHERE task_id LIKE 'task-sys-op03-stuck-%'");
    await until("hendelse_loest", async () => ((await incidentOf("stuck_tasks"))?.status === "resolved" ? true : undefined), 30_000, 200);
  });

  flow.negative("Telegram feiler ett kall: varselet regnes ikke som sendt og sendes på neste tikk, nøyaktig én gang", async () => {
    system.vendors.telegram.failNext(500, "sendMessage");
    await spend(1500);
    await waitAlert("cost_warning", /over varselgrensen/);
    expect(alerts("cost_warning")).toEqual(["[warning] cost_warning: månedlig kostnad er over varselgrensen (10 kr) (docs/runbooks/TIER1_RUNBOOKS.md#kostnad)"]);
    expect(system.vendors.telegram.methods.filter((m) => m === "sendMessage").length).toBeGreaterThanOrEqual(3);
    expect((await system.startupFailures()).join("\n")).toContain("watchdog_alert_delivery_failed");
    system.allowStderr({ msg: "watchdog_alert_delivery_failed", match: { check: "cost_warning" }, reason: "flyten lar Telegram feile ett kall for å bevise at varselet sendes på nytt" });
    system.allowStderr({ msg: "watchdog_alert_suppressed_repeat", reason: "vakthunden undertrykker identiske varsler per tikk innenfor nedkjølingen (det flyten selv viser)" });
  });

  flow.step("over hardgrensen: den varige nødbremsen slås på, eieren varsles (også med bryteren på), API-et nekter nye oppgaver, gjenopprettingsflaten viser hvorfor og hjerteslagene fortsetter", async () => {
    expect(await system.rows.controlState("kill_switch")).toEqual([]);
    const watchdogPingsBefore = pings(WATCHDOG_PATH);
    await spend(4500);
    const activated = await waitAlert("cost_explosion", /kill switch aktivert/);
    expect(activated).toBe("[critical] cost_explosion: kill switch aktivert (60 kr) (docs/runbooks/TIER1_RUNBOOKS.md#kostnad)");
    // neste tikk melder «allerede aktiv»: en ny tekst, så den går ut selv om bryteren nå står på (varsling står utenfor nødbremsen)
    await waitAlert("cost_explosion", /allerede aktiv/);
    const state = await system.rows.controlState("kill_switch");
    expect(state).toHaveLength(1);
    expect(state[0]).toMatchObject({ control_target: "GLOBAL", actor_person_id: owner.personId });
    expect(String((state[0] as Row)["reason"])).toBe("kostnadseksplosjon: 6000 øre >= 5000");
    expect((await incidentOf("cost_explosion"))?.severity).toBe("critical");

    const submit = await device.post("/tasks/submit", {
      grant_token: device.grantToken,
      contract: {
        task_id: "task-sys-op03-etter-stopp", owner_person_id: owner.personId, tenant_id: owner.tenantId, goal: "Sjekk tilkoblingene", acceptance_criteria: ["jobben leverer et svar"],
        input: { data: { prompt: "Sjekk tilkoblingene.", purpose: "BACKGROUND", sensitivity: "PRIVATE", paid_models_allowed: false, tools: true }, trust_level: "internal", provenance: "owner_route:task-sys-op03-etter-stopp" },
        allowed_tools: ["executive.get_capability_status"], allowed_memory_spaces: [owner.memorySpaceId], allowed_network_targets: [], agent_profile: "executive", model_budget_ore: 300,
        retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 6
      }
    });
    expect(submit.status).toBe(400);
    expect(submit.body).toMatchObject({ error: "task_rejected", reason: "kill_switch_active" });
    expect(await system.rows.of("tasks", owner.tenantId, { column: "task_id", value: "task-sys-op03-etter-stopp" })).toEqual([]);

    const surface = await device.post("/executive/query", { grant_token: device.grantToken, action: "get_control_surface_status" });
    expect(surface.status).toBe(200);
    const control = (surface.body as { data: { owner_control: { kill_switch: { active: boolean; reason?: string } } } }).data.owner_control.kill_switch;
    expect(control.active).toBe(true);
    expect(control.reason).toContain("kostnadseksplosjon");

    await until("vakthund_pinger_med_bryteren_paa", async () => (pings(WATCHDOG_PATH) > watchdogPingsBefore ? true : undefined), 30_000, 250);
  });

  flow.negative("databasen faller bort: begge hjerteslagene tier (aldri et «feiler»-ping) og kommer tilbake når databasen er tilbake", async () => {
    // Fail-open-linjen for frys skal bare komme av utfallet under, aldri av de vanlige varslene over.
    expect((await system.startupFailures()).join("\n")).not.toContain("watchdog_alert_freeze_check_failed");
    await system.db.adminPool.query(`ALTER ROLE ${system.db.runtimeUser} NOLOGIN`);
    let during: { uptime: number; watchdog: number };
    try {
      await system.db.adminPool.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1", [system.db.runtimeUser]);
      await until("api_ready_503", async () => ((await fetch(`${api.baseUrl}/ready`, { signal: AbortSignal.timeout(10_000) }).then((r) => r.status, () => -1)) === 503 ? true : undefined), 20_000, 250);
      const before = { uptime: pings(UPTIME_PATH), watchdog: pings(WATCHDOG_PATH) };
      // to hele hjerteslag-intervaller (10 s) pluss margin: en heartbeat som ikke sjekker databasen ville pinget
      await new Promise((resolve) => setTimeout(resolve, 24_000));
      during = { uptime: pings(UPTIME_PATH) - before.uptime, watchdog: pings(WATCHDOG_PATH) - before.watchdog };
    } finally {
      await system.db.adminPool.query(`ALTER ROLE ${system.db.runtimeUser} LOGIN`);
    }
    expect(during).toEqual({ uptime: 0, watchdog: 0 });
    expect(system.vendors.heartbeat.pings.filter((p) => p.path.endsWith("/fail"))).toEqual([]);
    const resumedFrom = { uptime: pings(UPTIME_PATH), watchdog: pings(WATCHDOG_PATH) };
    await until("hjerteslag_igjen", async () => (pings(UPTIME_PATH) > resumedFrom.uptime && pings(WATCHDOG_PATH) > resumedFrom.watchdog ? true : undefined), 40_000, 250);
    expect(api.proc.output()).toContain("uptime_heartbeat_selfcheck_failed");

    const seen = (await system.startupFailures()).join("\n");
    expect(seen).toContain("watchdog_alert_revocation_check_failed");
    expect(seen).toContain("watchdog_alert_freeze_check_failed");
    expect(seen).toContain("watchdog_heartbeat_selfcheck_failed");
    expect(seen).toContain("readiness_check_failed");
    for (const rule of OUTAGE_STDERR) system.allowStderr(rule);
    expect(await system.startupFailures()).toEqual([]);
  });

  flow.step("ingen uventet utgående trafikk, ingen hemmeligheter (heller ikke heartbeat-nøklene) i logg og ingen udekkede feillinjer", async () => {
    expect(system.vendors.telegram.sent.every((m) => m.chatId === TELEGRAM_CHAT_ID)).toBe(true);
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
    console.log(`OP-03 timings ${JSON.stringify(system.timings)}`);
  });
});

/** Linjene databaseutfallet gir (fra ekte kjøringer), hver smal og med årsak; alt annet på stderr er fortsatt en feil. */
const OUTAGE_STDERR: readonly StderrAllow[] = [
  { msg: "pg_pool_idle_client_error", reason: "flyten kutter selv databasetilkoblingene (rollen mister LOGIN) for å bevise stillheten" },
  { msg: "watchdog_alert_revocation_check_failed", match: { failed_open: true }, reason: "varselveien leser tilbakekallinger fail-open når databasen er nede, så eieren får varselet" },
  { msg: "watchdog_alert_freeze_check_failed", match: { ref: "telegram", failed_open: true }, reason: "varselveien leser frys-tilstanden fail-open når databasen er nede, så eieren får varselet" },
  { msg: "watchdog_stuck_tasks_enumeration_failed", reason: "jobbsjekken kan ikke lese tenantene mens databasen er borte og melder selv fra" },
  { msg: "uptime_heartbeat_selfcheck_failed", reason: "nettopp stillheten flyten beviser: selvsjekken feiler, så api-et sender ingen ping" },
  { msg: "watchdog_heartbeat_selfcheck_failed", reason: "nettopp stillheten flyten beviser: selvsjekken feiler, så workeren sender ingen ping" },
  { msg: "chat_job_sweep_error", reason: "api-ets sveip av chat-jobber kan ikke lese mens databasen er borte" },
  { msg: "readiness_check_failed", match: { check: "database" }, reason: "flyten venter selv på /ready 503 under utfallet, og sonden logger det" }
];
