import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { createPool, runMigrations } from "@jarvis/core";
import { startLeasedEmbeddedPostgres } from "@jarvis/core/testing";
import { DailyScheduler, SKIPPED_KILL_SWITCH_MARKER, SKIPPED_KILL_SWITCH_UNREADABLE_MARKER } from "../src/scheduler.ts";
import { classifySchedulerRow, describeSchedulerSkip, readSchedulerHealth, schedulerSource } from "../src/scheduler-health.ts";

/**
 * WP-SECFIX4 fiksrunde 1 (F5), MOT EKTE POSTGRES: en daglig sveip som nødbremsen hoppet over (1) står i `scheduler_state` med `completed_at` OG markøren `skipped_kill_switch` (dagen avsluttes, ingen nytt forsøk), og (2) helse-leseren
 * viser den som `skipped` - aldri som feil (`gave_up`/`retry_pending`/`stalled`/`lost_previous_day`) og aldri som en vanlig fullføring. En jobb som kjørte uten tidligere feil har `last_error` NULL; en jobb som kjørte ETTER et
 * feilet forsøk beholder den gamle feilteksten (`markCompleted` tømmer den ikke) og er fortsatt en vanlig fullføring (aldri en markør).
 * WP-SECFIX4b (F-LOW-2): bremsen som ikke kunne leses gir en EGEN markør (`skipped_kill_switch_unreadable`) med samme bokføring (`completed_at`, ingen nytt forsøk, ingen innhenting); helse-leseren viser årsaken.
 */
let stopEmbeddedPostgres: (() => Promise<void>) | undefined;
let pool: pg.Pool;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "jarvis-pgschedskip-"));
  const leasedPostgres = await startLeasedEmbeddedPostgres((port) =>
    new EmbeddedPostgres({ databaseDir: dir, user: "postgres", password: "pw", port, persistent: false })
  );
  stopEmbeddedPostgres = leasedPostgres.stop;
  await leasedPostgres.postgres.createDatabase("jarvis_test");
  pool = createPool({ host: "127.0.0.1", port: leasedPostgres.port, database: "jarvis_test", user: "postgres", password: "pw" });
  pool.on("error", () => undefined);
  await runMigrations(pool);
}, 120_000);

afterAll(async () => { await pool?.end(); await stopEmbeddedPostgres?.(); }, 120_000);
beforeEach(async () => { await pool.query("DELETE FROM scheduler_state"); });

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });
const today = async (): Promise<string> => (await pool.query<{ d: string }>(`SELECT to_char((now() AT TIME ZONE 'Europe/Oslo')::date, 'YYYY-MM-DD') AS d`)).rows[0]!.d;
const rowOf = async (job: string): Promise<{ completed_at: Date | null; last_error: string | null; attempts: number; retry_after: Date | null }> =>
  (await pool.query(`SELECT completed_at, last_error, attempts, retry_after FROM scheduler_state WHERE job_name = $1`, [job])).rows[0];

/** Kjører scheduleren (time 0 = claim uansett klokkeslett) til dagens rad er avsluttet, og teller hvor mange ganger `deliver` ble kalt (ingen nytt forsøk skal skje etter en avslutning). */
async function runUntilDone(job: string, deliver: () => Promise<unknown>): Promise<{ calls: number }> {
  let calls = 0;
  const timer = new DailyScheduler(pool, job, 0).start(async () => { calls += 1; return deliver() as never; }, 20, 60_000);
  try {
    await vi.waitFor(async () => { expect((await rowOf(job))?.completed_at).toBeInstanceOf(Date); }, { timeout: 8000 });
    await sleep(200); // flere tikk: en avsluttet dag skal aldri claimes på nytt
  } finally {
    clearInterval(timer);
  }
  return { calls };
}

describe("SECFIX4 F5: scheduler_state etter en hoppet og en vanlig kjøring", () => {
  it("hoppet: completed_at satt, last_error = markøren, ett forsøk, ingen retry_after, og jobben kalles aldri på nytt samme dag", async () => {
    const { calls } = await runUntilDone("skip-job", async () => ({ skipped: "kill_switch" }));
    expect(calls).toBe(1);
    const r = await rowOf("skip-job");
    expect(r.completed_at).not.toBeNull();
    expect(r.last_error).toBe(SKIPPED_KILL_SWITCH_MARKER);
    expect(r).toMatchObject({ attempts: 1, retry_after: null });
  });

  it("kjørt uten tidligere feil: completed_at satt og last_error er NULL (en markør finnes aldri for en jobb som kjørte)", async () => {
    const { calls } = await runUntilDone("ran-job", async () => undefined);
    expect(calls).toBe(1);
    expect(await rowOf("ran-job")).toMatchObject({ last_error: null, attempts: 1, retry_after: null });
  });

  it("kjørt ETTER et feilet forsøk: den gamle feilteksten blir stående (markCompleted tømmer last_error ikke), dagen er fullført, og feilteksten er aldri en markør", async () => {
    const scheduler = new DailyScheduler(pool, "retried-job", 0);
    expect(await scheduler.claimTodayRun()).not.toBeNull();
    await scheduler.markFailed("retried-job: 1 tenant-feil (nett)");
    await pool.query("UPDATE scheduler_state SET retry_after = now() - interval '1 second' WHERE job_name = 'retried-job'"); // backoff-ventetiden er over
    expect(await scheduler.claimTodayRun(), "nytt forsøk er mulig etter en feil").not.toBeNull();
    await scheduler.markCompleted();
    const r = await rowOf("retried-job");
    expect(r.completed_at).toBeInstanceOf(Date);
    expect(r.last_error).toContain("1 tenant-feil (nett)");
    expect(r.attempts).toBe(2);
    expect(r.last_error).not.toBe(SKIPPED_KILL_SWITCH_MARKER);
    expect(r.last_error).not.toBe(SKIPPED_KILL_SWITCH_UNREADABLE_MARKER);
    // og leseren ser en vanlig fullføring (ikke en hoppet dag, ikke et problem)
    expect(await readSchedulerHealth(pool)).toEqual({ jobs_seen: 1, completed: 1, problems: [] });
  });

  it("feilet: last_error er feilteksten og completed_at er NULL (uendret feilhåndtering, aldri markøren)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const timer = new DailyScheduler(pool, "fail-job", 0).start(async () => { throw new Error("leverandør nede"); }, 20, 60_000);
    try {
      await vi.waitFor(async () => { expect((await rowOf("fail-job"))?.last_error).toBe("leverandør nede"); }, { timeout: 8000 });
    } finally {
      clearInterval(timer);
      vi.restoreAllMocks();
    }
    const r = await rowOf("fail-job");
    expect(r.completed_at).toBeNull();
    expect(r.last_error).not.toBe(SKIPPED_KILL_SWITCH_MARKER);
  });

  it("en rad som allerede er vanlig fullført (en annen instans rakk å kjøre jobben) overskrives aldri av en sen hoppet-skriving", async () => {
    const scheduler = new DailyScheduler(pool, "late-skip-job", 0);
    expect(await scheduler.claimTodayRun()).not.toBeNull();
    await scheduler.markCompleted();
    const before = await rowOf("late-skip-job");
    await scheduler.markSkipped();
    const after = await rowOf("late-skip-job");
    expect(after.last_error).toBeNull();
    expect(after.completed_at?.getTime()).toBe(before.completed_at?.getTime());
  });

  it("en kjøring som er claimet og ikke avsluttet avsluttes av hoppet-skrivingen, og et senere claim er umulig (ingen innhenting)", async () => {
    const scheduler = new DailyScheduler(pool, "claimed-skip-job", 0);
    expect(await scheduler.claimTodayRun()).not.toBeNull();
    await scheduler.markSkipped();
    expect(await rowOf("claimed-skip-job")).toMatchObject({ last_error: SKIPPED_KILL_SWITCH_MARKER, retry_after: null });
    expect(await new DailyScheduler(pool, "claimed-skip-job", 0).claimTodayRun()).toBeNull();
  });

  it("F-LOW-2 hoppet fordi bremsen ikke kunne leses: completed_at satt, EGEN markør, ett forsøk, ingen retry_after, og jobben kalles aldri på nytt samme dag (samme bokføring som «bremsen PÅ»)", async () => {
    const { calls } = await runUntilDone("unreadable-skip-job", async () => ({ skipped: "kill_switch_unreadable" }));
    expect(calls).toBe(1);
    const r = await rowOf("unreadable-skip-job");
    expect(r.completed_at).not.toBeNull();
    expect(r.last_error).toBe(SKIPPED_KILL_SWITCH_UNREADABLE_MARKER);
    expect(r.last_error).not.toBe(SKIPPED_KILL_SWITCH_MARKER);
    expect(r).toMatchObject({ attempts: 1, retry_after: null });
    expect(await new DailyScheduler(pool, "unreadable-skip-job", 0).claimTodayRun(), "ingen innhenting").toBeNull();
  });

  it("F-LOW-2: en rad som allerede er vanlig fullført overskrives aldri av en sen hoppet-skriving, heller ikke med markøren for ulesbar; og en åpen rad får akkurat den markøren årsaken sier", async () => {
    const done = new DailyScheduler(pool, "late-unreadable-job", 0);
    expect(await done.claimTodayRun()).not.toBeNull();
    await done.markCompleted();
    const before = await rowOf("late-unreadable-job");
    await done.markSkipped("kill_switch_unreadable");
    const after = await rowOf("late-unreadable-job");
    expect(after.last_error).toBeNull();
    expect(after.completed_at?.getTime()).toBe(before.completed_at?.getTime());

    const open = new DailyScheduler(pool, "open-unreadable-job", 0);
    expect(await open.claimTodayRun()).not.toBeNull();
    await open.markSkipped("kill_switch_unreadable");
    expect(await rowOf("open-unreadable-job")).toMatchObject({ last_error: SKIPPED_KILL_SWITCH_UNREADABLE_MARKER, retry_after: null });
    const active = new DailyScheduler(pool, "open-active-job", 0);
    expect(await active.claimTodayRun()).not.toBeNull();
    await active.markSkipped("kill_switch");
    expect(await rowOf("open-active-job")).toMatchObject({ last_error: SKIPPED_KILL_SWITCH_MARKER, retry_after: null });
  });

  it("F-LOW-2: hoppet-skrivingen tømmer selv en ventende retry_after (kolonnen er ren for begge markørene, uavhengig av at et claim nullstiller den), og dagen kan ikke claimes etterpå", async () => {
    for (const [job, reason, marker] of [
      ["pending-retry-active-job", "kill_switch", SKIPPED_KILL_SWITCH_MARKER],
      ["pending-retry-unreadable-job", "kill_switch_unreadable", SKIPPED_KILL_SWITCH_UNREADABLE_MARKER]
    ] as const) {
      const scheduler = new DailyScheduler(pool, job, 0);
      expect(await scheduler.claimTodayRun()).not.toBeNull();
      await scheduler.markFailed(`${job}: 1 tenant-feil (nett)`);
      expect((await rowOf(job)).retry_after, `${job}: en feil gir en ventende retry_after`).toBeInstanceOf(Date);
      await scheduler.markSkipped(reason);
      const r = await rowOf(job);
      expect(r.retry_after, `${job}: retry_after tømt`).toBeNull();
      expect(r.completed_at).toBeInstanceOf(Date);
      expect(r.last_error).toBe(marker);
      await pool.query("UPDATE scheduler_state SET claimed_at = now() - interval '1 day' WHERE job_name = $1", [job]); // selv en utløpt lease gir intet nytt claim: dagen er avsluttet
      expect(await new DailyScheduler(pool, job, 0).claimTodayRun(), `${job}: ingen innhenting`).toBeNull();
    }
  });
});

describe("SECFIX4 F5: helse-leseren viser en hoppet kjøring som hoppet, aldri som feil eller vanlig fullføring", () => {
  const insert = (job: string, o: { completed: boolean; lastError: string | null; attempts?: number; retryInMinutes?: number | null; daysAgo?: number }) =>
    pool.query(
      `INSERT INTO scheduler_state (job_name, run_date, claimed_by, claimed_at, completed_at, attempts, retry_after, last_error)
       VALUES ($1, (now() AT TIME ZONE 'Europe/Oslo')::date - $2::int, 'test', now() - interval '1 minute', CASE WHEN $3::boolean THEN now() ELSE NULL END, $4,
               CASE WHEN $5::int IS NULL THEN NULL ELSE now() + make_interval(mins => $5::int) END, $6)`,
      [job, o.daysAgo ?? 0, o.completed, o.attempts ?? 1, o.retryInMinutes ?? null, o.lastError]
    );

  it("en hoppet rad gir `skipped` (jobb, dato, årsak), ingen problemer, og telles ikke som fullført", async () => {
    await insert("stripe-payment-sync", { completed: true, lastError: SKIPPED_KILL_SWITCH_MARKER });
    expect(await readSchedulerHealth(pool)).toEqual({
      jobs_seen: 1, completed: 0, problems: [], skipped: [{ job_name: "stripe-payment-sync", run_date: await today(), reason: "kill_switch" }]
    });
  });

  it("uten en hoppet rad er svaret byte-likt det som var før (ingen `skipped`-nøkkel)", async () => {
    await insert("daily-brief", { completed: true, lastError: null });
    const health = await readSchedulerHealth(pool);
    expect(health).toEqual({ jobs_seen: 1, completed: 1, problems: [] });
    expect("skipped" in health).toBe(false);
  });

  it("hoppet og kjørt side om side: hver i sin kategori; en gammel feiltekst på en fullført rad er fortsatt en vanlig fullføring", async () => {
    await insert("wallester-sweep", { completed: true, lastError: SKIPPED_KILL_SWITCH_MARKER });
    await insert("memory-profile-sweep", { completed: true, lastError: null });
    await insert("support-inbox-sync", { completed: true, lastError: "support-inbox-sync: 1 tenant-feil (nett)", attempts: 2 }); // lyktes på nytt forsøk
    const health = await readSchedulerHealth(pool);
    expect(health.completed).toBe(2);
    expect(health.problems).toEqual([]);
    expect(health.skipped?.map((s) => s.job_name)).toEqual(["wallester-sweep"]);
  });

  it("markøren leses aldri som feil: en hoppet rad klassifiseres ikke (null), mens en ikke fullført rad med feil fortsatt er et problem", async () => {
    await insert("neonomics-sweep", { completed: true, lastError: SKIPPED_KILL_SWITCH_MARKER });
    await insert("vipps-payment-sync", { completed: false, lastError: "vipps nede", attempts: 4, retryInMinutes: -5 });
    const health = await readSchedulerHealth(pool);
    expect(health.problems.map((p) => [p.job_name, p.kind])).toEqual([["vipps-payment-sync", "gave_up"]]);
    expect(health.skipped?.map((s) => s.job_name)).toEqual(["neonomics-sweep"]);
    const row = { job_name: "x", run_date: "2026-01-01", attempts: 1, completed_at: new Date(), retry_after: null, last_error: SKIPPED_KILL_SWITCH_MARKER, past_day: false, claim_stale: true };
    expect(classifySchedulerRow(row)).toBeNull();
    expect(classifySchedulerRow({ ...row, past_day: true })).toBeNull();
  });

  it("en hoppet dag i går er også `skipped` (siste rad per jobb i dag og i går)", async () => {
    await insert("finance-reconcile-sweep", { completed: true, lastError: SKIPPED_KILL_SWITCH_MARKER, daysAgo: 1 });
    const health = await readSchedulerHealth(pool);
    expect(health.skipped).toEqual([{ job_name: "finance-reconcile-sweep", run_date: expect.any(String), reason: "kill_switch" }]);
    expect(health.problems).toEqual([]);
  });

  it("morgenbriefen tar ikke med en hoppet kjøring (den er ikke en feil), men tar fortsatt med en jobb som ga opp", async () => {
    await insert("memory-reembed-sweep", { completed: true, lastError: SKIPPED_KILL_SWITCH_MARKER });
    await insert("vipps-payment-sync", { completed: false, lastError: "vipps nede", attempts: 4, retryInMinutes: -5 });
    const items = await schedulerSource(pool, () => true).collect({ tenant_id: "t", person_id: "p" } as unknown as IdentityContext);
    expect(items.map((i) => i.ref.split(":")[0])).toEqual(["vipps-payment-sync"]);
  });

  it("describeSchedulerSkip navngir jobben og dagen, sier nødbremsen og at det ikke er en feil", () => {
    const text = describeSchedulerSkip({ job_name: "stripe-payment-sync", run_date: "2026-12-16", reason: "kill_switch" });
    expect(text).toContain("stripe-payment-sync");
    expect(text).toContain("2026-12-16");
    expect(text).toContain("nødbrems");
    expect(text).toContain("ikke en feil");
  });

  it("F-LOW-2: en rad hoppet fordi bremsen ikke kunne leses gir `skipped` med årsaken «kill_switch_unreadable»; den er aldri et problem og telles ikke som fullført", async () => {
    await insert("stripe-payment-sync", { completed: true, lastError: SKIPPED_KILL_SWITCH_UNREADABLE_MARKER });
    expect(await readSchedulerHealth(pool)).toEqual({
      jobs_seen: 1, completed: 0, problems: [], skipped: [{ job_name: "stripe-payment-sync", run_date: await today(), reason: "kill_switch_unreadable" }]
    });
  });

  it("F-LOW-2: begge markørene side om side med en kjørt og en feilet jobb: hver i sin kategori, årsaken følger jobben, og listen er sortert på jobbnavn", async () => {
    await insert("wallester-sweep", { completed: true, lastError: SKIPPED_KILL_SWITCH_UNREADABLE_MARKER });
    await insert("neonomics-sweep", { completed: true, lastError: SKIPPED_KILL_SWITCH_MARKER });
    await insert("memory-profile-sweep", { completed: true, lastError: null });
    await insert("vipps-payment-sync", { completed: false, lastError: "vipps nede", attempts: 4, retryInMinutes: -5 });
    const health = await readSchedulerHealth(pool);
    expect(health.jobs_seen).toBe(4);
    expect(health.completed).toBe(1);
    expect(health.problems.map((p) => [p.job_name, p.kind])).toEqual([["vipps-payment-sync", "gave_up"]]);
    expect(health.skipped?.map((s) => [s.job_name, s.reason])).toEqual([["neonomics-sweep", "kill_switch"], ["wallester-sweep", "kill_switch_unreadable"]]);
  });

  it("F-LOW-2: `skipped` sorteres på jobbnavn av leseren selv, også når radene kommer i en annen rekkefølge enn spørringen gir (fake pool)", async () => {
    const row = (job_name: string, last_error: string | null, completed = true): Record<string, unknown> =>
      ({ job_name, run_date: "2026-12-16", attempts: 1, completed_at: completed ? new Date() : null, retry_after: null, last_error, past_day: false, claim_stale: false });
    const fake = { query: async () => ({ rows: [row("wallester-sweep", SKIPPED_KILL_SWITCH_UNREADABLE_MARKER), row("neonomics-sweep", SKIPPED_KILL_SWITCH_MARKER), row("evolution-radar-sweep", SKIPPED_KILL_SWITCH_UNREADABLE_MARKER), row("memory-profile-sweep", null)] }) };
    const health = await readSchedulerHealth(fake as unknown as Pick<pg.Pool, "query">);
    expect(health.skipped?.map((s) => [s.job_name, s.reason])).toEqual([
      ["evolution-radar-sweep", "kill_switch_unreadable"], ["neonomics-sweep", "kill_switch"], ["wallester-sweep", "kill_switch_unreadable"]
    ]);
    expect(health).toMatchObject({ jobs_seen: 4, completed: 1, problems: [] });
  });

  it("F-LOW-2: kun completed_at + markør er en hoppet dag: en rad som ikke er fullført (kjører nå) med markørteksten i last_error vises hverken som hoppet, fullført eller problem", async () => {
    await insert("daily-brief", { completed: false, lastError: SKIPPED_KILL_SWITCH_UNREADABLE_MARKER });
    await insert("memory-profile-sweep", { completed: false, lastError: SKIPPED_KILL_SWITCH_MARKER });
    const health = await readSchedulerHealth(pool);
    expect(health).toEqual({ jobs_seen: 2, completed: 0, problems: [] });
    expect("skipped" in health).toBe(false);
  });

  it("F-LOW-2: markøren for ulesbar leses aldri som feil: en fullført rad med den klassifiseres ikke (null, heller ikke fra en tidligere dag), og morgenbriefen tar den ikke med", async () => {
    const row = { job_name: "x", run_date: "2026-01-01", attempts: 1, completed_at: new Date(), retry_after: null, last_error: SKIPPED_KILL_SWITCH_UNREADABLE_MARKER, past_day: false, claim_stale: true };
    expect(classifySchedulerRow(row)).toBeNull();
    expect(classifySchedulerRow({ ...row, past_day: true })).toBeNull();
    await insert("memory-reembed-sweep", { completed: true, lastError: SKIPPED_KILL_SWITCH_UNREADABLE_MARKER });
    await insert("vipps-payment-sync", { completed: false, lastError: "vipps nede", attempts: 4, retryInMinutes: -5 });
    const items = await schedulerSource(pool, () => true).collect({ tenant_id: "t", person_id: "p" } as unknown as IdentityContext);
    expect(items.map((i) => i.ref.split(":")[0])).toEqual(["vipps-payment-sync"]);
  });

  it("F-LOW-2 describeSchedulerSkip: «bremsen kunne ikke leses» har egen tekst (jobb, dato, ikke en feil, ikke innhentet) og påstår IKKE at bremsen var på; teksten for «PÅ» er uendret og sier ikke «ikke kunne leses»", () => {
    const unreadable = describeSchedulerSkip({ job_name: "stripe-payment-sync", run_date: "2026-12-16", reason: "kill_switch_unreadable" });
    for (const part of ["stripe-payment-sync", "2026-12-16", "nødbremsen ikke kunne leses", "ikke en feil", "kjøres ikke igjen automatisk"]) expect(unreadable, part).toContain(part);
    expect(unreadable).not.toContain("av nødbremsen");
    const on = describeSchedulerSkip({ job_name: "stripe-payment-sync", run_date: "2026-12-16", reason: "kill_switch" });
    expect(on).toContain("av nødbremsen");
    expect(on).not.toContain("ikke kunne leses");
  });
});
