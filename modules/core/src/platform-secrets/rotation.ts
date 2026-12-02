import { DAY_MS } from "./patterns.ts";
import type { CalendarRiskClass, PlatformRiskClass, PlatformRotationReason, PlatformSecretEntry } from "./types.ts";

/**
 * WP-MC5a (VT3, D-MC-36, HF3 ss 5.4): RISIKOBASERT ROTASJON som RENE funksjoner (ingen database, ingen klokke utenom parameteren `now`). Day-1-maksimum for en rotérbar STATISK hemmelighet:
 *   A 365 dager (roter ogsaa ved lekkasje/eierskifte), B 180 (offboarding/tilgangsendring), C 90 (helsesjekk + tilbakekallingstest), D 30 (umiddelbart ved hendelse/eierskifte/mistanke om kompromittering).
 *   `special` (root/master/recovery): ALDRI blind kalenderrotasjon - leverandoer-/runbook-spesifikk, to-person-review der det er mulig (ingen kalenderfrist; kun hendelser).
 * Intervallene er en KONFIGURERBAR tabell (`platform_rotation_policy`), men taket er planens verdier: effektiv grense er alltid MIN(tabell, plan, override) - strengeste regel gjelder, aldri lemping.
 * Rotasjonen UTFOERES ikke her og ingen egen rotator finnes (HF3 ss 8.1/7): denne modulen sier kun NAAR en rotasjon er paakrevd; selve rotasjonen gaar via EV-17/leverandoeren/eieren.
 */
export const PLAN_MAX_AGE_DAYS: Readonly<Record<CalendarRiskClass, number>> = { A: 365, B: 180, C: 90, D: 30 };
export type RotationPolicyTable = Readonly<Record<CalendarRiskClass, number>>;

/** Hendelser som (for en passende klasse) krever umiddelbar rotasjon - alt i `PlatformRotationReason` unntatt kalenderen (`max_age`). */
export const EVENT_ROTATION_REASONS = ["leak_suspected", "compromise_suspected", "manual", "provider_notice", "owner_change", "offboarding", "permission_change", "incident"] as const;
export type EventRotationReason = (typeof EVENT_ROTATION_REASONS)[number];

/** Gjelder ALLE klasser: lekkasje/mistenkt kompromittering, en eksplisitt eierbeslutning og leverandoerens eget varsel. */
const UNIVERSAL_EVENTS: ReadonlySet<string> = new Set(["leak_suspected", "compromise_suspected", "manual", "provider_notice"]);

/** Planens «I tillegg»-kolonne (ss 5.4) per klasse. C har ingen hendelse utover de universelle (helsesjekk + tilbakekallingstest er periodiske kontroller, ikke hendelser). */
const CLASS_EVENTS: Readonly<Record<PlatformRiskClass, readonly PlatformRotationReason[]>> = {
  A: ["owner_change"],
  B: ["offboarding", "permission_change"],
  C: [],
  D: ["incident", "owner_change"],
  special: ["incident", "owner_change"]
};

/** Krever denne hendelsen umiddelbar rotasjon for denne klassen? `max_age` er kalenderen (settes av svepet), aldri en hendelse. */
export function eventRequiresRotation(riskClass: PlatformRiskClass, event: PlatformRotationReason): boolean {
  if (UNIVERSAL_EVENTS.has(event)) return true;
  return CLASS_EVENTS[riskClass].includes(event);
}

type RotationFacts = Pick<PlatformSecretEntry, "risk_class" | "rotation_policy" | "max_age_days_override">;

/**
 * Effektiv maks alder i dager, eller `null` naar ingen kalenderfrist gjelder (special, event_driven, provider_specific, runbook_only). MIN av policytabellen, planens tak og en eventuell override:
 * en policytabell som er lempet over planen (korrupt/manipulert) kan aldri gi en lengre frist enn planens.
 */
export function effectiveMaxAgeDays(entry: RotationFacts, policy: RotationPolicyTable = PLAN_MAX_AGE_DAYS): number | null {
  if (entry.rotation_policy !== "max_age" || entry.risk_class === "special") return null;
  const cls = entry.risk_class;
  const candidates = [PLAN_MAX_AGE_DAYS[cls], policy[cls]];
  if (entry.max_age_days_override !== null) candidates.push(entry.max_age_days_override);
  // En ukjent klasse (korrupt rad) gir ingen gyldig kandidat: da finnes det ingen kalenderfrist her (`assessRotation` behandler en ukjent klasse som forfalt, fail-closed), aldri en uendelig grense.
  const valid = candidates.filter((n) => Number.isFinite(n) && n >= 1);
  return valid.length === 0 ? null : Math.min(...valid);
}

export interface RotationAssessment {
  due: boolean;
  /** Hvorfor (kalender eller hendelse); `baseline_missing` = en aktiv oppfoering uten rotasjonsgrunnlag (kan ikke vaere stille grei). */
  reason: PlatformRotationReason | "baseline_missing" | null;
  /** `calendar` (alder), `event` (hendelse), `none` (ingen kalenderfrist for denne policyen), `not_applicable` (retired/not_migrated vurderes ikke). */
  basis: "calendar" | "event" | "none" | "not_applicable";
  max_age_days: number | null;
  age_days: number | null;
  due_at: Date | null;
  overdue_days: number;
}

const wholeDays = (ms: number): number => Math.floor(ms / DAY_MS);

/** Klokkeskjevhet vi tolererer for et rotasjonstidspunkt `frem i tid` (utover det er grunnlaget ugyldig, ikke «nylig rotert»). */
export const ROTATION_CLOCK_SKEW_MS = 300_000;
const KNOWN_RISK_CLASSES: ReadonlySet<string> = new Set(["A", "B", "C", "D", "special"]);

/** En gyldig, endelig tidsverdi eller null: pg kan levere `infinity` (et tall, ikke en Date) og en Date kan vaere ugyldig; ingen av delene skal gi en TypeError eller en stille «greit». */
export function usableInstant(value: unknown): Date | null {
  return value instanceof Date && Number.isFinite(value.getTime()) ? value : null;
}

/** Et ugyldig `now` er en programmeringsfeil og gir aldri et stille «ingenting forfalt» (B-L1). */
export function assertValidNow(now: unknown): asserts now is Date {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new RangeError("invalid_now");
}

export function assessRotation(entry: PlatformSecretEntry, now: Date, policy: RotationPolicyTable = PLAN_MAX_AGE_DAYS): RotationAssessment {
  assertValidNow(now);
  const knownClass = KNOWN_RISK_CLASSES.has(entry.risk_class);
  const max = knownClass ? effectiveMaxAgeDays(entry, policy) : null;
  let rotated = usableInstant(entry.last_rotated_at);
  // Et rotasjonstidspunkt frem i tid (utover skjevheten) er ikke et gyldig grunnlag: behandles som manglende (fail-closed).
  if (rotated !== null && rotated.getTime() > now.getTime() + ROTATION_CLOCK_SKEW_MS) rotated = null;
  const age = rotated === null ? null : Math.max(0, wholeDays(now.getTime() - rotated.getTime()));
  const dueAt = max !== null && rotated !== null ? new Date(rotated.getTime() + max * DAY_MS) : null;
  const overdue = dueAt !== null && now.getTime() > dueAt.getTime() ? wholeDays(now.getTime() - dueAt.getTime()) : 0;
  const base = { max_age_days: max, age_days: age, due_at: dueAt, overdue_days: overdue };
  if (entry.status === "retired" || entry.status === "not_migrated") return { due: false, reason: null, basis: "not_applicable", ...base, due_at: null, overdue_days: 0 };
  if (entry.status === "rotation_due") {
    const reason = entry.rotation_due_reason ?? "manual";
    return { due: true, reason, basis: reason === "max_age" ? "calendar" : "event", ...base };
  }
  // En ukjent risikoklasse (korrupt rad) kan ikke vurderes: forfalt, aldri stille greit (B-L1).
  if (!knownClass) return { due: true, reason: "baseline_missing", basis: "calendar", ...base };
  if (max === null) return { due: false, reason: null, basis: "none", ...base };
  if (rotated === null) return { due: true, reason: "baseline_missing", basis: "calendar", ...base };
  const due = now.getTime() >= (dueAt as Date).getTime();
  return { due, reason: due ? "max_age" : null, basis: due ? "calendar" : "none", ...base };
}

export function isRotationDue(entry: PlatformSecretEntry, now: Date, policy: RotationPolicyTable = PLAN_MAX_AGE_DAYS): boolean {
  return assessRotation(entry, now, policy).due;
}
