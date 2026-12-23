import { describe, expect, it } from "vitest";
import { buildSelfModelReaders } from "../src/self-model-readers.ts";

/**
 * WP-SECFIX4 fiksrunde 1 (F5): selvdiagnosens `scheduled_jobs`-leser viser en daglig sveip som nødbremsen hoppet over som HOPPET OVER (ikke feil, ikke «alt OK»). Raden har `completed_at` og `last_error = 'skipped_kill_switch'`
 * (WP-SECFIX4b, F-LOW-2: `skipped_kill_switch_unreadable` når bremsen ikke kunne leses; samme bokføring, egen tekst).
 * SQL-en og klassifiseringen testes mot ekte Postgres i `modules/tool-gateway/test/secfix4-scheduler-skip-db.test.ts`; her testes hvordan leseren bruker svaret (fake pool, ingen database).
 */
const NOW = new Date("2026-12-16T05:00:00.000Z");
const MARKER = "skipped_kill_switch";
const UNREADABLE = "skipped_kill_switch_unreadable";

interface FakeRow {
  job_name: string; run_date: string; attempts: number; completed_at: Date | null; retry_after: Date | null;
  last_error: string | null; past_day: boolean; claim_stale: boolean;
}
const rowOf = (o: Partial<FakeRow> & { job_name: string }): FakeRow => ({
  run_date: "2026-12-16", attempts: 1, completed_at: null, retry_after: null, last_error: null, past_day: false, claim_stale: false, ...o
});
const readersFor = (rows: FakeRow[]) => buildSelfModelReaders({
  pool: { query: async () => ({ rows }) } as never,
  tenantId: "t",
  meshStatus: () => ({ providers: [] }),
  controlState: async () => ({ kill_switch: { active: false }, frozen_connectors: [], revoked_credentials: [] }),
  connectorStatus: async () => [],
  now: () => NOW
});
const done = new Date("2026-12-16T03:00:00Z");
const detailOf = (obs: unknown): string => (obs as { detail: string }).detail;

describe("SECFIX4 F5: scheduled_jobs viser en hoppet kjøring som hoppet over", () => {
  it("kun hoppede jobber: DEGRADED (ikke OK, ikke DOWN), med jobbnavn, nødbremsen og at det ikke er en feil; fullført-tallet teller ikke de hoppede", async () => {
    const obs = await readersFor([
      rowOf({ job_name: "daily-brief", completed_at: done }),
      rowOf({ job_name: "stripe-payment-sync", completed_at: done, last_error: MARKER }),
      rowOf({ job_name: "wallester-sweep", completed_at: done, last_error: MARKER })
    ]).scheduled_jobs!();
    expect(obs).toMatchObject({ status: "DEGRADED", source: "scheduler_state", data: { jobs_seen: 3, completed: 1, skipped: 2, gave_up: 0, lost_previous_day: 0, retry_pending: 0, stalled: 0 } });
    expect(detailOf(obs)).toContain("1 av 3 daglige jobber er fullført");
    expect(detailOf(obs)).toContain("2 hoppet over av nødbremsen");
    expect(detailOf(obs)).toContain("stripe-payment-sync");
    expect(detailOf(obs)).toContain("wallester-sweep");
    expect(detailOf(obs)).toContain("ikke en feil");
    expect(detailOf(obs)).not.toMatch(/ga opp|problemer|står fast/);
  });

  it("uten hoppede jobber er svaret byte-likt det som var før: OK med samme tekst og ingen `skipped` i data", async () => {
    const obs = await readersFor([rowOf({ job_name: "a", completed_at: done }), rowOf({ job_name: "b", completed_at: done, last_error: "gammel feil, lyktes på nytt forsøk" })]).scheduled_jobs!();
    expect(obs).toMatchObject({ status: "OK", data: { jobs_seen: 2, completed: 2, gave_up: 0 } });
    expect(detailOf(obs)).toBe("2 av 2 daglige jobber er fullført, ingen feil.");
    expect((obs as { data: Record<string, unknown> }).data).not.toHaveProperty("skipped");
  });

  it("hoppet OG en feil samtidig: statusen følger feilen (DOWN for en kritisk jobb som ga opp), og de hoppede nevnes i tillegg", async () => {
    const obs = await readersFor([
      rowOf({ job_name: "vipps-payment-sync", attempts: 4, retry_after: NOW, last_error: "vipps nede" }),
      rowOf({ job_name: "stripe-payment-sync", completed_at: done, last_error: MARKER })
    ]).scheduled_jobs!();
    expect(obs).toMatchObject({ status: "DOWN", data: { gave_up: 1, skipped: 1 } });
    expect(detailOf(obs)).toContain("vipps-payment-sync ga opp etter 4/4 forsøk: vipps nede");
    expect(detailOf(obs)).toContain("stripe-payment-sync");
    expect(detailOf(obs)).toContain("hoppet over av nødbremsen");
  });

  it("markøren vises aldri som feiltekst: ingen problemlinje har `skipped_kill_switch` som årsak", async () => {
    const obs = await readersFor([rowOf({ job_name: "neonomics-sweep", completed_at: done, last_error: MARKER })]).scheduled_jobs!();
    expect(detailOf(obs)).not.toContain(MARKER);
  });

  it("F-LOW-2: en dag hoppet fordi bremsen ikke kunne leses er DEGRADED (ikke OK, ikke DOWN) og jobben navngis med «ikke kunne leses» i stedet for å påstå at bremsen var på; markørene vises aldri som tekst", async () => {
    const obs = await readersFor([
      rowOf({ job_name: "daily-brief", completed_at: done }),
      rowOf({ job_name: "wallester-sweep", completed_at: done, last_error: UNREADABLE })
    ]).scheduled_jobs!();
    expect(obs).toMatchObject({ status: "DEGRADED", source: "scheduler_state", data: { jobs_seen: 2, completed: 1, skipped: 1, gave_up: 0, lost_previous_day: 0, retry_pending: 0, stalled: 0 } });
    expect(detailOf(obs)).toContain("wallester-sweep ble hoppet over 2026-12-16 fordi nødbremsen ikke kunne leses");
    expect(detailOf(obs)).toContain("ikke en feil");
    expect(detailOf(obs)).not.toContain("wallester-sweep ble hoppet over 2026-12-16 av nødbremsen");
    expect(detailOf(obs)).not.toContain(UNREADABLE);
    expect(detailOf(obs)).not.toMatch(/ga opp|problemer|står fast/);
  });

  it("F-LOW-2: begge årsakene i samme svar får hver sin tekst, og de telles begge som hoppet; en ikke fullført rad med markørteksten er ingen hoppet dag", async () => {
    const obs = await readersFor([
      rowOf({ job_name: "stripe-payment-sync", completed_at: done, last_error: MARKER }),
      rowOf({ job_name: "wallester-sweep", completed_at: done, last_error: UNREADABLE }),
      rowOf({ job_name: "vipps-payment-sync", completed_at: null, last_error: UNREADABLE }) // kjører nå: ikke fullført, så ikke hoppet
    ]).scheduled_jobs!();
    expect(obs).toMatchObject({ status: "DEGRADED", data: { jobs_seen: 3, completed: 0, skipped: 2 } });
    expect(detailOf(obs)).toContain("stripe-payment-sync ble hoppet over 2026-12-16 av nødbremsen");
    expect(detailOf(obs)).toContain("wallester-sweep ble hoppet over 2026-12-16 fordi nødbremsen ikke kunne leses");
    expect(detailOf(obs)).not.toContain("vipps-payment-sync");
  });
});
