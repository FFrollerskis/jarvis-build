import { MAX_AMOUNT_MINOR_UNITS, minorUnitExponent, parseMinorUnitsStrict, type MinorUnitsResult } from "./ore.ts";

/**
 * WP-SECFIX34 (D-497): Wallesters enhet for beløp er ikke verifisert mot en primærkilde, så den gjettes ikke. Eieren kontrollerer den i sandkassen og setter `JARVIS_WALLESTER_AMOUNT_UNIT`:
 *   - `minor`: heltall i valutaens minste enhet (øre/cent),
 *   - `major`: desimaltall i hovedenheten (to desimaler; valutaer med null eller tre desimaler bruker sine egne).
 * Jarvis regner og lagrer ALLTID i minste enhet; konverteringen skjer i transporten og webhook-leseren, begge veier, uten flyttallsregning.
 * Store/små bokstaver og mellomrom godtas. En annen ikke-tom verdi er `invalid`: verken skriving ELLER lesing av beløp (ingen gjetting); frys, lukking og kanaler bærer ingen beløp og virker.
 */
export type WallesterAmountUnit = "minor" | "major" | "invalid";
export type WallesterAmountUnitDenyCode = "wallester_amount_unit_missing" | "wallester_amount_unit_invalid";

const normalized = (configured: string | undefined): string => configured?.trim().toLowerCase() ?? "";

/** Enheten beløp tolkes i. Uten verdi: `minor` (slik koden alltid har lest). */
export function wallesterAmountUnit(configured: string | undefined): WallesterAmountUnit {
  const value = normalized(configured);
  if (value === "major") return "major";
  return value === "" || value === "minor" ? "minor" : "invalid";
}

/** `JARVIS_WALLESTER_ENVIRONMENT`: bare et uttrykkelig «sandbox» er sandkasse (uten verdi kreves en satt beløpsenhet før en grense skrives). */
export function wallesterEnvironment(configured: string | undefined): "sandbox" | "production" {
  return configured === "sandbox" ? "sandbox" : "production";
}

/** `null` = kortgrenser kan skrives hos leverandøren. Uten verdi går det bare i sandkassen (så enheten kan prøves); en ugyldig verdi går aldri. */
export function wallesterWriteRefusal(configured: string | undefined, environment: "sandbox" | "production"): WallesterAmountUnitDenyCode | null {
  const value = normalized(configured);
  if (value === "minor" || value === "major") return null;
  if (value !== "") return "wallester_amount_unit_invalid";
  return environment === "sandbox" ? null : "wallester_amount_unit_missing";
}

/**
 * Jarvis' beløp (minste enhet) slik leverandøren skal ha det. Kaster `invalid_amount_ore:*` FØR noe sendes når det ikke kan uttrykkes eksakt
 * (`classifyProviderFailure` regner den som «ikke utført»).
 */
export function toProviderAmount(minor: number, unit: WallesterAmountUnit, currency: string | undefined): number {
  if (unit === "invalid") throw new Error("invalid_amount_ore:amount_unit_invalid");
  if (unit === "minor") return minor;
  if (currency === undefined) throw new Error("invalid_amount_ore:currency_required");
  if (!Number.isSafeInteger(minor) || minor < 0 || minor > MAX_AMOUNT_MINOR_UNITS) throw new Error(`invalid_amount_ore:${String(minor).slice(0, 20)}`);
  const exponent = minorUnitExponent(currency);
  if (exponent === 0) return minor;
  const digits = String(minor).padStart(exponent + 1, "0");
  return Number(`${digits.slice(0, -exponent)}.${digits.slice(-exponent)}`);
}

/** Et beløp fra leverandøren til minste enhet, strengt: høyst valutaens antall desimaler, aldri eksponent, fortegn eller avrunding. */
export function parseProviderAmount(value: unknown, unit: WallesterAmountUnit, currency: string): MinorUnitsResult {
  if (unit === "invalid") return { ok: false, reason: "amount_unit_invalid" };
  if (unit === "minor") return parseMinorUnitsStrict(value);
  if (typeof value !== "number" && typeof value !== "string") return { ok: false, reason: value === null || value === undefined ? "amount_missing" : "amount_wrong_type" };
  const exponent = minorUnitExponent(currency);
  const match = /^(\d+)(?:\.(\d+))?$/.exec(String(value));
  if (match === null || (match[2]?.length ?? 0) > exponent) return { ok: false, reason: "amount_not_decimal" };
  return parseMinorUnitsStrict(`${match[1]}${(match[2] ?? "").padEnd(exponent, "0")}`.replace(/^0+(?=\d)/, ""));
}
