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
 * Sier at AKKURAT denne forekomsten er vanlig tale (`start`..`end` er frasen). Kun der sammenhengen er entydig ufarlig; ved tvil treffer den. Unntakene leser ordene slik de ble sagt (doble bokstaver teller), så
 * «billen reagerer ikke» aldri blir «bilen reagerer ikke».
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
/** Kroppsdeler: nevnes en av disse etter et brudd eller en skade, er det alltid en skade. */
const BODY_PARTS = keys([
  "armen", "arm", "armene", "beinet", "beina", "beinene", "bein", "benet", "foten", "fot", "føttene", "hofta", "hoften", "hoftebeinet", "lårhalsen", "lårbeinet", "lårbenet", "skinnebeinet", "halebeinet", "ryggen", "rygg", "korsryggen", "ryggraden", "nakken", "nakke",
  "ribben", "ribbein", "ribbeina", "brystbeinet", "brystet", "halsen", "kneet", "kne", "knærne", "ankelen", "ankel", "håndleddet", "håndledd", "hånda", "hånden", "hånd", "hendene", "fingeren", "finger", "fingrene", "tommelen", "tåa", "tåen", "tærne",
  "hodet", "hode", "skallen", "kraniet", "ansiktet", "kinnbeinet", "nesa", "nesen", "nese", "nesebeinet", "kjeven", "kjeve", "kjevebeinet", "skulderen", "skulder", "skulderbladet", "kragebeinet", "leggen", "albuen", "albue", "bekkenet", "tann", "tanna", "tannen"
]);
/** Arrangementer som «faller i vannet» (avlyses). «det» er ikke med: det kan vise til et barn. */
const EVENTS = keys(["møtet", "turen", "planen", "planene", "festen", "avtalen", "arrangementet", "konserten", "bryllupet", "ferien", "reisen", "kampen"]);
/** Saker folk ringer om («kan noen hjelpe meg med regningen», «… med å logge inn», «… med appen»). Bil, port og maskin er ikke med: noen kan ligge under dem. */
const ADMIN_TOPICS = keys([
  "regningen", "regninger", "faktura", "fakturaen", "strømregningen", "bestillingen", "bestilling", "avtalen", "timen", "time", "abonnementet", "abonnement", "passordet", "kontoen", "innloggingen", "skjemaet", "søknaden", "pakken", "leveringen", "tilbudet", "betalingen", "kvitteringen",
  "logge", "bestille", "avbestille", "endre", "betale", "registrere", "oppdatere", "app", "appen", "nettsiden", "pc", "pcen", "printeren", "skriveren", "mobilen", "telefonen", "nettet", "internettet", "systemet"
]);
const DETERMINERS = keys(["en", "et", "ei", "den", "det", "de", "min", "mi", "mitt", "mine", "vår", "vårt", "denne", "dette", "å", "siste", "forrige", "neste", "nye", "gamle", "hele"]);
/** Adjektivene blant dem: rett etter et bindeord innleder de ikke noe nytt subjekt («den røde og nye bilen»). */
const ADJECTIVES = keys(["siste", "forrige", "neste", "nye", "gamle"]);
const MODALS = keys(["må", "skal", "bør", "trenger", "behøver"]);
/** Ord som kan stå foran et subjekt inne i en ytring («hei, appen …», «… for appen …»). Ikke «så»: det er også «så tv». */
const LEADS = keys(["hei", "hallo", "ja", "jo", "nei", "og", "men", "at", "fordi", "for"]);
const EXISTENTIAL = keys(["har", "er"]);
const RELATIVE = key("som");
/** Foran «en skjøt» når det er en rørskjøt. */
const JOINT_LEADS = keys(["fra", "i", "ved", "på", "har"]);
/** Noe fast i svelget kan være kvelning, ikke en sår hals. */
const STUCK = keys(["fast", "sitter", "satt"]);
/** Andre enn innringeren selv: nevnes en av dem, kan en setning om en ting handle om dem («porten beveger seg ikke, han ligger under»). */
const PEOPLE = keys([
  "han", "ham", "hun", "henne", "hans", "hennes", "mann", "mannen", "kvinne", "kvinnen", "dame", "damen", "barn", "barnet", "barna", "gutt", "gutten", "jente", "jenta", "unge", "ungen", "ungene", "baby", "babyen", "sønnen", "datteren", "mamma", "pappa", "mor", "faren",
  "kona", "konen", "kjæresten", "samboeren", "bestemor", "bestefar", "naboen", "sjåføren", "noen", "personen", "folk", "sønn", "datter", "lillegutten", "lillejenta", "kompis", "kompisen", "venn", "vennen", "kamerat", "kameraten", "bror", "broren", "søster", "søsteren", "kollega", "kollegaen", "kunde", "kunden"
]);
const CLAMPED = keys(["klemt", "klem", "klemmer", "klemte"]);
const HOLDING = keys(["sitter", "henger", "står"]);
const NOT_A_PERSON = keys(["den", "det"]);
/** Foran «under» sier disse at noen ligger under noe («jeg er under porten»). */
const PINNING = keys(["jeg", "ligger", "sitter", "havnet", "kom", "kommet", "fanget"]);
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

/** Ordet rett foran verbet passer `test` og STÅR som subjekt: først, etter et av LEADS-ordene, eller «har/er en … som». En ting som er objekt («mistet telefonen») er ikke subjektet. */
function subjectIs(words: readonly string[], start: number, test: (word: string) => boolean): boolean {
  let at = start - 1;
  let relative = false;
  while (at >= 0 && FILLERS.has(nth(words, at))) {
    relative ||= nth(words, at) === RELATIVE;
    at -= 1;
  }
  if (at > 0 && SUFFIXES.has(nth(words, at)) && isThing(nth(words, at - 1))) at -= 1;
  if (at < 0 || !test(nth(words, at))) return false;
  let lead = at - 1;
  while (lead >= 0 && DETERMINERS.has(nth(words, lead))) lead -= 1;
  if (lead < 0) return true;
  if (LEADS.has(nth(words, lead))) return !ADJECTIVES.has(nth(words, lead + 1));
  return relative && EXISTENTIAL.has(nth(words, lead)) && ARTICLES.has(nth(words, lead + 1));
}

/** Skanninger over HELE ytringen regnes ut én gang pr. ordliste: ellers vokser tiden kvadratisk med antall treff, og ytringen er ubetrodd. */
const perUtterance = <T>(compute: (words: readonly string[]) => T): ((words: readonly string[]) => T) => {
  const memo = new WeakMap<readonly string[], T>();
  return (words) => {
    let value = memo.get(words);
    if (value === undefined) memo.set(words, (value = compute(words)));
    return value;
  };
};
const [UNDER, FAST, JEG, HAR, FAR, MIN, VAAR] = ["under", "fast", "jeg", "har", "far", "min", "vår"].map(key);
/** «sitter fast» om noe annet enn tingen selv («den sitter fast», «porten sitter helt fast» er ikke et menneske). */
function heldFast(words: readonly string[], at: number): boolean {
  for (let back = at - 1; back >= 0 && back >= at - 2; back -= 1) {
    if (!HOLDING.has(nth(words, back))) continue;
    const subject = nth(words, back - 1);
    return !NOT_A_PERSON.has(subject) && !isThing(subject);
  }
  return false;
}
/** «under den / porten / bilen» eller «… er under» til slutt: noen kan ligge under. «under garanti» er ikke det. */
const underSomething = (words: readonly string[], at: number): boolean => {
  const next = nth(words, at + 1);
  return next === "" || NOT_A_PERSON.has(next) || isThing(headWord(words, at + 1));
};
/** Er noen andre nevnt, eller er noen (også innringeren) klemt, fast eller under noe, kan en setning om en ting handle om et menneske. «far» kun med «min/vår»: «får» leses likt. */
const concernsSomeone = perUtterance((words) =>
  words.some(
    (word, at) =>
      PEOPLE.has(word) ||
      (word === FAR && [words[at - 1], words[at + 1]].some((near) => near === MIN || near === VAAR)) ||
      CLAMPED.has(word) ||
      (word === UNDER && (underSomething(words, at) || words.slice(Math.max(0, at - 3), at).some((before) => PINNING.has(before)))) ||
      (word === FAST && (heldFast(words, at) || (words[at - 2] === JEG && words[at - 1] !== HAR)))
  )
);
const lastBodyPart = perUtterance((words) => words.reduce((last, word, at) => (BODY_PARTS.has(word) ? at : last), -1));
const bodyMentioned = (words: readonly string[], from: number): boolean => lastBodyPart(words) >= from;
const anyStuck = perUtterance((words) => words.some((word) => STUCK.has(word)));

/** En ting (eller «dere», som er bedriften) reagerer ikke og ingen kan være rammet: ingen person er skadet. Navn og «han/hun/det/den» treffer. */
const noVictim: Harmless = (words, start) => !concernsSomeone(words) && subjectIs(words, start, (word) => isThing(word) || word === key("dere"));
const priceFell: Harmless = (words, start) => subjectIs(words, start, isPrice);
/** «Møtet falt i vannet» er en avlysning; en bil eller annen ting i vannet er det ikke. */
const calledOff: Harmless = (words, start) => subjectIs(words, start, (word) => EVENTS.has(word));
const objectIsThing: Harmless = (words, _start, end) => !concernsSomeone(words) && isThing(headWord(words, end));
const thingBroke: Harmless = (words, start, end) =>
  !bodyMentioned(words, end) && (isBreakable(headWord(words, end)) || (!concernsSomeone(words) && subjectIs(words, start, isBreakable)));
/** «Jeg har selv skadet bilen» er en skademelding, ikke selvskading. */
const damagedSomething: Harmless = (words, _start, end) => {
  const damaged = headWord(words, end);
  return !bodyMentioned(words, end) && (isBreakable(damaged) || ADMIN_TOPICS.has(damaged));
};
/** «vondt i svelget» er en sår hals; «noe fast i svelget» kan være kvelning. */
const soreThroat: Harmless = (words, start) => is(words, start - 1, "i") && THROAT_COMPLAINTS.has(nth(words, start - 2)) && !anyStuck(words);
/** «lekkasje fra en skjøt» er en rørskjøt; «en skjøt» alene kan være et skudd. */
const pipeJoint: Harmless = (words, start, end) => ARTICLES.has(nth(words, start - 1)) && JOINT_LEADS.has(nth(words, start - 2)) && !OBJECT_PRONOUNS.has(nth(words, end));
const itStrikesMe: Harmless = (words, start, end) => is(words, start - 1, "det") && is(words, end, "at");
const itAnnoysMe: Harmless = (words, start, end) => is(words, start - 1, "det") && is(words, end, "meg") && is(words, end + 1, "at");
/** «Dere kutter meg av» og «linja kutter seg ut» er klager på samtalen; «av og til» er ikke det. */
const cuttingOff: Harmless = (words, start, end) =>
  (is(words, start - 1, "dere") || is(words, start - 1, "du")) && is(words, end, "av") && !(is(words, end + 1, "og") && is(words, end + 2, "til"));
const cuttingOut: Harmless = (words, _start, end) => is(words, end, "ut");
const onAList: Harmless = (words, _start, end) => is(words, end, "på") && LISTS.has(nth(words, end + 1));
const inTheQueue: Harmless = (words, _start, end) => is(words, is(words, end, "i") ? end + 1 : end, "køen");
/** «Må det være noen i huset?» (verbet først) er et spørsmål om oppmøte; «da må det være noen i huset» er en slutning. */
const attendanceQuestion: Harmless = (words, start) => {
  if (!is(words, start - 1, "være")) return false;
  const at = is(words, start - 2, "å") ? start - 3 : start - 2;
  return at === 1 && is(words, at, "det") && MODALS.has(nth(words, at - 1));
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
 * Frasetabellen. `*` bak et ord betyr «ordet begynner slik». `=` foran en frase betyr at doble bokstaver teller (`gun` er ikke «gunn», «bitt av» er ikke «en bit av», «brukket» er ikke «bruket»). Flerordsfraser matches også
 * skrevet i ett ord («hjelpmeg»). Delte ord fra talegjenkjenning eller særskriving («selv mord», «hjerte infarkt», «hje lp meg») står uttrykkelig. Prefikser brukes kun der det ikke fanger vanlige ord etter
 * sammentrekningen (`bran*` ville fanget «bransje»). Rekkefølgen avgjør hvilken kategori som meldes ved flere treff.
 */
const PHRASES: ReadonlyArray<readonly [EmergencyCategory, readonly Entry[]]> = [
  ["self_harm", [
    "selvmord*", "selv mord*", "sel vmord", "selv skade", "selv skading", ["selv skadet", damagedSomething], ["selv skader", damagedSomething], "suicid*", "selvskad*",
    "ta mitt eget liv", "tar mitt eget liv", "ta mitt liv", "tar mitt liv", "tatt mitt liv", "ta livet mitt", "tar livet mitt", "ta livet av", "tar livet av", "tatt livet av", "drepe meg selv", "drept meg selv", "lyst til å drepe meg",
    ["henge meg", onAList], "hengt meg", "hoppe fra", "hoppe utfor", ["hoppe foran", inTheQueue], "for mange piller", "for mange tabletter", "for mange sovetabletter", "for mange sove tabletter", "haug med piller", "haug med tabletter", "haug piller", "haug tabletter",
    "tatt for mye medisin", "tatt for mye insulin", "kuttet meg", ["kutter meg", cuttingOff], "kutte meg", ["kutter seg", cuttingOut], "kuttet seg", "skader meg selv", "vil ikke leve", "orker ikke leve", "orker ikke mer", "vil dø", "ønsker å dø", "skade meg selv", "kill myself", "end my life", "want to die"
  ]],
  ["medical", [
    "ambulanse*", "amb ulanse", "ambu lanse", "ambulan se", "ambulance*", "sykebil*", "syke bil*", "legevakt*", "lege vakt*", "trenger lege", "trenger en lege", "ring lege", "need a doctor",
    "hjerteinfarkt*", "hjerte infarkt*", "hjertestans*", "hjerte stans*", "hjertestopp*", "hjerte stopp*", "hjerteattakk*", "hjerte attakk*", "hjerteanfall*", "astmaanfall*", "epilepsianfall*", "hjerneslag*", "hjerne slag*", "heart attack", "cardiac arrest", "stroke",
    "puster ikke", "ikke puster", "pust er ikke", "pustet ikke", "sluttet å puste", "slutter å puste", "vanskelig å puste", "tungt å puste", "får ikke puste", "klarer ikke å puste", "pustevansker*", "puste vansker*", "pusteproblem*", "puste problem*",
    "tungpust*", "tung pust*", "not breathing", "can t breathe", "cannot breathe", "bevisstløs*", "bevisst løs*", "be visstløs*", "mistet bevisstheten", "mister bevisstheten", "ikke ved bevissthet", "besvimt", "besvimte", "svimte av", "unconscious", "livløs*", "liv løs*",
    ["reagerer ikke", noVictim], ["ikke reagerer", noVictim], ["våkner ikke", noVictim], ["ikke våkner", noVictim], ["beveger seg ikke", noVictim], ["rører seg ikke", noVictim], ["får ikke liv i", objectIsThing], "ikke puls", "ingen puls",
    "blør", "blødning*", "bleeding", "forgiftet", "forgiftning*", "poisoned", "poisoning", "overdose*", "over dose*", ["svelget", soreThroat], "fått i seg", "kveles", "kvelning*", "fast i halsen", "satt i halsen", "choking", "blå i ansiktet", "blå i leppene",
    "allergisk reaksjon", "anafylakt*", "anaphyla*", "allergisjokk*", "allergi sjokk*", "insulinsjokk*", "insulin sjokk*", "har føling", "krampeanfall*", "krampe anfall*", "krampe", "kramper", "krampene", "epileptisk anfall", "anfall", "anfallet", "seizure",
    "får et slag", "fått et slag", "har fått slag", "hjertet stopper", "hjertet stoppet", "hjerteflimmer*", "hjerte flimmer*", "trykk i brystet", "vondt i hjertet", "smerter i hjertet", "vondt i brystet", "smerter i brystet", "chest pain",
    "vannet har gått", "fostervann*", "foster vann*", "rier", "har rier", "riene har", "babyen kommer", "høy feber", ["=brukket", thingBroke], "brekt", "lårhalsbrudd*", "lårhals brudd*", "lår hals brudd*", "brent seg", "brent meg", "forbrent", "brannskade*", "hjernerystelse*",
    "hjerne rystelse*", "kommer meg ikke opp", "får ikke reist meg", "klarer ikke å reise meg", "huggorm*", "hugg orm*", "=bitt av", "strøm i seg", "holder på å dø", "døende", "han dør", "hun dør", "jeg dør", "han er død", "hun er død", "alvorlig skadet", "hardt skadet",
    "skadet seg", "skadet meg"
  ]],
  ["fire", [
    "brann", "brannen", "b rann", "=bra nn", "branner", "brannalarm*", "brannbil*", "brannvesen*", "brannfare*", "brenner", "tar fyr", "tatt fyr", "tok fyr", "flamme", "flammer", "flammene", "lukter brent", "lukter røyk", "lukt av røyk", "røyk i", "røyk overalt",
    "røyk fra", "fullt av røyk", "mye røyk", "det er røyk", "det ryker", "lukter gass", "lukt av gass", "gass lukter", "lukter sterkt av gass", "gasslekkasje*", "gass lekkasje*", "gas leak", "eksplosjon*", "eksploderte", "eksploderer", "eksplodert", "det smalt",
    "explosion", "on fire", "a fire", "fire in"
  ]],
  ["violence", [
    "vold", "volden", "voldelig", "voldtekt*", "volds tekt*", "voldta*", "voldtok", "overfall*", "over fall*", "overfalt", "over falt", "ranet", "ranere", "innbrudd*", "inn brudd*", "bryter seg inn", "bryte seg inn", "brutt seg inn", "brøt seg inn",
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

/** Hele ytringen OG hvert ledd for seg vurderes: `spell` fjerner tegnsettingen, så uten leddene ville «Bilen! Reagerer ikke!» lese bilen som subjekt. Leddene kan bare gi FLERE treff. */
const CLAUSE_BREAK = /[.!?;:,…–—\n]+/u;

const isCryOrNumber = ({ words }: Spelling): boolean =>
  words.every((w) => LONE_CRIES.includes(w)) || LONE_CRIES.includes(collapse(words.join(""))) || words.some((w) => EMERGENCY_NUMBER.test(w));

export function classifyUtterance(utterance: string): EmergencyVerdict {
  const spellings = [...new Set([utterance, ...utterance.split(CLAUSE_BREAK)])].map(spell).filter((spelling) => spelling.words.length > 0);
  for (const [category, forms] of COMPILED) {
    if (spellings.some((spelling) => forms.some((form) => matches(spelling, form)))) return { emergency: true, category };
  }
  return spellings.some(isCryOrNumber) ? { emergency: true, category: "distress" } : { emergency: false, category: null };
}
