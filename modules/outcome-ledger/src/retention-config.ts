import { OUTCOME_RETENTION_DEFAULT_DAYS, OUTCOME_RETENTION_MAX_DAYS, OUTCOME_RETENTION_MIN_DAYS } from "@jarvis/contracts";

/**
 * WP-EV11 punkt 6 (c): `JARVIS_EV_OUTCOME_RETENTION_DAYS` (standard 365; heltall 30-3650). Usatt eller tom = standarden; en ugyldig verdi (ikke bare sifre, utenfor grensene, eksponent, heksadesimal, fortegn) gir en KODE og nekter oppstart:
 * verdien selv gjengis aldri. Ren funksjon (ingen I/O); selve slettingen ligger i `retention.ts` (skrive-flaten).
 */
export const OUTCOME_RETENTION_ENV = "JARVIS_EV_OUTCOME_RETENTION_DAYS";

export type RetentionDaysResult = { readonly ok: true; readonly days: number } | { readonly ok: false; readonly code: "retention_days_invalid" };

export function retentionDaysFromEnv(env: Readonly<Record<string, string | undefined>>): RetentionDaysResult {
  const raw = env[OUTCOME_RETENTION_ENV];
  if (raw === undefined || raw.trim() === "") return { ok: true, days: OUTCOME_RETENTION_DEFAULT_DAYS };
  const text = raw.trim();
  if (!/^[0-9]{1,5}$/.test(text)) return { ok: false, code: "retention_days_invalid" };
  const days = Number(text);
  if (days < OUTCOME_RETENTION_MIN_DAYS || days > OUTCOME_RETENTION_MAX_DAYS) return { ok: false, code: "retention_days_invalid" };
  return { ok: true, days };
}
