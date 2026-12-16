import type pg from "pg";
import { withTenantTransaction } from "../db/pool.ts";

/**
 * WP-H3 (HF1-rest, Q-64 pkt 8): ÉN felles worker-register (migrasjon 300) og en liten måletabell for permanent-ukjente. Bygget for å UTVIDES av HF5 JX1b: rollen er et formatsjekket navn (ikke en enum), kapabiliteter er en liste
 * (tom nå) og `contract_version` sier hvilken form raden har. Ingen klokke leses her: ALL tid er injisert (`now` i `PgWorkerRegistry`, `nowMs` og fristene i de rene funksjonene), så tester aldri er avhengige av sanntid.
 *
 * ÆRLIGHET (det som måles og hvordan):
 *  - hjerteslag: en prosess skriver `last_seen_at` til sin egen rad (per eier-tenant) hvert intervall; den AVLEDEDE helsen (`ok`/`degraded`/`stale`/`gone`/`stopped`) beregnes av leseren fra alder og frister, og lagres aldri.
 *  - tilgjengelighet i prosent: andelen FULLFØRTE 5-minutters bøtter (siden registeret begynte å måle for rollen, høyst 24 t) med minst ett hjerteslag. Oppløsningen er 5 minutter (et opphold kortere enn en bøtte kan gå upåaktet hen),
 *    og det er et PROSESS-hjerteslag til databasen, ikke en ekstern sondering utenfra. Før første fullførte bøtte finnes ingen verdi (`IKKE MÅLT`), aldri 100 %.
 *  - tellere (skanner/skyskjerm): additive per time, flushet av hjerteslaget; en krasj mister de siste sekundene. Teller kun i prosessene som kjører registeret (flagget), og kun fra målingen begynte.
 *    Tellerne er PROSESS-GLOBALE (observatørene ser all skanning i prosessen, ikke per tenant): de skrives til ÉN eier-tenant (den første i sortert rekkefølge), og en annen eier-tenant viser 0 uten at det betyr «ingenting talt».
 *  - «målt siden» = det SENESTE av «24 t tilbake, rundet ned til hel bøtte» og den eldste BEHOLDTE hjerteslag-målingen (målinger eldre enn 8 døgn ryddes, så første hjerteslag kan ligge tidligere). Vinduet rundes ned til samme bøtte
 *    i SQL-lesingen og i reglene (`measurementWindowStartMs`): en bøtte som delvis overlapper vinduet tas med begge steder, og «siden» påstår aldri mer enn det som faktisk ble hentet.
 */

/** Rad-/kontraktsformen (økes kun når formen endres; JX1b kan øke den når kapabiliteter fylles). */
export const WORKER_REGISTRY_CONTRACT_VERSION = 1;
/** Hjerteslag-bøtter for tilgjengelighet (5 minutter): med intervall <= 120 s får en levende prosess alltid minst to slag per bøtte. */
export const WORKER_BEAT_BUCKET_MS = 300_000;
/** Teller-bøtter (1 time). */
export const WORKER_COUNTER_BUCKET_MS = 3_600_000;
export const WORKER_INTERVAL_BOUNDS = { min: 1_000, max: 120_000 } as const;
export const WORKER_DEFAULT_INTERVAL_MS = 30_000;
/** Vindu for tilgjengelighet og tellere som vises (siste døgn). */
export const WORKER_MEASUREMENT_WINDOW_MS = 24 * 3_600_000;
/** Opprydding: rader for prosesser som ikke er sett på 7 døgn, og målinger eldre enn 8 døgn. */
export const WORKER_ROW_RETENTION_MS = 7 * 86_400_000;
export const WORKER_MEASUREMENT_RETENTION_MS = 8 * 86_400_000;
/** Diskmålinger eldre enn dette regnes som gamle (en prosess måler hvert 5. minutt). */
export const WORKER_DISK_MAX_AGE_MS = 15 * 60_000;
/** Registeret rydder ved første slag og så hvert N-te. */
export const WORKER_PRUNE_EVERY_BEATS = 120;

/** Rollene registeret forventer å se når det er PÅ (en forventet rolle uten rad vises som «ikke sett», aldri som i orden). HF5 JX1b kan utvide listen. */
export const WORKER_EXPECTED_ROLES: readonly string[] = ["api", "worker"];

export const WORKER_BEAT_KIND = "beat";
export const WORKER_COUNTER_KINDS = ["secret_scan_redactions", "cloud_screen_withheld"] as const;
export type WorkerCounterKind = (typeof WORKER_COUNTER_KINDS)[number];

export type WorkerSelfStatus = "starting" | "running" | "stopping";
export type WorkerHealth = "ok" | "degraded" | "stale" | "gone" | "stopped";

const WORKER_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/;
const ROLE = /^[a-z][a-z0-9_-]{0,31}$/;
/**
 * Formatene registeret tar imot. De SAMME formatene håndheves av CHECK-vaktene i migrasjon 300 (`worker_registry_build_ck`, `worker_registry_capabilities_ck`) - en test sammenligner kilden, så koden og databasen ikke glir fra hverandre.
 * `build` er et kort bygg-/commit-merke i små bokstaver og tall (høyst 40 tegn): det gir ikke plass til en token-lignende verdi (store bokstaver, understrek) og lagres og vises i kontrollsentrene. Det er IKKE et hemmelighetsfilter:
 * en verdi i riktig format er en operatørvalgt konfigurasjon (`JARVIS_BUILD_SHA`).
 */
export const WORKER_BUILD_PATTERN = /^[a-z0-9][a-z0-9.+-]{0,39}$/;
export const WORKER_CAPABILITY_PATTERN = /^[a-z0-9_.-]{1,40}$/;
export const WORKER_MAX_CAPABILITIES = 20;
const BUILD = WORKER_BUILD_PATTERN;
const CAPABILITY = WORKER_CAPABILITY_PATTERN;
/** Formatene i `detail.disk` (de SAMME står i `worker_registry_detail_ck`, migrasjon 300; en test sammenligner kilden): etikett, ISO-tid med millisekunder og året i fire sifre, og høyst 8 målinger. */
export const WORKER_DISK_LABEL_PATTERN = /^[a-z][a-z0-9_-]{0,23}$/;
export const WORKER_DISK_TIME_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/;
export const WORKER_MAX_DISK_READINGS = 8;
const DISK_LABEL = WORKER_DISK_LABEL_PATTERN;
const ISO_MILLIS = WORKER_DISK_TIME_PATTERN;
const STATUSES: ReadonlySet<string> = new Set(["starting", "running", "stopping"]);
const DISK_ERRORS: ReadonlySet<string> = new Set(["probe_failed", "probe_timeout"]);
const MAX_DISK_READINGS = WORKER_MAX_DISK_READINGS;
const MAX_ROWS_READ = 60;
const MAX_BUCKET_ROWS_READ = 3_000;

/** En diskmåling (kun etikett og tall - aldri sti). `error` er en lukket kode når målingen feilet. */
export interface DiskReading {
  label: string;
  free_bytes: number | null;
  total_bytes: number | null;
  /** ISO-8601. */
  measured_at: string;
  error?: "probe_failed" | "probe_timeout";
}

export interface WorkerBeat {
  worker_id: string;
  role: string;
  build: string;
  contract_version?: number;
  capabilities?: readonly string[];
  status: WorkerSelfStatus;
  interval_ms: number;
  started_at: Date;
  disk?: readonly DiskReading[];
}

export interface WorkerCounterDelta {
  kind: WorkerCounterKind;
  count: number;
}

export interface WorkerRegistryRow {
  tenant_id: string;
  worker_id: string;
  role: string;
  build: string;
  contract_version: number;
  capabilities: string[];
  status: WorkerSelfStatus;
  interval_ms: number;
  started_at: string;
  last_seen_at: string;
  beats: number;
  disk: DiskReading[];
}

/** Kastes ved et ugyldig slag/en ugyldig teller (feltnavnet i meldingen, aldri verdien). */
export class WorkerRegistryInputError extends Error {
  constructor(readonly field: string) {
    super(`worker_registry_input_invalid:${field}`);
    this.name = "WorkerRegistryInputError";
  }
}

/** Størrelser er ikke-negative og høyst 2^53-1 (samme øvre grense som `worker_registry_detail_ck`: en usannsynlig stor verdi gir en ren inndatafeil her i stedet for et CHECK-brudd som feller hele hjerteslaget). */
const isFiniteNonNegative = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER;

/** Validerer og normaliserer diskmålingene (lukket form; avkortet til MAX_DISK_READINGS). Ugyldig = `WorkerRegistryInputError`. */
export function sanitizeDiskReadings(readings: readonly DiskReading[] | undefined): DiskReading[] {
  if (readings === undefined) return [];
  if (!Array.isArray(readings) || readings.length > MAX_DISK_READINGS) throw new WorkerRegistryInputError("disk");
  const seen = new Set<string>();
  return readings.map((r) => {
    if (typeof r?.label !== "string" || !DISK_LABEL.test(r.label) || seen.has(r.label)) throw new WorkerRegistryInputError("disk.label");
    seen.add(r.label);
    // Normalisert ISO-tid med fire sifre i året (samme form som `worker_registry_detail_ck` krever; `toISOString` gir `+275760-...` utenfor 0000-9999).
    if (typeof r.measured_at !== "string" || Number.isNaN(Date.parse(r.measured_at)) || !ISO_MILLIS.test(new Date(r.measured_at).toISOString())) throw new WorkerRegistryInputError("disk.measured_at");
    if (r.error !== undefined) {
      if (!DISK_ERRORS.has(r.error)) throw new WorkerRegistryInputError("disk.error");
      return { label: r.label, free_bytes: null, total_bytes: null, measured_at: new Date(r.measured_at).toISOString(), error: r.error };
    }
    if (!isFiniteNonNegative(r.free_bytes) || !isFiniteNonNegative(r.total_bytes) || r.free_bytes > r.total_bytes) throw new WorkerRegistryInputError("disk.bytes");
    return { label: r.label, free_bytes: Math.round(r.free_bytes), total_bytes: Math.round(r.total_bytes), measured_at: new Date(r.measured_at).toISOString() };
  });
}

/** Validerer et slag FØR det skrives (rene feil i stedet for databasens CHECK-brudd). Returnerer den normaliserte formen. */
export function validateWorkerBeat(beat: WorkerBeat): Required<Omit<WorkerBeat, "disk">> & { disk: DiskReading[] } {
  if (typeof beat.worker_id !== "string" || !WORKER_ID.test(beat.worker_id)) throw new WorkerRegistryInputError("worker_id");
  if (typeof beat.role !== "string" || !ROLE.test(beat.role)) throw new WorkerRegistryInputError("role");
  if (typeof beat.build !== "string" || !BUILD.test(beat.build)) throw new WorkerRegistryInputError("build");
  const contractVersion = beat.contract_version ?? WORKER_REGISTRY_CONTRACT_VERSION;
  if (!Number.isInteger(contractVersion) || contractVersion < 1) throw new WorkerRegistryInputError("contract_version");
  const capabilities = [...(beat.capabilities ?? [])];
  if (capabilities.length > WORKER_MAX_CAPABILITIES || capabilities.some((c) => typeof c !== "string" || !CAPABILITY.test(c)) || new Set(capabilities).size !== capabilities.length) throw new WorkerRegistryInputError("capabilities");
  if (!STATUSES.has(beat.status)) throw new WorkerRegistryInputError("status");
  if (!Number.isInteger(beat.interval_ms) || beat.interval_ms < WORKER_INTERVAL_BOUNDS.min || beat.interval_ms > WORKER_INTERVAL_BOUNDS.max) throw new WorkerRegistryInputError("interval_ms");
  if (!(beat.started_at instanceof Date) || Number.isNaN(beat.started_at.getTime())) throw new WorkerRegistryInputError("started_at");
  return { worker_id: beat.worker_id, role: beat.role, build: beat.build, contract_version: contractVersion, capabilities, status: beat.status, interval_ms: beat.interval_ms, started_at: beat.started_at, disk: sanitizeDiskReadings(beat.disk) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Rene regler (ingen klokke, ingen database)
// ---------------------------------------------------------------------------------------------------------------------

export interface WorkerDeadlines {
  /** Eldre enn dette uten hjerteslag = degradert (minst to slag mangler). */
  degraded_after_ms: number;
  /** Eldre enn dette = stale (prosessen svarer ikke). */
  stale_after_ms: number;
  /** Eldre enn dette = borte (trolig avviklet/erstattet). */
  gone_after_ms: number;
}

/** Fristene utledes av prosessens EGET deklarerte intervall (3x, 10x og 120x): 90 s, 5 min og 1 time ved standard 30 s. */
export function deadlinesForInterval(intervalMs: number): WorkerDeadlines {
  return { degraded_after_ms: 3 * intervalMs, stale_after_ms: 10 * intervalMs, gone_after_ms: 120 * intervalMs };
}

/** Kaster ved fristene som ikke er strengt økende (en feilkonfigurert frist skal aldri gi en stille feilvurdering). */
export function assertDeadlines(d: WorkerDeadlines): WorkerDeadlines {
  const ok = [d.degraded_after_ms, d.stale_after_ms, d.gone_after_ms].every((n) => Number.isFinite(n) && n > 0) && d.degraded_after_ms < d.stale_after_ms && d.stale_after_ms < d.gone_after_ms;
  if (!ok) throw new WorkerRegistryInputError("deadlines");
  return d;
}

/**
 * Avledet helse for én rad. `stopping` (siste slag var en ryddig stopp) er `stopped` uansett alder - ikke en feil, men heller ikke «ok». Ellers: alder <= degraded-fristen = ok; <= stale = degradert; <= gone = stale; ellers borte.
 * En `last_seen_at` i fremtiden (klokkeavvik) regnes som alder 0.
 */
export function deriveWorkerHealth(row: Pick<WorkerRegistryRow, "status" | "last_seen_at" | "interval_ms">, nowMs: number, deadlines?: WorkerDeadlines): { health: WorkerHealth; age_ms: number | null } {
  const seen = Date.parse(row.last_seen_at);
  if (Number.isNaN(seen) || !Number.isFinite(nowMs)) return { health: "gone", age_ms: null };
  const age = Math.max(0, nowMs - seen);
  if (row.status === "stopping") return { health: "stopped", age_ms: age };
  const d = assertDeadlines(deadlines ?? deadlinesForInterval(row.interval_ms));
  if (age <= d.degraded_after_ms) return { health: "ok", age_ms: age };
  if (age <= d.stale_after_ms) return { health: "degraded", age_ms: age };
  if (age <= d.gone_after_ms) return { health: "stale", age_ms: age };
  return { health: "gone", age_ms: age };
}

export interface WorkerRoleSummary {
  role: string;
  /** `missing` = en forventet rolle uten noen rad. */
  health: WorkerHealth | "missing";
  /** Raden med nyeste hjerteslag (rollens helse følger den). */
  freshest: WorkerRegistryRow | null;
  age_ms: number | null;
  /** Antall instanser per avledet helse. */
  instances: Record<WorkerHealth, number>;
  /** Eldre instanser som ikke er ok (erstattet av en nyere instans, eller hengt) - aldri rollens helse. */
  lingering: Array<{ row: WorkerRegistryRow; health: WorkerHealth; age_ms: number | null }>;
}

const emptyCounts = (): Record<WorkerHealth, number> => ({ ok: 0, degraded: 0, stale: 0, gone: 0, stopped: 0 });

/**
 * Rollenes helse: en rolles helse følger dens NYESTE instans (en ny instans etter en omdistribuering erstatter den gamle uten falsk alarm); eldre, ikke-ok instanser listes som `lingering` (kun informasjon).
 * `expectedRoles` som ikke har noen rad får `missing` (aldri «ok» uten kilde).
 */
export function summarizeWorkerRoles(rows: readonly WorkerRegistryRow[], nowMs: number, expectedRoles: readonly string[] = []): WorkerRoleSummary[] {
  const byRole = new Map<string, WorkerRegistryRow[]>();
  for (const row of rows) byRole.set(row.role, [...(byRole.get(row.role) ?? []), row]);
  for (const role of expectedRoles) if (!byRole.has(role)) byRole.set(role, []);
  const out: WorkerRoleSummary[] = [];
  for (const [role, list] of [...byRole.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const sorted = [...list].sort((a, b) => Date.parse(b.last_seen_at) - Date.parse(a.last_seen_at) || a.worker_id.localeCompare(b.worker_id));
    const instances = emptyCounts();
    const derived = sorted.map((row) => ({ row, ...deriveWorkerHealth(row, nowMs) }));
    for (const d of derived) instances[d.health] += 1;
    const head = derived[0];
    out.push({
      role,
      health: head === undefined ? "missing" : head.health,
      freshest: head?.row ?? null,
      age_ms: head?.age_ms ?? null,
      instances,
      lingering: derived.slice(1).filter((d) => d.health !== "ok" && d.health !== "gone" && d.health !== "stopped").map((d) => ({ row: d.row, health: d.health, age_ms: d.age_ms }))
    });
  }
  return out;
}

/**
 * Starten på måle-vinduet: «nå minus vinduet», rundet NED til en hel bøtte (hjerteslag: 5 min, tellere: 1 time). ÉN funksjon brukt av både SQL-lesingen (`PgWorkerRegistry.read`) og reglene (`computeAvailability`, `sumWorkerCounter`),
 * slik at «målt siden» aldri påstår mer enn det SQL faktisk hentet, og en bøtte som delvis overlapper vinduet verken forsvinner i spørringen eller telles i reglene (fiksrunde 1, D8: lesingen brukte før 5 minutter for begge,
 * mens tellerne ble regnet i hele timer).
 */
export function measurementWindowStartMs(nowMs: number, windowMs: number, bucketMs: number): number {
  return Math.floor((nowMs - windowMs) / bucketMs) * bucketMs;
}

export interface WorkerAvailability {
  role: string;
  /** Prosent med én desimal, eller null når den ikke kan måles ennå. */
  percent: number | null;
  ok_buckets: number;
  total_buckets: number;
  /** Faktisk målt vindu i ms (<= 24 t; kortere når registeret er nytt). */
  window_ms: number;
  /** Starten på rollens eldste BEHOLDTE hjerteslag-bøtte (= første hjerteslag så lenge det ikke er ryddet bort etter 8 døgn), eller null. */
  since: string | null;
  reason: "measured" | "no_data" | "too_short";
}

/**
 * Tilgjengelighet i prosent fra hjerteslag-bøtter. Kun FULLFØRTE bøtter teller (den løpende er ufullstendig). Vinduet begynner ved det seneste av «24 t siden» og «rollens første hjerteslag» (før det er det ikke målt - aldri en straff).
 * `firstBucketMs` = starten på rollens eldste BEHOLDTE bøtte (eller null; bøtter eldre enn 8 døgn er ryddet bort). Gir `no_data`/`too_short` (aldri 100 %) når det ikke finnes minst én fullført bøtte.
 */
export function computeAvailability(input: { role: string; bucketStartsMs: readonly number[]; firstBucketMs: number | null; nowMs: number; windowMs?: number; bucketMs?: number }): WorkerAvailability {
  const bucketMs = input.bucketMs ?? WORKER_BEAT_BUCKET_MS;
  const windowMs = input.windowMs ?? WORKER_MEASUREMENT_WINDOW_MS;
  if (input.firstBucketMs === null || !Number.isFinite(input.nowMs)) return { role: input.role, percent: null, ok_buckets: 0, total_buckets: 0, window_ms: 0, since: null, reason: "no_data" };
  const currentBucket = Math.floor(input.nowMs / bucketMs) * bucketMs;
  const first = Math.floor(input.firstBucketMs / bucketMs) * bucketMs;
  const start = Math.max(measurementWindowStartMs(input.nowMs, windowMs, bucketMs), first);
  const total = Math.max(0, Math.round((currentBucket - start) / bucketMs));
  const since = new Date(input.firstBucketMs).toISOString();
  if (total < 1) return { role: input.role, percent: null, ok_buckets: 0, total_buckets: 0, window_ms: 0, since, reason: "too_short" };
  const present = new Set<number>();
  for (const b of input.bucketStartsMs) {
    const aligned = Math.floor(b / bucketMs) * bucketMs;
    if (aligned >= start && aligned < currentBucket) present.add(aligned);
  }
  const ok = Math.min(present.size, total);
  return { role: input.role, percent: Math.round((ok / total) * 1000) / 10, ok_buckets: ok, total_buckets: total, window_ms: currentBucket - start, since, reason: "measured" };
}

export interface WorkerCounterTotal {
  kind: WorkerCounterKind;
  /** Sum siste vindu (alle roller). */
  total: number;
  /** Fra når målingen gjelder: det SENESTE av vinduets start (rundet ned til hel time) og tenantens eldste beholdte hjerteslag-måling, eller null = ikke målt. */
  since: string | null;
  reason: "measured" | "no_data";
  by_role: Record<string, number>;
}

/** Summerer en teller over vinduet. `firstBeatMs === null` (ingen hjerteslag noensinne) = `no_data` (en null uten måling er IKKE «0»). */
export function sumWorkerCounter(input: { kind: WorkerCounterKind; rows: ReadonlyArray<{ kind: string; role: string; bucketStartMs: number; value: number }>; firstBeatMs: number | null; nowMs: number; windowMs?: number }): WorkerCounterTotal {
  if (input.firstBeatMs === null) return { kind: input.kind, total: 0, since: null, reason: "no_data", by_role: {} };
  const windowStart = measurementWindowStartMs(input.nowMs, input.windowMs ?? WORKER_MEASUREMENT_WINDOW_MS, WORKER_COUNTER_BUCKET_MS);
  const by_role: Record<string, number> = {};
  let total = 0;
  for (const r of input.rows) {
    if (r.kind !== input.kind || r.bucketStartMs < windowStart || !Number.isFinite(r.value) || r.value < 0) continue;
    total += r.value;
    by_role[r.role] = (by_role[r.role] ?? 0) + r.value;
  }
  return { kind: input.kind, total, since: new Date(Math.max(input.firstBeatMs, windowStart)).toISOString(), reason: "measured", by_role };
}

/** Prosess-lokale tellere som hjerteslaget flusher til databasen. En feil ved flush legger telleren tilbake (`restore`). */
export class WorkerCounters {
  private readonly counts = new Map<WorkerCounterKind, number>();

  add(kind: WorkerCounterKind, count = 1): void {
    if (!Number.isFinite(count) || count <= 0) return;
    this.counts.set(kind, (this.counts.get(kind) ?? 0) + Math.floor(count));
  }

  /** Henter og nullstiller. */
  drain(): WorkerCounterDelta[] {
    const out: WorkerCounterDelta[] = [];
    for (const kind of WORKER_COUNTER_KINDS) {
      const count = this.counts.get(kind);
      if (count !== undefined && count > 0) out.push({ kind, count });
    }
    this.counts.clear();
    return out;
  }

  restore(deltas: readonly WorkerCounterDelta[]): void {
    for (const d of deltas) this.add(d.kind, d.count);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Porter og Postgres-implementasjon
// ---------------------------------------------------------------------------------------------------------------------

/** Skriveporten (worker-main og api bruker den; HF5 JX1b kan bytte implementasjon). */
export interface WorkerRegistryPort {
  beat(tenantId: string, beat: WorkerBeat): Promise<{ beats: number }>;
  addCounters(tenantId: string, role: string, deltas: readonly WorkerCounterDelta[]): Promise<void>;
  prune(tenantId: string): Promise<{ workers_removed: number; measurements_removed: number }>;
}

/** Rå lesing (rader og bøtter); avledning skjer i de rene funksjonene over, med injisert `nowMs`. */
export interface WorkerRegistryRaw {
  rows: WorkerRegistryRow[];
  /** Hjerteslag-bøtter siste vindu per rolle (starttidspunkt i ms). */
  beat_buckets: Array<{ role: string; bucket_start_ms: number }>;
  /** Eldste BEHOLDTE hjerteslag-bøtte per rolle (ms): bøtter eldre enn 8 døgn er ryddet bort, så første hjerteslag kan ligge tidligere. */
  first_beat_ms: Record<string, number>;
  counter_rows: Array<{ kind: string; role: string; bucket_start_ms: number; value: number }>;
}

export interface WorkerRegistryReader {
  read(tenantId: string, nowMs: number): Promise<WorkerRegistryRaw>;
}

export interface WorkerRegistryOverview {
  roles: WorkerRoleSummary[];
  availability: WorkerAvailability[];
  counters: WorkerCounterTotal[];
  /** Tenantens eldste BEHOLDTE hjerteslag-måling (grunnlaget for «målt siden»; første hjerteslag kan ligge tidligere når gamle bøtter er ryddet), eller null. */
  measured_since: string | null;
  rows: WorkerRegistryRow[];
}

/** Avleder oversikten fra rådata (ren: `nowMs` og fristene er argumenter). */
export function deriveWorkerOverview(raw: WorkerRegistryRaw, nowMs: number, expectedRoles: readonly string[] = []): WorkerRegistryOverview {
  const roles = summarizeWorkerRoles(raw.rows, nowMs, expectedRoles);
  const bucketsByRole = new Map<string, number[]>();
  for (const b of raw.beat_buckets) bucketsByRole.set(b.role, [...(bucketsByRole.get(b.role) ?? []), b.bucket_start_ms]);
  const availability = Object.keys(raw.first_beat_ms).sort().map((role) => computeAvailability({ role, bucketStartsMs: bucketsByRole.get(role) ?? [], firstBucketMs: raw.first_beat_ms[role] ?? null, nowMs }));
  const firsts = Object.values(raw.first_beat_ms);
  const firstBeatMs = firsts.length === 0 ? null : Math.min(...firsts);
  const counters = WORKER_COUNTER_KINDS.map((kind) => sumWorkerCounter({ kind, rows: raw.counter_rows.map((r) => ({ kind: r.kind, role: r.role, bucketStartMs: r.bucket_start_ms, value: r.value })), firstBeatMs, nowMs }));
  return { roles, availability, counters, measured_since: firstBeatMs === null ? null : new Date(firstBeatMs).toISOString(), rows: raw.rows };
}

const toIso = (value: unknown): string => (value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString());

function rowFromDb(r: Record<string, unknown>): WorkerRegistryRow {
  const detail = (r["detail"] ?? {}) as { disk?: unknown };
  let disk: DiskReading[] = [];
  try {
    disk = sanitizeDiskReadings(Array.isArray(detail.disk) ? (detail.disk as DiskReading[]) : []);
  } catch {
    disk = [];
  }
  const capabilities = Array.isArray(r["capabilities"]) ? (r["capabilities"] as unknown[]).filter((c): c is string => typeof c === "string") : [];
  return {
    tenant_id: String(r["tenant_id"]), worker_id: String(r["worker_id"]), role: String(r["role"]), build: String(r["build"]), contract_version: Number(r["contract_version"]), capabilities,
    status: String(r["status"]) as WorkerSelfStatus, interval_ms: Number(r["interval_ms"]), started_at: toIso(r["started_at"]), last_seen_at: toIso(r["last_seen_at"]), beats: Number(r["beats"]), disk
  };
}

/** Postgres-registeret. Klokken er injisert (`now`); hver operasjon er én tenant-skopet transaksjon under RLS (aldri en annen tenant). */
export class PgWorkerRegistry implements WorkerRegistryPort, WorkerRegistryReader {
  private readonly now: () => Date;

  constructor(private readonly pool: pg.Pool, options: { now?: () => Date } = {}) {
    this.now = options.now ?? (() => new Date());
  }

  async beat(tenantId: string, beat: WorkerBeat): Promise<{ beats: number }> {
    const b = validateWorkerBeat(beat);
    const at = this.now();
    const bucket = new Date(Math.floor(at.getTime() / WORKER_BEAT_BUCKET_MS) * WORKER_BEAT_BUCKET_MS);
    const beats = await withTenantTransaction(this.pool, tenantId, async (client) => {
      // role/build/started_at settes ved første slag og endres aldri (en prosess' identitet); resten er det som beveger seg.
      const res = await client.query(
        `INSERT INTO worker_registry (tenant_id, worker_id, role, build, contract_version, capabilities, status, interval_ms, started_at, last_seen_at, beats, detail)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, 1, $11::jsonb)
         ON CONFLICT (tenant_id, worker_id) DO UPDATE
           SET contract_version = EXCLUDED.contract_version, capabilities = EXCLUDED.capabilities, status = EXCLUDED.status, interval_ms = EXCLUDED.interval_ms,
               last_seen_at = EXCLUDED.last_seen_at, beats = worker_registry.beats + 1, detail = EXCLUDED.detail
         RETURNING beats, role`,
        [tenantId, b.worker_id, b.role, b.build, b.contract_version, JSON.stringify(b.capabilities), b.status, b.interval_ms, b.started_at, at, JSON.stringify({ disk: b.disk })]
      );
      const written = res.rows[0] as { beats: string | number; role: string };
      // Målingen følger den REGISTRERTE rollen (første slag), så rad og tilgjengelighet aldri kan peke på ulike roller.
      await client.query(
        `INSERT INTO worker_measurements (tenant_id, kind, role, bucket_start, value) VALUES ($1, $2, $3, $4, 1)
         ON CONFLICT (tenant_id, kind, role, bucket_start) DO UPDATE SET value = worker_measurements.value + 1`,
        [tenantId, WORKER_BEAT_KIND, written.role, bucket]
      );
      return Number(written.beats);
    });
    return { beats };
  }

  async addCounters(tenantId: string, role: string, deltas: readonly WorkerCounterDelta[]): Promise<void> {
    if (!ROLE.test(role)) throw new WorkerRegistryInputError("role");
    const clean = deltas.filter((d) => (WORKER_COUNTER_KINDS as readonly string[]).includes(d.kind) && Number.isInteger(d.count) && d.count > 0);
    if (clean.length === 0) return;
    const bucket = new Date(Math.floor(this.now().getTime() / WORKER_COUNTER_BUCKET_MS) * WORKER_COUNTER_BUCKET_MS);
    await withTenantTransaction(this.pool, tenantId, async (client) => {
      for (const d of clean) {
        await client.query(
          `INSERT INTO worker_measurements (tenant_id, kind, role, bucket_start, value) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (tenant_id, kind, role, bucket_start) DO UPDATE SET value = worker_measurements.value + EXCLUDED.value`,
          [tenantId, d.kind, role, bucket, d.count]
        );
      }
    });
  }

  async prune(tenantId: string): Promise<{ workers_removed: number; measurements_removed: number }> {
    const nowMs = this.now().getTime();
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      const workers = await client.query(`DELETE FROM worker_registry WHERE tenant_id = $1 AND last_seen_at < $2`, [tenantId, new Date(nowMs - WORKER_ROW_RETENTION_MS)]);
      const measurements = await client.query(`DELETE FROM worker_measurements WHERE tenant_id = $1 AND bucket_start < $2`, [tenantId, new Date(nowMs - WORKER_MEASUREMENT_RETENTION_MS)]);
      return { workers_removed: workers.rowCount ?? 0, measurements_removed: measurements.rowCount ?? 0 };
    });
  }

  async read(tenantId: string, nowMs: number): Promise<WorkerRegistryRaw> {
    // Hver type måling får vinduet justert etter SIN bøtte (hjerteslag: 5 min, tellere: 1 time) - samme funksjon som reglene bruker (D8).
    const windowStart = new Date(measurementWindowStartMs(nowMs, WORKER_MEASUREMENT_WINDOW_MS, WORKER_BEAT_BUCKET_MS));
    const counterWindowStart = new Date(measurementWindowStartMs(nowMs, WORKER_MEASUREMENT_WINDOW_MS, WORKER_COUNTER_BUCKET_MS));
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      const rows = (await client.query(
        `SELECT tenant_id, worker_id, role, build, contract_version, capabilities, status, interval_ms, started_at, last_seen_at, beats, detail
           FROM worker_registry WHERE tenant_id = $1 ORDER BY last_seen_at DESC, worker_id LIMIT ${MAX_ROWS_READ}`, [tenantId]
      )).rows as Array<Record<string, unknown>>;
      const buckets = (await client.query(
        `SELECT role, bucket_start FROM worker_measurements WHERE tenant_id = $1 AND kind = $2 AND bucket_start >= $3 ORDER BY bucket_start LIMIT ${MAX_BUCKET_ROWS_READ}`, [tenantId, WORKER_BEAT_KIND, windowStart]
      )).rows as Array<{ role: string; bucket_start: Date }>;
      const firsts = (await client.query(
        `SELECT role, min(bucket_start) AS first FROM worker_measurements WHERE tenant_id = $1 AND kind = $2 GROUP BY role ORDER BY role`, [tenantId, WORKER_BEAT_KIND]
      )).rows as Array<{ role: string; first: Date }>;
      const counters = (await client.query(
        `SELECT kind, role, bucket_start, value FROM worker_measurements WHERE tenant_id = $1 AND kind = ANY($2::text[]) AND bucket_start >= $3 ORDER BY bucket_start LIMIT ${MAX_BUCKET_ROWS_READ}`,
        [tenantId, [...WORKER_COUNTER_KINDS], counterWindowStart]
      )).rows as Array<{ kind: string; role: string; bucket_start: Date; value: string | number }>;
      return {
        rows: rows.map(rowFromDb),
        beat_buckets: buckets.map((b) => ({ role: b.role, bucket_start_ms: new Date(b.bucket_start).getTime() })),
        first_beat_ms: Object.fromEntries(firsts.map((f) => [f.role, new Date(f.first).getTime()])),
        counter_rows: counters.map((c) => ({ kind: c.kind, role: c.role, bucket_start_ms: new Date(c.bucket_start).getTime(), value: Number(c.value) }))
      };
    });
  }
}
