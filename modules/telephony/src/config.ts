/**
 * WP-JX5a: flaggene. `JARVIS_TELEPHONY=on` (eksakt) er den eneste veien inn; alt annet betyr AV og byte-identisk atferd. Leverandøren må velges eksplisitt; i denne pakken finnes kun den falske, og den
 * nektes i produksjon (en falsk leverandør i produksjon ville latet som anrop gikk ut).
 */
export interface TelephonyConfig {
  readonly enabled: boolean;
  /** `null` = ingen leverandør: innkommende rute og utsending avvises (fail-closed). */
  readonly provider: "fake" | null;
  readonly retention_days: number;
}

export class InvalidTelephonyConfigError extends Error {
  constructor(readonly variable: string, readonly detail: string) {
    super(`invalid_telephony_config:${variable}: ${detail}`);
    this.name = "InvalidTelephonyConfigError";
  }
}

export const DEFAULT_TELEPHONY_RETENTION_DAYS = 90;

export function parseTelephonyConfig(env: Readonly<Record<string, string | undefined>>, options: { production: boolean }): TelephonyConfig {
  const enabled = env["JARVIS_TELEPHONY"] === "on";
  if (!enabled) return Object.freeze({ enabled: false, provider: null, retention_days: DEFAULT_TELEPHONY_RETENTION_DAYS });
  const rawProvider = env["JARVIS_TELEPHONY_PROVIDER"]?.trim() ?? "";
  if (rawProvider !== "" && rawProvider !== "fake") throw new InvalidTelephonyConfigError("JARVIS_TELEPHONY_PROVIDER", "kun `fake` finnes (ekte leverandøradaptere er en egen, senere pakke)");
  if (rawProvider === "fake" && options.production) throw new InvalidTelephonyConfigError("JARVIS_TELEPHONY_PROVIDER", "den falske leverandøren er ikke tillatt i produksjon");
  const rawDays = env["JARVIS_TELEPHONY_RETENTION_DAYS"]?.trim() ?? "";
  const retention = rawDays === "" ? DEFAULT_TELEPHONY_RETENTION_DAYS : Number(rawDays);
  if (!/^\d{1,4}$/.test(rawDays === "" ? String(DEFAULT_TELEPHONY_RETENTION_DAYS) : rawDays) || retention < 1 || retention > 730) {
    throw new InvalidTelephonyConfigError("JARVIS_TELEPHONY_RETENTION_DAYS", "heltall 1-730");
  }
  return Object.freeze({ enabled: true, provider: rawProvider === "fake" ? "fake" : null, retention_days: retention });
}
