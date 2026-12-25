import { CARD_MARKER } from "./secret-scan-card-data.ts";
import { mergeSecretSpans, scanCardData } from "./secret-scan.ts";

/**
 * WP-SECFIX14: utløps- og kodefelt i strukturerte verdier som inneholder et kortnummer (`{ number, exp_month, exp_year, cvc }`). Feltnavnet sier hva et tall er, så verdien redigeres når navnet og formen begge passer;
 * merkede felt og skrått utløp i tekstfelt hvor som helst i verdien tas også. Kalles bare når verdien faktisk har et kort; uten kort røres ingen felt. Kopierer bare det som endres.
 */
const MARKER = "[REDACTED:card_data]";

const CVV_KEY = /^(?:card)?(?:(?:cvv2?|cvc2?|ccv|cid|cv2|cvn|csc)(?:kode(?:n)?|code|nummer(?:et)?|number)?|securitycode|securitynumber|verificationcode|verificationvalue|verificationnumber|cardcode|sikkerhetskode(?:n)?|sikkerhetsnummer(?:et)?|kontrollsiffer(?:et)?|kontrollkode(?:n)?)$/;
const MONTH_KEY = /^(?:card)?(?:exp|expiry|expiration|expires|utløps?|utlops?)(?:month|mm|måned|maned|mnd)$/;
const YEAR_KEY = /^(?:card)?(?:exp|expiry|expiration|expires|utløps?|utlops?)(?:year|yy|yyyy|år)$/;
const EXPIRY_KEY = /^(?:card)?(?:exp|expdate|expiry|expirydate|expiration|expirationdate|expires|expireson|expiresat|utløp|utlop|utløper|utloper|utløpsdato|utlopsdato|gyldigtil|validthru|validthrough|validuntil|validto)$/;
const BARE_MONTH = /^(?:month|mm|måned|maned|mnd)$/;
const BARE_YEAR = /^(?:year|yy|yyyy|år)$/;
/** En utløpsverdi alene i feltet: måned/år eller år-måned (ikke en full dato). */
const EXPIRY_VALUE = /^[ \t]{0,4}(?:(?:0?[1-9]|1[0-2]) ?[/. -] ?(?:20)?\d{2}|(?:0[1-9]|1[0-2])(?:20)?\d{2}|20\d{2}[/-](?:0[1-9]|1[0-2]))[ \t]{0,4}$/;

const whole = (value: unknown, low: number, high: number): boolean => typeof value === "number" && Number.isInteger(value) && value >= low && value <= high;
const isCode = (value: unknown): boolean => (typeof value === "string" ? /^[ \t]{0,4}\d{3,4}[ \t]{0,4}$/.test(value) : whole(value, 0, 9999));
const isMonth = (value: unknown): boolean => (typeof value === "string" ? /^(?:0?[1-9]|1[0-2])$/.test(value) : whole(value, 1, 12));
const isYear = (value: unknown): boolean => (typeof value === "string" ? /^(?:20\d{2}|\d{2})$/.test(value) : whole(value, 0, 99) || whole(value, 2000, 2099));
const isExpiry = (value: unknown): boolean => typeof value === "string" && EXPIRY_VALUE.test(value);

/** Skal verdien under `key` (innenfor et utløpsobjekt når `inExpiry`) redigeres? */
function isCardField(key: string, value: unknown, inExpiry: boolean): boolean {
  const name = key.toLowerCase().replace(/[^a-z0-9æøå]/g, "");
  if (CVV_KEY.test(name)) return isCode(value);
  if (MONTH_KEY.test(name) || (inExpiry && BARE_MONTH.test(name))) return isMonth(value);
  if (YEAR_KEY.test(name) || (inExpiry && BARE_YEAR.test(name))) return isYear(value);
  return EXPIRY_KEY.test(name) && isExpiry(value);
}

export interface CardFieldResult {
  readonly value: unknown;
  readonly count: number;
}

/** `value` er resultatet av den strukturerte skanningen (rene objekter og lister, uten sykler). Dypere enn `maxDepth` leses ikke (det er alt erstattet der). */
export function redactCardFields(value: unknown, maxDepth: number): CardFieldResult {
  let count = 0;
  const text = (input: string): string => {
    const spans = mergeSecretSpans(scanCardData(input, [], { everywhere: true }));
    if (spans.length === 0) return input;
    count += spans.length;
    let out = "";
    let last = 0;
    for (const span of spans) {
      out += `${input.slice(last, span.start)}${MARKER}`;
      last = span.end;
    }
    return out + input.slice(last);
  };
  const visit = (node: unknown, depth: number, inExpiry: boolean): unknown => {
    if (typeof node === "string") return text(node);
    if (typeof node !== "object" || node === null || depth >= maxDepth || node instanceof Date || node instanceof Map || node instanceof Set || ArrayBuffer.isView(node) || node instanceof ArrayBuffer) return node;
    if (Array.isArray(node)) {
      const items = node.map((item) => visit(item, depth + 1, inExpiry));
      return items.some((item, i) => item !== node[i]) ? items : node;
    }
    let changed = false;
    // `{ number, month, year }`: et kortnummer i samme objekt gjør «month»/«year» til utløp.
    const beside = Object.values(node).some((item) => typeof item === "string" && item.includes(CARD_MARKER));
    const entries = Object.entries(node).map(([key, item]) => {
      let next: unknown = item;
      if (isCardField(key, item, inExpiry || beside)) {
        next = MARKER;
        count += 1;
      } else next = visit(item, depth + 1, inExpiry || EXPIRY_KEY.test(key.toLowerCase().replace(/[^a-z0-9æøå]/g, "")));
      changed ||= next !== item;
      return [key, next] as const;
    });
    return changed ? Object.fromEntries(entries) : node;
  };
  return { value: visit(value, 0, false), count };
}
