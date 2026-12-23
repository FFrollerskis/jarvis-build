import { describe, expect, it } from "vitest";
import { schedulerProducer } from "../src/producers/index.ts";

/**
 * WP-SECFIX4 fiksrunde 1 (F5): scheduler-produsenten løser en åpen hendelse («jobben ga opp / ble ikke fullført») KUN når siste rad er positivt fullført. En rad som nødbremsen hoppet over har `completed_at`, men jobben KJØRTE ikke:
 * den skal aldri løse hendelsen (markøren `skipped_kill_switch`; WP-SECFIX4b F-LOW-2: også `skipped_kill_switch_unreadable`, når bremsen ikke kunne leses). En vanlig fullført rad, også en med en gammel feiltekst fra et forsøk som senere lyktes,
 * løser som før. Ingen database: en fake pool svarer på de to spørringene.
 */
const NOW = new Date("2026-12-16T05:00:00.000Z");
const ACTIVE = [{ incident_id: "inc-1", dedupe_key: "scheduler:stripe-payment-sync", last_seen_at: NOW.toISOString(), opened_at: NOW.toISOString() }] as never;

function poolWith(latest: { run_date: string; completed_at: Date | null; last_error: string | null } | undefined) {
  const queries: string[] = [];
  const pool = {
    query: async (sql: string) => {
      queries.push(String(sql));
      if (/DISTINCT ON \(job_name\)/.test(sql)) return { rows: [] }; // ingen aktive problemer i dag/i går
      return { rows: latest === undefined ? [] : [latest] };
    }
  };
  return { pool: pool as never, queries };
}
const observe = async (latest: Parameters<typeof poolWith>[0]) => {
  const { pool } = poolWith(latest);
  return schedulerProducer({ pool }).observe({ tenantId: "t", memorySpace: "project", now: NOW } as never, ACTIVE);
};

describe("SECFIX4 F5: en hoppet kjøring løser aldri en åpen hendelse om en jobb som ga opp", () => {
  it("siste rad er hoppet over av nødbremsen (completed_at + markør): hendelsen er IKKE bekreftet borte", async () => {
    const out = await observe({ run_date: "2026-12-16", completed_at: NOW, last_error: "skipped_kill_switch" });
    expect(out.cleared).toEqual([]);
  });

  it("F-LOW-2: siste rad er hoppet fordi bremsen ikke kunne leses (egen markør + completed_at): hendelsen er heller IKKE bekreftet borte", async () => {
    const out = await observe({ run_date: "2026-12-16", completed_at: NOW, last_error: "skipped_kill_switch_unreadable" });
    expect(out.cleared).toEqual([]);
  });

  it("F-LOW-2: kun de to eksakte markørene hindrer løsning; en tekst som bare ligner (annen skrivemåte, forlenget, bare en del) er en vanlig gammel feiltekst og løser som før", async () => {
    for (const lastError of ["skipped_kill_switch_unreadable_x", "Skipped_Kill_Switch", "skipped_kill_switch ", "skipped", "unreadable"]) {
      const out = await observe({ run_date: "2026-12-16", completed_at: NOW, last_error: lastError });
      expect(out.cleared, lastError).toHaveLength(1);
    }
  });

  it("siste rad er vanlig fullført: hendelsen løses som før (source_recheck mot completed_at)", async () => {
    const out = await observe({ run_date: "2026-12-16", completed_at: NOW, last_error: null });
    expect(out.cleared).toHaveLength(1);
    expect(out.cleared[0]).toMatchObject({ subject: "stripe-payment-sync", check: { verified_by: "source_recheck" } });
  });

  it("siste rad er fullført etter et forsøk som feilet først (gammel feiltekst): løses som før", async () => {
    const out = await observe({ run_date: "2026-12-16", completed_at: NOW, last_error: "stripe-payment-sync: 1 tenant-feil (nett)" });
    expect(out.cleared).toHaveLength(1);
  });

  it("siste rad er ikke fullført, eller det finnes ingen rad: uendret (ikke bekreftet borte)", async () => {
    expect((await observe({ run_date: "2026-12-16", completed_at: null, last_error: "feil" })).cleared).toEqual([]);
    expect((await observe(undefined)).cleared).toEqual([]);
  });
});
