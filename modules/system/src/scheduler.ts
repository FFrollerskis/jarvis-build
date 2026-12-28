import type pg from "pg";
import { readApiSources, type ApiSourceFile } from "./routes.ts";

/**
 * Api-ets daglige jobber (`new DailyScheduler(pool, "<navn>", time)` i main.ts) tar igjen dagens kjøring ved første tikk, 60 s etter oppstart, når klokkeslettet er forbi jobbens time.
 * Hvilke jobber som er forfalt avhenger derfor av når på døgnet en flyt kjører: stderr (`business_sweeps_no_business_tenants`) og trafikken (morgenbriefen leser GitHub) ville da
 * avhengt av klokkeslettet. En flyt som varer lenger enn et minutt starter derfor api-et slik det oppfører seg etter en omstart på en dag der alle dagens jobber allerede er kjørt:
 * `scheduler_state` får en ferdig rad per jobb før api-et starter. Navnene leses fra api-kildene, så en ny jobb følger med uten at noen husker det.
 */

/** `claimed_by` på radene flyten selv har skrevet. Alle andre verdier i `scheduler_state` er api-et sitt eget arbeid. */
export const SETTLED_BY = "sys-flow-settled";

/** Briefen bruker standardnavnet til `DailyScheduler` (ikke et navn i kildene). */
const DEFAULT_JOB = "daily-brief";

/** Navnene på api-ets daglige jobber, lest fra kildene (sortert og unike). */
export function dailyJobNames(files: readonly ApiSourceFile[] = readApiSources()): string[] {
  const names = new Set<string>([DEFAULT_JOB]);
  for (const file of files) for (const match of file.text.matchAll(/new DailyScheduler\(\s*pool,\s*"([a-z0-9-]+)"/g)) names.add(match[1] as string);
  return [...names].sort();
}

/** Dagens dato slik schedulerne regner den (Europe/Oslo, `YYYY-MM-DD`). */
export function osloDate(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Oslo", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/** Ukedagen (0 = søndag … 6 = lørdag) til en kalenderdato `YYYY-MM-DD`: samme nummerering som `JARVIS_BUSINESS_WEEKLY_BRIEF_WEEKDAY`. */
export function osloWeekday(day: string): number {
  return new Date(`${day}T12:00:00.000Z`).getUTCDay();
}

/**
 * Kl. 23 i Oslo på `day` (`YYYY-MM-DD`) som millisekunder siden epoch: etter alle daglige jobbers klokkeslett og med en hel time til døgnskiftet.
 * Oslo er UTC+1 eller UTC+2, og sommertidsskiftet skjer om natten, så tidspunktet finnes alltid nøyaktig én gang.
 */
export function osloEvening(day: string): number {
  for (const aheadOfUtc of [1, 2]) {
    const at = new Date(Date.parse(`${day}T23:00:00.000Z`) - aheadOfUtc * 3_600_000);
    const hour = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Oslo", hour12: false, hour: "2-digit" }).format(at);
    if (osloDate(at) === day && Number(hour) === 23) return at.getTime();
  }
  throw new Error(`oslo_evening_unresolved:${day}`);
}

/**
 * Datoen de daglige jobbene kjøres for: `jobsDay`, men fra kl. 23:50 i Oslo den dagen (og etter døgnskiftet) samme ukedag en uke senere. Klokken skal aldri tilbake til en dato Postgres har passert: hendelsesprodusentene leser
 * datoen der, ville sett jobbradene som ikke fullført «i går» og skrevet hendelser midt i flytens kontroller. De ti minuttene dekker en kjøring som går over midnatt.
 */
export function jobsRunDay(jobsDay: string, now: number = Date.now()): string {
  if (now < osloEvening(jobsDay) + 50 * 60_000) return jobsDay;
  return new Date(Date.parse(`${jobsDay}T12:00:00.000Z`) + 7 * 86_400_000).toISOString().slice(0, 10);
}

export interface SettleOptions {
  readonly files?: readonly ApiSourceFile[];
  /** Lavere antall enn dette betyr at navneuttrekket ikke lenger treffer kildene (feil, aldri en stille tom liste). */
  readonly minJobs?: number;
  readonly now?: Date;
}

/** Skriver en ferdig rad for hver daglig jobb for dagens dato. Returnerer navnene. Kalles FØR api-et startes. */
export async function settleDailySchedulers(pool: Pick<pg.Pool, "query">, options: SettleOptions = {}): Promise<string[]> {
  const names = dailyJobNames(options.files);
  const minJobs = options.minJobs ?? 20;
  if (names.length < minJobs) throw new Error(`scheduler_settle_too_few_jobs:${String(names.length)}<${String(minJobs)}`);
  await pool.query(
    "INSERT INTO scheduler_state (job_name, run_date, claimed_by, completed_at) SELECT name, $2::date, $3, now() FROM unnest($1::text[]) AS name ON CONFLICT DO NOTHING",
    [names, osloDate(options.now), SETTLED_BY]
  );
  return names;
}

export interface SchedulerRow {
  readonly job_name: string;
  readonly claimed_by: string | null;
}

/** Alle rader i `scheduler_state` (ikke tenant-skopet), sortert på jobbnavn. */
export async function schedulerRows(pool: Pick<pg.Pool, "query">): Promise<SchedulerRow[]> {
  const res = await pool.query("SELECT job_name, claimed_by FROM scheduler_state ORDER BY job_name");
  return res.rows as SchedulerRow[];
}

/** Rader flyten ikke selv har skrevet: tomt så lenge api-et aldri tok igjen en daglig jobb. */
export async function unsettledSchedulerRows(pool: Pick<pg.Pool, "query">): Promise<SchedulerRow[]> {
  return (await schedulerRows(pool)).filter((row) => row.claimed_by !== SETTLED_BY);
}
