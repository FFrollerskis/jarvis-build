import { DAY_MS } from "./patterns.ts";
import { PLAN_MAX_AGE_DAYS, assessRotation, type RotationPolicyTable } from "./rotation.ts";
import type { PlatformCategory, PlatformEnvironment, PlatformRiskClass, PlatformSecretEntry } from "./types.ts";

/**
 * WP-MC5a (VT3, K3/K7): STALE-DETEKSJON som ren funksjon (ingen database, ingen klokke utenom `now`) - klar til aa mate EV-17 (se `ev17.ts`). Tre funntyper:
 *   - `rotation_overdue`: rotasjon er paakrevd NAA (kalenderfristen er naadd, eller en hendelse har satt status `rotation_due`),
 *   - `unused`: en aktiv hemmelighet er ikke brukt paa lengre tid enn terskelen (standard 180 dager; kandidat for avvikling). `special` og kategorien `backup` er unntatt (gjenopprettingsmateriale brukes
 *     sjelden med vilje). Referansetidspunkt: siste bruk, ellers siste rotasjon, ellers opprettelse,
 *   - `legacy_copy_remaining`: verdien er flyttet til platform-vault (storage `platform_vault`, aktiv) men eieren har ikke bekreftet at den gamle kopien er fjernet (`legacy_removed_at`) innen fristen
 *     (standard 30 dager etter siste rotasjon/flytting). Isolasjonen er ikke fullfoert saa lenge en gammel kopi finnes.
 * `retired` og `not_migrated` er aldri stale (de er en annen tilstand, ikke forfall). Funnene bærer KUN id/klasse/kategori/miljoe (ingen pekere, ingen navn): trygt aa gi videre til EV-17.
 */
export type StaleKind = "rotation_overdue" | "unused" | "legacy_copy_remaining";
export type StaleSeverity = "high" | "medium" | "low";

export interface StaleFinding {
  platform_secret_id: string;
  environment: PlatformEnvironment;
  category: PlatformCategory;
  risk_class: PlatformRiskClass;
  kind: StaleKind;
  severity: StaleSeverity;
  /** Dager forfalt (rotasjon), siden siste bruk (ubrukt) eller siden flytting (gammel kopi). */
  days: number;
}

export interface StaleOptions {
  policy?: RotationPolicyTable;
  /** Standard 180. Strengt storre enn (>) gir funn. */
  unusedAfterDays?: number;
  /** Standard 30. Strengt storre enn (>) gir funn. */
  legacyGraceDays?: number;
}

export const DEFAULT_UNUSED_AFTER_DAYS = 180;
export const DEFAULT_LEGACY_GRACE_DAYS = 30;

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
  const policy = options.policy ?? PLAN_MAX_AGE_DAYS;
  const unusedAfter = options.unusedAfterDays ?? DEFAULT_UNUSED_AFTER_DAYS;
  const legacyGrace = options.legacyGraceDays ?? DEFAULT_LEGACY_GRACE_DAYS;
  const ranked: Ranked[] = [];
  const base = (e: PlatformSecretEntry) => ({ platform_secret_id: e.platform_secret_id, environment: e.environment, category: e.category, risk_class: e.risk_class });

  for (const e of entries) {
    if (e.status !== "active" && e.status !== "rotation_due") continue;

    const rotation = assessRotation(e, now, policy);
    if (rotation.due) {
      const event = rotation.basis === "event";
      const days = event ? Math.max(0, wholeDays(now.getTime() - e.updated_at.getTime())) : rotation.overdue_days;
      const severity = event && rotation.reason !== null && HIGH_EVENTS.has(rotation.reason) ? "high" : classSeverity(e.risk_class);
      ranked.push({ finding: { ...base(e), kind: "rotation_overdue", severity, days }, event });
    }

    if (e.risk_class !== "special" && e.category !== "backup") {
      const reference = e.last_used_at ?? e.last_rotated_at ?? e.created_at;
      const days = wholeDays(now.getTime() - reference.getTime());
      if (days > unusedAfter) ranked.push({ finding: { ...base(e), kind: "unused", severity: HIGH_CLASS.has(e.risk_class) ? "medium" : "low", days }, event: false });
    }

    if (e.storage === "platform_vault" && e.legacy_ref !== null && e.legacy_removed_at === null && e.last_rotated_at !== null) {
      const days = wholeDays(now.getTime() - e.last_rotated_at.getTime());
      if (days > legacyGrace) ranked.push({ finding: { ...base(e), kind: "legacy_copy_remaining", severity: HIGH_CLASS.has(e.risk_class) ? "high" : "medium", days }, event: false });
    }
  }

  const kindRank: Record<StaleKind, number> = { rotation_overdue: 0, legacy_copy_remaining: 1, unused: 2 };
  ranked.sort((a, b) =>
    SEVERITY_RANK[b.finding.severity] - SEVERITY_RANK[a.finding.severity]
    || Number(b.event) - Number(a.event)
    || kindRank[a.finding.kind] - kindRank[b.finding.kind]
    || b.finding.days - a.finding.days
    || (a.finding.platform_secret_id < b.finding.platform_secret_id ? -1 : a.finding.platform_secret_id > b.finding.platform_secret_id ? 1 : 0)
  );
  return ranked.map((r) => r.finding);
}
