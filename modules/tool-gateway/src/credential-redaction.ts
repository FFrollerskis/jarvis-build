import type { JsonValue } from "@jarvis/contracts";
import { applySecretSpans, scanCardData, scanSecretSpans, scanWrittenCards, type SecretSpan } from "@jarvis/core";
import type { ToolTransport } from "./gateway.ts";
import { settle } from "./thrown-text.ts";

/**
 * WP-SECFIX12 (R4): to redigeringer av det leverandøren sender tilbake.
 *  1. VERDIEN av connectorens egen credential (rå, URL- og base64-kodet også med små heksadesimaler og escapet skråstrek, og delene av en sammensatt verdi) fjernes ved transportgrensen, så den aldri når forhåndssjekk, ledger,
 *     revisjon, varsel, helse, logg eller svar, heller ikke når den ikke har en gjenkjennelig form. Verdien brukes bare i minnet: den lagres og logges aldri.
 *  2. FRITEKSTFELTER (tittel, tekst, kommentar, beskrivelse ...) går i tillegg gjennom den felles hemmelighetsskanneren før de lagres eller returneres. Konfigurasjonsfelter (`content`, `expression`, `value`) gjør ikke det:
 *     de sammenlignes og skrives tilbake eksakt.
 * Et øyeblikksbilde med en markør er ikke den ekte verdien og skrives derfor aldri tilbake til leverandøren (`containsRedactionMarker`).
 */
export const CREDENTIAL_MARKER = "[REDACTED:connector_credential]";

/** Refs som holder konfigurasjon og ikke en hemmelighet (intern vaktpost, binærsti, intern adresse, eierbinding): verdien finnes naturlig i svar og fjernes ikke fra dem. */
const NOT_SECRET_REFS: readonly string[] = ["JARVIS_BUSINESS_INTERNAL_TOKEN", "JARVIS_DOCKER_BIN", "JARVIS_BROWSER_GATEWAY_BASE_URL", "JARVIS_COMMS_OWNER_BINDING"];
const MIN_SECRET_CHARS = 8;
const MIN_PART_CHARS = 16;
const MAX_DEPTH = 200;
const FREE_TEXT_KEY = /^(?:title|body|body_text|message|description|comment|comments|name|summary|snippet|subject|text|note|notes|preview|detail|details)$/i;

const lenient = (make: () => string): string => {
  try {
    return make();
  } catch {
    return "";
  }
};

/** I en databaseadresse er bare passordet hemmelig (i brukerdelen eller som `password`/`sslpassword` i spørrestrengen): databasenavn og øvrige spørreverdier står i vanlige svar, og må ikke bli markører. */
const DATABASE_PROTOCOLS: readonly string[] = ["postgres:", "postgresql:"];
const DATABASE_SECRET_PARAMS: readonly string[] = ["password", "sslpassword"];

/** Delene av en sammensatt verdi som kan siteres alene: passord, spørreverdier og lange sti-ledd i en adresse, ellers lange ledd mellom kolon. */
function secretParts(value: string): string[] {
  let url: URL | null = null;
  try {
    url = new URL(value);
  } catch {
    url = null;
  }
  if (url !== null && DATABASE_PROTOCOLS.includes(url.protocol)) {
    const { password, searchParams } = url;
    return [password, lenient(() => decodeURIComponent(password)), ...DATABASE_SECRET_PARAMS.flatMap((name) => searchParams.getAll(name))];
  }
  if (url !== null && url.hostname !== "") {
    return [url.password, lenient(() => decodeURIComponent(url.password)), ...url.searchParams.values(), ...url.pathname.split("/").filter((part) => part.length >= MIN_PART_CHARS)];
  }
  return value.split(":").filter((part) => part.length >= MIN_PART_CHARS);
}

/** En kodet form slik andre kodere skriver den: små heksadesimaler i URL-kodingen, og skråstrek escapet (`\/`) som i JSON. */
const encodingVariants = (form: string): string[] => [form, form.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase()), form.replaceAll("/", "\\/")];

/** Tekstene som skal fjernes for denne refen (lengste først). Tom liste = ingenting å fjerne. */
export function credentialLiterals(ref: string, value: string, internalRefs?: ReadonlySet<string>): string[] {
  if (NOT_SECRET_REFS.includes(ref) || internalRefs?.has(ref) === true) return [];
  const bases = [value, value.trim(), ...secretParts(value)].filter((base) => base.length >= MIN_SECRET_CHARS);
  const forms = bases.flatMap((base) => [base, lenient(() => encodeURIComponent(base)), Buffer.from(base).toString("base64"), Buffer.from(base).toString("base64url")]);
  return [...new Set(forms.flatMap(encodingVariants))].filter((form) => form.length >= MIN_SECRET_CHARS).sort((a, b) => b.length - a.length);
}

/**
 * En transport eller leverandør kan klippe en lang verdi før vakten: et prefiks eller suffiks på minst 12 tegn fjernes til lengste treff. Gjelder ikke en HEL URL-verdi (skjema, vert og databasenavn ville blitt markører);
 * de hemmelige delene av den (passord, spørreverdier, lange stiledd) er egne verdier og matches. Hvert treff hopper forbi det som er lest, så gjennomløpet er lineært.
 */
const MIN_PARTIAL_CHARS = 12;
const URL_START = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const isUrlForm = (literal: string): boolean => {
  const plain = literal.replaceAll("\\/", "/");
  return URL_START.test(plain) || URL_START.test(lenient(() => decodeURIComponent(plain))) || URL_START.test(Buffer.from(plain, "base64").toString("utf8"));
};

/** En verdi på JWT-form deler hode (og ofte starten av innholdet) med søskentokener: en klippet start teller først når den når inn i signaturen. */
const JWT = /^eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+$/;
const minHeadChars = (literal: string): number => (JWT.test(literal) ? literal.lastIndexOf(".") + 1 + MIN_PARTIAL_CHARS : MIN_PARTIAL_CHARS);

/** Et klippet treff `[start, slutt)`. */
type Range = [number, number];

function addCutStarts(text: string, literal: string, into: Range[]): void {
  const head = literal.slice(0, minHeadChars(literal));
  for (let at = text.indexOf(head), end = 0; at !== -1; at = text.indexOf(head, end)) {
    end = at + head.length;
    while (end - at < literal.length && text[end] === literal[end - at]) end += 1;
    into.push([at, end]);
  }
}

function addCutEnds(text: string, literal: string, into: Range[]): void {
  const tail = literal.slice(-MIN_PARTIAL_CHARS);
  for (let at = text.indexOf(tail), last = 0; at !== -1; at = text.indexOf(tail, last)) {
    const end = at + tail.length;
    let start = at;
    while (start > last && end - start < literal.length && text[start - 1] === literal[literal.length - (end - start) - 1]) start -= 1;
    into.push([start, end]);
    last = end;
  }
}

/** Overlappende treff blir én markør: det lengste vinner, uansett hvilken form av verdien som traff først (to former kan dele starten). Treff som bare grenser mot hverandre blir hver sin. */
function withMarkers(text: string, ranges: Range[]): string {
  if (ranges.length === 0) return text;
  ranges.sort((a, b) => a[0] - b[0]);
  let out = "";
  let last = 0;
  let [start, end] = ranges[0]!;
  for (const [from, to] of ranges) {
    if (from < end) {
      end = Math.max(end, to);
      continue;
    }
    out += text.slice(last, start) + CREDENTIAL_MARKER;
    last = end;
    [start, end] = [from, to];
  }
  return out + text.slice(last, start) + CREDENTIAL_MARKER + text.slice(end);
}

/** Løp av minst 16 base64-tegn (også url-varianten), med de omvendte skråstrekene JSON-koding setter foran `/`. Skrevet som 16 tegn og så resten: `{16,}` sprenger stakken på store vedlegg. */
const BASE64_RUN = /[A-Za-z0-9+/_\\-]{16}[A-Za-z0-9+/_\\-]*={0,2}/g;

/** `Basic base64("bruker:verdi")` og annet base64 som pakker verdien: hvert løp dekodes (alle fire justeringer) og fjernes i sin helhet når verdien står i det dekodede. */
function withoutEncodedRuns(text: string, holds: (decoded: string) => boolean): string {
  return text.replace(BASE64_RUN, (run) => {
    const encoded = run.split("\\").join("");
    for (let offset = 0; offset < 4; offset += 1) {
      if (!holds(Buffer.from(encoded.slice(offset), "base64").toString("utf8"))) continue;
      // En omvendt skråstrek til slutt hører til tegnet etter løpet (f.eks. et escapet anførselstegn) og blir stående.
      let end = run.length;
      while (run[end - 1] === "\\") end -= 1;
      return CREDENTIAL_MARKER + run.slice(end);
    }
    return run;
  });
}

const NUL = "\u0000";

/** Sammenligningen skjer uten NUL: gatewayen fjerner NUL fra feiltekster etterpå (Postgres avviser dem), og verdien ville ellers bli sammenhengende igjen. En tekst uten treff står urørt. */
function withoutLiterals(text: string, literals: readonly string[], cut: readonly string[]): string {
  const plain = text.includes(NUL) ? text.split(NUL).join("") : text;
  const direct = (value: string): string => {
    const whole = literals.reduce((current, literal) => (current.includes(literal) ? current.split(literal).join(CREDENTIAL_MARKER) : current), value);
    const ranges: Range[] = [];
    for (const literal of cut) {
      addCutStarts(whole, literal, ranges);
      addCutEnds(whole, literal, ranges);
    }
    return withMarkers(whole, ranges);
  };
  const out = direct(withoutEncodedRuns(plain, (decoded) => direct(decoded) !== decoded));
  return out === plain ? text : out;
}

/** Går gjennom JSON og bytter tekster; det samme objektet tilbake når ingenting er endret. */
function mapText(value: JsonValue, leaf: (text: string, freeText: boolean) => string, key: (name: string) => string, freeText: boolean, depth: number): JsonValue {
  if (typeof value === "string") return leaf(value, freeText);
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return "[REDACTED:depth]";
  if (Array.isArray(value)) {
    const items = value.map((item) => mapText(item, leaf, key, freeText, depth + 1));
    return items.some((item, i) => item !== value[i]) ? items : value;
  }
  const prototype = Object.getPrototypeOf(value) as unknown;
  if (prototype !== Object.prototype && prototype !== null) {
    // En verdi med egen klasse (f.eks. en dato) leses slik den ville blitt lagret.
    const plain = JSON.parse(JSON.stringify(value)) as JsonValue;
    const mapped = mapText(plain, leaf, key, freeText, depth + 1);
    return mapped === plain ? value : mapped;
  }
  let changed = false;
  const entries = Object.entries(value).map(([name, item]) => {
    const nextName = key(name);
    const next = mapText(item as JsonValue, leaf, key, FREE_TEXT_KEY.test(name), depth + 1);
    if (nextName !== name || next !== item) changed = true;
    return [nextName, next] as const;
  });
  return changed ? Object.fromEntries(entries) : value;
}

/**
 * To av skannerens funn er bare navnebaserte: `NAVN=verdi`/`NAVN: verdi` («AUTH» treffer «Author») og uttalt passord («passord er …»). I `data` og tilstand, der en markør ødelegger innhold ved en senere skriving, gjelder de
 * bare når verdien ser ut som en hemmelighet: minst 12 tegn, bokstaver OG sifre/symboler, og ikke e-postadresse, ord/identifikator eller tidspunkt (rene tall har ingen bokstaver). Formbaserte funn og JSON-par er uendret.
 * Skanneren selv (logger, minne, revisjon) er uendret. PARTIAL: korte eller ordlignende hemmeligheter i ren fritekst redigeres ikke her.
 */
const MIN_HEURISTIC_CHARS = 12;
const HEURISTIC_KINDS: readonly string[] = ["named_secret", "spoken_password"];
/** Teksten rett foran et `"navn": "verdi"`-funn (også `'…'` og dobbelt-escapet): anførselstegn foran kolon. `NAVN=verdi` har aldri det. */
const JSON_PAIR_BEFORE = /["'][ \t\r\n]*:[ \t\r\n]*\\?["']$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** Lengste gyldige e-postadresse (RFC 5321). `EMAIL` tar kvadratisk tid på lange verdier og brukes derfor bare opp til denne lengden; lengre verdier er uansett ikke adresser. */
const MAX_EMAIL_CHARS = 254;
const WORDLIKE = /^\p{L}+(?:[-_./']\p{L}+)*$/u;
const TIMESTAMPLIKE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const TRAILING_PUNCTUATION = ".,;:)]}>";

/** Løkke og ikke regex: et mønster forankret mot slutten tar kvadratisk tid på lange verdier med mange skilletegn. */
function withoutTrailingPunctuation(value: string): string {
  let end = value.length;
  while (end > 0 && TRAILING_PUNCTUATION.includes(value[end - 1] as string)) end -= 1;
  return value.slice(0, end);
}

function looksLikeSecret(found: string): boolean {
  // Setningstegn etter verdien («… er X.») hører ikke til den.
  const value = withoutTrailingPunctuation(found.replace(/^[([{<]+/, ""));
  // Kun bokstaver (med skilletegn) fanges av `WORDLIKE`; skannerens verdier har aldri blanktegn.
  return value.length >= MIN_HEURISTIC_CHARS && /\p{L}/u.test(value) && !(value.length <= MAX_EMAIL_CHARS && EMAIL.test(value)) && !WORDLIKE.test(value) && !TIMESTAMPLIKE.test(value);
}

function keptSpan(text: string, span: SecretSpan): boolean {
  if (!HEURISTIC_KINDS.includes(span.kind)) return true;
  if (span.kind === "named_secret" && JSON_PAIR_BEFORE.test(text.slice(Math.max(0, span.start - 16), span.start))) return true;
  return looksLikeSecret(text.slice(span.start, span.end));
}

/** Et kortnummer skrevet i grupper kan fortsette etter verdien et funn tok: så langt forbi verdiens slutt leses det etter et (det lengste med skilletegn er 23 tegn). */
const FORM_SCAN_AHEAD = 40;

/** Funnene i `source` som ikke er navnebaserte og starter før `before`. */
function formsIn(source: string, before: number): SecretSpan[] {
  return scanSecretSpans(source)
    .filter((found) => !HEURISTIC_KINDS.includes(found.kind) && found.start < before)
    // Kortmønsteret kan ta med mellomrommet etter siste siffer; det hører ikke til funnet.
    .map((found) => ({ ...found, end: source.slice(0, found.end).trimEnd().length }));
}

/**
 * Funn som ikke er navnebaserte (kortnummer, koder …) og hører til et annet funn: `inside` starter i verdien, `after` er kortnumre rett etter den, `stitched` er kortmønsterets treff som begynner i verdien og går forbi den. Skanningen av
 * hele teksten rapporterer dem ikke, for verdien er allerede tatt av det første funnet. Forbi verdien følger et kortnummer ellers bare når det er skrevet som et kort (`scanWrittenCards`): kortmønsteret syr ellers sammen verdien med en
 * dato, et klokkeslett eller et annet tall etter den, og teksten ødelegges.
 */
function formFindings(text: string, span: SecretSpan): { inside: SecretSpan[]; after: SecretSpan[]; stitched: SecretSpan[] } {
  const length = span.end - span.start;
  const seen = formsIn(text.slice(span.start, span.end + FORM_SCAN_AHEAD), length);
  const kept = seen.filter((found) => found.kind !== "card_number" || found.end <= length);
  // Et forkastet, sydd nummer kan skjule et som står i verdien alene: da skannes verdien for seg.
  const alone = kept.length === seen.length ? [] : formsIn(text.slice(span.start, span.end), length);
  // Vinduet er dobbelt så langt som det søkes, så et langt tall ikke klippes til noe som ser ut som et kort.
  const cards = scanWrittenCards(text.slice(span.start, span.end + 2 * FORM_SCAN_AHEAD), length + FORM_SCAN_AHEAD);
  const moved = (found: SecretSpan): SecretSpan => ({ ...found, start: span.start + found.start, end: span.start + found.end });
  const stitched = seen.filter((found) => found.kind === "card_number" && found.end > length).map(moved);
  return { inside: [...kept, ...alone, ...cards.filter((card) => card.start < length)].map(moved), after: cards.filter((card) => card.start >= length).map(moved), stitched };
}

/**
 * Formbaserte funn som starter i et funn tas alltid med: funnet stopper ved første blank, så et gruppert kortnummer fortsetter etter det (overlapp slås sammen). Et navnefunn som ikke ser ut som en hemmelighet forkastes,
 * men ikke når det dekker et slikt funn: da beholdes hele verdien. Et kortnummer etter verdien redigeres for seg og holder ikke på navnefunnet. Ville verdien ellers falt helt bort, redigeres den likevel sammen med kortmønsterets
 * treff fra den, uansett gruppering: kortet etter et passord-navn skal ikke stå i klartekst.
 */
function redactedSpans(text: string, span: SecretSpan): SecretSpan[] {
  const { inside, after, stitched } = formFindings(text, span);
  const own = inside.length > 0 || keptSpan(text, span) ? [span, ...inside] : stitched.length > 0 ? [span, ...stitched] : [];
  return [...own, ...after];
}

function redactText(text: string): string {
  const spans = scanSecretSpans(text).flatMap((span) => redactedSpans(text, span));
  if (spans.length === 0) return text;
  // WP-SECFIX14: også kort som bare disse sporene har funnet (etter eller i en verdi), tar utløp og sikkerhetskode med seg.
  for (const span of scanCardData(text, spans.filter((found) => found.kind === "card_number"))) spans.push(span);
  return applySecretSpans(text, spans).text;
}

/** Fritekstfeltene gjennom den felles hemmelighetsskanneren (tekst uten funn er uendret). */
export function redactFreeText<T extends JsonValue | undefined>(value: T): T {
  if (value === undefined) return value;
  return mapText(value, (text, freeText) => (freeText ? redactText(text) : text), (name) => name, false, 0) as T;
}

/** Sann når verdien inneholder en redigeringsmarkør (eller ikke lar seg lese): da er den ikke den ekte verdien og skrives aldri tilbake. */
export function containsRedactionMarker(value: unknown): boolean {
  try {
    return (JSON.stringify(value) ?? "").includes("[REDACTED");
  } catch {
    return true;
  }
}

/**
 * Fjerner tekstene fra en kastet feil og dens årsaker, på stedet (type, koder og egne felt bevares, så klassifiseringen er uendret). Et felt som ikke kan LESES bærer ingen tekst videre og får stå (gatewayen håndterer
 * slike verdier selv, se `thrown-text.ts`). Bare når en LEST tekst med credential-verdien ikke kan byttes (f.eks. et frosset objekt) erstattes hele feilen, og utfallet er da ukjent (aldri et nytt forsøk på en mutasjon).
 */
function redactThrown(thrown: unknown, clean: (text: string) => string): unknown {
  let node: unknown = thrown;
  for (let depth = 0; depth < 8 && typeof node === "object" && node !== null; depth += 1) {
    const current = node as Record<string, unknown>;
    for (const name of new Set(["message", "stack", ...settle(() => Object.keys(current), [])])) {
      const text = settle<unknown>(() => current[name], undefined);
      if (typeof text !== "string") continue;
      const redacted = clean(text);
      if (redacted === text) continue;
      const replaced = settle(() => Object.defineProperty(current, name, { value: redacted, writable: true, configurable: true })[name] === redacted, false);
      if (!replaced) return new Error("outcome_unknown:redaction_failed");
    }
    node = settle(() => current["cause"], undefined);
  }
  return thrown;
}

/** Transporten med credential-verdien fjernet fra både svaret og en kastet feil. */
export function guardTransport(transport: ToolTransport, literals: readonly string[]): ToolTransport {
  const cut = literals.filter((literal) => literal.length > MIN_PARTIAL_CHARS && !isUrlForm(literal));
  const redact = (text: string): string => withoutLiterals(text, literals, cut);
  return {
    invoke: async (...args) => {
      let result: Awaited<ReturnType<ToolTransport["invoke"]>>;
      try {
        result = await transport.invoke(...args);
      } catch (err) {
        throw redactThrown(err, redact);
      }
      if (typeof result !== "object" || result === null) return result;
      const clean = (value: JsonValue): JsonValue => mapText(value, redact, redact, false, 0);
      try {
        const external = result.external_id === undefined ? {} : { external_id: clean(result.external_id) as string };
        return { ...result, ...external, ...(result.data === undefined ? {} : { data: clean(result.data) }) };
      } catch {
        return { ...(result.external_id === undefined ? {} : { external_id: redact(String(result.external_id)) }), data: "[REDACTED:unreadable]" };
      }
    }
  };
}
