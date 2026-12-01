import type { ExpertRisk } from "./pack-schema.ts";
import { isoToMs } from "./primitives.ts";

/**
 * WP-EX0c (K12, X45/X46, D-EX-14, plan kap. 16): freshness-TILSTANDSMASKIN og bruks-policy. Dette er KUN tilstand og policy (rene funksjoner) - IKKE en monitor: selve overvaakingen eies av
 * EV-10/EV-19 (D-EX-01: EX legger til tilstand/policy, ikke en andre monitor). Ukjent freshness er en foerstebehandlet, degradert tilstand - aldri det samme som fersk.
 *
 *   fresh           innenfor policyvinduet; normal bruk (underlagt risiko/scope).
 *   stale           vinduet er overskredet (eller en kilde er endret): synlig advarsel, svekket konfidens, refresh-kandidat.
 *   unknown         freshness er ikke verifisert: degradert, IKKE likestilt med fersk.
 *   monitor_failed  monitor/sjekk feilet: synlig degradert tilstand + hendelsessignal.
 *   recalled        versjonen er deaktivert: ingen ruting/bruk (kun revisjon/forensikk). Terminal.
 */
export const FRESHNESS_STATES = ["fresh", "stale", "unknown", "monitor_failed", "recalled"] as const;
export type FreshnessState = (typeof FRESHNESS_STATES)[number];

export const FRESHNESS_EVENTS = ["verified", "window_exceeded", "source_changed", "monitor_failed", "monitor_recovered", "recall"] as const;
export type FreshnessEvent = (typeof FRESHNESS_EVENTS)[number];

/**
 * Overgangstabellen (tilstand x hendelse). `null` = ugyldig overgang. Begrunnelser:
 *  - `verified` er den ENESTE veien til fresh (ogsaa fra monitor_failed: en vellykket verifisering gjenoppretter freshness),
 *  - `monitor_recovered` gjenoppretter IKKE freshness: fra monitor_failed gaar vi til `unknown` (freshness maa verifiseres paa nytt - D-EX-14), ellers er hendelsen uten virkning,
 *  - `window_exceeded`/`source_changed` fjerner aldri et monitor_failed-signal (hendelsen maa forbli synlig), og endrer ikke `unknown` med mindre en kilde er endret (da stale),
 *  - `recalled` er terminal: ingenting annet enn en idempotent ny `recall` er gyldig (en korrigert versjon er en NY versjon).
 */
export const FRESHNESS_TRANSITIONS: Readonly<Record<FreshnessState, Readonly<Record<FreshnessEvent, FreshnessState | null>>>> = {
  fresh: { verified: "fresh", window_exceeded: "stale", source_changed: "stale", monitor_failed: "monitor_failed", monitor_recovered: "fresh", recall: "recalled" },
  stale: { verified: "fresh", window_exceeded: "stale", source_changed: "stale", monitor_failed: "monitor_failed", monitor_recovered: "stale", recall: "recalled" },
  unknown: { verified: "fresh", window_exceeded: "unknown", source_changed: "stale", monitor_failed: "monitor_failed", monitor_recovered: "unknown", recall: "recalled" },
  monitor_failed: { verified: "fresh", window_exceeded: "monitor_failed", source_changed: "monitor_failed", monitor_failed: "monitor_failed", monitor_recovered: "unknown", recall: "recalled" },
  recalled: { verified: null, window_exceeded: null, source_changed: null, monitor_failed: null, monitor_recovered: null, recall: "recalled" }
};

/** Startstate for en nyregistrert versjon: freshness er IKKE verifisert foer EV-10 har bekreftet den (aldri «fersk» ved opprettelse). */
export const INITIAL_FRESHNESS_STATE: FreshnessState = "unknown";

export type TransitionResult = { ok: true; state: FreshnessState } | { ok: false; code: "invalid_transition"; from: FreshnessState; event: FreshnessEvent };

export function transitionFreshness(state: FreshnessState, event: FreshnessEvent): TransitionResult {
  const next = FRESHNESS_TRANSITIONS[state][event];
  return next === null ? { ok: false, code: "invalid_transition", from: state, event } : { ok: true, state: next };
}

/** Observert tilstandsgrunnlag for en versjon (det registeret/EV-10 vet). */
export interface FreshnessSnapshot {
  recalled: boolean;
  /** Siste vellykkede verifisering (ISO dato-tid), eller null (aldri verifisert). */
  last_verified_at: string | null;
  /** Domenets policyvindu i dager (fra pakkens manifest). */
  window_days: number;
  /** Siste monitorkjoering feilet / avhengigheten var utilgjengelig. */
  monitor_failed: boolean;
  /** En kilde er endret siden siste verifisering (kandidatpatch finnes). */
  source_changed_since_verified: boolean;
}

const DAY_MS = 86_400_000;

/**
 * Utleder tilstanden fra et grunnlag og `now` (ingen klokke). Fail-closed: manglende, ugyldig eller FRAM-I-TID-datert verifisering er `unknown` (en dato vi ikke kan stole paa beviser ikke at innholdet er fersk).
 * Rekkefoelge: recalled > monitor_failed > unknown > stale (endret kilde, vindu overskredet) > fresh. Vinduet er inklusivt: nøyaktig `window_days` etter verifisering er fortsatt fersk.
 */
export function evaluateFreshness(snapshot: FreshnessSnapshot, now: Date): FreshnessState {
  if (snapshot.recalled) return "recalled";
  if (snapshot.monitor_failed) return "monitor_failed";
  if (snapshot.last_verified_at === null) return "unknown";
  const verified = isoToMs(snapshot.last_verified_at);
  if (verified === null || verified > now.getTime()) return "unknown";
  if (!Number.isFinite(snapshot.window_days) || snapshot.window_days <= 0) return "unknown";
  if (snapshot.source_changed_since_verified) return "stale";
  return now.getTime() - verified > snapshot.window_days * DAY_MS ? "stale" : "fresh";
}

/** Konfidens-multiplikator per tilstand (metrikk-utledet konfidens ganges med denne; aldri modellens selvtillit). `fresh` = 1; alt annet er < 1; `recalled` = 0. */
export const CONFIDENCE_MULTIPLIER: Readonly<Record<FreshnessState, number>> = { fresh: 1, stale: 0.75, unknown: 0.5, monitor_failed: 0.5, recalled: 0 };

export type FreshnessWarning = "stale" | "unknown" | "monitor_failed";
export type FreshnessBlockReason = "recalled" | "high_risk_not_fresh";

export interface FreshnessUsePolicy {
  /** Kan versjonen brukes i det hele tatt for denne risikoen? */
  allowed: boolean;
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
 * `recalled` er blokkert for alle risikoklasser.
 */
export function freshnessUsePolicy(state: FreshnessState, risk: ExpertRisk): FreshnessUsePolicy {
  if (state === "recalled") return { allowed: false, degraded: false, confidence_multiplier: 0, visible_warning: null, incident_signal: false, refresh_candidate: false, block_reason: "recalled" };
  if (state === "fresh") return { allowed: true, degraded: false, confidence_multiplier: 1, visible_warning: null, incident_signal: false, refresh_candidate: false, block_reason: null };
  const blocked = risk === "high";
  return {
    allowed: !blocked,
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

/** Tilstand + policy + datoen som skal vises (for synlig degradert konfidens). */
export function assessFreshness(snapshot: FreshnessSnapshot, now: Date, risk: ExpertRisk): FreshnessAssessment {
  const state = evaluateFreshness(snapshot, now);
  const verified = snapshot.last_verified_at === null ? null : isoToMs(snapshot.last_verified_at);
  const age = verified === null || verified > now.getTime() ? null : Math.floor((now.getTime() - verified) / DAY_MS);
  return { state, last_verified_at: snapshot.last_verified_at, age_days: age, window_days: snapshot.window_days, policy: freshnessUsePolicy(state, risk) };
}
