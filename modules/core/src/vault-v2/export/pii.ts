/**
 * WP-MC5b (K7): PII-detektorene som siste sperre over sanert utdata (i tillegg til den ENE hemmelighetsskanneren `scanForSecrets`). De gjør INGEN pseudonymisering og er konservative: ethvert treff på en IKKE-syntetisk verdi feller hele eksporten (falske positive gir en avvist
 * eksport, aldri en lekkasje). Navn lar seg ikke oppdage av en skanner: beskyttelsen mot navn er den lukkede allowlisten (navnekolonner er alltid pseudonymisert, fritekst eksporteres aldri), ikke denne filen. Syntetiske verdier (se `pseudonym.ts`) slippes gjennom:
 * e-post på `example.invalid`, telefon med landskode 0, organisasjonsnummer som starter med 0 og kontonummer som starter med 00000 kan aldri være ekte.
 * Rene tall- og tidskolonner (tidsstempler, heltall) skannes ikke her: de valideres på type (en dato som `2026-12-01` ligner ellers et telefonnummer).
 */
export type PiiKind = "email" | "phone" | "org_number" | "national_id_or_account" | "card_number" | "iban";

export interface PiiFinding {
  readonly kind: PiiKind;
  readonly count: number;
}

const EMAIL = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;
/** En rad sifre med enkle skilletegn (mellomrom, punktum, parentes, bindestrek); minst 8 sifre vurderes. */
const DIGIT_RUN = /\+?\d(?:[ .()-]?\d)+/g;
const IBAN = /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b/g;

function classifyDigits(raw: string): PiiKind | null {
  const digits = raw.replace(/\D/g, "");
  if (digits.length < 8) return null;
  // syntetiske former (se pseudonym.ts) er aldri ekte
  if (/^\+0\d{10}$/.test(raw) || (digits.length === 9 && digits.startsWith("0") && raw === digits) || (digits.length === 11 && digits.startsWith("00000") && raw === digits)) return null;
  const contiguous = raw === digits;
  if (contiguous && digits.length === 9) return "org_number";
  if (contiguous && digits.length === 11) return "national_id_or_account";
  if (digits.length >= 13 && digits.length <= 19) return "card_number";
  return "phone";
}

/** Funnene i én tekstverdi (kun typer og antall; aldri selve verdien). */
export function detectPii(text: string): PiiFinding[] {
  const counts = new Map<PiiKind, number>();
  const bump = (kind: PiiKind): void => {
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  };
  // e-postadresser først: en ekte telles som `email`, en syntetisk (example.invalid) er aldri ekte, og begge fjernes fra teksten så sifrene i lokaldelen ikke også leses som et telefonnummer
  const rest = text.replace(EMAIL, (whole: string, domain: string) => {
    if (domain.toLowerCase() !== "example.invalid") bump("email");
    return " ".repeat(whole.length);
  });
  // IBAN (også blankes, så sifrene i den ikke også leses som kort- eller telefonnummer)
  const body = rest.replace(IBAN, (whole: string) => {
    if (whole.replace(/ /g, "").length < 15) return whole;
    bump("iban");
    return " ".repeat(whole.length);
  });
  for (const m of body.matchAll(DIGIT_RUN)) {
    const kind = classifyDigits(m[0]);
    if (kind !== null) bump(kind);
  }
  return [...counts.entries()].map(([kind, count]) => ({ kind, count }));
}
