// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import {
  WORKER_COUNTER_BUCKET_MS, WORKER_DISK_MAX_AGE_MS, WORKER_EXPECTED_ROLES, WORKER_MEASUREMENT_RETENTION_MS, WORKER_MEASUREMENT_WINDOW_MS, deadlinesForInterval, deriveWorkerOverview,
  type DiskReading, type WorkerAvailability, type WorkerCounterKind, type WorkerHealth, type WorkerRegistryOverview, type WorkerRegistryReader, type WorkerRoleSummary
} from "@jarvis/core";
import { controlItem, controlSection, type ControlItem, type ControlSection, type ControlStatus } from "@jarvis/executive";
import { countsNo, relativeNo, safeCategory, safeRef } from "./shared.ts";

/**
 * WP-H3 (HF1-rest, Q-64 pkt 8): felles visning av worker-registeret (`@jarvis/core`, migrasjon 300) for Drift-, Agent- og Sikkerhet-senteret. Kun LESING og ren funksjon: ingenting her skriver, og senterne bruker
 * helperne KUN når registeret er koblet inn (`JARVIS_WORKER_REGISTRY=on`); uten det er sentrene byte-identiske med main (de gamle «IKKE målt»-elementene står urørt).
 *
 * ÆRLIGHET: hvert tall har en kilde, en metode og en alder, ellers står det som `IKKE målt` (UNKNOWN) - aldri «i orden» uten måling:
 *  - helse = alder på siste hjerteslag mot prosessens EGET intervall (avledet ved lesing, aldri lagret); en forventet rolle uten hjerteslag er «ikke sett» (advarsel);
 *  - tilgjengelighet = andelen fullførte 5-minuttersbøtter med minst ett hjerteslag - et PROSESS-hjerteslag til databasen, ikke en ekstern sondering utenfra;
 *  - ledig disk = det prosessen selv målte for de oppgitte stiene (etikett og tall, aldri sti), med målingens alder; en gammel måling er en advarsel;
 *  - tellere = prosess-tellere flushet av hjerteslaget, fra målingen begynte (et tall uten måling er ikke 0). De er PROSESS-GLOBALE og skrives til én eier-tenant (den første i sortert rekkefølge): elementet sier det, og en annen eier-tenant viser 0;
 *  - «målt siden» = det seneste av vinduets start (rundet ned til hel bøtte, samme justering som SQL-lesingen) og den eldste BEHOLDTE hjerteslag-målingen (målinger eldre enn 8 døgn ryddes): teksten sier det.
 */

/** Tilgjengelighet i prosent: under dette er en advarsel / en feil. */
export const AVAILABILITY_WARN_PERCENT = 99;
export const AVAILABILITY_FAIL_PERCENT = 95;
/** Ledig diskplass i prosent: under dette er en advarsel / en feil. */
export const DISK_FREE_WARN_PERCENT = 15;
export const DISK_FREE_FAIL_PERCENT = 5;
/** Høyst så mange eldre (hengte) instanser listes per rolle. */
const MAX_LINGERING_PER_ROLE = 3;

const HEALTH_STATUS: Readonly<Record<WorkerHealth | "missing", ControlStatus>> = { ok: "OK", degraded: "WARN", stale: "FAIL", gone: "FAIL", stopped: "WARN", missing: "WARN" };
/** Antall hjerteslag-intervaller uten slag før en prosess er «borte», utledet av den FAKTISKE fristen (`deadlinesForInterval`: prosessens EGET intervall x dette tallet). Teksten oppgir derfor intervaller og aldri en klokketid: fristen er 4 min ved 2 s-intervall og 1 time ved 30 s. */
const GONE_AFTER_INTERVALS = deadlinesForInterval(1).gone_after_ms;
const HEALTH_NO: Readonly<Record<WorkerHealth | "missing", string>> = {
  ok: "i orden (nylig hjerteslag)", degraded: "DEGRADERT (hjerteslag mangler)", stale: "STALE (ingen hjerteslag på en stund)", gone: `BORTE (ingen hjerteslag på over ${GONE_AFTER_INTERVALS} intervaller)`,
  stopped: "STOPPET (ryddig avslutning, ingen nyere instans)", missing: "IKKE SETT (ingen hjerteslag registrert)"
};

/** Leser og avleder oversikten for én tenant (RLS skopes av leseren). Kaster ved lesefeil - kallere pakker den i `settle`. `nowMs` er injisert. */
export async function readWorkerOverview(reader: WorkerRegistryReader, tenantId: string, nowMs: number): Promise<WorkerRegistryOverview> {
  return deriveWorkerOverview(await reader.read(tenantId, nowMs), nowMs, WORKER_EXPECTED_ROLES);
}

const bytesNo = (n: number): string =>
  n >= 1e12 ? `${(n / 1e12).toFixed(1).replace(".", ",")} TB` : n >= 1e9 ? `${(n / 1e9).toFixed(1).replace(".", ",")} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1).replace(".", ",")} MB` : `${Math.round(n / 1e3)} kB`;
const percentNo = (p: number): string => p.toFixed(1).replace(".", ",");
const windowNo = (ms: number): string => {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 90) return `${minutes} min`;
  const hours = ms / 3_600_000;
  return `${Number.isInteger(hours) ? hours : hours.toFixed(1).replace(".", ",")} t`;
};

/** Unike, trygge id-deler for roller (en rolle som ligner en hemmelighet får en reserveverdi - id-er må være unike i en seksjon, ellers feller `duplicate_control_item_id` hele senteret). */
const roleIds = (roles: readonly string[]): string[] => roles.map((r, i) => safeRef(r, `rolle-${i + 1}`));

// ---------------------------------------------------------------------------------------------------------------------
// Helse per rolle
// ---------------------------------------------------------------------------------------------------------------------

/** Ett helse-element for én rolle (delt av Drift- og Agent-senteret). Helsen følger den NYESTE instansen; en forventet rolle uten rad er «ikke sett» (aldri «i orden»). */
export function roleHeartbeatItem(s: WorkerRoleSummary, nowMs: number, opts: { id: string; label: string; roleName: string }): ControlItem {
  const { id, label, roleName } = opts;
  if (s.freshest === null) {
    return controlItem({
      id, label, status: HEALTH_STATUS.missing,
      detail_no: `${HEALTH_NO.missing}: enten kjører ikke prosessen med JARVIS_WORKER_REGISTRY=on, eller den er nede. Uten et hjerteslag sies aldri «i orden».`,
      facts: { role: roleName, health: "missing", measured: false }
    });
  }
  const r = s.freshest;
  const ageS = s.age_ms === null ? null : Math.round(s.age_ms / 1000);
  const others = s.instances.ok + s.instances.degraded + s.instances.stale + s.instances.gone + s.instances.stopped - 1;
  return controlItem({
    id, label, status: HEALTH_STATUS[s.health], observed_at: r.last_seen_at,
    detail_no: `${HEALTH_NO[s.health]}; siste hjerteslag ${relativeNo(r.last_seen_at, nowMs)}; oppe siden ${relativeNo(r.started_at, nowMs)}; bygg ${r.build}; ${r.beats} hjerteslag med ${Math.round(r.interval_ms / 1000)} s intervall${others > 0 ? `; ${others} eldre instans(er) i registeret` : ""}.`,
    facts: {
      role: roleName, health: s.health, worker_id: r.worker_id, build: r.build, contract_version: r.contract_version, capabilities: r.capabilities.join(","),
      interval_ms: r.interval_ms, started_at: r.started_at, last_seen_at: r.last_seen_at, beats: r.beats, age_s: ageS, instances_ok: s.instances.ok, instances_total: others + 1
    }
  });
}

/** Ett element per rolle (og et per hengte eldre instans). */
export function roleHeartbeatItems(overview: WorkerRegistryOverview, nowMs: number): ControlItem[] {
  const ids = roleIds(overview.roles.map((r) => r.role));
  const items: ControlItem[] = [];
  overview.roles.forEach((s, i) => {
    const id = ids[i] ?? `rolle-${i + 1}`;
    const roleName = safeCategory(s.role) === "annet" ? id : s.role;
    items.push(roleHeartbeatItem(s, nowMs, { id: `role:${id}`, label: `Hjerteslag: ${roleName}`, roleName }));
    s.lingering.slice(0, MAX_LINGERING_PER_ROLE).forEach((l, n) => {
      items.push(controlItem({
        id: `lingering:${id}:${n + 1}`, label: `Eldre instans: ${roleName}`, status: "WARN", observed_at: l.row.last_seen_at,
        detail_no: `En eldre instans av rollen er ${HEALTH_NO[l.health]}; siste hjerteslag ${relativeNo(l.row.last_seen_at, nowMs)}. Rollens helse følger den nyeste instansen (over); denne er kun informasjon (en omdistribuering etterlater slike).`,
        facts: { role: roleName, health: l.health, worker_id: l.row.worker_id, build: l.row.build, last_seen_at: l.row.last_seen_at, age_s: l.age_ms === null ? null : Math.round(l.age_ms / 1000) }
      }));
    });
  });
  return items;
}

/** Hele «Workere (hjerteslag)»-seksjonen (Drift-senteret). */
export function workerHeartbeatSection(overview: WorkerRegistryOverview, nowMs: number, nowIso: string, id = "worker_heartbeats"): ControlSection {
  const items = roleHeartbeatItems(overview, nowMs);
  const seen = overview.roles.filter((r) => r.freshest !== null && WORKER_EXPECTED_ROLES.includes(r.role)).length;
  return controlSection({
    id, title_no: "Workere (hjerteslag)", observed_at: nowIso, items,
    source: "worker_registry (migrasjon 300; ett hjerteslag per prosess og eier-tenant, tenant-RLS; helsen avledes ved lesing av alder mot prosessens eget intervall og lagres aldri)",
    summary_no: `${seen} av ${WORKER_EXPECTED_ROLES.length} forventede roller har hjerteslag. ${countsNo(items)}. Helse: i orden til 3 intervaller, degradert til 10, stale til 120, deretter borte. Et prosess-hjerteslag til databasen - ikke en ekstern sondering utenfra.`
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Tilgjengelighet (Oppetid)
// ---------------------------------------------------------------------------------------------------------------------

const availabilityStatus = (percent: number): ControlStatus => (percent < AVAILABILITY_FAIL_PERCENT ? "FAIL" : percent < AVAILABILITY_WARN_PERCENT ? "WARN" : "OK");

/** Tilgjengelighet per rolle: MÅLT (prosent, bøtter, metode, siden når) eller `IKKE målt` - aldri 100 % uten fullførte bøtter. */
export function availabilityItems(overview: WorkerRegistryOverview, nowMs: number): ControlItem[] {
  const byRole = new Map<string, WorkerAvailability>(overview.availability.map((a) => [a.role, a]));
  const roles = [...new Set<string>([...WORKER_EXPECTED_ROLES, ...overview.availability.map((a) => a.role)])];
  const ids = roleIds(roles);
  return roles.map((role, i): ControlItem => {
    const id = ids[i] ?? `rolle-${i + 1}`;
    const roleName = safeCategory(role) === "annet" ? id : role;
    const a = byRole.get(role) ?? null;
    const base = { id: `availability:${id}`, label: `Tilgjengelighet over tid: ${roleName} (siste døgn)` };
    if (a === null) {
      return controlItem({ ...base, status: "UNKNOWN", detail_no: `IKKE målt: ingen hjerteslag fra rollen «${roleName}» er registrert, så ingen prosent kan oppgis.`, facts: { role: roleName, measured: false } });
    }
    if (a.percent === null) {
      return controlItem({
        ...base, status: "UNKNOWN", observed_at: a.since,
        detail_no: `IKKE målt ennå: første hjerteslag ${relativeNo(a.since, nowMs)}; en prosent oppgis først når minst én hel 5-minuttersbøtte er fullført (aldri 100 % uten måling).`,
        facts: { role: roleName, measured: false, reason: a.reason, since: a.since }
      });
    }
    return controlItem({
      ...base, status: availabilityStatus(a.percent), observed_at: a.since,
      detail_no: `${percentNo(a.percent)} %: ${a.ok_buckets} av ${a.total_buckets} fullførte 5-minuttersbøtter siste ${windowNo(a.window_ms)} hadde minst ett hjerteslag (målt siden ${relativeNo(a.since, nowMs)} = eldste beholdte måling; målinger eldre enn ${Math.round(WORKER_MEASUREMENT_RETENTION_MS / 86_400_000)} døgn ryddes). Prosess-hjerteslag til databasen, ikke en ekstern sondering; opphold kortere enn 5 minutter oppdages ikke. Advarsel under ${AVAILABILITY_WARN_PERCENT} %, feil under ${AVAILABILITY_FAIL_PERCENT} %.`,
      facts: { role: roleName, measured: true, percent: a.percent, ok_buckets: a.ok_buckets, total_buckets: a.total_buckets, window_ms: a.window_ms, since: a.since, method: "heartbeat_buckets_5min" }
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Ledig disk (Kapasitet)
// ---------------------------------------------------------------------------------------------------------------------

function diskStatus(d: DiskReading, ageMs: number | null): { status: ControlStatus; freePercent: number | null; old: boolean } {
  const old = ageMs === null || ageMs > WORKER_DISK_MAX_AGE_MS;
  if (d.error !== undefined || d.free_bytes === null || d.total_bytes === null || d.total_bytes <= 0) return { status: "UNKNOWN", freePercent: null, old };
  const freePercent = (d.free_bytes / d.total_bytes) * 100;
  const base: ControlStatus = freePercent < DISK_FREE_FAIL_PERCENT ? "FAIL" : freePercent < DISK_FREE_WARN_PERCENT ? "WARN" : "OK";
  return { status: base === "OK" && old ? "WARN" : base, freePercent, old };
}

/**
 * Ledig diskplass slik prosessene selv målte den (siste rad per rolle): etikett, tall og målingens alder - aldri en sti. Tom liste når ingen prosess har sendt en diskmåling (kalleren beholder da det gamle
 * `IKKE målt`-elementet). En måling som feilet er `IKKE målt` med den lukkede feilkoden; en måling eldre enn 15 minutter er en advarsel (prosessen har sluttet å måle).
 */
export function diskItems(overview: WorkerRegistryOverview, nowMs: number): ControlItem[] {
  const ids = roleIds(overview.roles.map((r) => r.role));
  const items: ControlItem[] = [];
  let n = 0;
  overview.roles.forEach((s, i) => {
    const row = s.freshest;
    if (row === null) return;
    const roleId = ids[i] ?? `rolle-${i + 1}`;
    const roleName = safeCategory(s.role) === "annet" ? roleId : s.role;
    for (const d of row.disk) {
      n += 1;
      const labelId = safeRef(d.label, `disk-${n}`);
      const labelName = safeCategory(d.label) === "annet" ? labelId : d.label;
      const ageMs = Number.isNaN(Date.parse(d.measured_at)) ? null : Math.max(0, nowMs - Date.parse(d.measured_at));
      const st = diskStatus(d, ageMs);
      const base = { id: `disk:${roleId}:${labelId}`, label: `Ledig diskplass: ${labelName} (målt av ${roleName})`, observed_at: d.measured_at };
      if (d.error !== undefined || d.free_bytes === null || d.total_bytes === null || st.freePercent === null) {
        items.push(controlItem({
          ...base, status: "UNKNOWN",
          detail_no: `IKKE målt: målingen feilet (${d.error ?? "ugyldig verdi"}) ${relativeNo(d.measured_at, nowMs)}. Kontroller diskplassen på verten selv.`,
          facts: { role: roleName, label: labelName, measured: false, error: d.error ?? "invalid", measured_at: d.measured_at }
        }));
        continue;
      }
      items.push(controlItem({
        ...base, status: st.status,
        detail_no: `${bytesNo(d.free_bytes)} ledig av ${bytesNo(d.total_bytes)} (${percentNo(st.freePercent)} % ledig); målt ${relativeNo(d.measured_at, nowMs)} av ${roleName}-prosessen.${st.old ? ` Målingen er eldre enn ${Math.round(WORKER_DISK_MAX_AGE_MS / 60_000)} min: prosessen har sluttet å måle.` : ""} Advarsel under ${DISK_FREE_WARN_PERCENT} % ledig, feil under ${DISK_FREE_FAIL_PERCENT} %.`,
        facts: {
          role: roleName, label: labelName, measured: true, free_bytes: d.free_bytes, total_bytes: d.total_bytes, free_percent: Math.round(st.freePercent * 10) / 10,
          measured_at: d.measured_at, age_s: ageMs === null ? null : Math.round(ageMs / 1000), method: "statfs"
        }
      }));
    }
  });
  return items;
}

// ---------------------------------------------------------------------------------------------------------------------
// Tellere (Sikkerhet)
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Et teller-element. MÅLT: antallet siste døgn (fra målingen begynte) med metode; status er `OK` (en teller er ikke i seg selv et funn - forsvaret virker). `IKKE målt` når tenanten ikke har et eneste hjerteslag
 * (en null uten måling er ikke «0»).
 */
export function workerCounterItem(args: { id: string; label: string; kind: WorkerCounterKind; overview: WorkerRegistryOverview; nowMs: number; what: string }): ControlItem {
  const c = args.overview.counters.find((x) => x.kind === args.kind);
  if (c === undefined || c.reason !== "measured") {
    return controlItem({
      id: args.id, label: args.label, status: "UNKNOWN",
      detail_no: "IKKE målt: worker-registeret har ingen hjerteslag for denne tenanten ennå, så ingen telling finnes (et tall uten måling er ikke «0»).",
      facts: { measured: false, kind: args.kind }
    });
  }
  const byRole = Object.entries(c.by_role).sort(([a], [b]) => a.localeCompare(b)).slice(0, 8);
  return controlItem({
    id: args.id, label: args.label, status: "OK", observed_at: c.since,
    detail_no: `${c.total} ${args.what} siste ${windowNo(WORKER_MEASUREMENT_WINDOW_MS)} (målt siden ${relativeNo(c.since, args.nowMs)}); prosess-global, vist i primær-eiertenanten (andre eier-tenanter viser 0). Talt i prosessene som kjører registeret, flushet av hjerteslaget per time; en krasj mister de siste sekundene; ingen tall før målingen.`,
    facts: {
      measured: true, kind: args.kind, total: c.total, since: c.since, bucket_ms: WORKER_COUNTER_BUCKET_MS, window_ms: WORKER_MEASUREMENT_WINDOW_MS, method: "process_counter_flushed_by_heartbeat", scope: "process_global_primary_owner_tenant",
      ...Object.fromEntries(byRole.map(([role, value]) => [`by_role_${safeCategory(role) === "annet" ? "ukjent" : role}`, value]))
    }
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Små delte hjelpere
// ---------------------------------------------------------------------------------------------------------------------

/** Rolleoppsummeringen for én rolle; en rolle uten noe i oversikten er «ikke sett» (aldri null/«i orden»). Agent-senteret bruker `worker`-rollen. */
export function roleSummary(overview: WorkerRegistryOverview, role: string): WorkerRoleSummary {
  return overview.roles.find((r) => r.role === role)
    ?? { role, health: "missing", freshest: null, age_ms: null, instances: { ok: 0, degraded: 0, stale: 0, gone: 0, stopped: 0 }, lingering: [] };
}

/** Statusen en rolle-helse gir (delt med Agent-senteret). */
export const workerHealthStatus = (health: WorkerHealth | "missing"): ControlStatus => HEALTH_STATUS[health];
export const workerHealthNo = (health: WorkerHealth | "missing"): string => HEALTH_NO[health];
