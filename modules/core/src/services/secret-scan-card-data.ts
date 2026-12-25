import { DROPPED, buildView, origEnd, origStart, type ScanView } from "./secret-scan-view.ts";

/**
 * WP-SECFIX14: utløp og sikkerhetskode (CVV/CVC) ved et kortnummer. De skal aldri bli stående i logg, minne eller revisjon (heller litt for mye enn for lite), men vanlige tall ellers skal ikke røres.
 * Tre veier, alle bare nær et kortnummer (eller et `[REDACTED:card_number]`-merke):
 *  1. sifre og utløpsformer RETT ETTER nummeret (bare skilletegn mellom, også over linjeskift når linjen bare holder slike felt);
 *  2. merkede felt (`cvv`, `utløper`, `exp_month` …) i et vindu rundt nummeret, og feltet rett etter disse;
 *  3. utløp med skråstrek i vinduet, og feltet rett etter det.
 * Arbeidet er lineært: vinduene rundt kortene slås sammen, hvert vindu leses én gang, og hver posisjon etter et felt prøves høyst én gang.
 */
export interface CardAnchor {
  readonly start: number;
  readonly end: number;
}

export interface CardDataOptions {
  /** Merkede felt og skrått utløp i HELE teksten, også uten kort i den (teksten hører sammen med et kort et annet sted, f.eks. et søskenfelt). */
  readonly everywhere?: boolean;
}

export const CARD_MARKER = "[REDACTED:card_number]";

/** Så langt foran og bak et kort det letes etter merkede felt og utløp. */
const BEHIND = 240;
const AHEAD = 240;
/** Et vindu klippes ikke midt i et tall: så mange tegn kan det utvides for å unngå det. */
const EDGE_SLACK = 32;
const EDGE = /[0-9./:-]/;

const MONTH = "(?:0[1-9]|1[0-2]|[1-9])";
/** Måned/år med komma eller punktum mellom: tosifret måned eller firesifret år, ellers er det et desimaltall (ett siffer og to sifre godtas når koden følger). */
const DECIMAL_EXPIRY = `(?:(?:0[1-9]|1[0-2]) ?[.,] ?(?:20)?[234]\\d|[1-9] ?[.,] ?20[234]\\d|[1-9] ?[.,] ?[234]\\d(?= ?[.,;|] ?\\d{3,4}(?![\\d.,/:-])))`;
/** Feltet er ikke limt til andre tegn (ord, UUID, lengre tall, dato). */
const CONTINUES = "(?![a-z0-9æøå_]|[/-][a-z0-9]|\\.\\d)";
/** Det som står etter et tall når det er en mengde eller et beløp (også med tusenskiller eller valutategn). */
export const UNIT_BODY =
  "(?:[ ,.]?\\d{3}){0,3} ?(?:(?:kr|nok|sek|dkk|eur|euro|usd|gbp|kroner|stk|pcs|prosent|ganger|dager|timer|min|sekunder|år|måneder|uker|rader|poeng|km|kg|gram|liter|mnok|msek|meur|musd|mill|millioner|million|mrd|milliarder|pasienter|patients|ansatte|employees|rows|hours|days|weeks|months|years)(?![a-zæøå])|%|,-|:-|€|\\$|£|¥)";
/** Tallet er en mengde eller et beløp, ikke en kode. */
const UNITS = `(?!${UNIT_BODY})`;

/** Utløp rett etter kortet: 12/27, 12 / 2027, 12 27, 12-27, 12.2027, 12,27 og 12;2027 (egne kolonner), 122027, 2027-12 - og måned/år i en post der koden følger (`/12/27/123`). */
const NEAR_EXPIRY = `(?:${MONTH} ?[/-] ?(?:20)?\\d{2}(?= ?[/:-] ?\\d{3,4}(?![\\d/.:-]))|(?:${MONTH} ?/ ?(?:20)?\\d{2}|(?:${MONTH}(?:[ -]| ?[;|\\t\\r\\n]{1,2} ?)(?:20)?[234]\\d|${DECIMAL_EXPIRY})${UNITS}|(?:0[1-9]|1[0-2])20[234]\\d|20[234]\\d[/-](?:0[1-9]|1[0-2]))(?!:\\d{1,2}(?!\\d))${CONTINUES})`;
/** Sikkerhetskode rett etter kortet: tre eller fire sifre som ikke er del av et annet tall, en dato, et desimaltall eller et beløp. */
const NEAR_CVV = `\\d{3,4}(?!,\\d{1,2}(?![\\d/.-]| ?/)|,\\d{3},\\d{3})${CONTINUES}${UNITS}`;

/** Skilletegn mellom nummeret og feltene (bredt nok til kolonner), også bokstavelige `\n`, `\r` og `\t` i serialisert tekst. Et punktum foran resten av en punktumdato (`.10.2028`) er ikke et skille. */
const GAP = /(?:\\[nrt]|\.(?!\d{2}\.\d{2})|[ \t\r\n\u2028\u2029,;:|/\\()[\]{}<>="'*_#·•-]){0,200}/y;
const LINE_BREAKS = /\n|\u2028|\u2029|\\n/g;
/** Tegnene visningen fjerner (usynlige tegn, kontrolltegn, kombinerende merker …): i originalen skiller de tallene. Linjeskift og tabulator er synlige skiller og beholdes. */
const INVISIBLE = new RegExp(DROPPED.source, "gu");
const VISIBLE_BREAKS = "\t\n\r\u0085";
const ADJACENT = new RegExp(`(?:${NEAR_EXPIRY}|${NEAR_CVV})`, "iy");
/** Eksportkolonner rett etter kortet: kode, måned og år (eller måned, år og kode) med samme skilletegn (`,` `;` `|` `:` eller tabulator), også med anførselstegn rundt hver verdi. Gruppe 3 og 7 er skilletegnet. */
const COLUMNS = new RegExp(
  `(?:(\\d{3,4})(["']? ?([,;|:\\t]) ?["']?)(${MONTH})["']? ?\\3 ?["']?((?:20)?[234]\\d)|(${MONTH})["']? ?([,;|:\\t]) ?["']?((?:20)?[234]\\d)["']? ?\\7 ?["']?(\\d{3,4}))${CONTINUES}`,
  "diy"
);
const COLUMN_VALUES = [1, 4, 5, 6, 8, 9];
/** Magnetstripeinnhold limt til nummeret (`=` eller `D` og utløp/kode/tilleggsdata, eller `^NAVN^` foran): alt etter skillet hører til kortet. */
const TRACK = /(?:[=D]|\^[A-Z0-9 /.'-]{2,26}\^)(\d{7,60})/dy;
/** Over et linjeskift tas feltet bare når linjen ikke har annet enn tall og skilletegn etter det. */
const LINE_REST = /[ \t,;.)\]}"'>*_|-]{0,20}(?=[\r\n\u2028\u2029\d~]|\\[nr]|$)/y;

const MONTH_LABEL = "(?:(?:card[ _-]?)?(?:exp(?:iry|iration|ires)?|utløps?|utlops?)[ _-]?(?:month|mm|måned(?:en)?|maned(?:en)?|mnd)|month|måned(?:en)?)";
const YEAR_LABEL = "(?:(?:card[ _-]?)?(?:exp(?:iry|iration|ires)?|utløps?|utlops?)[ _-]?(?:year|yyyy|yy|år(?:et)?)|year)";
const EXPIRY_LABEL =
  "(?:(?:card[ _-]?)?(?:expiry|expiration|expires?|exp)(?:[ _-]?(?:date|on|end))?|utløpsdato(?:en)?|utløper|utløp|utlopsdato(?:en)?|utloper|utlop|utl|gyldig(?:[ _-]?(?:til(?: og med)?|t\\.?o\\.?m))?|gyldighet(?:en)?|valid(?:[ _-]?(?:thru|through|until|to))?|good[ _-]?thru|mm ?/ ?(?:yyyy|yy|åå))";
/** Bestemt form og flertall på norsk, og vanlige omskrivninger (`koden på baksiden`, `tresifret kode`). */
const CVV_LABEL =
  "(?:cv[vc]2?|ccv|cid|cv2|csc|cvn|pin(?:[ -]?kode(?:n)?)?|(?:card[ _-]?)?(?:security[ _-]?(?:code|number)s?|verification[ _-]?(?:code|value|number)s?)|card[ _-]?codes?|sikkerhetskode(?:n|r|ne)?|sikkerhetsnummer(?:et)?|kontrollsiffer(?:et)?|kontrollkode(?:n)?|(?:tre|fire|three|four|[34])[ -]?(?:sifre(?:t|de)|digit)[ -]?(?:(?:sikkerhets|security)[ -]?)?(?:kode(?:n)?|code|nummer(?:et)?|number|tall(?:et)?)|bak(?:siden|sida|[ -]?på)(?:[ -]+(?:av[ -]+)?(?:kortet|card))?|(?:code|digits)[ -]+on[ -]+the[ -]+back(?:[ -]+of[ -]+(?:(?:the|your)[ -]+)?card)?)";
/** Ledd mellom navnet og verdien: «-koden», «nr.», «dato», en parentes, «din» eller «på kortet». */
const FILLER =
  "(?:[ ._-]{0,2}(?:kode(?:n)?|code|nummer(?:et)?|number|tall(?:et)?|nr\\.?|dato(?:en)?|date))?(?:[ ]{0,3}\\([^()\\r\\n]{0,30}\\))?(?:[ ]+(?:din|ditt|mitt|min))?(?:[ ]+(?:for|på|of|on|til)(?:[ ]+(?:the|your|my|this))?[ ]+(?:card|kort(?:et)?))?";
/** Skilletegnene mellom navnet og verdien (også `]`/`%5D` fra skjemakoding som `card[exp_month]=11`, tabell- og fet skrift og bokstavelige linjeskift), og eventuelt «er»/«is». */
const CONNECTOR = "(?:%5[Dd]|\\])?(?:\\\\[nrt]|[ \\t\\r\\n\"'\\\\:=<>.()\\[\\]{}|*_-]){0,8}(?:(?:er|is)[ \\t\\r\\n\"':=]{1,8})?";
const LABELLED = new RegExp(
  // Forhåndstesten på første bokstav holder søket billig på tekst uten merkelapper.
  `(?=[bcdefgkmpstuvy34])(?:(?<![a-zæøå])|(?<=%5b)|(?<=\\\\[nrt]))(?:(?<month>${MONTH_LABEL})|(?<year>${YEAR_LABEL})|(?<expiry>${EXPIRY_LABEL})|(?<cvv>${CVV_LABEL}))(?![a-zæøå])${FILLER}${CONNECTOR}`,
  "giu"
);
const LABEL_VALUE: Readonly<Record<string, RegExp>> = {
  cvv: /\d{3,4}(?!\d|,\d{1,2}(?![\d/.-]| ?\/)|,\d{3}|[.:]\d)/y,
  month: /(?:0[1-9]|1[0-2]|[1-9])(?!\d|[./:-]\d)/y,
  year: /(?:20\d{2}|\d{2})(?!\d|[./:-]\d)/y,
  expiry: /(?:(?:0[1-9]|1[0-2]|[1-9]) ?(?:[ ./-]|%2[Ff]) ?(?:20)?\d{2}|20\d{2}(?:[/-]|%2[Ff])(?:0[1-9]|1[0-2])|(?:0[1-9]|1[0-2])(?:20)?\d{2})(?!\d|[./:-]\d)/y
};
const SLASH_EXPIRY = /(?=\d)(?<![\d/.:-])(?:0[1-9]|1[0-2]|[1-9]) ?\/ ?(?:20[234]\d|[234]\d)(?!\d|[./:-]\d)/g;

type Range = [number, number];

/** Høyst så mange felt i rekkefølge etter et kort eller et funnet felt (utløp, kode og et par til): en lang tallrekke etter kortet redigeres ikke i sin helhet. */
const MAX_FIELDS = 4;
/** Merket i `seen` for der et nytt kort begynner: større enn ethvert antall felt, så ingen rekke går inn i det. */
const CARD_START = 255;

/** `text` med kortene byttet ut med `~` (samme posisjoner): et felt limt til et kort med strek (`12/27-4111…`) er ellers en del av en lengre tallrekke. */
function blankCards(text: string, cards: readonly Range[]): string {
  let out = "";
  let at = 0;
  for (const [start, end] of [...cards].sort((a, b) => a[0] - b[0])) {
    if (end <= at) continue;
    const from = Math.max(start, at);
    out += text.slice(at, from) + "~".repeat(end - from);
    at = end;
  }
  return out + text.slice(at);
}

/**
 * Feltene rett etter `from`, etter hverandre. Der et nytt kort begynner (`CARD_START`) stopper rekken, for det kortet har sine egne felt. Ellers holder `seen` det største antallet felt det er lett etter fra hver posisjon (0: ikke prøvd), og en
 * posisjon prøves på nytt bare når det er flere igjen enn sist: hvert startsted får dermed hele sin egen rekke, også når en rekke fra et overlappende treff foran alt har brukt opp sine der. Høyst `MAX_FIELDS` prøver per posisjon, så arbeidet
 * er lineært. `original` er teksten før kortene ble byttet ut.
 */
function adjacent(text: string, original: string, from: number, found: Range[], seen: Uint8Array): void {
  let pos = from;
  TRACK.lastIndex = from;
  const track = TRACK.exec(text);
  if (track !== null) {
    found.push(track.indices![1] as Range);
    return;
  }
  for (let left = MAX_FIELDS; left > 0 && pos < text.length && (seen[pos] as number) < left; left -= 1) {
    seen[pos] = left;
    GAP.lastIndex = pos;
    const gap = (GAP.exec(text) as RegExpExecArray)[0];
    const at = pos + gap.length;
    const lines = gap.match(LINE_BREAKS)?.length ?? 0;
    if (lines > 2 || seen[at] === CARD_START || (gap.length === 0 && /[\p{L}\p{N}]/u.test(original.charAt(at - 1)))) return;
    COLUMNS.lastIndex = at;
    const record = COLUMNS.exec(text);
    ADJACENT.lastIndex = at;
    const match = record ?? ADJACENT.exec(text);
    if (match === null) return;
    const end = at + match[0].length;
    if (lines > 0) {
      LINE_REST.lastIndex = end;
      if (!LINE_REST.test(text)) return;
    }
    if (record === null) found.push([at, end]);
    else for (const group of COLUMN_VALUES) if (record.indices![group] !== undefined) found.push(record.indices![group] as Range);
    pos = end;
  }
}

/** Merkede felt og skrått utløp i `text`; posisjonene etter hvert av dem legges i `after`. */
function nearby(text: string, found: Range[], after: number[]): void {
  LABELLED.lastIndex = 0;
  for (let m = LABELLED.exec(text); m !== null; m = LABELLED.exec(text)) {
    const groups = m.groups as Record<string, string | undefined>;
    const type = groups["month"] !== undefined ? "month" : groups["year"] !== undefined ? "year" : groups["expiry"] !== undefined ? "expiry" : "cvv";
    const value = LABEL_VALUE[type] as RegExp;
    value.lastIndex = LABELLED.lastIndex;
    const v = value.exec(text);
    if (v === null) continue;
    found.push([v.index, v.index + v[0].length]);
    after.push(v.index + v[0].length);
  }
  SLASH_EXPIRY.lastIndex = 0;
  for (let m = SLASH_EXPIRY.exec(text); m !== null; m = SLASH_EXPIRY.exec(text)) {
    found.push([m.index, m.index + m[0].length]);
    after.push(m.index + m[0].length);
  }
}

/** Første indeks i `map` (ikke-synkende) med verdi >= `value`. */
function lowerBound(map: Uint32Array, value: number): number {
  let low = 0;
  let high = map.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if ((map[mid] as number) < value) low = mid + 1;
    else high = mid;
  }
  return low;
}

function scanRegion(source: string, start: number, end: number, anchors: readonly CardAnchor[], out: CardAnchor[]): void {
  const slice = source.slice(start, end);
  const local = anchors.map((anchor) => ({ start: anchor.start - start, end: anchor.end - start }));
  const found: CardAnchor[] = [];
  scanView(buildView(slice, 0, slice.length), local, found);
  // Et andre pass der de usynlige tegnene er blanke: visningen fjerner dem, så tallene på hver side ville ellers bli limt sammen. Hvert tegn erstattes av like mange blanke (samme posisjoner).
  const spaced = slice.replace(INVISIBLE, (hidden) => (VISIBLE_BREAKS.includes(hidden) ? hidden : " ".repeat(hidden.length)));
  if (spaced !== slice) scanView(buildView(spaced, 0, spaced.length), local, found);
  for (const range of found) out.push({ start: range.start + start, end: range.end + start });
}

function scanView(view: ScanView, anchors: readonly CardAnchor[], out: CardAnchor[]): void {
  const { text, map } = view;
  const found: Range[] = [];
  const inView = (at: number): number => (map === null ? at : lowerBound(map, at));
  const cards = anchors.map((anchor): Range => [inView(anchor.start), inView(anchor.end)]);
  // Kort-treffene kan overlappe (nummeret og måneden bak kan sammen også bestå kontrollsifferet): bare ikke-overlappende treff, de som slutter først, blankes og stopper en rekke, ellers skjules feltene bak. Feltene leses etter alle slutter.
  const primary: Range[] = [];
  for (const card of [...cards].sort((a, b) => a[1] - b[1] || a[0] - b[0])) if (card[0] >= (primary.at(-1)?.[1] ?? 0)) primary.push(card);
  const masked = blankCards(text, primary);
  const after = cards.map(([, end]) => end);
  nearby(masked, found, after);
  const seen = new Uint8Array(text.length + 1);
  for (const [start] of primary) seen[start] = CARD_START;
  // Også originalen: blankingen av et overlappende treff kan ta med feltene rett etter et annet.
  const unblanked = seen.slice();
  for (const from of after) {
    adjacent(masked, text, from, found, seen);
    adjacent(text, text, from, found, unblanked);
  }
  for (const [from, to] of found) out.push({ start: origStart(view, from), end: origEnd(view, to - 1) });
}

/**
 * Utløp og sikkerhetskoder ved kortene i `cards` (originalens koordinater) og ved kortmerker i teksten. Spennene returneres i originalens koordinater og kan overlappe hverandre.
 */
export function cardDataRanges(source: string, cards: readonly CardAnchor[], options: CardDataOptions = {}): CardAnchor[] {
  const anchors: CardAnchor[] = [...cards];
  for (let at = source.indexOf(CARD_MARKER); at !== -1; at = source.indexOf(CARD_MARKER, at + CARD_MARKER.length)) anchors.push({ start: at, end: at + CARD_MARKER.length });
  const out: CardAnchor[] = [];
  if (options.everywhere === true) {
    if (source.length > 0) scanRegion(source, 0, source.length, anchors, out);
    return out;
  }
  anchors.sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 0; i < anchors.length; ) {
    let start = Math.max(0, (anchors[i] as CardAnchor).start - BEHIND);
    let end = Math.min(source.length, (anchors[i] as CardAnchor).end + AHEAD);
    let next = i + 1;
    for (; next < anchors.length && (anchors[next] as CardAnchor).start - BEHIND <= end; next += 1) end = Math.min(source.length, Math.max(end, (anchors[next] as CardAnchor).end + AHEAD));
    for (let slack = 0; slack < EDGE_SLACK && start > 0 && EDGE.test(source.charAt(start - 1)); slack += 1) start -= 1;
    for (let slack = 0; slack < EDGE_SLACK && end < source.length && EDGE.test(source.charAt(end)); slack += 1) end += 1;
    scanRegion(source, start, end, anchors.slice(i, next), out);
    i = next;
  }
  return out;
}
