import { CARD_AMOUNT_KEYS, CARD_RECIPIENT_KEYS, CARD_TARGET_KEYS } from "./card-keys.ts";
import { scanForSecrets } from "./secret-scan.ts";

/**
 * WP-D4 (gjennomgang av PR #315, M4): ÉN renser for tekst som en MODELL har skrevet og som vises til eieren (AI-rådets forventede effekt og risikosammendrag - i bekreftelseskortet og i chat-svaret), og for
 * parameterverdier som vises på samme sted. Før dette fjernet rensingen bare ASCII-kontrolltegn: U+202E (bidi-overstyring), U+2066-2069 (isolater), U+200B (nullbredde), tag-tegn, markdown
 * (`[trykk her](https://evil…)`, `![x](http://evil/p.png)`) og rå HTML (`<img onerror=…>`) kom rett gjennom og ble vist i en tekst eieren leser rett før han godkjenner en handling.
 *
 * To nivåer, begge rene funksjoner uten I/O:
 *  - `sanitizeDisplayText`: STRENG, for modellens egen prosa. Resultatet er ren tekst: NFKC-normalisert (fullbredde-/ligatur-/kompatibilitetstegn faller til vanlig form), alle usynlige tegn og kontrolltegn borte (`\p{C}`: Cc, Cf inkl.
 *    bidi/nullbredde/tag-tegn, Cs, Co, Cn; linje-/avsnittsskilletegn og alle mellomrom blir ett vanlig mellomrom), lenker (`skjema://…`, `www.…`) fjernet, markdown-/HTML-tegn (`[]()<>` ` * _ # ! | \`) og HTML-entiteter
 *    nøytralisert, lange rekker av kombinerende tegn (zalgo) kappet til to, hemmeligheter redigert bort, og kappet på KODEPUNKTGRENSE (aldri midt i et surrogatpar, som Postgres jsonb ville avvist).
 *  - `sanitizeParameterValue`: for en parameterverdi som er DEL AV selve handlingen (mottaker, mål, tittel). Beholder verdien lesbar (lenker, `_`, `#`) og fjerner bare det som kan bli en lenke, et bilde eller et HTML-element
 *    (`[]()<>` og backtick). Skjulte tegn skal aldri nå hit - porten avviser slike parametere (`containsHiddenCharacters`) i stedet for å vise dem «renset», for da ville eieren godkjenne noe annet enn det som utføres.
 *
 * Begge er IDEMPOTENTE (rådet renser teksten, og porten renser den en gang til - de må gi samme tekst): trinnene gjentas til teksten er stabil, og hemmelighetsskanningen kjører på den ferdig rensede teksten (å fjerne et
 * tegn kan lage en ny hemmelighetslignende sekvens av resten). Låst av `modules/core/test/wpd4-display-text.test.ts` (inkl. fuzz).
 */

/** Hvor mye av en (ubetrodd, potensielt enorm) streng som i det hele tatt leses: `max × faktor`. Holder normalisering og regex-arbeid begrenset uansett hva modellen leverer. */
const INPUT_FACTOR = 8;
const MAX_ROUNDS = 6;

const SPACE_LIKE = /[\p{Zs}\p{Zl}\p{Zp}\t\n\r\v\f\u0085]+/gu;
const INVISIBLE_OR_CONTROL = /\p{C}/gu;
// Uten \b: «7http://…» og «xwww.…» skal ikke slippe gjennom fordi tegnet foran er et ordtegn.
const LINK_LIKE = /[a-z][a-z0-9+.-]{1,20}:\/\/\S*|www\.\S+/gi;
const STRICT_MARKUP = /[[\]()<>`*_#!|\\]/g;
const LINK_MARKUP = /[[\]()<>`]/g;
const ENTITY_START = /&(?=#?\w{1,12};)/g;
const ENTITY_TEST = /&(?=#?\w{1,12};)/;
const MARK_RUN = /(\p{M}{2})\p{M}+/gu;
const LEADING_MARK = /(^|\s)\p{M}+/gu;

/**
 * Fjerner `&` som innleder en HTML-entitet (`&lt;`, `&#60;`, `&#x3c;`). Å fjerne en kan lage en NY entitet av resten (`&ab&cd;` → `&abcd;`), så det gjentas til ingen er igjen (hver runde forkorter teksten). Et vanlig
 * «&» («Smith & Wesson», «R&D») er ikke innledningen til en entitet og røres ikke.
 */
function neutralizeEntities(text: string): string {
  let out = text;
  for (let i = 0; i < 32 && ENTITY_TEST.test(out); i++) out = out.replace(ENTITY_START, "");
  return ENTITY_TEST.test(out) ? out.replace(/&/g, "") : out;
}

/**
 * WP-HARD1 (T1b DA-1): kutter til høyst `maxUnits` UTF-16-ENHETER uten å dele et surrogatpar. `text.slice(0, n)` midt i et par (en emoji nøyaktig ved kuttgrensen) gir et ENSOMT surrogat: ugyldig UTF-8/JSON og `request_digest_invalid:lone_surrogate`
 * når teksten når en forespørsels-digest (`telegram.notify` i `enforce`). Grensen er i UTF-16-enheter (ikke kodepunkter) fordi mottakerens skjema (`telegram.notify`: maks 4 000) teller enheter. Ingen `…`: kalleren avgjør markeringen.
 * Et surrogat som allerede er ensomt i INNDATA røres ikke (kun det kuttet selv kan lage et nytt).
 */
export function clipUtf16Safe(text: string, maxUnits: number): string {
  const max = Math.max(0, Math.trunc(maxUnits));
  if (text.length <= max) return text;
  let end = max;
  if (end > 0 && isHighSurrogateUnit(text.charCodeAt(end - 1)) && isLowSurrogateUnit(text.charCodeAt(end))) end -= 1;
  return text.slice(0, end);
}
const isHighSurrogateUnit = (unit: number): boolean => unit >= 0xd800 && unit <= 0xdbff;
const isLowSurrogateUnit = (unit: number): boolean => unit >= 0xdc00 && unit <= 0xdfff;

/** Kappet på KODEPUNKTER (ikke UTF-16-enheter), med `…` som siste tegn. Aldri en halv surrogat. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const points = Array.from(text);
  if (points.length <= max) return text;
  return `${points.slice(0, Math.max(0, max - 1)).join("")}…`;
}

/**
 * Mellomrom først (TAB/LF/CR/NEL/U+2028/U+2029 blir ett mellomrom), deretter ALT usynlig bort. NFKC gjentas til teksten er stabil: å fjerne et usynlig tegn (f.eks. et tag-tegn mellom «m» og en aksent) kan gjøre at resten
 * først NÅ lar seg komponere.
 */
function visibleOnly(input: string, normalize: boolean): string {
  let text = input;
  for (let i = 0; i < 4; i++) {
    const before = text;
    if (normalize) text = text.normalize("NFKC");
    text = text.replace(SPACE_LIKE, " ").replace(INVISIBLE_OR_CONTROL, "");
    if (text === before) break;
  }
  return text;
}

/**
 * Skanningen kjører FØR markup fjernes (mønstrene trenger `_` i `ghp_…` og `-` i `sk-…`), på tekst uten usynlige tegn (nullbredde inni en nøkkel skjuler den ikke). Redigeringsmerket `[REDACTED:type]` har selv markup-tegn
 * og et nøkkelord (`token`, `secret`) som skanneren ville reagert på i neste runde - det byttes derfor til det nøytrale ordet «REDACTED» før videre rensing, ellers konvergerer ikke renseren.
 */
const redact = (text: string): string => scanForSecrets(text).text.replace(/\[REDACTED:[^\]]*\]/g, "REDACTED");

function strictRound(input: string): string {
  const stripped = redact(visibleOnly(input, true)).replace(LINK_LIKE, "lenke-fjernet").replace(STRICT_MARKUP, " ");
  return neutralizeEntities(stripped).replace(MARK_RUN, "$1").replace(LEADING_MARK, "$1").replace(/\s+/g, " ").trim();
}

/**
 * WP-SECFIX1 fiksrunde 1 (F11): på et kort skal redigeringen aldri skjule EFFEKTEN (hvor handlingen går, og hva som står rundt hemmeligheten).
 *  - En nettadresse der skanneren finner en hemmelighet beholder skjema og vert og får resten byttet mot `/REDACTED` (påloggingsdelen før `@` er borte): `https://<vert>/REDACTED`.
 *    WP-SECFIX1 fiksrunde 2 (F1): verten som vises er den en klient FAKTISK bruker (`new URL(...)`: småbokstaver, IDN som punycode, port bare når den ikke er standard), aldri en vert utledet av tekstmønster. Er adressen ikke entydig
 *    (kan tolkes ulikt av ulike klienter, kan ikke parses, eller har ingen vert) vises HELE adressen som `REDACTED`: tvil = ingenting vises.
 *  - Et PEM-hode for en privat nøkkel UTEN slutt redigerer hodet og de påfølgende rene base64-linjene, ikke resten av feltet (skanneren redigerer ellers alt til slutten av inndata). Et komplett blokk (med slutt) redigeres som helhet av skanneren.
 */
const URL_TOKEN = /[a-z][a-z0-9+.-]{1,20}:\/\/[^\s"'<>`]+/gi;
/** Omvendt skråstrek, mellomrom og kontroll-/formattegn gjør en adresse uentydig. De to siste har `visibleOnly` alt fjernet før denne koden kjører; sjekken står likevel her så funksjonen er trygg uten den forutsetningen. */
const UNCLEAR_URL_CHARS = /[\\\s\p{C}]/u;
/**
 * Verten kortet viser for en adresse som inneholder en hemmelighet, eller `null` når adressen ikke er entydig. Entydig = ingen tegn fra `UNCLEAR_URL_CHARS`, høyst ÉN `@` før første `/` etter skjemaet (påloggingsdelen er aldri med i visningen),
 * `new URL` aksepterer adressen, og verten er ikke tom.
 */
function urlHostForCard(token: string): string | null {
  if (UNCLEAR_URL_CHARS.test(token)) return null;
  const authorityStart = token.indexOf("://") + 3;
  const firstSlash = token.indexOf("/", authorityStart);
  const authorityArea = firstSlash === -1 ? token.slice(authorityStart) : token.slice(authorityStart, firstSlash);
  if (authorityArea.split("@").length > 2) return null;
  try {
    const url = new URL(token);
    return url.host === "" ? null : `${url.protocol}//${url.host}/REDACTED`;
  } catch {
    return null;
  }
}
function keepUrlHosts(text: string): string {
  return text.replace(URL_TOKEN, (token) => (scanForSecrets(token).findings.length === 0 ? token : (urlHostForCard(token) ?? "REDACTED")));
}
// Linjeskift er allerede blitt til mellomrom når dette kjøres (`visibleOnly`), så nøkkellinjene skilles av blanke.
const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----(?:\s+[A-Za-z0-9+/=]{16,}(?=\s|$))*/g;
const PEM_END = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/;
function neutralizeUnterminatedPem(text: string): string {
  return text.replace(PEM_BEGIN, (match, offset: number) => (PEM_END.test(text.slice(offset + match.length)) ? match : "REDACTED"));
}
const redactForCard = (text: string): string => redact(neutralizeUnterminatedPem(keepUrlHosts(text)));

function parameterRound(input: string): string {
  return neutralizeEntities(redactForCard(visibleOnly(input, false)).replace(LINK_MARKUP, " ")).replace(/\s+/g, " ").trim();
}

function toFixpoint(raw: string, max: number, round: (text: string) => string): string {
  let text = raw.length > max * INPUT_FACTOR ? raw.slice(0, max * INPUT_FACTOR) : raw;
  for (let i = 0; i < MAX_ROUNDS; i++) {
    const next = round(text);
    if (next === text) break;
    text = next;
  }
  // Kappingen kan lage ny kontekst ved snittflaten («password: REDACTE…»), og NFKC gjør `…` til «...»: rens den kappede teksten på nytt til kapp + rens er stabile (ellers ville rådets og portens rensing gitt ulik tekst).
  let out = cut(text, max);
  for (let i = 0; i < MAX_ROUNDS; i++) {
    const next = cut(round(out), max);
    if (next === out) break;
    out = next;
  }
  return out;
}

/** Modellens egen tekst som vises til eieren: ren tekst på maks `max` tegn. Ikke-strenger gir tom streng. */
export function sanitizeDisplayText(raw: unknown, max: number): string {
  if (typeof raw !== "string" || !(max > 0)) return "";
  return toFixpoint(raw, max, strictRound);
}

/** En parameterverdi som er del av selve handlingen: lesbar, men kan aldri bli en lenke, et bilde eller et HTML-element i en visning. */
export function sanitizeParameterValue(raw: unknown, max: number): string {
  if (typeof raw !== "string" || !(max > 0)) return "";
  return toFixpoint(raw, max, parameterRound);
}

/**
 * WP-SECFIX29: sant når hemmelighetsskanneren treffer i råverdien, eller når `sanitizeParameterValue` i noen runde ville erstattet noe med «REDACTED» (å fjerne `()<>[]` kan sette en hemmelighet sammen av biter). Da kan et kort ikke vise verdien ordrett.
 */
export function cardWouldRedact(raw: string): boolean {
  if (scanForSecrets(raw).findings.length > 0) return true;
  let text = raw;
  for (let i = 0; i < MAX_ROUNDS; i++) {
    const visible = visibleOnly(text, false);
    if (redactForCard(visible) !== visible) return true;
    const next = parameterRound(text);
    if (next === text) break;
    text = next;
  }
  return false;
}

// eslint-disable-next-line no-control-regex -- kontroll- og formattegn er nettopp det som skal oppdages
const HIDDEN = /[\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u;

/**
 * Inneholder verdien (rekursivt, nøkler OG strenger) usynlige/styrende tegn: bidi-overstyring/-isolater, nullbredde, tag-tegn, andre format-tegn, private-bruk, løse surrogater eller kontrolltegn (TAB/LF/CR er tillatt i
 * lengre tekster)? Slike tegn har ingen plass i en parameter et råd foreslår, og de gjør at det eieren leser ikke er det som utføres. Begrenset dybde/antall noder - for stor eller for dyp struktur regnes som «ja» (fail-closed).
 */
export function containsHiddenCharacters(value: unknown): boolean {
  return findCardCharacterProblem(value) !== null;
}

/**
 * WP-SECFIX1 fiksrunde 1 (F8): tegn som er usynlige eller nesten usynlige uten å ligge i `Cf`: fyll-tegn (hangul U+3164, U+FFA0, U+115F, U+1160), blank braille (U+2800), combining grapheme joiner (U+034F), khmer-vokaler uten visning
 * (U+17B4, U+17B5), mongolske velgere (U+180B-U+180F) og variasjonsvelgere (U+FE00-U+FE0F, U+E0100-U+E01EF). U+FE0F tillates separat, og bare rett etter et piktogram.
 * Fiksrunde 2 (F9): khitansk fyll-tegn (U+16FE4), tifinaghsk konsonantforbinder (U+2D7F) og musikalsk null-notehode (U+1D159) vises ikke i vanlige skrifter og ligger ikke i `Cf`. Listen er eksplisitt og ikke uttømmende:
 * et nytt tegn uten visning føres inn her med en test.
 */
const EXTRA_INVISIBLE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x115f, 0x1160], [0x034f, 0x034f], [0x17b4, 0x17b5], [0x180b, 0x180f], [0x2800, 0x2800], [0x3164, 0x3164], [0xffa0, 0xffa0], [0xfe00, 0xfe0f], [0xe0100, 0xe01ef],
  [0x16fe4, 0x16fe4], [0x2d7f, 0x2d7f], [0x1d159, 0x1d159]
];
/** Kodepunktene stå som tall i kilden (aldri som selve tegnene): ingen usynlige tegn i filen. */
const hasExtraInvisible = (text: string): boolean => {
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (EXTRA_INVISIBLE_RANGES.some(([lo, hi]) => code >= lo && code <= hi)) return true;
  }
  return false;
};
const UNASSIGNED = /\p{Cn}/u;
const MARK_RUN_TOO_LONG = /\p{M}{4,}/u;
const PICTOGRAPH = /^\p{Extended_Pictographic}$/u;
const ZWJ = 0x200d;
const VS16 = 0xfe0f;
const isSkinTone = (code: number): boolean => code >= 0x1f3fb && code <= 0x1f3ff;

export type CardCharacterProblem = "hidden_characters" | "too_complex_for_card";

/**
 * Er teksten trygg å vise ordrett? ZWJ (U+200D) er lov KUN mellom to piktogrammer (familie-/yrkes-emoji, med VS16 eller hudtone foran) og aldri når `noJoiner` er satt (mottaker-, mål- og beløpsfelt); VS16 er lov bare rett etter et piktogram.
 * Resten av `Cf` (LRM/RLM, bidi, nullbredde, tag-tegn), kontrolltegn, private-bruk, løse surrogater, linje-/avsnittsskilletegn, `EXTRA_INVISIBLE`, ikke-tilordnede kodepunkter (`Cn`) og mer enn tre kombinerende tegn på rad avvises.
 * LRM/RLM avvises fortsatt (kjent begrensning: tekst med bare høyre-til-venstre-skrift kan ikke godkjennes via kortet når den trenger dem).
 */
function stringIsVisible(text: string, noJoiner: boolean): boolean {
  const points = Array.from(text, (ch) => ch.codePointAt(0)!);
  const kept: number[] = [];
  for (let i = 0; i < points.length; i++) {
    const code = points[i]!;
    if (code === ZWJ) {
      if (noJoiner) return false;
      let before = i - 1;
      if (before >= 0 && (points[before] === VS16 || isSkinTone(points[before]!))) before -= 1;
      const after = points[i + 1];
      if (before < 0 || after === undefined || !PICTOGRAPH.test(String.fromCodePoint(points[before]!)) || !PICTOGRAPH.test(String.fromCodePoint(after))) return false;
      continue;
    }
    if (code === VS16) {
      const before = points[i - 1];
      if (before === undefined || !PICTOGRAPH.test(String.fromCodePoint(before))) return false;
      continue;
    }
    kept.push(code);
  }
  // Aldri `String.fromCodePoint(...kept)`: spredning gir `RangeError` når strengen har ca. 125 000 kodepunkter eller mer (fiksrunde 2, F2). Vakten svarer riktig uansett størrelse.
  const rest = kept.map((code) => String.fromCodePoint(code)).join("");
  return !(HIDDEN.test(rest) || hasExtraInvisible(rest) || UNASSIGNED.test(rest) || MARK_RUN_TOO_LONG.test(rest));
}

/**
 * Inneholder verdien (rekursivt, nøkler OG strenger) tegn som gjør at kortet ikke kan vise det som utføres ordrett (`hidden_characters`), eller er strukturen for dyp (over 12 nivåer) eller for stor (over 2000 noder)
 * (`too_complex_for_card`, egen kode: det er ikke et tegnproblem)? Toppnivånøkler i `CARD_RECIPIENT/TARGET/AMOUNT_KEYS` tillater aldri ZWJ, heller ikke nøstet. Fail-closed.
 */
export function findCardCharacterProblem(value: unknown): CardCharacterProblem | null {
  const state = { nodes: 0 };
  const walk = (v: unknown, depth: number, noJoiner: boolean): CardCharacterProblem | null => {
    state.nodes += 1;
    if (state.nodes > 2000 || depth > 12) return "too_complex_for_card";
    if (typeof v === "string") return stringIsVisible(v, noJoiner) ? null : "hidden_characters";
    if (Array.isArray(v)) {
      for (const item of v) {
        const problem = walk(item, depth + 1, noJoiner);
        if (problem !== null) return problem;
      }
      return null;
    }
    if (typeof v === "object" && v !== null) {
      for (const k of Object.keys(v)) {
        if (!stringIsVisible(k, true)) return "hidden_characters";
        const strict = noJoiner || (depth === 0 && (CARD_RECIPIENT_KEYS.includes(k) || CARD_TARGET_KEYS.includes(k) || CARD_AMOUNT_KEYS.includes(k)));
        const problem = walk((v as Record<string, unknown>)[k], depth + 1, strict);
        if (problem !== null) return problem;
      }
    }
    return null;
  };
  return walk(value, 0, false);
}
