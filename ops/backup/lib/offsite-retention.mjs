import { headProblem, localFacts, readCatalog, restorePoints } from "./catalog.mjs";
import { ConfigError, envInt, envString } from "./env.mjs";
import { FUTURE_SKEW_MS, RETENTION_MAX_PRUNE_PER_TICK, evaluateRetentionPause, setNameMs, tickGapExceeded } from "./retention.mjs";

/**
 * OPS2b A2: oppbevaring av off-site-settene (fjernsletting). AV til eieren setter `JARVIS_BACKUP_OFFSITE_RETAIN_DAYS`, og `plan` (sletter ingenting) er standard - `apply` må velges.
 * Samme vern som lokal retensjon (`retention.mjs`, delt) pluss: fjernlisten er UBETRODD (kun ekte, daterte settnavn teller, alderen leses fra NAVNET), de N nyeste beholdes alltid, verken siste
 * off-site-bekreftede/verifiserte sett eller siste kjente gode (LKG) slettes, høyst `RETENTION_MAX_PRUNE_PER_TICK` per kjøring (eldste først), og KUN etter at det nyeste fjernsettet er
 * verifisert mot det lokale manifestet i SAMME kjøring. Enhver feil gir en tilstand med lukket kode (egen seksjon `offsite_retention`) og ingen sletting.
 */
export const OFFSITE_RETENTION_MIN_KEEP = 2;
export const OFFSITE_RETENTION_DEFAULT_KEEP = 7;
const DAY_MS = 86_400_000;

/** @returns {null | { retainDays: number, keepNewest: number, mode: "plan" | "apply" }} null = ikke satt opp. Kaster `ConfigError` ved ugyldig verdi. */
export function parseOffsiteRetention(env) {
  if (envString(env, "JARVIS_BACKUP_OFFSITE_RETAIN_DAYS") === undefined) return null;
  const mode = envString(env, "JARVIS_BACKUP_OFFSITE_PRUNE") ?? "plan";
  if (mode !== "plan" && mode !== "apply") throw new ConfigError("JARVIS_BACKUP_OFFSITE_PRUNE: forventet plan eller apply");
  return {
    retainDays: envInt(env, "JARVIS_BACKUP_OFFSITE_RETAIN_DAYS", 1, { min: 1, max: 3650 }),
    keepNewest: envInt(env, "JARVIS_BACKUP_OFFSITE_KEEP_NEWEST", OFFSITE_RETENTION_DEFAULT_KEEP, { min: OFFSITE_RETENTION_MIN_KEEP, max: 1000 }),
    mode
  };
}

/** Fjernnavn som er EKTE, daterte settnavn og ikke ligger i fremtiden (plantet/klokkeavvik), eldste først. */
function datedNames(names, nowMs) {
  return [...new Set(names)]
    .map((name) => ({ name, ms: setNameMs(name) }))
    .filter((s) => s.ms !== null && s.ms <= nowMs + FUTURE_SKEW_MS)
    .sort((a, b) => a.ms - b.ms);
}

/** REN: hvilke fjernsett kan slettes? Eldste først; `maxPerRun` er taket. Sletter ingenting selv. */
export function offsiteSetsToPrune({ names, retainDays, keepNewest, nowMs, protect = [], maxPerRun = RETENTION_MAX_PRUNE_PER_TICK }) {
  const dated = datedNames(names, nowMs);
  const older = dated.slice(0, Math.max(0, dated.length - Math.max(OFFSITE_RETENTION_MIN_KEEP, keepNewest)));
  const kept = new Set(protect);
  return older.filter((s) => nowMs - s.ms > retainDays * DAY_MS && !kept.has(s.name)).slice(0, maxPerRun).map((s) => s.name);
}

/** Etterfyllingen må ikke sende tilbake det retensjonen nettopp slettet: et lokalt sett eldre enn off-site-vinduet (og ikke blant de N nyeste) etterfylles ikke. */
export function offsiteBackfillFilter(sets, { retainDays, keepNewest, nowMs }) {
  const newest = new Set(sets.slice(-Math.max(OFFSITE_RETENTION_MIN_KEEP, keepNewest)).map((s) => s.name));
  return (set) => newest.has(set.name) || nowMs - setNameMs(set.name) <= retainDays * DAY_MS;
}

/** Navnene katalogen verner (siste kjente gode lokalt og off-site). null = katalogen finnes (eller skulle finnes) men kan ikke stoles på: da slettes ingenting. */
export function catalogProtection({ catalogFile, head, outDir, localSets }) {
  const read = readCatalog(catalogFile);
  if (!read.exists) return head === undefined || head === null ? [] : null;
  if (read.problems.length > 0 || headProblem(read.entries, head) !== null) return null;
  const points = restorePoints(read.entries, { local: localFacts(outDir, read.entries.map((e) => e.set), localSets) });
  return points.filter((p) => p.last_known_good || p.lkg_offsite).map((p) => p.set);
}

/**
 * Ett kjør. `retention.mode` er "plan" (sletter ALDRI) eller "apply". Kaster ikke for forventede feil: de blir `state` + lukket `code`. Rekkefølgen er kontrakten: pausene (uten nettverk) ->
 * listing -> kandidater -> (apply) verifisering av det nyeste fjernsettet mot det lokale manifestet -> sletting, eldste først, høyst taket.
 * @returns {Promise<null | { state: string, code: string | null, candidates: number, selected: string[], removed: string[] }>} null = `network: false` og ingen pause
 */
export async function runOffsiteRetention({
  retention, sink, status, statusUsable, localSets, catalogFile, outDir, intervalMs, now, prepare, network = true,
  onRemoved = () => undefined, abandoned = () => false, log = () => undefined
}) {
  const nowMs = now().getTime();
  const outcome = (state, code, extra = {}) => ({ state, code, candidates: 0, selected: [], removed: [], ...extra });
  // 1. Pausene: samme regler som lokal retensjon, pluss ubrukelig status og tidsgap (for en eksplisitt kjøring har intet tikk satt holdet). Ingen av dem rører nettverket.
  if (!statusUsable) return outcome("paused", "status_unusable");
  if (tickGapExceeded(status.last_tick_at, nowMs, intervalMs)) return outcome("paused", "time_gap_hold");
  const verdict = evaluateRetentionPause(status, { nowMs, newestMs: localSets.at(-1)?.createdMs ?? null, intervalMs, offsitePossible: true }); // off-site ER en beviskilde her
  if (verdict.reason !== null) return outcome("paused", verdict.reason);
  const kept = catalogProtection({ catalogFile, head: status.catalog_head, outDir, localSets });
  if (kept === null) return outcome("paused", "catalog_broken");
  if (!network) return null;
  // 2. Listing (ubetrodd) og kandidater.
  let remote;
  try {
    remote = await sink.list();
  } catch (err) {
    log("warn", "offsite_retention_list_failed", { code: err?.code ?? "offsite_failed" });
    return outcome("failed", "offsite_retention_list_failed");
  }
  const protect = [status.offsite.last_set, status.restore_verify.last_success_set, ...kept];
  const eligible = offsiteSetsToPrune({ names: remote, retainDays: retention.retainDays, keepNewest: retention.keepNewest, nowMs, protect, maxPerRun: Number.POSITIVE_INFINITY });
  const found = { candidates: eligible.length, selected: eligible.slice(0, RETENTION_MAX_PRUNE_PER_TICK) };
  if (retention.mode !== "apply") return outcome("planned", null, found);
  if (typeof sink.remove !== "function") return outcome("unsupported", "offsite_retention_unsupported_adapter", found);
  if (found.selected.length === 0) return outcome("ok", null, found);
  // 3. KUN etter at det nyeste fjernsettet er verifisert mot det lokale manifestet i SAMME kjøring (pausen `pipeline_stale` sikrer at det finnes et lokalt sett).
  const newestLocal = localSets.at(-1);
  if (datedNames(remote, nowMs).at(-1)?.name !== newestLocal.name) return outcome("paused", "newest_remote_unverifiable", found);
  try {
    await sink.verify(await prepare(newestLocal.dir));
  } catch (err) {
    log("warn", "offsite_retention_verify_failed", { set: newestLocal.name, code: err?.code ?? "offsite_failed" });
    return outcome("failed", "offsite_retention_verify_failed", found);
  }
  // 4. Sletting, eldste først. En feil stopper resten.
  const removed = [];
  for (const name of found.selected) {
    if (abandoned()) break;
    try {
      if ((await sink.remove(name)).removed) removed.push(name);
    } catch (err) {
      log("warn", "offsite_retention_remove_failed", { set: name, code: err?.code ?? "offsite_failed" });
      return outcome("failed", "offsite_retention_remove_failed", { ...found, removed });
    }
    onRemoved(name);
  }
  return outcome("ok", null, { ...found, removed });
}

/** Statusseksjonen (kun tall, koder og tidspunkt). `last_pruned_at` beholdes til neste faktiske sletting. */
export function offsiteRetentionSection(previous, outcome, { mode, at }) {
  return {
    state: outcome.state, code: outcome.code, mode, last_run_at: at, candidates: outcome.candidates, removed: outcome.removed.length,
    last_pruned_at: outcome.removed.length > 0 ? at : previous?.last_pruned_at ?? null
  };
}
