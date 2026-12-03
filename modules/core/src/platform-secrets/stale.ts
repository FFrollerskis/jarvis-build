import { DAY_MS } from "./patterns.ts";
import { PLAN_MAX_AGE_DAYS, assertValidNow, assessRotation, usableInstant, type RotationPolicyTable } from "./rotation.ts";
import type { PlatformCategory, PlatformEnvironment, PlatformRiskClass, PlatformSecretEntry } from "./types.ts";

/**
 * WP-MC5a (VT3, K3/K7): STALE-DETEKSJON som ren funksjon (ingen database, ingen klokke utenom `now`) - klar til aa mate EV-17 (se `ev17.ts`). Fire funntyper:
 *   - `rotation_overdue`: rotasjon er paakrevd NAA (kalenderfristen er naadd, eller en hendelse har satt status `rotation_due`),
 *   - `unused`: en aktiv hemmelighet er ikke brukt paa lengre tid enn terskelen (standard 180 dager; kandidat for avvikling). `special` og kategorien `backup` er unntatt (gjenopprettingsmateriale brukes
 *     sjelden med vilje). Referansetidspunkt: siste bruk, ellers siste rotasjon, ellers opprettelse,
 *   - `legacy_copy_remaining`: verdien er flyttet til platform-vault (storage `platform_vault`, aktiv) men eieren har ikke bekreftet at den gamle kopien er fjernet (`legacy_removed_at`) innen fristen
 *     (standard 30 dager etter siste rotasjon/flytting). Isolasjonen er ikke fullfoert saa lenge en gammel kopi finnes.
 *   - `migration_pending` (fiks-runde 1, B-M2): en `not_migrated` oppføring (verdien ligger fortsatt paa gammelt sted, uroterert) som er eldre enn terskelen (standard 30 dager fra opprettelse), eller som har en
 *     PAAKREVD rotasjonshendelse (lekkasje/kompromittering ...) notert som ikke er besvart: `not_migrated` har ingen kalenderfrist og skal likevel ikke vaere usynlig for rotasjonslogikken,
 *   - `future_dated_event` (fiks-runde 2, A-N1): en revisjonsrad for oppfoeringen er datert mer enn skjevhetstoleransen frem i tid (tjenestelagets klokke gaar foran, eller en rad er satt inn med et forfalsket tidspunkt). Raden
 *     er append-only og kan ikke fjernes; den blokkerer ikke rotasjon (bakdateringsvakten hopper over den), men skal ikke vaere stille. Alvor: hoey naar raden gjelder en rotasjonshendelse, ellers middels.
 * `retired` er aldri stale (en annen tilstand, ikke forfall). Funnene bærer KUN id/klasse/kategori/miljoe (ingen pekere, ingen navn): trygt aa gi videre til EV-17.
 */
export type StaleKind = "rotation_overdue" | "unused" | "legacy_copy_remaining" | "migration_pending" | "future_dated_event";
export type StaleSeverity = "high" | "medium" | "low";

export interface StaleFinding {
  platform_secret_id: string;
  environment: PlatformEnvironment;
  category: PlatformCategory;
  risk_class: PlatformRiskClass;
  kind: StaleKind;
  severity: StaleSeverity;
  /** Dager forfalt (rotasjon), siden siste bruk (ubrukt), siden flytting (gammel kopi) eller frem i tid (`future_dated_event`: hvor langt frem den seneste raden ligger). */
  days: number;
}

/**
 * Fakta fra REVISJONEN som den rene logikken trenger (registeret henter dem; uten dem faller logikken tilbake til radens egne tidsstempler).
 *   - `required_at`: tidspunktet for siste `rotation_required`-rad per id (nar rotasjon ble paakrevd; `updated_at` bumpes av bruk og er ikke egnet, B-L6),
 *   - `pending_event`: for `not_migrated`: siste notert hendelse som KREVER rotasjon for klassen (ubesvart til mark-migrated).
 */
export interface RotationFacts {
  required_at?: ReadonlyMap<string, Date>;
  pending_event?: ReadonlyMap<string, { reason: string; at: Date }>;
  /** Fiks-runde 2 (A-N1): per id, den seneste revisjonsraden datert utover skjevhetstoleransen, og om en av dem er en rotasjonshendelse. Meldes som `future_dated_event` (retired hoppes over). */
  future_dated?: ReadonlyMap<string, { latest: Date; rotation_event: boolean }>;
}

export interface StaleOptions {
  policy?: RotationPolicyTable;
  facts?: RotationFacts;
  /** Standard 30. Strengt storre enn (>) gir funn (`migration_pending`, `not_migrated` eldre enn dette). */
  migrationPendingAfterDays?: number;
  /** Standard 180. Strengt storre enn (>) gir funn. */
  unusedAfterDays?: number;
  /** Standard 30. Strengt storre enn (>) gir funn. */
  legacyGraceDays?: number;
}

export const DEFAULT_UNUSED_AFTER_DAYS = 180;
export const DEFAULT_LEGACY_GRACE_DAYS = 30;
export const DEFAULT_MIGRATION_PENDING_AFTER_DAYS = 30;

const SEVERITY_RANK: Record<StaleSeverity, number> = { high: 3, medium: 2, low: 1 };
const HIGH_CLASS: ReadonlySet<PlatformRiskClass> = new Set(["D", "special"]);
const HIGH_EVENTS: ReadonlySet<string> = new Set(["leak_suspected", "compromise_suspected", "incident"]);

const wholeDays = (ms: number): number => Math.floor(ms / DAY_MS);

function classSeverity(risk: PlatformRiskClass): StaleSeverity {
  if (HIGH_CLASS.has(risk)) return "high";
  return risk === "A" ? "low" : "medium";
}

interface Ranked {
  finding: StaleFinding;
  event: boolean;
}

export function listStaleEntries(entries: readonly PlatformSecretEntry[], now: Date, options: StaleOptions = {}): StaleFinding[] {
  assertValidNow(now);
  const policy = options.policy ?? PLAN_MAX_AGE_DAYS;
  const migrationPendingAfter = options.migrationPendingAfterDays ?? DEFAULT_MIGRATION_PENDING_AFTER_DAYS;
  const unusedAfter = options.unusedAfterDays ?? DEFAULT_UNUSED_AFTER_DAYS;
  const legacyGrace = options.legacyGraceDays ?? DEFAULT_LEGACY_GRACE_DAYS;
  const ranked: Ranked[] = [];
  const base = (e: PlatformSecretEntry) => ({ platform_secret_id: e.platform_secret_id, environment: e.environment, category: e.category, risk_class: e.risk_class });

  // En fremtidsdatert revisjonsrad (A-N1) er et funn for enhver ikke-avviklet oppfoering, uavhengig av status: den blokkerer ikke, men skal ikke vaere stille.
  for (const e of entries) {
    const ahead = options.facts?.future_dated?.get(e.platform_secret_id);
    if (ahead === undefined || e.status === "retired") continue;
    const latest = usableInstant(ahead.latest);
    ranked.push({ finding: { ...base(e), kind: "future_dated_event", severity: ahead.rotation_event ? "high" : "medium", days: latest === null ? 0 : Math.max(0, wholeDays(latest.getTime() - now.getTime())) }, event: false });
  }

  for (const e of entries) {
    if (e.status === "not_migrated") {
      const pending = options.facts?.pending_event?.get(e.platform_secret_id);
      const created = usableInstant(e.created_at);
      const ageDays = created === null ? null : Math.max(0, wholeDays(now.getTime() - created.getTime()));
      if (pending !== undefined) {
        ranked.push({ finding: { ...base(e), kind: "migration_pending", severity: "high", days: Math.max(0, wholeDays(now.getTime() - pending.at.getTime())) }, event: true });
      } else if (ageDays !== null && ageDays > migrationPendingAfter) {
        ranked.push({ finding: { ...base(e), kind: "migration_pending", severity: HIGH_CLASS.has(e.risk_class) ? "medium" : "low", days: ageDays }, event: false });
      }
      continue;
    }
    if (e.status !== "active" && e.status !== "rotation_due") continue;

    const rotation = assessRotation(e, now, policy);
    if (rotation.due) {
      const event = rotation.basis === "event";
      // Hendelsesforfall regnes fra siste `rotation_required`-rad (revisjonen), ikke fra `updated_at` som bruk bumper (B-L6).
      const since = usableInstant(options.facts?.required_at?.get(e.platform_secret_id)) ?? usableInstant(e.updated_at) ?? now;
      const days = event ? Math.max(0, wholeDays(now.getTime() - since.getTime())) : rotation.overdue_days;
      const severity = event && rotation.reason !== null && HIGH_EVENTS.has(rotation.reason) ? "high" : classSeverity(e.risk_class);
      ranked.push({ finding: { ...base(e), kind: "rotation_overdue", severity, days }, event });
    }

    if (e.risk_class !== "special" && e.category !== "backup") {
      const reference = usableInstant(e.last_used_at) ?? usableInstant(e.last_rotated_at) ?? usableInstant(e.created_at);
      const days = reference === null ? 0 : wholeDays(now.getTime() - reference.getTime());
      if (reference !== null && days > unusedAfter) ranked.push({ finding: { ...base(e), kind: "unused", severity: HIGH_CLASS.has(e.risk_class) ? "medium" : "low", days }, event: false });
    }

    const rotatedAt = usableInstant(e.last_rotated_at);
    if (e.storage === "platform_vault" && e.legacy_ref !== null && e.legacy_removed_at === null && rotatedAt !== null) {
      const days = wholeDays(now.getTime() - rotatedAt.getTime());
      if (days > legacyGrace) ranked.push({ finding: { ...base(e), kind: "legacy_copy_remaining", severity: HIGH_CLASS.has(e.risk_class) ? "high" : "medium", days }, event: false });
    }
  }

  const kindRank: Record<StaleKind, number> = { rotation_overdue: 0, legacy_copy_remaining: 1, unused: 2, migration_pending: 3, future_dated_event: 4 };
  ranked.sort((a, b) =>
    SEVERITY_RANK[b.finding.severity] - SEVERITY_RANK[a.finding.severity]
    || Number(b.event) - Number(a.event)
    || kindRank[a.finding.kind] - kindRank[b.finding.kind]
    || b.finding.days - a.finding.days
    || (a.finding.platform_secret_id < b.finding.platform_secret_id ? -1 : a.finding.platform_secret_id > b.finding.platform_secret_id ? 1 : 0)
  );
  return ranked.map((r) => r.finding);
}
