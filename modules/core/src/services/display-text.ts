import { CARD_AMOUNT_KEYS, CARD_RECIPIENT_KEYS, CARD_SHARE_KEYS, CARD_TARGET_KEYS } from "./card-keys.ts";
import { scanForSecrets, scanSecretSpans } from "./secret-scan.ts";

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
 * Adressen slik en klient leser den, eller `null` når den ikke er entydig. Entydig = ingen tegn fra `UNCLEAR_URL_CHARS`, høyst ÉN `@` før første `/` etter skjemaet (påloggingsdelen er aldri med i visningen),
 * `new URL` aksepterer adressen, og verten er ikke tom.
 */
function unambiguousUrl(token: string): URL | null {
  if (UNCLEAR_URL_CHARS.test(token)) return null;
  const authorityStart = token.indexOf("://") + 3;
  const firstSlash = token.indexOf("/", authorityStart);
  const authorityArea = firstSlash === -1 ? token.slice(authorityStart) : token.slice(authorityStart, firstSlash);
  if (authorityArea.split("@").length > 2) return null;
  try {
    const url = new URL(token);
    return url.host === "" ? null : url;
  } catch {
    return null;
  }
}
/** Verten `sanitizeParameterValue` viser for en adresse som inneholder en hemmelighet, eller `null` når adressen ikke er entydig. */
function urlHostForCard(token: string): string | null {
  const url = unambiguousUrl(token);
  return url === null ? null : `${url.protocol}//${url.host}/REDACTED`;
}
function keepUrlHosts(text: string): string {
  return text.replace(URL_TOKEN, (token) => (scanForSecrets(token).findings.length === 0 ? token : (urlHostForCard(token) ?? "REDACTED")));
}
// Linjeskift er allerede blitt til mellomrom når dette kjøres (`visibleOnly`), så nøkkellinjene skilles av blanke.
const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----(?:\s+[A-Za-z0-9+/=]{16,}(?=\s|$))*/g;
/** Hver posisjon der en END-linje begynner (også overlappende), så spørsmålet «finnes en END etter hodet» besvares uten å skanne resten av teksten på nytt for hvert hode. */
const PEM_END_STARTS = /(?=-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----)/g;
function neutralizeUnterminatedPem(text: string): string {
  let lastEnd = -1;
  for (const match of text.matchAll(PEM_END_STARTS)) lastEnd = match.index;
  return text.replace(PEM_BEGIN, (match, offset: number) => (lastEnd >= offset + match.length ? match : "REDACTED"));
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
 * WP-SECFIX31: TRO gjengivelse av en bundet tekstverdi på et skrivekort. Kortet er det eieren godkjenner, og verdien utføres UENDRET - derfor fjernes, byttes eller komprimeres ingenting i det stille:
 *  - linjeskift `⏎`, vognretur `␍`, tabulator `⇥`, mellomrom som ellers ville blitt borte (flere på rad, først og sist) `␣`, hardt mellomrom (vanlig i norske tall) `⍽`; andre mellomromstegn og usynlige tegn `⟦U+XXXX⟧`;
 *  - klammer, hakeparenteser, vinkler, bakfnutter og HTML-entiteter står som de er (flatene viser kortet som ren tekst, aldri som HTML eller markdown);
 *  - kortets egne tegn (`⟦ ⟧ ⏎ ␍ ⇥ ␣ ⍽`) i en verdi skrives `⟦U+XXXX⟧`, så alt mellom `⟦` og `⟧` kommer fra kortet, og verdien kan leses tilbake;
 *  - en del hemmelighetsmønstrene treffer skjules fortsatt, men merkes med lengden og «sendes uendret» på plassen den står.
 * Gjengivelsen er for kortets visning. Den endrer aldri det som bindes eller sendes.
 */
export const CARD_NOTE_OPEN = "⟦";
export const CARD_NOTE_CLOSE = "⟧";
export const cardNote = (text: string): string => `${CARD_NOTE_OPEN}${text}${CARD_NOTE_CLOSE}`;
/** Tegnene kortet selv bruker: en bokstavelig forekomst i en verdi vises med kodepunkt. */
const CARD_MARKS = "⟦⟧⏎␍⇥␣⍽";
/** Tegnene som står for blanktegn. Skal kortteksten leses av hemmelighetsskanneren på nytt, leses de som mellomrom (ellers limes ord sammen til én «verdi» skanneren aldri så i originalen). */
export const CARD_SPACE_MARKS = /[⏎␍⇥␣⍽]/g;
/** Merket på plassen til en skjult del (kun lengden, aldri innholdet). En bokstavelig `⟦` i en verdi vises med kodepunkt, så merket kommer alltid fra kortet. */
const hiddenMarker = (count: number): string => cardNote(`SKJULT: ${count} tegn, sendes uendret`);
export const CARD_HIDDEN_MARKER = /⟦SKJULT: \d+ tegn, sendes uendret⟧/g;
const SPACE_OR_SEPARATOR = /[\p{Zs}\p{Zl}\p{Zp}]/u;
const OTHER_CATEGORY = /\p{C}/u;
const COMBINING = /\p{M}/u;
const ZERO_WIDTH_JOINER = 0x200d;

export type CardSymbol = "linjeskift" | "vognretur" | "tabulator" | "mellomrom" | "hardt mellomrom" | "tegnkode";
const LEGEND: ReadonlyArray<readonly [CardSymbol, string]> = [
  ["linjeskift", "⏎ = linjeskift"], ["vognretur", "␍ = vognretur"], ["tabulator", "⇥ = tabulator"], ["mellomrom", "␣ = mellomrom"], ["hardt mellomrom", "⍽ = hardt mellomrom"], ["tegnkode", "⟦U+…⟧ = tegnet med denne koden"]
];
/** Forklaringen på tegnene som faktisk er brukt, eller `null` når kortet bare har vanlig tekst. */
export function cardLegend(used: ReadonlySet<CardSymbol>): string | null {
  const parts = LEGEND.filter(([symbol]) => used.has(symbol)).map(([, text]) => text);
  return parts.length === 0 ? null : `${cardNote("Tegn")} ${parts.join(" · ")}`;
}

export interface CardMasks {
  /** Spenn [start, slutt) i UTF-16-enheter som kortet ikke viser; sortert og uten overlapp. */
  readonly hidden: ReadonlyArray<readonly [number, number]>;
  /** Merknader som legges inn foran tegnet på posisjonen (verten en klient leser, når den er skrevet annerledes). */
  readonly notes: ReadonlyArray<{ readonly at: number; readonly text: string }>;
}

type Range = readonly [number, number];

/** Erstatter skjulte spenn (sortert, uten overlapp) med `x` (samme lengde): skanneren og merknadene skal aldri lese noe som alt er skjult. LINEÆR. */
function blankRanges(text: string, ranges: ReadonlyArray<Range>): string {
  if (ranges.length === 0) return text;
  const parts: string[] = [];
  let last = 0;
  for (const [start, end] of ranges) {
    parts.push(text.slice(last, start), "x".repeat(end - start));
    last = end;
  }
  parts.push(text.slice(last));
  return parts.join("");
}

interface MappedText {
  readonly text: string;
  /** Indeks i `text` -> indeks i inndata (`null`: samme indekser). */
  readonly map: ReadonlyArray<number> | null;
}

/** Bytter hvert treff av `pattern` med `replacement` (tom streng fjerner), med en indeks tilbake til inndata. LINEÆR. */
function replaceMapped(text: string, pattern: RegExp, replacement: string | ((match: RegExpExecArray) => string)): MappedText & { readonly map: ReadonlyArray<number> } {
  let out = "";
  const map: number[] = [];
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const inserted = typeof replacement === "string" ? replacement : replacement(match);
    for (let i = last; i < match.index; i++) map.push(i);
    for (let i = 0; i < inserted.length; i++) map.push(match.index);
    out += `${text.slice(last, match.index)}${inserted}`;
    last = match.index + match[0].length;
  }
  for (let i = last; i < text.length; i++) map.push(i);
  return { text: out + text.slice(last), map };
}

/** Innpakningstegn den tidligere kortrensingen leste bort: en hemmelighet pakket inn i eller delt opp med dem skjules fortsatt. */
const WRAPPER_RUNS = /[`[\]()<>]+/g;
/** Klammer leses bare bort inne i et tegnløp (en hemmelighet delt opp med dem), aldri i JSON, maler eller kode. */
const BRACES_IN_RUN = /(?<=[A-Za-z0-9_\-+/=.~%:@])[{}]+(?=[A-Za-z0-9_\-+/=.~%:@])/g;
/** Et URL-skjema rett etter en innpakning: innpakningen leses da som mellomrom, så ordet foran ikke limes inn i skjemaet. */
const SCHEME_AHEAD = /(?:[a-z][a-z0-9+.-]{1,20}:\/\/|(?:mailto|tel|sms|data):)/iy;

/** En lesning av teksten. `urls`: nettadressereglene gjelder også her (flate lesninger har de samme nettadressene som originalen og leses bare av skanneren). */
interface ScanReading extends MappedText {
  readonly urls?: boolean;
}

/** Teksten uten innpakningstegnene. Et markdown-lenkeskille («](») og en innpakning rett foran et URL-skjema blir ett mellomrom. */
function removeWrappers(copy: string): MappedText & { readonly map: ReadonlyArray<number> } {
  const plain = replaceMapped(copy, WRAPPER_RUNS, (match) => {
    SCHEME_AHEAD.lastIndex = match.index + match[0].length;
    return match[0].includes("](") || SCHEME_AHEAD.test(copy) ? " " : "";
  });
  const joined = replaceMapped(plain.text, BRACES_IN_RUN, "");
  return { text: joined.text, map: joined.map.map((i) => plain.map[i]!) };
}

/**
 * Teksten slik skanneren får lese den: som skrevet, med mellomromsløp slått sammen, uten innpakningstegnene (også med mellomromsløpene slått sammen) og slik den tidligere rensingen leste den (`()<>[]` og bakfnutter byttet mot mellomrom).
 * Like tekster skannes én gang.
 */
function scanViews(copy: string): ScanReading[] {
  const views: ScanReading[] = [{ text: copy, map: null, urls: true }, replaceMapped(copy, SPACE_LIKE, " ")];
  const removed = removeWrappers(copy);
  if (removed.text !== copy) {
    const flat = replaceMapped(removed.text, SPACE_LIKE, " ");
    views.push({ ...removed, urls: true }, { text: flat.text, map: flat.map.map((i) => removed.map[i]!) });
  }
  views.push(replaceMapped(copy.replace(LINK_MARKUP, " "), SPACE_LIKE, " "));
  return views.filter((view, i) => views.findIndex((other) => other.text === view.text) === i);
}

/**
 * Nettadresser med en hemmelighet: skjema og vert beholdes, påloggingsdelen og alt etter det første tegnet etter verten skjules; er adressen ikke entydig, skjules hele. `notes`: verten en klient faktisk bruker, når den er skrevet annerledes.
 */
function urlRanges(text: string): { hidden: Range[]; notes: Array<{ at: number; text: string; host: Range }> } {
  const hidden: Range[] = [];
  const notes: Array<{ at: number; text: string; host: Range }> = [];
  for (const match of text.matchAll(URL_TOKEN)) {
    const token = match[0];
    const offset = match.index;
    if (scanForSecrets(token).findings.length === 0) continue;
    const url = unambiguousUrl(token);
    if (url === null) {
      hidden.push([offset, offset + token.length]);
      continue;
    }
    const { authorityStart, hostStart, authorityEnd } = authorityOf(token);
    if (hostStart > authorityStart + 1) hidden.push([offset + authorityStart, offset + hostStart - 1]);
    if (token.slice(hostStart, authorityEnd) !== url.host) notes.push({ at: offset + authorityEnd, text: `vert: ${url.host}`, host: [offset + hostStart, offset + authorityEnd] });
    if (authorityEnd + 1 < token.length) hidden.push([offset + authorityEnd + 1, offset + token.length]);
  }
  return { hidden, notes };
}

function mergeRanges(ranges: ReadonlyArray<Range>): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    const previous = out[out.length - 1];
    if (previous !== undefined && start <= previous[1]) previous[1] = Math.max(previous[1], end);
    else if (end > start) out.push([start, end]);
  }
  return out;
}

/** Ligger hele [start, end) i ett av spennene (sortert, uten overlapp)? Binærsøk. */
function isCovered(merged: ReadonlyArray<Range>, start: number, end: number): boolean {
  let low = 0;
  let high = merged.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (merged[mid]![0] <= start) low = mid + 1;
    else high = mid;
  }
  return low > 0 && merged[low - 1]![1] >= end;
}

/** Spennene uten delene i `keep` (begge sortert, uten overlapp). Ett gjennomløp. */
function subtractRanges(ranges: ReadonlyArray<Range>, keep: ReadonlyArray<Range>): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let first = 0;
  for (const [start, end] of ranges) {
    while (first < keep.length && keep[first]![1] <= start) first += 1;
    let from = start;
    for (let i = first; i < keep.length && keep[i]![0] < end; i++) {
      if (keep[i]![0] > from) out.push([from, keep[i]![0]]);
      from = Math.max(from, keep[i]![1]);
    }
    if (from < end) out.push([from, end]);
  }
  return out;
}

/** Hvor mange skanninger på rad som kan finne noe nytt før hele verdien skjules. */
const MASK_ROUNDS = 6;

/**
 * Legger det skanneren og nettadressereglene finner i hver lesning til `hidden`, og leser på nytt (med det skjulte blanket ut) til ingen finner noe mer: det én runde skjuler, kan vise noe nytt for den neste. `false` = det ble ikke stabilt.
 */
function hideScanned(raw: string, hidden: Range[]): boolean {
  for (let round = 0; round < MASK_ROUNDS; round++) {
    const merged = mergeRanges(hidden);
    let added = false;
    for (const view of scanViews(blankRanges(raw, merged))) {
      const found: Range[] = scanSecretSpans(view.text).map((span) => [span.start, span.end] as const);
      if (view.urls === true) for (const range of urlRanges(view.text).hidden) found.push(range);
      for (const [from, to] of found) {
        if (to <= from) continue;
        const start = view.map === null ? from : view.map[from]!;
        const end = view.map === null ? to : view.map[to - 1]! + 1;
        if (isCovered(merged, start, end)) continue;
        hidden.push([start, end]);
        added = true;
      }
    }
    if (!added) return true;
  }
  return false;
}

// Blanke og innpakningstegn: fjernet herfra leses en delt END-linje likevel som slutten på nøkkelblokken.
const PEM_NOISE = /[\s`[\]()<>{}]+/g;
const PEM_END_JOINED = /-----END[A-Z0-9]{0,40}PRIVATEKEY-----/g;

/** Nøkkelblokker: med en END-linje etter hodet (også delt over linjer, mellomrom eller tabulator) skjules hele blokken, uten en skjules hodet og nøkkellinjene. LINEÆR. */
function privateKeyRanges(text: string): Range[] {
  const joined = replaceMapped(text, PEM_NOISE, "");
  const ends = Array.from(joined.text.matchAll(PEM_END_JOINED), (match) => [joined.map[match.index]!, joined.map[match.index + match[0].length - 1]! + 1] as const);
  const out: Range[] = [];
  let next = 0;
  for (const match of text.matchAll(PEM_BEGIN)) {
    while (next < ends.length && ends[next]![0] <= match.index) next += 1;
    const header = match.index + match[0].length;
    out.push([match.index, next < ends.length ? Math.max(header, ends[next]![1]) : header]);
  }
  return out;
}

/** Det leseren ser rundt de skjulte delene, med en plassholder skanneren aldri regner som en hemmelighet på plassen deres. */
function visibleAround(raw: string, hidden: ReadonlyArray<Range>): string {
  const parts: string[] = [];
  let last = 0;
  for (const [start, end] of hidden) {
    const quote = raw[start - 1];
    parts.push(raw.slice(last, start), (quote === '"' || quote === "'") && raw[end] === quote ? "***" : " *** ");
    last = end;
  }
  parts.push(raw.slice(last));
  // En bokstavelig «[REDACTED:» i verdien er tekst, ikke en redigering.
  return parts.join("").replace(/\[REDACTED:/g, "[x:");
}

/** Domenet i en e-postadresse, fra og med «@». */
const EMAIL_DOMAIN = /(?<=[\p{L}\p{N}._%+-])@((?:[\p{L}\p{N}-]+\.)+(?:xn--[\p{L}\p{N}-]+|\p{L}{2,}))(?![\p{L}\p{N}_-])/gu;

/** Delene av en nettadresse foran stien: slutten på skjemaet, starten på verten (etter en eventuell påloggingsdel) og slutten på verten. */
function authorityOf(token: string): { authorityStart: number; hostStart: number; authorityEnd: number } {
  const authorityStart = token.indexOf("://") + 3;
  const tail = token.slice(authorityStart).search(/[/?#]/);
  const authorityEnd = tail === -1 ? token.length : authorityStart + tail;
  const at = token.lastIndexOf("@", authorityEnd - 1);
  return { authorityStart, hostStart: at >= authorityStart ? at + 1 : authorityStart, authorityEnd };
}

/** Spennene som viser hvor noe går: skjema og vert i hver entydige nettadresse og domenet i hver e-postadresse, unntatt der verten eller domenet ALENE treffer skanneren. */
function destinationRanges(raw: string): Range[] {
  const keep: Range[] = [];
  const urls: Range[] = [];
  const clean = (text: string): boolean => scanForSecrets(text).findings.length === 0;
  for (const match of raw.matchAll(URL_TOKEN)) {
    const token = match[0];
    const offset = match.index;
    urls.push([offset, offset + token.length]);
    if (unambiguousUrl(token) === null) continue;
    const { authorityStart, hostStart, authorityEnd } = authorityOf(token);
    if (clean(token.slice(hostStart, authorityEnd))) keep.push([offset, offset + authorityStart], [offset + hostStart, offset + authorityEnd]);
  }
  let url = 0;
  for (const match of raw.matchAll(EMAIL_DOMAIN)) {
    while (url < urls.length && urls[url]![1] <= match.index) url += 1;
    // Inne i en nettadresse gjelder vertsregelen over, aldri e-postmønsteret.
    if (url < urls.length && urls[url]![0] <= match.index) continue;
    if (clean(match[1]!)) keep.push([match.index, match.index + match[0].length]);
  }
  return mergeRanges(keep);
}

export interface CardMaskOptions {
  /** Mottaker- og målfelt: et e-postdomene og en URL-vert vises alltid, med mindre domenet eller verten alene treffer skanneren. */
  readonly keepDestinations?: boolean;
}

/**
 * Hva kortet skjuler i en verdi. Samme regler som før (WP-SECFIX1 F11 og fiksrunde 2), men som spenn i originalen i stedet for en omskrevet tekst:
 *  - en nettadresse med en hemmelighet beholder skjema og vert (se `urlRanges`);
 *  - en nøkkelblokk skjules (se `privateKeyRanges`);
 *  - ellers det hemmelighetsskanneren treffer i noen av lesningene (`scanViews`), til ingen finner noe mer;
 *  - ville den tidligere rensingen (`sanitizeParameterValue`) fortsatt skjult noe i det som står igjen, skjules hele verdien.
 */
export function cardMasks(raw: string, options: CardMaskOptions = {}): CardMasks {
  const urls = urlRanges(raw);
  const hidden: Range[] = [...urls.hidden];
  const notes = urls.notes;
  for (const range of privateKeyRanges(blankRanges(raw, mergeRanges(hidden)))) hidden.push(range);
  const stable = hideScanned(raw, hidden);
  let merged = mergeRanges(hidden);
  if (!stable || cardWouldRedact(visibleAround(raw, merged))) merged = raw.length > 0 ? [[0, raw.length]] : [];
  if (options.keepDestinations === true && merged.length > 0) merged = subtractRanges(merged, destinationRanges(raw));
  // En vert som selv er (delvis) skjult gjentas aldri i en merknad. Begge listene er sortert: ett gjennomløp.
  let range = 0;
  const shownNotes: Array<{ at: number; text: string }> = [];
  for (const note of notes) {
    while (range < merged.length && merged[range]![1] <= note.host[0]) range += 1;
    if (range === merged.length || merged[range]![0] >= note.host[1]) shownNotes.push({ at: note.at, text: note.text });
  }
  return { hidden: merged, notes: shownNotes };
}

/** Verdien med det skjulte byttet ut med `x`: brukes til merknader om tegn og domener, som aldri skal lese noe skjult. */
export function cardVisibleText(raw: string, masks: CardMasks = cardMasks(raw)): string {
  return blankRanges(raw, masks.hidden);
}

export interface CardText {
  readonly text: string;
  /** Antall skjulte tegn (kodepunkter). */
  readonly hidden_chars: number;
  readonly symbols: ReadonlySet<CardSymbol>;
}

export interface CardTextOptions {
  /** Verdien står i anførselstegn (kalleren legger dem på): `"` og `\` i verdien skrives `\"` og `\\`. */
  readonly quoted?: boolean;
  readonly masks?: CardMasks;
  /** Vis bare tegnene før denne posisjonen (UTF-16); merkingen av en skjult del bruker hele lengden. */
  readonly end?: number;
}

export function renderCardText(raw: string, options: CardTextOptions = {}): CardText {
  const end = Math.min(options.end ?? raw.length, raw.length);
  const { hidden, notes } = options.masks ?? cardMasks(raw);
  const symbols = new Set<CardSymbol>();
  let out = "";
  let hiddenChars = 0;
  let range = 0;
  let note = 0;
  // Et kombinerende tegn rett etter kortets egne tegn (eller først i verdien) ville smeltet sammen med dem og vises derfor med kode.
  let afterMark = true;
  const mark = (symbol: CardSymbol, text: string): void => {
    symbols.add(symbol);
    out += text;
    afterMark = true;
  };
  const notesUpTo = (position: number): void => {
    while (note < notes.length && notes[note]!.at <= position) {
      out += cardNote(notes[note]!.text);
      note += 1;
      afterMark = true;
    }
  };
  for (let i = 0; i < end; ) {
    notesUpTo(i);
    const skip = hidden[range];
    if (skip !== undefined && i >= skip[0]) {
      const count = Array.from(raw.slice(skip[0], skip[1])).length;
      out += hiddenMarker(count);
      hiddenChars += count;
      afterMark = true;
      range += 1;
      i = skip[1];
      continue;
    }
    const code = raw.codePointAt(i)!;
    const ch = String.fromCodePoint(code);
    if (ch === " ") {
      if (i === 0 || i === end - 1 || raw[i - 1] === " " || raw[i + 1] === " ") mark("mellomrom", "␣");
      else {
        out += ch;
        afterMark = false;
      }
    } else if (ch === "\u00a0") mark("hardt mellomrom", "⍽");
    else if (ch === "\n") mark("linjeskift", "⏎");
    else if (ch === "\r") mark("vognretur", "␍");
    else if (ch === "\t") mark("tabulator", "⇥");
    else if (CARD_MARKS.includes(ch) || SPACE_OR_SEPARATOR.test(ch) || (OTHER_CATEGORY.test(ch) && code !== ZERO_WIDTH_JOINER) || (afterMark && COMBINING.test(ch))) {
      mark("tegnkode", cardNote(`U+${code.toString(16).toUpperCase().padStart(4, "0")}`));
    } else {
      out += options.quoted === true && (ch === '"' || ch === "\\") ? `\\${ch}` : ch;
      afterMark = false;
    }
    i += ch.length;
  }
  notesUpTo(end);
  return { text: out, hidden_chars: hiddenChars, symbols };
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
        const strict = noJoiner || (depth === 0 && (CARD_RECIPIENT_KEYS.includes(k) || CARD_TARGET_KEYS.includes(k) || CARD_AMOUNT_KEYS.includes(k) || CARD_SHARE_KEYS.includes(k)));
        const problem = walk((v as Record<string, unknown>)[k], depth + 1, strict);
        if (problem !== null) return problem;
      }
    }
    return null;
  };
  return walk(value, 0, false);
}
