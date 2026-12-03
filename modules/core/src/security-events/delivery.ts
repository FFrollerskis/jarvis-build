import type { MinimumResponseIntent, SecurityRisk } from "@jarvis/contracts";

/**
 * WP-MC13a fiks-runde 1: LEVERINGSMODELLEN (ren konfigurasjon og hjelpere, ingen I/O). Garantien er MINST ÉN GANG med lease, og høy alvor gis aldri opp:
 *  - LEASE: før en sending tar recorderen en kortvarig lease på varselet (`claimSecurityAlertDelivery`, atomisk i databasen). Bare den som får leasen sender, så høyst én sending per varsel per lease uansett samtidighet og latens. En krasj etter claim
 *    gir en ny sending når leasen er utløpt (derfor minst én gang, aldri null). Leasen er lengre enn den lengste tillatte tidsgrensen for én sending, så en forsinket leverandør ikke gir en dobbel sending.
 *  - PAUSE (backoff) etter hvert mislykket forsøk: 2, 4, 8, 16, 32, 60, 60 ... minutter (aldri over 60). Pausen gjelder ALLE forsøk, også de som starter i `record()`.
 *  - HØY ALVOR (`high`, `critical`) GIS ALDRI OPP: forsøkene fortsetter med pause på høyst en time til varselet er levert eller løst. Er varselet ikke levert etter `stall_attempts` forsøk eller `stall_after_ms`, melder sveipet `health_alert` (ikke stillhet).
 *  - LAVALVOR (`medium`, `low`) OPPGIS SYNLIG: etter `max_attempts` mislykkede forsøk, eller når varselet er foreldet (`stale_after_ms`), settes `notify_abandoned_at` og saken telles (`abandoned`, intensjonen `health_alert`).
 *  - `delivery_rate_limited` (timebudsjettet) er IKKE et forsøk: varselet utsettes uten forsøkstak og uten pause, og prøves igjen av neste sveip.
 * Alle tall har validerte grenser og dokumenterte standarder (runbook §5).
 */
export interface SecurityDeliveryConfig {
  /** Hvor lenge en sending har varselet for seg (ms). Standard 2 minutter. */
  lease_ms: number;
  /** Lavalvor oppgis etter så mange mislykkede forsøk. Standard 8. Gjelder aldri `high`/`critical`. */
  max_attempts: number;
  /** Lavalvor som har ventet lenger enn dette (ms) oppgis uten å sendes. Standard 24 timer. */
  stale_after_ms: number;
  /** Høy alvor: `health_alert` etter så mange mislykkede forsøk. Standard 5. */
  stall_attempts: number;
  /** Høy alvor: `health_alert` når varselet har ligget uten levering så lenge (ms). Standard 30 minutter. */
  stall_after_ms: number;
  /** Øvre grense for pausen mellom forsøk (minutter). Standard 60. */
  backoff_cap_minutes: number;
  /** Tidsgrense for én innebygd (`inline`) sending (ms); avbryter kallet. Standard 10 sekunder, aldri over halve leasen. */
  timeout_ms: number;
}

export const DEFAULT_SECURITY_DELIVERY_CONFIG: Readonly<SecurityDeliveryConfig> = Object.freeze({
  lease_ms: 120_000,
  max_attempts: 8,
  stale_after_ms: 24 * 3_600_000,
  stall_attempts: 5,
  stall_after_ms: 30 * 60_000,
  backoff_cap_minutes: 60,
  timeout_ms: 10_000
});

/** Taket for lavalvor (standard 8 mislykkede forsøk). Høy alvor har aldri et tak. */
export const SECURITY_DELIVERY_MAX_ATTEMPTS: number = DEFAULT_SECURITY_DELIVERY_CONFIG.max_attempts;

const DELIVERY_BOUNDS: Readonly<Record<keyof SecurityDeliveryConfig, readonly [number, number]>> = {
  lease_ms: [30_000, 900_000],
  max_attempts: [3, 50],
  stale_after_ms: [3_600_000, 7 * 24 * 3_600_000],
  stall_attempts: [1, 100],
  stall_after_ms: [60_000, 24 * 3_600_000],
  backoff_cap_minutes: [1, 60],
  timeout_ms: [100, 60_000]
};

export class SecurityDeliveryConfigError extends Error {
  constructor(readonly code: string, readonly field?: string) {
    super(field === undefined ? `security_delivery_config_invalid:${code}` : `security_delivery_config_invalid:${code}:${field}`);
    this.name = "SecurityDeliveryConfigError";
  }
}

/** Løser og validerer leveringskonfigurasjonen (kaster `SecurityDeliveryConfigError`; en ødelagt konfigurasjon er en oppstartsfeil). Tidsgrensen for en sending kan ikke overstige halve leasen. */
export function resolveSecurityDeliveryConfig(partial?: unknown): SecurityDeliveryConfig {
  if (partial === undefined) return { ...DEFAULT_SECURITY_DELIVERY_CONFIG };
  if (typeof partial !== "object" || partial === null || Array.isArray(partial)) throw new SecurityDeliveryConfigError("config_not_object");
  const merged: SecurityDeliveryConfig = { ...DEFAULT_SECURITY_DELIVERY_CONFIG };
  for (const [key, value] of Object.entries(partial)) {
    if (!Object.prototype.hasOwnProperty.call(DELIVERY_BOUNDS, key)) throw new SecurityDeliveryConfigError("unknown_key");
    const [min, max] = DELIVERY_BOUNDS[key as keyof SecurityDeliveryConfig];
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw new SecurityDeliveryConfigError("out_of_range", key);
    merged[key as keyof SecurityDeliveryConfig] = value;
  }
  if (merged.timeout_ms * 2 > merged.lease_ms) throw new SecurityDeliveryConfigError("timeout_above_half_lease");
  return merged;
}

/** Alvorsrang for utsendelsesrekkefølgen: kritisk 0, høy 1, resten 2 (samme rangering som SQL-en i `listDeliverableSecurityAlerts`). */
export function securityDeliveryRank(severity: SecurityRisk): number {
  return severity === "critical" ? 0 : severity === "high" ? 1 : 2;
}

/** Høy alvor gis aldri opp. */
export function securityAlertNeverAbandoned(severity: SecurityRisk): boolean {
  return severity === "critical" || severity === "high";
}

/** Pausen (minutter) etter at `failedAttempts` forsøk er mislykket: 2, 4, 8, 16, 32, 60, 60 ... (speiler SQL-en i `markSecurityAlertNotifyFailed`). */
export function securityDeliveryBackoffMinutes(failedAttempts: number, capMinutes: number = DEFAULT_SECURITY_DELIVERY_CONFIG.backoff_cap_minutes): number {
  if (!Number.isInteger(failedAttempts) || failedAttempts < 1) return 0;
  return Math.min(capMinutes, 2 ** Math.min(failedAttempts, 12));
}

/** Koden `delivery_rate_limited` er en utsettelse (timebudsjettet), aldri en feil og aldri et forsøk. */
export const DEFERRAL_CODE = "delivery_rate_limited";

/** `health_alert` når noe i en leveringskjøring er en feil, et høyt varsel som står fast, eller et oppgitt lavalvor-varsel. Utsettelser alene er ikke en helsefeil. */
export function deliveryIntents(counts: { failed: number; stalled: number; abandoned: number }): MinimumResponseIntent[] {
  return counts.failed > 0 || counts.stalled > 0 || counts.abandoned > 0 ? ["health_alert"] : [];
}
