/**
 * WP-SECFIX5 (F3-2, P4a): ÉN felles sjekk av om et stykke minneinnhold er dekket av eierens EGNE ord. `memory.propose` (D-369,
 * `ownerStatesMemory` i verktøylaget) og samtaleuttrekkets sporbarhetssperre (D-428, `tracesToOwnerText`) bruker NØYAKTIG denne
 * funksjonen, så de to veiene til automatisk, betrodd minne stiller samme krav: både ANTALL og ANDEL av innholdets betydningsbærende
 * ord må stå i eierens ord. Før dette holdt ETT delt ord for uttrekket, så en kandidat som delte bare «leverandør» med eierens ytring
 * (men bar et kontonummer ingen hadde sagt) ble lagret som betrodd, aktivt minne.
 *
 * Deterministisk (ingen LLM), fail-closed: ingen betydningsbærende ord i innholdet gir `false` (det finnes ingenting eieren kan ha
 * sagt). Konkrete verdier (lange tall, e-postadresser, nettadresser) kan ikke støttes «omtrent» - de må stå i eierens tekst.
 * Avhengighetsretningen: `@jarvis/tool-gateway` avhenger av `@jarvis/memory`, ikke omvendt, så funksjonen bor her og
 * `ownerStatesMemory` kaller den.
 */
export const MIN_SUPPORT_RATIO = 0.6;
export const MIN_SUPPORTED_TOKENS = 2;

export interface SupportOptions {
  /** Streng modus: ALLE betydningsbærende ord må stå i eierens ord (andel 1,0). Brukes for `owner_stated` i en tainted tur. */
  requireAll?: boolean;
}

const STOPWORDS: ReadonlySet<string> = new Set([
  "og", "som", "har", "det", "den", "det", "til", "med", "for", "ikke", "men", "eller", "han", "hun", "jeg", "meg", "min", "mitt", "mine",
  "the", "and", "that", "with", "has", "have", "for", "his", "her", "are", "was", "this", "tobias", "bruker", "eieren"
]);

function tokens(text: string, extraFiller?: ReadonlySet<string>): string[] {
  return text.normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 3 && !STOPWORDS.has(t) && extraFiller?.has(t) !== true);
}

/** Enkel prefiks-«stamme» så bøyning (barn/barna, liker/likte) ikke gir falske avslag. */
const stem = (t: string): string => t.slice(0, Math.min(t.length, 5));

// --- konkrete verdier -------------------------------------------------------

const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;
/** Nettadresse med protokoll eller `www.`, eller et bart domenenavn med kjent toppdomene (så «f.eks.» og lignende forkortelser ikke regnes). */
const LINK = /(?:https?:\/\/|www\.)[^\s<>"'«»()[\]]+|(?<![\p{L}\p{N}.@-])(?:[\p{L}\p{N}-]+\.)+(?:no|com|net|org|io|dev|app|ai|co|info|biz|me|se|dk|de|uk|eu|xyz|ru|cn|test|example|local)(?![\p{L}\p{N}-])(?:\/[^\s<>"'«»()[\]]*)?/giu;
const ISO_DATE = /(?<![\d.\-/])(\d{4})-(\d{2})-(\d{2})(?![\d]|[.\-/]\d)/g;
const LOCAL_DATE = /(?<![\d.\-/])(\d{1,2})[./](\d{1,2})[./](\d{4})(?![\d]|[.\-/]\d)/g;
const CLOCK = "(?:[01]?\\d|2[0-3])[:.][0-5]\\d";
/** Et klokkeslett eller en klokkeslettperiode. Kan ikke være del av et lengre tall (naboer med skilletegn). */
const TIME = new RegExp(`(?<![\\d]|\\d[.:\\-–/])${CLOCK}(?:\\s?[-–]\\s?${CLOCK})?(?![\\d]|[.:\\-–/]\\d)`, "g");
const YEAR_RANGE = /(?<![\d.\-/])((?:19|20)\d{2})\s?[-–/]\s?((?:19|20)\d{2})(?![\d]|[.\-/]\d)/g;
/** Sifre med enkle skilletegn (mellomrom, punktum, komma, bindestrek, skråstrek) mellom regnes som ETT tall. */
const DIGIT_RUN = /\d(?:(?:[^\S\r\n]|[.,\-–‐‑/])?\d)*/g;

/** Minste antall sifre et tall må ha for å bli sammenlignet eksakt. */
const MIN_EXACT_DIGITS = 4;

interface Literals {
  emails: string[];
  links: string[];
  /** Årstall fra datoer og årsperioder. */
  years: string[];
  /** Sifferfølger (skilletegn fjernet) utenom det som alt er tatt over. */
  numbers: string[];
}

const canonicalLink = (link: string): string => link.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/[.,;:!?/]+$/, "");

const isDate = (year: number, month: number, day: number): boolean => year >= 1900 && year <= 2099 && month >= 1 && month <= 12 && day >= 1 && day <= 31;

const digitsOf = (run: string): string => run.replace(/\D/g, "");

/** Plukker ut verdiene i rekkefølge (e-post, lenke, dato, klokkeslett, årsperiode, tall) og fjerner dem underveis så de ikke telles to ganger. */
function extractLiterals(text: string): Literals {
  const literals: Literals = { emails: [], links: [], years: [], numbers: [] };
  let rest = text.normalize("NFKC");
  rest = rest.replace(EMAIL, (mail) => { literals.emails.push(mail.toLowerCase()); return " "; });
  rest = rest.replace(LINK, (link) => { literals.links.push(canonicalLink(link)); return " "; });
  rest = rest.replace(ISO_DATE, (all, y: string, m: string, d: string) => {
    if (!isDate(Number(y), Number(m), Number(d))) return all;
    literals.years.push(y);
    return " ";
  });
  rest = rest.replace(LOCAL_DATE, (all, d: string, m: string, y: string) => {
    if (!isDate(Number(y), Number(m), Number(d))) return all;
    literals.years.push(y);
    return " ";
  });
  rest = rest.replace(TIME, " ");
  rest = rest.replace(YEAR_RANGE, (_all, from: string, to: string) => { literals.years.push(from, to); return " "; });
  for (const run of rest.match(DIGIT_RUN) ?? []) literals.numbers.push(digitsOf(run));
  return literals;
}

/** Sant når hver konkrete verdi i innholdet (e-post, lenke, årstall, tall på minst fire sifre) står i eierens tekst. */
function literalsSupported(content: string, ownerText: string): boolean {
  const wanted = extractLiterals(content);
  const longNumbers = wanted.numbers.filter((n) => n.length >= MIN_EXACT_DIGITS);
  if (wanted.emails.length === 0 && wanted.links.length === 0 && wanted.years.length === 0 && longNumbers.length === 0) return true;
  const owner = extractLiterals(ownerText);
  // eierens tall: både etter uttak av verdiene over og rått (så et årstall inne i en dato eller en periode også teller)
  const raw = ownerText.normalize("NFKC");
  const ownerNumbers = new Set([...owner.numbers, ...owner.years, ...(raw.match(DIGIT_RUN) ?? []).map(digitsOf), ...(raw.match(/\d+/g) ?? [])]);
  return (
    wanted.emails.every((e) => owner.emails.includes(e)) &&
    wanted.links.every((l) => owner.links.includes(l)) &&
    wanted.years.every((y) => ownerNumbers.has(y)) &&
    longNumbers.every((n) => ownerNumbers.has(n))
  );
}

/**
 * Sant når innholdets betydningsbærende ord (>= 3 tegn, ikke fyllord) er dekket av eierens tekst: minst `MIN_SUPPORTED_TOKENS` av dem (eller alle, når
 * det bare finnes ett) OG minst `MIN_SUPPORT_RATIO` av alle - i streng modus alle - og hver konkrete verdi står i eierens tekst. `extraFiller` er ekstra
 * fyllord som ikke skal telle som betydningsbærende i innholdet (uttrekkets «brukeren»/«samtalen»-formuleringer).
 */
export function ownerTextSupports(content: string, ownerText: string, extraFiller?: ReadonlySet<string>, options: SupportOptions = {}): boolean {
  if (typeof content !== "string" || typeof ownerText !== "string") return false;
  const contentTokens = tokens(content, extraFiller);
  if (contentTokens.length === 0) return false;
  const ownerStems = new Set(tokens(ownerText).map(stem));
  const supported = contentTokens.filter((t) => ownerStems.has(stem(t))).length;
  if (supported < Math.min(MIN_SUPPORTED_TOKENS, contentTokens.length)) return false;
  if (supported / contentTokens.length < (options.requireAll === true ? 1 : MIN_SUPPORT_RATIO)) return false;
  return literalsSupported(content, ownerText);
}
