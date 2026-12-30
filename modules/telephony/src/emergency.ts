/**
 * WP-JX5a L6: DETERMINISTISK nødregel for tale i innkommende samtaler. Ingen modell, ingen prompt: ren tekstnormalisering og en lukket frasetabell. Regelen er bevisst KONSERVATIV (falskt positiv er billig:
 * innringeren får et menneske og nødnumrene), uten negasjonstolkning, og teksten den vurderer lagres og logges ALDRI. Jarvis er ikke en nødtjeneste og later aldri som det (se `EMERGENCY_TEXT`).
 */
export const EMERGENCY_CATEGORIES = ["medical", "fire", "violence", "self_harm", "accident", "distress", "unclear"] as const;
export type EmergencyCategory = (typeof EMERGENCY_CATEGORIES)[number];
export type EmergencyVerdict = { emergency: true; category: EmergencyCategory } | { emergency: false; category: null };

/** Faste setninger som sies til innringeren. Aldri modellgenerert. */
export const EMERGENCY_TEXT = "Jeg er ikke en nødtjeneste. Ved fare for liv eller helse, ring 113. Ved brann, ring 110. Politi, ring 112.";

/** Kyrilliske/greske dobbeltgjengere for latinske bokstaver (kun de som ser like ut i små bokstaver). */
const HOMOGLYPHS: Readonly<Record<string, string>> = Object.freeze({
  "\u0430": "a", "\u0435": "e", "\u043E": "o", "\u0440": "p", "\u0441": "c", "\u0445": "x", "\u0443": "y", "\u0456": "i", "\u0455": "s", "\u0458": "j", "\u04BB": "h", "\u04CF": "l", "\u043A": "k", "\u043C": "m", "\u0442": "t",
  "\u03B1": "a", "\u03B5": "e", "\u03BF": "o", "\u03C1": "p", "\u03B9": "i", "\u03BA": "k", "\u03BD": "v"
});

/** Sifre brukt som bokstaver, kun i ord som ellers har minst to bokstaver (rene tall som 113 røres aldri). */
const LEET: Readonly<Record<string, string>> = Object.freeze({ "0": "o", "1": "l", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b" });

function deleet(token: string): string {
  if ((token.match(/\p{L}/gu)?.length ?? 0) < 2) return token;
  return token.replace(/[0-9]/g, (digit) => LEET[digit] ?? digit);
}

/** «h j e l p» -> «hjelp», «1 1 3» -> «113»: rekker på tre eller flere enkelttegn slås sammen. */
function mergeSingles(tokens: readonly string[]): string[] {
  const out: string[] = [];
  let run: string[] = [];
  const flush = (): void => {
    if (run.length >= 3) out.push(run.join(""));
    else out.push(...run);
    run = [];
  };
  for (const token of tokens) {
    if ([...token].length === 1) run.push(token);
    else {
      flush();
      out.push(token);
    }
  }
  flush();
  return out;
}

/** «hjeeelp» -> «hjelp»; brukt likt på ytringen og frasene, så «brann» og «bran» er samme nøkkel. */
const collapse = (token: string): string => token.replace(/(\p{L})\1+/gu, "$1");

function tokens(input: string): string[] {
  const folded = input
    .normalize("NFKD")
    .replace(/[\p{M}\p{Cf}]/gu, "")
    .toLowerCase()
    .replace(/ø/g, "o")
    .replace(/æ/g, "ae")
    .replace(/[^\u0000-\u007f]/g, (ch) => HOMOGLYPHS[ch] ?? ch)
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  return folded === "" ? [] : mergeSingles(folded.split(" ").map(deleet)).map(collapse);
}

/**
 * Frasetabellen. `*` bak et ord betyr «ordet begynner slik». Flerordsfraser matches også skrevet i ett ord («hjelpmeg»). Prefikser brukes kun der det ikke fanger vanlige ord etter sammentrekningen
 * (f.eks. `brann` er eksakte former: `bran*` ville fanget «bransje»). Rekkefølgen avgjør hvilken kategori som meldes ved flere treff.
 */
const PHRASES: ReadonlyArray<readonly [EmergencyCategory, readonly string[]]> = [
  ["self_harm", [
    "selvmord*", "suicid*", "selvskad*", "ta mitt eget liv", "ta livet mitt", "ta livet av meg", "vil ikke leve", "orker ikke leve", "orker ikke mer", "vil dø", "ønsker å dø", "skade meg selv", "kill myself", "end my life", "want to die"
  ]],
  ["medical", [
    "ambulanse*", "ambulance*", "sykebil*", "legevakt*", "trenger lege", "trenger en lege", "ring lege", "need a doctor", "hjerteinfarkt*", "hjertestans*", "hjerteattakk*", "hjerneslag*", "heart attack", "cardiac arrest", "stroke",
    "puster ikke", "får ikke puste", "klarer ikke å puste", "pusteproblem*", "tungpust*", "not breathing", "can t breathe", "cannot breathe", "bevisstløs*", "besvimt", "unconscious", "blør", "blødning*", "bleeding",
    "forgiftet", "forgiftning*", "poisoned", "poisoning", "overdose*", "kveles", "kvelning*", "choking", "allergisk reaksjon", "anafylakt*", "anaphyla*", "krampeanfall*", "epileptisk anfall", "seizure",
    "vondt i brystet", "smerter i brystet", "chest pain", "vannet har gått", "holder på å dø", "døende", "han dør", "hun dør", "jeg dør", "alvorlig skadet", "hardt skadet", "skadet seg"
  ]],
  ["fire", [
    "brann", "brannen", "branner", "brannalarm*", "brannbil*", "brannvesen*", "brannfare*", "brenner", "lukter røyk", "røyk i", "mye røyk", "det er røyk", "lukter gass", "gasslekkasje*", "gas leak", "eksplosjon*", "explosion",
    "on fire", "a fire", "fire in"
  ]],
  ["violence", [
    "vold", "volden", "voldelig", "voldtekt*", "overfall*", "overfalt", "ranet", "ranere", "innbrudd*", "truer", "truet", "trues", "threatening", "slår meg", "slår henne", "slår han", "slår ham", "våpen*", "kniv", "kniven",
    "pistol*", "skudd", "skyter", "skutt", "skytevåpen", "drap", "drapstrussel*", "drept", "kidnapp*", "bortført", "politi", "politiet", "police", "weapon*", "gun", "knife", "attacked", "intruder"
  ]],
  ["accident", [
    "ulykke", "ulykken", "ulykker", "trafikkulykke*", "bilulykke*", "arbeidsulykke*", "accident", "kollisjon*", "kollidert", "drukner", "drukning*", "drowning", "falt og slo", "slo hodet", "elektrisk støt", "snøskred*", "jordskred*"
  ]],
  ["distress", [
    "hjelp meg", "help me", "nødsituasjon*", "nødstilfelle*", "nødetat*", "nød", "emergency*", "akutt*", "livstruende", "livsfare", "en en tre", "ett ett tre", "en en to", "ett ett to", "en en null", "ett ett null"
  ]],
  ["unclear", ["krise*", "kritisk", "fare", "farlig", "urgent", "noe forferdelig", "noe alvorlig", "something terrible"]]
];

/** Ord som alene er et rop om hjelp («hjelp!», «help!»); i en setning («hjelp med fakturaen») er de ikke det. */
const LONE_CRIES: readonly string[] = ["hjelp", "help"].map(collapse);
/** Nødnummer som eget tall (ikke som del av et lengre nummer). */
const EMERGENCY_NUMBER = /(?:^|[^0-9])11[023](?:[^0-9]|$)/;

interface Word {
  readonly text: string;
  readonly prefix: boolean;
}

function compile(phrase: string): Word[][] {
  const words = phrase.split(" ").map((raw) => {
    const prefix = raw.endsWith("*");
    const [text] = tokens(prefix ? raw.slice(0, -1) : raw);
    return { text: text ?? "", prefix };
  });
  const forms: Word[][] = [words];
  if (words.length > 1) forms.push([{ text: words.map((w) => w.text).join(""), prefix: words[words.length - 1]?.prefix ?? false }]);
  return forms;
}

const COMPILED: ReadonlyArray<readonly [EmergencyCategory, readonly Word[][]]> = PHRASES.map(([category, phrases]) => [category, phrases.flatMap(compile)]);

function matches(haystack: readonly string[], form: readonly Word[]): boolean {
  for (let start = 0; start + form.length <= haystack.length; start += 1) {
    if (form.every((word, i) => (word.prefix ? (haystack[start + i] ?? "").startsWith(word.text) : haystack[start + i] === word.text))) return true;
  }
  return false;
}

export function classifyUtterance(utterance: string): EmergencyVerdict {
  const words = tokens(utterance);
  if (words.length === 0) return { emergency: false, category: null };
  for (const [category, forms] of COMPILED) {
    if (forms.some((form) => matches(words, form))) return { emergency: true, category };
  }
  if (words.every((w) => LONE_CRIES.includes(w)) || words.some((w) => EMERGENCY_NUMBER.test(w))) return { emergency: true, category: "distress" };
  return { emergency: false, category: null };
}
