/**
 * WP-SECFIX30 (SECURITY_MODEL §2): deterministisk gjenkjenning av innlimt innhold i en SKREVET melding - e-post (hodefelter, kopiert meldingshode, hilsen og avslutning, signatur fra et e-postprogram), videresendt
 * melding, svarlinje, sitatlinjer og lange blokker. Innlimt innhold er ikke eierens egne ord: turen starter ubetrodd, og bare teksten utenfor det innlimte går i `user_message` (`createTurnContext`). Står det en rest
 * av et e-posthode i teksten utenfor, regnes ingen del av meldingen som eierens ord. Formkjennetegn kan ikke se at en kort, ren tekst er limt inn; det er en kjent rest (se runbooken WPSECFIX30).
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
/** Svarlinjen begynner med «den/på/on» eller en ukedag, med tall, måned eller ukedag rett etter («Tor skrev i går» er ingen svarlinje), eller rett på en dato med årstall eller månedsnavn. */
const REPLY_DATE_START = new RegExp(
  `^(?:(?:(?:den|på|on)(?![\\p{L}])|${WEEKDAY})[\\s.,]{0,3}(?:\\d|${MONTH}|${WEEKDAY})|\\d{1,2}[./]\\s?\\d{1,2}[./]\\s?(?:\\d{2}){1,2}(?!\\d)|\\d{1,2}[./]?\\s?${MONTH}|${MONTH}\\.?\\s\\d|\\d{4}-\\d{2}-\\d{2})`,
  "iu"
);
const DATE_OR_TIME = /(?<!\d)((19|20)\d\d|\d{1,2}[:.]\d{2})(?!\d)/;
const ANGLE_ADDRESS = /<[^<>\s]{1,200}@[^<>\s]{1,200}>/;
const GREETING = /^(hei|heisann|hallo|hallais|god morgen|god dag|god kveld|kjære|hi|hello|dear|good morning|good afternoon|good evening)(?![\p{L}])[^.?!:;]{0,40}[,!.]?$/iu;
/** En hilsen som slutter med punktum har høyst fire ord («Hei Ola Nordmann.»); lengre er en vanlig setning. */
const GREETING_PERIOD_MAX_WORDS = 4;
const SIGN_OFF_PHRASE =
  "(?:mvh|vh|med vennlig hilsen|med vennlige hilsener|vennlig hilsen|vennlig helsing|med venleg helsing|hilsen|beste hilsen|beste hilsener|best regards|kind regards|warm regards|regards|best wishes|sincerely|cheers)(?![\\p{L}])";
const SIGN_OFF_START = new RegExp(`^${SIGN_OFF_PHRASE}`, "iu");
/** Deler en linje foran «/ en avslutning til» («Mvh / Best regards»). */
const SIGN_OFF_SPLIT = new RegExp(`\\s*/\\s*(?=${SIGN_OFF_PHRASE})`, "iu");
/** Etter en avslutningsfrase kan navnet stå fritt (små bokstaver, to navn, tittel), men det er kort og begynner ikke med et småord: «Cheers for that» og «Hilsen til familien» er vanlige setninger. */
const SIGN_OFF_TAIL_MAX_CHARS = 60;
/** «i» og «å» bare foran mellomrom, så initialer («I. Hansen») ikke rammes. */
const SMALL_WORD =
  /^(?:(?:for|to|til|med|på|om|av|etter|uten|som|at|så|og|men|eller|hvis|fordi|når|det|dette|deg|dere|meg|oss|seg|jeg|er|var|blir|ble|skal|skulle|kan|kunne|vil|ville|må|måtte|bør|burde|har|hadde|ikke|hva|hvor|hvordan|hvorfor|that|this|these|those|the|of|on|in|at|about|with|you|your|me|it|is|are|was|be|and|or|but|so|if|as|what|how)(?![\p{L}\p{N}])|(?:i|å)(?=\s))/iu;
const MAIL_APP_SIGNATURE =
  /^(sendt fra (min|mi|mitt) (iphone|ipad|android|samsung|mobil|telefon)|sent from my (iphone|ipad|android|phone|mobile|samsung)|(hent|få|get) outlook (for|til) (ios|android)|sendt fra outlook (for|til) (ios|android))(?![\p{L}])/iu;
const QUOTE_LINE = /^[>›]/;
/** Gmail-hodets mottakerlinje alene («til meg», «to me, Kari»); «To me this looks wrong» er eierens egen setning. «Til:»/«To:» står for seg. */
const RECIPIENT_SIGNAL = /^(?:til|to)\s{1,3}(?:meg|me)(?:\s{0,3},\s{0,3}[\p{L}'’.-]{1,30}(?:\s[\p{L}'’.-]{1,30})?){0,6}$/iu;
/** «Til:»/«To:» (Outlooks mottakerlinje). */
const RECIPIENT_HEADER = /^[*_]{0,3}(?:til|to)[\s*_]{0,8}:/i;
const DATE = new RegExp(`(?<![\\p{L}\\p{N}])(?:\\d{1,2}[./]\\d{1,2}[./]\\d{2,4}|\\d{4}-\\d{1,2}-\\d{1,2}|\\d{1,2}\\.?\\s?${MONTH}|${MONTH}\\.?\\s\\d{1,2}(?!\\d))`, "iu");
const CLOCK = /(?<![\d.:])(?:[01]?\d|2[0-3]):[0-5]\d(?!\d)|(?<![\p{L}])kl\.?\s{0,3}(?:[01]?\d|2[0-3])(?:[.:][0-5]\d)?(?!\p{N})/iu;
/** Bare et klokkeslett (Outlook skriver ikke datoen samme dag). */
const CLOCK_ONLY = /^(?:kl\.?\s{0,3})?(?:[01]?\d|2[0-3])[:.][0-5]\d(?:\s{0,3}[ap]\.?m\.?)?(?:\s{0,3}\([^()]{0,40}\))?$/iu;
/** «(for 2 timer siden)», «(2 days ago)». */
const RELATIVE_TIME = /\([^()]{0,40}(?:siden|ago)\)/iu;

const wordCount = (text: string): number => text.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu)?.length ?? 0;

/** Det som hører til et tidspunkt, fjernet før de andre ordene i en linje telles. */
const TIME_PARTS: ReadonlyArray<RegExp> = [
  new RegExp(RELATIVE_TIME.source, "giu"),
  new RegExp(DATE.source, "giu"),
  new RegExp(CLOCK.source, "giu"),
  new RegExp(`(?<![\\p{L}\\p{N}])(?:${WEEKDAY}|${MONTH}|(?:kl|klokken|at|am|pm)(?![\\p{L}])|(?:19|20)\\d\\d(?!\\d))`, "giu")
];

/** Ordene i en linje utenom adresser og det som hører til et tidspunkt. */
const otherWords = (view: string): number =>
  wordCount(TIME_PARTS.reduce((text, part) => text.replace(part, " "), view.split(/\s+/).filter((token) => !token.includes("@")).join(" ")));

/** Hodelignende linje: en «<adresse>», eller høyst tre andre ord. En setning med en adresse eller en frist i er eierens egen. */
const HEADER_LIKE_MAX_OTHER_WORDS = 3;
const isHeaderLike = (view: string): boolean => ANGLE_ADDRESS.test(view) || otherWords(view) <= HEADER_LIKE_MAX_OTHER_WORDS;

/** Rester av et e-posthode i det som er igjen: en hodelignende linje med adresse eller dato og klokkeslett, mottakerlinjen, «Til:» eller bare et klokkeslett. Da er det ukjent hva eieren selv har skrevet. */
const isMailResidue = (view: string): boolean =>
  ((ADDRESS.test(view) || (DATE.test(view) && CLOCK.test(view))) && isHeaderLike(view)) ||
  RECIPIENT_SIGNAL.test(view) ||
  RECIPIENT_HEADER.test(view) ||
  CLOCK_ONLY.test(view);

/** Gmail-kopiens avsenderlinje «Navn <adresse>»: navnet har stor forbokstav og høyst fem ledd, og etter adressen står ingen andre ord enn et tidspunkt. */
const NAME_PART = "(?:(?:von|van|de|der|af|av|da|del|la|le)(?![\\p{L}])|\\p{Lu}[\\p{L}'’.-]{0,29})";
const SENDER_LINE = new RegExp(`^["']?\\p{Lu}[\\p{L}'’.-]{0,29}(?:,?\\s{1,3}${NAME_PART}){0,4}["']?\\s{0,3}<[^<>\\s]{1,200}@[^<>\\s]{1,200}>`, "u");
/** To ulike signaler fra et kopiert meldingshode står høyst så mange linjer fra hverandre. */
const HEADER_PAIR_MAX_DISTANCE = 3;

const isSenderLine = (view: string): boolean => {
  const match = SENDER_LINE.exec(view);
  return match !== null && otherWords(view.slice(match[0].length)) === 0;
};

const isTimeLine = (view: string): boolean => CLOCK.test(view) && (DATE.test(view) || RELATIVE_TIME.test(view)) && otherWords(view) <= HEADER_LIKE_MAX_OTHER_WORDS;

/** Signalene i et kopiert meldingshode, nummerert i rekkefølgen kopien har dem: avsender (0), tidspunkt (1), mottaker (2). */
const headerSignals = (view: string): ReadonlyArray<number> => [
  ...(isSenderLine(view) ? [0] : []),
  ...(isTimeLine(view) ? [1] : []),
  ...(RECIPIENT_SIGNAL.test(view) ? [2] : [])
];

/**
 * Første linje i det første paret av ulike signaler i kopiens rekkefølge, når det står annen tekst etter paret: en kopiert e-post har en kropp, «Inviter … <adresse>» med en datolinje har ikke.
 * `views.length` = ingen. Lineær: hver linje ser bare på de tre foran.
 */
function headerPairStart(views: ReadonlyArray<string>): number {
  const signals = views.map(headerSignals);
  let lastBody = -1;
  for (const [index, view] of views.entries()) if (view !== "" && signals[index]!.length === 0) lastBody = index;
  for (let index = 0; index < lastBody; index += 1) {
    for (let other = Math.max(0, index - HEADER_PAIR_MAX_DISTANCE); other <= index; other += 1) {
      if (signals[other]!.some((earlier) => signals[index]!.some((signal) => earlier < signal))) return other;
    }
  }
  return views.length;
}

const isGreeting = (view: string): boolean => view.length <= 60 && GREETING.test(view) && (!view.endsWith(".") || wordCount(view) <= GREETING_PERIOD_MAX_WORDS);

const isSignOffTail = (rest: string): boolean => {
  const tail = rest.replace(/^[^\p{L}\p{N}]+/u, "").replace(/^(?:fra|from)\s+/iu, "");
  return tail.length <= SIGN_OFF_TAIL_MAX_CHARS && !SMALL_WORD.test(tail);
};

const isSignOff = (view: string): boolean =>
  view.length <= 120 &&
  view.split(SIGN_OFF_SPLIT).every((part) => {
    const phrase = SIGN_OFF_START.exec(part);
    return phrase !== null && isSignOffTail(part.slice(phrase[0].length));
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

/** Første linje der resten av meldingen er innlimt (hodefelter, videresendt, svarlinje, e-post med hilsen og avslutning, ellers et kopiert meldingshode; et signaturmerke gjør hele meldingen innlimt). `views.length` = ingen. */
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
  const greeting = views.findIndex(isGreeting);
  if (greeting !== -1 && views.slice(greeting + 1).some(isSignOff)) cut = Math.min(cut, greeting);
  return cut === views.length ? headerPairStart(views) : cut;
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
