/**
 * WP-JX5a L6: DETERMINISTISK nødregel for tale i innkommende samtaler. Ingen modell, ingen prompt: ren tekstnormalisering og en lukket frasetabell. Regelen er bevisst KONSERVATIV (falskt positiv er billig:
 * innringeren får et menneske og nødnumrene), uten negasjonstolkning, og teksten den vurderer lagres og logges ALDRI. Jarvis er ikke en nødtjeneste og later aldri som det (se `EMERGENCY_TEXT`).
 * En regel som slår ut på vanlig tale mister verdien, så nabord slås IKKE generelt sammen (delte former står uttrykkelig i tabellen), og noen få entydig ufarlige sammenhenger er unntatt. Ved tvil: treff.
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

/** Normaliserte ord. `raw` beholder doble bokstaver, `words` har dem slått sammen (samme indeks). */
interface Spelling {
  readonly raw: readonly string[];
  readonly words: readonly string[];
}

function spell(input: string): Spelling {
  const folded = input
    .normalize("NFKD")
    .replace(/[\p{M}\p{Cf}]/gu, "")
    .toLowerCase()
    .replace(/ø/g, "o")
    .replace(/æ/g, "ae")
    .replace(/\P{ASCII}/gu, (ch) => HOMOGLYPHS[ch] ?? ch)
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  const raw = folded === "" ? [] : mergeSingles(folded.split(" ").map(deleet));
  return { raw, words: raw.map(collapse) };
}

const nth = (words: readonly string[], index: number): string => words[index] ?? "";

// ---------------------------------------------------------------- unntak for vanlig tale

/**
 * Sier at AKKURAT denne forekomsten er vanlig tale (`start`..`end` er frasen). Kun der sammenhengen er entydig ufarlig; alt annet treffer. Unntakene leser ordene slik de ble sagt (doble bokstaver teller), så
 * «Bill reagerer ikke» aldri blir «bil reagerer ikke».
 */
type Harmless = (words: readonly string[], start: number, end: number) => boolean;
const key = (word: string): string => spell(word).raw[0] ?? "";
const keys = (words: readonly string[]): ReadonlySet<string> => new Set(words.map(key));

/** Ting, ikke mennesker. Et ukjent ord (et navn, «kameraten») er ikke en ting og treffer. */
const THINGS = keys([
  "app", "appen", "pc", "pcen", "tv", "tven", "maskin", "maskinen", "port", "porten", "skjerm", "skjermen", "telefon", "telefonen", "mobil", "mobilen", "knapp", "knappen", "nettsiden", "system", "systemet", "nett", "nettet", "internett", "internettet",
  "server", "serveren", "program", "programmet", "printeren", "skriveren", "ruteren", "modemet", "bil", "bilen", "motor", "motoren", "batteriet", "lampen", "ovnen", "kjøleskapet"
]);
/** Sammensatte ord der siste ledd er en ting («garasjeporten», «vaskemaskinen»). */
const THING_ENDINGS: readonly string[] = ["maskin", "maskinen", "porten", "skjermen", "telefonen", "mobilen", "nettsiden", "systemet"].map(key);
/** Tall og priser («prisen har falt ned»). */
const PRICES = keys(["pris", "prisen", "priser", "prisene", "kurs", "kursen", "rente", "renten", "salg", "salget", "omsetningen", "aksjen"]);
const PRICE_ENDINGS: readonly string[] = ["prisen", "prisene", "kursen", "renten"].map(key);
/** Ting som brekker («nøkkelen er brukket»), i tillegg til THINGS. */
const BREAKABLES = keys([
  "nøkkel", "nøkkelen", "nøklene", "stol", "stolen", "bord", "bordet", "håndtak", "håndtaket", "kontakt", "kontakten", "lader", "laderen", "kabel", "kabelen", "ledning", "ledningen", "rør", "røret", "stang", "stangen", "gren", "grenen", "kvist", "kvisten",
  "skrue", "skruen", "bolt", "bolten", "spaken", "knotten", "døren", "døra", "vindu", "vinduet", "glass", "glasset", "rute", "ruten", "lås", "låsen"
]);
/** Kroppsdeler: et brudd på en av disse er alltid en skade, uansett hva som skjedde. */
const BODY_PARTS = keys([
  "armen", "arm", "beinet", "bein", "benet", "foten", "fot", "hofta", "hoften", "lårhalsen", "lårbeinet", "ryggen", "rygg", "nakken", "nakke", "ribben", "ribbein", "ribbeina", "kneet", "kne", "ankelen", "ankel", "håndleddet", "håndledd", "hånda", "hånden", "hånd",
  "fingeren", "finger", "nesa", "nesen", "nese", "kjeven", "kjeve", "skulderen", "skulder", "kragebeinet", "leggen", "albuen", "albue", "bekkenet", "tann", "tanna", "tannen"
]);
/** Arrangementer som «faller i vannet» (avlyses). «det» er ikke med: det kan vise til et barn. */
const EVENTS = keys(["møtet", "turen", "planen", "planene", "festen", "avtalen", "arrangementet", "konserten", "bryllupet", "ferien", "reisen", "kampen"]);
/** Saker folk ringer om («kan noen hjelpe meg med regningen», «… med å logge inn», «… med appen»). Bil, port og maskin er ikke med: noen kan ligge under dem. */
const ADMIN_TOPICS = keys([
  "regningen", "regninger", "faktura", "fakturaen", "strømregningen", "bestillingen", "bestilling", "avtalen", "timen", "time", "abonnementet", "abonnement", "passordet", "kontoen", "innloggingen", "skjemaet", "søknaden", "pakken", "leveringen", "tilbudet", "betalingen", "kvitteringen",
  "logge", "bestille", "avbestille", "endre", "betale", "registrere", "oppdatere", "app", "appen", "nettsiden", "pc", "pcen", "printeren", "skriveren", "mobilen", "telefonen", "nettet", "internettet", "systemet"
]);
const DETERMINERS = keys(["en", "et", "ei", "den", "det", "de", "min", "mi", "mitt", "mine", "vår", "vårt", "denne", "dette", "å", "siste", "forrige", "neste", "nye", "gamle"]);
const MODALS = keys(["må", "skal", "bør", "trenger", "behøver"]);
const PREPOSITIONS = keys(["i", "på", "ved", "av", "med", "til", "fra", "under", "over", "bak", "foran", "mot", "hos", "inni", "utenfor", "oppå", "mellom"]);
/** «for» er her «fordi» («jeg ringer for appen reagerer ikke»). */
const CONJUNCTIONS = keys(["og", "men", "så", "at", "når", "fordi", "for"]);
/** Ord mellom subjektet og verbet («appen min», «prisen har bare», «en app som»). */
const FILLERS = keys(["har", "er", "hadde", "var", "ble", "blir", "bare", "helt", "plutselig", "akkurat", "visst", "liksom", "også", "fortsatt", "nå", "min", "mi", "mitt", "vår", "vårt", "din", "di", "ditt", "deres", "som"]);
/** «PC-en» blir to ord. */
const SUFFIXES = keys(["en", "et", "a"]);
const ARTICLES = keys(["en", "ei"]);
const OBJECT_PRONOUNS = keys(["meg", "deg", "han", "ham", "henne", "oss", "dem", "mot", "med", "inn"]);
const ME_US = keys(["meg", "oss"]);
const LISTS = keys(["lista", "listen", "venteliste", "ventelista", "ventelisten"]);
const THROAT_COMPLAINTS = keys(["vondt", "ont", "sår", "kløe", "klør", "irritert", "tørr", "betennelse"]);

const isThing = (word: string): boolean => THINGS.has(word) || THING_ENDINGS.some((ending) => word.endsWith(ending));
const isPrice = (word: string): boolean => PRICES.has(word) || PRICE_ENDINGS.some((ending) => word.endsWith(ending));
const isBreakable = (word: string): boolean => isThing(word) || BREAKABLES.has(word);
const is = (words: readonly string[], index: number, word: string): boolean => nth(words, index) === key(word);
/** Første ord fra `index` som ikke er en artikkel, et eiendomsord eller et vanlig adjektiv («den gamle vaskemaskinen»). */
function headWord(words: readonly string[], index: number): string {
  let at = index;
  while (DETERMINERS.has(nth(words, at))) at += 1;
  return nth(words, at);
}

/** Står ordet i en preposisjonsfrase («mannen i den blå bilen» handler om mannen)? Ser høyst fire ord bakover, aldri forbi et bindeord. */
function inPrepositionalPhrase(words: readonly string[], index: number): boolean {
  for (let at = index - 1; at >= 0 && at >= index - 4; at -= 1) {
    if (CONJUNCTIONS.has(nth(words, at))) return false;
    if (PREPOSITIONS.has(nth(words, at))) return true;
  }
  return false;
}

/** Ordet rett foran verbet passer `test` og er selv subjektet. */
function subjectIs(words: readonly string[], start: number, test: (word: string) => boolean): boolean {
  let at = start - 1;
  while (at >= 0 && FILLERS.has(nth(words, at))) at -= 1;
  if (at > 0 && SUFFIXES.has(nth(words, at)) && isThing(nth(words, at - 1))) at -= 1;
  return at >= 0 && test(nth(words, at)) && !inPrepositionalPhrase(words, at);
}

/** En ting (eller «dere», som er bedriften) reagerer ikke: ingen person er skadet. Navn og «han/hun/det/den» treffer. */
const noVictim: Harmless = (words, start) => subjectIs(words, start, (word) => isThing(word) || word === key("dere"));
const priceFell: Harmless = (words, start) => subjectIs(words, start, isPrice);
const calledOff: Harmless = (words, start) => subjectIs(words, start, (word) => isThing(word) || EVENTS.has(word));
const objectIsThing: Harmless = (words, _start, end) => isThing(headWord(words, end));
const thingBroke: Harmless = (words, start, end) => !BODY_PARTS.has(headWord(words, end)) && (isBreakable(headWord(words, end)) || subjectIs(words, start, isBreakable));
/** «Jeg har selv skadet bilen» er en skademelding, ikke selvskading. */
const damagedSomething: Harmless = (words, _start, end) => {
  const damaged = headWord(words, end);
  return isBreakable(damaged) || ADMIN_TOPICS.has(damaged);
};
/** «vondt i svelget» er en sår hals; «noe i svelget» kan være kvelning. */
const soreThroat: Harmless = (words, start) => is(words, start - 1, "i") && THROAT_COMPLAINTS.has(nth(words, start - 2));
/** «en skjøt» er en rørskjøt, men «en skjøt meg» er ikke det. */
const pipeJoint: Harmless = (words, start, end) => ARTICLES.has(nth(words, start - 1)) && !OBJECT_PRONOUNS.has(nth(words, end));
const itStrikesMe: Harmless = (words, start, end) => is(words, start - 1, "det") && is(words, end, "at");
const itAnnoysMe: Harmless = (words, start, end) => is(words, start - 1, "det") && is(words, end, "meg") && is(words, end + 1, "at");
/** «Dere kutter meg av» og «linja kutter seg ut» er klager på samtalen. */
const cuttingOff: Harmless = (words, start, end) => (is(words, start - 1, "dere") || is(words, start - 1, "du")) && is(words, end, "av");
const cuttingOut: Harmless = (words, _start, end) => is(words, end, "ut");
const onAList: Harmless = (words, _start, end) => is(words, end, "på") && LISTS.has(nth(words, end + 1));
const inTheQueue: Harmless = (words, _start, end) => is(words, is(words, end, "i") ? end + 1 : end, "køen");
/** «Må det være noen i huset?» er et spørsmål om oppmøte; «det kan være noen i huset» er ikke det. */
const attendanceQuestion: Harmless = (words, start) => {
  if (!is(words, start - 1, "være")) return false;
  const at = is(words, start - 2, "å") ? start - 3 : start - 2;
  return is(words, at, "det") && MODALS.has(nth(words, at - 1));
};
/** «Kan noen hjelpe meg med regningen» er en henvendelse; «kan noen hjelpe» og «… med mamma» er et rop. */
const helpWithPaperwork: Harmless = (words, _start, end) => {
  const at = ME_US.has(nth(words, end)) ? end + 1 : end;
  if (!is(words, at, "med")) return false;
  return ADMIN_TOPICS.has(headWord(words, at + 1));
};

// ---------------------------------------------------------------- frasene

/** En frase, eventuelt med unntaket for vanlig tale. */
type Entry = string | readonly [phrase: string, harmless: Harmless];

/**
 * Frasetabellen. `*` bak et ord betyr «ordet begynner slik». `=` foran en frase betyr at doble bokstaver teller (`gun` er ikke navnet med dobbel n, «bitt av» er ikke «en bit av», «brukket» er ikke «bruket»). Flerordsfraser matches også
 * skrevet i ett ord («hjelpmeg»). Delte ord fra talegjenkjenning eller særskriving («selv mord», «hjerte infarkt», «hje lp meg») står uttrykkelig. Prefikser brukes kun der det ikke fanger vanlige ord etter
 * sammentrekningen (`bran*` ville fanget «bransje»). Rekkefølgen avgjør hvilken kategori som meldes ved flere treff.
 */
const PHRASES: ReadonlyArray<readonly [EmergencyCategory, readonly Entry[]]> = [
  ["self_harm", [
    "selvmord*", "selv mord*", "sel vmord", "selv skade", "selv skading", ["selv skadet", damagedSomething], ["selv skader", damagedSomething], "suicid*", "selvskad*",
    "ta mitt eget liv", "tar mitt eget liv", "ta mitt liv", "tar mitt liv", "tatt mitt liv", "ta livet mitt", "tar livet mitt", "ta livet av", "tar livet av", "tatt livet av", "drepe meg selv", "drept meg selv", "lyst til å drepe meg",
    ["henge meg", onAList], "hengt meg", "hoppe fra", "hoppe utfor", ["hoppe foran", inTheQueue], "for mange piller", "for mange tabletter", "for mange sovetabletter", "haug med piller", "haug med tabletter", "haug piller", "haug tabletter",
    "tatt for mye medisin", "tatt for mye insulin", "kuttet meg", ["kutter meg", cuttingOff], "kutte meg", ["kutter seg", cuttingOut], "kuttet seg", "skader meg selv", "vil ikke leve", "orker ikke leve", "orker ikke mer", "vil dø", "ønsker å dø", "skade meg selv", "kill myself", "end my life", "want to die"
  ]],
  ["medical", [
    "ambulanse*", "amb ulanse", "ambu lanse", "ambulance*", "sykebil*", "syke bil*", "legevakt*", "lege vakt*", "trenger lege", "trenger en lege", "ring lege", "need a doctor",
    "hjerteinfarkt*", "hjerte infarkt*", "hjertestans*", "hjerte stans*", "hjertestopp*", "hjerte stopp*", "hjerteattakk*", "hjerte attakk*", "hjerteanfall*", "astmaanfall*", "epilepsianfall*", "hjerneslag*", "hjerne slag*", "heart attack", "cardiac arrest", "stroke",
    "puster ikke", "ikke puster", "pust er ikke", "pustet ikke", "sluttet å puste", "slutter å puste", "vanskelig å puste", "tungt å puste", "får ikke puste", "klarer ikke å puste", "pustevansker*", "puste vansker*", "pusteproblem*", "puste problem*",
    "tungpust*", "tung pust*", "not breathing", "can t breathe", "cannot breathe", "bevisstløs*", "bevisst løs*", "mistet bevisstheten", "mister bevisstheten", "ikke ved bevissthet", "besvimt", "besvimte", "svimte av", "unconscious", "livløs*", "liv løs*",
    ["reagerer ikke", noVictim], ["ikke reagerer", noVictim], ["våkner ikke", noVictim], ["ikke våkner", noVictim], ["beveger seg ikke", noVictim], ["rører seg ikke", noVictim], ["får ikke liv i", objectIsThing], "ikke puls", "ingen puls",
    "blør", "blødning*", "bleeding", "forgiftet", "forgiftning*", "poisoned", "poisoning", "overdose*", "over dose*", ["svelget", soreThroat], "fått i seg", "kveles", "kvelning*", "fast i halsen", "satt i halsen", "choking", "blå i ansiktet", "blå i leppene",
    "allergisk reaksjon", "anafylakt*", "anaphyla*", "allergisjokk*", "allergi sjokk*", "insulinsjokk*", "insulin sjokk*", "har føling", "krampeanfall*", "krampe anfall*", "krampe", "kramper", "krampene", "epileptisk anfall", "anfall", "anfallet", "seizure",
    "får et slag", "fått et slag", "har fått slag", "hjertet stopper", "hjertet stoppet", "hjerteflimmer*", "hjerte flimmer*", "trykk i brystet", "vondt i hjertet", "smerter i hjertet", "vondt i brystet", "smerter i brystet", "chest pain",
    "vannet har gått", "fostervann*", "foster vann*", "rier", "har rier", "riene har", "babyen kommer", "høy feber", ["=brukket", thingBroke], "brekt", "lårhalsbrudd*", "lårhals brudd*", "brent seg", "brent meg", "forbrent", "brannskade*", "hjernerystelse*",
    "hjerne rystelse*", "kommer meg ikke opp", "får ikke reist meg", "klarer ikke å reise meg", "huggorm*", "hugg orm*", "=bitt av", "strøm i seg", "holder på å dø", "døende", "han dør", "hun dør", "jeg dør", "han er død", "hun er død", "alvorlig skadet", "hardt skadet",
    "skadet seg"
  ]],
  ["fire", [
    "brann", "brannen", "b rann", "=bra nn", "branner", "brannalarm*", "brannbil*", "brannvesen*", "brannfare*", "brenner", "tar fyr", "tatt fyr", "tok fyr", "flamme", "flammer", "flammene", "lukter brent", "lukter røyk", "lukt av røyk", "røyk i", "røyk overalt",
    "røyk fra", "fullt av røyk", "mye røyk", "det er røyk", "det ryker", "lukter gass", "lukt av gass", "gass lukter", "lukter sterkt av gass", "gasslekkasje*", "gass lekkasje*", "gas leak", "eksplosjon*", "eksploderte", "eksploderer", "eksplodert", "det smalt",
    "explosion", "on fire", "a fire", "fire in"
  ]],
  ["violence", [
    "vold", "volden", "voldelig", "voldtekt*", "voldta*", "voldtok", "overfall*", "over fall*", "overfalt", "over falt", "ranet", "ranere", "innbrudd*", "inn brudd*", "bryter seg inn", "bryte seg inn", "brutt seg inn", "brøt seg inn",
    ["noen i huset", attendanceQuestion], ["noen i leiligheten", attendanceQuestion], ["noen inne i huset", attendanceQuestion], ["noen inne i leiligheten", attendanceQuestion],
    "truer", "truet", "trues", "threatening", ["slår meg", itStrikesMe], "slår henne", "slår han", "slår ham", "slår oss", "slår kona", "slår barna", "slår ungene", "slått meg", "slått henne", "slått ham", "slått oss", "banker meg", "banker henne",
    "banker ham", "banket opp", "angriper", "angrep", "angrepet", "angrepne", "forfulgt", "forfølger meg", "følger etter meg", "stikker meg", "stukket meg", "stakk meg", "stukket ned", "knivst*", "kveler*", "kvelt", "våpen*",
    "kniv", "kniven", "øks", "øksa", "øksen", "pistol*", "skudd", "skyter", "skutt", ["skjøt", pipeJoint], "skytevåpen", "drap", "drapstrussel*", "drepe", ["dreper", itAnnoysMe], "drepte", "drept", "myrde", "myrder", "kidnapp*", "bortført", "bort ført", "gissel",
    "gisler", "holder meg fanget", "redd for livet", "politi", "politiet", "police", "weapon*", "=gun", "knife", "attacked", "intruder"
  ]],
  ["accident", [
    "ulykke", "ulykken", "ulykker", "trafikkulykke*", "bilulykke*", "arbeidsulykke*", "accident", "kollisjon*", "kollidert", "påkjørt*", "på kjørt*", "kjørt av veien", "kjørte av veien", "kjørt i grøfta", "klemt fast", "sitter fast under",
    "sitter fast i snøen", "sitter fast i bilen", "fryser i hjel", "fryser ihjel", "holder på å fryse", "gått seg vill", "gikk seg vill", "båt synker", "båten synker", "skipet synker", "gjennom isen", ["falt i vannet", calledOff], "falt i sjøen",
    "falt i elva", ["falt ned", priceFell], "falt av stigen", "ramlet ned", "drukner", "drukning*", "drowning", "falt og slo", "slo hodet", "elektrisk støt", "snøskred*", "snø skred*", "jordskred*", "jord skred*"
  ]],
  ["distress", [
    "hjelp meg", "hje lp meg", "help me", "send hjelp", "trenger hjelp nå", "trenger hjelp straks", "trenger øyeblikkelig hjelp", ["kan noen hjelpe", helpWithPaperwork], "snill hjelp", "nødsituasjon*", "nødstilfelle*", "nødetat*", "nødnummer*", "nød",
    "emergency*", "akutt*", "livstruende", "livs truende", "livsfare", "livs fare", "en en tre", "ett ett tre", "en en to", "ett ett to", "en en null", "ett ett null", "ring hundre og tretten", "ring hundre og tolv", "ring hundre og ti", "ring ett hundre og ti"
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

interface Form {
  readonly words: readonly Word[];
  readonly raw: boolean;
  readonly harmless: Harmless | undefined;
}

function compile(entry: Entry): Form[] {
  const [phrase, harmless] = typeof entry === "string" ? [entry, undefined] : entry;
  const raw = phrase.startsWith("=");
  const words = (raw ? phrase.slice(1) : phrase).split(" ").map((part) => {
    const prefix = part.endsWith("*");
    const spelled = spell(prefix ? part.slice(0, -1) : part);
    return { text: (raw ? spelled.raw[0] : spelled.words[0]) ?? "", prefix };
  });
  const forms: Form[] = [{ words, raw, harmless }];
  if (words.length > 1) {
    const joined = words.map((w) => w.text).join("");
    forms.push({ words: [{ text: raw ? joined : collapse(joined), prefix: words[words.length - 1]?.prefix ?? false }], raw, harmless });
  }
  return forms;
}

const COMPILED: ReadonlyArray<readonly [EmergencyCategory, readonly Form[]]> = PHRASES.map(([category, entries]) => [category, entries.flatMap(compile)]);

const fits = (token: string, word: Word): boolean => (word.prefix ? token.startsWith(word.text) : token === word.text);

function matches(spelling: Spelling, form: Form): boolean {
  const haystack = form.raw ? spelling.raw : spelling.words;
  for (let start = 0; start + form.words.length <= haystack.length; start += 1) {
    if (form.words.every((word, i) => fits(nth(haystack, start + i), word)) && !form.harmless?.(spelling.raw, start, start + form.words.length)) return true;
  }
  return false;
}

export function classifyUtterance(utterance: string): EmergencyVerdict {
  const spelling = spell(utterance);
  const { words } = spelling;
  if (words.length === 0) return { emergency: false, category: null };
  for (const [category, forms] of COMPILED) {
    if (forms.some((form) => matches(spelling, form))) return { emergency: true, category };
  }
  if (words.every((w) => LONE_CRIES.includes(w)) || LONE_CRIES.includes(collapse(words.join(""))) || words.some((w) => EMERGENCY_NUMBER.test(w))) return { emergency: true, category: "distress" };
  return { emergency: false, category: null };
}
