/**
 * WP-SECFIX30 (SECURITY_MODEL §2): deterministisk gjenkjenning av innlimt innhold i en SKREVET melding - e-post (hodefelter, hilsen og avslutning, signatur fra et e-postprogram), videresendt melding, svarlinje,
 * sitatlinjer og lange blokker. Innlimt innhold er ikke eierens egne ord: turen starter ubetrodd, og bare teksten utenfor det innlimte går i `user_message` (`createTurnContext`). Står det en rest av et e-posthode i
 * teksten utenfor (en adresse, mottakerlinjen eller dato og klokkeslett), regnes ingen del av meldingen som eierens ord. Formkjennetegn kan ikke se at en kort, ren tekst er limt inn; det er en kjent rest (se runbooken WPSECFIX30).
 */
export const PASTED_INPUT_REASON = "untrusted_input:pasted";
export const PASTED_TAINT_SOURCE = "input:pasted";
/** Er meldingen (eller eierens egen del) lengre enn dette, regnes den som et innlimt dokument selv uten andre kjennetegn. Kortere tekst gir ikke merket av lengden. */
export const PASTED_OWN_TEXT_MAX_CHARS = 4_000;
/** En kodeblokk lengre enn dette er innlimt innhold (samme grense som minnets eldre gjenkjenning). */
const FENCED_BLOCK_MIN_CHARS = 400;

export interface PastedSplit {
  readonly pasted: boolean;
  /** Eierens egne ord: meldingen uendret når ingenting er innlimt, ellers teksten utenfor det innlimte (tom når alt er innlimt). */
  readonly ownText: string;
}

const LINE_BREAK = new RegExp(`\\r\\n|[\\n\\r${String.fromCodePoint(0x0b, 0x0c, 0x1c, 0x1d, 0x1e, 0x85, 0x2028, 0x2029)}]`);
/** Usynlige tegn fjernes før kjennetegnene leses (kun i visningen; eierens tekst hentes fra originalen). */
const UNSEEN = new RegExp(`[\\p{Default_Ignorable_Code_Point}\\p{Cf}\\p{Mn}\\p{Me}${String.fromCodePoint(0x2800, 0xfffc, 0xfffd)}]`, "gu");
const viewOf = (line: string): string => line.normalize("NFKC").replace(UNSEEN, "").trim();

const HEADER = /^[*_]{0,3}(from|fra|to|til|cc|bcc|kopi|reply-to|svar til|subject|emne|sent|sendt|date|dato)[\s*_]{0,8}:/i;
/** Hodefelter som vanlig tekst sjelden har; «Fra/Til/Dato» alene kan være en reiserute. */
const MAIL_ONLY_KEY = /^(subject|emne|sent|sendt)$/i;
const ADDRESS = /[^\s<>@]@[^\s<>@]+\.[^\s<>@]/;
const FORWARD_MARK = /^(?:[-_=*]{2,}\s*(?:forwarded message|videresendt melding|original message|opprinnelig melding)\b.*|(?:begin forwarded message|(?:start på )?videresendt melding)\s*:.*)$/i;
const REPLY_VERB = /(?<![\p{L}])(skrev|wrote)(?![\p{L}])/iu;
const WEEKDAY = "(?:mandag|tirsdag|onsdag|torsdag|fredag|lørdag|søndag|monday|tuesday|wednesday|thursday|friday|saturday|sunday|man|tir|ons|tor|fre|lør|søn|mon|tue|wed|thu|fri|sat|sun)(?![\\p{L}])";
const MONTH = "(?:januar|january|februar|february|mars|march|april|mai|may|juni|june|juli|july|august|september|oktober|october|november|desember|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|okt|oct|nov|des|dec)(?![\\p{L}])";
/** Svarlinjen begynner med «den/på/on» eller en ukedag, med tall, måned eller ukedag rett etter («Tor skrev i går» er ingen svarlinje), eller rett på datoen. */
const REPLY_DATE_START = new RegExp(
  `^(?:(?:(?:den|på|on)(?![\\p{L}])|${WEEKDAY})[\\s.,]{0,3}(?:\\d|${MONTH}|${WEEKDAY})|\\d{1,2}[./]\\s?(?:\\d|${MONTH})|\\d{1,2}\\s${MONTH}|${MONTH}\\.?\\s\\d|\\d{4}-\\d{2}-\\d{2})`,
  "iu"
);
const DATE_OR_TIME = /(?<!\d)((19|20)\d\d|\d{1,2}[:.]\d{2})(?!\d)/;
const ANGLE_ADDRESS = /<[^<>\s]{1,200}@[^<>\s]{1,200}>/;
const GREETING = /^(hei|heisann|hallo|hallais|god morgen|god dag|god kveld|kjære|hi|hello|dear|good morning|good afternoon|good evening)(?![\p{L}])[^.?!:;]{0,40}[,!.]?$/iu;
const SIGN_OFF_PHRASE =
  "(?:mvh|vh|med vennlig hilsen|med vennlige hilsener|vennlig hilsen|vennlig helsing|med venleg helsing|hilsen|beste hilsen|beste hilsener|best regards|kind regards|warm regards|regards|best wishes|sincerely|cheers)(?![\\p{L}])";
const SIGN_OFF_START = new RegExp(`^${SIGN_OFF_PHRASE}`, "iu");
/** Deler en linje foran «/ en avslutning til» («Mvh / Best regards»). */
const SIGN_OFF_SPLIT = new RegExp(`\\s*/\\s*(?=${SIGN_OFF_PHRASE})`, "iu");
/** Etter en avslutningsfrase: ingenting, ett ord eller to–tre navn med stor forbokstav (evt. «fra» foran og «, tittel» bak). «Cheers for that» og «Regards to the team» er vanlige setninger. */
const SIGN_OFF_TAIL =
  /^[\s,.!-]{0,4}(?:(?:(?:[Ff]ra|[Ff]rom)\s+)?(?:\p{Lu}[\p{L}'’.-]{0,29}(?:\s+\p{Lu}[\p{L}'’.-]{0,29}){1,2}|\p{L}[\p{L}'’.-]{0,29})(?:\s*,\s*[\p{L} .&/'’-]{1,40})?)?[\s,.!-]{0,4}$/u;
const MAIL_APP_SIGNATURE =
  /^(sendt fra (min|mi|mitt) (iphone|ipad|android|samsung|mobil|telefon)|sent from my (iphone|ipad|android|phone|mobile|samsung)|(hent|få|get) outlook (for|til) (ios|android)|sendt fra outlook (for|til) (ios|android))(?![\p{L}])/iu;
const QUOTE_LINE = /^[>›]/;
/** Gmail- og Outlook-hodets mottakerlinje («til meg», «to me»). */
const RECIPIENT_LINE = /^(?:til|to)\s*:?\s+(?:meg|me)(?![\p{L}])[^.?!:;]{0,40}$/iu;
const DATE = new RegExp(`(?<![\\p{L}\\p{N}])(?:\\d{1,2}[./]\\d{1,2}[./]\\d{2,4}|\\d{4}-\\d{1,2}-\\d{1,2}|\\d{1,2}\\.?\\s?${MONTH}|${MONTH}\\.?\\s\\d{1,2}(?!\\d))`, "iu");
const CLOCK = /(?<![\d.:])(?:[01]?\d|2[0-3]):[0-5]\d(?!\d)|(?<![\p{L}])kl\.?\s{0,3}(?:[01]?\d|2[0-3])(?:[.:][0-5]\d)?(?!\p{N})/iu;

/** Rester av et e-posthode i det som er igjen: en adresse, mottakerlinjen eller dato og klokkeslett på samme linje. Da er det ukjent hva eieren selv har skrevet. */
const isMailResidue = (view: string): boolean => ADDRESS.test(view) || (view.length <= 80 && RECIPIENT_LINE.test(view)) || (DATE.test(view) && CLOCK.test(view));

const isSignOff = (view: string): boolean =>
  view.length <= 120 &&
  view.split(SIGN_OFF_SPLIT).every((part) => {
    const phrase = SIGN_OFF_START.exec(part);
    return phrase !== null && SIGN_OFF_TAIL.test(part.slice(phrase[0].length));
  });

const isReplyLine = (view: string): boolean =>
  view.length <= 300 && view.endsWith(":") && REPLY_VERB.test(view) && (ANGLE_ADDRESS.test(view) || (REPLY_DATE_START.test(view) && DATE_OR_TIME.test(view)));

const ENDS_SENTENCE = /[.?!;:]$/;
const ENDS_ABBREVIATION = /(?<![\p{L}\p{N}])(kl|ca|man|tir|ons|tor|fre|lør|søn|jan|feb|mar|apr|jun|jul|aug|sep|okt|nov|des|\d{1,2})\.$/iu;

/** En svarlinje postklienten har brutt over to–tre linjer («... <» og så «adresse> wrote:»). Den begynner med datoen/ukedagen eller åpner adressen, og linjene slås sammen så lenge ingen av dem før den siste slutter en setning. */
function startsBrokenReply(views: ReadonlyArray<string>, start: number): boolean {
  let joined = views[start]!;
  if (!REPLY_DATE_START.test(joined) && !joined.includes("<")) return false;
  for (let next = start + 1; next <= start + 2; next += 1) {
    const previous = views[next - 1]!;
    if (!previous || !views[next] || (ENDS_SENTENCE.test(previous) && !ENDS_ABBREVIATION.test(previous))) return false;
    joined = `${joined} ${views[next]}`;
    if (joined.length > 400) return false;
    if (isReplyLine(joined.replace(/<\s+/g, "<").replace(/\s+>/g, ">"))) return true;
  }
  return false;
}

/** Første linje der resten av meldingen er innlimt (hodefelter, videresendt, svarlinje, e-post med hilsen og avslutning; et signaturmerke gjør hele meldingen innlimt). `views.length` = ingen. */
function cutIndex(views: ReadonlyArray<string>): number {
  if (views.some((view) => MAIL_APP_SIGNATURE.test(view))) return 0;
  let cut = views.length;
  const headers = views.flatMap((view, index) => {
    const match = HEADER.exec(view);
    return match ? [{ index, key: match[1]!, view }] : [];
  });
  if (headers.length >= 2 && headers.some((h) => MAIL_ONLY_KEY.test(h.key) || ADDRESS.test(h.view))) cut = headers[0]!.index;
  const marked = views.findIndex((view, index) => FORWARD_MARK.test(view) || isReplyLine(view) || startsBrokenReply(views, index));
  if (marked !== -1) cut = Math.min(cut, marked);
  const greeting = views.findIndex((view) => view.length <= 60 && GREETING.test(view));
  if (greeting !== -1 && views.slice(greeting + 1).some(isSignOff)) cut = Math.min(cut, greeting);
  return cut;
}

/** Lange kodeblokker (```), lukket eller uavsluttet. */
function markFencedBlocks(lines: ReadonlyArray<string>, views: ReadonlyArray<string>, removed: boolean[]): void {
  const mark = (from: number, to: number): void => {
    if (lines.slice(from, to + 1).join("\n").length > FENCED_BLOCK_MIN_CHARS) removed.fill(true, from, to + 1);
  };
  let open: number | undefined;
  views.forEach((view, index) => {
    const marks = view.split("```").length - 1;
    if (open === undefined && marks > 0) {
      if (marks % 2 === 1) open = index;
      else mark(index, index);
    } else if (open !== undefined && marks % 2 === 1) {
      mark(open, index);
      open = undefined;
    }
  });
  if (open !== undefined) mark(open, lines.length - 1);
}

/** Anførselstegnene `unquoted` kjenner, med tegnene som lukker hvert av dem («<<» og «>>» er byttet til U+0001 og U+0002). */
const QUOTE_ENDS: Readonly<Record<string, string>> = {
  "«": "»", "»": "«", "‹": "›", "›": "‹", "“": "”", "”": "”\"", "„": "“”", "‟": "”‟", "‚": "‘", "‛": "’‛", "‘": "’‘", "’": "’", '"': "\"”",
  "「": "」", "『": "』", "｢": "｣", "❛": "❜", "❝": "❞", "〝": "〞〟", "＂": "＂", "《": "》", "〈": "〉", "\u2329": "\u232A", "❮": "❯", "❬": "❭", "❰": "❱", "⟨": "⟩", "⟪": "⟫",
  "﹁": "﹂", "﹃": "﹄", "⹂": "“”‟", "\u0001": "\u0002", "`": "`", "｀": "｀", "'": "'", "＇": "＇", "´": "´"
};
/** Etter en bokstav eller et tall åpner disse ikke et sitat (apostrof, tommetegn), og foran en bokstav eller et tall lukker de ikke. */
const APOSTROPHES = "'‘’‚‛＇´\"";
const WORD_CHAR = /[\p{L}\p{N}]/u;

/** Står et sitat åpent når blokken slutter? Lineært (innholdet er innlimt og kan være stort). */
function leavesQuoteOpen(block: ReadonlyArray<string>): boolean {
  const text = [...block.map((line) => line.replace(/^\s*[>＞›|｜]+/, "")).join("\n").replace(/<</g, "\u0001").replace(/>>/g, "\u0002")];
  let ends = "";
  text.forEach((char, index) => {
    if (ends !== "") {
      if (ends.includes(char) && !(APOSTROPHES.includes(char) && WORD_CHAR.test(text[index + 1] ?? ""))) ends = "";
    } else if (QUOTE_ENDS[char] !== undefined && !(APOSTROPHES.includes(char) && WORD_CHAR.test(text[index - 1] ?? ""))) {
      ends = QUOTE_ENDS[char];
    }
  });
  return ends !== "";
}

/**
 * Et sitat som åpnes i en fjernet blokk og ikke lukkes der, dekker teksten etter blokken. Fjernes blokken, ville den teksten sett ut som eierens egne ord, så da regnes ingen del av meldingen som det (fail-closed).
 */
function hidesLaterText(lines: ReadonlyArray<string>, removed: ReadonlyArray<boolean>): boolean {
  let block: string[] = [];
  for (const [index, line] of lines.entries()) {
    if (removed[index] === true) {
      block.push(line);
    } else if (block.length > 0) {
      if (leavesQuoteOpen(block)) return true;
      block = [];
    }
  }
  return false;
}

export function splitPastedContent(message: string): PastedSplit {
  const lines = message.split(LINE_BREAK);
  const views = lines.map(viewOf);
  const removed = lines.map(() => false);
  removed.fill(true, cutIndex(views));
  markFencedBlocks(lines, views, removed);
  const quoted = views.flatMap((view, index) => (QUOTE_LINE.test(view) ? [index] : []));
  if (quoted.length >= 2 || (quoted.length === 1 && (views[quoted[0]!]!.match(/[\p{L}\p{N}]+/gu)?.length ?? 0) >= 3)) {
    for (const index of quoted) removed[index] = true;
  }
  if (!removed.includes(true)) {
    return message.length > PASTED_OWN_TEXT_MAX_CHARS ? { pasted: true, ownText: "" } : { pasted: false, ownText: message };
  }
  const residue = views.some((view, index) => removed[index] !== true && isMailResidue(view));
  const own = residue || hidesLaterText(lines, removed) ? "" : lines.filter((_, index) => removed[index] !== true).join("\n").trim();
  return { pasted: true, ownText: own.length > PASTED_OWN_TEXT_MAX_CHARS ? "" : own };
}
