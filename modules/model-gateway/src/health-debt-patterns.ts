/**
 * WP-SENS1 (personvern, D-378): helse- og gjeldsutsagn i hverdagsspråk (bokmål, nynorsk, engelsk). Rene ord- og frasemønstre; ingen modell, nettverk eller avhengighet.
 * Supplerer stikkordene i `content-sensitivity.ts` og kan kun HEVE nivået.
 *
 * LINEÆRT: hvert mønster som begynner med `*`, `+` eller `\d+` står bak en lookbehind mot samme tegnklasse, så det bare prøves fra starten av et ord eller tall. Uten den blir en lang sammenhengende
 * bokstav- eller tallrekke kvadratisk (testet i `test/q52-known-gaps.test.ts`).
 *
 * Legemiddelnavnene (merkenavn og virkestoff) er IKKE kontrollert mot et legemiddelregister (`NOT VERIFIED`), og listen er ikke fullstendig.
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
  "viagra", "sildenafil", "cialis", "tadalafil", "imigran", "sumatriptan", "maxalt", "aimovig", "metotreksat", "methotrexate", "humira", "enbrel", "champix", "mysimba"
];
/**
 * Endelser og sammensetninger («Ozempicpennen», «Concertaen»). BEVISST ingen fri `[a-zæøå]*`: «kodein» ville da truffet «kodeinnsjekk», «morfin» «morfing» og «lyrica» «lyrical».
 */
const MEDICINE_ENDING = "(?:-?(?:penn|sprøyte|sprøyta|kur|tablett|dose|resept|behandling)[a-zæøå]*|en|er|ene|s|et)?";
const MEDICINE = rx(`${B}(?:${MEDICINE_NAMES.join("|")})${MEDICINE_ENDING}${E}`);
/** Legemiddelklasser der sammensetninger alltid er legemidler. */
const MEDICINE_CLASSES = words([
  "[a-zæøå]*medisin[a-zæøå]*", "antibioti[a-z]*", "kortison[a-zæøå]*", "penicillin[a-zæøå]*", "smertestillende", "blodfortynnende", "p-(?:pille|sprøyte|stav|plaster)[a-zæøå]*", "sovepille[a-zæøå]*", "sovetablett[a-zæøå]*", "cellegift[a-zæøå]*", "antidepressants?"
]);

// ---- Helseord (tilstander, behandlere, undersøkelser) ---------------------------------------------------------------------------------------------------

const CONDITION_WORDS = words([
  // nynorsk
  "sjukdom[a-zæøå]*", "sjukehus[a-zæøå]*", "sjuke?meld[a-zæøå]*", "sjukefråvær[a-zæøå]*", "sykefravær[a-zæøå]*", "lækjar[a-zæøå]*", "tannlækjar[a-zæøå]*",
  // behandlere og tjenester
  "legevakt[a-zæøå]*", "(?:hud|øye|barne|bedrifts|turnus|spesial|kreft)lege(?:n|r|ne|s)?", "gynekolog[a-zæøå]*", "(?:uro|kardio|nevro|onko|revmato|endokrino|allergo)log[a-zæøå]*", "ortoped[a-zæøå]*",
  "fysio(?:terapeut|terapi)[a-zæøå]*", "kiropraktor[a-zæøå]*", "manuellterapeut[a-zæøå]*",
  // tilstander
  "hjerte(?:infarkt|attakk|svikt|flimmer|problem)[a-zæøå]*", "hjerne(?:slag|svulst|rystelse)[a-zæøå]*", "svulst(?:en|er|ene)?", "epilep(?:si|sy|t)[a-zæøå]*", "autis(?:me|men|m|t|ten|tisk|tiske|tic)",
  "schizofreni[a-zæøå]*", "schizophren[a-z]*", "spiseforstyrr[a-zæøå]*", "anore(?:ksi|xi)[a-zæøå]*", "bulimi[a-zæøå]*", "selvskad[a-zæøå]*", "selvmords(?:tank|forsøk)[a-zæøå]*", "suicidal",
  "demens(?:en|syk[a-zæøå]*)?", "alzheimer[a-z]*", "fibromyalgi[a-z]*", "endometriose[a-z]*", "psoriasis", "eksem(?:et)?", "(?:ledd|slitasje)gikt[a-zæøå]*", "artros[a-zæøå]*", "artritt[a-zæøå]*",
  "[a-zæøå]*betennelse[a-zæøå]*", "influensa[a-z]*", "omgangssyke[a-zæøå]*", "(?:mage|rygg|bryst|nerve)smerte[a-zæøå]*", "stoffskifte[a-zæøå]*",
  "spontanabort[a-zæøå]*", "ivf(?![-\\s]?(?:flat|pq|index|indeks))", "prøverørs[a-zæøå]*", "menstruasjon[a-zæøå]*", "overgangsalder[a-zæøå]*", "eggløsning[a-zæøå]*", "(?:rus|alkohol)(?:avheng|misbruk|problem|isme)[a-zæøå]*",
  // prøver, undersøkelser og innleggelse
  "prøvesvar[a-zæøå]*", "innleggelse[a-zæøå]*", "biopsi[a-zæøå]*", "biopsy", "(?:kolo|gastro)skopi[a-zæøå]*",
  // sammensatte ord («brystkreft», «fødselsdepresjon», «kjønnssykdom»): ordgrensemønstrene i content-sensitivity ser ikke inn i dem. Krefttyper står navngitt: et fritt forledd ville også truffet «bekreft»
  "(?:bryst|lunge|prostata|hud|føflekk?|tarm|tykktarm|endetarm|livmor|livmorhals|eggstokk?|testikkel|lever|nyre|mage|magesekk?|blære|bukspyttkjertel|skjoldbruskkjertel|lymfe|lymfekjertel|blod|hjerne|bein|hals|spiserør|munn)kreft(?:en|ene|ens)?",
  "[a-zæøå]+depresjon[a-zæøå]*", "[a-zæøå]+allergi[a-zæøå]*", "(?!barne)[a-zæøå]+(?:sykdom|sjukdom)[a-zæøå]*", "(?:sukker|kysse)syke[a-zæøå]*",
  "(?:urinveis|lunge|hals|øre|øye|bihule|sopp|blod|tarm|virus|bakterie|mage)infeksjon[a-zæøå]*", "(?:bein|arm|ankel|hofte|håndledds?)brudd[a-z]*",
  "(?:kne|hofte|hjerte|rygg|bypass|keiser|kreft|blindtarm|skulder|øye|nese|prostata)operasjon[a-zæøå]*", "(?:stråle|hormon|immun)(?:behandling|terapi)[a-zæøå]*",
  // øvrige behandlings- og plageord
  "keisersnitt[a-zæøå]*", "dialyse[a-zæøå]*", "narkose[a-zæøå]*", "(?<!digital\\s)avrusning[a-zæøå]*", "deprimert(?:e)?", "panikk(?:anfall|angst|lidelse)[a-zæøå]*", "søvn(?:apn|problem|vansk)[a-zæøå]*",
  "blodsukker[a-zæøå]*", "utbrenthet[a-z]*", "mensen", "(?<!(?:rent|politisk|kommersielt|karriere)[-\\s])selvmord(?:et|ene)?(?!\\s+å\\s)", "(?:laktose|gluten)intoleran[a-z]*", "cøliaki[a-z]*", "diaré(?:en)?", "svimmelhet[a-z]*", "halsbrann[a-z]*", "forstoppelse[a-z]*",
  // engelsk
  "hepatitis", "tumou?rs?", "miscarriage", "asthma", "migraines?", "pregnan(?:t|cy)", "chemo(?:therapy)?", "anxiety", "psychiatr(?:ist|y|ic)", "psychologist", "psychotherap[a-z]*", "physiotherap[a-z]*",
  "surgeon", "diabetic", "cholesterol", "blood\\s+pressure", "blood\\s+tests?", "mental\\s+health", "sick\\s+(?:leave|note)", "allergy", "(?:back|chest|stomach)\\s+(?:pain|ache)",
  "insomnia", "sleep\\s+apn(?:ea|oea)", "(?:hip|knee)\\s+(?:replacement|surgery)", "fertilit(?:y|et)[a-zæøå]*", "cpap", "(?:colono|gastro|endo)scopy", "bipolar(?![-\\s]?(?:transistor|junction|stepper))",
  "(?:sinus|urinary|chest|ear|yeast|bladder|kidney)\\s+infection", "prescribed\\s+(?:me|him|her)"
]);

// ---- Fraser (kun sammen med sammenheng) -----------------------------------------------------------------------------------------------------------------

const PERSON =
  "(?:jeg|eg|hun|ho|han|vi|de|mamma|pappa|mora|mor|faren|far|kona|mannen|sønnen|datteren|dattera|samboeren|kjæresten|broren|søsteren|søstera|bestemor|bestefar|barnet|ungen)(?:\\s+(?:min|mi|mitt|mine|hans|hennes))?";
/** «fikk påvist» brukes også om feil i kode og skader på bygg: slike funn er ikke helse. */
const NOT_A_HEALTH_FINDING =
  "(?!\\s+(?:(?:en|et|ei|noen|flere)\\s+)?(?:at(?![a-zæøå])|[a-zæøå-]*(?:feil|bug|avvik|mangel|mangl|sårbarhet|svakhet|problem|lekkasje|fukt|mugg|råte|asbest|radon|skadedyr|veggdyr|kakerlakk|sprekk)|skade[a-zæøå]*\\s+på\\s+(?:bil|tak|hus|vegg|bygg|leilighet|telefon|skjerm|båt|disk|utstyr)))";
const INJ_VERB = "(?:ta|tar|tek|tok|tatt|teke|sette|setter|set|satte|satt|få|får|fikk|fekk|fått|glemt|glemte|gløymt|gløymde)";
const DETERMINER = "(?:meg|seg|deg|en|ei|de|den|det|sin|sine|to|tre|ny|nye|ukentlig|ukentlige|daglig|daglige)";
const MG = "(?:mg|mcg|µg|mikrogram|milligram)";
const BODY = "(?:magen|låret|rumpa|armen|skulderen|kneet|knærne|hofta|hoften|ryggen|øyet|hodet|nakken|foten|føttene|hånda|halsen|brystet|hjernen|nesen|ankelen)";
/** «en dose av nyheter» / «my daily dose of coffee» er ikke medisin (navngitte legemidler fanges uansett). */
const NOT_A_DOSE_OF = "(?!\\s+(?:of|av|med)\\s)";

const HEALTH_PHRASES: readonly RegExp[] = [
  // diagnose og påvisning
  rx(`${B}(?:fikk|får|fått|fekk)\\s+(?:(?:nylig|nettopp|endelig|også)\\s+)?(?:påvist|diagnostisert|konstatert)${E}${NOT_A_HEALTH_FINDING}`),
  rx(`${B}(?:diagnostisert\\s+med|tested\\s+positive\\s+for|testet\\s+positivt?\\s+(?:på|for))${E}`),
  rx(`${B}${PERSON}\\s+(?:har\\s+)?(?:er|ble|blei|vart|var|blitt|vorte)\\s+diagnostisert${E}`),
  // injeksjoner
  rx(`${B}${INJ_VERB}\\s+(?:${DETERMINER}\\s+){0,3}(?:sprøyte(?:n|r|ne)|injeksjon(?:en|er|ene|ar|ane)?)${E}(?!\\s+(?:av|med)\\s)`),
  rx(`${B}${INJ_VERB}\\s+(?:${DETERMINER}\\s+){0,2}(?:en|ei)\\s+sprøyte${E}`),
  rx(`${B}(?:sprøyte(?:n|r|ne)?|sprøyta)\\s+(?:mi|min|mine)${E}`),
  rx(`${B}(?:mi|min|mine)\\s+(?:(?:ukentlige|daglige)\\s+)?(?:sprøyte(?:n|r|ne)?|sprøyta|injeksjon(?:en|er|ene)?)${E}`),
  rx(`${B}(?:sprøyte(?:n|r|ne)?|sprøyta|injeksjon(?:en|er|ene)?)\\s+(?:i|på)\\s+${BODY}${E}`),
  rx(`${B}(?:my|his|her)\\s+(?:(?:weekly|daily|monthly)\\s+)?injections?${E}(?!\\s+(?:vulnerab|flaw|attack|framework|pattern|container|point))`),
  rx(`${B}injections?\\s+(?:in|into)\\s+(?:my|his|her|the)\\s+(?:knee|thigh|arm|stomach|back|hip|shoulder|eye|spine)${E}`),
  // dosering og piller
  rx(`${B}(?:dosen|doseringen|doseringa|dosering|dose)\\s+(?:min|mi|mine)${E}${NOT_A_DOSE_OF}`),
  rx(`${B}(?:min|mi|mine|my)\\s+(?:(?:nye|daglige|daily|new)\\s+)?(?:dose|dosen|dosering|dosage|doses)${E}${NOT_A_DOSE_OF}`),
  rx(`${B}(?:dose|dosen|dosage)\\s+(?:(?:opp|ned|up|down)\\s+)?(?:til|to)\\s+\\d+(?:[.,]\\d+)?\\s?${MG}${E}`),
  rx(`${B}(?:tar|tek|tok|tatt|får|fikk|bruker|brukar|take|takes|taking|took)\\s+(?:(?:ca\\.?|omtrent|en|to|tre|halv|ny|nye|about)\\s+){0,2}\\d+(?:[.,]\\d+)?\\s?${MG}${E}`),
  rx(`(?<![0-9.,])\\d+(?:[.,]\\d+)?\\s?${MG}\\s+(?:daglig|dagleg|om\\s+(?:dagen|morgenen|kvelden|natta|natten)|i\\s+døgnet|per\\s+dag|a\\s+day|daily|before\\s+bed)${E}`),
  rx(`${B}(?:tar|tek|tok|tatt|glemt|glemte|gløymt|gløymde)\\s+(?:(?:en|ei|to|tre|mine|mi|min|sine|de)\\s+){0,2}(?:tabletter|tablettene|tablettane|pille(?:r|n|ne)?|pillar|pillane|(?:en|ei)\\s+tablett)${E}`),
  rx(`${B}(?:tablettene|tablettane|pillene|pillane|pillen)\\s+(?:mine|mi|min)${E}`),
  rx(`${B}(?:my|his|her)\\s+(?:pills|meds)${E}`),
  // henvisning, innleggelse, undersøkelser, operasjon
  rx(`${B}(?:(?:henvisning|tilvising)(?:en|er|ene|a)?\\s+til|henvist\\s+til|tilvist\\s+til)\\s+(?:(?:en|ein)\\s+)?(?:spesialist|poliklinikk|røntgen|dps|bup)${E}`),
  rx(`${B}(?:referral|referred)\\s+to\\s+(?:(?:a|an|the)\\s+)?(?:specialist|cardiologist|dermatologist|neurologist|gyn(?:a)?ecologist|clinic)${E}`),
  rx(`${B}${PERSON}\\s+(?:er|var|ble|blei|vart|ligger|har\\s+vært|har\\s+blitt|har\\s+vore)\\s+(?:nettopp\\s+)?(?:innlagt|innlagd)${E}`),
  rx(`${B}${PERSON}\\s+(?:er|var|ble|blei|vart|ligger|har\\s+vært|har\\s+blitt|har\\s+vore)\\s+lagt\\s+inn\\s+(?:på|ved)\\s+(?:klinikk|avdeling)(?:en)?${E}`),
  rx(`${B}(?:innlagt|innlagd|lagt\\s+inn)\\s+(?:på|ved)\\s+(?:psykiatrisk|akutt(?:en)?|intensiv[a-zæøå]*)${E}`),
  rx(`${B}(?:admitted\\s+to\\s+(?:the\\s+)?(?:clinic|ward|emergency|icu)|(?:in|at|to|from)\\s+(?:the\\s+|a\\s+)?hospital(?!\\s+(?:tender|project|contract|procurement)))${E}`),
  rx(`${B}(?:mr|ct)(?:-(?:undersøkelse|bilder?|time|skanning|svar)[a-zæøå]*|\\s+av\\s+${BODY})${E}`),
  rx(`${B}(?:ultralyd(?:time|undersøkelse)[a-zæøå]*|til\\s+ultralyd|ultralyd\\s+av\\s+(?:${BODY}|livet|leveren|nyrene|fosteret|babyen))${E}`),
  rx(`${B}(?:røntgen(?:bild|undersøk|time)[a-zæøå]*|røntgen\\s+av)${E}`),
  rx(`${B}(?:ble|blei|vart|blir|er\\s+blitt|har\\s+blitt)\\s+operert${E}`),
  rx(`${B}${PERSON}\\s+(?:skal|må)\\s+(?:bli\\s+)?(?:opereres|opererast|operert)${E}`),
  rx(`${B}operert\\s+(?:i|for)\\s+(?:${BODY}|brokk|blindtarmen)${E}`),
  rx(`${B}(?:(?:had|having|need(?:s|ed)?|after|my|before)\\s+(?:a\\s+)?surgery|surgery\\s+on\\s+(?:my|his|her))${E}`),
  // syk, smerter, feber
  rx(`${B}${PERSON}\\s+(?:er|var|blir|ble|blei|vart|har\\s+vært|har\\s+vore|har\\s+blitt|ligger)\\s+(?:(?:litt|ganske|veldig|fortsatt|også|skikkelig|nettopp)\\s+)?(?:syk|sjuk|syke|sjuke|dårlig\\s+i\\s+magen)${E}(?!\\s+(?:av\\s+(?:det|at)))`),
  rx(`${B}(?:har|hadde|får|fikk|hatt)\\s+(?:(?:så|litt|veldig|mye)\\s+)?vondt\\s+i\\s+${BODY}${E}`),
  rx(`${B}(?:har|hadde|får|fikk|med)\\s+(?:(?:høy|litt)\\s+)?feber${E}`),
  rx(`${B}(?:har|hadde|får|fikk|med|plaget\\s+av)\\s+(?:(?:en|mye|så|litt|kraftig|vond)\\s+){0,2}hodepine[a-zæøå]*`),
  rx(`${B}(?:have|has|had|having|got|with)\\s+(?:(?:a|bad|terrible|another)\\s+){0,2}headaches?${E}`),
  rx(`${B}(?:(?:i'm|i’m|i\\s+am|i've\\s+been|i’ve\\s+been|i\\s+have\\s+been|he\\s+is|she\\s+is|he's|she's)\\s+(?:(?:really|very|quite|still|so)\\s+)?sick(?!\\s+(?:of|and\\s+tired))|called\\s+in\\s+sick|feeling\\s+sick)${E}`),
  rx(`${B}(?:i'm|i’m|i\\s+am|feel(?:ing|s)?|been)\\s+(?:(?:really|very|so)\\s+)?depressed${E}`),
  rx(`(?<!great\\s)depressions?(?![a-zæøå])(?!\\s+era)`),
  rx(`${B}(?:had|has|having|suffered)\\s+a\\s+(?:stroke|heart\\s+attack|seizure|fever)${E}`),
  rx(`${B}(?:(?:my|the|a)\\s+doctor(?!\\s+(?:strike|who))|doctor['’]s\\s+(?:appointment|note)|gp\\s+appointment)${E}`),
  rx(`${B}(?:my|his|her)\\s+health${E}(?!\\s+(?:check|endpoint|probe|status|monitor|dashboard))`),
  // egen kropp og psyke
  rx(`${B}${PERSON}\\s+(?:er|var|ble|blei|har\\s+blitt|føler\\s+(?:meg|seg))\\s+(?:(?:helt|så|litt|ganske|veldig)\\s+)?utbrent${E}`),
  rx(`${B}(?:har|hadde|får|fikk)\\s+(?:(?:hatt|litt|så|mye)\\s+){0,2}kvalme${E}`),
  rx(`${B}${PERSON}\\s+(?:har\\s+brukket|brakk)\\s+(?:(?:begge|min|mi)\\s+)?(?:armen|beinet|foten|håndleddet|ankelen|ribbeinet|nesen|fingeren|tåa|nakken|hånda)${E}`),
  rx(`${B}(?:har|hadde|kjent|kjente|kjenner|fant|oppdaget|fått)\\s+(?:en\\s+)?kul\\s+(?:i|på)\\s+(?:brystet|brystene|halsen|magen|armhulen|testikkelen|lysken|nakken)${E}`),
  rx(`${B}${PERSON}\\s+(?:har|hadde|fått)\\s+(?:en\\s+)?infeksjon${E}`),
  rx(`${B}(?:ta|tar|tatt|tok)\\s+(?:mitt\\s+(?:eget\\s+)?liv|livet\\s+mitt|sitt\\s+(?:eget\\s+)?liv|livet\\s+sitt)${E}`),
  rx(`${B}(?:jeg|eg|hun|ho|han|mamma|pappa)\\s+(?:skal|må)\\s+(?:ha|gjennomgå|inn\\s+(?:på|til))\\s+(?:en\\s+)?operasjon(?:en)?${E}`)
];

// ---- Sykdomsforkortelser (kun med sammenheng) -----------------------------------------------------------------------------------------------------------

const ABBREVIATION = "(MS|KOLS|IBS|IBD|PTSD|OCD|ME|ALS|BPD|PCOS)";
const NOT_SOFTWARE = "(?![-\\s]?(?:teams|office|word|excel|windows|sql|365|paint|azure|graph|access|outlook|exchange|konto|lisens|nummer|account|licen[cs]e|number|dos|defender|entra|visio|project|edge|store))";
/** Sammenhenger som alene viser at forkortelsen er en sykdom. (Ordene «diagnose», «medisin» og «symptom» trenger ikke stå her: de låser alene.) */
const STRONG_CONTEXT = "påvist|konstatert|lider\\s+av|lid\\s+av|utred(?:es|et|ast)?\\s+for|behandl(?:es|et|ast)\\s+for|suffer(?:s|ed|ing)?\\s+from";
const WEAK_CONTEXT = "har|hadde|hatt|fikk|får|fått|fekk|sliter\\s+med|slit\\s+med|have|has|had|having|with|my|min|mi|mitt|mine";
const ABBREVIATION_BEFORE = rx(`${B}(${STRONG_CONTEXT}|${WEAK_CONTEXT})\\s+(?:(?:en|litt|kronisk|mild|alvorlig|a|an)\\s+){0,2}${ABBREVIATION}${E}${NOT_SOFTWARE}`, "gi");
const ABBREVIATION_AFTER = rx(`${B}${ABBREVIATION}(?:(?:-en)?\\s+(?:min|mi|mitt)|-(?:utredning|behandling|anfall|attakk)[a-zæøå]*)${E}`, "gi");
const IS_STRONG = rx(`^(?:${STRONG_CONTEXT})$`);

/** «MS», «ME» og «ALS» er også vanlige ord/forkortelser: de teller kun med store bokstaver, eller med en sterk sammenheng («påvist», «lider av», «behandles for» …). */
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
  "restskatt[a-zæøå]*", "kreditor(?:en|er|ene)?", "avdrag(?:et|ene)?", "(?:forbruks|bil|bolig|studie|refinansierings|oppussings|kreditt)lån[a-zæøå]*",
  "(?:studie|bil|bolig|forbruks|skatte|husleie|bidrags|privat)gjeld[a-zæøå]*", "bailiffs?", "overdraft", "repossess[a-z]*", "debt[- ]collect[a-z]*"
]);

const OWE = "(?:skylder|skyldte|skyldt|skyldar|skuldar|skulda|skyldig|owes|owed|owing|owe)";
const MAGNITUDE = "(?:hundre\\s*tusen|tusen|million(?:er|ar)?|milliard(?:er|ar)?|thousand|grand)(?!\\s+takk)";
const UNIT = "(?:kr|kroner|nok|,-|k|tusen|mill|millioner|million|mrd|euro|eur|usd|dollars?|pund|hundre|grand|thousand)";
/** Et beløp: valutategn, tall med tusenskille, fire sifre (ikke et årstall etter «i/fra/siden/…»), tall med enhet, eller en størrelsesorden. «2 øl» og «tusen takk» er ikke beløp. */
const AMOUNT = `(?:[€$£]\\s?\\d|\\d{1,3}(?:[ .\\u00a0,]\\d{3})+|(?<!(?<![a-zæøå])(?:i|fra|siden|før|etter|in|since|from|the)\\s)\\d{4,}|\\d+(?:[.,]\\d+)?\\s?${UNIT}${E}|${MAGNITUDE}${E})`;

const DEBT_PHRASES: readonly RegExp[] = [
  rx(`${B}${OWE}(?:\\s+[a-zæøå'’.-]+){0,4}?\\s+${AMOUNT}`),
  rx(
    `${B}${OWE}\\s+(?:(?:meg|deg|oss|dem|him|her|us|them)\\s+)?(?:(?:mye|masse|noen|litt|en\\s+del|a\\s+lot\\s+of)\\s+)?(?:penger|pengar|money|banken|skatteetaten|skattemyndighetene|nav|husbanken|staten|kommunen|skatt|husle(?:ie|ia)[a-zæøå]*|bidrag|the\\s+(?:bank|irs|tax\\s+office))${E}`
  ),
  rx(`${B}(?:in|my|our|his|her|their)\\s+debts?${E}`),
  rx(`${B}(?:credit[- ]?card|student|consumer|personal|household|payday)\\s+(?:debt|loans?)${E}`),
  rx(`${B}(?:(?:my|our|his|her|car|home|bank)\\s+loans?|(?:took|take|taken|taking)\\s+(?:out\\s+)?a\\s+loan)${E}`),
  rx(`${B}(?:behind\\s+(?:on|with)|can(?:not|'t|’t)\\s+(?:pay|afford))\\s+(?:(?:my|the|our)\\s+)?(?:rent|bills?|payments?|loan)${E}`),
  rx(`${B}(?:jeg|eg|vi)\\s+(?:klarer|greier|klarar|klarte|greide|greidde)\\s+(?:ikke|ikkje)\\s+(?:å\\s+)?betale${E}`),
  rx(`${B}(?:ikke|ikkje)\\s+råd\\s+til\\s+(?:å\\s+betale\\s+)?(?:husle(?:ie|ia)[a-zæøå]*|regning[a-zæøå]*|strøm(?:men|regning[a-zæøå]*)?|mat(?:en)?)${E}`),
  rx(`${B}ligger\\s+(?:etter|på\\s+etterskudd)\\s+med\\s+(?:husleia|husleien|betaling[a-zæøå]*|regning[a-zæøå]*)${E}`),
  rx(`${B}(?:husleia|husleien)\\s+(?:er\\s+)?(?:ikke|ikkje)\\s+betalt${E}`),
  // økonomiske problemer
  rx(`${B}${PERSON}\\s+(?:er|var|blir)\\s+(?:(?:helt|så|litt|ganske|skikkelig)\\s+)?blakk(?:e)?${E}`),
  rx(`${B}${PERSON}\\s+(?:har|hadde)\\s+(?:(?:så|veldig)\\s+)?(?:kjempe)?dårlig\\s+råd(?!\\s+til\\s+å(?!\\s+betale))${E}`),
  rx(`${B}${PERSON}\\s+(?:sliter|slet|har\\s+slitt)\\s+(?:(?:litt|så|mye|veldig)\\s+)?økonomisk${E}`),
  rx(`${B}(?:endene\\s+til\\s+å\\s+møtes|(?:make|making)\\s+ends\\s+meet|paycheck\\s+to\\s+paycheck)${E}`),
  rx(`${B}(?:overtrukket\\s+(?:(?:min|mi|mitt)\\s+)?(?:konto|brukskonto)(?:en)?|overtrekk\\s+på\\s+konto(?:en)?)${E}`),
  rx(`${B}regningene\\s+(?:hoper|hauger)\\s+seg\\s+opp${E}`),
  // betalingskrav og terminbeløp
  rx(`${B}(?:husbanken|nav|skatteetaten|banken|kemneren)\\s+krever\\s+(?:at\\s+(?:vi|jeg|eg)\\s+betaler|tilbake(?:betaling)?|penger)${E}`),
  rx(`${B}keep(?:ing)?\\s+up\\s+with\\s+(?:(?:my|our|the)\\s+)?(?:(?:car|loan|rent)\\s+)?payments?${E}`)
];

/**
 * Frasene slås sammen til ett uttrykk hver: ett gjennomløp av teksten i stedet for ett per frase (målt: omtrent halvert tid for frasene). Alle må bruke flagget «i» (standard i `rx`) og ingen tilbakereferanser.
 */
const anyOf = (patterns: readonly RegExp[]): RegExp => rx(patterns.map((pattern) => pattern.source).join("|"));
const HEALTH_PHRASE = anyOf(HEALTH_PHRASES);
const DEBT_PHRASE = anyOf(DEBT_PHRASES);

/** Utsagn om sykdom, behandling, undersøkelser eller legemidler. */
export function healthSignal(text: string): boolean {
  return MEDICINE.test(text) || MEDICINE_CLASSES.test(text) || CONDITION_WORDS.test(text) || HEALTH_PHRASE.test(text) || abbreviationSignal(text) || hospitalSignal(text);
}

/** Utsagn om gjeld og betalingsproblemer. */
export function debtSignal(text: string): boolean {
  return DEBT_WORDS.test(text) || DEBT_PHRASE.test(text);
}
