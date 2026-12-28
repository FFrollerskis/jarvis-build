/**
 * OPS2b (A2): delte, RENE retensjonsregler. Trukket ut av `schedule.mjs` UTEN atferdsendring, slik at lokal retensjon og off-site-retensjon har NØYAKTIG samme vern og aldri kan drive fra hverandre.
 * Ingen filsystem, ingen nettverk, ingen klokke: alt kommer inn som argumenter. Ingen funksjon her sletter noe.
 */

/** Retensjon (review F7): de N nyeste settene beholdes ALLTID, og høyst så mange slettes per tikk. */
export const RETENTION_MIN_KEEP = 7;
export const RETENTION_MAX_PRUNE_PER_TICK = 3;
/** Et tikk-gap lengre enn dette (2 × intervall, minst 12 t) regnes som en tidsdiskontinuitet (NAS av, klokke hoppet): retensjonen holdes da i minst et døgn. */
const RETENTION_GAP_FACTOR = 2;
const RETENTION_GAP_MIN_MS = 12 * 3_600_000;
export const RETENTION_HOLD_MIN_MS = 24 * 3_600_000;
/** Klokkeavvik vi tåler (cron-jitter, NTP-justering) før noe regnes som «datert i fremtiden». */
export const FUTURE_SKEW_MS = 5 * 60_000;

const msOf = (value) => (typeof value === "string" ? Date.parse(value) : Number.NaN);

/** `jarvis-backup-20261009T020000Z` -> epoch-ms (UTC); null hvis navnet ikke er en ekte dato (siffer-mønsteret slipper f.eks. `99999999T999999Z` gjennom). */
export function setNameMs(name) {
  const m = /^jarvis-backup-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(String(name));
  if (m === null) return null;
  const [y, mo, d, h, mi, se] = m.slice(1).map(Number);
  const ms = Date.UTC(y, mo - 1, d, h, mi, se);
  const back = new Date(ms);
  // Date.UTC ruller over (måned 13, time 25): kun navn som overlever en rundtur er ekte tidspunkt.
  return Number.isFinite(ms) && back.getUTCFullYear() === y && back.getUTCMonth() === mo - 1 && back.getUTCDate() === d && back.getUTCHours() === h && back.getUTCMinutes() === mi && back.getUTCSeconds() === se ? ms : null;
}

/** true når tiden siden forrige tikk er så lang at alt plutselig ser «gammelt» ut (NAS av, eller klokken hoppet fremover). */
export function tickGapExceeded(lastTickAt, nowMs, intervalMs) {
  const previous = msOf(lastTickAt);
  const gapMs = Number.isFinite(previous) ? nowMs - previous : 0;
  return gapMs > Math.max(RETENTION_GAP_FACTOR * intervalMs, RETENTION_GAP_MIN_MS);
}

/** Hvor lenge retensjonen holdes etter en tidsdiskontinuitet eller en nullstilt status. */
export const retentionHoldMs = (intervalMs) => Math.max(intervalMs, RETENTION_HOLD_MIN_MS);

/**
 * Pausene: i hver av dem slettes ingenting. Rekkefølgen er en del av kontrakten. Muterer ikke `status`; kalleren bruker `cleared` til å nullstille `status_reset_at`.
 *  - `pipeline_stale`  ingen sletting mens kjeden er stille (gamle sett er det eneste vi har hvis backupene har sluttet å komme)
 *  - `status_unusable` (review runde 2, M4) statusfilen var borte/ubrukelig, så «siste verifiserte/off-site-bekreftede sett» og forrige tikk er glemt; pausen varer til et bevis er registrert på nytt.
 *                      Uten noen bevis-kilde (kun backup-rollen) varer den ett døgn (samme hold som etter et langt tikk-gap) og slippes deretter
 *  - `time_gap_hold`, `offsite_failing`, `verify_failing` (review F7: heller for mange sett enn for få - mens off-site eller restore-verifisering feiler er de lokale settene det eneste sikkerhetsnettet)
 * @param {{ retention: { status_reset_at: string | null, hold_until: string | null }, offsite: { state: string, last_set: string | null }, restore_verify: { state: string, last_success_set: string | null } }} status
 * @param {{ nowMs: number, newestMs: number | null, intervalMs: number, verifyEnabled: boolean, offsitePossible: boolean }} ctx `newestMs` = nyeste komplette LOKALE sett
 * @returns {{ reason: null | "pipeline_stale" | "status_unusable" | "time_gap_hold" | "offsite_failing" | "verify_failing", cleared: null | "proof_recorded" | "hold_elapsed_without_proof_source", proofPossible: boolean }}
 */
export function evaluateRetentionPause(status, { nowMs, newestMs, intervalMs, verifyEnabled, offsitePossible }) {
  const r = status.retention;
  const proofPossible = verifyEnabled || offsitePossible;
  if (newestMs === null || nowMs - newestMs > 2 * intervalMs) return { reason: "pipeline_stale", cleared: null, proofPossible };
  let cleared = null;
  if (r.status_reset_at !== null) {
    const proofRecorded = status.restore_verify.last_success_set !== null || status.offsite.last_set !== null;
    const holdOver = nowMs >= msOf(r.status_reset_at) + retentionHoldMs(intervalMs);
    if (!proofRecorded && !(!proofPossible && holdOver)) return { reason: "status_unusable", cleared: null, proofPossible };
    cleared = proofRecorded ? "proof_recorded" : "hold_elapsed_without_proof_source";
  }
  if (r.hold_until !== null && nowMs < msOf(r.hold_until)) return { reason: "time_gap_hold", cleared, proofPossible };
  if (status.offsite.state === "failed") return { reason: "offsite_failing", cleared, proofPossible };
  if (status.restore_verify.state === "failed") return { reason: "verify_failing", cleared, proofPossible };
  return { reason: null, cleared, proofPossible };
}
