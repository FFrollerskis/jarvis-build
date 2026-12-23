/**
 * WP-SECFIX5 (F3-2, P4a): ÉN felles sjekk av om et stykke minneinnhold er dekket av eierens EGNE ord. `memory.propose` (D-369,
 * `ownerStatesMemory` i verktøylaget) og samtaleuttrekkets sporbarhetssperre (D-428, `tracesToOwnerText`) bruker NØYAKTIG denne
 * funksjonen, så de to veiene til automatisk, betrodd minne stiller samme krav: både ANTALL og ANDEL av innholdets betydningsbærende
 * ord må stå i eierens ord. Før dette holdt ETT delt ord for uttrekket, så en kandidat som delte bare «leverandør» med eierens ytring
 * (men bar et kontonummer ingen hadde sagt) ble lagret som betrodd, aktivt minne.
 *
 * Deterministisk (ingen LLM), fail-closed: ingen betydningsbærende ord i innholdet gir `false` (det finnes ingenting eieren kan ha
 * sagt). Konkrete verdier (lange tall, e-postadresser, nettadresser) kan ikke støttes «omtrent» - de må stå i eierens tekst.
 *
 * Sammenligningen går på NFKC-normalisert tekst. Innhold med tegn uten synlig form (formattegn og alt Unicode regner som «kan
 * ignoreres») eller tall-tegn utenom 0-9 er ALDRI dekket: det ville lagret noe eieren ikke ser. I eierens egen tekst (limt inn
 * tekst har ofte slike tegn) fjernes de usynlige tegnene før sammenligningen. Sifre som ikke er skilt av bokstaver er ETT tall,
 * uansett hvilke og hvor mange skilletegn som står mellom dem, så et tall kan ikke deles opp for å slippe kontrollen.
 *
 * Avhengighetsretningen: `@jarvis/tool-gateway` avhenger av `@jarvis/memory`, ikke omvendt, så funksjonen bor her og
 * `ownerStatesMemory` kaller den.
 */
export const MIN_SUPPORT_RATIO = 0.6;
export const MIN_SUPPORTED_TOKENS = 2;

export interface SupportOptions {
  /**
   * Streng modus (`owner_stated` i en tur uten ren taint-tilstand): ALLE ord, uansett lengde, må være eierens, nektelser må
   * stemme begge veier, og hvert tall må være eierens (som `strictNumbers`).
   */
  requireAll?: boolean;
  /** Hvert tall, uansett lengde, må være skrevet av eieren; datoens dag og måned og et klokkeslett kan heller ikke omskrives. */
  strictNumbers?: boolean;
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

// --- skjulte tegn -----------------------------------------------------------

const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
const EVERY_INVISIBLE = new RegExp(INVISIBLE.source, "gu");
/** Et tall-tegn som ikke er 0-9, etter NFKC (andre skriftsystemers sifre, ringede sifre og lignende). */
const FOREIGN_NUMERAL = /(?![0-9])\p{N}/u;

const canonical = (text: string): string => text.normalize("NFKC").replace(EVERY_INVISIBLE, "");

function conceals(text: string): boolean {
  const normalized = text.normalize("NFKC");
  return INVISIBLE.test(normalized) || FOREIGN_NUMERAL.test(normalized);
}

// --- streng ordregel ----------------------------------------------------------

const allWords = (text: string): string[] => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 0);

/** Samme ord: like, eller (uten sifre) det ene begynner med det andre og er bare få bokstaver lengre (bøyning). */
const sameWord = (a: string, b: string): boolean =>
  a === b || (!/\p{N}/u.test(a + b) && Math.min(a.length, b.length) >= 3 && Math.abs(a.length - b.length) <= 3 && (a.startsWith(b) || b.startsWith(a)));

/** Ordene en uttrekksmodell setter inn for «jeg»; de trenger ikke stå i eierens tekst. */
const STRICT_FILLER: ReadonlySet<string> = new Set(["eieren", "eierens", "brukeren", "brukerens"]);

const NEGATIONS: ReadonlySet<string> = new Set([
  "ikke", "ikkje", "aldri", "uten", "utan", "ingen", "ingenting", "inga", "intet", "hverken", "verken",
  "not", "no", "never", "without", "none", "nothing", "nobody", "neither", "nor", "cannot"
]);

/** «Ikke glem …» er en husk-oppfordring, ikke en nektelse i innholdet. */
const REMEMBER_PHRASE = /(?<!\p{L})(?:ikke\s+glem(?:me)?|ikkje\s+gløym(?:e)?|don['’]?t\s+forget|do\s+not\s+forget)(?!\p{L})/giu;

const negationsIn = (text: string): Set<string> =>
  new Set(allWords(text.replace(REMEMBER_PHRASE, " ").replace(/(\p{L})n['’]t(?!\p{L})/giu, "$1 not")).filter((t) => NEGATIONS.has(t)));

/** Hvert ord i innholdet er eierens, og de samme nektelsene finnes i begge (ord for ord, ikke rekkefølge eller rekkevidde). */
function strictWordsSupported(content: string, owner: string): boolean {
  const ownerWords = allWords(owner);
  if (!allWords(content).every((t) => STRICT_FILLER.has(t) || ownerWords.some((w) => sameWord(t, w)))) return false;
  const wanted = negationsIn(content);
  const said = negationsIn(owner);
  return wanted.size === said.size && [...wanted].every((n) => said.has(n));
}

// --- konkrete verdier -------------------------------------------------------

const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;
/** Nettadresse med protokoll eller `www.`, eller et bart domenenavn med kjent toppdomene (så «f.eks.» og lignende forkortelser ikke regnes). */
const LINK = /(?:https?:\/\/|www\.)[^\s<>"'«»()[\]]+|(?<![\p{L}\p{N}.@-])(?:[\p{L}\p{N}-]+\.)+(?:no|com|net|org|io|dev|app|ai|co|info|biz|me|se|dk|de|uk|eu|xyz|ru|cn|test|example|local)(?![\p{L}\p{N}-])(?:\/[^\s<>"'«»()[\]]*)?/giu;
const ISO_DATE = /(?<![\d.\-/])(\d{4})-(\d{2})-(\d{2})(?![\d]|[.\-/]\d)/g;
const LOCAL_DATE = /(?<![\d.\-/])(\d{1,2})[./](\d{1,2})[./](\d{4})(?![\d]|[.\-/]\d)/g;
const CLOCK = "(?:[01]?\\d|2[0-3])[:.][0-5]\\d";
/** Et klokkeslett eller en klokkeslettperiode. Kan ikke være del av et lengre tall (naboer med skilletegn). */
const TIME = new RegExp(`(?<![\\d]|\\d[.:\\-–/])${CLOCK}(?:\\s?[-–]\\s?${CLOCK})?(?![\\d]|[.:\\-–/]\\d)`, "g");
const EVERY_CLOCK = new RegExp(CLOCK, "g");
/** En tallfølge som er ett klokkeslett eller én periode og ingenting annet. */
const ONLY_TIME = new RegExp(`^${CLOCK}(?:\\s?[-–‐]\\s?${CLOCK})?$`);
const YEAR_RANGE = /(?<![\d.\-/])((?:19|20)\d{2})\s?[-–/]\s?((?:19|20)\d{2})(?![\d]|[.\-/]\d)/g;
/** Sifre uten bokstav eller annet tall-tegn mellom seg er ETT tall, uansett hvilke og hvor mange skilletegn som står der. */
const DIGIT_RUN = /\d(?:[^\p{L}\p{N}]*\d)*/gu;
/** Vanlig gruppering (høyst ett skilletegn mellom sifrene): brukes i tillegg for eierens tekst, så et tall med tekst rett etter seg ikke mistes. */
const GROUPED_RUN = /\d(?:(?:[^\S\r\n]|[.,\-–‐‑/])?\d)*/g;

/** Minste antall sifre et tall må ha for å bli sammenlignet eksakt i en ren tur. */
const MIN_EXACT_DIGITS = 4;

const canonicalLink = (link: string): string => link.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/[.,;:!?/]+$/, "");

const isDate = (year: number, month: number, day: number): boolean => year >= 1900 && year <= 2099 && month >= 1 && month <= 12 && day >= 1 && day <= 31;

const digitsOf = (run: string): string => run.replace(/\D/g, "");

const dateKey = (year: string, month: string, day: string): string => `${Number(year)}-${Number(month)}-${Number(day)}`;

const timeKey = (clock: string): string => digitsOf(clock).padStart(4, "0");

interface NumberFacts {
  /** Tallene eieren skrev: hele tallfølger (skilletegn fjernet) og hver enkeltgruppe. */
  numbers: Set<string>;
  /** Klokkeslett som TTMM. */
  times: Set<string>;
  /** Datoer som år-måned-dag. */
  dates: Set<string>;
}

function numberFacts(owner: string): NumberFacts {
  const numbers = new Set([...(owner.match(DIGIT_RUN) ?? []).map(digitsOf), ...(owner.match(GROUPED_RUN) ?? []).map(digitsOf), ...(owner.match(/\d+/g) ?? [])]);
  const times = new Set((owner.match(TIME) ?? []).flatMap((range) => (range.match(EVERY_CLOCK) ?? []).map(timeKey)));
  const dates = new Set<string>();
  for (const [, y, m, d] of owner.matchAll(ISO_DATE)) if (isDate(Number(y), Number(m), Number(d))) dates.add(dateKey(y!, m!, d!));
  for (const [, d, m, y] of owner.matchAll(LOCAL_DATE)) if (isDate(Number(y), Number(m), Number(d))) dates.add(dateKey(y!, m!, d!));
  return { numbers, times, dates };
}

/**
 * Sant når hvert tall i teksten er eierens. Datoer, klokkeslett og årsperioder som stemmer med eierens tekst tas ut først (erstattet
 * av en bokstav, så tallene på hver side ikke smelter sammen); resten sammenlignes tall for tall.
 *  - `strict`: hvert tall, uansett lengde, må være eierens; datoen må være den samme (ikke bare året).
 *  - ellers (ren tur): tall under fire sifre kontrolleres ikke, en dato godtas når året er eierens, og ett klokkeslett kan omskrives.
 */
function numbersSupported(text: string, owner: string, strict: boolean): boolean {
  const facts = numberFacts(owner);
  const written = (digits: string): boolean => facts.numbers.has(digits);
  const dateStands = (all: string, y: string, m: string, d: string): boolean =>
    isDate(Number(y), Number(m), Number(d)) && (strict ? facts.dates.has(dateKey(y, m, d)) || written(digitsOf(all)) : written(y));
  const cut = " x ";
  const rest = text
    .replace(ISO_DATE, (all: string, y: string, m: string, d: string) => (dateStands(all, y, m, d) ? cut : all))
    .replace(LOCAL_DATE, (all: string, d: string, m: string, y: string) => (dateStands(all, y, m, d) ? cut : all))
    .replace(TIME, (all: string) => ((all.match(EVERY_CLOCK) ?? []).every((c) => facts.times.has(timeKey(c)) || written(digitsOf(c))) ? cut : all))
    .replace(YEAR_RANGE, (all: string, from: string, to: string) => (written(from) && written(to) ? cut : all));
  return (rest.match(DIGIT_RUN) ?? []).every((run) => {
    const digits = digitsOf(run);
    if (!strict && (digits.length < MIN_EXACT_DIGITS || ONLY_TIME.test(run))) return true;
    return written(digits);
  });
}

/** Sant når hver konkrete verdi i innholdet (e-post, lenke, tall) står i eierens tekst. Begge tekster er normalisert. */
function literalsSupported(content: string, owner: string, strict: boolean): boolean {
  const emails = new Set((owner.match(EMAIL) ?? []).map((mail) => mail.toLowerCase()));
  const links = new Set((owner.replace(EMAIL, " x ").match(LINK) ?? []).map(canonicalLink));
  let known = true;
  const rest = content
    .replace(EMAIL, (mail) => { known &&= emails.has(mail.toLowerCase()); return " x "; })
    .replace(LINK, (link) => { known &&= links.has(canonicalLink(link)); return " x "; });
  return known && numbersSupported(rest, owner, strict);
}

/**
 * Sant når hvert tall i et kort felt (emne, nøkkelord, entitetsnavn, tidsuttrykk) er eierens - uansett lengde - og feltet ikke bærer
 * tegn uten synlig form. Ord kontrolleres ikke: et slikt felt er en merkelapp, ikke en påstand.
 */
export function ownerNumbersSupport(field: string, ownerText: string): boolean {
  if (typeof field !== "string" || typeof ownerText !== "string" || conceals(field)) return false;
  return numbersSupported(field.normalize("NFKC"), canonical(ownerText), true);
}

/**
 * Sant når innholdets betydningsbærende ord (>= 3 tegn, ikke fyllord) er dekket av eierens tekst: minst `MIN_SUPPORTED_TOKENS` av dem (eller alle, når
 * det bare finnes ett) OG minst `MIN_SUPPORT_RATIO` av alle - i streng modus alle ord - og hver konkrete verdi står i eierens tekst. `extraFiller` er ekstra
 * fyllord som ikke skal telle som betydningsbærende i innholdet (uttrekkets «brukeren»/«samtalen»-formuleringer).
 */
export function ownerTextSupports(content: string, ownerText: string, extraFiller?: ReadonlySet<string>, options: SupportOptions = {}): boolean {
  if (typeof content !== "string" || typeof ownerText !== "string" || conceals(content)) return false;
  const text = content.normalize("NFKC");
  const owner = canonical(ownerText);
  const contentTokens = tokens(text, extraFiller);
  if (contentTokens.length === 0) return false;
  const ownerStems = new Set(tokens(owner).map(stem));
  const supported = contentTokens.filter((t) => ownerStems.has(stem(t))).length;
  if (supported < Math.min(MIN_SUPPORTED_TOKENS, contentTokens.length)) return false;
  if (supported / contentTokens.length < (options.requireAll === true ? 1 : MIN_SUPPORT_RATIO)) return false;
  if (options.requireAll === true && !strictWordsSupported(text, owner)) return false;
  return literalsSupported(text, owner, options.requireAll === true || options.strictNumbers === true);
}
