import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect } from "vitest";
import {
  OwnerDevice, System, defineFlow, settleDailySchedulers, sleep, until,
  type ApiHandle, type HttpResult, type Row, type TenantSeed
} from "../../../src/index.ts";

/**
 * CO-02: den daglige morgenbriefen fra den ekte api-prosessens tidsplanlegger til eierens Telegram (FakeWorld), mot ekte Postgres.
 * Kjeden: api-et claimer dagens rad i `scheduler_state` -> bygger briefen (eierens egne jobber og kilder) -> `telegram.notify` gjennom policy og ledger -> Telegram.
 * Bevist: en mislykket levering bokføres ikke som ferdig og prøves på nytt; neste forsøk leverer nøyaktig én gang med eierens innhold og uten en annen tenants; etter en
 * omstart av api-prosessen kjører tidsplanleggeren igjen (vist med en kontrolljobb), men briefen sendes ikke på nytt.
 *
 * Klokken styres med `JARVIS_BRIEF_HOUR=0` (standardtimen 07 bevises ikke her; `CLK` finnes ikke som fake). Alle andre daglige jobber markeres kjørt i dag, og briefens rad
 * fjernes. Planleggerens tikk (hvert 60. sekund) fyres med harnessens `fireIntervals` i stedet for å vente, og ventetiden på det nye forsøket kortes ved å flytte
 * `retry_after` bakover i databasen (tidtakerens periode og backoffen bevises ikke). Gmail og kalender er ikke satt opp: kildene feiler og briefen leveres likevel.
 */
const flow = defineFlow("CO-02");

const hex = (bytes: number): string => randomBytes(bytes).toString("hex");
const TELEGRAM_TOKEN = `sys-tg-${hex(10)}`;
const TELEGRAM_CHAT_ID = String(44_000_000 + (randomBytes(2).readUInt16BE(0) % 9_000));
const OWNER_MARKER = `sys-co02-owner-${hex(5)}`;
const B_MARKER = `sys-co02-b-${hex(5)}`;
const CONTROL_JOB = "stripe-payment-sync";
/** Planleggerens tikkperiode: `fireIntervals` fyrer alle tidtakere med minst denne perioden. */
const TICK_MS = 60_000;

interface Actor {
  readonly tenant: TenantSeed;
  readonly device: OwnerDevice;
  readonly grant: string;
}

describe(`${flow.id} morgenbrief til Telegram: leveres, prøves på nytt etter feil, aldri duplikat etter omstart`, () => {
  let system: System;
  let api: ApiHandle;
  let owner: TenantSeed;
  let tenantB: TenantSeed;

  const sql = (text: string, values: unknown[] = []) => system.db.adminPool.query(text, values);
  const jobRow = async (job: string): Promise<Row | undefined> => (await sql("SELECT * FROM scheduler_state WHERE job_name = $1", [job])).rows[0] as Row | undefined;
  const briefRow = (): Promise<Row | undefined> => jobRow("daily-brief");
  const briefs = () => system.vendors.telegram.sent.filter((s) => s.text.startsWith("JARVIS DAILY BRIEF"));
  const briefLedger = async (tenant: TenantSeed): Promise<Row[]> =>
    (await system.rows.of("tool_executions", tenant.tenantId)).filter((r) => r["tool_id"] === "telegram" && String(r["idempotency_key"]).startsWith("brief-"));

  /** Fyrer planleggerens tikk i api-prosessen. */
  async function tick(): Promise<void> {
    const fired = await api.proc.fireIntervals(TICK_MS);
    expect(fired.errors).toBe(0);
    expect(fired.fired).toBeGreaterThan(0);
  }

  async function actorFor(tenant: TenantSeed, deviceId: string): Promise<Actor> {
    const device = await OwnerDevice.enroll({ baseUrl: api.baseUrl, db: system.db, tenant, deviceId, kind: "web_browser" });
    return { tenant, device, grant: await device.authorize({ channel: "web" }) };
  }

  /** En intern jobb uten verktøy (ingen arbeider kjører): den står `created` og er en åpen jobb i briefen. */
  async function submitTask(actor: Actor, marker: string): Promise<HttpResult> {
    const taskId = `task-${marker}`;
    return actor.device.post("/tasks/submit", {
      grant_token: actor.grant,
      contract: {
        task_id: taskId, owner_person_id: actor.tenant.personId, tenant_id: actor.tenant.tenantId,
        goal: `Rydd i boden (${marker})`, acceptance_criteria: ["boden er ryddet"],
        input: { data: { prompt: "Lag en kort plan.", purpose: "BACKGROUND", sensitivity: "PRIVATE", paid_models_allowed: false }, trust_level: "internal", provenance: `owner_route:${taskId}` },
        allowed_tools: [], allowed_memory_spaces: [actor.tenant.memorySpaceId], allowed_network_targets: [],
        agent_profile: "executive", model_budget_ore: 100, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, max_steps: 2
      }
    });
  }

  beforeAll(async () => {
    system = await System.create({ label: "co02" });
    system.scanner.addCanary("telegram_token", TELEGRAM_TOKEN);
    await settleDailySchedulers(system.db.adminPool);
    await sql("DELETE FROM scheduler_state WHERE job_name = 'daily-brief'");
    system.vendors.telegram.failNext(400, "sendMessage");
    api = await system.startApi({
      flags: {
        JARVIS_TELEGRAM_TOKEN: TELEGRAM_TOKEN,
        JARVIS_TELEGRAM_CHAT_ID: TELEGRAM_CHAT_ID,
        JARVIS_BRIEF_HOUR: "0",
        JARVIS_STRIPE_SYNC_HOUR: "0",
        JARVIS_POLICY_AUDIT_SINK: "db"
      }
    });
    owner = system.db.owner;
    tenantB = await system.db.addTenant("b");
    for (const [tenant, deviceId, marker] of [[owner, "dev-co02-owner", OWNER_MARKER], [tenantB, "dev-co02-b", B_MARKER]] as const) {
      const res = await submitTask(await actorFor(tenant, deviceId), marker);
      if (res.status !== 200) throw new Error(`task_submit_failed:${res.status}:${res.text.slice(0, 300)}`);
    }
  }, 90_000);

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.negative("mislykket Telegram-levering bokføres ikke som ferdig: raden står ufullført med feil og nytt forsøk, og eieren får ingenting", async () => {
    await tick();
    const row = await until("daily-brief første forsøk feilet", async () => {
      const current = await briefRow();
      return current !== undefined && current["retry_after"] !== null ? current : undefined;
    }, 30_000, 200);
    expect(row).toMatchObject({ attempts: 1, completed_at: null });
    expect(String(row["claimed_by"])).toMatch(/^sched-/);
    expect(String(row["last_error"])).toContain("Telegram-levering feilet");
    expect(system.vendors.telegram.methods).toContain("sendMessage");
    expect(briefs()).toEqual([]);
    expect((await briefLedger(owner)).filter((r) => r["status"] === "succeeded")).toEqual([]);
    const lines = await until("daily-brief loggen", async () => {
      const found = (await system.startupFailures()).filter((line) => line.includes("daily_brief_delivery_failed") || line.includes("daily_scheduler_tick_failed"));
      return found.length >= 2 ? found : undefined;
    }, 20_000, 250);
    expect(lines).toHaveLength(2);
    system.allowStderr({ msg: "daily_brief_delivery_failed", reason: "den første sendMessage feiler med vilje og api-et logger den mislykkede leveringen" });
    system.allowStderr({ msg: "daily_scheduler_tick_failed", match: { job_name: "daily-brief" }, reason: "jobben kaster etter mislykket levering så dagen ikke bokføres som ferdig" });
  }, 60_000);

  flow.step("neste forsøk leverer briefen én gang til eierens chat: eierens egen jobb er med, en annen tenants jobb er ikke med, raden er ferdig", async () => {
    await sql("UPDATE scheduler_state SET retry_after = now() - interval '1 second' WHERE job_name = 'daily-brief' AND completed_at IS NULL");
    await tick();
    const row = await until("daily-brief fullført", async () => {
      const current = await briefRow();
      return current !== undefined && current["completed_at"] !== null ? current : undefined;
    }, 30_000, 200);
    expect(row).toMatchObject({ attempts: 2, retry_after: null });
    expect(String(row["claimed_by"])).toMatch(/^sched-/);
    expect(briefs()).toHaveLength(1);
    const brief = briefs()[0];
    expect(brief?.chatId).toBe(TELEGRAM_CHAT_ID);
    expect(brief?.text).toContain(`Rydd i boden (${OWNER_MARKER})`);
    expect(brief?.text).not.toContain(B_MARKER);

    const sent = (await briefLedger(owner)).filter((r) => r["status"] === "succeeded");
    expect(sent.map((r) => [r["tool_id"], r["action"]])).toEqual([["telegram", "notify"]]);
    const audit = (await system.rows.audit(owner.tenantId)).filter((r) => r["type"] === "tool.executed" && r["tool_id"] === "telegram" && r["action"] === "notify");
    expect(audit).toHaveLength(1);
    expect(audit[0]?.["person_id"]).toBe(owner.personId);
    // Policy-radene skrives fra en kø etter kallet.
    const policy = await until("policy telegram.notify", async () => {
      const found = (await system.rows.policyDecisions(owner.tenantId)).filter((r) => r["tool_id"] === "telegram" && r["action"] === "notify" && r["decision"] === "ALLOW");
      return found.length > 0 ? found : undefined;
    }, 20_000, 200);
    expect(policy.map((r) => r["process"])).toContain("api");
  }, 60_000);

  flow.step("omstart av api-et: tidsplanleggeren kjører igjen (kontrolljobben claimes på nytt), men briefen sendes ikke på nytt", async () => {
    // Claimet gjøres gammelt, ellers ville leasen alene hindret en ny sending: da er det fullført-merket som må gjøre det.
    await sql("UPDATE scheduler_state SET claimed_at = now() - interval '1 day' WHERE job_name = 'daily-brief'");
    const before = await briefRow();
    const sentBefore = system.vendors.telegram.sent.length;
    await sql("DELETE FROM scheduler_state WHERE job_name = $1", [CONTROL_JOB]);
    await api.proc.stop();
    await api.proc.start();
    await tick();
    const control = await until("kontrolljobben kjørt av den nye prosessen", async () => {
      const current = await jobRow(CONTROL_JOB);
      return current !== undefined && current["completed_at"] !== null ? current : undefined;
    }, 30_000, 200);
    expect(String(control["claimed_by"])).toMatch(/^sched-/);
    // Kontrolljobben er en forretningsjobb: uten forretningstenant sier den det på stderr.
    system.allowStderr({ msg: "business_sweeps_no_business_tenants", reason: "kontrolljobben er en forretningssveip og det finnes ingen forretningstenant i flyten" });
    // Samme fyring omfatter briefens tidtaker; vent litt over så ingen sen sending slipper gjennom.
    await sleep(3_000);
    expect(system.vendors.telegram.sent.length).toBe(sentBefore);
    expect(briefs()).toHaveLength(1);
    expect(await briefRow()).toEqual(before);
    expect(await briefLedger(owner)).toHaveLength(2);
  }, 90_000);

  flow.tenantProbe("briefens rader, ledger og revisjon hører til eierens tenant; tenant B har ingen brief-spor og ser ingen av eierens rader", async () => {
    expect(await briefLedger(tenantB)).toEqual([]);
    expect((await system.rows.audit(tenantB.tenantId)).filter((r) => r["tool_id"] === "telegram")).toEqual([]);
    expect(system.vendors.telegram.sent.filter((s) => s.text.includes(B_MARKER))).toEqual([]);
    const visible = await system.rows.visibleTo(tenantB.tenantId, "tool_executions");
    expect(visible.filter((r) => r["tenant_id"] !== tenantB.tenantId)).toEqual([]);
    const report = await system.rows.isolationReport([owner.tenantId, tenantB.tenantId]);
    expect(report.violations).toEqual([]);
    for (const table of ["audit_events", "tasks"]) expect(report.proven, table).toContain(table);

    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
  }, 60_000);
});
