import type { RadarAdapterEntry, RadarAdapterInput, RadarAdapterResult, RadarSourceAdapter } from "@jarvis/contracts";
import { RADAR_MAX_DEPTH, RADAR_MAX_ENTRIES, RADAR_MAX_INPUT_CHARS, RADAR_MAX_RAW_SUMMARY_CHARS, RADAR_MAX_RAW_TITLE_CHARS, buildFacts, cutAtWord, failed } from "./bounded.ts";
import { htmlToText } from "./markup.ts";

/**
 * Atom (RFC 4287). NOT VERIFIED mot spesifikasjonsteksten i dette bygget (verten er ikke nåbar herfra): elementene `feed/entry`, `title`, `summary`, `content[@type]`, `published`, `updated`, `id`, `category[@term]`
 * og navnerommet `http://www.w3.org/2005/Atom` må sjekkes mot RFC 4287.
 *
 * Lineær skanner over én gjennomgang (ingen DOM, ingen regex over hele dokumentet). ALDRI DTD eller egne entiteter: enhver `<!` utenom kommentar og CDATA avviser hele dokumentet, og bare de fem forhåndsdefinerte
 * XML-entitetene og numeriske tegnreferanser dekodes. Alt som ikke er velformet (uavsluttet tagg/kommentar/CDATA, feil sluttagg, for dyp nesting, tekst utenfor roten) avviser HELE dokumentet.
 */
const ATOM_NAMESPACE = "http://www.w3.org/2005/Atom";
const MAX_TAG_CHARS = 4_096;
const MAX_ATTRIBUTES = 32;
const MAX_CATEGORIES = 32;

const XML_ENTITIES: Readonly<Record<string, string>> = Object.freeze({ amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" });

const isXmlChar = (cp: number): boolean => cp === 9 || cp === 10 || cp === 13 || (cp >= 0x20 && cp <= 0xd7ff) || (cp >= 0xe000 && cp <= 0xfffd) || (cp >= 0x10000 && cp <= 0x10ffff);

/** De fem forhåndsdefinerte entitetene og numeriske referanser. Ukjente navn (egendefinerte entiteter) står igjen ordrett og utvides ALDRI. */
export function decodeXmlText(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(#x[0-9A-Fa-f]{1,6}|#[0-9]{1,7}|[A-Za-z][A-Za-z0-9]{0,31});/g, (whole, ref: string) => {
    if (ref.startsWith("#")) {
      const cp = ref.startsWith("#x") ? Number.parseInt(ref.slice(2), 16) : Number.parseInt(ref.slice(1), 10);
      return String.fromCodePoint(isXmlChar(cp) ? cp : 0xfffd);
    }
    return Object.hasOwn(XML_ENTITIES, ref) ? (XML_ENTITIES[ref] as string) : whole;
  });
}

interface StartTag {
  readonly name: string;
  readonly attributes: ReadonlyArray<readonly [string, string]>;
  readonly selfClosing: boolean;
  readonly next: number;
}

const isNameStart = (c: string): boolean => /^[A-Za-z_:]$/.test(c);
const isNameChar = (c: string): boolean => /^[A-Za-z0-9_.:-]$/.test(c);
const isSpace = (c: string): boolean => c === " " || c === "\t" || c === "\n" || c === "\r";

/** Leser en starttagg fra `lt` (`<`); `null` = ikke velformet (da avvises hele dokumentet, så ingen posisjon leses to ganger). */
function readStartTag(src: string, lt: number): StartTag | null {
  const limit = lt + MAX_TAG_CHARS;
  let j = lt + 1;
  if (!isNameStart(src.charAt(j))) return null;
  while (j < src.length && isNameChar(src.charAt(j))) j += 1;
  const name = src.slice(lt + 1, j);
  const attributes: Array<readonly [string, string]> = [];
  const skipSpace = (from: number): number => {
    let k = from;
    while (k < src.length && isSpace(src.charAt(k))) k += 1;
    return k;
  };
  for (;;) {
    j = skipSpace(j);
    if (j > limit) return null;
    const c = src.charAt(j);
    if (c === ">") return { name, attributes, selfClosing: false, next: j + 1 };
    if (c === "/" && src.charAt(j + 1) === ">") return { name, attributes, selfClosing: true, next: j + 2 };
    let k = j;
    while (k < src.length && isNameChar(src.charAt(k))) k += 1;
    if (k === j) return null;
    const attribute = src.slice(j, k);
    k = skipSpace(k);
    if (src.charAt(k) !== "=") return null;
    k = skipSpace(k + 1);
    const quote = src.charAt(k);
    if (quote !== "\"" && quote !== "'") return null;
    const close = src.indexOf(quote, k + 1);
    if (close === -1 || close > limit) return null;
    const value = src.slice(k + 1, close);
    if (value.includes("<") || attributes.length >= MAX_ATTRIBUTES) return null;
    attributes.push([attribute, decodeXmlText(value)]);
    j = close + 1;
  }
}

const localName = (name: string): string => name.slice(name.lastIndexOf(":") + 1);
const prefixOf = (name: string): string => (name.includes(":") ? name.slice(0, name.lastIndexOf(":")) : "");
const attributeOf = (tag: StartTag, name: string): string | undefined => tag.attributes.find(([n]) => n === name)?.[1];

/** Rotelementet må være `feed` i Atom-navnerommet (ellers er det ikke Atom). */
function isAtomFeed(tag: StartTag): boolean {
  if (localName(tag.name) !== "feed") return false;
  const prefix = prefixOf(tag.name);
  return attributeOf(tag, prefix === "" ? "xmlns" : `xmlns:${prefix}`) === ATOM_NAMESPACE;
}

interface FieldText {
  text: string;
  /** Hele feltet uten kutt (aldri større enn dokumentet): KUN til innholdsdigesten. */
  full: string;
  /** `type`-attributtet (text | html | xhtml). */
  type: string;
  separate: boolean;
  /** Feltet er kuttet ved taket: senere biter legges aldri til (ellers limes de inn etter et fjernet halvord). */
  closed: boolean;
}

interface EntryFields {
  readonly fields: Readonly<Record<"title" | "summary" | "content" | "published" | "updated" | "id", FieldText>>;
  readonly categories: string[];
  /** Kategoriene uten kutt (til digesten). */
  readonly terms: string[];
  truncated: boolean;
}

const emptyField = (): FieldText => ({ text: "", full: "", type: "text", separate: false, closed: false });
const newEntry = (): EntryFields => ({ fields: { title: emptyField(), summary: emptyField(), content: emptyField(), published: emptyField(), updated: emptyField(), id: emptyField() }, categories: [], terms: [], truncated: false });

const fieldOf = (entry: EntryFields, name: string): FieldText | undefined => (Object.hasOwn(entry.fields, name) ? entry.fields[name as keyof EntryFields["fields"]] : undefined);
const fieldCap = (name: string): number => (name === "summary" || name === "content" ? RADAR_MAX_RAW_SUMMARY_CHARS : RADAR_MAX_RAW_TITLE_CHARS);

/** Legger tekst til et felt i oppføringen (kuttes ved taket, aldri midt i et ord; aldri ubegrenset vekst). */
function addText(entry: EntryFields, name: string, chunk: string): void {
  const field = fieldOf(entry, name);
  if (field === undefined || chunk === "") return;
  const cap = fieldCap(name);
  const joined = field.separate && field.full !== "" ? ` ${chunk}` : chunk;
  field.separate = false;
  field.full += joined;
  if (field.closed) return;
  // Ett tegn forbi taket følger med, så kuttet ser om det deler et ord.
  const combined = field.text + joined.slice(0, Math.max(0, cap - field.text.length) + 1);
  if (combined.length <= cap) {
    field.text = combined;
    return;
  }
  entry.truncated = true;
  field.closed = true;
  field.text = cutAtWord(combined, cap);
}

/** `type="html"` er escapet markup: dekodet én gang over, så taggene strippes. `text`/`xhtml` er allerede ren tekst. */
const asText = (field: FieldText): string => (field.type === "html" ? htmlToText(field.text, field.text.length) : field.text);

function finishEntry(entry: EntryFields, sourceName: string): RadarAdapterEntry {
  const f = entry.fields;
  const title = asText(f.title).trim();
  const summary = asText(f.summary).trim();
  const content = asText(f.content).trim();
  const id = f.id.text.trim();
  const facts = buildFacts({ published: (f.published.text || f.updated.text).trim() });
  const whole = (field: FieldText, cut: string): string => (field.closed ? asText({ ...field, text: field.full }).trim() : cut);
  const fullTitle = whole(f.title, title);
  const fullId = f.id.full.trim();
  return {
    // Nøkkelen lagres kun som digest og bygges av de ukuttede verdiene.
    key: fullId !== "" ? fullId : fullTitle !== "" ? fullTitle : sourceName,
    title,
    summary: summary !== "" ? summary : content,
    facts,
    scan: [...(summary !== "" && content !== "" ? [content] : []), ...entry.categories, ...(id === "" ? [] : [id])],
    uncut: [fullTitle, whole(f.summary, summary), whole(f.content, content), fullId, ...entry.terms]
  };
}

export const atomAdapter: RadarSourceAdapter = Object.freeze({
  id: "radar-adapter-atom",
  version: "1",
  format: "atom",
  parse({ body, sourceName }: RadarAdapterInput): RadarAdapterResult {
    if (body.length > RADAR_MAX_INPUT_CHARS) return failed("too_large");
    const src = body.charCodeAt(0) === 0xfeff ? body.slice(1) : body;
    const stack: Array<{ readonly name: string; readonly local: string }> = [];
    const entries: RadarAdapterEntry[] = [];
    let rootSeen = false;
    let truncated = false;
    let dropped = 0;
    let entry: EntryFields | null = null;
    let i = 0;
    while (i < src.length) {
      const lt = src.indexOf("<", i);
      const textEnd = lt === -1 ? src.length : lt;
      if (textEnd > i) {
        const raw = src.slice(i, textEnd);
        if (stack.length === 0) {
          if (raw.trim() !== "") return failed("malformed");
        } else if (entry !== null && stack.length >= 3) addText(entry, stack[2]!.local, decodeXmlText(raw));
      }
      if (lt === -1) break;
      if (src.startsWith("<!--", lt)) {
        const end = src.indexOf("-->", lt + 4);
        if (end === -1) return failed("malformed");
        i = end + 3;
        continue;
      }
      if (src.startsWith("<![CDATA[", lt)) {
        const end = src.indexOf("]]>", lt + 9);
        if (end === -1 || stack.length === 0) return failed("malformed");
        if (entry !== null && stack.length >= 3) addText(entry, stack[2]!.local, src.slice(lt + 9, end));
        i = end + 3;
        continue;
      }
      if (src.startsWith("<!", lt)) return failed("dtd_forbidden");
      if (src.startsWith("<?", lt)) {
        const end = src.indexOf("?>", lt + 2);
        if (end === -1) return failed("malformed");
        i = end + 2;
        continue;
      }
      if (src.startsWith("</", lt)) {
        const end = src.indexOf(">", lt + 2);
        if (end === -1 || end - lt > MAX_TAG_CHARS) return failed("malformed");
        if (stack.length === 0 || stack[stack.length - 1]!.name !== src.slice(lt + 2, end).trim()) return failed("malformed");
        stack.pop();
        if (entry !== null) {
          if (stack.length === 1) {
            entries.push(finishEntry(entry, sourceName));
            truncated ||= entry.truncated;
            entry = null;
          } else {
            // Et element inne i et felt er lukket: neste tekstbit skilles med mellomrom (`<p>a</p><p>b</p>`).
            const field = fieldOf(entry, stack[2]?.local ?? "");
            if (field !== undefined) field.separate = true;
          }
        }
        i = end + 1;
        continue;
      }
      const tag = readStartTag(src, lt);
      if (tag === null) return failed("malformed");
      i = tag.next;
      const local = localName(tag.name);
      if (stack.length === 0) {
        if (rootSeen) return failed("malformed");
        if (!isAtomFeed(tag)) return failed("wrong_shape");
        rootSeen = true;
      } else if (stack.length === 1 && local === "entry") {
        // Forbi taket leses ingenting mer inn (`entry` er null), men resten av dokumentet skannes: oppføringene TELLES, og en ødelagt hale forkaster dokumentet.
        if (entries.length >= RADAR_MAX_ENTRIES) {
          truncated = true;
          dropped += 1;
        } else entry = newEntry();
      } else if (entry !== null && stack.length >= 2) {
        const fieldName = stack.length === 2 ? local : stack[2]!.local;
        const field = fieldOf(entry, fieldName);
        if (field !== undefined) {
          if (stack.length === 2) field.type = (attributeOf(tag, "type") ?? "text").toLowerCase();
          field.separate = true;
        }
        if (stack.length === 2 && local === "category" && entry.categories.length < MAX_CATEGORIES) {
          const term = attributeOf(tag, "term");
          if (term !== undefined) {
            entry.categories.push(term.slice(0, 200));
            entry.terms.push(term);
          }
        }
      }
      if (tag.selfClosing) {
        // Et selvlukkende rotelement er en tom feed (alt etterpå avvises som andre rot); en selvlukkende `<entry/>` er en tom oppføring.
        if (stack.length === 1 && entry !== null) {
          entries.push(finishEntry(entry, sourceName));
          entry = null;
        }
        continue;
      }
      if (stack.length >= RADAR_MAX_DEPTH) return failed("too_deep");
      stack.push({ name: tag.name, local });
    }
    if (!rootSeen) return failed("wrong_shape");
    if (stack.length !== 0) return failed("malformed");
    return { error: null, entries, claims: [], truncated, unread: [], unreadOverflow: false, dropped, withdrawn: [] };
  }
});
