import { createHash } from "node:crypto";
import { domainToASCII } from "node:url";
import type { JsonValue } from "@jarvis/contracts";
import { CARD_AMOUNT_KEYS, CARD_RECIPIENT_KEYS, CARD_SHARE_KEYS, CARD_TARGET_KEYS } from "./card-keys.ts";
import { cardLegend, cardMasks, cardNote, cardVisibleText, findCardCharacterProblem, renderCardText, type CardMasks, type CardSymbol, type CardTextOptions } from "./display-text.ts";
import { classifyKey, keyWords } from "./secret-scan-keys.ts";
import { scanForSecrets } from "./secret-scan.ts";

/**
 * WP-SECFIX1 (F1-1, L1/L2): ÉN ren, delt byggekloss som lager teksten eieren leser når hen godkjenner en bundet handling. Brukes av ALLE flater som viser en bekreftelse: agentveien (`MeshToolExecutor`, chatten), rådets
 * forslagsvei (`CouncilProposalGate`) og kortets lagrede sammendrag (`summarizeCall`, dashbordet). Teksten bygges av TRUSTED kode fra de BUNDNE parameterne (de samme som hashes i bekreftelsen), aldri fra modellens fritekst.
 *
 * Innhold: mottaker, mål og beløp FØRST (alle nøkler i `CARD_*_KEYS`, ikke bare første treff), deretter ALLE øvrige nøkler i sortert rekkefølge, hver med sin FULLE verdi.
 *
 * WP-SECFIX31 (det som utføres kan utledes av det kortet viser): verdiene gjengis TRO (`renderCardText`): ingenting fjernes, byttes eller komprimeres i det stille. Linjeskift, tabulator, mellomrom som ellers ville blitt borte og andre
 * usynlige tegn har egne tegn, en tekst som kunne leses som en annen type eller struktur står i anførselstegn, og alt kortet selv legger til står mellom ⟦ og ⟧. Hemmelighetsmønstre skjules fortsatt, men merkes på plassen de står med lengden
 * og «sendes uendret», og en linje nederst navngir feltene. Må noe skjules i et mottakerfelt, lages det ikke noe kort (`recipient_hidden`): to ulike mottakere kunne gitt samme kort. Linjene er skilt med linjeskift slik at en flate kan folde en lang
 * verdi per linje uten å skjule en annen nøkkel; flatene viser teksten ordrett (ren tekst, aldri HTML/markdown).
 *
 * INGEN STILLE AVKORTING (L2): kan parametersettet ikke vises i sin helhet innenfor `BOUND_DETAIL_MAX_CHARS`, eller inneholder det usynlige/styrende tegn (da er det eieren leser ikke det som utføres), returneres en AVVISNING med
 * en egen kode i stedet for en kuttet tekst. Kalleren legger ingenting frem for eieren i det tilfellet. Grensen gjelder verdilinjene; merknaden om skjulte deler og tegnforklaringen nederst teller ikke.
 */
export const BOUND_DETAIL_MAX_CHARS = 8000;
/** Flater som folder sammen en lang verdi viser høyst så mange tegn av linjen før «N tegn totalt»-merket; hele teksten skal alltid kunne åpnes. */
export const BOUND_DETAIL_FOLD_CHARS = 200;

export type BoundDetailDenial = "too_large_for_card" | "hidden_characters" | "too_complex_for_card" | "recipient_hidden";

export type BoundDetailResult =
  | { ok: true; detail: string; chars: number; /** Nøklene som vises som sammendragslinje (F9); utelatt for et fullt kort. */ bulk_digest_keys?: string[] }
  | { ok: false; reason: BoundDetailDenial };

type Group = 0 | 1 | 2 | 3;

/** `domain` er en mottaker bare når verdien ser ut som et domene (verktøyet `pause_domain` bruker samme nøkkel om et situasjonsområde). */
const DOMAIN_LIKE = /[.\u3002\uff0e\uff61]/;

function isShareRecipient(key: string, value: JsonValue | undefined): boolean {
  return CARD_SHARE_KEYS.includes(key) && (key !== "domain" || (typeof value === "string" && DOMAIN_LIKE.test(value)));
}

/** Ledd bak nøkkelnavnet som bare sier at dette er verdien (`private_key_pem`, `token_value`, `password2`). */
const VALUE_TAIL = /^(?:value|text|string|plain|raw|data|content|pem|hex|base64|b64|code|base|\d{1,2})$/;

/**
 * WP-SECFIX31 (fiksrunde 1): en nøkkel som tydelig bærer en hemmelighet (password, passord, secret, client_secret, api_key, access_token, refresh_token, token, authorization, private_key, også sammensatt som
 * `db_password`, `x-api-key` og `clientSecret`). En verdi under den som ligner én legitimasjon (`looksLikeCredential`) skjules hel; alt annet maskeres av skanneren som ellers (modellen velger selv nøkkelnavn i nøstede felt).
 * Tellere og pagineringsmarkører (`token_count`, `page_token`) regnes ikke (`classifyKey`).
 */
export function isCardSecretKey(key: string): boolean {
  if (!classifyKey(key).secret) return false;
  const words = keyWords(key);
  while (words.length > 1 && VALUE_TAIL.test(words[words.length - 1]!)) words.pop();
  const last = words[words.length - 1]!.replace(/\d{1,2}$/, "");
  const previous = words[words.length - 2];
  return /(?:password|passord|secret|token)$/.test(last) || last === "authorization" || last === "apikey" || last === "privatekey" || (last === "key" && (previous === "api" || previous === "private" || previous === "secret"));
}

/** Høyst så lang kan en verdi være og fortsatt regnes som ÉN legitimasjon. */
const CREDENTIAL_MAX_CHARS = 2048;
const URL_OR_EMAIL = /:\/\/|(?:^|[^\p{L}\p{N}])www\.|^(?:mailto|tel|sms|data):|^\/\/|^(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}(?::\d{1,5})?[/?#]|[\p{L}\p{N}._%+-]@(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}/iu;
/** «Bearer …» og tilsvarende er én legitimasjon selv om den har et mellomrom. */
const SCHEME_VALUE = /^(?:bearer|basic|token|apikey|api-key)\s+[A-Za-z0-9._~+/=:-]{8,}$/i;

/** Ligner verdien ÉN legitimasjon: ingen blanke, ingen nettadresse eller e-post og begrenset lengde. Fritekst, adresser og lange tekster skjules ikke hele. */
function looksLikeCredential(value: string): boolean {
  const core = value.trim();
  if (core === "" || core.length > CREDENTIAL_MAX_CHARS) return false;
  return SCHEME_VALUE.test(core) || (!/\s/.test(core) && !URL_OR_EMAIL.test(core));
}

/** Mottaker-, delings-, mål- og beløpsfelt arver ikke skjulingen fra en hemmelighetsnøkkel over dem: hvor noe går og hvor mye skal kunne leses (`value` er ikke med: det er vanligvis selve verdien). */
const SHOWN_UNDER_SECRET: ReadonlySet<string> = new Set([...CARD_RECIPIENT_KEYS, ...CARD_SHARE_KEYS, ...CARD_TARGET_KEYS, ...CARD_AMOUNT_KEYS].filter((key) => key !== "value"));
const childSecret = (secret: boolean, key: string): boolean => isCardSecretKey(key) || (secret && !SHOWN_UNDER_SECRET.has(key));

/** Samme regel for forhåndsvisningen i sammendraget: en legitimasjon og tall under en hemmelighetsnøkkel vises aldri. */
export function withoutSecretValues(value: JsonValue, secret: boolean): JsonValue {
  if (typeof value === "string") return secret && looksLikeCredential(value) ? "REDACTED" : value;
  if (typeof value === "number") return secret ? "REDACTED" : value;
  if (Array.isArray(value)) return value.map((item) => withoutSecretValues(item, secret));
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutSecretValues(item as JsonValue, childSecret(secret, key))]));
  return value;
}

function groupOf(key: string, value: JsonValue | undefined): Group {
  if (CARD_RECIPIENT_KEYS.includes(key) || isShareRecipient(key, value)) return 0;
  if (CARD_TARGET_KEYS.includes(key)) return 1;
  if (CARD_AMOUNT_KEYS.includes(key)) return 2;
  return 3;
}

const GROUP_LABEL: Record<Group, string> = { 0: "Mottaker", 1: "Mål", 2: "Beløp", 3: "" };

/**
 * Nøkkelrekkefølgen kortet viser (mottaker-, mål- og beløpsnøkler først, deretter resten, alfabetisk innen hver gruppe). Eksportert slik at forhåndsvisningen i det lagrede sammendraget bruker NØYAKTIG samme rekkefølge som teksten:
 * et effektbærende felt står aldri bak et langt felt som ikke er det.
 */
export function orderedParameterKeys(parameters: Record<string, JsonValue>): string[] {
  return Object.keys(parameters).sort((a, b) => groupOf(a, parameters[a]) - groupOf(b, parameters[b]) || (a < b ? -1 : a > b ? 1 : 0));
}

/** Hvor mye rå tekst som i det hele tatt vurderes: et parametersett som er langt større enn taket avvises FØR noe leses tegn for tegn. */
const RAW_INPUT_LIMIT = BOUND_DETAIL_MAX_CHARS * 2;

/** Det som samles opp mens én linje bygges: skjulte tegn og hvilke tegn forklaringen må ha med. */
interface LineState {
  hidden: number;
  readonly symbols: Set<CardSymbol>;
}

function shownText(raw: string, state: LineState, options: CardTextOptions = {}): string {
  const built = renderCardText(raw, options);
  state.hidden += built.hidden_chars;
  for (const symbol of built.symbols) state.symbols.add(symbol);
  return built.text;
}

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** En tekst som ser ut som `null`, en boolsk verdi eller et tall: står i anførselstegn, så den aldri leses som den typen. */
const isLiteralLike = (text: string): boolean => text === "null" || text === "true" || text === "false" || String(Number(text)) === text;
/** Inne i en liste eller et objekt: skilletegnene i strukturen kan ikke stå uten anførselstegn. */
const STRUCTURE_CHARS = /[,"[\]{}]/;
/** En liste i et mottaker-, mål- eller beløpsfelt vises med antallet først: en tekst som ser slik ut står i anførselstegn. */
const COUNTED_LIST = /^\d+ (?:mottakere?|mål|beløp): \[/;

function needsQuotes(text: string, inner: boolean, group: Group): boolean {
  if (text === "" || isLiteralLike(text)) return true;
  if (inner) return STRUCTURE_CHARS.test(text);
  if (text.startsWith('"')) return true;
  if ((text.startsWith("[") && text.endsWith("]")) || (text.startsWith("{") && text.endsWith("}"))) return true;
  return group !== 3 && COUNTED_LIST.test(text);
}

/** En nøkkel med skilletegn, eller en tom nøkkel, står i anførselstegn (ellers kunne den utgi seg for en etikett eller for en annen nøkkel). */
const KEY_NEEDS_QUOTES = /[:"()[\]{},`]/;
const KEY_SHOWN_MAX = 80;

function keyText(key: string, state: LineState): string {
  const masks = cardMasks(key);
  const quoted = key === "" || KEY_NEEDS_QUOTES.test(key);
  const points = Array.from(key);
  // En lang nøkkel vises med de første 80 tegnene, lengden og sjekksummen (aldri i det stille). En nøkkel med noe skjult vises hel: sjekksummen skal aldri være av en hemmelighet.
  const cut = masks.hidden.length === 0 && points.length > KEY_SHOWN_MAX;
  const body = shownText(key, state, { masks, quoted, ...(cut ? { end: points.slice(0, KEY_SHOWN_MAX).join("").length } : {}) });
  const shown = quoted ? `"${body}"` : body;
  return cut ? `${shown}${cardNote(`avkortet nøkkelnavn: ${points.length} tegn, sha256 ${sha256(key)}`)}` : shown;
}

/** Hele verdien skjult (under en tydelig hemmelighetsnøkkel); merket sier hvor lang den er. */
const hiddenWhole = (raw: string, state: LineState): string => shownText(raw, state, { masks: { hidden: [[0, raw.length]], notes: [] } });

/** Mottakerformater som kortnummerregelen kan treffe ved en tilfeldighet (Luhn): telefon (med + eller 00), gruppe-id med minus, id på 17-20 sifre, WhatsApp-adresser og kontonummer (IBAN). */
const RECIPIENT_IDENTIFIER = /^(?:(?:(?:whatsapp|tel|sms):)?(?:\+|00)[1-9][\d ().-]{4,22}|-\d{5,20}|\d{17,20}|\d{5,20}(?:-\d{5,20})?@(?:g\.us|c\.us|s\.whatsapp\.net)|[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?)$/;
const NOTHING_HIDDEN: CardMasks = { hidden: [], notes: [] };

/** Det kortet skjuler i en tekstverdi. Mottaker- og målfelt viser alltid e-postdomenet og URL-verten; en mottaker i et kjent id-format skjules ikke bare fordi sifrene består Luhn-kontrollen. */
function valueMasks(value: string, group: Group): CardMasks {
  if (group === 0 && RECIPIENT_IDENTIFIER.test(value.trim()) && scanForSecrets(value).findings.every((finding) => finding.kind === "card_number")) return NOTHING_HIDDEN;
  return cardMasks(value, { keepDestinations: group === 0 || group === 1 });
}

/** `secret`: verdien står under en tydelig hemmelighetsnøkkel (eller inne i en slik): en legitimasjon og tall skjules hele. */
function valueText(value: JsonValue | undefined, state: LineState, inner: boolean, group: Group, secret: boolean): string {
  if (value === undefined || value === null) return "null";
  if (typeof value === "boolean") return String(value);
  // Et tall uten JSON-form (uendelig) lagres og sendes som `null`.
  if (typeof value === "number") return !Number.isFinite(value) ? "null" : secret ? hiddenWhole(String(value), state) : String(value);
  if (typeof value === "string") {
    if (secret && looksLikeCredential(value)) return hiddenWhole(value, state);
    const quoted = needsQuotes(value, inner, group);
    const body = shownText(value, state, { quoted, masks: valueMasks(value, group) });
    return quoted ? `"${body}"` : body;
  }
  if (Array.isArray(value)) return `[${value.map((item) => valueText(item, state, true, group, secret)).join(", ")}]`;
  const object = value as Record<string, JsonValue>;
  return `{${Object.keys(object).sort().map((key) => `${keyText(key, state)}: ${valueText(object[key], state, true, group, childSecret(secret, key))}`).join(", ")}}`;
}

/** Høyst så mange uvanlige tegn nevnes i merknaden; resten telles. */
const UNUSUAL_SHOWN_MAX = 8;
const NORWEGIAN_LETTERS = "æøåÆØÅ";

/** Alle tekstene i verdien, unntatt dem som skjules hele under en hemmelighetsnøkkel (de leses aldri). */
function collectStrings(value: JsonValue | undefined, out: string[], secret: boolean): void {
  if (typeof value === "string") {
    if (!(secret && looksLikeCredential(value))) out.push(value);
  } else if (Array.isArray(value)) for (const item of value) collectStrings(item, out, secret);
  else if (typeof value === "object" && value !== null) for (const key of Object.keys(value).sort()) collectStrings((value as Record<string, JsonValue>)[key], out, childSecret(secret, key));
}

/** Domenet (e-post etter siste @, eller vertsnavnet i en nettadresse) i punycode-form, kun når domenet har tegn utenfor ASCII. `bare`: teksten ER et domene (delingsfeltet `domain`). */
function punycodeDomains(strings: string[], bare: boolean): string[] {
  const found: string[] = [];
  for (const text of strings) {
    for (const token of text.split(/[\s,;<>]+/u)) {
      let host: string | null = null;
      if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(token)) {
        const authority = (token.replace(/^[a-z][a-z0-9+.-]*:\/\//iu, "").split(/[/?#]/u)[0] ?? "");
        host = (authority.slice(authority.lastIndexOf("@") + 1).split(":")[0]) ?? null;
      } else if (token.includes("@")) host = token.slice(token.lastIndexOf("@") + 1);
      else if (bare) host = token;
      if (host === null || host === "" || ![...host].some((ch) => ch.codePointAt(0)! > 0x7f)) continue;
      const ascii = domainToASCII(host);
      found.push(ascii !== "" ? ascii : "ugyldig domene");
    }
  }
  return [...new Set(found)];
}

/**
 * WP-SECFIX1 fiksrunde 1 (F8): en mottaker-, mål- eller beløpsverdi med tegn utenfor ASCII og `æøåÆØÅ` (kyrillisk «а» i stedet for latinsk «a», fullbreddetall) ser lik ut men er noe annet. Kortet legger en FAST merknad på SAMME linje
 * (høyst åtte kodepunkter, resten telles), og domenet i en e-postadresse eller nettadresse vises også i punycode-form. Tom streng når verdien ikke har uvanlige tegn og ikke et domene utenfor ASCII. Skjulte deler leses aldri her.
 */
function unusualCharacterNote(key: string, value: JsonValue | undefined, group: Group): string {
  const strings: string[] = [];
  collectStrings(value, strings, isCardSecretKey(key));
  const visible = strings.map((text) => cardVisibleText(text, valueMasks(text, group)));
  const unusual: string[] = [];
  for (const text of visible) {
    for (const ch of text) {
      const code = ch.codePointAt(0)!;
      if (code < 0x80 || NORWEGIAN_LETTERS.includes(ch)) continue;
      const label = `U+${code.toString(16).toUpperCase().padStart(4, "0")}`;
      if (!unusual.includes(label)) unusual.push(label);
    }
  }
  let note = "";
  if (unusual.length > 0) {
    const shown = unusual.slice(0, UNUSUAL_SHOWN_MAX).join(", ");
    const more = unusual.length - UNUSUAL_SHOWN_MAX;
    note += ` ${cardNote(`OBS: uvanlige tegn (${unusual.length}): ${shown}${more > 0 ? `, +${more} til` : ""}`)}`;
  }
  const domains = punycodeDomains(visible, key === "domain");
  if (domains.length > 0) note += ` ${cardNote(`domene i punycode: ${domains.join(", ")}`)}`;
  return note;
}

/**
 * WP-SECFIX1 fiksrunde 1 (F9): MASSEINNHOLD. Et lite, eksplisitt register over (verktøy, felt) der selve poenget er å flytte en stor mengde innhold (filinnhold, regnearkverdier), ikke å si noe til en mottaker. Et slikt felt over
 * normalgrensen vises som ÉN linje med lengde, sha256 av de bundne bytene og de første 500 tegnene, og kortet sier uttrykkelig at resten ikke vises. KUN når turen er ren (ingen ubetrodd innhold) og kalleren slår det på
 * (`allowBulkDigest`, standard AV): rådets forslagsvei og `requestPending` forblir strenge. Meldings- og tekstfelt (body, text, message, subject, html, comment, description, title) og alle mottaker-, mål- og beløpsnøkler kan ALDRI stå
 * her (håndheves ved innlasting og av en test): en lang melding avvises alltid.
 */
export const BULK_CONTENT_FIELDS: ReadonlyArray<{ readonly tool_id: string; readonly action: string; readonly key: string }> = [
  { tool_id: "drive", action: "create_file", key: "content" },
  { tool_id: "drive", action: "update_content", key: "content" },
  { tool_id: "dropbox", action: "upload_file", key: "content" },
  { tool_id: "google_sheets", action: "update_range", key: "values" }
];
export const BULK_FORBIDDEN_KEYS: readonly string[] = ["body", "text", "message", "subject", "html", "comment", "description", "title", ...CARD_RECIPIENT_KEYS, ...CARD_SHARE_KEYS, ...CARD_TARGET_KEYS, ...CARD_AMOUNT_KEYS];
for (const field of BULK_CONTENT_FIELDS) {
  if (BULK_FORBIDDEN_KEYS.includes(field.key)) throw new Error(`bulk_register_forbidden_key:${field.tool_id}.${field.action}.${field.key}`);
}
/** Et registrert felt under dette (i tegn) vises som vanlig tekst; over det kan det bli en sammendragslinje. */
export const BULK_DIGEST_MIN_CHARS = 1000;
export const BULK_DIGEST_PREVIEW_CHARS = 500;

export interface DescribeBoundCallOptions {
  /** Tillat sammendragslinje for registrerte masseinnholdsfelt (krever `tool_id` og `action`). Standard AV. Skal bare slås på for agentveien i en REN tur. */
  allowBulkDigest?: boolean;
  tool_id?: string;
  action?: string;
}

/** Nøklene som er registrert som masseinnhold for dette verktøyet. */
export function bulkContentKeys(toolId: string, action: string): string[] {
  return BULK_CONTENT_FIELDS.filter((f) => f.tool_id === toolId && f.action === action).map((f) => f.key);
}

/**
 * Grunnene som IKKE gjør en tur uren: handlingsnivået i seg selv (`owner_action_tier`, satt av agentveien for hvert handlingsverktøy) og en låst tur (`restricted_turn`, satt når samtalemotoren har låst turen til lokal modell). Ingen av dem sier noe om
 * at beslutningsgrunnlaget inneholder ubetrodd materiale. Alle grunnstrenger som finnes i koden er gått gjennom (fiksrunde 2, F6): de to eneste `mark()`-stedene setter `untrusted_input:<flate>` og `untrusted_output:<verktøy>`; agentveien legger til de to
 * over; rådets forslagsvei (`council_proposal`) og eierens finansforespørsel (`owner_finance_action_request`) bærer aldri masseinnholdsvalget og står heller ikke her.
 */
const CLEAN_TURN_REASONS: ReadonlySet<string> = new Set(["owner_action_tier", "restricted_turn"]);

/**
 * Sant når HVER grunn er kjent som ren (ingen grunner = ren): bare da kan et masseinnholdsfelt få en sammendragslinje. En POSITIV liste, ikke en prefikssjekk: en ukjent eller fremtidig grunn, også en uten prefikset `untrusted_`, gir
 * en uren tur (fail-closed). Ny grunn som skal regnes som ren må føres inn i listen over, med test; ellers får kortet det strenge utseendet.
 */
export function turnIsClean(reasons: ReadonlyArray<string>): boolean {
  return reasons.every((r) => CLEAN_TURN_REASONS.has(r));
}

function bulkText(value: JsonValue | undefined): string {
  return typeof value === "string" ? value : JSON.stringify(value ?? null);
}

function codePointCount(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    // ett kodepunkt per høyt surrogat sammen med det lave som følger
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) i += 1;
    n += 1;
  }
  return n;
}

/** Én linje på kortet, med det den skjuler (nøkkelen står slik den vises, til merknaden nederst). */
interface CardLine {
  readonly line: string;
  readonly key: string;
  readonly hidden: number;
  /** Noe er skjult i et mottakerfelt. */
  readonly recipientHidden?: boolean;
}

function digestLine(key: string, value: JsonValue | undefined, symbols: Set<CardSymbol>): CardLine & { preview: string } {
  const text = bulkText(value);
  const state: LineState = { hidden: 0, symbols };
  const shownKey = keyText(key, state);
  const preview = Array.from(text.slice(0, BULK_DIGEST_PREVIEW_CHARS * 2)).slice(0, BULK_DIGEST_PREVIEW_CHARS).join("");
  // Hva som skjules avgjøres på HELE verdien, så en hemmelighet som deles av forhåndsvisningens slutt aldri vises halvveis.
  const shown = shownText(text, state, { end: preview.length });
  return {
    line: `Innhold (${shownKey}): ${codePointCount(text)} tegn, sha256 ${sha256(text)}. Første ${BULK_DIGEST_PREVIEW_CHARS} tegn: «${shown}». RESTEN VISES IKKE PÅ KORTET.`,
    key: shownKey,
    hidden: state.hidden,
    preview
  };
}

/** F10: en liste i et mottaker-, mål- eller beløpsfelt viser ANTALLET først («51 mottakere: [...]»), så en lang liste aldri kan skjule hvor mange som får handlingen. */
const LIST_NOUN: Record<0 | 1 | 2, readonly [string, string]> = { 0: ["mottaker", "mottakere"], 1: ["mål", "mål"], 2: ["beløp", "beløp"] };

function renderLine(key: string, value: JsonValue | undefined, symbols: Set<CardSymbol>): CardLine {
  const state: LineState = { hidden: 0, symbols };
  const shownKey = keyText(key, state);
  const group = groupOf(key, value);
  const label = GROUP_LABEL[group];
  const note = group === 3 ? "" : unusualCharacterNote(key, value, group);
  const count = group !== 3 && Array.isArray(value) ? `${value.length} ${LIST_NOUN[group][value.length === 1 ? 0 : 1]}: ` : "";
  const line = `${label !== "" ? `${label} (${shownKey})` : shownKey}: ${count}${valueText(value, state, false, group, isCardSecretKey(key))}${note}`;
  return { line, key: shownKey, hidden: state.hidden, recipientHidden: group === 0 && state.hidden > 0 };
}

/** Setter sammen kortet: verdilinjene (det grensen gjelder), så merknaden om skjulte deler og tegnforklaringen. */
function assemble(lines: ReadonlyArray<CardLine>, symbols: ReadonlySet<CardSymbol>): BoundDetailResult {
  if (lines.some((l) => l.recipientHidden === true)) return { ok: false, reason: "recipient_hidden" };
  const body = lines.length > 0 ? lines.map((l) => l.line).join("\n") : "(ingen parametere)";
  if (body.length > BOUND_DETAIL_MAX_CHARS) return { ok: false, reason: "too_large_for_card" };
  const footer: string[] = [];
  const hidden = lines.filter((l) => l.hidden > 0);
  if (hidden.length > 0) footer.push(`${cardNote("OBS")} Skjult på kortet, men sendes uendret: ${hidden.map((l) => `${l.key} (${l.hidden} tegn)`).join(", ")}.`);
  const legend = cardLegend(symbols);
  if (legend !== null) footer.push(legend);
  const detail = [body, ...footer].join("\n");
  return { ok: true, detail, chars: detail.length };
}

function normalDetail(parameters: Record<string, JsonValue>): BoundDetailResult {
  let serialized: string;
  try {
    serialized = JSON.stringify(parameters);
  } catch {
    return { ok: false, reason: "too_large_for_card" };
  }
  if (serialized === undefined || serialized.length > RAW_INPUT_LIMIT) return { ok: false, reason: "too_large_for_card" };
  const problem = findCardCharacterProblem(parameters);
  if (problem !== null) return { ok: false, reason: problem };
  const symbols = new Set<CardSymbol>();
  return assemble(orderedParameterKeys(parameters).map((key) => renderLine(key, parameters[key], symbols)), symbols);
}

/**
 * Se filhodet. Ren funksjon uten I/O. Uten `allowBulkDigest` (standard) er resultatet NØYAKTIG det strenge kortet. Med den, og bare når det strenge kortet ikke lar seg vise og verktøyet har registrerte masseinnholdsfelt over
 * `BULK_DIGEST_MIN_CHARS`, erstattes disse feltene av sammendragslinjer; alle andre felt går gjennom de samme strenge kontrollene som før, og forhåndsvisningen av masseinnholdet kontrolleres for usynlige tegn.
 */
export function describeBoundCall(parameters: Record<string, JsonValue>, options: DescribeBoundCallOptions = {}): BoundDetailResult {
  const strict = normalDetail(parameters);
  if (strict.ok || options.allowBulkDigest !== true || options.tool_id === undefined || options.action === undefined) return strict;
  const registered = bulkContentKeys(options.tool_id, options.action).filter((key) => key in parameters && codePointCount(bulkText(parameters[key])) > BULK_DIGEST_MIN_CHARS);
  if (registered.length === 0) return strict;
  // Fiksrunde 2 (F3): aldri tilordning `rest[key] = ...` på en nøkkel fra inndata. For `__proto__` (en vanlig egen nøkkel etter `JSON.parse`) er tilordningen en stille no-op, så nøkkelen slapp unna kontrollen under men ble likevel vist på kortet.
  // `Object.fromEntries` lager alltid en egen nøkkel, så ALLE ikke-registrerte nøkler går gjennom de samme strenge kontrollene.
  const rest: Record<string, JsonValue> = Object.fromEntries(Object.entries(parameters).filter(([key]) => !registered.includes(key)));
  const restResult = normalDetail(rest);
  if (!restResult.ok) return restResult;
  const symbols = new Set<CardSymbol>();
  const digests = new Map<string, CardLine>();
  for (const key of registered) {
    const built = digestLine(key, parameters[key], symbols);
    const problem = findCardCharacterProblem({ [key]: built.preview });
    if (problem !== null) return { ok: false, reason: problem };
    digests.set(key, built);
  }
  const assembled = assemble(orderedParameterKeys(parameters).map((key) => digests.get(key) ?? renderLine(key, parameters[key], symbols)), symbols);
  return assembled.ok ? { ...assembled, bulk_digest_keys: registered } : assembled;
}
