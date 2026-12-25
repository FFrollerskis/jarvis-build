/**
 * WP-SENS1 (personvern, D-378): helse- og gjeldsutsagn i hverdagsspråk (bokmål, nynorsk, engelsk). Rene ord- og frasemønstre; ingen modell, nettverk eller avhengighet.
 * Supplerer stikkordene i `content-sensitivity.ts` og kan kun HEVE nivået.
 *
 * LINEÆRT: hvert mønster som begynner med `*`, `+` eller `\d+` står bak en lookbehind mot samme tegnklasse, så det bare prøves fra starten av et ord eller tall. Uten den blir en lang sammenhengende
 * bokstav- eller tallrekke kvadratisk (testet i `test/q52-known-gaps.test.ts`). En lookbehind som ser etter et ord foran har begrenset lengde (`\s{1,3}`) og står etter det bokstavelige ordet den gjelder.
 *
 * Legemiddelnavnene (merkenavn og virkestoff, også beroligende og sovemidler) er IKKE kontrollert mot et legemiddelregister (`NOT VERIFIED`), og listen er ikke fullstendig.
 */

/** Ordstart/-slutt. `\b` i JavaScript kjenner ikke æøå som ordtegn, derfor lookbehind/lookahead. */
const B = "(?<![a-zæøå0-9])";
const E = "(?![a-zæøå])";

const rx = (source: string, flags = "i"): RegExp => new RegExp(source, flags);
const words = (list: readonly string[]): RegExp => rx(`${B}(?:${list.join("|")})${E}`);

// ---- Legemidler -----------------------------------------------------------------------------------------------------------------------------------------

const MEDICINE_NAMES: readonly string[] = [
  "ozempic", "wegovy", "rybelsus", "saxenda", "victoza", "mounjaro", "trulicity", "jardiance", "forxiga", "semaglutid", "liraglutid", "tirzepatid", "dulaglutid", "empagliflozin", "dapagliflozin",
  "novorapid", "lantus", "tresiba", "humalog", "levemir", "fiasp", "levaxin", "euthyrox", "levotyroksin", "levothyroxine",
  "sertralin", "zoloft", "escitalopram", "cipralex", "lexapro", "citalopram", "cipramil", "fluoksetin", "fluoxetine", "prozac", "fontex", "paroksetin", "seroxat", "venlafaksin", "venlafaxine", "efexor",
  "duloksetin", "duloxetine", "cymbalta", "mirtazapin", "remeron", "bupropion", "wellbutrin", "quetiapin", "quetiapine", "seroquel", "olanzapin", "olanzapine", "zyprexa", "aripiprazol", "abilify",
  "risperidon", "klozapin", "lamotrigin", "lamictal", "valproat", "karbamazepin", "levetiracetam",
  "metylfenidat", "methylphenidate", "ritalin", "concerta", "medikinet", "lisdeksamfetamin", "elvanse", "deksamfetamin", "dexamfetamin", "adderall", "atomoksetin", "strattera", "guanfacin", "intuniv",
  "zopiklon", "imovane", "zolpidem", "stilnoct", "melatonin", "diazepam", "valium", "stesolid", "oksazepam", "sobril", "alprazolam", "xanor", "xanax", "klonazepam", "rivotril",
  "tramadol", "nobligan", "kodein", "morfin", "metadon", "oksykodon", "oxycodone", "oxycontin", "oxynorm", "buprenorfin", "subutex", "suboxone", "gabapentin", "neurontin", "pregabalin", "lyrica",
  "warfarin", "marevan", "eliquis", "apiksaban", "xarelto", "rivaroksaban", "pradaxa", "atorvastatin", "lipitor", "simvastatin", "rosuvastatin", "crestor", "ramipril", "enalapril", "losartan",
  "candesartan", "amlodipin", "amlodipine", "metoprolol", "bisoprolol", "atenolol", "propranolol", "furosemid", "spironolakton", "nitroglyserin",
  "omeprazol", "omeprazole", "losec", "esomeprazol", "nexium", "pantoprazol", "pantoprazole", "lansoprazol", "afipran",
  "cetirizin", "cetirizine", "zyrtec", "loratadin", "loratadine", "aerius", "nasonex", "epipen", "ventolin", "ventoline", "salbutamol", "symbicort", "seretide", "bricanyl", "spiriva", "budesonid",
  "prednisolon", "prednisolone", "hydrokortison", "apocillin", "amoxicillin", "doksysyklin", "erytromycin", "ciprofloksacin",
  "paracet", "paracetamol", "ibux", "ibuprofen", "naproxen", "voltaren", "diklofenak", "paralgin", "pinex", "kodimagnyl",
  "viagra", "sildenafil", "cialis", "tadalafil", "imigran", "sumatriptan", "maxalt", "aimovig", "metotreksat", "methotrexate", "humira", "enbrel", "champix", "mysimba",
  // beroligende og sovemidler
  "apodorm", "mogadon", "vival", "alopam", "temesta", "lorazepam", "nitrazepam", "flunitrazepam", "rohypnol", "midazolam", "dormicum", "vallergan", "alimemazin", "hydroksyzin", "hydroxyzine", "atarax",
  "phenergan", "prometazin", "klorprotiksen", "truxal", "klometiazol", "heminevrin", "circadin", "ambien", "temazepam", "ativan", "klonopin", "clonazepam", "buspiron", "buspirone", "zopiclone"
];
/**
 * Endelser og sammensetninger («Ozempicpennen», «Concertaen»). BEVISST ingen fri `[a-zæøå]*`: «kodein» ville da truffet «kodeinnsjekk», «morfin» «morfing» og «lyrica» «lyrical».
 */
const MEDICINE_ENDING = "(?:-?(?:penn|sprøyte|sprøyta|kur|tablett|dose|resept|behandling)[a-zæøå]*|en|er|ene|s|et)?";
const MEDICINE = rx(`${B}(?:${MEDICINE_NAMES.join("|")})${MEDICINE_ENDING}${E}`);
/** Legemiddelklasser der sammensetninger alltid er legemidler. */
const MEDICINE_CLASSES = words([
  "[a-zæøå]*medisin[a-zæøå]*", "antibioti[a-z]*", "kortison[a-zæøå]*", "penicillin[a-zæøå]*", "smertestillende", "blodfortynnende", "p-(?:pille|sprøyte|stav|plaster)[a-zæøå]*", "sovepille[a-zæøå]*", "sovetablett[a-zæøå]*", "cellegift[a-zæøå]*", "antidepressants?",
  "cytostatik[a-zæøå]*", "cytostatic[a-z]*", "kjemo(?:en|kur[a-zæøå]*|behandling[a-zæøå]*)?", "sovemid(?:del|ler)[a-zæøå]*", "sedatives?", "tranquill?i[sz]ers?", "benzos?", "benzodiazepin[a-zæøå]*", "sleeping\\s+(?:pills?|tablets?)"
]);

// ---- Helseord (tilstander, behandlere, undersøkelser) ---------------------------------------------------------------------------------------------------

const CONDITION_WORDS = words([
  // nynorsk
  "sjukdom[a-zæøå]*", "sjukehus[a-zæøå]*", "sjuke?meld[a-zæøå]*", "sjukefråvær[a-zæøå]*", "sykefravær[a-zæøå]*", "lækjar[a-zæøå]*", "tannlækjar[a-zæøå]*",
  // behandlere og tjenester
  "legevakt[a-zæøå]*", "(?:hud|øye|barne|bedrifts|turnus|spesial|kreft)lege(?:n|r|ne|s)?", "gynekolog[a-zæøå]*", "(?:uro|kardio|nevro|onko|revmato|endokrino|allergo)log[a-zæøå]*", "ortoped[a-zæøå]*",
  "fysio(?:terapeut|terapi)[a-zæøå]*", "kiropraktor[a-zæøå]*", "manuellterapeut[a-zæøå]*",
  // tilstander
  "hj(?:erte|arte)(?:infarkt|attakk|svikt|flimmer|problem|feil)[a-zæøå]*", "hjerne(?:slag|svulst|rystelse|blødning|bløding)[a-zæøå]*", "svulst(?:en|er|ene)?", "epilep(?:si|sy|t)[a-zæøå]*", "autis(?:me|men|m|t|ten|tisk|tiske|tic)",
  "schizofreni[a-zæøå]*", "schizophren[a-z]*", "spiseforstyrr[a-zæøå]*", "anore(?:ksi|xi)[a-zæøå]*", "bulimi[a-zæøå]*", "selvskad[a-zæøå]*", "selvmords(?:tank|forsøk)[a-zæøå]*", "suicidal",
  "demens(?:en|syk[a-zæøå]*)?", "dement(?:e)?", "dementia", "alzheimer[a-z]*", "fibromyalgi[a-z]*", "endometriose[a-z]*", "psoriasis", "eksem(?:et)?", "(?:ledd|slitasje)gikt[a-zæøå]*", "artros[a-zæøå]*", "artritt[a-zæøå]*",
  "[a-zæøå]*betennelse[a-zæøå]*", "influensa[a-z]*", "omgangssyke[a-zæøå]*", "(?:mage|rygg|bryst|nerve)smerte[a-zæøå]*", "stoffskifte[a-zæøå]*",
  "spontanabort[a-zæøå]*", "abortinngrep[a-zæøå]*", "ivf(?![-\\s]?(?:flat|pq|index|indeks))", "prøverørs[a-zæøå]*", "menstruasjon[a-zæøå]*", "overgangsalder[a-zæøå]*", "eggløsning[a-zæøå]*", "(?:rus|alkohol)(?:avheng|misbruk|problem|isme)[a-zæøå]*",
  "spill(?:e)?avheng[a-zæøå]*", "spilleproblem[a-zæøå]*", "ludomani[a-zæøå]*", "gambling\\s+(?:addiction|problem|habit)",
  "klamydia", "chlamydia", "gonor(?:é|ea|rhea|rhoea|e)", "syfilis", "syphilis", "herpes", "kjønnsvorte[a-zæøå]*", "hpv", "genital\\s+warts", "trikomonas", "my[ck]oplasma",
  "hypotyreose", "hypertyreose", "hypothyroid(?:ism)?", "hyperthyroid(?:ism)?", "hashimotos", "thyroid\\s+(?:disease|disorder|condition)",
  "(?:jern|d-?vitamin|vitamin|b12|blod|hormon|jod|magnesium)-?mangel[a-zæøå]*", "(?:arve|gen|kromosom)feil[a-zæøå]*", "stent(?:en|er|ene|s)?",
  // prøver, undersøkelser og innleggelse
  "prøvesvar[a-zæøå]*", "innleggelse[a-zæøå]*", "biopsi[a-zæøå]*", "biopsy", "(?:kolo|gastro)skopi[a-zæøå]*",
  // sammensatte ord («brystkreft», «fødselsdepresjon», «kjønnssykdom»): ordgrensemønstrene i content-sensitivity ser ikke inn i dem. Krefttyper står navngitt: et fritt forledd ville også truffet «bekreft»
  "(?:bryst|lunge|prostata|hud|føflekk?|tarm|tykktarm|endetarm|livmor|livmorhals|eggstokk?|testikkel|lever|nyre|mage|magesekk?|blære|bukspyttkjertel|skjoldbruskkjertel|lymfe|lymfekjertel|blod|hjerne|bein|hals|spiserør|munn)kreft(?:en|ene|ens)?",
  "[a-zæøå]+depresjon[a-zæøå]*", "[a-zæøå]+allergi[a-zæøå]*", "(?!barne)[a-zæøå]+(?:sykdom|sjukdom)[a-zæøå]*", "(?:sukker|kysse)syke[a-zæøå]*",
  "(?:urinveis|lunge|hals|øre|øye|bihule|sopp|blod|tarm|virus|bakterie|mage)infeksjon[a-zæøå]*", "(?:bein|arm|ankel|hofte|håndledds?)brudd[a-z]*",
  "(?:kne|hofte|hjerte|rygg|bypass|keiser|kreft|blindtarm|skulder|øye|nese|prostata)operasjon[a-zæøå]*", "(?:stråle|hormon|immun)(?:behandling|terapi)[a-zæøå]*",
  // øvrige behandlings- og plageord
  "keisersnitt[a-zæøå]*", "dialyse[a-zæøå]*", "narkose[a-zæøå]*", "(?<!digital\\s)avrusning[a-zæøå]*", "deprimert(?:e)?", "panikk(?:anfall|angst|lidelse|angrep)[a-zæøå]*", "søvn(?:apn|problem|vansk)[a-zæøå]*",
  "blodsukker[a-zæøå]*", "utbren(?:t|d)(?:het|heit)[a-z]*", "mensen", "(?<!(?:rent|politisk|sosialt|sosial|kommersielt|karriere|karrieremessig|profesjonelt|faglig|økonomisk|markedsmessig)[-\\s])selvmord(?:et|ene)?(?!\\s+å\\s)", "(?:laktose|gluten)intoleran[a-z]*", "cøliaki[a-z]*", "diaré(?:en)?", "svimmelhet[a-z]*", "halsbrann[a-z]*", "forstoppelse[a-z]*",
  // engelsk
  "hepatitis", "tumou?rs?", "miscarriage", "asthma", "migraines?", "pregnan(?:t|cy)", "chemo(?:therapy)?", "anxiety", "panic\\s+attacks?", "psychiatr(?:ist|y|ic)", "psychologist", "psychotherap[a-z]*", "physiotherap[a-z]*",
  "surgeon", "diabetic", "cholesterol", "blood\\s+pressure", "blood\\s+tests?", "mental\\s+health", "sick\\s+(?:leave|note)", "allergy", "(?:back|chest|stomach)\\s+(?:pain|ache)",
  "insomnia", "sleep\\s+apn(?:ea|oea)", "(?:hip|knee)\\s+(?:replacement|surgery)", "fertilit(?:y|et)[a-zæøå]*", "cpap", "(?:colono|gastro|endo)scopy", "(?<!(?:social|political|career|commercial)\\s)suicide(?!\\s+(?:squad|mission|bomb|door|king))",
  "bipolar(?![-\\s]?(?:transistor|junction|stepper|power|supply|psu|motor|op-?amp|amplifier|electrode|strømforsyning|spenningsforsyning))",
  "(?:sinus|urinary|chest|ear|yeast|bladder|kidney)\\s+infection", "prescribed\\s+(?:me|him|her)"
]);

// ---- Faste uttrykk og programnavn med helseord ----------------------------------------------------------------------------------------------------------

/** Det som kan være kjedelig («møtet var en sovepille»). Uten et slikt subjekt kan «var en sovepille» være et ekte utsagn om medisin. */
const BORING_SUBJECT = "(?:møtet|filmen|foredraget|boka|boken|talen|presentasjonen|serien|kurset|dokumentet)";
const ENGLISH_BORING = "(?:meeting|movie|film|lecture|talk|demo|presentation)";
/** Faste uttrykk som bruker helseord uten å handle om helse: fjernes før helsemønstrene prøves (aldri fra gjelds- eller hemmelighetsdeteksjonen). Ved reell tvil fjernes ingenting. */
const NOT_ABOUT_HEALTH: readonly RegExp[] = [
  // «det er ikke noe beinbrudd» = ingen stor sak, men bare når setningen slutter der eller fortsetter med «om/at/å/hvis». Fortid («det var ikke …»), «… på røntgen» og «…, bare en forstuing» beholdes.
  /(?<![a-zæøå])(?:det|dette)\s{1,3}(?:er|blir)\s{1,3}(?:(?:jo|vel|da|heller)\s{1,3})?(?:ikke|ikkje)\s{1,3}(?:(?:noe|noko|akkurat)\s{1,3}){1,2}beinbrudd(?=\s{0,3}(?:[.!?;…]|$)|\s{0,3},?\s{0,3}(?:om|at|å|da|altså|hvis|dersom|viss)(?![a-zæøå]))/gi,
  /(?<![a-zæøå])(?:ikke|ikkje)\s{1,3}(?:noe|noko|akkurat)\s{1,3}beinbrudd(?=\s{1,3}(?:om|at|å)(?![a-zæøå]))/gi,
  // «sovepille» om noe kjedelig: et kjedelig subjekt, «rene sovepillen» eller «sovepille av et møte» («jeg tok en sovepille (av ei venninne)», «det virker som en sovepille» og «det var en sovepille» beholdes)
  rx(`(?<![a-zæøå])${BORING_SUBJECT}(?:\\s{1,3}i\\s{1,3}(?:går|dag))?\\s{1,3}(?:var|ble|blei|vart)\\s{1,3}(?:(?:en|ei|ein)\\s{1,3})?(?:(?:skikkelig|ordentlig|real|total|komplett)\\s{1,3})?sovepillen?(?=\\s{0,3}(?:[.!?,;…]|$))`, "gi"),
  rx(`(?<![a-zæøå])${BORING_SUBJECT}\\s{1,3}(?:virker|virket|fungerer|fungerte)\\s{1,3}som\\s{1,3}(?:(?:en|ei|ein)\\s{1,3})?sovepillen?(?=\\s{0,3}(?:[.!?,;…]|$))`, "gi"),
  rx(`(?<![a-zæøå])${BORING_SUBJECT}(?:\\s{1,3}i\\s{1,3}(?:går|dag))?\\s{1,3}(?:er|blir)\\s{1,3}(?:(?:en|ei|ein)\\s{1,3})?(?:skikkelig|ordentlig|real|total|komplett)\\s{1,3}sovepillen?(?![a-zæøå])`, "gi"),
  /(?<![a-zæøå])(?:ren|rein|rene|reine)\s{1,3}sovepillen?(?![a-zæøå])/gi,
  /(?<![a-zæøå])sovepille\s{1,3}av\s{1,3}(?:et|en|ei|eit)\s{1,3}(?:møte|film|foredrag|bok)(?![a-zæøå])/gi,
  rx(`(?<![a-z])(?:${ENGLISH_BORING}\\s{1,3}was\\s{1,3}a|(?:${ENGLISH_BORING}|it)\\s{1,3}(?:was|is)\\s{1,3}(?:such\\s{1,3}a|a\\s{1,3}total))\\s{1,3}sleeping\\s{1,3}pill(?=\\s{0,3}(?:[.!?,;]|$))`, "gi")
];
/** «Insomnia» (REST-klienten) har stor I; vanlig «insomnia» (søvnløshet) beholdes. Kun når ordene rundt viser at det er programmet. */
const INSOMNIA_APP =
  /(?<![a-zæøå])(?:(?:bruker|brukar|using|use|åpne|open|install|installer|installere)\s{1,3}insomnia|insomnia(?=[-\s]{1,2}(?:collection|requests?|workspace|client|klient|api|plugin|miljø|forespørsel|samling|mappe))|insomnia\s{1,3}(?:og|and|eller|or|\/)\s{0,3}postman|postman\s{1,3}(?:og|and|eller|or|\/)\s{0,3}insomnia)(?![a-zæøå])/gi;

function withoutIdioms(text: string): string {
  let cleaned = text.replace(INSOMNIA_APP, (match) => (match.includes("Insomnia") ? " " : match));
  for (const idiom of NOT_ABOUT_HEALTH) cleaned = cleaned.replace(idiom, " ");
  return cleaned;
}

// ---- Fraser (kun sammen med sammenheng) -----------------------------------------------------------------------------------------------------------------

const ONE_PERSON =
  "jeg|eg|hun|ho|han|mamma|pappa|mora|mor|faren|far|kona|mannen|sønnen|datteren|dattera|dottera|samboeren|sambuaren|kjæresten|broren|søsteren|søstera|systera|bestemor|bestefar|mormor|morfar|farmor|farfar|barnet|ungen";
const POSSESSIVE = "(?:\\s+(?:min|mi|mitt|mine|hans|hennes|vår|vårt|våre))?";
const PERSON = `(?:${ONE_PERSON}|vi|me|de|dei|barna)${POSSESSIVE}`;
/** Uten flertall: «jeg har ms» kan være sykdom, «vi har ms» (på en tallverdi eller et system) er det sjelden. */
const SINGLE_PERSON = `(?:${ONE_PERSON})${POSSESSIVE}`;
/** «har», «hadde», «får», «fikk»/«fekk» og perfektum («har hatt», «har fått»). */
const HAVE = "(?:har|hadde|får|fikk|fekk|hatt|fått)(?:\\s+(?:hatt|fått))?";
const INJ_VERB = "(?:ta|tar|tek|tok|tatt|teke|sette|setter|set|satte|satt|få|får|fikk|fekk|fått|glemt|glemte|gløymt|gløymde)";
const DETERMINER = "(?:meg|seg|deg|en|ei|de|den|det|sin|sine|to|tre|ny|nye|ukentlig|ukentlige|daglig|daglige)";
const MG = "(?:mg|mcg|µg|mikrogram|milligram)";
const BODY = "(?:magen|låret|rumpa|rompa|armen|skulderen|skuldra|kneet|knærne|knea|hofta|hoften|ryggen|øyet|auget|auga|hodet|hovudet|nakken|foten|føttene|føtene|hånda|handa|hendene|halsen|brystet|hjernen|nesen|nasen|ankelen|beina|fingrane)";
/** Kroppsdeler og organer som gjør «operasjon på …» til helse. */
const SURGERY_BODY = `(?:${BODY}|kne|hofte|skulder|albuen|håndleddet|handleddet|fingeren|tommelen|beinet|hjertet|lungen|lungene|tarmen|gallen|galleblæra|blindtarmen|livmoren|livmora|skjoldbruskkjertelen|prostataen|prostata|brystene|nyrene|leveren|kjeven|øynene|bekkenet)`;
/** «en dose av nyheter» / «my daily dose of coffee» er ikke medisin (navngitte legemidler fanges uansett). */
const NOT_A_DOSE_OF = "(?!\\s+(?:of|av|med)\\s)";
/** Forkortelser som er programvare («MS Teams», «MS-konto»). */
const NOT_SOFTWARE = "(?![-\\s]?(?:teams|office|word|excel|windows|sql|365|paint|azure|graph|access|outlook|exchange|konto|lisens|nummer|account|licen[cs]e|number|dos|defender|entra|visio|project|edge|store))";

/** «fikk påvist» brukes også om feil i kode og skader på bygg: slike funn er ikke helse. Et funn «i/på» en kroppsdel, et organ eller en funksjon er fortsatt helse. */
const FINDING_MODIFIER = "(?:en|et|ei|eit|noen|nokre|flere|fleire|noe|noko|mye|mykje|masse|litt|del|store?|små|mindre|større|alvorlige?|omfattende|omfattande|betydelige?|dårlige?|dårlege?|manglende|manglande|mangelfulle?|gamle?|skjulte?|elektriske?|ulovlige?|mengder?|spor\\s+av|tegn\\s+(?:til|på))";
/** Foran et funnord UTEN forledd går bare disse: «alvorlige problemer med synet» og «mye svakhet i armen» er helse. Nynorsk «ein» er bevisst ikke med (verken her eller over): et funn etter «ein» låses. */
const PLAIN_MODIFIER = "(?:en|et|ei|eit|noen|nokre|flere|fleire|elektriske?)";
/** Funnord som også inngår i medisinske sammensetninger («muskelsvakhet», «kromosomavvik»): kun med vanlig bøyning («feilernæring» er ikke en «feil»). «mangel på …» kan være en mangeltilstand. */
const DEFECT_NOUN =
  "(?:feil(?:en|a|ene|ane)?|mangel(?:en)?(?!\\s+(?:på|av)(?![a-zæøå]))|mang(?:ler|lene|lar|lane)|avvik(?:et|a|ene|ane)?|svakhe(?:t|it)(?:en|a|er|ar|ene|ane)?|sårbarhe(?:t|it)(?:en|a|er|ar|ene|ane)?|problem(?:et|a|er|ar|ene|ane)?|lekkasj(?:e[nr]?|ene|ar|ane)|sprekk(?:en|er|ar|ene|ane|dannelse[a-zæøå]{0,4})?)";
const ROT = "råte(?:n|skade[a-zæøå]{0,6})?";
const DEFECT_PREFIX = "(?:bygg?e?|konstruksjons|monterings|installasjons|produksjons|utførelses|program(?:merings|vare)?|software|kode|system|server|nettverks|data|konfigurasjons|sikkerhets|el|vann|tak|rør|drens?|mur|fukt|ventilasjons|isolasjons)";
/** Sammensetninger som bare kan være bygg eller teknikk. Forleddene gjelder kun akkurat disse ordene («minneproblemer» og «setningsproblemer» er helse). */
const SPECIFIC_DEFECT =
  "(?:(?:jord|type|kompilerings)-?feil(?:en|a|ene|ane)?|(?:minne|olje|gass)-?lekkasj(?:e[nr]?|ene|ar|ane)|setnings-?sprekk(?:en|er|ar|ene|ane|dannelse[a-zæøå]{0,4})?|ytelses-?problem(?:et|a|er|ar|ene|ane)?|vann-?(?:skade|inntreng)[a-zæøå]{0,8}|asbestholdige?\\s+(?:material|plate|takplat|rør|isolasjon|puss|lim|flis|belegg)[a-zæøå]{0,20})";
/** Funnord som bare gjelder bygg og teknikk: forleddet er fritt, men fortsettelsen må være en bøyning eller en byggfaglig sammensetning («asbestose», «fukteksem» og «mugginfeksjon» er helse). Begrenset, så tiden er lineær. */
const BUILDING_DEFECT =
  "[a-zæøå-]*(?:bug(?:s|gen|ger|gene)?|(?:fukt|mugg|asbest|radon|skadedyr|veggdyr|kakerlakk|drener|isolasjon|setningsskad|kondens|korrosjon|rustskad|svertesopp|råtesopp|hussopp|oversvømmelse)(?:(?:skade|problem|sopp|merke|vekst|måling|nivå|angrep|gass|inntreng)[a-zæøå]{0,8}|ig(?:het(?:en)?)?|ing(?:en|a)?|e(?:r|n|ne)?|ene|en|ar|ane|a|ne|n|r)?)(?![a-zæøå])";
/**
 * Funn som bare gjelder bygg og teknikk (byggord, sammensetninger med kjent forledd og råte): kan ha hvilket som helst beskrivende ord foran.
 * Hele uttrykket forbrukes (også «sopp i kjelleren» og «asbestholdig puss»), så kroppssjekken etterpå ser det som kommer etter («… i lungene»).
 */
const TECHNICAL_DEFECT = `(?:(?:(?:skrive|taste|trykk|stave|regne|syntaks|logikk|maskin|motor)-?feil(?:en|a|ene|ane)?|${DEFECT_PREFIX}-?(?:${DEFECT_NOUN}|${ROT})|${ROT}|${SPECIFIC_DEFECT})(?![a-zæøå])|${BUILDING_DEFECT}|sopp\\s+i\\s+(?:kjelleren|veggen|taket|huset|bygget|badet|loftet|gulvet|grunnmuren|boligen|leiligheten))`;
/** Sener, leddbånd, brusk og ledd. Bart «sene» teller etter en eier eller retning eller sist i leddet, så «sene leveranser» (adjektivet) ikke regnes med. */
const SINEWS_AND_JOINTS =
  "sene(?:n|ne)|(?<=(?<![a-zæøå])(?:en|ei|ein|min|mi|din|di|sin|si|hans|hennes|hennar|vår|venstre|vinstre|høyre|høgre)\\s{1,3})sene|sene(?=\\s{0,3}(?:[.!?,;)]|$))|sena|senane|akilles[a-zæøå]*|leddb(?:å|a)nd(?:et|ene|a)?|brusk(?:en)?|menisk(?:en|er|ene|ar|ane)?|korsb(?:å|a)nd(?:et|ene)?|(?:kne|hofte|skulder|ankel|hånd|finger|kjeve)ledd(?:et|ene|a)?";
/** Skjelett og lemmer utover de faste kroppsdelene. */
const MORE_BONES = "kneskål(?:a|en|ene)?|skulderblad(?:et|a|ene)?|(?:hæl|hale|kjeve)bein[a-zæøå]*|hæl(?:en|ene)?|lysk(?:en|a)|(?:under|over)arm(?:en|ene)?";
/** Organer, kjertler og store blodårer. */
const MORE_ORGANS =
  "prostata[a-zæøå]*|bukspyttkjertel(?:en)?|hypofys(?:e|en)|eggleder[a-zæøå]*|livmorhals(?:en)?|bekken(?:bunn|gulv)(?:en|et)?|luftrøret|gallevei[a-zæøå]*|binyre[a-zæøå]*|(?:hoved|hovud)?pulsår(?:a|en|ene|ane)|aorta[a-zæøå]*";
/** Arvestoff og prøver. */
const GENES_AND_SAMPLES = "kromosom[a-zæøå0-9]*|brca[a-z0-9-]*|(?:celle|sæd|urin|avførings)prøv[a-zæøå]*|mammograf?[a-zæøå]*|ultralyden";
/** Rus, psyke og kroppslige funksjoner. */
const SUBSTANCES_AND_FUNCTIONS = "alkohol(?:en)?|rus(?:en)?|potens(?:en)?|ereksjon(?:en)?|fruktbarhet(?:en)?|sexlyst(?:en)?|matlyst(?:en)?|humøret|vannlating(?:en|a)?|avføring(?:en|a)?";
/** Virvelnivåer uten ordet «disk» («L4-L5», «nivå L4») og mellomvirvelskiver. */
const SPINE_LEVELS = "(?:l|c|s|th)\\d{1,2}\\s?[-/]\\s?(?:l|c|s|th)?\\d{1,2}|mellomvirvelskive[a-zæøå]*|nivå\\s+(?:l|c|s|th)\\d{1,2}";
/** Kroppsdeler, organer, funksjoner og undersøkelser. Brukes bare av byggfeil-unntaket, så et treff kan kun føre til at setningen LÅSES. Nummererte «MR 42»/«MR-42» er en merge request; «MR-en» kan være en undersøkelse. */
const HEALTH_SITE = `(?:${SURGERY_BODY}|hjerte[a-zæøå]*|hjart[a-zæøå]*|hjerne[a-zæøå]*|(?:hode|hovud)skall[a-zæøå]*|dna|arvestoff[a-zæøå]*|gen(?:et|ene)|(?:tynn|tykk)tarm[a-zæøå]*|jeks(?:el|l)[a-zæøå]*|mellomøre[a-zæøå]*|indre\\s+øre[a-zæøå]*|lung(?:e[a-zæøå]*|a(?:ne)?)|levra|nyr(?:e[a-zæøå]*|a(?:ne)?)|tarm[a-zæøå]*|blodet|blodåre[a-zæøå]*|blodomløpet|ribbein[a-zæøå]*|kragebein[a-zæøå]*|skallen|tann(?:a|en)?|tenner|tennene|leggen|lårbein[a-zæøå]*|synet|hørselen|høyrs(?:el|l)[a-zæøå]*|hukommelsen|hugsen|korttidsminnet|langtidsminnet|minnet|konsentrasjonen|balansen|pusten|søvnen|svevnen|språket|fordøyelsen|fordøyinga|sirkulasjonen|immun[a-zæøå]*|nerv(?:e|a)[a-zæøå]*|musk(?:el|le|la)[a-zæøå]*|muskul[a-zæøå]*|ledd(?:et|ene|a)?|aksl(?:a|ar|ane|ene)|ryggrad(?:en|a)|ryggsøylen|ryggmargen|øyelokk(?:et|ene)?|øyr(?:a|et|o|e)|augo|auge|hornhinnen|netthinnen|hud(?:en|a)|klaff(?:en|ene)?|hender|handen|hånden|fingrene|brysta|hoftane|tær(?:ne|na)|tåa|albue[a-zæøå]*|ankl(?:er|ene|ane)|skuldr(?:ene|ane)|lår(?:ene|ane)?|legg(?:ene|ane)|tunga|tungen|munnen|strupen|bihulene|mandl(?:ene|ane)|spiserøret|stemmebånd(?:et|ene)?|lymfe[a-zæøå]*|skjelett[a-zæøå]*|fordøyelses[a-zæøå]*|tårekanal[a-zæøå]*|pacemaker[a-zæøå]*|protese[a-zæøå]*|implantat[a-zæøå]*|høreapparat[a-zæøå]*|kateter[a-zæøå]*|stent(?:en|er|ene|ane|ar)?|milten|eggstokk(?:ene|ane)|testikl(?:ene|ane)|blæra|blæren|urin(?:veiene|vegane)|hormon[a-zæøå]*|underlivet|endetarm[a-zæøå]*|skjold(?:brusk)?kjert(?:el|l)[a-zæøå]*|korsryggen|ryggvirv[a-zæøå]*|nakkevirv[a-zæøå]*|tannkjøtt?et|disk(?:en)?\\s+(?:l|c|s|th)\\d{1,2}|leverfunksjon[a-zæøå]*|${SINEWS_AND_JOINTS}|${MORE_BONES}|${MORE_ORGANS}|${GENES_AND_SAMPLES}|${SUBSTANCES_AND_FUNCTIONS}|${SPINE_LEVELS}|fødselen|kroppen|operasjonen|slaget|ekg(?:-en)?|eeg(?:-en)?|ct|mr(?!\\s{0,3}[#-]?\\d))`;
/** Kroppsdeler som også kan stå ubestemt («venstre arm», «begge øyne»). «side» teller bare med en retning («side 4» er en side i et dokument). */
const LIMB = "(?:arm(?:en|er|ene|ane)?|bein|fot|føtter|hånd|hand|øye|øyne|øret?|ører|knær|skuldre|hofter|legger)";
const SIDE = "(?:begge|båe|venstre|vinstre|høyre|høgre|nedre|øvre|det\\s+ei?ne|den\\s+ei?ne)";
const SITE_ARTICLE = "(?:(?:en|ei|ein|et|eit|min|mi|mitt|mine|din|di|ditt|dine|sin|si|sitt|sine|hans|hennes|hennar|vår|vårt|våre|deres|deira|dykkar|det|den|de)\\s+(?=\\S))?";
/** Etter «med å», også i nynorske former («hugsa», «sjå», «eta»). */
const ACTIVITY = "(?:gå|stå|sov[ea]|husk[ea]|hugs[ea]|snakk[ea]|svelgj?[ea]|se|sjå|hør[ea]|høyr[ea]|pust[ea]|tiss[ea]|spis[ea]|et[ea]|konsentrer[ea]|les[ea]|skriv[ea]|beveg[ea]|løft[ea]|lyft[ea])";
/** Ubestemte former av funksjoner, etter eier eller alene («mitt syn», «problemer med pust»). */
const FUNCTION_WORD = "(?:syn|hørsel|hukommelse|korttidsminne|langtidsminne|balanse|pust|søvn|talen)";
// «(?=\S)» etter `\s+`: uten den prøves hele den lange alternativlisten for hvert tomrom ved backtracking.
const NOT_IN_THE_BODY = `(?!\\s+(?=\\S)(?:med\\s+å\\s+(?=\\S)${ACTIVITY}|(?:i|på|med|ved|rundt|kring|omkring|under|bak|attom|over|mellom|imellom|inni|inne\\s+i|innanfor|utenfor|utanfor|gjennom|langs|(?:nederst|øverst)\\s+i|innvendig\\s+i|fra|frå|nær|etter)\\s+(?=\\S)${SITE_ARTICLE}(?:(?:${SIDE}\\s+(?=\\S))?(?:${HEALTH_SITE}|${LIMB}|${FUNCTION_WORD})|${SIDE}\\s+(?=\\S)(?:side|sida|siden|ankel|h(?:å|a)ndledd|finger|tommel|stortå|tå|legg|kjeve|lyske|aksel|bryst|testikkel|eggstokk)))(?![a-zæøå])(?!\\s+av\\s))`;
/** Gjenstander for «skade på …» («båtbeinet» og «diskusen» er helse). Vindu, gulv, motor og grunnmur bare i bestemt form («motor cortex», «gulv og vegger i bekkenet»). En kroppsdel etter («skade på gulvet i underlivet») opphever unntaket. */
const DAMAGED_THING = "(?:(?:bil|tak|hus|vegg|bygg|leilighet|telefon|skjerm|båt|disk|utstyr)(?:en|et|a|ene|er|ar|ane)?|(?:vindu|gulv)(?:et|ene)|(?:motor|grunnmur)(?:en|ene|ane)|(?:bil|front|side|bak)?rut(?:a|e|en|er|ene|ar|ane))";
/** En nivåbetegnelse rett etter, også i parentes, etter komma, kolon eller tankestrek og med «nivå» foran («disk L4-L5», «disken i C5», «disk (nivå L4)»), er en virvelskive i ryggen, ikke en datadisk. */
const NOT_A_VERTEBRA = "(?!(?:\\s+|\\s*[(\\[,:–-]\\s*)(?:(?:i|på|ved|mellom|nivå)\\s+)?(?:l|c|s|th)\\d)";
/** Bestemte former av ting som kan ha en feil eller skade: «at …» åpnes bare når leddsetningen nevner en av dem. */
const BUILT_THING =
  "(?:koden|kodebasen|systemet|hovedsystemet|serveren|databasen|programmet|appen|applikasjonen|løsningen|nettsiden|skriptet|anlegget|taket|veggen|huset|bygget|bygningen|gulvet|vinduet|kjelleren|loftet|badet|grunnmuren|boligen|leiligheten|røret|rørene|bilen|motoren|pipa|pipen|terrassen|garasjen|fasaden|vaskerommet|kjøkkenet|sikringsskapet)";
/**
 * «fikk påvist at …» er et byggfunn bare når det ikke står en person rett etter «at», leddsetningen nevner en bygg-/teknikkting eller et teknisk funnord, og ingen kroppsdel eller funksjon står i nærheten.
 * En svarteliste over medisinske ord ville lekke («at blodprosenten var lav»), derfor kreves tingen. Vinduene er begrenset, så tiden er lineær.
 */
const AT_ABOUT_THE_BUILT = `at(?![a-zæøå])(?!\\s+(?=\\S)(?:${ONE_PERSON}|sonen|vi|me|dei|barna|borna|ungene|ungane|ongane|min|mi|mitt|mine|hans|hennes)(?![a-zæøå]))(?=[^.!?;]{0,60}?(?<![a-zæøå])(?:${BUILT_THING}(?![a-zæøå])|${TECHNICAL_DEFECT}))(?![^.!?;]{0,150}(?<![a-zæøå])(?:${HEALTH_SITE}|${FUNCTION_WORD})(?![a-zæøå]))`;
const NOT_A_HEALTH_FINDING = `(?!\\s+(?=\\S)(?:(?:${PLAIN_MODIFIER}\\s+(?=\\S)){0,3}(?:${AT_ABOUT_THE_BUILT}|${DEFECT_NOUN}(?![a-zæøå])${NOT_IN_THE_BODY})|(?:${FINDING_MODIFIER}\\s+(?=\\S)){0,3}(?:${TECHNICAL_DEFECT}|skade[a-zæøå]*\\s+på\\s+(?=\\S)${DAMAGED_THING}(?![a-zæøå-])${NOT_A_VERTEBRA})${NOT_IN_THE_BODY}))`;

/** Personlighetsforstyrrelse låses bare når det er sagt om en person («jeg har …»), ikke i omtale («filmen handler om …»). */
const PERSONALITY = "(?:personlighets(?:forstyrr|-?lidels)|personlegdomsforstyrr)";

/** «Fikk påvist …» står for seg selv: med unntaket for byggfeil er det langt, og samlet med de andre frasene går uttrykket over V8s grense på 20 KB (uten forhåndsfiltrering prøves det da på hver tegnposisjon). */
const FINDING_PHRASE = rx(`${B}(?:fikk|får|fått|fekk)\\s+(?:(?:nylig|nettopp|endelig|også)\\s+)?(?:påvist|diagnostisert|konstatert)${E}${NOT_A_HEALTH_FINDING}`);

const HEALTH_PHRASES: readonly RegExp[] = [
  // diagnose og påvisning (se også FINDING_PHRASE)
  rx(`${B}(?:diagnostisert\\s+med|tested\\s+positive\\s+for|testet\\s+positivt?\\s+(?:på|for))${E}`),
  rx(`${B}${PERSON}\\s+(?:har\\s+)?(?:er|ble|blei|vart|var|blitt|vorte|vært|vore)\\s+diagnostisert${E}`),
  // positiv prøve
  rx(`${B}${PERSON}\\s+(?:fikk|får|fekk|har\\s+fått|hadde)\\s+(?:(?:en|ein|et|eit)\\s+)?positivt?\\s+(?:(?:hurtig|korona|covid|graviditets|grav|klamydia|hiv|blod|urin|antigen|pcr|selv|doping|narkotika)-?)?(?:test|prøve)(?:en|svar(?:et)?)?(?![a-zæøå-])`),
  rx(`${B}(?:testen|prøven)\\s+(?:min|mi|hans|hennes)\\s+(?:var|er|kom(?:\\s+tilbake)?(?:\\s+som)?)\\s+positiv${E}`),
  rx(`${B}${PERSON}\\s+(?:(?:har|ble|blei|vart|har\\s+vorte|er\\s+vorte)\\s+)?(?:testet|testa)\\s+positive?t?${E}(?!\\s+(?:scenario|case|tilfelle|løp|flyt|flow|path|utfall|test|sak))`),
  rx(`${B}(?:my|his|her)\\s+(?:(?:covid|pregnancy|sti|std|hiv|drug|blood|antigen|pcr|swab|rapid)\\s+)?test\\s+(?:was|is|came\\s+back)\\s+positive${E}`),
  rx(`${B}(?:i|he|she)\\s+(?:just\\s+)?tested\\s+positive${E}`),
  // injeksjoner
  rx(`${B}${INJ_VERB}\\s+(?:${DETERMINER}\\s+){0,3}(?:sprøyte(?:n|r|ne)|injeksjon(?:en|er|ene|ar|ane)?)${E}(?!\\s+(?:av|med)\\s)`),
  rx(`${B}${INJ_VERB}\\s+(?:${DETERMINER}\\s+){0,2}(?:en|ei)\\s+sprøyte${E}`),
  rx(`${B}(?:sprøyte(?:n|r|ne)?|sprøyta)\\s+(?:mi|min|mine)${E}`),
  rx(`${B}(?:mi|min|mine)\\s+(?:(?:ukentlige|daglige)\\s+)?(?:sprøyte(?:n|r|ne)?|sprøyta|injeksjon(?:en|er|ene)?)${E}`),
  rx(`${B}(?:sprøyte(?:n|r|ne)?|sprøyta|injeksjon(?:en|er|ene)?)\\s+(?:i|på)\\s+${BODY}${E}`),
  rx(`${B}(?:my|his|her)\\s+(?:(?:weekly|daily|monthly)\\s+)?injections?${E}(?!\\s+(?:vulnerab|flaw|attack|framework|pattern|container|point))`),
  rx(`${B}injections?\\s+(?:in|into)\\s+(?:my|his|her|the)\\s+(?:knee|thigh|arm|stomach|back(?![-\\s]?end)|hip|shoulder|eye|spine)${E}`),
  // dosering og piller
  rx(`${B}(?:dosen|doseringen|doseringa|dosering|dose)\\s+(?:min|mi|mine)${E}${NOT_A_DOSE_OF}`),
  rx(`${B}(?:min|mi|mine|my)\\s+(?:(?:nye|daglige|daily|new)\\s+)?(?:dose|dosen|dosering|dosage|doses)${E}${NOT_A_DOSE_OF}`),
  rx(`${B}(?:dose|dosen|dosage)\\s+(?:(?:opp|ned|up|down)\\s+)?(?:til|to)\\s+\\d+(?:[.,]\\d+)?\\s?${MG}${E}`),
  rx(`${B}(?:tar|tek|tok|tatt|får|fikk|fekk|fått|bruker|brukar|take|takes|taking|took)\\s+(?:(?:ca\\.?|omtrent|en|to|tre|halv|ny|nye|about)\\s+){0,2}\\d+(?:[.,]\\d+)?\\s?${MG}${E}`),
  rx(`(?<![0-9.,])\\d+(?:[.,]\\d+)?\\s?${MG}\\s+(?:daglig|dagleg|om\\s+(?:dagen|morgenen|kvelden|natta|natten)|i\\s+døgnet|per\\s+dag|a\\s+day|daily|before\\s+bed)${E}`),
  rx(`${B}(?:tar|tek|tok|tatt|glemt|glemte|gløymt|gløymde)\\s+(?:(?:en|ei|to|tre|mine|mi|min|sine|de)\\s+){0,2}(?:tabletter|tablettene|tablettane|pille(?:r|n|ne)?|pillar|pillane|(?:en|ei)\\s+tablett)${E}`),
  rx(`${B}(?:tablettene|tablettane|pillene|pillane|pillen)\\s+(?:mine|mi|min)${E}`),
  rx(`${B}(?:my|his|her)\\s+(?:pills|meds)${E}`),
  // beroligende («beroligende nyheter» er ikke medisin)
  rx(`${B}beroligende\\s+(?:middel|midler|midlet|tablett[a-zæøå]*|sprøyte[a-zæøå]*|piller)${E}`),
  rx(`${B}(?:tar|tek|tok|tatt|får|fikk|fekk|fått|bruker|brukar|ga|gav|gitt)\\s+(?:(?:henne|ham|meg|oss|dem)\\s+)?(?:(?:noe|noko|litt|et|en)\\s+)?(?:beroligende|roende)(?=\\s*(?:[.,!?;]|$)|\\s+(?:mot|før|i|av|hos|på|etter|til)${E})`),
  // henvisning, innleggelse, undersøkelser, operasjon
  rx(`${B}(?:(?:henvisning|tilvising)(?:en|er|ene|a)?\\s+til|henvist\\s+til|tilvist\\s+til)\\s+(?:(?:en|ein)\\s+)?(?:spesialist|poliklinikk|røntgen|dps|bup)${E}`),
  rx(`${B}(?:referral|referred)\\s+to\\s+(?:(?:a|an|the)\\s+)?(?:specialist|cardiologist|dermatologist|neurologist|gyn(?:a)?ecologist|clinic)${E}`),
  rx(`${B}(?:time[a-zæøå]*|avtale[a-zæøå]*|samtale[a-zæøå]*|innkalling[a-zæøå]*|kontroll[a-zæøå]*|oppfølging[a-zæøå]*|behandling[a-zæøå]*|utredning[a-zæøå]*)\\s+(?:på|ved|hos|fra|til)\\s+(?:dps|bup)(?:-?(?:en|et))?(?![a-zæøå-])`),
  rx(`${B}${PERSON}\\s+(?:går|gikk|gjekk|skal|må|har\\s+gått)\\s+(?:(?:fast|jevnlig)\\s+)?(?:på|ved|til)\\s+(?:dps|bup)(?:-?(?:en|et))?(?![a-zæøå-])`),
  rx(`${B}${PERSON}\\s+(?:er|var|ble|blei|vart|ligger|har\\s+vært|har\\s+blitt|har\\s+vore|har\\s+vorte|er\\s+vorte)\\s+(?:nettopp\\s+)?(?:innlagt|innlagd)${E}`),
  rx(`${B}${PERSON}\\s+(?:er|var|ble|blei|vart|ligger|har\\s+vært|har\\s+blitt|har\\s+vore|har\\s+vorte|er\\s+vorte)\\s+lagt\\s+inn\\s+(?:på|ved)\\s+(?:klinikk|avdeling)(?:en)?${E}`),
  rx(`${B}(?:innlagt|innlagd|lagt\\s+inn)\\s+(?:på|ved)\\s+(?:psykiatrisk|akutt(?:en)?|intensiv[a-zæøå]*)${E}`),
  rx(`${B}(?:admitted\\s+to\\s+(?:the\\s+)?(?:clinic|ward|emergency|icu)|(?:in|at|to|from)\\s+(?:the\\s+|a\\s+)?hospital(?!\\s+(?:tender|project|contract|procurement)))${E}`),
  rx(`${B}(?:mr|ct)(?:-(?:undersøkelse|bilder?|time|skanning|svar)[a-zæøå]*|\\s+av\\s+${BODY})${E}`),
  rx(`${B}(?:ultralyd(?:time|undersøkelse)[a-zæøå]*|til\\s+ultralyd|ultralyd\\s+av\\s+(?:${BODY}|livet|leveren|nyrene|fosteret|babyen))${E}`),
  rx(`${B}(?:røntgen(?:bild|undersøk|time)[a-zæøå]*|røntgen\\s+av)${E}`),
  rx(`${B}(?:ble|blei|vart|blir|er\\s+blitt|har\\s+blitt|har\\s+vært|har\\s+vore|har\\s+vorte|er\\s+vorte)\\s+operert${E}`),
  rx(`${B}${PERSON}\\s+(?:skal|må)\\s+(?:bli\\s+)?(?:opereres|opererast|operert)${E}`),
  rx(`${B}operert\\s+(?:i|for)\\s+(?:${BODY}|brokk|blindtarmen)${E}`),
  rx(`${B}(?:(?:had|having|need(?:s|ed)?|after|my|before)\\s+(?:a\\s+)?surgery|surgery\\s+on\\s+(?:my|his|her))${E}`),
  rx(`${B}operasjon(?:en|er|ene|ar|ane)?\\s+(?:på|i)\\s+(?:(?:begge|venstre|vinstre|høyre|høgre|det\\s+ei?ne|den\\s+ei?ne|min|mi|mitt)\\s+)?${SURGERY_BODY}${E}(?!\\s+av\\s)`),
  rx(`${B}operation\\s+on\\s+(?:my|his|her)\\s+(?:knee|hip|back|heart|shoulder|eye|hand|foot|ankle|spine|stomach|brain)${E}`),
  // svangerskapstap og abort («abort-signalet» og «AbortController» er programvare)
  rx(`${B}(?:mistet|mista|mistar)\\s+(?:barnet|babyen|ungen|fosteret|(?:et|eit|eitt)\\s+barn)${E}(?!(?:\\s+(?:mitt|vårt|hennes|hans|sitt))?\\s+(?:av\\s+syne|i\\s+(?:butikken|mengden|folkemengden|køen|parken|skogen)|ut\\s+av))`),
  rx(`${B}lost\\s+(?:the|our|my|a)\\s+baby(?![a-z])(?!\\s+(?:monitor|photos?|pictures?|seat|clothes|shower|blanket|bottle|tooth|teeth))`),
  // «hadde/har hatt abort» krever en person («jobben har hatt abort» er programvare)
  rx(
    `${B}(?:tok|tar|tek|tatt|ta|gjennomgikk|gjennomgått|${PERSON}\\s+(?:hadde|har\\s+hatt))\\s+(?:(?:en|ei|ein|selvbestemt|sjølvbestemt|medisinsk|kirurgisk)\\s+){0,2}abort(?:en)?${E}(?!\\s*[-_]?(?:signal|controller|kontroller|handler|flagg|knapp|kommando|funksjon|metode|request|error|kode|code))(?!\\s+(?:ut|bort|vekk)(?![a-zæøå]))`
  ),
  rx(`${B}(?:(?:had|have|having|has|got|getting|needs?|needed|wants?|wanted)\\s+an|my|her)\\s+abortion${E}`),
  // syk, smerter, feber
  rx(`${B}${PERSON}\\s+(?:er|var|blir|ble|blei|vart|har\\s+vært|har\\s+vore|har\\s+blitt|har\\s+vorte|er\\s+vorte|ligger)\\s+(?:(?:litt|ganske|veldig|fortsatt|også|skikkelig|nettopp)\\s+)?(?:syk|sjuk|syke|sjuke|dårl(?:ig|eg)\\s+i\\s+magen)${E}(?!\\s+(?:av\\s+(?:det|at)))`),
  rx(`${B}${HAVE}\\s+(?:(?:så|litt|veldig|mye|ganske)\\s+)?vondt\\s+i\\s+${BODY}${E}`),
  rx(`${B}(?:${HAVE}|med)\\s+(?:(?:en|høy|litt|veldig)\\s+){0,2}feber${E}`),
  rx(`${B}(?:${HAVE}|med|plaget\\s+av|plaga\\s+av)\\s+(?:(?:en|mye|så|litt|kraftig|vond|veldig)\\s+){0,2}(?:hodepine|hovudpine|hovudverk)[a-zæøå]*`),
  rx(`${B}(?:have|has|had|having|got|with)\\s+(?:(?:a|bad|terrible|another)\\s+){0,2}headaches?${E}`),
  rx(`${B}(?:(?:i'm|i’m|i\\s+am|i've\\s+been|i’ve\\s+been|i\\s+have\\s+been|he\\s+is|she\\s+is|he's|she's)\\s+(?:(?:really|very|quite|still|so)\\s+)?sick(?!\\s+(?:of|and\\s+tired))|called\\s+in\\s+sick|feeling\\s+sick)${E}`),
  rx(`${B}(?:i'm|i’m|i\\s+am|feel(?:ing|s)?|been)\\s+(?:(?:really|very|so)\\s+)?depressed${E}`),
  rx(`(?<!great\\s)depressions?(?![a-zæøå])(?!\\s+era)`),
  rx(`${B}(?:had|has|have|having|suffered|got)\\s+a\\s+(?:stroke(?!\\s+of\\s)|heart\\s+attack|seizure|fever)${E}`),
  rx(`${B}(?:(?:my|the|a)\\s+doctor(?!\\s+(?:strike|who))|doctor['’]s\\s+(?:appointment|note)|gp\\s+appointment)${E}`),
  rx(`${B}(?:my|his|her)\\s+health${E}(?!\\s+(?:check|endpoint|probe|status|monitor|dashboard))`),
  // egen kropp og psyke
  rx(`${B}${PERSON}\\s+(?:er|var|ble|blei|vart|blir|har\\s+blitt|har\\s+vorte|har\\s+vært|har\\s+vore|(?:føler|kjenner|har\\s+følt)\\s+(?:meg|seg))\\s+(?:(?:helt|heilt|så|litt|ganske|veldig)\\s+)?utbren[td]e?${E}`),
  rx(`${B}${HAVE}\\s+(?:(?:litt|så|mye|veldig)\\s+){0,2}kvalme${E}`),
  rx(`${B}${PERSON}\\s+(?:har\\s+(?:brukket|brote|brotna|brutt)|brakk|braut)\\s+(?:(?:begge|min|mi)\\s+)?(?:armen|beinet|foten|håndleddet|handleddet|ankelen|ribbeinet|ribbeina|kragebeinet|nesen|nasen|fingeren|tåa|nakken|hånda|handa)${E}`),
  rx(`${B}(?:har|hadde|kjent|kjente|kjenner|kjende|fant|fann|oppdaget|oppdaga|fått|hatt)\\s+(?:(?:en|ei|ein)\\s+)?kul\\s+(?:i|på)\\s+(?:brystet|brystene|halsen|magen|armhulen|testikkelen|lysken|nakken)${E}`),
  rx(`${B}${PERSON}\\s+${HAVE}\\s+(?:(?:en|ei|ein)\\s+)?infeksjon${E}`),
  rx(`${B}${SINGLE_PERSON}\\s+${HAVE}\\s+ms(?![a-zæøå0-9-])${NOT_SOFTWARE}(?!\\s+(?:latens|latency|ping|delay|forsinkelse|responstid|som\\s+enhet|(?:i|på)\\s+(?:ping|loggen|skjermen|grafen|dashbordet|[xy]-aksen)))`),
  rx(`${B}${PERSON}\\s+(?:${HAVE}|sliter\\s+med|slit\\s+med|slet\\s+med)\\s+(?:[a-zæøå-]+\\s+){0,4}${PERSONALITY}`),
  rx(`${B}(?:min|mi|mine)\\s+${PERSONALITY}`),
  rx(`${B}${PERSONALITY}[a-zæøå]*\\s+(?:min|mi|mine)${E}`),
  rx(`${B}(?:my\\s+|i\\s+have\\s+(?:a\\s+)?(?:[a-z-]+\\s+){0,2})personality\\s+disorder`),
  rx(`${B}(?:ta|tar|tatt|tok)\\s+(?:mitt\\s+(?:eget\\s+)?liv|livet\\s+mitt|sitt\\s+(?:eget\\s+)?liv|livet\\s+sitt)${E}`),
  rx(`${B}(?:jeg|eg|hun|ho|han|mamma|pappa)\\s+(?:skal|må)\\s+(?:ha|gjennomgå|inn\\s+(?:på|til))\\s+(?:en\\s+)?operasjon(?:en)?${E}`)
];

// ---- Sykdomsforkortelser (kun med sammenheng) -----------------------------------------------------------------------------------------------------------

const ABBREVIATION = "(MS|KOLS|IBS|IBD|PTSD|OCD|ME|ALS|BPD|PCOS)";
/** Sammenhenger som alene viser at forkortelsen er en sykdom. (Ordene «diagnose», «medisin» og «symptom» trenger ikke stå her: de låser alene.) */
const STRONG_CONTEXT = "påvist|konstatert|lider\\s+av|lid\\s+av|utred(?:es|et|ast)?\\s+for|behandl(?:es|et|ast)\\s+for|suffer(?:s|ed|ing)?\\s+from";
const WEAK_CONTEXT = "har|hadde|hatt|fikk|får|fått|fekk|sliter\\s+med|slit\\s+med|have|has|had|having|with|my|min|mi|mitt|mine";
const ABBREVIATION_BEFORE = rx(`${B}(${STRONG_CONTEXT}|${WEAK_CONTEXT})\\s+(?:(?:en|litt|kronisk|mild|alvorlig|a|an)\\s+){0,2}${ABBREVIATION}${E}${NOT_SOFTWARE}`, "gi");
const ABBREVIATION_AFTER = rx(`${B}${ABBREVIATION}(?:(?:-en)?\\s+(?:min|mi|mitt)|-(?:utredning|behandling|anfall|attakk)[a-zæøå]*)${E}`, "gi");
const IS_STRONG = rx(`^(?:${STRONG_CONTEXT})$`);

/** «MS», «ME» og «ALS» er også vanlige ord/forkortelser: de teller kun med store bokstaver, eller med en sterk sammenheng («påvist», «lider av», «behandles for» …). («Jeg har ms» om en person har egen frase over.) */
function countsAsDisease(abbreviation: string, strong: boolean): boolean {
  return strong || !/^(?:ms|me|als)$/i.test(abbreviation) || abbreviation === abbreviation.toUpperCase();
}

function abbreviationSignal(text: string): boolean {
  for (const match of text.matchAll(ABBREVIATION_BEFORE)) if (countsAsDisease(match[2]!, IS_STRONG.test(match[1]!))) return true;
  for (const match of text.matchAll(ABBREVIATION_AFTER)) if (countsAsDisease(match[1]!, false)) return true;
  return false;
}

// ---- Sykehusnavn (kun der sammenhengen er helse) --------------------------------------------------------------------------------------------------------

const UNIQUE_HOSPITAL = rx(`${B}(?:på|fra|til|ved|hos|i)\\s+(?:rikshospitalet|radiumhospitalet|ahus)${E}`);
/** Navn som også er stedsnavn (stadion, gate): kreves sammen med et helseord. */
const CAMPUS_HOSPITAL = rx(
  `${B}(?:på|fra|til|ved|hos)\\s+(?:ullevål|lovisenberg|diakonhjemmet|unn|st\\.?\\s?olavs|haraldsplass|kalnes|volvat|aleris)${E}(?!\\s*(?:stadion|stadium|hageby|gate|gata|plass|vei|veg))`,
  "gi"
);
/** Navn som også er etternavn eller selskap: «fra/til/hos» krever et sterkt helseord. */
const SURNAME_HOSPITAL = rx(`${B}(på|ved|fra|til|hos)\\s+(?:haukeland|aker)${E}(?!\\s+(?:brygge|solutions|asa|bp|biomarine|horizons|carbon))`, "gi");
const CARE_STRONG = rx(`${B}(?:resultat|prøve|innkalling|undersøk|poliklinikk|operert|innlagt|innlagd|pasient|sykepleier)[a-zæøå]*`);
const CARE_ANY = rx(`${B}(?:resultat|prøve|svar|innkalling|undersøk|poliklinikk|avdeling|operasjon|operert|innlagt|innlagd|time|kontroll|behandling|pasient|sykepleier|utredning|akutt)[a-zæøå]*`);
/** Hvor langt foran og bak navnet helseordet kan stå. Begrenset vindu, så tiden er lineær. */
const CARE_WINDOW = 60;

function hospitalSignal(text: string): boolean {
  if (UNIQUE_HOSPITAL.test(text)) return true;
  const near = (match: RegExpMatchArray, care: RegExp): boolean => care.test(text.slice(Math.max(0, match.index! - CARE_WINDOW), match.index! + match[0].length + CARE_WINDOW));
  for (const match of text.matchAll(CAMPUS_HOSPITAL)) if (near(match, CARE_ANY)) return true;
  for (const match of text.matchAll(SURNAME_HOSPITAL)) if (near(match, /^(?:på|ved)$/i.test(match[1]!) ? CARE_ANY : CARE_STRONG)) return true;
  return false;
}

// ---- Gjeld og betalingsproblemer ------------------------------------------------------------------------------------------------------------------------

const DEBT_WORDS = words([
  "betalingsanmerkning[a-zæøå]*", "betalingsmerknad[a-zæøå]*", "betalingsmislighold[a-zæøå]*", "betalingsproblem[a-zæøå]*", "betalingsvansk[a-zæøå]*", "namsmann[a-zæøå]*", "namsfogd[a-zæøå]*",
  "namsmynd[a-zæøå]*", "utleggstrekk[a-zæøå]*", "utleggsforretning[a-zæøå]*", "tvangssalg[a-zæøå]*", "tvangsauksjon[a-zæøå]*", "tvangsinndriv[a-zæøå]*",
  "restskatt[a-zæøå]*", "kreditor(?:en|er|ene)?", "avdrag(?:et|ene)?", "(?:forbruks|bil|bolig|bustad|studie|refinansierings|oppussings|kreditt|mikro|sms-?|kvikk?|små)lån[a-zæøå]*",
  "(?:studie|bil|bolig|bustad|forbruks|skatte|husleie|husleige|bidrags|privat|spille)gjeld[a-zæøå]*", "bailiffs?", "overdraft", "repossess[a-z]*", "debt[- ]collect[a-z]*",
  "gambling\\s+debts?", "microloans?", "wage[-\\s]?garnish[a-z]*", "garnishments?"
]);

const OWE = "(?:skylder|skyldte|skyldt|skyldar|skuldar|skulda|skyldig|skuldig|owes|owed|owing|owe)";
const MAGNITUDE = "(?:hundre\\s*tusen|tusen|million(?:er|ar)?|milliard(?:er|ar)?|thousand|grand)(?!\\s+takk)";
const UNIT = "(?:kr|kroner|nok|,-|k|tusen|mill|millioner|million|mrd|euro|eur|usd|dollars?|pund|hundre|grand|thousand|spenn|tusenlapp(?:er|ar)?|hundrelapp(?:er|ar)?)";
/** Et tall etter «i/fra/siden/…» er et årstall, og etter «PR», «port», «sak», «issue», «linje» osv. en henvisning; uten enhet bak er ingen av dem beløp. */
const REFERENCE_WORD = "i|fra|siden|før|etter|in|since|from|pr|port|sak|saken|issue|ticket|linje|line|mr|task|oppgave|side|page|rad|nr\\.?";
const NOT_AFTER_REFERENCE = `(?<!(?<![a-zæøå])(?:${REFERENCE_WORD})\\s{1,3})`;
/** Et årstall etter «the» («the 2024 team») er ikke et beløp; alle andre tall etter «the» er det («the 12,000», «the 12000»). */
const NOT_A_YEAR_AFTER_THE = "(?!(?<=(?<![a-zæøå])the\\s{1,3})(?:19|20)\\d\\d(?!\\d))";
/** Et beløp: valutategn, tall med tusenskille eller fire sifre (se over), tall med enhet (også «45 000 kroner» etter et henvisningsord), eller en størrelsesorden. «2 øl» og «tusen takk» er ikke beløp. */
const AMOUNT = `(?:[€$£]\\s?\\d|\\d{1,3}(?:[ .\\u00a0,]\\d{3})+\\s?${UNIT}${E}|${NOT_AFTER_REFERENCE}\\d{1,3}(?:[ .\\u00a0,]\\d{3})+|${NOT_AFTER_REFERENCE}${NOT_A_YEAR_AFTER_THE}\\d{4,}|\\d+(?:[.,]\\d+)?\\s?${UNIT}${E}|${MAGNITUDE}${E})`;
/** Ord mellom «skylder» og beløpet (også navn med aksenter). */
const NAME_WORD = "[a-zæøåàâäáéèêëíìîïóòôöúùûüçñ'’.-]+";
/** Husleie (bokmål og nynorsk). */
const RENT = "husle(?:ie|ia|ige|iga)";
/** «dårlig råd fra <kilde>» om tips (ord som begynner slik). Alt annet etter «fra» («neste måned», «mandag», «påske») er egen trang økonomi. */
const ADVICE_SOURCE = "(?:konsulent|rådgiver|rådgjever|bank|advokat|sjef|kollega|venn|nabo)";

const DEBT_PHRASES: readonly RegExp[] = [
  rx(`${B}${OWE}(?:\\s+${NAME_WORD}){0,4}?\\s+${AMOUNT}`),
  rx(
    `${B}${OWE}\\s+(?:(?:meg|deg|oss|dem|him|her|us|them)\\s+)?(?:(?:mye|masse|noen|litt|en\\s+del|a\\s+lot\\s+of)\\s+)?(?:penger|pengar|money|banken|skatteetaten|skattemyndighetene|nav|husbanken|staten|kommunen|skatt|${RENT}[a-zæøå]*|bidrag|the\\s+(?:bank|irs|tax\\s+office))${E}`
  ),
  rx(`${B}(?:in|my|our|his|her|their)\\s+debts?${E}`),
  rx(`${B}(?:credit[- ]?card|student|consumer|personal|household|payday)\\s+(?:debt|loans?)${E}`),
  rx(`${B}(?:(?:my|our|his|her|car|home|bank)\\s+loans?|(?:took|take|taken|taking)\\s+(?:out\\s+)?a\\s+loan)${E}`),
  // etterslep og manglende betaling («behind on the payments API» og «betalingsløsningen» er programvare; bare på samme linje, ellers kunne neste linje skjule utsagnet)
  rx(
    `${B}(?:(?:behind\\s+(?:on|with)|(?:can(?:not|'t|’t)|struggling\\s+to|unable\\s+to)\\s+(?:pay|afford))\\s+(?:(?:my|the|our)\\s+)?(?:rent|bills?|payments?|loans?)|can(?:not|'t|’t)\\s+make\\s+(?:(?:my|our)\\s+(?:rent|bills?|payments?|loans?)|(?:the\\s+)?rent)|(?<=(?<![a-z])(?:i|we)\\s{1,3})can(?:not|'t|’t)\\s+make\\s+(?:the\\s+)?(?:(?:loan|mortgage|car)\\s+)?(?:bills|payments))${E}(?![ \\t-]{0,3}(?:api|service|integration|gateway|module|system|page|flow|feature|branch|processing|processor|platform|endpoint|docs?|code|pipeline|project|team|form|refactor|migration))`
  ),
  rx(`${B}(?:jeg|eg|vi|me)\\s+(?:klarer|greier|klarar|klarte|greide|greidde)\\s+(?:ikke|ikkje)\\s+(?:å\\s+)?betal[ea]`),
  rx(
    `${B}(?:jeg|eg|vi|me)\\s+(?:kan|får)\\s+(?:ikke|ikkje)\\s+betal[eat]\\s+(?:(?:for|inn)\\s+)?(?:(?:alle|noen)\\s+)?(?:${RENT}[a-zæøå]*|(?:regning|rekning)(?:en|ene|a|er|ar|ane)?|strøm(?:men|regning[a-zæøå]*)?|termin(?:en|ar|ane|ene)?|skatt(?:en)?)${E}`
  ),
  rx(`${B}(?:ikke|ikkje)\\s+(?:råd|penger|pengar)\\s+til\\s+(?:å\\s+betal[ea]\\s+)?(?:${RENT}[a-zæøå]*|(?:regning|rekning)[a-zæøå]*|strøm(?:men|regning[a-zæøå]*)?|mat(?:en)?)${E}`),
  rx(
    `${B}(?:ligg(?:er)?|heng(?:er)?|er)\\s+(?:(?:litt|langt|godt|veldig|ganske|skikkelig|helt|fortsatt|så)\\s+){0,3}(?:etter|bakpå|bak|på\\s+etterskudd)\\s+med\\s+(?:(?:alle|noen|nokre|flere|fleire|mange|de|en\\s+del|ein\\s+del)\\s+)?(?:${RENT}n?|(?:strøm|mobil|telefon)(?:regning|rekning)[a-zæøå]*|nedbetaling(?:en|a)?|leia|leien|(?:betaling|regning|rekning)(?:en|a|ane|ene|er|ar)?|(?:regnings|reknings)(?:bunk|haug)[a-zæøå]*|betalings(?:plan|frist|avtale)[a-zæøå]*|betalingsforplikt(?:else|ing)[a-zæøå]*)${E}`
  ),
  rx(`${B}${RENT}n?\\s+(?:er\\s+)?(?:ikke|ikkje)\\s+(?:betalt|betala)${E}`),
  // økonomiske problemer
  rx(`${B}${PERSON}\\s+(?:er|var|blir|ble|blei|vart|har\\s+vært|har\\s+blitt|har\\s+vore|har\\s+vorte)\\s+(?:(?:helt|så|litt|ganske|skikkelig)\\s+)?blakk(?:e)?${E}(?!\\s+i\\s+(?:hodet|toppen))`),
  rx(`${B}${PERSON}\\s+(?:har|hadde|har\\s+hatt|har\\s+fått)\\s+(?:(?:så|veldig)\\s+)?(?:kjempe)?dårl(?:ig|eg)\\s+råd(?!\\s+til\\s+å(?!\\s+betal[ea]))${E}(?!\\s+fra\\s+(?:(?:en|ei|ein)\\s+)?${ADVICE_SOURCE})`),
  rx(`${B}${PERSON}\\s+(?:sliter|slet|har\\s+slitt|er\\s+bakpå)\\s+(?:(?:litt|så|mye|veldig)\\s+)?økonomisk${E}`),
  rx(`${B}(?:endene\\s+til\\s+å\\s+møtes|(?:make|making)\\s+ends\\s+meet|paycheck\\s+to\\s+paycheck)${E}`),
  rx(`${B}(?:overtrukket\\s+(?:(?:min|mi|mitt)\\s+)?(?:konto|brukskonto)(?:en)?|overtrekk\\s+på\\s+konto(?:en)?)${E}`),
  rx(`${B}(?:regningene|regningane|rekningane|rekningar)\\s+(?:hoper|hauger|hopar|haugar)\\s+seg\\s+opp${E}`),
  rx(`${B}(?:i'm|i’m|i\\s+am|we're|we’re|we\\s+are|i\\s+was|we\\s+were|i've\\s+been|i’ve\\s+been|we've\\s+been|we’ve\\s+been)\\s+(?:(?:so|really|completely|totally|flat|dead|still|pretty|almost|basically)\\s+){0,2}(?:broke|skint)(?![a-z])(?!\\s+(?:up|down|into|in\\s+(?:as|to|by))(?![a-z]))`),
  rx(`${B}(?:i\\s+(?:went|am\\s+going)|we\\s+(?:went|are\\s+going)|(?:i'm|i’m|we're|we’re)\\s+going)\\s+broke(?![a-z])`),
  // konkurs (egen) og avslag på kreditt
  rx(`${B}(?:personlig|privat)\\s+konkurs`),
  rx(`${B}konkurs\\s+(?:personlig|privat)${E}`),
  rx(`${B}(?:jeg|eg)\\s+(?:(?:har|er|vart)\\s+)?(?:gått|gikk|går|blitt\\s+slått|slått|vorte\\s+slått)\\s+konkurs`),
  rx(`${B}(?:slå|slått)\\s+(?:meg|oss)\\s+konkurs`),
  rx(`${B}begjær(?:t|te|e|er)?\\s+(?:meg|oss)\\s+konkurs`),
  rx(`${B}(?:my|our)\\s+(?:personal\\s+)?bankruptcy${E}`),
  rx(`${B}(?:i'm|i’m|i\\s+am|we're|we’re|we\\s+are)\\s+(?:(?:now|basically|almost)\\s+)?bankrupt(?![a-z])`),
  rx(
    `${B}fil(?:e|es|ed|ing)(?<!(?:company|firm|supplier|vendor|customer|client|retailer|chain|business|startup)\\s{1,3}(?:(?:has|have|is|had)\\s{1,3})?fil(?:e|es|ed|ing))\\s+for\\s+(?:(?:personal|chapter\\s+(?:7|13))\\s+)?bankruptcy`
  ),
  rx(
    `${B}(?:banken|bank|kredittselskapet|långiveren|långivaren)(?:\\s+(?:min|mi|vår))?\\s+(?:har\\s+)?(?:avslo|avslår|avslått|nektet|nekter|nekta|avviste|avviser|avvist|sa\\s+nei\\s+til)\\s+(?:(?:meg|oss)\\s+)?(?:(?:en\\s+)?søknad(?:en)?\\s+(?:(?:min|mi|vår)\\s+)?om\\s+)?(?:(?:et|en|ei|mer)\\s+)?(?:kreditt|refinansiering|overtrekk)${E}`
  ),
  rx(`${B}avslag\\s+på\\s+(?:søknaden\\s+(?:(?:min|mi|vår)\\s+)?om\\s+)?(?:kreditt|refinansiering)${E}`),
  rx(`${B}(?:ble|blei|vart|blir|er\\s+blitt|har\\s+blitt|har\\s+vorte|er\\s+vorte)\\s+nekt(?:et|a)\\s+(?:kreditt|refinansiering)${E}`),
  rx(`${B}(?:fikk|får|fekk)\\s+(?:ikke|ikkje)\\s+(?:(?:innvilget|godkjent)\\s+)?(?:kreditt|refinansiering)${E}(?!\\s+for\\s)`),
  rx(`${B}(?:bank|lender)\\s+(?:has\\s+)?(?:declined|denied|refused|rejected|turned(?:\\s+(?:me|us|him|her))?\\s+down)\\s+(?:(?:me|us|my|our|him|her)\\s+)?(?:(?:a|an|the|for)\\s+){0,2}(?:credit|loan|mortgage)${E}`),
  rx(`${B}(?:i|we)\\s+(?:was|got|were|have\\s+been)\\s+(?:denied|refused|declined|turned\\s+down\\s+for)\\s+(?:(?:a|an)\\s+)?(?:credit|loan|mortgage)${E}`),
  rx(`${B}(?:my|his|her)\\s+credit\\s+(?:application\\s+)?(?:(?:was|got|has\\s+been)\\s+)?(?:declined|denied|rejected|refused)${E}`),
  // lønnstrekk (engelsk; norsk «utleggstrekk» står i ordlisten)
  rx(`${B}(?:wages?|salary|paycheck|pay\\s?check)\\s+(?:(?:is|are|was|were|got|gets|being|will\\s+be|has\\s+been|have\\s+been)\\s+){0,3}garnish(?:ed|ment)`),
  rx(`${B}garnish(?:ed|es|ing)?\\s+(?:my|his|her|our|their)\\s+(?:wages?|salary|paycheck|pay)${E}`),
  // betalingskrav og terminbeløp
  rx(`${B}(?:husbanken|nav|skatteetaten|banken|kemneren)\\s+krev(?:er)?\\s+(?:at\\s+(?:vi|jeg|eg|me)\\s+betal(?:er|ar)|tilbake(?:betaling)?|penger)${E}`),
  rx(`${B}keep(?:ing)?\\s+up\\s+with\\s+(?:(?:my|our|the)\\s+)?(?:(?:car|loan|rent)\\s+)?payments?${E}`)
];

/**
 * Frasene slås sammen til ett uttrykk hver: ett gjennomløp av teksten i stedet for ett per frase (målt: omtrent halvert tid for frasene). Alle må bruke flagget «i» (standard i `rx`) og ingen tilbakereferanser.
 * Felles ordstart (`B`) står én gang foran alle frasene som begynner med den: posisjoner midt i et ord avvises uten å prøve alternativene. Krever at ingen slik frase har `|` på øverste nivå.
 */
const anyOf = (patterns: readonly RegExp[]): RegExp => {
  const sources = patterns.map((pattern) => pattern.source);
  const atWordStart = sources.filter((source) => source.startsWith(B)).map((source) => source.slice(B.length));
  return rx([`${B}(?:${atWordStart.join("|")})`, ...sources.filter((source) => !source.startsWith(B))].join("|"));
};
const HEALTH_PHRASE = anyOf(HEALTH_PHRASES);
const DEBT_PHRASE = anyOf(DEBT_PHRASES);

/** De store sammensatte uttrykkene. Testen holder hvert av dem under 20 000 tegn (se over). */
export const COMBINED_PATTERNS: readonly RegExp[] = [MEDICINE, MEDICINE_CLASSES, CONDITION_WORDS, FINDING_PHRASE, HEALTH_PHRASE, DEBT_WORDS, DEBT_PHRASE];

/** Utsagn om sykdom, behandling, undersøkelser eller legemidler. */
export function healthSignal(text: string): boolean {
  const cleaned = withoutIdioms(text);
  return (
    MEDICINE.test(cleaned) || MEDICINE_CLASSES.test(cleaned) || CONDITION_WORDS.test(cleaned) || FINDING_PHRASE.test(cleaned) || HEALTH_PHRASE.test(cleaned) || abbreviationSignal(cleaned) || hospitalSignal(cleaned)
  );
}

/** Utsagn om gjeld og betalingsproblemer. */
export function debtSignal(text: string): boolean {
  return DEBT_WORDS.test(text) || DEBT_PHRASE.test(text);
}
