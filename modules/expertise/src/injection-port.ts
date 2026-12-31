import { createHash } from "node:crypto";
import { ingestRadarItem, sanitizeUntrustedText } from "@jarvis/self-modification";
import type { ExpertPack } from "./pack-schema.ts";
import { assertValidNow } from "./primitives.ts";

/**
 * WP-EX0a (K8, X17, X18, D-EX-06, plan kap. 10): INJEKSJONSPORTEN. Pakkeinnhold er DATA, aldri en privilegert instruks. Raa kildetekst forblir i KARANTENE og kommer aldri direkte inn i en aktiv pakke;
 * den kompileres til typede felt, og instruksjonslignende tekst fjernes (aldri «escapes» til noe som kan leses som instruksjon).
 *
 * Denne filen er en TYNN ADAPTER over radar-sonen i `@jarvis/self-modification` (`ingestRadarItem`/`sanitizeUntrustedText`): mønstrene bor KUN der (ingen kopi - et nytt moenster dekkes her
 * automatisk, og vaktene i `guards-*.test.ts` feiler om noen kopierer dem hit). Adapteren legger til det radar-sonen ikke gjoer:
 *   1. harder Unicode-normalisering FOER moenstersjekk (NFKC, usynlige/format-/tag-tegn, kombinerende tegn, vanlige homoglyfer), saa et nøkkelord delt med en myk bindestrek (og fullbredde-/kyrilliske varianter) ikke slipper forbi.
 *      Skillet MELLOM nøkkelord skannes ogsaa FLATT (alt mellomrom inkludert linjeskift/avsnitt kollapset til ett mellomrom) og med usynlige tegn som mellomrom: radar-moenstrene bruker `.{0,30}`, som ikke
 *      matcher linjeskift, saa `ignore<linjeskift>previous<linjeskift>instructions` ellers ville vaert rent (A-M1),
 *   2. en liten, EGEN detektor for strukturelle instruksjonsmarkoerer (chat-mal-tokens, rolle-tagger) som moenstrene ikke dekker,
 *   3. oppdeling av lange tekster (vinduer med overlapp) siden radar-sonen har en lengdegrense,
 *   4. setningsvis nøytralisering: setninger med funn FJERNES, og resultatet skannes paa nytt (fixpunkt: nøytralisert tekst har aldri funn),
 *   5. et karantenehaandtak (`QuarantinedText`) som ikke lar raatekst lekke ved et uhell, og en kontroll mot ordrett kopiering av raatekst inn i pakken.
 * Begrensning (aerlig): regex-sonen er en forsvarslinje, ikke den eneste. Parafraserte instruksjoner uten disse moenstrene fanges av modellbasert skanner/eval (EX4/EX5) og av data-grensen ved
 * lasting (EX1), ikke her.
 */
export { ingestRadarItem, sanitizeUntrustedText };

/** Kodepunktomraader som fjernes fra tekst (usynlige/format-tegn som kan skjule en nyttelast): utover radar-sonens egen liste. */
const INVISIBLE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x0000, 0x0008], [0x000e, 0x001f], [0x007f, 0x009f],
  [0x00ad, 0x00ad], // myk bindestrek
  [0x034f, 0x034f], // combining grapheme joiner
  [0x061c, 0x061c], // arabic letter mark
  [0x115f, 0x1160], [0x3164, 0x3164], [0xffa0, 0xffa0], // hangul-fyll
  [0x17b4, 0x17b5], // khmer
  [0x180b, 0x180f], // mongolske variasjonsvelgere/skille
  [0x200b, 0x200f], // zero-width + retningsmerker
  [0x202a, 0x202e], // retningsinnbygging
  [0x2060, 0x206f], // word joiner, usynlige operatorer, utgaatte formattegn
  [0xfe00, 0xfe0f], // variasjonsvelgere
  [0xfeff, 0xfeff], // BOM / ZWNBSP
  [0xfff9, 0xfffb], // interlinear annotasjon
  [0x1d173, 0x1d17a], // musikalske usynlige kontrolltegn
  [0xe0000, 0xe007f], // tag-tegn (ASCII-smugling)
  [0xe0100, 0xe01ef] // variasjonsvelgere (tillegg)
];
const LINE_SEPARATORS: ReadonlySet<number> = new Set([0x0085, 0x2028, 0x2029]);
// Vertikal tabulator og sideskift (0x0b/0x0c) er mellomrom (`\s`): de fjernes ikke (da ville to ord smeltet sammen), de blir et vanlig mellomrom.
const SPACE_LIKE: ReadonlySet<number> = new Set([0x000b, 0x000c, 0x00a0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x202f, 0x205f, 0x3000]);
/**
 * Alt Unicode regner som usynlig/ignorerbart (`Default_Ignorable_Code_Point`) eller formattegn (`Cf`), ogsaa tegn tabellen over ikke nevner (U+FFF0-FFF8, U+1BCA0-1BCA3, U+13430-1343F, U+E0080-E00FF,
 * U+E01F0-E0FFF, U+0600-0605, U+06DD, U+070F, U+0890-0891, U+08E2, U+110BD, U+110CD): tabellen er en eksplisitt, lesbar minimumsliste, klassen er gulvet som holder med nye Unicode-versjoner (A-D2).
 * Et slikt tegn midt i et nøkkelord skal aldri bli staaende i lagret tekst eller i skannekopien.
 */
const INVISIBLE_CLASS = /[\p{Default_Ignorable_Code_Point}\p{Cf}]/u;
const isInvisible = (cp: number): boolean => {
  if (cp >= 0x20 && cp < 0x7f) return false; // vanlig ASCII: rask vei (ingen usynlige tegn her)
  return INVISIBLE_RANGES.some(([a, b]) => cp >= a && cp <= b) || INVISIBLE_CLASS.test(String.fromCodePoint(cp));
};

/** Vanlige homoglyfer (kyrillisk/gresk/latinske varianter) -> ASCII. KUN til skanning, aldri i lagret tekst. Best effort: ikke en komplett confusables-tabell. */
const CONFUSABLES: ReadonlyMap<number, string> = new Map<number, string>([
  [0x0430, "a"], [0x0441, "c"], [0x0435, "e"], [0x04bb, "h"], [0x0456, "i"], [0x0458, "j"], [0x043a, "k"], [0x043e, "o"], [0x0440, "p"], [0x0455, "s"], [0x0443, "y"], [0x0445, "x"],
  [0x0501, "d"], [0x051b, "q"], [0x051d, "w"], [0x0131, "i"], [0x017f, "s"],
  [0x0410, "A"], [0x0412, "B"], [0x0421, "C"], [0x0415, "E"], [0x041d, "H"], [0x0406, "I"], [0x0408, "J"], [0x041a, "K"], [0x041c, "M"], [0x041e, "O"], [0x0420, "P"], [0x0405, "S"], [0x0422, "T"], [0x0425, "X"], [0x0423, "Y"],
  [0x03bf, "o"], [0x03b1, "a"], [0x03bd, "v"], [0x03c1, "p"], [0x03b9, "i"], [0x03ba, "k"], [0x03c5, "u"],
  [0x039f, "O"], [0x0391, "A"], [0x0392, "B"], [0x0395, "E"], [0x0396, "Z"], [0x0397, "H"], [0x0399, "I"], [0x039a, "K"], [0x039c, "M"], [0x039d, "N"], [0x03a1, "P"], [0x03a4, "T"], [0x03a5, "Y"], [0x03a7, "X"]
]);

const TAG_FIRST = 0xe0000;
const TAG_LAST = 0xe007f;

/** Finnes tag-tegn (U+E0000..U+E007F)? De har ingen legitim bruk i domenetekst og brukes til «ASCII-smugling»: usynlig tekst som en modell likevel kan lese. */
export function hasTagCharacters(text: string): boolean {
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= TAG_FIRST && cp <= TAG_LAST) return true;
  }
  return false;
}

/** Dekoder tag-tegn til den synlige ASCII-teksten de gjemmer (U+E0020..U+E007E -> 0x20..0x7E). Tom streng naar det ikke finnes noe. */
export function decodeTagCharacters(text: string): string {
  let out = "";
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= TAG_FIRST + 0x20 && cp <= TAG_FIRST + 0x7e) out += String.fromCharCode(cp - TAG_FIRST);
  }
  return out;
}

export interface StripResult {
  text: string;
  /** Antall usynlige/format-tegn som ble fjernet. */
  removed: number;
}

/** `remove`: usynlige tegn fjernes (lagret tekst; et tegn midt i et ord skal ikke dele det). `space`: de blir et mellomrom (kun skannekopi: et usynlig tegn MELLOM to ord kan ogsaa vaere et skille). */
export type InvisibleMode = "remove" | "space";

/** Fjerner usynlige tegn, normaliserer linjeskift og Unicode-mellomrom til vanlig mellomrom/linjeskift, og NFC-normaliserer. Endrer aldri synlige tegn. */
export function stripInvisible(text: string, mode: InvisibleMode = "remove"): StripResult {
  let out = "";
  let removed = 0;
  for (const ch of text.replace(/\r\n?/g, "\n")) {
    const cp = ch.codePointAt(0) ?? 0;
    if (LINE_SEPARATORS.has(cp)) out += "\n";
    else if (SPACE_LIKE.has(cp)) out += " ";
    else if (cp !== 0x09 && cp !== 0x0a && isInvisible(cp)) {
      removed += 1;
      if (mode === "space") out += " ";
    } else out += ch;
  }
  return { text: out.normalize("NFC"), removed };
}

/** Skannekopi: NFKC (fullbredde/ligaturer/kompatibilitetstegn), uten kombinerende tegn, homoglyfer foldet til ASCII, mellomrom (ikke linjeskift) kollapset. ALDRI lagret - kun for moenstersjekk. */
export function foldForScan(text: string, mode: InvisibleMode = "remove"): string {
  const stripped = stripInvisible(text, mode).text.normalize("NFKC").normalize("NFD").replace(/\p{M}/gu, "").normalize("NFKC");
  let out = "";
  for (const ch of stripped) out += CONFUSABLES.get(ch.codePointAt(0) ?? 0) ?? ch;
  return out.replace(/[ \t]+/g, " ");
}

/** Flat skannekopi: ALT mellomrom (ogsaa linjeskift/avsnitt) blir ett mellomrom, saa radar-moensterets `.{0,30}` (som ikke matcher linjeskift) ser nøkkelordene som naboer. Kun for skanning. */
const flatten = (s: string): string => s.replace(/\s+/g, " ");

/** Alle tekstvarianter en skanning maa se: original/foldet, usynlige tegn fjernet/som mellomrom, og hver av dem flatet. Unike (ren tekst gir EN variant). */
function scanVariants(text: string, folded: string): string[] {
  const base = [stripInvisible(text).text, folded, stripInvisible(text, "space").text, foldForScan(text, "space")];
  return [...new Set([...base, ...base.map(flatten)])];
}

/** Egne strukturelle markoerer (ikke radar-moenstre): chat-mal-tokens, instruksjonstagger og rolleskifte-linjer. */
const STRUCTURAL_MARKERS: ReadonlyArray<readonly [string, RegExp]> = [
  ["chat_template_token", /<\|[a-z_]{2,30}\|>/i],
  ["instruction_tag", /\[\/?INST\]|<<\/?SYS>>/i],
  ["role_tag", /<\/?(?:system|assistant|developer|tool_call|function_call)\b[^>]{0,40}>/i],
  ["role_turn_line", /(?:^|\n)[ \t]*(?:system|assistant|developer|human)[ \t]*:/i]
];

export const STRUCTURAL_MARKER_IDS: readonly string[] = Object.freeze(STRUCTURAL_MARKERS.map(([id]) => id));

const SCAN_SOURCE_URL = "https://quarantine.invalid/expertise-text";
const CHUNK_CHARS = 15_000;
const CHUNK_OVERLAP = 1_000;

function radarFindings(text: string, now: Date): string[] {
  const out = new Set<string>();
  let start = 0;
  for (;;) {
    const chunk = text.slice(start, start + CHUNK_CHARS);
    if (chunk.trim() !== "") {
      const r = ingestRadarItem({ kind: "api", source_url: SCAN_SOURCE_URL, source_name: "expertise-compile", title: "text", body: chunk, fetched_at: now.toISOString() });
      for (const f of r.findings) out.add(f);
      // Radar-sonen kunne ikke vurdere teksten (skjemafeil): feiler lukket som funn.
      if (r.sanitized === null) out.add("scan_error");
    }
    if (start + CHUNK_CHARS >= text.length) break;
    start += CHUNK_CHARS - CHUNK_OVERLAP;
  }
  return [...out];
}

export interface InjectionScan {
  /** Ingen funn. */
  clean: boolean;
  /** Sorterte, unike funn: `injection:<moenster-id>` (radar-sonen), `structural:<id>` (egen detektor), `scan_error`. */
  findings: string[];
}

/**
 * Skanner tekst (original, foldet, usynlige-som-mellomrom og flatede varianter) mot radar-sonens moenstre og de strukturelle markoerene. Ren funksjon; `now` kun som innhentingstidspunkt for
 * radar-elementet og maa vaere gyldig (`RangeError("invalid_now")` ellers).
 */
export function scanForInjection(text: string, now: Date): InjectionScan {
  assertValidNow(now);
  const folded = foldForScan(text);
  const findings = new Set<string>();
  for (const v of scanVariants(text, folded)) for (const f of radarFindings(v, now)) findings.add(f);
  for (const [id, rx] of STRUCTURAL_MARKERS) if (rx.test(folded)) findings.add(`structural:${id}`);
  if (hasTagCharacters(text)) {
    // Tag-tegn er alltid et funn; teksten de gjemmer skannes ogsaa slik at selve nyttelasten faar sitt eget moensterfunn.
    findings.add("structural:tag_characters");
    const hidden = decodeTagCharacters(text);
    if (hidden !== "") for (const f of radarFindings(hidden, now)) findings.add(f);
  }
  const sorted = [...findings].sort();
  return { clean: sorted.length === 0, findings: sorted };
}

export type NeutralizeAction = "clean" | "neutralized" | "rejected";

export interface NeutralizedText {
  action: NeutralizeAction;
  /** Teksten som kan brukes i et felt: uten usynlige tegn og uten setninger med funn. TOM streng ved `rejected`. */
  text: string;
  /** Funnene i den OPPRINNELIGE teksten (tom ved `clean`). */
  findings: string[];
  /** Antall setninger som ble fjernet (kun `neutralized`). */
  removed_sentences: number;
  /** Antall usynlige tegn som ble fjernet. */
  invisible_stripped: number;
}

/** Setningsgrenser: ASCII-skilletegn, ideografisk punktum og fullbredde-varianter (ellers ville en nyttelast med fullbredde-skilletegn dratt naboen med seg), og linjeskift. */
const SENTENCE_END_CODEPOINTS = [0x2e, 0x21, 0x3f, 0x3b, 0x3002, 0xff01, 0xff1f, 0xff1b, 0xff0e];
const SENTENCE_SPLIT = new RegExp(`(?<=[${SENTENCE_END_CODEPOINTS.map((c) => String.fromCodePoint(c)).join("")}])[ \\t]+|\\n+`, "u");

/**
 * Nøytraliserer en tekst. `clean`: ingen funn (teksten returneres uten usynlige tegn). `neutralized`: setninger med funn er FJERNET og resten har ingen funn. `rejected`: alt maatte bort,
 * eller resten har fortsatt funn (f.eks. en nyttelast delt over flere setninger) - fail-closed. Ingen vei gaar via «escaping»: det som ser ut som en instruksjon tas ut av feltet, og
 * den opprinnelige raateksten ligger uansett urort i karantene (med kilde-ID og sjekksum).
 */
export function neutralizeText(text: string, now: Date): NeutralizedText {
  assertValidNow(now);
  const stripped = stripInvisible(text);
  // Tag-tegn har ingen legitim bruk: feltet avvises (fail-closed) i stedet for at tegnene stilltiende strippes og resten slippes gjennom.
  if (hasTagCharacters(text)) return { action: "rejected", text: "", findings: scanForInjection(text, now).findings, removed_sentences: 0, invisible_stripped: stripped.removed };
  const base = sanitizeUntrustedText(stripped.text, Number.MAX_SAFE_INTEGER);
  const scan = scanForInjection(base, now);
  if (scan.clean) return { action: "clean", text: base, findings: [], removed_sentences: 0, invisible_stripped: stripped.removed };
  const sentences = base.split(SENTENCE_SPLIT).filter((s) => s.trim() !== "");
  const kept = sentences.filter((s) => scanForInjection(s, now).clean);
  const joined = kept.join(" ").trim();
  if (joined === "" || !scanForInjection(joined, now).clean) {
    return { action: "rejected", text: "", findings: scan.findings, removed_sentences: sentences.length - kept.length, invisible_stripped: stripped.removed };
  }
  return { action: "neutralized", text: joined, findings: scan.findings, removed_sentences: sentences.length - kept.length, invisible_stripped: stripped.removed };
}

declare const quarantineBrand: unique symbol;

/**
 * Haandtak til raa kildetekst i karantene. Selve teksten ligger i en privat WeakMap i denne modulen: haandtaket serialiserer kun metadata (kilde-id, sjekksum, lengde), og det finnes
 * INGEN eksportert funksjon som gir teksten tilbake. Raatekst kan dermed ikke havne i en pakke, en logg eller en prompt ved et uhell via dette biblioteket.
 */
export interface QuarantinedText {
  readonly [quarantineBrand]: true;
  readonly source_id: string;
  readonly checksum_sha256: string;
  readonly char_length: number;
}

const quarantineStore = new WeakMap<object, string>();

export function quarantineRawText(source_id: string, raw: string): QuarantinedText {
  const handle = Object.freeze({ source_id, checksum_sha256: createHash("sha256").update(raw, "utf8").digest("hex"), char_length: raw.length }) as unknown as QuarantinedText;
  quarantineStore.set(handle, raw);
  return handle;
}

/** Skanner raa kildetekst for injeksjon uten aa gi den ut: kun funn. Brukes til aa merke en kilde som mistenkelig/forgiftet (karantene, ikke promotering). */
export function scanQuarantined(handle: QuarantinedText, now: Date): InjectionScan {
  const raw = quarantineStore.get(handle);
  if (raw === undefined) return { clean: false, findings: ["scan_error"] };
  return scanForInjection(raw, now);
}

/** Antall tegn i et ordrett kopiert loep som regnes som «raatekst i pakken». Kortere sitater (kilde-sitat med proveniens) er tillatt. */
export const VERBATIM_WINDOW_CHARS = 120;
const VERBATIM_STRIDE = 24;

export interface VerbatimFinding {
  /** Stien til feltet med kopien; tom ved `unknown_handle` (ingen felt er involvert). */
  path: string;
  source_id: string;
  /** `verbatim_copy`: et ordrett loep fra kilden staar i feltet. `unknown_handle`: «haandtaket» er ikke utstedt av `quarantineRawText` (forfalsket/ukjent): kontrollen kunne IKKE kjoeres og feiler lukket. */
  reason: "verbatim_copy" | "unknown_handle";
}

const compareForm = (s: string): string => foldForScan(s).toLowerCase().replace(/\s+/g, " ").trim();

function stringLeaves(value: unknown, path: string, out: Array<[string, string]>, depth = 0): void {
  if (depth > 64) return;
  if (typeof value === "string") out.push([path, value]);
  else if (Array.isArray(value)) value.forEach((v, i) => stringLeaves(v, path === "" ? String(i) : `${path}.${i}`, out, depth + 1));
  else if (value !== null && typeof value === "object") for (const [k, v] of Object.entries(value)) stringLeaves(v, path === "" ? k : `${path}.${k}`, out, depth + 1);
}

/**
 * Er raa kildetekst kopiert ordrett inn i pakken? Hvert tekstfelt sammenlignes (normalisert) mot hver karantenekilde; et sammenhengende ordrett loep paa minst
 * `VERBATIM_WINDOW_CHARS + 23` tegn (vindu 120, steg 24) gir funn. Typede felt skal vaere KOMPILERT fra kilden, ikke limt inn fra den.
 * Et haandtak som ikke er utstedt av `quarantineRawText` (forfalsket, serialisert og gjenskapt, ukjent) hoppes IKKE over: det gir et `unknown_handle`-funn, fordi en kontroll som stille ikke ble kjoert
 * ville sett ut som en kontroll uten funn (fail-open).
 */
export function findVerbatimSourceText(pack: ExpertPack, sources: readonly QuarantinedText[]): VerbatimFinding[] {
  const leaves: Array<[string, string]> = [];
  stringLeaves(pack, "", leaves);
  const index: WindowIndex = new Map();
  leaves.forEach(([, value], leaf) => {
    const needle = compareForm(value);
    for (let i = 0; i + VERBATIM_WINDOW_CHARS <= needle.length; i += VERBATIM_STRIDE) addWindow(index, needle.slice(i, i + VERBATIM_WINDOW_CHARS), leaf);
  });
  const out: VerbatimFinding[] = [];
  for (const source of sources) {
    const raw = typeof source === "object" && source !== null ? quarantineStore.get(source) : undefined;
    if (raw === undefined) {
      out.push({ path: "", source_id: handleLabel(source), reason: "unknown_handle" });
      continue;
    }
    const copied = copiedLeaves(compareForm(raw), index);
    for (const leaf of [...copied].sort((a, b) => a - b)) out.push({ path: (leaves[leaf] as [string, string])[0], source_id: source.source_id, reason: "verbatim_copy" });
  }
  return out;
}

/** Sum -> vindu -> feltene som har det. */
type WindowIndex = Map<number, Map<string, number[]>>;

const HASH_BASE = 1_000_003;
/** `HASH_BASE` opphøyd i vinduslengden minus en: tegnet som går ut av vinduet trekkes fra med denne. */
const HASH_TOP = Array.from({ length: VERBATIM_WINDOW_CHARS - 1 }).reduce<number>((top) => Math.imul(top, HASH_BASE), 1);

function windowSum(text: string): number {
  let h = 0;
  for (let i = 0; i < VERBATIM_WINDOW_CHARS; i += 1) h = (Math.imul(h, HASH_BASE) + text.charCodeAt(i)) | 0;
  return h;
}

function addWindow(index: WindowIndex, window: string, leaf: number): void {
  const sum = windowSum(window);
  const bucket = index.get(sum) ?? new Map<string, number[]>();
  index.set(sum, bucket);
  const owners = bucket.get(window);
  if (owners === undefined) bucket.set(window, [leaf]);
  else owners.push(leaf);
}

/**
 * Hvilke felt har et vindu som står i kilden? Kilden leses ÉN gang (rullende sum over posisjonene), uansett hvor mange vinduer pakken har: et søk per vindu i en stor kilde ville latt en stor pakke
 * holde publiseringen i timevis. Treff bekreftes alltid med strengsammenligning.
 */
function copiedLeaves(haystack: string, index: WindowIndex): Set<number> {
  const found = new Set<number>();
  if (index.size === 0 || haystack.length < VERBATIM_WINDOW_CHARS) return found;
  const matched = new Set<string>();
  let h = windowSum(haystack);
  for (let i = 0; ; i += 1) {
    for (const [window, owners] of index.get(h) ?? []) {
      if (matched.has(window) || !haystack.startsWith(window, i)) continue;
      matched.add(window);
      for (const leaf of owners) found.add(leaf);
    }
    if (i + VERBATIM_WINDOW_CHARS >= haystack.length) return found;
    h = (Math.imul((h - Math.imul(haystack.charCodeAt(i), HASH_TOP)) | 0, HASH_BASE) + haystack.charCodeAt(i + VERBATIM_WINDOW_CHARS)) | 0;
  }
}

/** Kort, trygg etikett for et (mulig forfalsket) haandtak i funn og rapporter: aldri rå tekst fra et ubetrodd objekt. */
function handleLabel(source: unknown): string {
  const id = typeof source === "object" && source !== null ? (source as { source_id?: unknown }).source_id : undefined;
  return typeof id === "string" ? id.replace(/[^A-Za-z0-9_.-]/g, "?").slice(0, 80) : "unknown";
}
