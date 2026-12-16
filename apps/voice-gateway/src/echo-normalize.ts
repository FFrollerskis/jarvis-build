/**
 * WP-SECFIX10 fiks 1 (F1): normalisering for ekkovernet. Samme rene funksjon brukes på det som ble SAGT og det som ble HØRT, så
 * to tekster som bare skiller seg i skrivemåte (siffer mot tallord, ASCII mot æøå, symbol mot ord) gir like tokens.
 *
 * Regler: små bokstaver; æ/ø/å og aksenter foldes til ASCII (også «oe»/«aa»/«ae»-skrivemåtene); tegnsetting fjernes; ALLE tall
 * (sifferstrenger, også med mellomrom, punktum, komma og kolon inni, og norske tallord, også sammensatte) blir plassholderen `#`,
 * og flere `#` etter hverandre (også med «og»/«komma» imellom) slås sammen til ett. Symboler og forkortelser som leses opp som
 * ord erstattes via `SPOKEN_FORM_SYNONYMS`.
 *
 * Funksjonen gir i tillegg hvert tokens tegnområde i originalteksten, slik at delvis ekko kan fjernes fra teksten uten å
 * omskrive resten.
 */

/**
 * Lukket synonymtabell (nøkler er allerede foldet til ASCII og små bokstaver). HJELPEMIDDEL, IKKE BEVIS: den fanger de vanligste
 * symbolene/forkortelsene som talesyntese leser som ord, men gjenkjenningen kan likevel skrive ord annerledes enn de ble lest.
 */
export const SPOKEN_FORM_SYNONYMS: Readonly<Record<string, string>> = Object.freeze({
  "%": "prosent",
  "&": "og",
  "+": "pluss",
  kl: "klokka",
  klokken: "klokka",
  kr: "kroner",
  nok: "kroner",
  nr: "nummer",
  ca: "cirka"
});

/** Forkortelser som utelates helt («m.m.» gir to `m` etter hverandre og håndteres for seg). */
export const OMITTED_ABBREVIATIONS: ReadonlySet<string> = new Set(["osv"]);

/** Plassholder for alle tall. */
export const NUMBER_TOKEN = "#";

/** Ord som kan stå mellom to tall uten å endre at det er ett tall («hundre og femti», «tolv komma fem»). */
const NUMBER_CONNECTIVES: ReadonlySet<string> = new Set(["og", "komma"]);

/** Øvre grense for ordlengde i sammensatt-tall-sjekken (begrenser kostnaden). */
const MAX_COMPOUND_WORD_LENGTH = 40;

/** Øvre grense for antall tegn vi normaliserer (begrenser kostnaden for svært lange strenger). */
export const MAX_NORMALIZE_CHARS = 100_000;

export function foldForEcho(word: string): string {
  let s = word.normalize("NFKC").toLowerCase().replace(/æ/gu, "e").replace(/ø/gu, "o");
  s = s.normalize("NFD").replace(/\p{M}/gu, "");
  return s.replace(/ae/gu, "e").replace(/oe/gu, "o").replace(/aa/gu, "a");
}

const NUMBER_WORDS_RAW = [
  "null", "en", "ein", "ett", "to", "tre", "fire", "fem", "seks", "sju", "syv", "åtte", "ni", "ti", "elleve", "tolv", "tretten",
  "fjorten", "femten", "seksten", "sytten", "atten", "nitten", "tjue", "tyve", "tretti", "tredve", "førti", "femti", "seksti",
  "sytti", "åtti", "nitti", "hundre", "tusen", "million", "millioner", "milliard", "milliarder", "halv", "kvart"
] as const;

const NUMBER_WORDS: ReadonlySet<string> = new Set(NUMBER_WORDS_RAW.map(foldForEcho));
const COMPOUND_PARTS: readonly string[] = [...NUMBER_WORDS].sort((a, b) => b.length - a.length);

/** Er hele ordet satt sammen av tallord (minst to tallord, «og» tillatt imellom), f.eks. «tjuefem», «femtitusen»? */
function isCompoundNumberWord(word: string): boolean {
  if (word.length < 5 || word.length > MAX_COMPOUND_WORD_LENGTH) {
    return false;
  }
  // best[i] = minste antall tallord som dekker word[0..i) helt (Infinity = umulig); «og» koster 0.
  const best: number[] = new Array<number>(word.length + 1).fill(Number.POSITIVE_INFINITY);
  best[0] = 0;
  for (let i = 0; i < word.length; i += 1) {
    const here = best[i] as number;
    if (here === Number.POSITIVE_INFINITY) {
      continue;
    }
    if (word.startsWith("og", i) && i > 0) {
      best[i + 2] = Math.min(best[i + 2] as number, here);
    }
    for (const part of COMPOUND_PARTS) {
      if (word.startsWith(part, i)) {
        best[i + part.length] = Math.min(best[i + part.length] as number, here + 1);
      }
    }
  }
  return (best[word.length] as number) >= 2 && (best[word.length] as number) < Number.POSITIVE_INFINITY;
}

export interface NormalizedToken {
  readonly token: string;
  /** Tegnområde i originalteksten [start, end). */
  readonly start: number;
  readonly end: number;
}

// Rekkefølge: ord med minst én bokstav (også «a1», «3x»), så tall med skilletegn inni, så symboler.
const RAW_TOKEN = /[\p{L}\p{M}\p{N}]*[\p{L}\p{M}][\p{L}\p{M}\p{N}]*|\p{N}+(?:[ .,:]\p{N}+)*|[%&+]/gu;

export function normalizeForEcho(text: string): NormalizedToken[] {
  const input = text.length > MAX_NORMALIZE_CHARS ? text.slice(0, MAX_NORMALIZE_CHARS) : text;
  const out: Array<{ token: string; start: number; end: number }> = [];
  for (const match of input.matchAll(RAW_TOKEN)) {
    const raw = match[0];
    const start = match.index as number;
    const end = start + raw.length;
    const folded = foldForEcho(raw);
    let token: string;
    if (/^\p{N}[\p{N} .,:]*$/u.test(raw)) {
      token = NUMBER_TOKEN;
    } else if (NUMBER_WORDS.has(folded) || isCompoundNumberWord(folded)) {
      token = NUMBER_TOKEN;
    } else if (Object.hasOwn(SPOKEN_FORM_SYNONYMS, folded)) {
      token = SPOKEN_FORM_SYNONYMS[folded] as string;
    } else if (OMITTED_ABBREVIATIONS.has(folded)) {
      continue;
    } else {
      token = folded;
    }
    if (token.length === 0) {
      continue;
    }
    const last = out[out.length - 1];
    if (token === NUMBER_TOKEN) {
      if (last !== undefined && last.token === NUMBER_TOKEN) {
        last.end = end;
        continue;
      }
      const beforeLast = out[out.length - 2];
      if (last !== undefined && NUMBER_CONNECTIVES.has(last.token) && beforeLast !== undefined && beforeLast.token === NUMBER_TOKEN) {
        out.pop();
        beforeLast.end = end;
        continue;
      }
    }
    if (token === "m" && last !== undefined && last.token === "m") {
      // «m.m.» (med mer) utelates.
      out.pop();
      continue;
    }
    out.push({ token, start, end });
  }
  return out;
}

/** Bare tokenene (for de som ikke trenger tegnområdene). */
export function normalizeTokens(text: string): string[] {
  return normalizeForEcho(text).map((t) => t.token);
}
