import { z } from "zod";
import type { ExpertRisk } from "./pack-schema.ts";
import { assertValidNow, deepFreeze, isoToMs } from "./primitives.ts";

/**
 * WP-EX0c (K12, X45/X46, D-EX-14, plan kap. 16): freshness-TILSTANDSMASKIN og bruks-policy. Dette er KUN tilstand og policy (rene funksjoner) - IKKE en monitor: selve overvaakingen eies av
 * EV-10/EV-19 (D-EX-01: EX legger til tilstand/policy, ikke en andre monitor). Ukjent freshness er en foerstebehandlet, degradert tilstand - aldri det samme som fersk.
 *
 *   fresh           innenfor policyvinduet; normal bruk (underlagt risiko/scope).
 *   stale           vinduet er overskredet (eller en kilde er endret): synlig advarsel, svekket konfidens, refresh-kandidat.
 *   unknown         freshness er ikke verifisert: degradert, IKKE likestilt med fersk.
 *   monitor_failed  monitor/sjekk feilet: synlig degradert tilstand + hendelsessignal.
 *   recalled        versjonen er deaktivert: ingen ruting/bruk (kun revisjon/forensikk). Terminal.
 *
 * Alle porter her er LUKKEDE mot ugyldig input (fiks-runde 1, B-M3): ugyldig `now` kaster `RangeError("invalid_now")`, et snapshot som ikke har riktig form (manglende/feil `recalled`, `window_days`
 * utenfor 1..3650 ...) er `unknown` (aldri «ikke recalled»/fersk), en ukjent hendelse/tilstand er en ugyldig overgang/blokkert, og en ukjent risikoklasse behandles som hoeyeste risiko.
 */
export const FRESHNESS_STATES = Object.freeze(["fresh", "stale", "unknown", "monitor_failed", "recalled"] as const);
export type FreshnessState = (typeof FRESHNESS_STATES)[number];

export const FRESHNESS_EVENTS = Object.freeze(["verified", "window_exceeded", "source_changed", "monitor_failed", "monitor_recovered", "recall"] as const);
export type FreshnessEvent = (typeof FRESHNESS_EVENTS)[number];

/**
 * Overgangstabellen (tilstand x hendelse). `null` = ugyldig overgang. Begrunnelser:
 *  - `verified` er den ENESTE veien til fresh (ogsaa fra monitor_failed: en vellykket verifisering gjenoppretter freshness),
 *  - `monitor_recovered` gjenoppretter IKKE freshness: fra monitor_failed gaar vi til `unknown` (freshness maa verifiseres paa nytt - D-EX-14), ellers er hendelsen uten virkning,
 *  - `window_exceeded`/`source_changed` fjerner aldri et monitor_failed-signal (hendelsen maa forbli synlig), og endrer ikke `unknown` med mindre en kilde er endret (da stale),
 *  - `recalled` er terminal: ingenting annet enn en idempotent ny `recall` er gyldig (en korrigert versjon er en NY versjon).
 * Tabellen er dypt frosset (en importoer kan ikke gjenopplive en recalled versjon ved aa endre den).
 */
export const FRESHNESS_TRANSITIONS: Readonly<Record<FreshnessState, Readonly<Record<FreshnessEvent, FreshnessState | null>>>> = deepFreeze({
  fresh: { verified: "fresh", window_exceeded: "stale", source_changed: "stale", monitor_failed: "monitor_failed", monitor_recovered: "fresh", recall: "recalled" },
  stale: { verified: "fresh", window_exceeded: "stale", source_changed: "stale", monitor_failed: "monitor_failed", monitor_recovered: "stale", recall: "recalled" },
  unknown: { verified: "fresh", window_exceeded: "unknown", source_changed: "stale", monitor_failed: "monitor_failed", monitor_recovered: "unknown", recall: "recalled" },
  monitor_failed: { verified: "fresh", window_exceeded: "monitor_failed", source_changed: "monitor_failed", monitor_failed: "monitor_failed", monitor_recovered: "unknown", recall: "recalled" },
  recalled: { verified: null, window_exceeded: null, source_changed: null, monitor_failed: null, monitor_recovered: null, recall: "recalled" }
} as const);

/** Startstate for en nyregistrert versjon: freshness er IKKE verifisert foer EV-10 har bekreftet den (aldri «fersk» ved opprettelse). */
export const INITIAL_FRESHNESS_STATE: FreshnessState = "unknown";

export type TransitionResult = { ok: true; state: FreshnessState } | { ok: false; code: "invalid_transition"; from: FreshnessState; event: FreshnessEvent };

const isFreshnessState = (value: unknown): value is FreshnessState => typeof value === "string" && Object.hasOwn(FRESHNESS_TRANSITIONS, value);

/**
 * Overgang for en hendelse. En ukjent tilstand eller hendelse (ogsaa prototypenavn som `constructor`/`toString`, som en vanlig oppslagstabell ville svart paa) er en UGYLDIG overgang
 * (`ok: false`): aldri en vellykket overgang til «noe», og aldri en vei ut av den terminale `recalled`.
 */
export function transitionFreshness(state: FreshnessState, event: FreshnessEvent): TransitionResult {
  if (!isFreshnessState(state)) return { ok: false, code: "invalid_transition", from: state, event };
  const row = FRESHNESS_TRANSITIONS[state];
  if (typeof event !== "string" || !Object.hasOwn(row, event)) return { ok: false, code: "invalid_transition", from: state, event };
  const next = row[event];
  return next === null ? { ok: false, code: "invalid_transition", from: state, event } : { ok: true, state: next };
}

/** Observert tilstandsgrunnlag for en versjon (det registeret/EV-10 vet). */
export interface FreshnessSnapshot {
  recalled: boolean;
  /** Siste vellykkede verifisering (ISO dato-tid), eller null (aldri verifisert). */
  last_verified_at: string | null;
  /** Domenets policyvindu i dager (fra pakkens manifest). 1..3650: en ubegrenset verdi ville gjort enhver gammel verifisering «fersk». */
  window_days: number;
  /** Siste monitorkjoering feilet / avhengigheten var utilgjengelig. */
  monitor_failed: boolean;
  /** En kilde er endret siden siste verifisering (kandidatpatch finnes). */
  source_changed_since_verified: boolean;
}

/** Storste gyldige freshness-vindu (dager); samme tak som pakkens `freshness_window_days`. */
export const MAX_FRESHNESS_WINDOW_DAYS = 3650;

/**
 * Runtime-skjema for et snapshot (alle felt paakrevd, ingen ukjente). `last_verified_at` er bevisst en vilkaarlig tekst: en ugyldig/framtidsdatert dato er tilstanden `unknown`
 * (K12), ikke en avvist rad. Manglende `recalled` betyr IKKE «ikke recalled»: snapshotet er da ugyldig og tolkes som `unknown`.
 */
export const FreshnessSnapshotSchema = z
  .object({
    recalled: z.boolean(),
    last_verified_at: z.string().max(64).nullable(),
    window_days: z.number().min(1).max(MAX_FRESHNESS_WINDOW_DAYS),
    monitor_failed: z.boolean(),
    source_changed_since_verified: z.boolean()
  })
  .strict();

const DAY_MS = 86_400_000;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Utleder tilstanden fra et grunnlag og `now` (ingen klokke). Fail-closed: manglende, ugyldig eller FRAM-I-TID-datert verifisering er `unknown` (en dato vi ikke kan stole paa beviser ikke at innholdet er fersk),
 * og det samme gjelder et snapshot med feil form (manglende `recalled`, `window_days` utenfor 1..3650 ...). Et ugyldig snapshot som SELV sier `monitor_failed` beholder det signalet, og et ugyldig snapshot der `recalled`
 * er til stede og ikke strengt `false` (`true`, men ogsaa `"true"`, `1`, `{}`) er `recalled`.
 * Rekkefoelge: recalled > monitor_failed > unknown > stale (endret kilde, vindu overskredet) > fresh. Vinduet er inklusivt: nøyaktig `window_days` etter verifisering er fortsatt fersk.
 * Ugyldig `now` kaster `RangeError("invalid_now")` (NaN er false i hver sammenligning og ville gjort en ti aar gammel verifisering «fersk»).
 */
export function evaluateFreshness(snapshot: FreshnessSnapshot, now: Date): FreshnessState {
  const nowMs = assertValidNow(now);
  const parsed = FreshnessSnapshotSchema.safeParse(snapshot);
  if (!parsed.success) {
    const raw: unknown = snapshot;
    // `recalled` til stede og IKKE strengt `false` er `recalled` (F-B2): `"true"`, `1`, `{}` og `null` er signaler vi ikke kan tolke, og et tilbakekalt innhold regnes aldri som bare «ukjent».
    // Manglende (eller `undefined`) `recalled` er fortsatt `unknown`.
    if (isRecord(raw) && raw["recalled"] !== undefined && raw["recalled"] !== false) return "recalled";
    if (isRecord(raw) && raw["monitor_failed"] === true) return "monitor_failed";
    return "unknown";
  }
  const s = parsed.data;
  if (s.recalled) return "recalled";
  if (s.monitor_failed) return "monitor_failed";
  if (s.last_verified_at === null) return "unknown";
  const verified = isoToMs(s.last_verified_at);
  if (verified === null || verified > nowMs) return "unknown";
  if (s.source_changed_since_verified) return "stale";
  return nowMs - verified > s.window_days * DAY_MS ? "stale" : "fresh";
}

/** Konfidens-multiplikator per tilstand (metrikk-utledet konfidens ganges med denne; aldri modellens selvtillit). `fresh` = 1; alt annet er < 1; `recalled` = 0. */
export const CONFIDENCE_MULTIPLIER: Readonly<Record<FreshnessState, number>> = deepFreeze({ fresh: 1, stale: 0.75, unknown: 0.5, monitor_failed: 0.5, recalled: 0 });

export type FreshnessWarning = "stale" | "unknown" | "monitor_failed";
export type FreshnessBlockReason = "recalled" | "high_risk_not_fresh" | "invalid_state";

export interface FreshnessUsePolicy {
  /**
   * Er versjonen IKKE blokkert av freshness for denne risikoen? Dette er aldri en tillatelse: scope, rettigheter og verktoytillatelser avgjoeres av MC/Policy Gateway hver gang. (Feltet het
   * `allowed` frem til fiks-runde 1 (B-L7) og kunne misleses som en tillatelse; det heter `not_blocked`.)
   */
  not_blocked: boolean;
  /** Brukes med svekket konfidens (maa vises synlig). */
  degraded: boolean;
  confidence_multiplier: number;
  /** Advarselen som SKAL vises sammen med innholdet (alltid satt naar `degraded`). */
  visible_warning: FreshnessWarning | null;
  /** Gir en hendelse til incident-produsenten (monitor feilet). */
  incident_signal: boolean;
  /** Boer staa i koeen for refresh. */
  refresh_candidate: boolean;
  block_reason: FreshnessBlockReason | null;
}

/**
 * D-EX-14: stale/unknown/monitor_failed er svekket konfidens (synlig); HOEYRISIKO feiler lukket. Lavere risiko fortsetter kun med synlig svekket konfidens og dato/freshness-status.
 * `recalled` er blokkert for alle risikoklasser. En ukjent tilstand er blokkert (`invalid_state`), og en ukjent risikoklasse behandles som `high` (aldri som lav).
 */
export function freshnessUsePolicy(state: FreshnessState, risk: ExpertRisk): FreshnessUsePolicy {
  if (!isFreshnessState(state)) return { not_blocked: false, degraded: false, confidence_multiplier: 0, visible_warning: null, incident_signal: false, refresh_candidate: false, block_reason: "invalid_state" };
  if (state === "recalled") return { not_blocked: false, degraded: false, confidence_multiplier: 0, visible_warning: null, incident_signal: false, refresh_candidate: false, block_reason: "recalled" };
  if (state === "fresh") return { not_blocked: true, degraded: false, confidence_multiplier: 1, visible_warning: null, incident_signal: false, refresh_candidate: false, block_reason: null };
  const blocked = risk !== "low" && risk !== "medium";
  return {
    not_blocked: !blocked,
    degraded: !blocked,
    confidence_multiplier: blocked ? 0 : CONFIDENCE_MULTIPLIER[state],
    visible_warning: state,
    incident_signal: state === "monitor_failed",
    refresh_candidate: true,
    block_reason: blocked ? "high_risk_not_fresh" : null
  };
}

export interface FreshnessAssessment {
  state: FreshnessState;
  last_verified_at: string | null;
  /** Hele dager siden verifisering (avrundet ned), eller null naar den er ukjent/ugyldig/i fremtiden. */
  age_days: number | null;
  window_days: number;
  policy: FreshnessUsePolicy;
}

/** Tilstand + policy + datoen som skal vises (for synlig degradert konfidens). Et snapshot med feil form gir `unknown` med `window_days: 0` og ingen verifiseringsdato. */
export function assessFreshness(snapshot: FreshnessSnapshot, now: Date, risk: ExpertRisk): FreshnessAssessment {
  const nowMs = assertValidNow(now);
  const state = evaluateFreshness(snapshot, now);
  const parsed = FreshnessSnapshotSchema.safeParse(snapshot);
  if (!parsed.success) return { state, last_verified_at: null, age_days: null, window_days: 0, policy: freshnessUsePolicy(state, risk) };
  const s = parsed.data;
  const verified = s.last_verified_at === null ? null : isoToMs(s.last_verified_at);
  const age = verified === null || verified > nowMs ? null : Math.floor((nowMs - verified) / DAY_MS);
  return { state, last_verified_at: s.last_verified_at, age_days: age, window_days: s.window_days, policy: freshnessUsePolicy(state, risk) };
}
