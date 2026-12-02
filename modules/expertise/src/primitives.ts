import { z } from "zod";

/**
 * WP-EX0a: felles primitiver for ekspertpakke-skjemaet. Alt her er rent (ingen I/O, ingen klokke) og brukes av `.strict()`-objektene i `pack-schema.ts`.
 * Identifikatorer er bevisst smale (liten bokstav, tall, `_`, `.`, `-`): en identifikator kan aldri baere fritekst/instruks inn i en pakke.
 */

/** Stabil identifikator (claim_id, source_id, expert_id ...). Kun liten bokstav/tall/`_`/`.`/`-`, maks 80 tegn. */
export const ID_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,79}$/;
export const IdSchema = z.string().regex(ID_PATTERN, "invalid_id");

/** Ugjennomsiktig referanse `kind:id` (f.eks. `company:abc`, `empire:abc`, `user:abc`). Bindes til MC-ID-er senere (opak `scope_ref`, ingen parallell ACL). */
export const REF_PATTERN = /^[a-z][a-z_]{1,15}:[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;
export const RefSchema = z.string().regex(REF_PATTERN, "invalid_ref");

/** Jurisdiksjon: `GLOBAL`, `EU` eller ISO-land med valgfri region (`NO`, `US-CA`). */
export const JURISDICTION_PATTERN = /^(GLOBAL|EU|[A-Z]{2}(-[A-Z0-9]{1,3})?)$/;
export const JurisdictionSchema = z.string().regex(JURISDICTION_PATTERN, "invalid_jurisdiction");

export const LANGUAGE_PATTERN = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
/** Moensteret har en ubegrenset gjentakelse (`(-xx)*`): lengdegrensen (BCP 47 anbefaler maks 35 tegn) er en del av regelen. */
export const LanguageSchema = z.string().max(35).regex(LANGUAGE_PATTERN, "invalid_language");

export const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
export const Sha256HexSchema = z.string().regex(SHA256_HEX_PATTERN, "invalid_sha256");

/** Versjons-ID: `exv1_` + SHA-256 over kanonisk innhold (se `canonical.ts`). */
export const VERSION_ID_PATTERN = /^exv1_[a-f0-9]{64}$/;
export const VersionIdSchema = z.string().regex(VERSION_ID_PATTERN, "invalid_version_id");

/** Fritekstfelt med lengdegrenser. Innholdet skannes av injeksjonsporten (`injection-port.ts`) - lengdegrensen er kun en ytre ramme. */
export const textSchema = (max: number) => z.string().min(1).max(max);

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
const isLeap = (y: number): boolean => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const daysIn = (y: number, m: number): number => (m === 2 && isLeap(y) ? 29 : (DAYS_IN_MONTH[m - 1] ?? 0));

/** Streng kalendervalidering (`Date.parse` ruller 30. februar til mars; det er ikke akseptabelt for en dato som inngaar i innholds-ID-en). */
export function isValidIsoDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  return mo >= 1 && mo <= 12 && d >= 1 && d <= daysIn(y, mo);
}

export function isValidIsoDateTime(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?Z$/.exec(value);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  return mo >= 1 && mo <= 12 && d >= 1 && d <= daysIn(y, mo) && Number(m[4]) <= 23 && Number(m[5]) <= 59 && Number(m[6]) <= 59;
}

export const IsoDateSchema = z.string().refine(isValidIsoDate, "invalid_iso_date");
export const IsoDateTimeSchema = z.string().refine(isValidIsoDateTime, "invalid_iso_datetime");

/**
 * Millisekunder siden epoch for en gyldig ISO-dato/-tid (UTC); `null` ved ugyldig verdi. Ingen klokke: kalleren gir `now` eksplisitt.
 * Resultatet er ALLTID et endelig tall eller `null`: en streng som er regex-gyldig men som `Date.parse` ikke kan tolke gir `null` (aldri `NaN`, som er false i hver sammenligning og dermed fail-open).
 */
export function isoToMs(value: string): number | null {
  let ms: number | null = null;
  if (isValidIsoDateTime(value)) ms = Date.parse(value);
  else if (isValidIsoDate(value)) ms = Date.parse(`${value}T00:00:00.000Z`);
  return ms !== null && Number.isFinite(ms) ? ms : null;
}

/**
 * Felles klokkevakt for ALLE porter (A-M2/B-M3): `now` kommer alltid fra kalleren, og en ugyldig verdi (`Invalid Date`, ikke-Date) er en programmeringsfeil som aldri skal gi en beslutning:
 * `NaN` er false i hver sammenligning, saa en utloept lisens, en gammel verifisering eller en utloept cache-oppfoering ville ellers sett gyldig ut (fail-open). Kaster `RangeError("invalid_now")`
 * (samme feil som injeksjonsporten alltid har gitt) og returnerer ellers millisekunder siden epoch.
 */
export function assertValidNow(now: Date): number {
  if (!(now instanceof Date)) throw new RangeError("invalid_now");
  const ms = now.getTime();
  if (!Number.isFinite(ms)) throw new RangeError("invalid_now");
  return ms;
}

/** Hoeyeste antall tegn av en bygger-/kilde-styrt tekst som ekkoes i en feilmelding eller et funn. */
export const MAX_ECHO_CHARS = 40;

/**
 * Gjoer en bygger- eller kilde-styrt tekst (en noekkel i en ubetrodd JSON-pakke) trygg aa ekkoe i et funn, en feilmelding eller en logg (A-L8): kun bokstaver, tall og `_ . : / @ + -` beholdes
 * (alt annet blir `?`: ingen linjeskift, kontrolltegn, usynlige tegn eller setninger), og teksten kuttes til 40 tegn med `...` (en feilmelding kan ikke baere en lang instruks eller en hemmelighet
 * fra ubetrodd innhold). Kuttet skjer paa den allerede avgrensede teksten; funnets sti og kode forteller hvor feilen er.
 */
export function sanitizeEcho(text: string): string {
  const over = text.length > MAX_ECHO_CHARS;
  const head = over ? text.slice(0, MAX_ECHO_CHARS) : text;
  return `${head.replace(/[^A-Za-z0-9_.:/@+-]/gu, "?")}${over ? "..." : ""}`;
}

/**
 * Feilmelding for en zod-feil uten aa ekkoe bygger-styrt tekst (A-L8): ukjente noekler sanitiseres og begrenses (maks tre vist, resten telles), og en mottatt enum-verdi utelates. Alle andre
 * meldinger er skjemaets egne faste tekster eller type-/lengdebeskrivelser uten den mottatte verdien.
 */
export function safeIssueMessage(issue: z.ZodIssue): string {
  if (issue.code === "unrecognized_keys") {
    const shown = issue.keys.slice(0, 3).map(sanitizeEcho).join(",");
    return `unrecognized_keys:${shown}${issue.keys.length > 3 ? `,+${issue.keys.length - 3}` : ""}`;
  }
  if (issue.code === "invalid_enum_value") return "invalid_enum_value";
  return issue.message;
}

/**
 * Fryser en verdi DYPT (alle nestede vanlige objekter og lister; funksjoner, Map/Set og zod-skjema beroeres ikke). Brukes paa ALLE eksporterte tabeller/lister/regelsett (A-M5/B-M6): en
 * saerskilt «sikkerhetskonstant» som `INTERNAL_EVIDENCE_CLASSES` eller `REJECTION_PRIORITY` kan ellers tommes av en importoer i samme prosess og dermed slaa av en regel i en port.
 * Sykel-sikker; returnerer samme verdi.
 */
export function deepFreeze<T>(value: T): T {
  const seen = new Set<object>();
  const walk = (v: unknown): void => {
    if (v === null || typeof v !== "object" || seen.has(v)) return;
    if (v instanceof Map || v instanceof Set || v instanceof RegExp || v instanceof Date) return;
    seen.add(v);
    Object.freeze(v);
    for (const key of Reflect.ownKeys(v)) {
      const d = Object.getOwnPropertyDescriptor(v, key);
      if (d !== undefined && "value" in d) walk(d.value);
    }
  };
  walk(value);
  return value;
}

/** Sorterer og fjerner duplikater (UTF-16-kodeenhetsrekkefoelge, samme som kanonisk JSON). Brukes for mengde-felt slik at to likeverdige pakker gir samme ID. */
export function sortedUnique<T extends string>(values: readonly T[]): T[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Zod-felt for en mengde av strenger: normaliseres til sortert og unik. */
export const stringSet = <S extends z.ZodType<string>>(item: S, opts: { min?: number; max?: number } = {}) =>
  z
    .array(item)
    .min(opts.min ?? 0)
    .max(opts.max ?? 200)
    .transform((v) => sortedUnique(v as string[]));

const SCHEME_PREFIX = /^([a-z][a-z0-9+.-]*):/i;
const OPAQUE_REFERENCE = /^[A-Za-z0-9][A-Za-z0-9_./~-]{0,200}$/;
const URN_BODY = /^[a-z0-9][a-z0-9-]{0,31}:\S+$/i;
const HAS_WHITESPACE = /\s/;
/** Mellomrom eller usynlig formattegn (Unicode `Cf`) FORAN/BAK lokatoren: WHATWG-URL-parseren dropper ledende mellomrom stille, saa ` javascript:...` ville sluppet forbi skjemasjekken som fritekst. */
const SURROUNDING_BLANK = /^[\s\p{Cf}]|[\s\p{Cf}]$/u;
/** `//host/sti` (og `\\host`): en skjemarelativ URL arver skjemaet fra siden den vises paa, og er aldri et fritekstsitat. */
const SCHEME_RELATIVE = /^[\\/]{2}/;

/** Kontrolltegn (C0, DEL, C1) og linje-/avsnittsskille. Kodepunktloekke i stedet for regex med kontrolltegn (lint: no-control-regex). */
export function hasControlCharacters(text: string): boolean {
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f) || cp === 0x2028 || cp === 0x2029) return true;
  }
  return false;
}

/**
 * Kildelokator: enten et fritekstsitat UTEN skjemaprefiks («Statute 12, section 3»), eller en av fire eksplisitte former: `https://` (uten legitimasjon), `urn:`, `doi:` og `internal:`
 * (ugjennomsiktig intern referanse, ikke en URL). ALT annet med et skjema (`http`, `ftp`, `file`, `javascript`, `data` ...) avvises: en lokator kan vises som lenke i et grensesnitt, og
 * WHATWG-URL-parseren dropper tab/linjeskift stille, saa ogsaa kontrolltegn og mellomrom i en skjema-lokator avvises. Ledende/etterfoelgende mellomrom og skjemarelative former (`//host`) avvises ogsaa:
 * de ville ellers vaert fritekst som en URL-parser likevel tolker som et skjema (A-L1). Returnerer feilkoden eller `null`.
 */
export function locatorIssue(locator: string): string | null {
  if (hasControlCharacters(locator)) return "locator_control_chars";
  if (SURROUNDING_BLANK.test(locator)) return "locator_surrounding_whitespace";
  if (SCHEME_RELATIVE.test(locator)) return "locator_scheme_relative";
  const m = SCHEME_PREFIX.exec(locator);
  if (m === null) return null;
  if (HAS_WHITESPACE.test(locator)) return "locator_whitespace_in_reference";
  const scheme = (m[1] ?? "").toLowerCase();
  const rest = locator.slice(m[0].length);
  switch (scheme) {
    case "https": {
      if (!locator.slice(0, 8).toLowerCase().startsWith("https://")) return "locator_invalid_url";
      let url: URL;
      try {
        url = new URL(locator);
      } catch {
        return "locator_invalid_url";
      }
      return url.username !== "" || url.password !== "" ? "locator_has_credentials" : null;
    }
    case "urn":
      return URN_BODY.test(rest) ? null : "locator_invalid_urn";
    case "doi":
    case "internal":
      return OPAQUE_REFERENCE.test(rest) ? null : "locator_invalid_reference";
    default:
      return "locator_scheme_not_allowed";
  }
}

/** Referer til en `kind:id`-referanse sin kind (`company`, `empire`, `user`, `bu` ...), ellers `null`. */
export function refKind(ref: string): string | null {
  const i = ref.indexOf(":");
  return i > 0 ? ref.slice(0, i) : null;
}
