import { headProblem, localFacts, readCatalog, recordedOffsiteFiles, restorePoints } from "./catalog.mjs";
import { ConfigError, envInt, envString } from "./env.mjs";
import { FUTURE_SKEW_MS, RETENTION_MAX_PRUNE_PER_TICK, evaluateRetentionPause, setNameMs, tickGapExceeded } from "./retention.mjs";

/**
 * OPS2b A2: oppbevaring av off-site-settene (fjernsletting). AV til eieren setter `JARVIS_BACKUP_OFFSITE_RETAIN_DAYS`, og `plan` (sletter ingenting) er standard - `apply` må velges.
 * Samme vern som lokal retensjon (`retention.mjs`, delt) pluss: fjernlisten er UBETRODD (kun ekte, daterte settnavn teller, alderen leses fra NAVNET). Et navn er ikke en kopi (en avbrutt
 * opplasting ser lik ut): et sett slettes KUN når minst `keepNewest` BEKREFTET komplette sett (SHA-256, i samme kjøring) er NYERE enn det. Verken siste off-site-bekreftede/verifiserte sett
 * eller siste kjente gode (LKG) slettes, høyst `RETENTION_MAX_PRUNE_PER_TICK` per kjøring (eldste først), og bare etter at det nyeste fjernsettet er verifisert mot det lokale manifestet.
 * Enhver feil gir en tilstand med lukket kode (egen seksjon `offsite_retention`) og ingen sletting.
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

/**
 * REN: hvilke fjernsett kan slettes? Bare de som er STRENGT ELDRE enn det `keepNewest`-nyeste settet i `confirmed` (bekreftet komplette), eldre enn vinduet og ikke vernet - færre
 * bekreftede enn det betyr ingenting. Eldste først; `maxPerRun` er taket. Sletter ingenting selv.
 */
export function offsiteSetsToPrune({ names, retainDays, keepNewest, nowMs, confirmed = new Set(), protect = [], maxPerRun = RETENTION_MAX_PRUNE_PER_TICK }) {
  const dated = datedNames(names, nowMs);
  const sure = dated.filter((s) => confirmed.has(s.name));
  const need = Math.max(OFFSITE_RETENTION_MIN_KEEP, keepNewest);
  if (sure.length < need) return [];
  const boundary = sure.at(-need).ms;
  const kept = new Set(protect);
  return dated.filter((s) => s.ms < boundary && nowMs - s.ms > retainDays * DAY_MS && !kept.has(s.name)).slice(0, maxPerRun).map((s) => s.name);
}

/** Etterfyllingen må ikke sende tilbake det retensjonen nettopp slettet: et lokalt sett eldre enn off-site-vinduet (og ikke blant de N nyeste) etterfylles ikke. */
export function offsiteBackfillFilter(sets, { retainDays, keepNewest, nowMs }) {
  const newest = new Set(sets.slice(-Math.max(OFFSITE_RETENTION_MIN_KEEP, keepNewest)).map((s) => s.name));
  return (set) => newest.has(set.name) || nowMs - setNameMs(set.name) <= retainDays * DAY_MS;
}

/**
 * Det katalogen verner (siste kjente gode lokalt og off-site) og filsummene settene ble sendt med. null = katalogen finnes (eller skulle finnes) men kan ikke stoles på: da slettes
 * ingenting. Vernet bruker det katalogen har ført (heller verne for mye); om settet faktisk ligger i målet, avgjøres ved verifiseringen.
 */
export function catalogEvidence({ catalogFile, head, outDir, localSets }) {
  const read = readCatalog(catalogFile);
  if (!read.exists) return head === undefined || head === null ? { protect: [], protectSeen: () => [], recorded: new Map() } : null;
  if (read.problems.length > 0 || headProblem(read.entries, head) !== null) return null;
  const local = localFacts(outDir, read.entries.map((e) => e.set), localSets);
  const marked = (offsite) => restorePoints(read.entries, { local, offsite }).filter((p) => p.last_known_good || p.lkg_offsite).map((p) => p.set);
  // Vernet er UNIONEN av det katalogen har ført og det målet faktisk viser (`protectSeen`): mangler den ført nyeste gode i målet, vernes den nyeste som FINNES der.
  return { protect: marked("recorded"), protectSeen: (names) => marked(new Set(names)), recorded: recordedOffsiteFiles(read.entries) };
}

/**
 * De nyeste BEKREFTET komplette fjernsettene, nyeste først til `need`. Et lokalt komplett sett verifiseres mot det lokale manifestet NÅ; et sett uten lokal kopi mot filsummene katalogen
 * fikk da det ble sendt. Bare SHA-256 teller (`size_only`/`checksum_dry_run` bekrefter aldri, og da stoppes søket); enhver feil gir «ikke bekreftet».
 */
async function confirmNewest({ names, need, known, localByName, recorded, sink, prepare, abandoned, log }) {
  const confirmed = new Set();
  for (let i = names.length - 1; i >= 0 && confirmed.size < need && !abandoned(); i -= 1) {
    const name = names[i];
    const local = localByName.get(name);
    const sent = recorded.get(name);
    if (known.has(name)) confirmed.add(name);
    else if (local !== undefined || sent !== undefined) {
      try {
        const { verification } = await sink.verify(local === undefined ? sent : await prepare(local.dir));
        if (verification !== "sha256") break;
        confirmed.add(name);
      } catch (err) {
        log("warn", "offsite_retention_unconfirmed_set", { set: name, code: err?.code ?? "offsite_failed" });
      }
    }
  }
  return confirmed;
}

/**
 * Ett kjør. `retention.mode` er "plan" (sletter ALDRI) eller "apply". Kaster ikke for forventede feil: de blir `state` + lukket `code`. Rekkefølgen er kontrakten: pausene (uten nettverk) ->
 * listing -> kandidater etter navn -> verifisering av det nyeste fjernsettet -> de KEEP_NEWEST bekreftede -> (apply) sletting, eldste først, høyst taket. `plan` viser HELE listen.
 * `verified` = sett som alt er verifisert med SHA-256 i dette tikket (sendt eller kontrollert av off-site-steget).
 * @returns {Promise<null | { state: string, code: string | null, candidates: number, selected: string[], removed: string[] }>} null = `network: false` og ingen pause
 */
export async function runOffsiteRetention({
  retention, sink, status, statusUsable, localSets, catalogFile, outDir, intervalMs, now, prepare, network = true, verified = new Set(),
  onListed = () => undefined, onRemoved = () => undefined, abandoned = () => false, log = () => undefined
}) {
  const nowMs = now().getTime();
  const outcome = (state, code, extra = {}) => ({ state, code, candidates: 0, selected: [], removed: [], ...extra });
  // 1. Pausene: samme regler som lokal retensjon, pluss ubrukelig status og tidsgap (for en eksplisitt kjøring har intet tikk satt holdet). Ingen av dem rører nettverket.
  if (!statusUsable) return outcome("paused", "status_unusable");
  if (tickGapExceeded(status.last_tick_at, nowMs, intervalMs)) return outcome("paused", "time_gap_hold");
  const verdict = evaluateRetentionPause(status, { nowMs, newestMs: localSets.at(-1)?.createdMs ?? null, intervalMs, offsitePossible: true }); // off-site ER en beviskilde her
  if (verdict.reason !== null) return outcome("paused", verdict.reason);
  const evidence = catalogEvidence({ catalogFile, head: status.catalog_head, outDir, localSets });
  if (evidence === null) return outcome("paused", "catalog_broken");
  if (!network) return null;
  // 2. Listing (ubetrodd) og kandidater etter NAVN: en overmengde, for bekreftelsen i steg 4 kan bare snevre inn.
  let remote;
  try {
    remote = await sink.list();
  } catch (err) {
    log("warn", "offsite_retention_list_failed", { code: err?.code ?? "offsite_failed" });
    return outcome("failed", "offsite_retention_list_failed");
  }
  onListed(remote);
  const protect = [status.offsite.last_set, status.restore_verify.last_success_set, ...evidence.protect, ...evidence.protectSeen(remote)];
  const select = (confirmed) => offsiteSetsToPrune({ names: remote, confirmed, retainDays: retention.retainDays, keepNewest: retention.keepNewest, nowMs, protect, maxPerRun: Number.POSITIVE_INFINITY });
  const byName = select(new Set(remote));
  const apply = retention.mode === "apply";
  if (apply && typeof sink.remove !== "function") return outcome("unsupported", "offsite_retention_unsupported_adapter", { candidates: byName.length });
  if (byName.length === 0) return outcome(apply ? "ok" : "planned", null);
  // 3. Det nyeste fjernsettet må være det nyeste lokale og verifisere NÅ (pausen `pipeline_stale` sikrer at det finnes et lokalt sett).
  const newestLocal = localSets.at(-1);
  const names = datedNames(remote, nowMs).map((s) => s.name);
  if (names.at(-1) !== newestLocal.name) return outcome("paused", "newest_remote_unverifiable", { candidates: byName.length });
  const known = new Set(verified);
  if (!known.has(newestLocal.name)) {
    try {
      const { verification } = await sink.verify(await prepare(newestLocal.dir));
      if (verification !== "sha256") return outcome("paused", "too_few_confirmed_sets", { candidates: byName.length });
      known.add(newestLocal.name);
    } catch (err) {
      log("warn", "offsite_retention_verify_failed", { set: newestLocal.name, code: err?.code ?? "offsite_failed" });
      return outcome("failed", "offsite_retention_verify_failed", { candidates: byName.length });
    }
  }
  // 4. De KEEP_NEWEST nyeste bekreftede bestemmer grensen.
  const need = Math.max(OFFSITE_RETENTION_MIN_KEEP, retention.keepNewest);
  const confirmed = await confirmNewest({ names, need, known, localByName: new Map(localSets.map((s) => [s.name, s])), recorded: evidence.recorded, sink, prepare, abandoned, log });
  if (confirmed.size < need) return outcome("paused", "too_few_confirmed_sets", { candidates: byName.length });
  const eligible = select(confirmed);
  if (!apply) return outcome("planned", null, { candidates: eligible.length, selected: eligible });
  // 5. Sletting, eldste først. En feil stopper resten.
  const found = { candidates: eligible.length, selected: eligible.slice(0, RETENTION_MAX_PRUNE_PER_TICK) };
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
