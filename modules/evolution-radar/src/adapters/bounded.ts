import {
  RADAR_ADVISORY_ID_PATTERN,
  RADAR_ECOSYSTEM_PATTERN,
  RADAR_PACKAGE_PATTERN,
  RADAR_VERSION_PATTERN,
  type RadarAdapterResult,
  type RadarFacts,
  type RadarParseError,
  type RadarSeverity
} from "@jarvis/contracts";

/** Grenser for adapterne. Alle parsere er lineære i inndata og holder seg innenfor disse; alt utenfor kuttes (og merkes `truncated`) eller avviser dokumentet. */
export const RADAR_MAX_INPUT_CHARS = 200_000;
export const RADAR_MAX_ENTRIES = 100;
export const RADAR_MAX_DEPTH = 32;
export const RADAR_MAX_RAW_TITLE_CHARS = 1_000;
export const RADAR_MAX_RAW_SUMMARY_CHARS = 20_000;
/** Påstander brukt KUN til primærkilde-verifikasjon (aldri lagret). */
export const RADAR_MAX_CLAIMS = 2_000;
/** Utelatte varsler/pakker som huskes; over taket regnes dokumentet som ufullstendig for alt i økosystemet. */
export const RADAR_MAX_UNREAD = 2_000;

export const failed = (error: RadarParseError): RadarAdapterResult =>
  Object.freeze({ error, entries: [], claims: [], truncated: false, unread: [], unreadOverflow: false, dropped: 0, withdrawn: [] });

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Blanktegn (ordgrense). */
const isBlank = (c: number): boolean => c === 0x20 || (c >= 0x09 && c <= 0x0d) || c === 0x85 || c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f;
/** Skriftsystemer uten ordmellomrom (thai, kinesisk, japansk, koreansk): der finnes det ikke noe «siste halve ord» å fjerne. */
const isUnspacedScript = (c: number): boolean => (c >= 0x0e00 && c <= 0x0e7f) || (c >= 0x1100 && c <= 0x11ff) || (c >= 0x3000 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff61 && c <= 0xffdc);
const isWordPart = (c: number): boolean => !Number.isNaN(c) && !isBlank(c) && !isUnspacedScript(c);

/**
 * Kutter til `max` tegn. Ville kuttet delt et ord, fjernes HELE det halve ordet: et halvt token kjennes ikke igjen som hemmelighet, men er like fullt det meste av den. Alt som kuttes, kuttes her.
 */
export function cutAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max;
  while (end > 0 && isWordPart(text.charCodeAt(end - 1)) && isWordPart(text.charCodeAt(end))) end -= 1;
  // Aldri et løst halvt surrogatpar.
  const last = text.charCodeAt(end - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end);
}

/** En tekst kuttet til `max` tegn (ved ordgrense); alt som ikke er en tekst blir tomt. */
export const cut = (value: unknown, max: number): string => (typeof value === "string" ? cutAtWord(value, max) : "");

const match = (pattern: RegExp, value: unknown, max: number): string | undefined => (typeof value === "string" && value.length <= max && pattern.test(value) ? value : undefined);

/** `"Django_Rest.Framework"` -> `"django-rest-framework"` (PEP 503): PyPI-navn sammenlignes normalisert. */
const normalizePypi = (name: string): string => name.toLowerCase().replace(/[-_.]+/g, "-");

export interface RawFacts {
  readonly ecosystem?: unknown;
  readonly package?: unknown;
  readonly version?: unknown;
  readonly advisory_id?: unknown;
  readonly severity?: RadarSeverity;
  readonly published?: unknown;
}

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:[Zz]|[+-]\d{2}:?\d{2})?)?$/;

/** Et tidspunkt (RFC 3339 eller en dato) som ISO-UTC; ellers ingenting. */
export function isoInstant(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 40 || !ISO_INSTANT.test(value)) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

/** Kun faktaverdier som passer de konservative mønstrene tas med; resten forkastes (aldri «ryddet»). */
export function buildFacts(raw: RawFacts): RadarFacts {
  const ecosystem = match(RADAR_ECOSYSTEM_PATTERN, typeof raw.ecosystem === "string" ? raw.ecosystem.toLowerCase() : undefined, 40);
  const pkg = match(RADAR_PACKAGE_PATTERN, raw.package, 214);
  const version = match(RADAR_VERSION_PATTERN, raw.version, 64);
  const advisory = match(RADAR_ADVISORY_ID_PATTERN, raw.advisory_id, 80);
  const published = isoInstant(raw.published);
  return Object.freeze({
    ...(ecosystem === undefined ? {} : { ecosystem }),
    ...(pkg === undefined ? {} : { package: ecosystem === "pypi" ? normalizePypi(pkg) : pkg }),
    ...(version === undefined ? {} : { version }),
    ...(advisory === undefined ? {} : { advisory_id: advisory }),
    ...(raw.severity === undefined ? {} : { severity: raw.severity }),
    ...(published === undefined ? {} : { published })
  });
}

/** Alvorlighetsord (CRITICAL/HIGH/MODERATE/MEDIUM/LOW) til den lukkede listen; alt annet er `unknown`. */
export function severityOf(value: unknown): RadarSeverity {
  if (typeof value !== "string" || value.length > 20) return "unknown";
  const word = value.toLowerCase();
  if (word === "critical" || word === "high" || word === "medium" || word === "low") return word;
  return word === "moderate" ? "medium" : "unknown";
}

/** Lineær dybdekontroll FØR `JSON.parse` (parsingen i seg selv er ikke dybdebegrenset): teller `[`/`{` utenfor tekststrenger. */
export function jsonDepthExceeds(body: string, max: number): boolean {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < body.length; i += 1) {
    const c = body.charCodeAt(i);
    if (inString) {
      if (c === 0x5c) i += 1; // omvendt skråstrek: hopp over neste tegn
      else if (c === 0x22) inString = false;
      continue;
    }
    if (c === 0x22) inString = true;
    else if (c === 0x5b || c === 0x7b) {
      depth += 1;
      if (depth > max) return true;
    } else if (c === 0x5d || c === 0x7d) depth -= 1;
  }
  return false;
}

export type JsonOutcome = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly result: RadarAdapterResult };

/** Felles start for JSON-adapterne: størrelse, dybde, syntaks. */
export function parseBoundedJson(body: string): JsonOutcome {
  if (body.length > RADAR_MAX_INPUT_CHARS) return { ok: false, result: failed("too_large") };
  if (jsonDepthExceeds(body, RADAR_MAX_DEPTH)) return { ok: false, result: failed("too_deep") };
  try {
    return { ok: true, value: JSON.parse(body) as unknown };
  } catch {
    return { ok: false, result: failed("malformed") };
  }
}
