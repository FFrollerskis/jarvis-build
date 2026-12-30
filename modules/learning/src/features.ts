// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { scanForSecrets } from "@jarvis/core";

/**
 * Lukkede trekk. Ingen verdi slipper gjennom uten å være identifikatorformet (ingen mellomrom, ingen lange sammenhengende tegnrekker, ingen gjenkjennelig hemmelighet), og ukjente eller ugyldige verdier
 * utelates i stedet for å kuttes eller saneres. Databasen håndhever det samme (migrasjon 255).
 */
const IDENT = /^[A-Za-z0-9_.:-]{1,100}$/;
const LONG_RUN = /[A-Za-z0-9]{32,}/;

export function identFeature(value: unknown): string | undefined {
  if (typeof value !== "string" || !IDENT.test(value) || LONG_RUN.test(value)) return undefined;
  return scanForSecrets(value).findings.length === 0 ? value : undefined;
}

export function countFeature(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 1_000_000 ? value : undefined;
}

export type Features = Readonly<Record<string, string | number | boolean>>;

export function buildFeatures(entries: Readonly<Record<string, string | number | boolean | undefined>>): Features {
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(entries)) if (value !== undefined) out[key] = value;
  return out;
}

const REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const SCOPE_ID = /^[^\s\p{Cc}]{1,200}$/u;

/** En referanse kun når den har ref-form; ellers `undefined` (aldri en kuttet eller vasket variant). */
export function safeRef(value: unknown): string | undefined {
  return typeof value === "string" && REF.test(value) && !LONG_RUN.test(value) && scanForSecrets(value).findings.length === 0 ? value : undefined;
}

/** En scope-id (person, oppgave, økt) slik kilden har den; `null` hvis den ikke har id-form. */
export function scopeId(value: unknown): string | null {
  return typeof value === "string" && SCOPE_ID.test(value) ? value : null;
}
