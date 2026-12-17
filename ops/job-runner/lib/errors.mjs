import { scrubPaths } from "./log.mjs";

/**
 * WP-C1: feil som kan vises til klienten (worker) - stabil kode + HTTP-status + en KORT, renset detalj.
 * Alt annet (uventede unntak) blir `internal_error` uten detaljer; interne feilmeldinger lekker aldri ut av API-et.
 */
export const MAX_DETAIL_LENGTH = 200;

/**
 * SECFIX11-fix1 F3: hvor mye av den RENSEDE teksten som leses videre til redigering (CPU: stderr fra en feilet `git bundle create` kan være titalls MiB agentstyrt
 * tekst, og redigering er O(tekst x hemmeligheter)). Samme størrelsesorden som den gamle bundle-veien (`cleanUntrustedText(stderr, 100_000)`), og målt ETTER rensingen:
 * en agent kan ikke bruke usynlige tegn/whitespace som fyll for å skyve en hemmelighet over grensen. Grensen ligger ~500 ganger bak det endelige kuttet; en prefiks
 * av en registrert hemmelighet kunne bare stå igjen i svaret hvis hele den rensede teksten var kopier av en hemmelighet på over ca. 5 KiB (`PARTIAL`, runbook kap. 16).
 */
export const MAX_REDACT_INPUT = 100_000;

/**
 * SECFIX11-fix1 F2: kodepunkter som aldri skal ut i en `detail`, definert etter KATEGORI i stedet for en håndplukket liste: kontroll (Cc), format (Cf:
 * soft hyphen, bidi/isolasjon, nullbredde, BOM, tagtegn, interlinear ...), linje-/avsnittsskille (Zl/Zp), privat bruk (Co), ikke tildelt (Cn, også
 * reserverte usynlige) og enslige surrogater (Cs). Dessuten de usynlige Default_Ignorable-tegnene som ligger UTENFOR disse kategoriene: CGJ, hangul-fyllere,
 * khmer-vokaler, mongolske variasjonsvelgere, braille-blank og objekt-erstatning, samt variasjonsvelgerne U+FE00-FE0F og U+E0100-E01EF. Alle stripper vi:
 * de kan skjule tekst, delt en hemmelighet eller lurt en leser. (`Zl`/`Zp` er i praksis allerede tatt av whitespace-trinnet: bevisst redundans.)
 * Bygges med `String.fromCodePoint` (ingen `\\uXXXX`-literaler i kilden).
 */
const INVISIBLE_POINTS = [0x34f, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x180b, 0x180c, 0x180d, 0x180f, 0x2800, 0x3164, 0xffa0, 0xfffc];
const INVISIBLE_RANGES = [[0xfe00, 0xfe0f], [0xe0100, 0xe01ef]];
const STRIP_RE = new RegExp(
  `[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\p{Co}\\p{Cn}\\p{Cs}${INVISIBLE_POINTS.map((n) => String.fromCodePoint(n)).join("")}${INVISIBLE_RANGES.map(([a, b]) => `${String.fromCodePoint(a)}-${String.fromCodePoint(b)}`).join("")}]`,
  "gu"
);

/**
 * SECFIX11-fix2 F4: U+FEFF (BOM/nullbredde-NBSP) er USYNLIG (Cf), men også `\s` i JS, og er det eneste kodepunktet som er begge deler. Whitespace-trinnet gjør
 * `\s` til et synlig mellomrom FØR fjerningen av usynlige tegn, så U+FEFF må fjernes først: ellers blir den et mellomrom i stedet for å lime sammen det den delte.
 * Synlig whitespace (mellomrom, tab, linjeskift, NBSP, U+2028/U+2029, U+3000 ...) limes derimot BEVISST ikke sammen: det er ett mellomrom (`PARTIAL`, runbook kap. 16).
 * Bygges med `String.fromCodePoint` (ingen `\\uXXXX`-literal i kilden); egenskapstesten over hele Unicode feiler om et nytt kodepunkt blir både usynlig og `\s`.
 */
const BOM_RE = new RegExp(String.fromCodePoint(0xfeff), "g");

/** Rensing uten kutt: U+FEFF fjernes først, så whitespace -> ETT mellomrom, usynlige tegn fjernes (limer sammen det de delte), mellomrom som støter sammen slås sammen igjen. */
function normalizeUntrusted(/** @type {unknown} */ value) {
  return String(value).replace(BOM_RE, "").replace(/\s+/g, " ").replace(STRIP_RE, "").replace(/\s+/g, " ").trim();
}

/** De første `max` KODEPUNKTENE (aldri midt i et surrogatpar), uten å bygge en array av hele teksten. */
function takeCodePoints(/** @type {string} */ text, /** @type {number} */ max) {
  let out = "";
  let count = 0;
  for (const ch of text) {
    if (count >= max) break;
    out += ch;
    count += 1;
  }
  return out.trimEnd();
}

/**
 * SECFIX11 N6 (I-5): tekst som stammer fra containeren/agenten er UBETRODD (aldri en instruks, aldri strukturert). Whitespace
 * (inkl. linjeskift og tab) blir ETT mellomrom, øvrige kontroll-/formateringstegn FJERNES (slik at en hemmelighet delt av
 * kontrolltegn limes sammen og kan redigeres bort av kallerens redigering), og lengden kappes på kodepunktgrense.
 * @param {unknown} value @param {number} [max]
 * @returns {string}
 */
export function cleanUntrustedText(value, max = MAX_DETAIL_LENGTH) {
  return takeCodePoints(normalizeUntrusted(value), max);
}

/**
 * SECFIX11-fix1 F3 (A-L1, A-L2, N6): ÉN rekkefølge for HVER tekst som ender i en `detail` (docker, git, bundle, push): (1) RENS, så usynlige tegn limer sammen
 * det de delte; (2) REDIGER kjente hemmeligheter på den rensede teksten (redigering før rensing lot en hemmelighet delt av et kontrolltegn slippe ut i klartekst
 * når `RunnerError` til slutt fjernet tegnet); (3) skjul interne stier; (4) KUTT på kodepunktgrense (kutt før redigering ville latt en prefiks av en hemmelighet
 * eller sti som krysser grensen stå igjen) og (5) RENS IGJEN (erstatningsteksten er heller ikke betrodd).
 *
 * SECFIX11-fix2 F3: `registry` MÅ oppgis. En glemt kobling (manglende nøkkel, eller `undefined` fordi kalleren ikke fikk registeret sitt) kaster en `TypeError`
 * (programmeringsfeil, høylytt; API-et gjør den til `internal_error` uten detaljer) i stedet for å hoppe stille over redigeringen. En kaller som BEVISST vil
 * rense uten å redigere sender `registry: null`.
 * @param {unknown} raw rå, agent-/verktøystyrt tekst
 * @param {{ registry: { redact(text: string): string } | null, scrub?: ReadonlyArray<readonly [string, string]>, max?: number }} options
 * @returns {string}
 */
export function redactedDetail(raw, options) {
  const { registry, scrub, max = MAX_DETAIL_LENGTH } = options ?? {};
  if (registry === undefined) throw new TypeError("redactedDetail: registry er påkrevd (registry: null = bevisst rensing uten redigering)");
  let text = normalizeUntrusted(raw);
  if (text.length > MAX_REDACT_INPUT) text = text.slice(0, MAX_REDACT_INPUT);
  if (registry !== null) text = registry.redact(text);
  if (scrub !== undefined) text = scrubPaths(text, scrub);
  return cleanUntrustedText(text, max);
}

export class RunnerError extends Error {
  /**
   * @param {string} code stabil, maskinlesbar feilkode (snake_case)
   * @param {number} [status] HTTP-status
   * @param {string} [detail] kort, renset detalj (aldri hemmeligheter, aldri stier utenfor jobben). UBETRODD tekst: renses
   *   for kontrolltegn/linjeskift og kappes på 200 tegn her, uansett kilde (N6).
   */
  constructor(code, status = 400, detail = undefined) {
    super(code);
    this.name = "RunnerError";
    /** @type {string} */
    this.code = code;
    /** @type {number} */
    this.status = status;
    /** @type {string | undefined} UBETRODD: kan stamme fra agenten i containeren */
    this.detail = detail === undefined ? undefined : cleanUntrustedText(detail);
  }
}

/** Konfigurasjonsfeil ved oppstart: tjenesten nekter å starte (fail-closed), aldri en stille nedgradering. */
export class ConfigError extends Error {
  /** @param {string} code @param {string} [detail] */
  constructor(code, detail = undefined) {
    super(detail ? `${code}:${detail}` : code);
    this.name = "ConfigError";
    /** @type {string} */
    this.code = code;
  }
}

/**
 * Kooperativt avbruddstegn (ikke `AbortController`: det er ikke en deklarert global i ops/-eslint-konfigen, og vi trenger kun
 * «er avbrutt?» + «kjør dette når avbrutt»).
 */
export class CancelToken {
  /** @type {boolean} */
  #cancelled = false;
  /** @type {Set<() => void>} */
  #listeners = new Set();

  get cancelled() {
    return this.#cancelled;
  }

  cancel() {
    if (this.#cancelled) return;
    this.#cancelled = true;
    for (const listener of [...this.#listeners]) {
      try {
        listener();
      } catch {
        // en lytter skal aldri kunne hindre at øvrige lyttere kjøres
      }
    }
    this.#listeners.clear();
  }

  /**
   * @param {() => void} listener
   * @returns {() => void} avmelding
   */
  onCancel(listener) {
    if (this.#cancelled) {
      listener();
      return () => undefined;
    }
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }
}
