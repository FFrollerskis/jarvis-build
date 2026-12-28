import { currentCallSignal } from "./call-signal.ts";
import { UnsafeVendorUrlError } from "./url-safety.ts";

/**
 * WP-K (D-471, JARVIS-018, review M1): hva en feil fra en transport SIER om hvorvidt forespørselen kan ha nådd leverandøren.
 *
 * `ToolGateway` skiller «kastet leverandørfeil» (`failed`: ingen bekreftet bivirkning, samme nøkkel kan prøves på nytt) fra «utfall ukjent» (`unverified`: aldri retry-bar med samme nøkkel).
 * Til nå ble bare gatewayens EGET tidsavbrudd (`tool_timeout`) og transporter som selv kastet `outcome_unknown:...` regnet som ukjent. En transport-feil (`TimeoutError`/`AbortError` fra `fetch`s
 * eget tak, en socket som ble nullstilt etter sending, `fetch failed`) på en IKKE-IDEMPOTENT mutasjon (klasse C/D, `idempotent_external: false`) er nøyaktig samme situasjon: POST-en KAN ha blitt utført, og et
 * samme-nøkkel-replay sendte den en gang til. Funksjonene her er rene og deterministiske (ingen I/O) og klassifiserer KUN feilformen - hvilke verktøy det gjelder avgjør gatewayen.
 *
 * Feil som BEVISER at ingenting ble sendt (DNS, tilkobling nektet, TLS-oppsett, utrygg URL FØR sending) er IKKE ukjent utfall: de forblir `failed` (retry tillatt).
 *
 * Re-review (LOW 1): TRE former der leverandøren faktisk SVARTE, men transporten likevel kastet, er også ukjent utfall - svaret kan bety at mutasjonen ble utført:
 *  - `unsafe_vendor_url:unexpected_redirect_http_<status>` fra `guardedFetch` kastes ETTER at forespørselen er sendt og besvart 3xx (`303 See Other` er selve «POST utført, resultatet ligger her»-mønsteret).
 *    Alle ANDRE `UnsafeVendorUrlError` (ugyldig/utrygg URL) kastes FØR sending og er fortsatt «aldri sendt».
 *  - en feil som BÆRER en 2xx-`httpStatus` (`ControlTargetHttpError`/`CloudflareApiError`: «200, men kroppen var ikke JSON / ikke `success`»): leverandøren sa ja, transporten godtok ikke svaret.
 *  - en `SyntaxError` fra JSON-parsing (`await response.json()` på et 2xx-svar med uparserbar kropp).
 *
 * WP-SECFIX12: en HTTP 5xx på SELVE mutasjonen er også ukjent utfall (leverandøren kan ha utført den før den svarte feil) - se `mutationServerErrorStatus`. En 5xx fra en forlesing (`withoutMutationEffect`) eller fra
 * innlogging/token-henting er det ikke: mutasjonen ble aldri sendt.
 * Ikke dekket (se runbook §3): en transport som selv omskriver en nettverksfeil til en ny `Error` UTEN `cause`/`code` (feilformen er da usynlig her), og en `SyntaxError` som
 * kastes av en transport som JSON-parser modellstyrt inndata FØR sending (gir `unverified` i stedet for `failed` - konservativ retning, krever avstemming/ny nøkkel).
 */
const PRE_SEND_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT", "ERR_INVALID_URL", "ERR_INVALID_ARG_TYPE", "ERR_INVALID_ARG_VALUE"
]);
/** TLS-/sertifikatfeil oppstår i håndtrykket, FØR forespørselen sendes. */
const PRE_SEND_CODE_PREFIXES: readonly string[] = ["CERT_", "ERR_TLS_", "ERR_SSL_", "DEPTH_ZERO_", "UNABLE_TO_", "SELF_SIGNED_", "HOSTNAME_MISMATCH"];
/** Feilkoder som oppstår ETTER at forbindelsen er oppe (nullstilt/avbrutt/tidsavbrutt underveis): leverandøren kan ha mottatt og utført forespørselen. */
const INDETERMINATE_CODES: ReadonlySet<string> = new Set([
  "ECONNRESET", "EPIPE", "ETIMEDOUT", "ECONNABORTED", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_ABORTED", "UND_ERR_RESPONSE_EXCEEDED_MAX_SIZE", "ERR_STREAM_PREMATURE_CLOSE"
]);
const INDETERMINATE_MESSAGE = /^(?:fetch failed|terminated|network error|socket hang up|other side closed|The operation was aborted|This operation was aborted)\b/i;
/** `UnsafeVendorUrlError.message` = `unsafe_vendor_url:<reason>`; kun redirect-årsaken (`unexpected_redirect_http_<status>`) kastes ETTER sending. */
const UNEXPECTED_REDIRECT_MESSAGE = /^unsafe_vendor_url:unexpected_redirect_/;
/** V8/undici sine JSON-parsefeil nevner alltid «JSON» («Unexpected token ... is not valid JSON», «Unexpected end of JSON input», «... in JSON at position N»). */
const JSON_SYNTAX_MESSAGE = /JSON/i;
const MAX_DEPTH = 5;

/** Merke på en feil fra et kall som ikke har utført mutasjonen. Modulprivat: kun `withoutMutationEffect` setter det. */
const NO_MUTATION_EFFECT = Symbol("jarvis.tool_gateway.no_mutation_effect");

interface ErrorNode { name?: unknown; code?: unknown; message?: unknown; cause?: unknown; errors?: unknown; httpStatus?: unknown; noMutationEffect?: boolean; [NO_MUTATION_EFFECT]?: boolean }

/** Feilen og dens `cause`-kjede (og `AggregateError.errors`), begrenset i dybde. Kaster aldri (en getter som kaster gir en tom node). */
function nodesOf(err: unknown): ErrorNode[] {
  const out: ErrorNode[] = [];
  const visit = (value: unknown, depth: number): void => {
    if (depth > MAX_DEPTH || typeof value !== "object" || value === null) return;
    const node: ErrorNode = {};
    try {
      const raw = value as ErrorNode;
      node.name = raw.name; node.code = raw.code; node.message = raw.message; node.httpStatus = raw.httpStatus; node.noMutationEffect = raw[NO_MUTATION_EFFECT] === true;
    } catch { /* en kastende getter gir en tom node */ }
    out.push(node);
    try {
      const raw = value as ErrorNode;
      visit(raw.cause, depth + 1);
      if (Array.isArray(raw.errors)) for (const inner of raw.errors.slice(0, 4)) visit(inner, depth + 1);
    } catch { /* ignorer */ }
  };
  visit(err, 0);
  return out;
}

const codeOf = (node: ErrorNode): string | undefined => (typeof node.code === "string" ? node.code : undefined);
const nameOf = (node: ErrorNode): string | undefined => (typeof node.name === "string" ? node.name : undefined);
const messageOf = (node: ErrorNode): string | undefined => (typeof node.message === "string" ? node.message : undefined);

/** `guardedFetch` sendte forespørselen og leverandøren svarte 3xx (kastet først ETTER svaret - aldri «ikke sendt»). */
const isUnexpectedRedirect = (node: ErrorNode): boolean => nameOf(node) === "UnsafeVendorUrlError" && UNEXPECTED_REDIRECT_MESSAGE.test(messageOf(node) ?? "");
/** Leverandøren svarte 2xx, men transporten kastet likevel (kroppen ikke JSON, ikke `success`, for stor ...): svaret kan bety «utført». */
const isAnsweredSuccessStatus = (node: ErrorNode): boolean => typeof node.httpStatus === "number" && node.httpStatus >= 200 && node.httpStatus <= 299;
/** `Response.json()`/`JSON.parse` på et svar (2xx) som ikke kunne tolkes. */
const isJsonSyntaxError = (node: ErrorNode): boolean => nameOf(node) === "SyntaxError" && JSON_SYNTAX_MESSAGE.test(messageOf(node) ?? "");

/** `true` når feilen er en transport-/nettverksfeil der forespørselen KAN ha nådd leverandøren (utfallet er ukjent). */
export function isIndeterminateTransportError(err: unknown): boolean {
  const nodes = nodesOf(err);
  // Leverandøren SVARTE 3xx etter at forespørselen var sendt: ukjent utfall (en feil-tolket redirect er IKKE «aldri sendt»). Må sjekkes FØR «utrygg URL = aldri sendt» under.
  if (nodes.some(isUnexpectedRedirect)) return true;
  if (err instanceof UnsafeVendorUrlError) return false; // aldri sendt (ugyldig/utrygg URL avvist FØR fetch)
  if (nodes.length === 0) return false;
  for (const node of nodes) {
    const code = codeOf(node);
    if (code !== undefined && (PRE_SEND_CODES.has(code) || PRE_SEND_CODE_PREFIXES.some((prefix) => code.startsWith(prefix)))) return false;
  }
  for (const node of nodes) {
    const name = nameOf(node);
    if (name === "TimeoutError" || name === "AbortError") return true;
    const code = codeOf(node);
    if (code !== undefined && INDETERMINATE_CODES.has(code)) return true;
    if (isAnsweredSuccessStatus(node) || isJsonSyntaxError(node)) return true;
  }
  const rootMessage = nodes[0]!.message;
  return typeof rootMessage === "string" && INDETERMINATE_MESSAGE.test(rootMessage);
}

/**
 * WP-D3 review H1 (D-459): det MOTSATTE standardvalget av `isIndeterminateTransportError`. Den er bevisst smal (kun KJENTE former = ukjent utfall) og passer for gatewayens generelle regel. En transport som VET at
 * forespørselen er en mutasjon (growth-skriving) må derimot regne ENHVER feil som ikke er BEVIST «aldri sendt» som ukjent utfall: en feilform vi ikke kjenner kan like godt ha oppstått ETTER at leverandøren behandlet
 * forespørselen (en nullstilt socket, en avbrutt lesing, et svar vi ikke tolker). `true` KUN når feilen beviser at INGEN byte av forespørselen nådde leverandøren: utrygg/ugyldig URL avvist før fetch, DNS, tilkobling
 * nektet/nådde ikke frem, TLS-oppsett (samme kodelister som over). En 3xx fra leverandøren er motsatt (svaret kom) og er aldri «før sending», og en feil som OGSÅ bærer en etter-sending-kode er aldri «bevist».
 */
export function isProvenPreSendTransportError(err: unknown): boolean {
  const nodes = nodesOf(err);
  if (nodes.some(isUnexpectedRedirect)) return false;
  if (err instanceof UnsafeVendorUrlError) return true; // ugyldig/utrygg URL avvist FØR fetch
  if (nodes.length === 0) return false;
  for (const node of nodes) {
    const name = nameOf(node);
    const code = codeOf(node);
    if (name === "TimeoutError" || name === "AbortError" || (code !== undefined && INDETERMINATE_CODES.has(code)) || isAnsweredSuccessStatus(node) || isJsonSyntaxError(node)) return false;
  }
  return nodes.some((node) => {
    const code = codeOf(node);
    return code !== undefined && (PRE_SEND_CODES.has(code) || PRE_SEND_CODE_PREFIXES.some((prefix) => code.startsWith(prefix)));
  });
}

/**
 * Kjører et kall som IKKE er selve mutasjonen (en forlesing før skrivingen, eller en ny lesing etter at leverandøren har avvist den) og merker en feil derfra, så den (5xx eller brutt forbindelse) ikke leses som
 * «mutasjonen kan ha skjedd». Det kastes en merket kopi av feilen (se `withNoMutationEffect`).
 */
export async function withoutMutationEffect<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    throw withNoMutationEffect(err);
  }
}

/**
 * En merket KOPI av en feil som beviselig ikke kom fra selve mutasjonen (se `isFromNonMutatingCall`). Originalen endres aldri: en delt token-henting avviser alle ventende kall med SAMME objekt, og et merke satt av ett
 * kall (som ikke har sendt noe) ville fortalt et annet (som HAR sendt en skriving) at ingenting ble utført. Kopien har samme klasse, egne felt, melding, stakk og egen `cause`, men ingen kobling til originalen
 * (`isFromNonMutatingCall` følger `cause`). Unntak: kallets EGEN avbruddsårsak (gatewayen lager en per kall, så den er aldri delt) merkes på stedet og er samme objekt. Ikke-objekter, og feil som ikke lar seg
 * kopiere, returneres umerket (konservativt: ukjent utfall).
 */
export function withNoMutationEffect(err: unknown): unknown {
  if (typeof err !== "object" || err === null) return err;
  try {
    const marked = err === currentCallSignal()?.reason ? err : copyOfError(err);
    Object.defineProperty(marked, NO_MUTATION_EFFECT, { value: true });
    return marked;
  } catch {
    return err;
  }
}

function copyOfError(err: object): object {
  const native = err instanceof Error;
  const fields: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(err);
  // V8 sin `stack` er en intern aksessor som ikke virker på et annet objekt: verdien settes til slutt.
  if (native) delete fields["stack"];
  // En `DOMException` (tidsavbrudd/avbrudd) har navn og melding i interne felt og må lages på nytt.
  const copy = err instanceof DOMException
    ? new DOMException(err.message, { name: err.name, cause: err.cause })
    : (native ? Object.setPrototypeOf(new Error(), Object.getPrototypeOf(err)) : Object.create(Object.getPrototypeOf(err))) as object;
  Object.defineProperties(copy, fields);
  if (native) Object.defineProperty(copy, "stack", { value: err.stack, writable: true, configurable: true });
  return copy;
}

/** `<leverandør>_error_<status>` i meldingens kodedel (før første `:`). */
const ERROR_STATUS_CODE = /_error_(\d{3})$/;
/** Innlogging/token-henting feilet: selve kallet ble aldri sendt (`google_auth_failed_503`, `infisical_login_failed_503`, `..._token_failed_503`). */
const CREDENTIAL_STEP_CODE = /_(?:auth|login|token)_failed_\d{3}$/;
const codeSegment = (node: ErrorNode): string => (messageOf(node) ?? "").split(":", 1)[0]!;

/** Statusen leverandøren svarte med, når feilen bærer den: strukturert `httpStatus` (langs `cause`-kjeden) går foran koden i meldingen. `null` = feilen sier ingen status. */
export function vendorHttpStatus(err: unknown): number | null {
  const nodes = nodesOf(err);
  for (const node of nodes) if (typeof node.httpStatus === "number") return node.httpStatus;
  for (const node of nodes) {
    const match = ERROR_STATUS_CODE.exec(codeSegment(node));
    if (match !== null) return Number(match[1]);
  }
  return null;
}

/** Feilen (eller en årsak) er merket av `withoutMutationEffect`: den kom fra et kall som ikke kan ha utført mutasjonen. */
export function isFromNonMutatingCall(err: unknown): boolean {
  return nodesOf(err).some((node) => node.noMutationEffect === true);
}

/** 5xx på SELVE mutasjonen: leverandøren svarte, men kan ha utført den. `null` for forlesinger (`withoutMutationEffect`), innlogging/token (før sending) og alt utenfor 500-599. */
export function mutationServerErrorStatus(err: unknown): number | null {
  if (isFromNonMutatingCall(err) || nodesOf(err).some((node) => CREDENTIAL_STEP_CODE.test(codeSegment(node)))) return null;
  const status = vendorHttpStatus(err);
  return status !== null && status >= 500 && status <= 599 ? status : null;
}

/** Kort, fast etikett for hvilken type transportfeil det var (aldri feilteksten): brukes i årsakskoden `outcome_unknown:transport_<kind>`. `redirect`/`response` = leverandøren SVARTE (3xx / uforståelig 2xx). */
export function transportErrorKind(err: unknown): "timeout" | "aborted" | "reset" | "redirect" | "response" | "network" {
  const nodes = nodesOf(err);
  if (nodes.some((n) => nameOf(n) === "TimeoutError" || codeOf(n) === "UND_ERR_HEADERS_TIMEOUT" || codeOf(n) === "UND_ERR_BODY_TIMEOUT" || codeOf(n) === "ETIMEDOUT")) return "timeout";
  if (nodes.some((n) => nameOf(n) === "AbortError" || codeOf(n) === "UND_ERR_ABORTED")) return "aborted";
  if (nodes.some((n) => ["ECONNRESET", "EPIPE", "ECONNABORTED", "UND_ERR_SOCKET", "ERR_STREAM_PREMATURE_CLOSE"].includes(codeOf(n) ?? ""))) return "reset";
  if (nodes.some(isUnexpectedRedirect)) return "redirect";
  if (nodes.some((n) => isAnsweredSuccessStatus(n) || isJsonSyntaxError(n))) return "response";
  return "network";
}
