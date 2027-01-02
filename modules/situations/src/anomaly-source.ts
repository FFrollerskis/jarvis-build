import type pg from "pg";
import type { MemorySpace } from "@jarvis/contracts";
import { withTenantTransaction } from "@jarvis/core";
import { withMemoryTransaction } from "@jarvis/memory";
import { detectSpendSpike, detectStaleJobs, mapSpendSpikeToCandidate, mapStaleJobToCandidate, type DailyAmount, type JobCadence } from "./anomaly-detectors.ts";
import type { AnomalyReader } from "./sweep.ts";
import type { SituationCandidateInput } from "./types.ts";

/**
 * WP-WIRE1b (funn 4): leseren som mater avviksdetektorene, kun for EIERENS tenant. To lesninger, ingen av dem fritekst:
 *  - `cost_events` for den ene tenanten (tenant-RLS og eksplisitt filter), kun NOK, sum av `amount_ore` per UTC-døgn for de siste 31 døgnene;
 *  - `scheduler_state` for jobbnavnene DENNE prosessen faktisk har registrert (`jobNames`), siste fullføring pr. jobb. Worker-jobber er ikke med.
 * To regler i tillegg til detektorenes egne:
 *  a) en jobb regnes kun som stilnet når den selv ble FORSØKT i går eller i forgårs uten å fullføre (da gikk prosessen, og jobben var slått på). Nedetid, og en jobb som nylig er slått på igjen (ingen forsøk mens den var av), gir derfor aldri alarm;
 *  b) en episode (samme `detection_key`) som alt er varslet eller løst av eieren mates aldri inn igjen; ellers åpner neste sveip den på nytt og varsler hver dag. En episode som stille timer holdt tilbake mates inn.
 * Resultatet er KUN informasjon: kandidatene har ingen konfidens og kan aldri gå lenger enn `inform`.
 */
export const ANOMALY_HISTORY_DAYS = 31;
const EXPECTED_INTERVAL_HOURS = 24;
const DAY_MS = 86_400_000;

export interface AnomalySourceOptions {
  pool: pg.Pool;
  /** Eierens tenant: den ENE tenanten det leses kostnader for og skrives situasjoner i. */
  tenantId: string;
  /** Jobbnavnene prosessen har registrert (leses ved hvert sveip; registreringen skjer ved oppstart). */
  jobNames: () => readonly string[];
  /** Samme dagsgrense som `DailyScheduler` (`run_date`). */
  timeZone?: string;
}

const dayIn = (ms: number, timeZone: string): string => new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));

async function spendCandidates(options: AnomalySourceOptions, nowMs: number): Promise<SituationCandidateInput[]> {
  const startOfToday = Date.parse(`${new Date(nowMs).toISOString().slice(0, 10)}T00:00:00Z`);
  const since = new Date(startOfToday - ANOMALY_HISTORY_DAYS * DAY_MS).toISOString();
  const rows = await withTenantTransaction(options.pool, options.tenantId, async (client) =>
    (await client.query<{ day: string; ore: string }>(
      `SELECT to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, sum(amount_ore)::bigint AS ore
         FROM cost_events
        WHERE tenant_id = $1 AND currency = 'NOK' AND at >= $2::timestamptz
        GROUP BY 1`,
      [options.tenantId, since]
    )).rows
  );
  const series: DailyAmount[] = rows.map((row) => ({ day: row.day, amount: Number(row.ore) }));
  const spike = detectSpendSpike(series, nowMs);
  return spike ? [mapSpendSpikeToCandidate(spike, "ai_cost")] : [];
}

async function staleJobCandidates(options: AnomalySourceOptions, nowMs: number): Promise<SituationCandidateInput[]> {
  const names = [...new Set(options.jobNames())];
  if (names.length === 0) return [];
  const { rows } = await options.pool.query<{ job_name: string; last_completed_at: Date }>(
    `WITH last AS (
       SELECT job_name, max(completed_at) AS last_completed_at, max(run_date) AS last_run_date FROM scheduler_state
        WHERE job_name = ANY($1::text[]) AND completed_at IS NOT NULL GROUP BY job_name
     )
     SELECT l.job_name, l.last_completed_at FROM last l
      WHERE EXISTS (SELECT 1 FROM scheduler_state s WHERE s.job_name = l.job_name AND s.run_date > l.last_run_date AND s.run_date >= $2::date - 2 AND s.run_date < $2::date)
      ORDER BY l.job_name`,
    [names, dayIn(nowMs, options.timeZone ?? "Europe/Oslo")]
  );
  const jobs: JobCadence[] = rows.map((row) => ({ job_name: row.job_name, last_completed_at: new Date(row.last_completed_at).toISOString(), expected_interval_hours: EXPECTED_INTERVAL_HOURS }));
  return detectStaleJobs(jobs, nowMs).map(mapStaleJobToCandidate);
}

/** Bare episoder som ikke alt er varslet eller løst (se filhodet, regel b). */
async function onlyNewEpisodes(options: AnomalySourceOptions, memorySpace: MemorySpace, candidates: SituationCandidateInput[]): Promise<SituationCandidateInput[]> {
  if (candidates.length === 0) return candidates;
  const handled = await withMemoryTransaction(options.pool, options.tenantId, [memorySpace], async (client) =>
    (await client.query<{ detection_key: string }>(
      `SELECT detection_key FROM situations
        WHERE tenant_id = $1 AND memory_space_id = $2 AND detection_key = ANY($3::text[]) AND (status = 'resolved' OR last_notified_at IS NOT NULL)`,
      [options.tenantId, memorySpace, candidates.map((candidate) => candidate.detection_key)]
    )).rows
  );
  const seen = new Set(handled.map((row) => row.detection_key));
  return candidates.filter((candidate) => !seen.has(candidate.detection_key));
}

export function createAnomalySource(options: AnomalySourceOptions): AnomalyReader {
  return {
    tenantId: options.tenantId,
    candidates: async (memorySpace, nowMs) => onlyNewEpisodes(options, memorySpace, [...await spendCandidates(options, nowMs), ...await staleJobCandidates(options, nowMs)])
  };
}
