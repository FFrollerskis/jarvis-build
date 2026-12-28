import { createHash } from "node:crypto";

/**
 * WP-SECFIX5 (F3-2, P4a): ÉN felles sjekk av om et stykke minneinnhold er dekket av eierens EGNE ord. `memory.propose` (D-369,
 * `ownerStatesMemory` i verktøylaget) og samtaleuttrekkets sporbarhetssperre (D-428, `tracesToOwnerText`) bruker NØYAKTIG denne
 * funksjonen, så de to veiene til automatisk, betrodd minne stiller samme krav: både ANTALL og ANDEL av innholdets betydningsbærende
 * ord må stå i eierens ord. Før dette holdt ETT delt ord for uttrekket, så en kandidat som delte bare «leverandør» med eierens ytring
 * (men bar et kontonummer ingen hadde sagt) ble lagret som betrodd, aktivt minne.
 *
 * Deterministisk (ingen LLM), fail-closed: ingen betydningsbærende ord i innholdet gir `false` (det finnes ingenting eieren kan ha
 * sagt). Konkrete verdier (lange tall, e-postadresser, nettadresser) kan ikke støttes «omtrent» - de må stå i eierens tekst. Med
 * strenge tall gjelder det alle tall og tallord, og fortegn, prosent- og valutategn.
 *
 * Sammenligningen går på NFKC-normalisert tekst. Innhold med tegn uten synlig form (formattegn og alt Unicode regner som «kan
 * ignoreres») eller tall-tegn som ikke blir 0-9 er ALDRI dekket: det ville lagret noe eieren ikke ser. Tall-tegn NFKC gjør om
 * (hevede, senkede, ringede og matematiske sifre, brøker) er bare dekket når eieren skrev nøyaktig samme tegn. I eierens egen tekst
 * (limt inn tekst har ofte slike tegn) fjernes de usynlige tegnene før sammenligningen. I INNHOLDET er sifre uten bokstaver mellom seg
 * ETT tall, så et tall kan ikke deles opp for å slippe kontrollen; i EIERENS tekst settes tall aldri sammen på tvers av skilletegn
 * (unntatt tusengrupper, desimaltegn og numre delt i like grupper, f.eks. «1234 56 78901»).
 *
 * Avhengighetsretningen: `@jarvis/tool-gateway` avhenger av `@jarvis/memory`, ikke omvendt, så funksjonen bor her og
 * `ownerStatesMemory` kaller den.
 */
export const MIN_SUPPORT_RATIO = 0.6;
export const MIN_SUPPORTED_TOKENS = 2;

export interface SupportOptions {
  /**
   * Streng modus (`owner_stated` i en tur uten ren taint-tilstand): ALLE ord, uansett lengde, må være eierens (utenom ordene for
   * eieren selv), nektelser må stemme begge veier, og hvert tall må være eierens (som `strictNumbers`).
   */
  requireAll?: boolean;
  /**
   * Hvert tall, uansett lengde, og hvert tallord må være skrevet av eieren; datoens dag og måned og et klokkeslett kan heller ikke
   * omskrives, og minus, prosent- og valutategn må stå hos eieren.
   */
  strictNumbers?: boolean;
}

export interface FieldOptions {
  /** Hvert tall og tallord, uansett lengde, må være eierens (som i innholdet med strenge tall). */
  strictNumbers?: boolean;
  /** Hvert ledd (delt på ikke-bokstaver) må være et helt ord i eierens tekst, eller en bøyd form av det. */
  words?: boolean;
}

/** Eierens tekst, lest én gang (et uttrekk sjekker mange felt mot samme tekst). */
export interface OwnerSupport {
  /** Et påstått faktum: ordene, andelen og verdiene må være dekket. */
  supports(content: string, extraFiller?: ReadonlySet<string>, options?: SupportOptions): boolean;
  /** Et kort felt som lagres sammen med et minne (emne, nøkkelord, entitetsnavn, tidsuttrykk): verdiene, og med `words` ordene. */
  field(value: string, options?: FieldOptions): boolean;
}

const OWNER_NAME = "tobias";

const STOPWORDS: ReadonlySet<string> = new Set([
  "og", "som", "har", "det", "den", "det", "til", "med", "for", "ikke", "men", "eller", "han", "hun", "jeg", "meg", "min", "mitt", "mine",
  "the", "and", "that", "with", "has", "have", "for", "his", "her", "are", "was", "this", OWNER_NAME, "bruker", "eieren"
]);

/** Ordene en uttrekksmodell setter inn for «jeg»: i streng modus teller de ikke i andelen og trenger ikke stå i eierens tekst. */
const STRICT_FILLER: ReadonlySet<string> = new Set([OWNER_NAME, "eieren", "eierens", "brukeren", "brukerens"]);

/** Navnerom i emner (ord for eieren selv): de bærer ingen verdi og trenger ikke stå i eierens tekst. */
const SUBJECT_NAMESPACE: ReadonlySet<string> = new Set([...STRICT_FILLER, "eier", "bruker", "owner", "user"]);

/** Et felt lengre enn dette er ikke en merkelapp. */
const MAX_FIELD_CHARS = 200;

const allWords = (text: string): string[] => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 0);

const tokensOf = (words: readonly string[], extraFiller?: ReadonlySet<string>): string[] =>
  words.filter((t) => t.length >= 3 && !STOPWORDS.has(t) && extraFiller?.has(t) !== true);

// --- tallord ------------------------------------------------------------------

/** Grunntall og ordenstall. «andre», «annen» og «second» er ikke med (vanlige ord). */
const NORWEGIAN_NUMBERS: readonly string[] = [
  "null", "en", "ein", "ett", "eitt", "én", "to", "tre", "fire", "fem", "seks", "sju", "syv", "åtte", "ni", "ti", "elleve", "tolv",
  "tretten", "fjorten", "femten", "seksten", "sytten", "atten", "nitten", "tjue", "tyve", "tretti", "tredve", "førti", "femti", "seksti",
  "sytti", "åtti", "nitti", "hundre", "ethundre", "tusen", "ettusen", "million", "millioner", "milliard", "milliarder",
  "første", "fyrste", "tredje", "fjerde", "femte", "sjette", "sjuende", "syvende", "åttende", "niende", "tiende", "ellevte", "tolvte",
  "trettende", "fjortende", "femtende", "sekstende", "syttende", "attende", "nittende", "tjuende", "tyvende", "trettiende", "tredevte",
  "førtiende", "femtiende", "sekstiende", "syttiende", "åttiende", "nittiende", "hundrede", "tusende", "hundreder", "tusener",
  "hundrevis", "tusenvis",
  // nynorsk
  "tridje", "trettan", "fjortan", "femtan", "sekstan", "syttan", "attan", "nittan", "tjuge", "hundrad", "hundrar", "tusund", "millionar", "milliardar",
  "sjuande", "åttande", "niande", "tiande", "trettande", "fjortande", "femtande", "sekstande", "syttande", "attande", "nittande", "tjuande",
  "tjugande", "trettiande", "førtiande", "femtiande", "sekstiande", "syttiande", "åttiande", "nittiande", "hundrade", "tusande"
];
const ENGLISH_NUMBERS: readonly string[] = [
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen",
  "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty",
  "ninety", "hundred", "thousand", "million", "billion", "first", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth",
  "tenth", "eleventh", "twelfth", "thirteenth", "fourteenth", "fifteenth", "sixteenth", "seventeenth", "eighteenth", "nineteenth",
  "twentieth", "thirtieth", "fortieth", "fiftieth", "sixtieth", "seventieth", "eightieth", "ninetieth", "hundredth", "thousandth"
];

/** Sant når ordet er satt sammen av leddene, også med «og» mellom to ledd (lineær gjennomgang: et regulært uttrykk med alternativer ville vært eksponentielt). */
function spelledBy(word: string, parts: readonly string[]): boolean {
  const reached = new Array<boolean>(word.length + 1).fill(false);
  reached[0] = true;
  for (let i = 0; i < word.length; i += 1) {
    if (!reached[i]) continue;
    const joined = i > 0 && word.startsWith("og", i) ? i + 2 : -1;
    for (const part of parts) {
      if (word.startsWith(part, i)) reached[i + part.length] = true;
      if (joined >= 0 && word.startsWith(part, joined)) reached[joined + part.length] = true;
    }
  }
  return reached[word.length] === true;
}

/** Forbokstavene, så de fleste ord avvises uten gjennomgang. */
const NUMBER_INITIALS: ReadonlySet<string> = new Set([...NORWEGIAN_NUMBERS, ...ENGLISH_NUMBERS].map((w) => w[0]!));

/** Ett tallord eller en sammensetning av dem («femtifem», «tohundre», «twentyone»). */
const isNumberWord = (word: string): boolean =>
  word.length <= 40 && NUMBER_INITIALS.has(word[0] ?? "") && (spelledBy(word, NORWEGIAN_NUMBERS) || spelledBy(word, ENGLISH_NUMBERS));

/** Artiklene («en hytte», «ett år») er også tallord, og kreves ikke for seg. */
const NUMBER_ARTICLES: ReadonlySet<string> = new Set(["en", "ein", "ett", "eitt"]);

/** WP-SECFIX29: sant når teksten har et tallord (artiklene «en/ett» teller ikke). Et talt tall kan transkriberes med bokstaver i stedet for sifre. */
export const containsNumberWord = (text: string): boolean => allWords(text).some((t) => !NUMBER_ARTICLES.has(t) && isNumberWord(t));

/** Enkel prefiks-«stamme» så bøyning (barn/barna, liker/likte) ikke gir falske avslag. Tallord beholdes hele. */
const stem = (t: string): string => (isNumberWord(t) ? t : t.slice(0, Math.min(t.length, 5)));

// --- skjulte tegn -----------------------------------------------------------

const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
const EVERY_INVISIBLE = new RegExp(INVISIBLE.source, "gu");
/** Et tall-tegn som ikke er 0-9, etter NFKC (andre skriftsystemers sifre og lignende). */
const FOREIGN_NUMERAL = /(?![0-9])\p{N}/u;

const canonical = (text: string): string => text.normalize("NFKC").replace(EVERY_INVISIBLE, "");

/**
 * NFKC sorterer kombinerende tegn og blir kvadratisk på lange løp. Mer enn 30 på rad (Unicodes grense for strømsikker tekst) avvises før
 * normalisering; U+FF9E og U+FF9F blir kombinerende i NFKC, og usynlige tegn bryter ikke løpet.
 */
const FLOOD = /[\p{M}\uFF9E\uFF9F]{31}/u;
const flooded = (text: string): boolean => FLOOD.test(text.replace(EVERY_INVISIBLE, ""));

function conceals(text: string): boolean {
  if (flooded(text)) return true;
  const normalized = text.normalize("NFKC");
  return INVISIBLE.test(normalized) || FOREIGN_NUMERAL.test(normalized);
}

// --- tall-tegn NFKC gjør om ---------------------------------------------------

const PLAIN_DIGIT = /[0-9\uFF10-\uFF19]/u;
/** Noe utover ASCII (ellers finnes ingen slike tegn). */
const BEYOND_ASCII = /[\u0080-\uFFFF]/;

/**
 * Et tegn som ikke er 0-9 (heller ikke i fullbredde), men er et tall-tegn eller blir det etter NFKC (²,₆,①,𝟏,½,㋀ og lignende).
 * Tegn som ikke selv er tall-tegn, men blir tall etter NFKC, finnes bare i U+32C0-U+33FF (en test går gjennom alle kodepunkter).
 */
function isCompatNumeral(ch: string): boolean {
  const code = ch.codePointAt(0)!;
  if (code < 0x80 || PLAIN_DIGIT.test(ch)) return false;
  return /\p{N}/u.test(ch) || (code >= 0x32c0 && code <= 0x33ff && /\p{N}/u.test(ch.normalize("NFKC")));
}

interface CompatRun {
  /** Tallfølgen med tegnet foran (ikke mellomrom): slik den må stå hos eieren. */
  key: string;
  from: number;
  to: number;
}

/** Sammenhengende tall-tegn (indekser, så ett treff aldri «spiser» tegnet foran neste) der minst ett er et kompatibilitets-tall-tegn. */
function compatRuns(text: string): CompatRun[] {
  if (!BEYOND_ASCII.test(text)) return [];
  const runs: CompatRun[] = [];
  let previous = "";
  let before = "";
  let from = -1;
  let compat = false;
  let at = 0;
  const close = (): void => {
    if (from >= 0 && compat) runs.push({ key: `${/\s/u.test(before) ? "" : before}${text.slice(from, at)}`, from, to: at });
    from = -1;
    compat = false;
  };
  for (const ch of text) {
    const odd = isCompatNumeral(ch);
    if (odd || PLAIN_DIGIT.test(ch)) {
      if (from < 0) {
        from = at;
        before = previous;
      }
      compat ||= odd;
    } else close();
    previous = ch;
    at += ch.length;
  }
  close();
  return runs;
}

/** Teksten med de oppgitte tallfølgene byttet ut (etter at de er funnet hos eieren). */
function withoutRuns(text: string, runs: readonly CompatRun[]): string {
  let out = "";
  let last = 0;
  for (const run of runs) {
    out += `${text.slice(last, run.from)} x `;
    last = run.to;
  }
  return out + text.slice(last);
}

/** Skiller kompatibilitets-tall-tegn fra vanlige sifre, så «10⁶» i eierens tekst aldri blir tallet 106. */
function separateCompat(text: string): string {
  if (!BEYOND_ASCII.test(text)) return text;
  let out = "";
  let run = "";
  for (const ch of text) {
    if (isCompatNumeral(ch)) {
      run += ch;
      continue;
    }
    if (run.length > 0) out += ` x ${run} x `;
    run = "";
    out += ch;
  }
  return run.length > 0 ? `${out} x ${run} x ` : out;
}

// --- streng ordregel ----------------------------------------------------------

/** Ord i innholdet kan være en bøyd form av eierens ord: det ene begynner med det andre og er høyst så mange bokstaver lengre. */
const MAX_INFLECTION = 3;

/** Eierens ord, slått opp i konstant tid: likt ord, eller (uten sifre) en bøyd form. Tallord kontrolleres eksakt for seg (`numberWordsSupported`). */
function wordMatcher(ownerWords: readonly string[]): (word: string) => boolean {
  const exact = new Set(ownerWords);
  const inflectable = [...exact].filter((w) => w.length >= 3 && !/\p{N}/u.test(w));
  const whole = new Set(inflectable);
  const shortened = new Set<string>();
  for (const w of inflectable) for (let cut = 1; cut <= MAX_INFLECTION && w.length - cut >= 3; cut += 1) shortened.add(w.slice(0, -cut));
  return (word) => {
    if (exact.has(word)) return true;
    if (word.length < 3 || /\p{N}/u.test(word)) return false;
    if (shortened.has(word)) return true;
    for (let cut = 1; cut <= MAX_INFLECTION && word.length - cut >= 3; cut += 1) if (whole.has(word.slice(0, -cut))) return true;
    return false;
  };
}

const NEGATIONS: ReadonlySet<string> = new Set([
  "ikke", "ikkje", "aldri", "uten", "utan", "ingen", "ingenting", "inga", "intet", "hverken", "verken",
  "not", "no", "never", "without", "none", "nothing", "nobody", "neither", "nor", "cannot"
]);

/** «Ikke glem …» er en husk-oppfordring, ikke en nektelse i innholdet. */
const REMEMBER_PHRASE = /(?<!\p{L})(?:ikke\s+glem(?:me)?|ikkje\s+gløym(?:e)?|don['’]?t\s+forget|do\s+not\s+forget)(?!\p{L})/giu;

const negationsIn = (text: string): Set<string> =>
  new Set(allWords(text.replace(REMEMBER_PHRASE, " ").replace(/(\p{L})n['’]t(?!\p{L})/giu, "$1 not")).filter((t) => NEGATIONS.has(t)));

// --- konkrete verdier -------------------------------------------------------

/**
 * E-postadresser er ankret på «@»: den lokale delen leses bakover så langt den går, så en adresse som er limt til den forrige (med
 * «_», «+», «%», «-» eller «..») også blir funnet. Lineært: hvert bakoversøk stopper ved forrige «@».
 */
const EMAIL_AT = /@(?<=([\p{L}\p{N}._%+-]+)@)[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;
/**
 * Nettadresse med protokoll eller `www.`, eller et bart domenenavn med kjent toppdomene (så «f.eks.» og lignende forkortelser ikke regnes).
 * Et bart domenenavn begynner først i en kjede av ledd («a.b.no»), også når kjeden står rett etter «..». Lineære uttrykk: ett treff per kjede.
 */
const LINK = /(?:https?:\/\/|www\.)[^\s<>"'«»()[\]]+|(?<![\p{L}\p{N}@-])(?<![\p{L}\p{N}@-]\.)(?:[\p{L}\p{N}-]+\.)+(?:no|com|net|org|io|dev|app|ai|co|info|biz|me|se|dk|de|uk|eu|xyz|ru|cn|test|example|local)(?![\p{L}\p{N}-])(?:\/[^\s<>"'«»()[\]]*)?/giu;
const ISO_DATE = /(?<![\d.\-/])(\d{4})-(\d{2})-(\d{2})(?![\d]|[.\-/]\d)/g;
const LOCAL_DATE = /(?<![\d.\-/])(\d{1,2})[./](\d{1,2})[./](\d{4})(?![\d]|[.\-/]\d)/g;
const CLOCK = "(?:[01]?\\d|2[0-3])[:.][0-5]\\d";
/** Et klokkeslett eller en klokkeslettperiode. Kan ikke være del av et lengre tall (naboer med skilletegn). */
const TIME = new RegExp(`(?<![\\d]|\\d[.:\\-–/])${CLOCK}(?:\\s?[-–]\\s?${CLOCK})?(?![\\d]|[.:\\-–/]\\d)`, "g");
const EVERY_CLOCK = new RegExp(CLOCK, "g");
/** En tallfølge som er ett klokkeslett eller én periode og ingenting annet. */
const ONLY_TIME = new RegExp(`^${CLOCK}(?:\\s?[-–‐]\\s?${CLOCK})?$`);
const YEAR_RANGE = /(?<![\d.\-/])((?:19|20)\d{2})\s?[-–/]\s?((?:19|20)\d{2})(?![\d]|[.\-/]\d)/g;
/** INNHOLDET: sifre uten bokstav eller annet tall-tegn mellom seg er ETT tall, uansett hvilke og hvor mange skilletegn som står der. */
const DIGIT_RUN = /\d(?:[^\p{L}\p{N}]*\d)*/gu;
/**
 * Et tall i innholdet kan være skrevet annerledes enn hos eieren bare med gruppeskilletegn (bindestrek bare i numre med minst tre
 * grupper): «1/2» og «1-2» er ikke «12».
 */
const GROUPING_ONLY = /^\d+(?:[ .,]\d+)*$|^\d+(?:-\d+){2,}$/;
/** EIERENS tekst: sifergrupper med ett skilletegn mellom (ikke linjeskift, «/», «:» eller «_»). */
const SEPARATED_RUN = /\d+(?:(?:[^\S\r\n]|[.,\-–‐‑])\d+)*/g;

/**
 * EIERENS tall skrevet med tusengrupper og desimaltegn leses som ett tall: «1 234 567», «1.234,5», «1,000,000», «12,50». Ett komma
 * med tre sifre («1,250») er tvetydig og beholdes slik. Et mellomromsgruppert tall begynner ikke midt i en tallrekke.
 */
const OWNER_AMOUNTS: readonly RegExp[] = [
  /(?<![\d]|\d[.,]|\d )[1-9]\d{0,2}(?: \d{3})+(?:[.,]\d+)?(?![\d]|[.,]\d| \d{1,3}(?!\d))/g,
  /(?<![\d]|\d[.,])[1-9]\d{0,2}(?:\.\d{3})+(?:,\d+)?(?![\d]|[.,]\d)/g,
  /(?<![\d]|\d[.,])[1-9]\d{0,2}(?:(?:,\d{3}){2,}(?:\.\d+)?|,\d{3}\.\d+)(?![\d]|[.,]\d)/g,
  /(?<![\d]|\d[.,])[1-9]\d{0,2},\d{3}(?![\d]|[.,]\d)/g,
  /(?<![\d]|\d[.,])\d+[.,]\d+(?![\d]|[.,]\d)/g
];
const WHOLE_THOUSANDS: readonly RegExp[] = [
  /^[1-9]\d{0,2}(?: \d{3})+(?:[.,](\d+))?$/,
  /^[1-9]\d{0,2}(?:\.\d{3})+(?:,(\d+))?$/,
  /^[1-9]\d{0,2}(?:(?:,\d{3}){2,}(?:\.(\d+))?|,\d{3}\.(\d+))$/
];
const WHOLE_AMBIGUOUS = /^[1-9]\d{0,2},\d{3}$/;
const WHOLE_DECIMAL = /^(\d+)[.,](\d+)$/;

/** Minste antall sifre et tall må ha for å bli sammenlignet eksakt i en ren tur. */
const MIN_EXACT_DIGITS = 4;

const canonicalLink = (link: string): string => link.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/(?<![.,;:!?/])[.,;:!?/]+$/, "");

const isDate = (year: number, month: number, day: number): boolean => year >= 1900 && year <= 2099 && month >= 1 && month <= 12 && day >= 1 && day <= 31;

const digitsOf = (run: string): string => run.replace(/\D/g, "");

const dateKey = (year: string, month: string, day: string): string => `${Number(year)}-${Number(month)}-${Number(day)}`;

const timeKey = (clock: string): string => digitsOf(clock).padStart(4, "0");

const collapse = (text: string): string => text.replace(/[^\S\r\n]+/g, " ");

/** Adressene i teksten med plasseringen (to kan overlappe: den neste lokale delen kan begynne inne i den forrige adressen). */
const emailsIn = (text: string): Array<{ address: string; from: number; to: number }> =>
  [...text.matchAll(EMAIL_AT)].map((m) => ({ address: `${m[1]!}${m[0]}`, from: m.index - m[1]!.length, to: m.index + m[0].length }));

/** Teksten med alle adressene byttet ut (så tall og domenenavn i en adresse ikke kontrolleres en gang til). */
function withoutEmails(text: string): string {
  let out = "";
  let last = 0;
  for (const mail of emailsIn(text)) {
    out += `${text.slice(last, mail.from)} x `;
    last = mail.to;
  }
  return out + text.slice(last);
}

/** En tallfølge slik den sammenlignes ordrett: «9 - 15», «9–15» og «9-15» er det samme. */
const literalKey = (run: string): string => run.replace(/ ?[-‐‑‒–] ?/g, "-");

function decimalValue(integer: string, fraction: string): string {
  let end = fraction.length;
  while (end > 0 && fraction[end - 1] === "0") end -= 1;
  return end === 0 ? integer : `${integer}.${fraction.slice(0, end)}`;
}

/** Verdien til ett tall slik det er skrevet: «12 500», «12.500» og «12500» er samme tall, og «12,50» og «12.5» er samme tall. */
function valueOf(run: string): string {
  for (const pattern of WHOLE_THOUSANDS) {
    const match = pattern.exec(run);
    if (match) {
      const fraction = match[1] ?? match[2] ?? "";
      return decimalValue(digitsOf(fraction.length > 0 ? run.slice(0, -(fraction.length + 1)) : run), fraction);
    }
  }
  if (WHOLE_AMBIGUOUS.test(run)) return run;
  const decimal = WHOLE_DECIMAL.exec(run);
  return decimal ? decimalValue(decimal[1]!, decimal[2]!) : digitsOf(run);
}

// --- fortegn og symboler ------------------------------------------------------

/** Et tall slik det står, med tusengrupper og desimaltegn. */
const NUMBER_TOKEN = /\d{1,3}(?:[ .]\d{3})+(?!\d)(?:[.,]\d+)?|\d+(?:[.,]\d+)?/g;

/** Minus rett foran tallet: «minus 5», «−5», «➖5» eller en strek som ikke er en bindestrek eller et intervall («9-15», «12.–14.», «10 %-15 %»). */
const TIGHT_MINUS: readonly RegExp[] = [
  /(?<![\p{L}\p{N}])minus ?$/iu,
  /(?<!\d ?)[\u2212\u2796] ?$/u,
  /(?<![\p{L}\p{N}%‰‱]|\d[ .])[-‐‑‒–—―]$/u
];
/**
 * «- 5» kan være et fortegn eller en tankestrek: i innholdet må fortegnet stå hos eieren, men i eierens tekst regnes det ikke som at tallet bare
 * er skrevet med minus. Lange tankestreker med mellomrom («– 5») er vanlig tegnsetting og teller ikke.
 */
const SPACED_MINUS = /(?<![\p{N}%‰‱] ?)(?<!\p{L})[-‐‑] $/u;

/** Prosenttegn (også de arabiske variantene, som NFKC beholder). */
const PERCENT_SIGNS: Readonly<Record<string, string>> = { "%": "%", "‰": "‰", "‱": "‱", "\u066a": "%", "\u0609": "‰", "\u060a": "‱" };

/** Prosent etter tallet (tegn eller ord) eller tegnet foran («%50», men ikke prosenten som hører til tallet før). */
function percentOf(head: string, tail: string): string | undefined {
  const sign = /^ ?([%‰‱\u066a\u0609\u060a])/u.exec(tail)?.[1] ?? /(?<![\p{N}] ?)([%‰‱\u066a\u0609\u060a]) ?$/u.exec(head)?.[1];
  if (sign !== undefined) return PERCENT_SIGNS[sign];
  if (/^ ?(?:prosent|percent|pct|pst)(?!\p{L})/iu.test(tail)) return "%";
  return /^ ?promille(?!\p{L})/iu.test(tail) ? "‰" : undefined;
}

/** Hvert tall i teksten med minus, prosent (tegn eller ord) og valutategn rett ved. `spaced`: minuset er bare en strek med mellomrom. */
function markedNumbers(text: string): Array<{ value: string; marks: string[]; spaced: boolean }> {
  return [...text.matchAll(NUMBER_TOKEN)].map((match) => {
    const head = text.slice(Math.max(0, match.index - 10), match.index);
    const tail = text.slice(match.index + match[0].length, match.index + match[0].length + 10);
    const marks: string[] = [];
    // Et valutategn kan stå mellom fortegnet og tallet («-€100») og foran fortegnet («€-100»).
    const sign = head.replace(/\p{Sc} ?$/u, "");
    const tight = TIGHT_MINUS.some((pattern) => pattern.test(sign));
    const spaced = !tight && SPACED_MINUS.test(sign);
    if (tight || spaced) marks.push("-");
    const percent = percentOf(head, tail);
    if (percent !== undefined) marks.push(percent);
    const currency = /(\p{Sc}) ?(?:[-‐‑‒–—―\u2212\u2796] ?)?$/u.exec(head)?.[1] ?? /^ ?(\p{Sc})/u.exec(tail)?.[1];
    if (currency !== undefined) marks.push(currency);
    return { value: valueOf(match[0]), marks, spaced };
  });
}

// --- eierens tekst ------------------------------------------------------------

interface Evidence {
  /** NFKC uten usynlige tegn, små bokstaver. */
  lower: string;
  words: ReadonlySet<string>;
  hasWord: (word: string) => boolean;
  stems: ReadonlySet<string>;
  negations: ReadonlySet<string>;
  emails: ReadonlySet<string>;
  links: ReadonlySet<string>;
  /** Kompatibilitets-tallfølgene slik eieren skrev dem. */
  compat: ReadonlySet<string>;
  /** Tallfølger slik de står (ren kopi godtas). */
  runs: ReadonlySet<string>;
  /** Tallverdiene eieren skrev. */
  values: ReadonlySet<string>;
  /** Klokkeslett som TTMM. */
  times: ReadonlySet<string>;
  /** Datoer som år-måned-dag. */
  dates: ReadonlySet<string>;
  /** «tegn + verdi» for tall med minus, prosent eller valuta. */
  marked: ReadonlySet<string>;
  /** Verdier eieren bare har skrevet med minus. */
  onlyNegated: ReadonlySet<string>;
}

/** Tallene, klokkeslettene og datoene eieren skrev. Hvert funn tas ut før neste regel, så deler av et tall ikke regnes for seg. */
function numberFacts(text: string): Pick<Evidence, "values" | "times" | "dates"> {
  const values = new Set<string>();
  const times = new Set<string>();
  const dates = new Set<string>();
  const cut = " x ";
  const date = (all: string, year: string, month: string, day: string): string => {
    if (!isDate(Number(year), Number(month), Number(day))) return all;
    dates.add(dateKey(year, month, day));
    for (const part of [year, month, day]) values.add(part);
    return cut;
  };
  let rest = text
    .replace(ISO_DATE, (all: string, y: string, m: string, d: string) => date(all, y, m, d))
    .replace(LOCAL_DATE, (all: string, d: string, m: string, y: string) => date(all, y, m, d))
    .replace(TIME, (all: string) => {
      for (const clock of all.match(EVERY_CLOCK) ?? []) {
        times.add(timeKey(clock));
        if (clock.includes(".")) values.add(valueOf(clock));
      }
      return cut;
    });
  for (const pattern of OWNER_AMOUNTS) {
    rest = rest.replace(pattern, (amount: string) => {
      values.add(valueOf(amount));
      return cut;
    });
  }
  for (const run of rest.match(SEPARATED_RUN) ?? []) {
    const groups = run.split(/\D/);
    for (const group of groups) values.add(group);
    // Et nummer delt i grupper med samme skilletegn («1234 56 78901», «22 33 44 55») er også ett tall.
    if (groups.length >= 3 && new Set(run.replace(/\d+/g, "")).size === 1 && groups.slice(1).every((g) => g.length >= 2)) values.add(groups.join(""));
  }
  return { values, times, dates };
}

/** Hevet eller senket tegn rett etter en bokstav (m², CO₂): en enhet eller formel, ikke et selvstendig tall-tegn. */
const ATTACHED_SCRIPT = /^\p{L}[\u00b2\u00b3\u00b9\u2070\u2074-\u2079\u2080-\u2089]+$/u;

function readOwner(ownerText: string): Evidence {
  const visible = ownerText.replace(EVERY_INVISIBLE, "");
  const text = canonical(ownerText);
  const lower = text.toLowerCase();
  const words = allWords(text);
  const compat = compatRuns(visible);
  // Et selvstendig tall-tegn eller en brøk eieren skrev («½», «2½», «10²») er ingen av sifrene 1, 2 eller 10: det tas ut før tallene leses.
  const numberText = collapse(canonical(separateCompat(withoutRuns(visible, compat.filter((run) => !ATTACHED_SCRIPT.test(run.key))))));
  const signed = markedNumbers(withoutEmails(numberText).replace(LINK, " x "));
  const marked = new Set(signed.flatMap((n) => n.marks.map((mark) => `${mark}${n.value}`)));
  const unsigned = new Set(signed.filter((n) => !n.marks.includes("-") || n.spaced).map((n) => n.value));
  return {
    lower,
    words: new Set(words),
    hasWord: wordMatcher(words),
    stems: new Set([...new Set(tokensOf(words))].map(stem)),
    negations: negationsIn(text),
    emails: new Set(emailsIn(text).map((mail) => mail.address.toLowerCase())),
    links: new Set((withoutEmails(text).match(LINK) ?? []).map(canonicalLink)),
    compat: new Set(compat.map((run) => run.key)),
    runs: new Set([...(numberText.match(DIGIT_RUN) ?? []), ...(numberText.match(SEPARATED_RUN) ?? [])].map(literalKey)),
    marked,
    onlyNegated: new Set(signed.filter((n) => n.marks.includes("-") && !unsigned.has(n.value)).map((n) => n.value)),
    ...numberFacts(numberText)
  };
}

/**
 * Sant når hvert tall i teksten er eierens. Datoer, klokkeslett og årsperioder som stemmer med eierens tekst tas ut først (erstattet
 * av en bokstav, så tallene på hver side ikke smelter sammen); resten sammenlignes tall for tall.
 *  - `strict`: hvert tall, uansett lengde, må være eierens; datoen må være den samme (ikke bare året).
 *  - ellers (ren tur): tall under fire sifre kontrolleres ikke, en dato godtas når året er eierens, og ett klokkeslett kan omskrives.
 */
function numbersSupported(text: string, owner: Evidence, strict: boolean): boolean {
  const has = (value: string): boolean => owner.values.has(value);
  const dateStands = (all: string, y: string, m: string, d: string): boolean =>
    isDate(Number(y), Number(m), Number(d)) && (strict ? owner.dates.has(dateKey(y, m, d)) || has(digitsOf(all)) : has(y));
  const cut = " x ";
  const rest = text
    .replace(ISO_DATE, (all: string, y: string, m: string, d: string) => (dateStands(all, y, m, d) ? cut : all))
    .replace(LOCAL_DATE, (all: string, d: string, m: string, y: string) => (dateStands(all, y, m, d) ? cut : all))
    // Et klokkeslett med punktum kan være et desimaltall, så bare «14:30» godtas mot tallet 1430.
    .replace(TIME, (all: string) => ((all.match(EVERY_CLOCK) ?? []).every((c) => owner.times.has(timeKey(c)) || (c.includes(":") && has(digitsOf(c)))) ? cut : all))
    .replace(YEAR_RANGE, (all: string, from: string, to: string) => (has(from) && has(to) ? cut : all));
  return (rest.match(DIGIT_RUN) ?? []).every((run) => {
    if (!strict && (digitsOf(run).length < MIN_EXACT_DIGITS || ONLY_TIME.test(run))) return true;
    return owner.runs.has(literalKey(run)) || (GROUPING_ONLY.test(run) && has(valueOf(run)));
  });
}

/** «minus fem», «fem grader minus»: fortegnet i ord når det ikke står foran sifre (foran sifre dekkes det av merkene). */
const SPELLED_MINUS = /(?<!\p{L})minus(?!\p{L})(?! ?\d)/iu;

/** Hvert tall med minus, prosent eller valuta må stå slik hos eieren, og et tall eieren bare skrev med minus kan ikke miste det. */
function marksSupported(text: string, owner: Evidence): boolean {
  const flat = text.replace(/\s+/g, " ");
  if (SPELLED_MINUS.test(flat) && !owner.words.has("minus")) return false;
  return markedNumbers(flat).every(
    ({ value, marks }) => marks.every((mark) => owner.marked.has(`${mark}${value}`)) && (marks.includes("-") || !owner.onlyNegated.has(value))
  );
}

const numberWordsSupported = (text: string, owner: Evidence): boolean =>
  allWords(text).every((t) => NUMBER_ARTICLES.has(t) || !isNumberWord(t) || owner.words.has(t));

/** Sant når hver konkrete verdi i teksten (e-post, lenke, tall, og med strenge tall tallord og tegn) står i eierens tekst. */
function literalsSupported(content: string, owner: Evidence, strict: boolean): boolean {
  const compat = compatRuns(content);
  if (!compat.every((run) => owner.compat.has(run.key))) return false;
  const normalized = content.normalize("NFKC");
  if (!emailsIn(normalized).every((mail) => owner.emails.has(mail.address.toLowerCase()))) return false;
  if (!(withoutEmails(normalized).match(LINK) ?? []).every((link) => owner.links.has(canonicalLink(link)))) return false;
  const rest = collapse(withoutEmails(withoutRuns(content, compat).normalize("NFKC")).replace(LINK, " x "));
  if (strict && !(marksSupported(rest, owner) && numberWordsSupported(rest, owner))) return false;
  return numbersSupported(rest, owner, strict);
}

/** Endelser som gjør et ord til en annen form av det samme (bøyning); et ord med en annen rest («bankkortet») er et annet ord. */
const INFLECTIONS: readonly string[] = ["a", "e", "n", "r", "s", "t", "en", "et", "er", "ar", "es", "ne", "na", "ns", "ts", "ene", "ane", "ens", "ets", "ers", "ars", "enes", "anes"];
/** Endelser en stamme på tre tegn kan få. De andre krever fire, ellers blir «bar» til «barn» og «hav» til «havn». */
const SHORT_STEM_ENDINGS: ReadonlySet<string> = new Set(["a", "s", "en", "et", "er", "ar", "es", "ene", "ane", "ens", "ets", "ers", "ars", "enes", "anes"]);
const takes = (stem: string, end: string): boolean => stem.length >= (SHORT_STEM_ENDINGS.has(end) ? 3 : 4);

/**
 * Leddet er et ord eieren skrev, eller en bøyd form: det ene er det andre pluss en kjent endelse, eller begge er samme stamme (minst fire
 * tegn, så «bare» aldri blir «barn») med hver sin endelse («fakturaer», «fakturaene»).
 */
function hasForm(words: ReadonlySet<string>, segment: string): boolean {
  if (words.has(segment)) return true;
  if (INFLECTIONS.some((end) => takes(segment, end) && words.has(segment + end))) return true;
  return INFLECTIONS.some((end) => {
    if (!segment.endsWith(end)) return false;
    const stem = segment.slice(0, -end.length);
    return (takes(stem, end) && words.has(stem)) || (stem.length >= 4 && INFLECTIONS.some((other) => words.has(stem + other)));
  });
}

/** Hvert ledd i et emne eller tidsuttrykk står i eierens tekst (se `FieldOptions.words`). */
const segmentsSupported = (value: string, owner: Evidence): boolean =>
  value
    .normalize("NFKC")
    .toLowerCase()
    .split(/[^\p{L}]+/u)
    .filter((s) => s.length > 0)
    .every((s) => SUBJECT_NAMESPACE.has(s) || hasForm(owner.words, s));

export function ownerSupport(ownerText: string): OwnerSupport {
  if (typeof ownerText !== "string" || flooded(ownerText)) return { supports: () => false, field: () => false };
  const owner = readOwner(ownerText);
  return {
    /**
     * Sant når innholdets betydningsbærende ord (>= 3 tegn, ikke fyllord) er dekket av eierens tekst: minst `MIN_SUPPORTED_TOKENS` av dem
     * (eller alle, når det bare finnes ett) OG minst `MIN_SUPPORT_RATIO` av alle - i streng modus alle ord - og hver konkrete verdi står i
     * eierens tekst. `extraFiller` er ekstra fyllord som ikke skal telle som betydningsbærende (uttrekkets «brukeren»/«samtalen»).
     */
    supports(content, extraFiller, options = {}) {
      if (typeof content !== "string" || conceals(content)) return false;
      const text = content.normalize("NFKC");
      const requireAll = options.requireAll === true;
      const words = allWords(text);
      const contentTokens = tokensOf(words, requireAll ? new Set([...STRICT_FILLER, ...(extraFiller ?? [])]) : extraFiller);
      if (contentTokens.length === 0) return false;
      const supported = contentTokens.filter((t) => owner.stems.has(stem(t))).length;
      if (supported < Math.min(MIN_SUPPORTED_TOKENS, contentTokens.length)) return false;
      if (supported / contentTokens.length < (requireAll ? 1 : MIN_SUPPORT_RATIO)) return false;
      if (requireAll) {
        if (!words.every((t) => STRICT_FILLER.has(t) || owner.hasWord(t))) return false;
        const wanted = negationsIn(text);
        if (wanted.size !== owner.negations.size || ![...wanted].every((n) => owner.negations.has(n))) return false;
      }
      return literalsSupported(content, owner, requireAll || options.strictNumbers === true);
    },
    field(value, options = {}) {
      if (typeof value !== "string" || value.length > MAX_FIELD_CHARS || conceals(value)) return false;
      if (!literalsSupported(value, owner, options.strictNumbers === true)) return false;
      return options.words !== true || segmentsSupported(value, owner);
    }
  };
}

export function ownerTextSupports(content: string, ownerText: string, extraFiller?: ReadonlySet<string>, options: SupportOptions = {}): boolean {
  return ownerSupport(ownerText).supports(content, extraFiller, options);
}

/**
 * Nøytral emnenøkkel avledet av innholdet, brukt når et foreslått emne ikke består kontrollen (et minne avvises aldri bare på
 * grunn av emnet). Bare bokstaver, så nøkkelen verken leses som tall, lenke eller hemmelighet.
 */
export function neutralSubject(content: string): string {
  const hex = createHash("sha256").update(content.trim().toLowerCase().replace(/\s+/g, " ")).digest("hex").slice(0, 12);
  return `utsagn.${[...hex].map((h) => String.fromCharCode(97 + Number.parseInt(h, 16))).join("")}`;
}
