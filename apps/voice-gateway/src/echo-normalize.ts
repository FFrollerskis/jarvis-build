/**
 * WP-SECFIX10 fiks 1 (F1): normalisering for ekkovernet. Samme rene funksjon brukes på det som ble SAGT og det som ble HØRT, så
 * to tekster som bare skiller seg i skrivemåte (siffer mot tallord, ASCII mot æøå, symbol mot ord) gir like tokens.
 *
 * Regler: små bokstaver; æ/ø/å og aksenter foldes til ASCII (også «oe»/«aa»/«ae»-skrivemåtene); tegnsetting fjernes; formattegn
 * (usynlige tegn som null-bredde-mellomrom og myk bindestrek) deler ikke ord og fjernes; en liten lukket tabell slår de vanligste
 * kyrilliske/greske tegnene sammen med latinske bokstaver de ligner på (`CONFUSABLE_LETTERS`); ALLE tall (sifferstrenger, også
 * med mellomrom, punktum, komma og kolon inni, og norske tallord og ordenstall, også sammensatte) blir plassholderen `#`, og flere
 * `#` etter hverandre (også med «og»/«komma» imellom) slås sammen til ett. Symboler og forkortelser som leses opp som ord
 * erstattes via `SPOKEN_FORM_SYNONYMS`.
 *
 * Dette er en HEURISTIKK (se ADVARSEL i `echo-guard.ts`): den dekker det vanlige, ikke alt.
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

/**
 * Kyrilliske og greske små bokstaver som i vanlige skrifttyper er (nesten) umulige å skille fra en latinsk bokstav, og den
 * latinske bokstaven de foldes til (BEGGE sider, etter NFKC, små bokstaver og fjerning av aksenter). Store former treffes bare
 * når den små formen står i tabellen; det gjelder IKKE alle (noen greske store former og den kyrilliske palochka foldes til en
 * annen liten bokstav eller faller utenfor tabellen). HJELPEMIDDEL, IKKE BEVIS: tabellen er laget for hånd, er IKKE verifisert
 * mot Unicodes forvekslingsliste (ikke tilgjengelig offline), og er liten og lukket med vilje (ingen norsk bokstav er med);
 * resten av homoglyfklassen er `PARTIAL`.
 * Kodepunktene er skrevet som tall slik at ingen forvekslingsbare tegn står i kildefilen.
 */
const CONFUSABLE_CODEPOINTS: ReadonlyArray<readonly [number, string]> = [
  // Kyrillisk
  [0x430, "a"], [0x432, "b"], [0x441, "c"], [0x435, "e"], [0x43d, "h"], [0x456, "i"], [0x458, "j"], [0x43a, "k"], [0x43c, "m"],
  [0x43e, "o"], [0x440, "p"], [0x455, "s"], [0x442, "t"], [0x443, "y"], [0x445, "x"], [0x4bb, "h"], [0x4cf, "l"], [0x501, "d"],
  [0x51b, "q"], [0x51d, "w"],
  // Gresk
  [0x3b1, "a"], [0x3b2, "b"], [0x3b5, "e"], [0x3b9, "i"], [0x3ba, "k"], [0x3bd, "v"], [0x3bf, "o"], [0x3c1, "p"], [0x3c4, "t"],
  [0x3c5, "u"], [0x3c7, "x"], [0x3f3, "j"]
];

export const CONFUSABLE_LETTERS: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(CONFUSABLE_CODEPOINTS.map(([code, latin]) => [String.fromCodePoint(code), latin]))
);

const CONFUSABLE_PATTERN = new RegExp(`[${Object.keys(CONFUSABLE_LETTERS).join("")}]`, "gu");

/**
 * Samme folding for det sagte og det hørte: NFKC og små bokstaver, æ/ø/å og aksenter til ASCII, formattegn (usynlige tegn) bort,
 * og kyrilliske/greske tegn som ligner på latinske bokstaver til latinsk. Formattegn og kombinasjonstegn fjernes HER (ikke fra
 * teksten før tokeniseringen), slik at tegnområdene i `normalizeForEcho` fortsatt peker i originalteksten.
 */
export function foldForEcho(word: string): string {
  let s = word.normalize("NFKC").toLowerCase().replace(/æ/gu, "e").replace(/ø/gu, "o");
  s = s.normalize("NFD").replace(/[\p{M}\p{Cf}]/gu, "");
  s = s.replace(CONFUSABLE_PATTERN, (ch) => CONFUSABLE_LETTERS[ch] as string);
  return s.replace(/ae/gu, "e").replace(/oe/gu, "o").replace(/aa/gu, "a");
}

const NUMBER_WORDS_RAW = [
  "null", "en", "ein", "ett", "to", "tre", "fire", "fem", "seks", "sju", "syv", "åtte", "ni", "ti", "elleve", "tolv", "tretten",
  "fjorten", "femten", "seksten", "sytten", "atten", "nitten", "tjue", "tyve", "tretti", "tredve", "førti", "femti", "seksti",
  "sytti", "åtti", "nitti", "hundre", "tusen", "million", "millioner", "milliard", "milliarder", "halv", "kvart"
] as const;

/**
 * Ordenstall som leses som tall, slik at «1.» og «første» gir samme token. Bare de entydige er med. «andre», «annen» og «annet» er
 * BEVISST utelatt: de er først og fremst vanlige ord («andre kunder», «blant annet»), og å gjøre dem til `#` ville gjort vanlige
 * setninger like tall. Andre ordenstall enn disse er ikke med (heuristikk).
 */
const ORDINAL_WORDS_RAW = [
  "første", "tredje", "fjerde", "femte", "sjette", "sjuende", "syvende", "åttende", "niende", "tiende", "ellevte", "tolvte",
  "trettende", "fjortende", "femtende", "sekstende", "syttende", "attende", "nittende", "tjuende", "tyvende"
] as const;

const NUMBER_WORDS: ReadonlySet<string> = new Set([...NUMBER_WORDS_RAW, ...ORDINAL_WORDS_RAW].map(foldForEcho));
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

// Rekkefølge: ord med minst én bokstav (også «a1», «3x»), så tall med skilletegn inni, så symboler. Formattegn (`\p{Cf}`) hører til
// ordet de står i og deler det ikke (de fjernes i `foldForEcho`). Startvilkåret først i første alternativ (starten av en
// sammenhengende rekke av bokstaver/tall/formattegn, eller en bokstav) gjør at søket i en lang rekke UTEN bokstav feiler én gang
// i stedet for fra hver posisjon i rekken (ellers kvadratisk tid); på tekst uten formattegn gir det samme treff som uten vilkåret.
const RAW_TOKEN =
  /(?:(?<![\p{L}\p{M}\p{N}\p{Cf}])|(?=[\p{L}\p{M}]))[\p{L}\p{M}\p{N}\p{Cf}]*[\p{L}\p{M}][\p{L}\p{M}\p{N}\p{Cf}]*|\p{N}+(?:[ .,:]\p{N}+)*|[%&+]/gu;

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
