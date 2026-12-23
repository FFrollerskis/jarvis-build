import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SKIPPED_KILL_SWITCH_MARKER, SKIPPED_KILL_SWITCH_UNREADABLE_MARKER } from "@jarvis/tool-gateway";
import { JOB_WINDOW_DAYS, jobState, readJobs, type JobRow } from "../src/control-center/integration.ts";
import { readAllJobs } from "../src/control-center/operations.ts";
import { relativeNo } from "../src/control-center/shared.ts";
import { startH0Db, type H0Db } from "./support/h0-db.ts";

/**
 * WP-SECFIX4 fiksrunde 1 (F5): kontrollsentrenes jobbvisning (integrasjon, minne, personvern, drift) leser `scheduler_state`. En daglig kjøring nødbremsen hoppet over har `completed_at` og markøren i `last_error`; den skal
 * aldri vises som «sist fullført nå» (i orden) og aldri som en feil: den vises som advarsel «hoppet over av nødbremsen», og «sist fullført» er den siste VANLIGE fullføringen.
 * Del 1: ren tilstandsfunksjon (`jobState`). Del 2: begge lesespørringene (`readJobs`, `readAllJobs`) mot EKTE Postgres som app-rolle.
 * WP-SECFIX4b (F-LOW-2): markøren for «bremsen kunne ikke leses» (`skipped_kill_switch_unreadable`) er også en hoppet dag (samme bokføring), men teksten sier at bremsen ikke kunne leses i stedet for at den var på.
 */
const H = 3_600_000;
const NOW = Date.parse("2026-12-16T09:00:00.000Z");
const ago = (ms: number): string => new Date(NOW - ms).toISOString();
const row = (over: Partial<JobRow> = {}): JobRow => ({ job_name: "stripe-payment-sync", last_completed_at: ago(5 * H), last_open: false, last_had_error: false, last_attempts: 1, ...over });

describe("SECFIX4 F5: jobState viser en hoppet kjøring som advarsel, aldri som «i orden» og aldri som feil", () => {
  it("hoppet over, med en tidligere vanlig fullføring: WARN som sier nødbremsen, at det ikke er en feil, og når jobben sist FULLFØRTE", () => {
    const st = jobState(row({ last_skipped: true, last_completed_at: ago(26 * H) }), NOW);
    expect(st.status).toBe("WARN");
    expect(st.detail_no).toContain("hoppet over av nødbremsen");
    expect(st.detail_no).toContain("ikke en feil");
    expect(st.detail_no).toContain("sist fullført");
    expect(st.detail_no).not.toMatch(/feilet|forsinket|aldri fullført/);
    expect(st).toMatchObject({ last_completed_at: ago(26 * H), lag_hours: 26 });
  });

  it("hoppet over og INGEN vanlig fullføring i vinduet: fortsatt «hoppet over» (ikke «aldri fullført»), og ingen forsinkelse beregnes", () => {
    const st = jobState(row({ last_skipped: true, last_completed_at: null }), NOW);
    expect(st).toMatchObject({ status: "WARN", last_completed_at: null, lag_hours: null });
    expect(st.detail_no).toContain("hoppet over av nødbremsen");
    expect(st.detail_no).toContain(`ingen fullført kjøring siste ${JOB_WINDOW_DAYS} døgn`);
    expect(st.detail_no).not.toContain("aldri fullført");
  });

  it("hoppet over trumfer «forsinket»: en jobb som er hoppet over to dager på rad sier hoppet over, ikke bare forsinket", () => {
    const st = jobState(row({ last_skipped: true, last_completed_at: ago(80 * H) }), NOW);
    expect(st.status).toBe("WARN");
    expect(st.detail_no).toContain("hoppet over av nødbremsen");
    expect(st.detail_no).not.toContain("forsinket");
  });

  it("F-LOW-2: hoppet fordi bremsen ikke kunne leses: WARN med egen tekst (ikke «hoppet over av nødbremsen»), fortsatt ikke en feil og ikke innhentet, og «sist fullført» er den siste vanlige fullføringen", () => {
    const st = jobState(row({ last_skipped: true, last_skipped_unreadable: true, last_completed_at: ago(26 * H) }), NOW);
    expect(st.status).toBe("WARN");
    expect(st.detail_no).toContain("hoppet over fordi nødbremsen ikke kunne leses");
    expect(st.detail_no).not.toContain("hoppet over av nødbremsen");
    expect(st.detail_no).toContain("ikke en feil");
    expect(st.detail_no).toContain("tas ikke igjen automatisk");
    expect(st.detail_no).toContain("sist fullført");
    expect(st).toMatchObject({ last_completed_at: ago(26 * H), lag_hours: 26 });
    const none = jobState(row({ last_skipped: true, last_skipped_unreadable: true, last_completed_at: null }), NOW);
    expect(none).toMatchObject({ status: "WARN", last_completed_at: null, lag_hours: null });
    expect(none.detail_no).toContain(`ingen fullført kjøring siste ${JOB_WINDOW_DAYS} døgn`);
  });

  it("F-LOW-2: «bremsen var på» beholder sin tekst også når ulesbar-feltet er usant/null/mangler, og ulesbar-feltet alene (uten hoppet) endrer ingenting", () => {
    for (const last_skipped_unreadable of [false, null, undefined]) {
      const st = jobState(row({ last_skipped: true, ...(last_skipped_unreadable === undefined ? {} : { last_skipped_unreadable }) }), NOW);
      expect(st.detail_no, String(last_skipped_unreadable)).toContain("hoppet over av nødbremsen");
      expect(st.detail_no, String(last_skipped_unreadable)).not.toContain("ikke kunne leses");
    }
    for (const last_skipped of [false, null, undefined]) {
      const st = jobState(row({ ...(last_skipped === undefined ? {} : { last_skipped }), last_skipped_unreadable: true }), NOW);
      expect(st.status, String(last_skipped)).toBe("OK");
      expect(st.detail_no).not.toContain("nødbrems");
    }
  });

  it("ikke hoppet over (false, null eller feltet mangler): uendret, «sist fullført» og OK", () => {
    for (const last_skipped of [false, null, undefined]) {
      const st = jobState(row(last_skipped === undefined ? {} : { last_skipped }), NOW);
      expect(st.status, String(last_skipped)).toBe("OK");
      expect(st.detail_no).toBe(`sist fullført ${relativeNo(ago(5 * H), NOW)}`);
    }
  });
});

describe("SECFIX4 F5: lesespørringene mot ekte Postgres (app-rollen)", () => {
  let db: H0Db;
  const JOBS = ["stripe-payment-sync", "wallester-sweep", "vipps-payment-sync", "neonomics-sweep", "finance-reconcile-sweep", "memory-retention-sweep", "memory-reembed-sweep", "evolution-radar-sweep", "memory-profile-sweep"];
  const insert = (job: string, daysAgo: number, o: { completedHoursAgo: number | null; lastError: string | null; attempts?: number }) =>
    db.adminPool.query(
      `INSERT INTO scheduler_state (job_name, run_date, claimed_by, claimed_at, completed_at, attempts, last_error)
       VALUES ($1, current_date - $2::int, 'test', now() - interval '1 hour', CASE WHEN $3::numeric IS NULL THEN NULL ELSE now() - make_interval(secs => ($3::numeric * 3600)::float8) END, $4, $5)`,
      [job, daysAgo, o.completedHoursAgo, o.attempts ?? 1, o.lastError]
    );

  beforeAll(async () => {
    db = await startH0Db("skipcc");
    await insert("stripe-payment-sync", 1, { completedHoursAgo: 26, lastError: null }); // vanlig fullført i går
    await insert("stripe-payment-sync", 0, { completedHoursAgo: 1, lastError: SKIPPED_KILL_SWITCH_MARKER }); // hoppet over i dag
    await insert("wallester-sweep", 0, { completedHoursAgo: 1, lastError: SKIPPED_KILL_SWITCH_MARKER }); // kun en hoppet rad
    await insert("vipps-payment-sync", 0, { completedHoursAgo: 2, lastError: null }); // vanlig fullført
    await insert("neonomics-sweep", 1, { completedHoursAgo: 27, lastError: null }); // vanlig fullført i går ...
    await insert("neonomics-sweep", 0, { completedHoursAgo: null, lastError: "neonomics-sweep: 1 tenant-feil (nett)", attempts: 2 }); // ... og åpen med ekte feil i dag
    await insert("finance-reconcile-sweep", 1, { completedHoursAgo: 25, lastError: SKIPPED_KILL_SWITCH_MARKER }); // hoppet i går ...
    await insert("finance-reconcile-sweep", 0, { completedHoursAgo: 3, lastError: null }); // ... men kjørt i dag
    // F-LOW-2: hoppet fordi bremsen ikke kunne leses
    await insert("memory-retention-sweep", 0, { completedHoursAgo: 1, lastError: SKIPPED_KILL_SWITCH_UNREADABLE_MARKER }); // kun en ulesbar-hoppet rad
    await insert("memory-reembed-sweep", 1, { completedHoursAgo: 26, lastError: null }); // vanlig fullført i går ...
    await insert("memory-reembed-sweep", 0, { completedHoursAgo: 1, lastError: SKIPPED_KILL_SWITCH_UNREADABLE_MARKER }); // ... og hoppet (ulesbar) i dag
    await insert("evolution-radar-sweep", 1, { completedHoursAgo: 25, lastError: SKIPPED_KILL_SWITCH_UNREADABLE_MARKER }); // hoppet (ulesbar) i går ...
    await insert("evolution-radar-sweep", 0, { completedHoursAgo: 3, lastError: null }); // ... men kjørt i dag
    await insert("memory-profile-sweep", 1, { completedHoursAgo: 25, lastError: SKIPPED_KILL_SWITCH_UNREADABLE_MARKER }); // ulesbar i går ...
    await insert("memory-profile-sweep", 0, { completedHoursAgo: 1, lastError: SKIPPED_KILL_SWITCH_MARKER }); // ... og «bremsen på» i dag: dagens rad avgjør årsaken
  }, 240_000);
  afterAll(async () => { await db?.stop(); }, 120_000);

  const expectRows = (rows: JobRow[]) => {
    const by = new Map(rows.map((r) => [r.job_name, r]));
    // hoppet i dag, vanlig fullført i går: «sist fullført» er gårsdagens vanlige fullføring, og markøren er ikke en feil
    expect(by.get("stripe-payment-sync")).toMatchObject({ last_skipped: true, last_skipped_unreadable: false, last_open: false, last_had_error: false });
    const stripeCompleted = Date.parse(by.get("stripe-payment-sync")!.last_completed_at!);
    expect(Date.now() - stripeCompleted).toBeGreaterThan(24 * H);
    // kun en hoppet rad: ingen vanlig fullføring å vise
    expect(by.get("wallester-sweep")).toMatchObject({ last_skipped: true, last_skipped_unreadable: false, last_completed_at: null, last_had_error: false });
    // F-LOW-2: bremsen kunne ikke leses: også en hoppet dag (ikke en feil, ikke en vanlig fullføring), med årsaken «ulesbar»
    expect(by.get("memory-retention-sweep")).toMatchObject({ last_skipped: true, last_skipped_unreadable: true, last_completed_at: null, last_had_error: false, last_open: false });
    expect(by.get("memory-reembed-sweep")).toMatchObject({ last_skipped: true, last_skipped_unreadable: true, last_had_error: false, last_open: false });
    expect(Date.now() - Date.parse(by.get("memory-reembed-sweep")!.last_completed_at!), "«sist fullført» er gårsdagens vanlige fullføring").toBeGreaterThan(24 * H);
    expect(by.get("evolution-radar-sweep")).toMatchObject({ last_skipped: false, last_skipped_unreadable: false, last_had_error: false });
    expect(Date.now() - Date.parse(by.get("evolution-radar-sweep")!.last_completed_at!), "ulesbar-hoppet i går, kjørt i dag: dagens vanlige fullføring").toBeLessThan(6 * H);
    expect(by.get("memory-profile-sweep")).toMatchObject({ last_skipped: true, last_skipped_unreadable: false, last_had_error: false });
    expect(by.get("memory-profile-sweep")!.last_completed_at, "begge dagene er hoppet: ingen vanlig fullføring").toBeNull();
    // vanlig kjørt: som før
    expect(by.get("vipps-payment-sync")).toMatchObject({ last_skipped: false, last_open: false, last_had_error: false });
    expect(by.get("vipps-payment-sync")!.last_completed_at).not.toBeNull();
    // ekte feil: som før (aldri forvekslet med markøren)
    expect(by.get("neonomics-sweep")).toMatchObject({ last_skipped: false, last_open: true, last_had_error: true, last_attempts: 2 });
    expect(by.get("neonomics-sweep")!.last_completed_at).not.toBeNull();
    // hoppet i går, kjørt i dag: dagens rad avgjør, og «sist fullført» er dagens
    expect(by.get("finance-reconcile-sweep")).toMatchObject({ last_skipped: false, last_had_error: false });
    expect(Date.now() - Date.parse(by.get("finance-reconcile-sweep")!.last_completed_at!)).toBeLessThan(6 * H);
  };

  it("readJobs (integrasjon, minne, personvern): hoppet, vanlig, ekte feil og hoppet-i-går-kjørt-i-dag skilles", async () => {
    expectRows(await readJobs(db.appPool, JOBS));
  });

  it("readAllJobs (drift): samme avgjørelser", async () => {
    expectRows(await readAllJobs(db.appPool));
  });

  it("hele veien til visningen: en hoppet jobb er WARN med nødbremsen i teksten, en vanlig kjørt jobb er OK, en feilet jobb er WARN med feilen", async () => {
    const by = new Map((await readJobs(db.appPool, JOBS)).map((r) => [r.job_name, r]));
    const now = Date.now();
    expect(jobState(by.get("stripe-payment-sync"), now)).toMatchObject({ status: "WARN" });
    expect(jobState(by.get("stripe-payment-sync"), now).detail_no).toContain("hoppet over av nødbremsen");
    expect(jobState(by.get("wallester-sweep"), now).detail_no).toContain("hoppet over av nødbremsen");
    // F-LOW-2: samme advarsel, men teksten sier at bremsen ikke kunne leses (og påstår ikke at den var på)
    for (const job of ["memory-retention-sweep", "memory-reembed-sweep"]) {
      const st = jobState(by.get(job), now);
      expect(st.status, job).toBe("WARN");
      expect(st.detail_no, job).toContain("hoppet over fordi nødbremsen ikke kunne leses");
      expect(st.detail_no, job).not.toContain("hoppet over av nødbremsen");
    }
    expect(jobState(by.get("memory-profile-sweep"), now).detail_no).toContain("hoppet over av nødbremsen");
    expect(jobState(by.get("evolution-radar-sweep"), now).status).toBe("OK");
    expect(jobState(by.get("vipps-payment-sync"), now).status).toBe("OK");
    expect(jobState(by.get("finance-reconcile-sweep"), now).status).toBe("OK");
    const failed = jobState(by.get("neonomics-sweep"), now);
    expect(failed.status).toBe("WARN");
    expect(failed.detail_no).toContain("siste kjøring feilet");
    expect(failed.detail_no).not.toContain("nødbrems");
  });
});
