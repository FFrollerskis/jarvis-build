/**
 * WP-C1: feil som kan vises til klienten (worker) - stabil kode + HTTP-status + en KORT, renset detalj.
 * Alt annet (uventede unntak) blir `internal_error` uten detaljer; interne feilmeldinger lekker aldri ut av API-et.
 */
export const MAX_DETAIL_LENGTH = 200;

/**
 * Kontroll- og formateringstegn som aldri skal ut i en `detail`: C0/C1, DEL, soft hyphen, bidi-/isolasjonstegn, nullbredde,
 * linje-/avsnittsskille, BOM og interlinear-annotering. Bygges med `String.fromCodePoint` (ingen `\\uXXXX`-literaler i kilden).
 */
const STRIP_RANGES = [
  [0x00, 0x1f],
  [0x7f, 0x9f],
  [0xad, 0xad],
  [0x61c, 0x61c],
  [0x180e, 0x180e],
  [0x200b, 0x200f],
  [0x2028, 0x202e],
  [0x2060, 0x206f],
  [0xfeff, 0xfeff],
  [0xfff9, 0xfffb],
];
const STRIP_RE = new RegExp(`[${STRIP_RANGES.map(([a, b]) => `${String.fromCodePoint(a)}-${String.fromCodePoint(b)}`).join("")}]`, "gu");

/**
 * SECFIX11 N6 (I-5): tekst som stammer fra containeren/agenten er UBETRODD (aldri en instruks, aldri strukturert). Whitespace
 * (inkl. linjeskift og tab) blir ETT mellomrom, øvrige kontroll-/formateringstegn FJERNES (slik at en hemmelighet delt av
 * kontrolltegn limes sammen og kan redigeres bort av kallerens redigering), og lengden kappes på kodepunktgrense.
 * @param {unknown} value @param {number} [max]
 * @returns {string}
 */
export function cleanUntrustedText(value, max = MAX_DETAIL_LENGTH) {
  const text = String(value).replace(/\s+/g, " ").replace(STRIP_RE, "").trim();
  return Array.from(text).slice(0, max).join("");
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
