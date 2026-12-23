import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { schedulerProducer } from "@jarvis/incidents";
import { KillSwitch } from "@jarvis/policy";
import { DailyScheduler, SKIPPED_KILL_SWITCH_MARKER, SKIPPED_KILL_SWITCH_UNREADABLE_MARKER, readSchedulerHealth } from "@jarvis/tool-gateway";
import { jobState, readJobs } from "../src/control-center/integration.ts";
import { readAllJobs } from "../src/control-center/operations.ts";
import { underBrakeDaily, type BrakeReader } from "../src/kill-switch-brake.ts";
import { buildSelfModelReaders } from "../src/self-model-readers.ts";
import { seedTenants, startH0Db, type H0Db } from "./support/h0-db.ts";

/**
 * WP-SECFIX4b (F-LOW-2) mot EKTE Postgres (app-rolle) og den EKTE, durable `KillSwitch`: en daglig effekt-jobb som nødbremsen hopper over bokføres i `scheduler_state` med riktig markør. Sammensetningen er den SAMME som `main.ts`
 * bygger for de åtte daglige jobbene: `new DailyScheduler(pool, job, hour).start(() => underBrakeDaily(killSwitch, job, run))` (teksten i main.ts er låst av `secfix4-register-guard`).
 *  - bremsen PÅ -> markøren `skipped_kill_switch`; bremsen kan ikke leses (ødelagt tilkobling, intet svar innen fristen) -> den EGNE markøren `skipped_kill_switch_unreadable`;
 *  - begge: jobben kjørte ikke, ett forsøk, ingen nytt forsøk og ingen innhenting når bremsen senere er AV eller lesbar (dagen er avsluttet);
 *  - bremsen AV: jobben kjører, `last_error` er NULL, ingen markør; en feil fra jobben er et vanlig feilet forsøk (aldri en markør);
 *  - leserne (helse, kontrollsentrene, selvdiagnosen, hendelsesprodusenten) skiller årsakene og behandler begge som «hoppet over, ikke innhentet».
 * Det som IKKE er bevist her: den ekte api-PROSESSEN ved planlagt klokkeslett (flyttesten `secfix4-flow-composition` starter den ekte main.ts med bremsen på og viser markøren for «bremsen på»).
 */
let db: H0Db;
const TENANT = "tenant-sfx4b-daily";
const OWNER = "person-sfx4b-daily";
const authority = { owner_person_id: OWNER, owner_tenants: [TENANT] };
let killSwitch: KillSwitch;
let logSpy: ReturnType<typeof vi.spyOn>;
const open: Array<() => Promise<void>> = [];

/** Slår bremsen PÅ/AV som en annen prosess ville gjort det (rad i `owner_control_state`). */
async function setBrake(on: boolean): Promise<void> {
  if (on) {
    await db.adminPool.query(
      `INSERT INTO owner_control_state (control_kind, control_target, reason, actor_person_id, changed_at) VALUES ('kill_switch', 'GLOBAL', 'secfix4b-daily-test', $1, now())
       ON CONFLICT (control_kind, control_target) DO UPDATE SET reason = EXCLUDED.reason, changed_at = now()`, [OWNER]);
  } else {
    await db.adminPool.query(`DELETE FROM owner_control_state WHERE control_kind = 'kill_switch' AND control_target = 'GLOBAL'`);
  }
}
/** En ekte `KillSwitch` over en pool som ikke kan koble til (ingen lytter på porten): leseren KASTER, den svarer aldri «av». */
function brokenKillSwitch(): KillSwitch {
  const pool = new pg.Pool({ host: "127.0.0.1", port: 1, database: "jarvis_test", user: "nobody", password: "x", connectionTimeoutMillis: 500 });
  pool.on("error", () => undefined);
  open.push(() => pool.end());
  return new KillSwitch(pool, authority);
}
const hanging: BrakeReader = { isActiveDurable: () => new Promise<boolean>(() => undefined) };

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });
type Row = { completed_at: Date | null; last_error: string | null; attempts: number; retry_after: Date | null };
const rowOf = async (job: string): Promise<Row | undefined> =>
  (await db.adminPool.query<Row>(`SELECT completed_at, last_error, attempts, retry_after FROM scheduler_state WHERE job_name = $1`, [job])).rows[0];
const skipLines = (job: string): Array<Record<string, unknown>> => logSpy.mock.calls
  .map((c: unknown[]) => { try { return JSON.parse(String(c[0])) as Record<string, unknown>; } catch { return {}; } })
  .filter((l: Record<string, unknown>) => l["msg"] === "sweep_skipped_kill_switch" && l["job"] === job);

/** Akkurat main.ts sin form: `.start(() => underBrakeDaily(bremse, jobb, kjøring))` på den ekte DailyScheduler (time 0 = claim uansett klokkeslett), over app-poolen. `calls` teller hvor mange ganger selve jobben kjørte. */
function startDaily(job: string, reader: BrakeReader | undefined, run: () => Promise<unknown> = async () => undefined, options?: { readTimeoutMs?: number }): { calls(): number; stop(): void } {
  let calls = 0;
  const timer = new DailyScheduler(db.appPool, job, 0).start(() => underBrakeDaily(reader, job, async () => { calls += 1; await run(); }, options), 20, 60_000);
  let stopped = false;
  const stop = (): void => { if (!stopped) { stopped = true; clearInterval(timer); } };
  open.push(async () => stop());
  return { calls: () => calls, stop };
}
const closed = (job: string): Promise<void> => vi.waitFor(async () => { expect((await rowOf(job))?.completed_at).toBeInstanceOf(Date); }, { timeout: 8000 });
/**
 * Venter til ingen spørring fra app-poolen er i gang eller i kø. `clearInterval` stanser bare nye tikk: et claim som alt står i køen (maskin under last) ville ellers kjørt ETTER at neste test har tømt
 * `scheduler_state` og slått bremsen PÅ, og bokført en jobb den testen ikke startet.
 */
const drained = (): Promise<void> => vi.waitFor(() => { expect(db.appPool.waitingCount + db.appPool.totalCount - db.appPool.idleCount).toBe(0); }, { timeout: 8000, interval: 20 });

beforeAll(async () => {
  db = await startH0Db("sfx4bdaily");
  await seedTenants(db.adminPool, [{ tenant_id: TENANT, person_id: OWNER }]);
  killSwitch = new KillSwitch(db.appPool, authority);
}, 240_000);
afterAll(async () => { await db?.stop(); }, 120_000);
beforeEach(async () => {
  logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  await setBrake(false);
  await db.adminPool.query("DELETE FROM scheduler_state");
});
afterEach(async () => {
  logSpy.mockRestore();
  vi.restoreAllMocks();
  for (const close of open.splice(0)) await close();
  await drained();
  await setBrake(false);
});

describe("F-LOW-2: en daglig jobb som nødbremsen hopper over får riktig markør i scheduler_state (ekte KillSwitch, ekte DailyScheduler, ekte Postgres)", () => {
  it("bremsen PÅ: markøren `skipped_kill_switch`, jobben kjørte ikke, ett forsøk uten nytt forsøk, logglinjen sier kill_switch_active, og ingen innhenting når bremsen senere slås AV", async () => {
    await setBrake(true);
    const first = startDaily("stripe-payment-sync", killSwitch);
    await closed("stripe-payment-sync");
    await sleep(150); // flere tikk: en avsluttet dag claimes aldri på nytt
    expect(first.calls()).toBe(0);
    const r = await rowOf("stripe-payment-sync");
    expect(r).toMatchObject({ last_error: SKIPPED_KILL_SWITCH_MARKER, attempts: 1, retry_after: null });
    expect(r?.completed_at).toBeInstanceOf(Date);
    expect(skipLines("stripe-payment-sync")).toEqual([{ msg: "sweep_skipped_kill_switch", job: "stripe-payment-sync", reason: "kill_switch_active" }]);
    first.stop();
    // bremsen AV og en NY scheduler-instans (som etter en omstart): dagen er avsluttet, jobben kjører ikke og raden er uendret
    await setBrake(false);
    const second = startDaily("stripe-payment-sync", killSwitch);
    await sleep(250);
    expect(second.calls(), "ingen innhenting").toBe(0);
    expect(await rowOf("stripe-payment-sync")).toEqual(r);
  });

  it("bremsen kan ikke leses (ødelagt tilkobling): den EGNE markøren `skipped_kill_switch_unreadable`, jobben kjørte ikke, ett forsøk uten nytt forsøk, logglinjen sier kill_switch_unreadable, og ingen innhenting når bremsen igjen er lesbar", async () => {
    const first = startDaily("wallester-sweep", brokenKillSwitch());
    await closed("wallester-sweep");
    await sleep(150);
    expect(first.calls()).toBe(0);
    const r = await rowOf("wallester-sweep");
    expect(r).toMatchObject({ last_error: SKIPPED_KILL_SWITCH_UNREADABLE_MARKER, attempts: 1, retry_after: null });
    expect(r?.last_error).not.toBe(SKIPPED_KILL_SWITCH_MARKER);
    expect(r?.completed_at).toBeInstanceOf(Date);
    expect(skipLines("wallester-sweep")).toEqual([{ msg: "sweep_skipped_kill_switch", job: "wallester-sweep", reason: "kill_switch_unreadable" }]);
    first.stop();
    const second = startDaily("wallester-sweep", killSwitch); // bremsen er nå lesbar og AV
    await sleep(250);
    expect(second.calls(), "ingen innhenting").toBe(0);
    expect(await rowOf("wallester-sweep")).toEqual(r);
  });

  it("bremsen svarer ikke innen fristen: også «ulesbar» (egen markør), uten å henge dagen", async () => {
    const run = startDaily("neonomics-sweep", hanging, async () => undefined, { readTimeoutMs: 60 });
    await closed("neonomics-sweep");
    expect(run.calls()).toBe(0);
    expect(await rowOf("neonomics-sweep")).toMatchObject({ last_error: SKIPPED_KILL_SWITCH_UNREADABLE_MARKER, attempts: 1, retry_after: null });
  });

  it("ingen bremse koblet inn (undefined): fail closed, og dagen står som hoppet fordi bremsen ikke kunne leses", async () => {
    const run = startDaily("finance-reconcile-sweep", undefined);
    await closed("finance-reconcile-sweep");
    expect(run.calls()).toBe(0);
    expect(await rowOf("finance-reconcile-sweep")).toMatchObject({ last_error: SKIPPED_KILL_SWITCH_UNREADABLE_MARKER, attempts: 1, retry_after: null });
  });

  it("bremsen AV: jobben kjører én gang, last_error er NULL (ingen markør), og ingen hopp-logg", async () => {
    const run = startDaily("vipps-payment-sync", killSwitch);
    await closed("vipps-payment-sync");
    await sleep(150);
    expect(run.calls()).toBe(1);
    expect(await rowOf("vipps-payment-sync")).toMatchObject({ last_error: null, attempts: 1, retry_after: null });
    expect(skipLines("vipps-payment-sync")).toEqual([]);
  });

  it("bremsen AV og jobben feiler: et vanlig feilet forsøk (feilteksten, ikke fullført, nytt forsøk planlagt) - aldri en markør", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const run = startDaily("memory-reembed-sweep", killSwitch, async () => { throw new Error("leverandør nede"); });
    await vi.waitFor(async () => { expect((await rowOf("memory-reembed-sweep"))?.last_error).toContain("leverandør nede"); }, { timeout: 8000 });
    run.stop();
    const r = await rowOf("memory-reembed-sweep");
    expect(r?.completed_at).toBeNull();
    expect(r?.retry_after).toBeInstanceOf(Date);
    expect(r?.last_error).not.toBe(SKIPPED_KILL_SWITCH_MARKER);
    expect(r?.last_error).not.toBe(SKIPPED_KILL_SWITCH_UNREADABLE_MARKER);
  });
});

describe("F-LOW-2: leserne skiller årsakene og behandler begge som «hoppet over, ikke innhentet» (rader skrevet av den ekte kjeden over)", () => {
  /** Tre jobber, tre utfall, alle skrevet av den ekte kjeden: PÅ, ulesbar og kjørt. */
  async function seedThree(): Promise<void> {
    await setBrake(true);
    startDaily("wallester-sweep", killSwitch); // PÅ
    startDaily("stripe-payment-sync", brokenKillSwitch()); // ulesbar
    await closed("wallester-sweep");
    await closed("stripe-payment-sync");
    await setBrake(false);
    startDaily("vipps-payment-sync", killSwitch); // AV: kjører
    await closed("vipps-payment-sync");
  }

  it("helse-leseren: begge hoppede dager i `skipped` med hver sin årsak (sortert på jobbnavn), kun den kjørte teller som fullført, ingen problemer", async () => {
    await seedThree();
    const health = await readSchedulerHealth(db.appPool);
    expect(health).toMatchObject({ jobs_seen: 3, completed: 1, problems: [] });
    expect(health.skipped?.map((s) => [s.job_name, s.reason])).toEqual([["stripe-payment-sync", "kill_switch_unreadable"], ["wallester-sweep", "kill_switch"]]);
  });

  it("kontrollsentrenes jobbvisning (readJobs og readAllJobs): begge er WARN uten feil, men teksten sier «bremsen kunne ikke leses» kun for den ulesbare; den kjørte er OK", async () => {
    await seedThree();
    const names = ["wallester-sweep", "stripe-payment-sync", "vipps-payment-sync"];
    for (const rows of [await readJobs(db.appPool, names), await readAllJobs(db.appPool)]) {
      const by = new Map(rows.map((r) => [r.job_name, r]));
      expect(by.get("wallester-sweep")).toMatchObject({ last_skipped: true, last_skipped_unreadable: false, last_had_error: false });
      expect(by.get("stripe-payment-sync")).toMatchObject({ last_skipped: true, last_skipped_unreadable: true, last_had_error: false });
      expect(by.get("vipps-payment-sync")).toMatchObject({ last_skipped: false, last_skipped_unreadable: false, last_had_error: false });
      const now = Date.now();
      expect(jobState(by.get("wallester-sweep"), now)).toMatchObject({ status: "WARN" });
      expect(jobState(by.get("wallester-sweep"), now).detail_no).toContain("hoppet over av nødbremsen");
      expect(jobState(by.get("stripe-payment-sync"), now)).toMatchObject({ status: "WARN" });
      expect(jobState(by.get("stripe-payment-sync"), now).detail_no).toContain("hoppet over fordi nødbremsen ikke kunne leses");
      expect(jobState(by.get("vipps-payment-sync"), now).status).toBe("OK");
    }
  });

  it("selvdiagnosen (`scheduled_jobs`): DEGRADED, begge hoppede jobber nevnt med riktig årsak, ingen markørtekst, og ingen problemlinjer", async () => {
    await seedThree();
    const readers = buildSelfModelReaders({
      pool: db.appPool, tenantId: TENANT, meshStatus: () => ({ providers: [] }),
      controlState: async () => ({ kill_switch: { active: false }, frozen_connectors: [], revoked_credentials: [] }), connectorStatus: async () => []
    });
    const obs = await readers.scheduled_jobs!() as unknown as { status: string; detail: string; data: Record<string, unknown> };
    expect(obs).toMatchObject({ status: "DEGRADED", data: { jobs_seen: 3, completed: 1, skipped: 2, gave_up: 0 } });
    expect(obs.detail).toMatch(/wallester-sweep ble hoppet over \d{4}-\d{2}-\d{2} av nødbremsen/);
    expect(obs.detail).toMatch(/stripe-payment-sync ble hoppet over \d{4}-\d{2}-\d{2} fordi nødbremsen ikke kunne leses/);
    expect(obs.detail).not.toContain(SKIPPED_KILL_SWITCH_MARKER);
    expect(obs.detail).not.toMatch(/ga opp|problemer|står fast/);
  });

  it("hendelsesprodusenten: en åpen hendelse om en jobb løses IKKE av en dag hoppet med noen av markørene, men løses av en dag som faktisk kjørte", async () => {
    await seedThree();
    const at = new Date().toISOString();
    const active = ["wallester-sweep", "stripe-payment-sync", "vipps-payment-sync"].map((job, i) => ({ incident_id: `inc-${i}`, dedupe_key: `scheduler:${job}`, last_seen_at: at, opened_at: at }));
    const out = await schedulerProducer({ pool: db.appPool }).observe({ tenantId: TENANT, memorySpace: "business", now: new Date() } as never, active as never);
    expect(out.cleared.map((c) => c.subject)).toEqual(["vipps-payment-sync"]);
  });
});
