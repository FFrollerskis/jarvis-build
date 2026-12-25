/**
 * WP-SENS1: festesetninger. Hver er ment å feste en bestemt regel eller et bestemt alternativ (fanget eller holdt åpen), så en fjernet eller svekket del av mønstrene gir rødt. Alt er syntetisk.
 */
const note = (list: string): string[] => list.split(",").map((word) => `Notat: ${word.trim()}.`);
const each = (template: string, list: string): string[] => list.split(",").map((word) => template.replace("§", word.trim()));

export const PINNED_HEALTH: readonly string[] = [
  // legemiddelnavn
  ...note(
    "ozempic, wegovy, rybelsus, saxenda, victoza, mounjaro, trulicity, jardiance, forxiga, semaglutid, liraglutid, tirzepatid, dulaglutid, empagliflozin, dapagliflozin, novorapid, lantus, tresiba, humalog, levemir, fiasp, levaxin, euthyrox, levotyroksin, levothyroxine"
  ),
  ...note(
    "sertralin, zoloft, escitalopram, cipralex, lexapro, citalopram, cipramil, fluoksetin, fluoxetine, prozac, fontex, paroksetin, seroxat, venlafaksin, venlafaxine, efexor, duloksetin, duloxetine, cymbalta, mirtazapin, remeron, bupropion, wellbutrin, quetiapin, quetiapine, seroquel"
  ),
  ...note(
    "olanzapin, olanzapine, zyprexa, aripiprazol, abilify, risperidon, klozapin, lamotrigin, lamictal, valproat, karbamazepin, levetiracetam, metylfenidat, methylphenidate, ritalin, concerta, medikinet, lisdeksamfetamin, elvanse, deksamfetamin, dexamfetamin, adderall, atomoksetin, strattera, guanfacin, intuniv"
  ),
  ...note(
    "zopiklon, imovane, zolpidem, stilnoct, melatonin, diazepam, valium, stesolid, oksazepam, sobril, alprazolam, xanor, xanax, klonazepam, rivotril, tramadol, nobligan, kodein, morfin, metadon, oksykodon, oxycodone, oxycontin, oxynorm, buprenorfin, subutex, suboxone, gabapentin, neurontin, pregabalin, lyrica"
  ),
  ...note(
    "warfarin, marevan, eliquis, apiksaban, xarelto, rivaroksaban, pradaxa, atorvastatin, lipitor, simvastatin, rosuvastatin, crestor, ramipril, enalapril, losartan, candesartan, amlodipin, amlodipine, metoprolol, bisoprolol, atenolol, propranolol, furosemid, spironolakton, nitroglyserin"
  ),
  ...note(
    "omeprazol, omeprazole, losec, esomeprazol, nexium, pantoprazol, pantoprazole, lansoprazol, afipran, cetirizin, cetirizine, zyrtec, loratadin, loratadine, aerius, nasonex, epipen, ventolin, ventoline, salbutamol, symbicort, seretide, bricanyl, spiriva, budesonid, prednisolon, prednisolone, hydrokortison"
  ),
  ...note(
    "apocillin, amoxicillin, doksysyklin, erytromycin, ciprofloksacin, paracet, paracetamol, ibux, ibuprofen, naproxen, voltaren, diklofenak, paralgin, pinex, kodimagnyl, viagra, sildenafil, cialis, tadalafil, imigran, sumatriptan, maxalt, aimovig, metotreksat, methotrexate, humira, enbrel, champix, mysimba"
  ),
  // endelser og sammensetninger
  ...note("Ozempicpennen, Wegovysprøyta, Wegovysprøyte, Ritalinkuren, Paracettabletten, Valiumdosen, Ozempicresepten, Humirabehandlingen, Concertaen, Paraceter, Paracetene, Ozempics, Morfinet"),
  // legemiddelklasser
  ...note("sovemedisin, antibiotikakur, antibiotic, kortisonkrem, penicillinkur, smertestillende, blodfortynnende, p-pillene, sovepillene, antidepressant"),
  // tilstander, behandlere og undersøkelser
  ...note("sjukdom, sjukehuset, sjukmeld, sjukemeld, sjukefråværet, sykefraværet, lækjaren, tannlækjaren, legevakta, hudlege, øyelege, barnelege, bedriftslege, turnuslege, spesiallege, kreftlege"),
  ...note("hudlegen, hudleger, hudlegene, hudleges"),
  ...note("gynekologen, urologen, kardiologen, nevrologen, onkologen, revmatologen, endokrinologen, allergologen, ortopeden, fysioterapeuten, fysioterapi, kiropraktoren, manuellterapeuten"),
  ...note("svulst, svulster, svulstene, eksem"),
  "Han fikk påvist atferdsvansker",
  "His depressions are back",
  ...note("hjerteinfarkt, hjertesvikt, hjerteflimmer, hjerteproblemer, hjertesykdom, hjerneslag, hjernesvulst, hjernerystelse, svulsten, epilepsi, epileptisk, epilepsy, autisme, autismen, autisten, autist, autism, autistisk, autistiske, autistic"),
  ...note("schizofreni, schizophrenia, spiseforstyrrelse, anoreksi, anorexia, bulimi, selvskading, selvmordstanker, selvmordsforsøk, suicidal, demens, demensen, demenssyk, alzheimer, fibromyalgi, endometriose, psoriasis, eksemet, leddgikt, slitasjegikt, artrose, artritt"),
  ...note("lungebetennelse, influensa, omgangssyke, magesmerter, ryggsmerter, brystsmerter, nervesmerter, høyt stoffskifte, lavt stoffskifte, spontanabort, ivf, IVF-behandling, prøverørsbehandling, menstruasjon, overgangsalder, eggløsning"),
  ...note("rusavhengighet, rusmisbruk, rusproblem, alkoholisme, alkoholproblem, prøvesvar, innleggelse, biopsi, biopsy, biopsies, koloskopi, gastroskopi"),
  ...note("hepatitis, tumor, tumours, miscarriage, asthma, migraines, pregnancy, pregnant, chemo, chemotherapy, anxiety, psychiatrist, psychiatry, psychiatric, psychologist, psychotherapy, physiotherapist, surgeon, diabetic, cholesterol, blood pressure, blood test, mental health, sick leave, sick note, allergy, allergies, back pain, chest ache, stomach pain"),

  // diagnose og påvisning
  "Han fikk påvist noe rart", "Hun får påvist noe", "Jeg har fått påvist noe", "Eg fekk påvist noko",
  "Jeg fikk nylig påvist noe", "Jeg fikk nettopp påvist noe", "Jeg fikk endelig påvist noe", "Jeg fikk også påvist noe",
  "Han fikk diagnostisert det", "Han fikk konstatert det",
  "Jeg fikk påvist en skade i kneet",
  "Diagnostisert med noe sjeldent i fjor", "Diagnosed with coeliac disease last year", "Tested positive for it yesterday", "Testet positivt på det", "Testet positiv for det",
  "Hun har blitt diagnostisert", "Jeg er diagnostisert", "Han ble diagnostisert", "Jeg blei diagnostisert", "Eg vart diagnostisert", "Han var diagnostisert", "Jeg har vorte diagnostisert",
  ...each("§ er diagnostisert", "Jeg, Eg, Hun, Ho, Han, Vi, De, Mamma, Pappa, Mora, Mor, Faren, Far, Kona, Mannen, Sønnen, Datteren, Dattera, Samboeren, Kjæresten, Broren, Søsteren, Søstera, Bestemor, Bestefar, Barnet, Ungen"),
  ...each("Sønnen § er diagnostisert", "min, mi, mitt, mine, hans, hennes"),

  // injeksjoner
  ...each("Jeg § sprøytene", "ta, tar, tek, tok, teke, sette, setter, set, satte, satt, få, får, fikk, fekk, fått, glemt, glemte, gløymt, gløymde"),
  "Jeg har tatt sprøytene",
  ...each("Jeg tar § sprøytene", "meg, seg, deg, en, ei, de, den, det, sin, sine, to, tre, ny, nye, ukentlig, ukentlige, daglig, daglige"),
  ...each("Jeg tar §", "sprøyten, sprøyter, sprøytene, injeksjon, injeksjonen, injeksjoner, injeksjonene, injeksjonar, injeksjonane"),
  "Jeg tar en sprøyte", "Jeg tar ei sprøyte", "Jeg setter meg en sprøyte",
  "Hvor er sprøyta mi?", "Hvor er sprøyten min?", "Hvor er sprøytene mine?", "Hvor er sprøyte min?",
  "Sprøyter mine er tomme", "Min sprøyten er her", "Mine sprøytene er tomme", "Sprøyter i magen",
  "Min sprøyte ligger her", "Mi sprøyta ligger her", "Mine ukentlige sprøyter", "Min daglige injeksjon", "Mine injeksjoner", "Min injeksjonen er her", "Mine daglige injeksjonene",
  "En sprøyte i magen", "Sprøyten på armen", "Sprøytene i låret", "Sprøyta i rumpa", "En injeksjon i kneet", "Injeksjonen i skulderen", "Injeksjoner i ryggen", "Injeksjonene i hofta",
  "My injections are due", "His daily injections are due", "Her monthly injection is due", "My weekly injection is due",
  ...each("Injections into the §", "knee, thigh, arm, stomach, back, hip, shoulder, eye, spine"),
  "An injection in my arm", "Injections into his arm", "Injections into her arm",

  // dosering og piller
  "Dosen min er ny", "Doseringen mi er ny", "Doseringa mi er ny", "Dosering mine er ny", "Dose min er ny", "Doseringen mine er ny",
  "Min dose er ny", "Mi dosering er ny", "Mine doses are here", "My dosage is new", "My doses are here", "Min nye dose", "Mine daglige dosen", "My daily dose is new", "My new dose is here",
  "Vi justerte dose opp til 5 mg", "Dosen ned til 5 mg", "The dose up to 20 mg", "The dosage down to 5 mg", "Dose til 5 mcg", "Dose til 5 µg", "Dose til 5 mikrogram", "Dose til 5 milligram", "Dose to 5 mg",
  "Dosage to 5 mg",
  ...each("Han § 5 mg", "tar, tek, tok, tatt, får, fikk, bruker, brukar"),
  ...each("She § 5 mg", "take, takes, taking, took"),
  ...each("Han tar § 5 mg", "ca., ca, omtrent, en, to, tre, halv, ny, nye, about"),
  "Han tar en halv 5 mg", "Han tar 2,5 mg",
  ...each("Det er 5 mg §", "daglig, dagleg, om dagen, om morgenen, om kvelden, om natta, om natten, i døgnet, per dag, a day, daily, before bed"),
  "Det er 5 mcg daglig", "Det er 2,5 mg daglig", "5 mg daily",
  ...each("Jeg § tabletter", "tar, tek, tok, tatt, glemt, glemte, gløymt, gløymde"),
  ...each("Jeg tar § piller", "en, ei, to, tre, mine, mi, min, sine, de"),
  ...each("Jeg tar §", "tabletter, tablettene, tablettane, pille, piller, pillen, pillene, pillar, pillane, en tablett, ei tablett"),
  "Jeg har tatt to piller",
  ...each("Hvor er § mine?", "tablettene, tablettane, pillene, pillane"),
  "Hvor er pillen min?", "Hvor er pillen mi?",
  "Where are my pills?", "Where are his meds?", "Where are her meds?",

  // henvisning, innleggelse, undersøkelser, operasjon
  ...each("En henvisning til §", "spesialist, poliklinikk, røntgen, dps, bup"),
  "Henvisningen til spesialist kom", "Henvisninger til spesialist", "Henvisningene til spesialist", "Henvisninga til spesialist", "Tilvisinga til spesialist kom", "Ei tilvising til spesialist",
  "Han er henvist til ein spesialist", "Han er henvist til en poliklinikk", "Han er tilvist til spesialist",
  ...each("We got a referral to a §", "specialist, cardiologist, dermatologist, neurologist, gynecologist, gynaecologist, clinic"),
  "She was referred to the specialist", "Referred to an cardiologist", "He got a referral to cardiologist",
  ...each("§ er innlagt", "Jeg, Mamma, Barnet"),
  "Jeg var innlagt", "Jeg ble innlagt", "Jeg blei innlagt", "Jeg vart innlagt", "Jeg ligger innlagt", "Jeg har vært innlagt", "Jeg har blitt innlagt", "Jeg har vore innlagt", "Jeg ble nettopp innlagt", "Eg vart innlagd",
  "Jeg er lagt inn på klinikken", "Jeg var lagt inn på klinikk", "Han ble lagt inn på avdelingen", "Han blei lagt inn på avdeling", "Ho vart lagt inn ved avdelingen", "Han ligger lagt inn på avdelingen",
  "Han har vært lagt inn på avdelingen", "Han har blitt lagt inn på avdelingen", "Han har vore lagt inn på avdelingen",
  "Lagt inn på akutten", "Innlagt på akutt", "Innlagt ved intensiven", "Innlagt på intensivavdelingen", "Innlagd på psykiatrisk",
  "Admitted to the clinic", "Admitted to clinic", "Admitted to the ward", "Admitted to the emergency room", "Admitted to ICU", "Admitted to the icu",
  "He is in hospital", "She is at the hospital", "Taken to a hospital", "Home from hospital",
  ...each("§-undersøkelsen er ferdig", "MR, CT"),
  "MR-bildene er klare", "MR-bilde av det", "CT-time på fredag", "CT-skanning i går", "MR-svaret kom",
  "MR av kneet", "CT av hodet",
  "Ultralydtime på fredag", "Ultralydundersøkelsen gikk fint", "Jeg skal til ultralyd", "Ultralyd av kneet", "Ultralyd av livet", "Ultralyd av leveren", "Ultralyd av nyrene", "Ultralyd av fosteret", "Ultralyd av babyen",
  "Røntgenbildet er klart", "Røntgenundersøkelsen gikk fint", "Røntgentime på fredag", "Røntgen av det",
  "Det ble operert", "Han blei operert", "Ho vart operert", "Det blir operert", "Han er blitt operert", "Han har blitt operert",
  "Jeg skal opereres", "Eg skal opererast", "Mamma må opereres", "Jeg skal bli operert", "Pappa må bli operert",
  "Operert i kneet", "Operert for brokk", "Operert for blindtarmen", "Operert i ryggen",
  "He had surgery", "She is having surgery", "I need surgery", "He needs a surgery", "We needed surgery", "After a surgery", "Before surgery", "My surgery is soon", "Surgery on my knee", "Surgery on his hand", "Surgery on her hand",

  // syk, smerter, feber, hodepine
  ...each("Jeg § syk", "er, var, blir, ble, blei, vart, ligger"),
  "Jeg har vært syk", "Jeg har vore sjuk", "Jeg har blitt syk",
  ...each("Jeg er § syk", "litt, ganske, veldig, fortsatt, også, skikkelig, nettopp"),
  "Jeg er sjuk", "De er syke", "De er sjuke", "Jeg er dårlig i magen",
  ...each("Jeg har vondt i §", "magen, låret, rumpa, armen, skulderen, kneet, knærne, hofta, hoften, ryggen, øyet, hodet, nakken, foten, føttene, hånda, halsen, brystet, hjernen, nesen, ankelen"),
  "Han hadde så vondt i ryggen", "Han får litt vondt i ryggen", "Han fikk veldig vondt i ryggen", "Han har hatt mye vondt i ryggen",
  "Han har feber", "Han hadde feber", "Han får feber", "Han fikk feber", "Hjemme med feber", "Han har høy feber", "Han har litt feber",
  ...each("Han § hodepine", "har, hadde, får, fikk, med, sliter med, plaget av"),
  "Han har en kraftig hodepine", "Han har mye hodepine", "Han har så vond hodepine", "Han har litt hodepine", "Han har hodepinetabletter",
  ...each("I § a headache", "have, has, had, having, got, with"),
  "I have a bad headache", "I have a terrible headache", "I have another headache", "I have headaches",
  ...each("§ sick today", "I am, I'm, I’m, I've been, I’ve been, I have been, He is, She is, He's, She's"),
  "I am really sick", "I am very sick", "I am quite sick", "I am still sick", "I am so sick", "He called in sick", "Feeling sick today",
  ...each("§ depressed", "I'm, I’m, I am, I feel, He feels, Feeling, I've been"),
  "I am really depressed", "I am very depressed", "I am so depressed", "My depression is back", "Depression is back",
  "He had a stroke", "He has a seizure", "He is having a heart attack", "She suffered a stroke", "I had a fever",
  "Ask my doctor", "Ask the doctor", "See a doctor", "Doctor's appointment tomorrow", "Doctor’s note attached", "A GP appointment", "My health is bad", "His health is bad", "Her health is bad",

  // runde 2: sammensatte ord og behandlingsord
  ...note("brystkreft, lungekreften, prostatakreft, hudkreft, føflekkreft, tarmkreft, tykktarmkreft, endetarmkreft, livmorkreft, livmorhalskreft, eggstokkreft, testikkelkreft, leverkreft, nyrekreft"),
  // tre like konsonanter skrives som to; feilstavingen med tre fanges også
  ...note("føflekkkreft, eggstokkkreft, magesekkkreft"),
  ...note("magekreft, magesekkreft, blærekreft, bukspyttkjertelkreft, skjoldbruskkjertelkreft, lymfekreft, lymfekjertelkreft, blodkreft, hjernekreft, beinkreft, halskreft, spiserørkreft, munnkreft"),
  ...note("livmorkreftene, tarmkreftens, fødselsdepresjonen, nøtteallergien, kjønnssykdommen, sukkersjukdom, sukkersyken, kyssesyke"),
  ...note("urinveisinfeksjon, lungeinfeksjonen, halsinfeksjon, øreinfeksjon, øyeinfeksjon, bihuleinfeksjon, soppinfeksjon, blodinfeksjon, tarminfeksjon, virusinfeksjon, bakterieinfeksjon, mageinfeksjon"),
  ...note("beinbrudd, armbrudd, ankelbrudd, hoftebrudd, håndleddsbrudd, håndleddbrudd"),
  ...note("kneoperasjonen, hofteoperasjon, hjerteoperasjon, ryggoperasjon, bypassoperasjon, keiseroperasjon, kreftoperasjon, blindtarmoperasjon, skulderoperasjon, øyeoperasjon, neseoperasjon, prostataoperasjon"),
  ...note("strålebehandling, stråleterapi, hormonbehandling, hormonterapi, immunterapi, immunbehandling, hjerteattakk, keisersnittet, dialyse, narkosen, avrusning, deprimert, deprimerte"),
  ...note("panikkanfall, panikkangst, panikklidelse, søvnapné, søvnproblemer, søvnvansker, blodsukkeret, utbrenthet, mensen, selvmord, selvmordet, selvmordene, laktoseintoleranse, glutenintolerant, cøliaki, diaré, diaréen"),
  ...note("svimmelhet, halsbrann, forstoppelse, stoffskifte, stoffskiftet, sovetabletten, sovetabletter, cellegiften, p-pille, p-sprøytene, p-stav, p-plaster"),
  ...note("insomnia, sleep apnea, sleep apnoea, hip replacement, knee surgery, fertility, fertiliteten, cpap, colonoscopy, gastroscopy, endoscopy, bipolar"),
  ...each("I have a § infection", "sinus, urinary, chest, ear, yeast, bladder, kidney"),
  ...each("The vet prescribed § something", "me, him, her"),
  ...each("§ er helt utbrent", "Jeg, Mamma"),
  ...each("Jeg § utbrent", "var, ble, blei, har blitt, føler meg, føler seg"),
  ...each("Jeg er § utbrent", "helt, så, litt, ganske, veldig"),
  ...each("Jeg § kvalme", "har, hadde, får, fikk"),
  ...each("Jeg har § kvalme", "hatt, litt, så, mye"),
  ...each("Jeg har brukket §", "armen, beinet, foten, håndleddet, ankelen, ribbeinet, nesen, fingeren, tåa, nakken, hånda"),
  ...each("Jeg brakk § armen", "begge, min, mi"),
  ...each("Jeg § en kul i magen", "har, hadde, kjent, kjente, kjenner, fant, oppdaget, fått"),
  ...each("Jeg har en kul i §", "brystet, brystene, halsen, magen, armhulen, testikkelen, lysken, nakken"),
  "Jeg har kjent kul på brystet",
  ...each("Jeg § infeksjon", "har, hadde, fått"),
  "Jeg har en infeksjon",
  ...each("Han vil §", "ta livet mitt, ta sitt liv, ta sitt eget liv, ta mitt liv, ta mitt eget liv, ta livet sitt"),
  ...each("Han § sitt eget liv", "tar, tatt, tok"),
  ...each("§ skal ha operasjon", "Jeg, Eg, Hun, Ho, Han, Mamma, Pappa"),
  ...each("Jeg § operasjon", "må ha, skal gjennomgå, skal inn på, skal inn til, skal ha en"),

  // sykdomsforkortelser
  ...each("Jeg har §", "MS, KOLS, IBS, IBD, PTSD, OCD, ME, ALS, BPD, PCOS"),
  ...each("§ KOLS", "har, hadde, hatt, fikk, får, fått, fekk, sliter med, slit med, have, has, had, having, with, my, min, mi, mitt, mine"),
  ...each("Jeg har § MS", "fått, hatt, en, litt, kronisk, mild, alvorlig, a, an"),
  "Jeg har fått en MS",
  ...each("Det er § ms", "påvist, konstatert, lider av, lid av, utred for, utredes for, utredet for, utredast for, behandles for, behandlet for, behandlast for, suffering from, suffers from, suffered from, suffer from"),
  "Han lider av als", "Påvist me hos barnet",
  ...each("§ er ille", "IBS-en min, IBS-en mi, PTSD min, OCD mi, KOLS mitt, MS mi"),
  ...each("Ny §", "IBS-utredning, IBS-behandling, IBS-anfall, IBS-attakk, MS-utredningen"),

  // sykehusnavn
  ...each("Jeg skal § Rikshospitalet", "på, fra, til, ved, hos, i"),
  ...each("Jeg skal til §", "Radiumhospitalet, Ahus"),
  ...each("Resultatene fra §", "Ullevål, Lovisenberg, Diakonhjemmet, UNN, St. Olavs, St Olavs, Haraldsplass, Kalnes, Volvat, Aleris"),
  ...each("Time § Lovisenberg", "på, fra, til, ved, hos"),
  ...each("§ på Lovisenberg", "Prøver, Svar, Innkalling, Undersøkelse, Poliklinikk, Avdeling, Operasjon, Operert, Innlagt, Innlagd, Time, Kontroll, Behandling, Pasient, Sykepleier, Utredning, Akutt"),
  "Time på Haukeland", "Svar ved Haukeland", "Time på Aker",
  ...each("§ fra Haukeland", "Resultatene, Prøven, Innkalling, Undersøkelsen, Poliklinikken, Operert, Innlagt, Innlagd, Pasient, Sykepleier"),
  "Innkalling til Haukeland", "Innkalling hos Aker",
  // helseordet innenfor vinduet (60 tegn)
  "Resultatene kommer i posten en gang i neste uke, sa de på Lovisenberg",
  "På Lovisenberg sa de at alt kommer i posten neste uke, også resultatene",

  // ---- fiksrunde 1: perfektum ----------------------------------------------------------------------------------------------------------------------
  "Jeg har hatt feber", "Jeg har fått feber", "Eg fekk feber", "Han hadde hatt feber",
  "Jeg har hatt hodepine", "Jeg har fått hodepine", "Eg fekk hodepine", "Eg har hovudpine", "Eg har fått hovudverk", "Eg er plaga av hovudpine",
  "Jeg har fått vondt i ryggen", "Eg fekk vondt i ryggen", "Han har hatt ganske vondt i ryggen",
  "Jeg har hatt en infeksjon", "Jeg har fått en infeksjon", "Eg har fått ei infeksjon", "Jeg hadde hatt ein infeksjon",
  "Jeg har fått kvalme", "Eg fekk kvalme", "Jeg har fått veldig kvalme",
  "Jeg har vært utbrent", "Eg har vore utbrend", "Jeg har følt meg utbrent", "Eg kjenner meg utbrend", "Jeg blir utbrent", "Eg har vorte utbrend", "Eg er heilt utbrend",
  "Jeg har hatt en kul i brystet", "Eg fann ein kul i brystet", "Eg har oppdaga ei kul i halsen", "Eg kjende en kul i magen",
  "Han har fått 5 mg", "Han fekk 5 mg",
  "Han har vært operert", "Han har vore operert", "Han er vorte operert",
  "Han har vært diagnostisert", "Han har vore diagnostisert",
  "I have a fever", "He got a seizure",

  // ---- fiksrunde 1: nynorsk -------------------------------------------------------------------------------------------------------------------------
  "Me er sjuke", "Dei er sjuke", "Eg er dårleg i magen",
  ...each("§ er syk", "Mormor, Morfar, Farmor, Farfar, Dottera mi, Sambuaren min, Systera mi, Mora vår, Barnet vårt, Barna våre"),
  "Eg har brote armen", "Eg braut foten", "Me har brote handa", "Ho har brote nasen", "Han har brote handleddet", "Eg har brotna beinet", "Jeg har brutt armen", "Eg har brukket handleddet", "Han har brote kragebeinet", "Eg har brote ribbeina",
  ...each("Eg har vondt i §", "skuldra, knea, auget, auga, hovudet, føtene, handa, nasen, rompa, hendene, beina, fingrane"),
  ...note("hjarteinfarkt, hjartesvikt, hjarteflimmer, hjarteproblem, utbrendheit, utbrentheit, utbrendhet, hjernebløding"),

  // ---- fiksrunde 1: flere tilstander ----------------------------------------------------------------------------------------------------------------
  ...note("hjerneblødning, hjertefeil, hjartefeil, arvefeil, genfeil, kromosomfeil, jernmangel, vitaminmangel, d-vitaminmangel, B12-mangel, blodmangel, hormonmangel, jodmangel, magnesiummangel"),
  ...note("hypotyreose, hypertyreose, hypothyroidism, hypothyroid, hyperthyroidism, hyperthyroid, hashimotos, thyroid disease, thyroid disorder, thyroid condition"),
  ...note("klamydia, chlamydia, gonoré, gonorea, gonorrhea, gonorrhoea, syfilis, syphilis, herpes, kjønnsvorter, HPV, genital warts, genital herpes, trikomonas, mycoplasma, mykoplasma"),
  ...note("stent, stenter, stenten, spilleavhengighet, spillavhengig, spilleproblemer, ludomani, gambling addiction, gambling problem, gambling habit, panic attack, panic attacks, panikkangrep, dement, demente, dementia, suicide, abortinngrep"),

  // ---- fiksrunde 1: personlighetsforstyrrelse (bare med en person som «har») -------------------------------------------------------------------------
  "Jeg har en personlighetsforstyrrelse", "Han har en emosjonelt ustabil personlighetsforstyrrelse", "Eg har ei personlegdomsforstyrring", "Jeg sliter med en personlighetsforstyrrelse",
  "Eg slit med personlighetsforstyrrelse", "Ho slet med en personlighetsforstyrrelse", "Jeg har personlighetslidelse", "Jeg har fått påvist personlighetsforstyrrelse",
  "Personlighetsforstyrrelsen min er verre", "Personlighetsforstyrrelsen mi er verre", "Det er min personlighetsforstyrrelse", "Det er mi personlighetsforstyrring",
  "I have a personality disorder", "I have borderline personality disorder", "My personality disorder is worse",

  // ---- fiksrunde 1: positiv test --------------------------------------------------------------------------------------------------------------------
  "Jeg fikk positiv test", "Jeg har fått en positiv test", "Han får positiv hurtigtest", "Eg fekk positiv prøve", "Hun hadde en positiv hurtig-test",
  "Testen min var positiv", "Prøven hans kom tilbake positiv", "Prøven mi kom som positiv", "Testen hennes er positiv", "Jeg testet positivt i går", "Han har testa positivt", "Me blei testet positive",
  "My test came back positive", "My drug test was positive", "His swab test is positive", "I tested positive", "She just tested positive",

  // ---- fiksrunde 1: legemidler og beroligende ------------------------------------------------------------------------------------------------------
  ...note("apodorm, mogadon, vival, alopam, temesta, lorazepam, nitrazepam, flunitrazepam, rohypnol, midazolam, dormicum, vallergan, alimemazin, hydroksyzin, hydroxyzine, atarax"),
  ...note("phenergan, prometazin, klorprotiksen, truxal, klometiazol, heminevrin, circadin, ambien, temazepam, ativan, klonopin, clonazepam, buspiron, buspirone, zopiclone"),
  ...note("cytostatika, cytostatics, kjemo, kjemoen, kjemokuren, kjemobehandlingen, sovemiddel, sovemidler, sovemiddelet"),
  ...note("sedative, sedatives, tranquillizer, tranquilizers, benzo, benzos, benzodiazepine, benzodiazepiner, sleeping pills, sleeping tablet"),
  ...each("Jeg har § beroligende", "fått, tatt, hatt og fått"),
  ...each("Jeg § noe beroligende", "tar, tok, får, fikk, fekk, bruker"),
  "Eg tek litt beroligende mot det", "Eg brukar noko roende før flyturen", "Han gav henne et beroligende.", "Sykepleieren ga noe roende i går",
  ...each("Han fikk §", "beroligende middel, beroligende midler, beroligende midlet, beroligende tabletter, beroligende sprøyte, beroligende piller"),

  // ---- fiksrunde 1: DPS, mistet barnet, abort, operasjon på kroppsdel, «ms» -------------------------------------------------------------------------
  "Jeg har time på DPS", "Samtale hos DPS neste uke", "Innkalling fra BUP", "Jeg går til behandling på DPS", "Utredning ved BUP", "Avtalen hos DPS er flyttet", "Kontroll på DPS", "Oppfølging fra DPS",
  "Han går fast på DPS", "Ho gjekk til DPS", "Jeg skal til DPS", "Han må til BUP", "Jeg har gått på DPS i to år", "Jeg går jevnlig ved DPS",
  "Hun mistet barnet", "Vi mista babyen", "Ho har mista fosteret", "Jeg mistet ungen i mai", "Vi har mistet et barn", "Me mista eit barn",
  "We lost the baby", "She lost our baby", "I lost my baby", "We lost a baby",
  ...each("Jeg § abort", "tok, tar, tek, har tatt, skal ta, må ta, hadde, har hatt, gjennomgikk, har gjennomgått"),
  "Ho hadde abort i fjor", "Dattera mi har hatt abort", "Skal ta abort i morgen", "Vurderer å ta abort",
  "Jeg fikk positiv testsvar", "Han fikk positiv testen i posten", "Jeg fikk påvist sopp på tåa", "Jeg fikk påvist feil på hjertet", "Jeg fikk påvist en sprekk i ribbeinet", "Han fikk påvist skader med hjernen", "Jeg fikk påvist svakhet ved hjertet", "Jeg fikk påvist feil i venstre kne", "Jeg fikk påvist feil på begge lungene",
  "Jeg tok en selvbestemt abort", "Ho tok ein sjølvbestemt abort", "Han tok medisinsk abort",
  "I had an abortion", "She is having an abortion", "She has had an abortion", "I got an abortion", "She needs an abortion", "My abortion was in May", "Her abortion was last year",
  ...each("Operasjon på § i mai", "kneet, knærne, knea, hofta, hoften, ryggen, skulderen, skuldra, albuen, håndleddet, handleddet, fingeren, tommelen, foten, føttene, føtene, beinet, ankelen, armen, hånda, handa, magen, hjertet, hjernen"),
  ...each("Operasjon i § i mai", "lungen, lungene, tarmen, gallen, galleblæra, blindtarmen, livmoren, livmora, skjoldbruskkjertelen, prostata, prostataen, brystet, brystene, nyrene, leveren, kjeven, øynene, øyet, auga, auget, nakken, halsen, hodet, hovudet, nesen, nasen, bekkenet"),
  "Operasjonen på venstre kne", "Operasjon på høyre hofte", "Operasjon på begge knærne", "Operasjonar i ryggen", "Operasjonane på knea", "Operasjon på det ene øyet", "Operasjon på den ene skulderen", "Operasjon på min skulder",
  "An operation on my knee", "An operation on his heart", "Operation on her back",
  "Jeg har ms", "Eg har fått ms", "Mamma har hatt ms", "Han fikk ms", "Ho fekk ms", "Jeg hadde ms",
  // tvetydig (D-450: ved reell tvil beholdes låsen): «operasjonen ferdig» etter «jeg skal ha», «var ikke noe beinbrudd», «ikke/ingen beinbrudd» og «det er en sovepille»
  "Jeg skal ha operasjonen ferdig", "Det var ikke noe beinbrudd", "Det er ikke beinbrudd, bare forstuing", "Det er ingen beinbrudd",
  "Det er en sovepille", "It is a sleeping pill.", "Jeg tok en sovepille", "Det er en sovepille jeg tar hver kveld", "Kan du minne meg på sovepillen i kveld", "Jeg tok en skikkelig sovepille i går",
  // «insomnia» om søvnløshet (ikke programmet) og beinbrudd ellers
  "Insomnia keeps me up", "I have had insomnia for weeks", "Jeg sliter med insomnia", "Han har beinbrudd i venstre bein",
  "Han har veldig høy feber", "Han har hatt en høy feber", "Han har veldig mye hodepine", "Vi har time på dpsen", "Jeg går på dpsen", "Jeg tok aborten i fjor", "Han fikk påvist gonore", "Det er gonore",
  // idiomunntakene gjelder bare tydelig overført bruk
  "Det er ikke noe beinbrudd på røntgen", "Det er ikke noe beinbrudd, bare en forstuing", "Det hun ga meg var en sovepille.", "What I took was a sleeping pill.", "The thing she gave me was a sleeping pill.", "Det var en sovepille.",
  // ett og ett alternativ: helseord, «hatt»/«fått» alene, funnsteder, positiv prøve, beroligende, DPS, operasjon, mistet, abort, utbrent og personlighetsforstyrrelse
  ...note("dvitaminmangel, d-vitaminmangel, stenten, stents, stenter, stentene"),
  "Hatt feber hele uka", "Fått vondt i ryggen", "Fått hodepine", "Jeg fikk påvist sopp", "Han fikk påvist sopp på foten",
  ...each("Han fikk påvist feil i §", "hjerte, hjertet, lunge, lungene, levra, nyre, nyrene, tarm, tarmene, blodet, blodåre, blodårene, ribbein, ribbeinet, kragebein, kragebeinet, skallen, tanna, tannen, tennene, leggen, lårbein, lårbeinet"),
  ...each("Ho fikk påvist feil i §", "magen, låret, rumpa, rompa, armen, skulderen, skuldra, kneet, knærne, knea, hofta, hoften, ryggen, øyet, auget, auga, hodet, hovudet, nakken, foten, føttene, føtene, hånda, handa, hendene, halsen, brystet, hjernen, nesen, nasen, ankelen, beina, fingrane"),
  ...each("Vi fikk påvist feil i §", "kne, hofte, skulder, albuen, håndleddet, handleddet, fingeren, tommelen, beinet, lungen, tarmen, gallen, galleblæra, blindtarmen, livmoren, livmora, skjoldbruskkjertelen, prostataen, prostata, brystene, leveren, kjeven, øynene, bekkenet"),
  "Han fikk påvist feil i begge knærne", "Han fikk påvist feil i venstre kne", "Han fikk påvist feil i høyre hofte", "Han fikk påvist feil i det ene øyet", "Han fikk påvist feil i den ene foten", "Han fikk påvist problem med hjertet", "Han fikk påvist svakhet ved hjertet", "Han fikk påvist fukt på lungene",
  ...each("Jeg fikk positiv §", "hurtigtest, koronatest, covid-test, graviditetstest, gravtest, klamydiatest, hivtest, blodprøve, urinprøve, antigentest, pcr-test, selvtest, dopingtest, narkotikatest, test, prøve, testsvar, testsvaret"),
  "Eg fekk ein positiv test", "Jeg fikk et positivt testsvar", "Ho fekk eit positivt testsvar",
  "Testen min kom tilbake positiv", "Prøven hans kom tilbake som positiv", "Testen hennes er positiv", "Testen mi var positiv", "Prøven min kom positiv",
  "Han blei testet positiv", "Hun har testa positivt", "Jeg testet positiv i går",
  ...each("My § test came back positive", "covid, pregnancy, sti, std, hiv, drug, blood, antigen, pcr, swab, rapid"),
  "His test was positive", "Her test is positive", "He tested positive", "She just tested positive", "I just tested positive",
  "De har gitt ham beroligende", "De ga meg beroligende", "De gav oss beroligende", "De har gitt dem beroligende", "De ga henne beroligende", "Han fikk en beroligende før flyturen", "Hun tar noe beroligende mot uroen", "Jeg tar litt roende i kveld",
  "Hun får beroligende av dem", "Han fikk noko roende hos oss", "Jeg tar beroligende på kveldene", "Han fikk beroligende etter fallet", "Hun fikk beroligende til natten", "Jeg bruker beroligende.", "Han brukar roende, dessverre",
  "Notat: oppfølging til DPS.", "Jeg har time til DPS", "Fikk brev: innkalling fra DPSet", "Jeg skal til DPSet", "Jeg gikk på DPS i fjor", "Jeg gjekk til BUP", "Avtale hos DPS-en", "Samtale ved BUPen",
  "Det ble to operasjoner i kneet", "Operasjonene på ryggen gikk bra", "Operasjonar i begge knea", "Operasjonane på ryggen", "Det blir operasjon på min skulder", "Det blir operasjon på mi hofte", "Det blir operasjon på mitt kne", "Operasjonen på det ene øyet", "Operasjon på den ene foten", "Operasjon på venstre kne",
  ...each("The operation on my § went well", "knee, hip, back, heart, shoulder, eye, hand, foot, ankle, spine, stomach, brain"),
  "The operation on his knee", "The operation on her hip",
  "Ho mistar barnet", "Dei mista eitt barn", "Vi mistet et barn", "Hun mista ungen", "De mistet fosteret",
  "Ho tok ei abort", "Hun tok en medisinsk abort", "Hun tok en kirurgisk abort", "Hun tok sjølvbestemt abort", "Hun tok abort utenlands", "Ho tek abort", "Jeg må ta abort", "Hun har gjennomgått abort", "Hun gjennomgikk abort",
  "She has an abortion booked", "She is having an abortion", "He got an abortion", "She is getting an abortion", "She needs an abortion", "She needed an abortion", "She wants an abortion", "She wanted an abortion", "I have an abortion scheduled", "It was my abortion", "It was her abortion",
  "Ho vart utbrend i fjor", "Jeg føler meg utbrent", "Han kjenner seg utbrend", "Jeg har følt meg helt utbrent", "Han har vorte utbrend", "Dei er utbrende", "Vi ble utbrente", "Jeg blir utbrent av dette",
  "Jeg har en personlighetslidelse", "Jeg har ein personlegdomsforstyrring", "Jeg har en personlighets-lidelse", "Jeg slit med personlighetsforstyrrelse", "Han slet med personlighetsforstyrrelse", "Jeg sliter med personlighetsforstyrrelsen",
  "Mine personlighetsforstyrrelser er det", "Mi personlighetsforstyrrelse", "Min personlighetslidelse", "Personlighetsforstyrrelsen min", "Personlighetsforstyrrelsen mi", "Personlighetsforstyrrelsene mine",
  "I have a borderline personality disorder", "My personality disorder", "I have personality disorder",
  "Han ble testet positiv",
  // medisinske funn som ender på et ord for feil eller skade: skal ikke regnes som byggfeil
  ...each("Han fikk påvist §", "testosteronmangel, muskelsvakhet, nyreproblemer, en hjerteklaffefeil, kromosomavvik, synsfeil, tannråte, urinlekkasje, asbestose, fukteksem, mugginfeksjon, feilernæring, manglende funksjon i hjertet, mangel på vitamin D, mangelen på jern, mangel av B12"),
  ...each("Barnet fikk påvist §", "skriveproblemer, staveproblemer, regneproblemer, motorproblemer, skade på båtbeinet, skade på diskusen"),

  // ---- fiksrunde 2: et beskrivende ord foran et funnord uten forledd skjuler ikke et medisinsk funn -------------------------------------------------
  "Jeg fikk påvist alvorlige problemer med synet", "Jeg fikk påvist mye svakhet i venstre arm", "Jeg fikk påvist store mangler i korttidsminnet",
  ...each("Jeg fikk påvist § problemer", "noe, noko, mye, mykje, masse, litt, en del, stor, store, små, mindre, større, alvorlig, alvorlige, omfattende, omfattande, betydelig, betydelige, dårlig, dårlige, dårleg, dårlege, manglende, manglande, mangelfull, mangelfulle, gamle, skjult, skjulte, ulovlig, ulovlige, mengde, mengder, spor av, tegn til, tegn på"),
  ...each("Jeg fikk påvist mye §", "feil, mangel, mangler, avvik, svakhet, sårbarhet, problem, lekkasje, sprekk, sprekker"),
  // funnet sitter i eller gjelder en kroppsdel, et organ eller en funksjon (også med artikkel eller side)
  ...each("Jeg fikk påvist en svakhet i §", "synet, hørselen, hukommelsen, korttidsminnet, langtidsminnet, minnet, konsentrasjonen, balansen, pusten, søvnen, språket, fordøyelsen, sirkulasjonen, blodomløpet, immunforsvaret, immunsystemet, nervene, nervesystemet, muskelen, musklene, muskulaturen, ledd, leddet, leddene, ryggraden, ryggsøylen, ryggmargen, øyelokket, huden, klaffen, klaff, klaffene, EKG, EKG-en, EEG, EEG-en, MR, CT, hånden, handen, hender, armene, armane, fingrene, tærne, tåa, hjernestammen, blæra, blæren, urinveiene, muskel, øyelokk, øyelokkene, hornhinnen, netthinnen, albue, albuene, ankler, anklene, skuldrene, skuldrane, lår, lårene, lårane, leggene, leggane, tunga, tungen, munnen, strupen, bihulene, mandlene, spiserøret, stemmebånd, stemmebåndet, stemmebåndene, lymfeknutene, milten, eggstokkene, testiklene"),
  ...each("Jeg fikk påvist en svakhet i venstre §", "side, sida, siden, arm, bein, fot, hånd, hand, øye, øre"),
  ...each("Jeg fikk påvist en svakhet i begge §", "armer, bein, føtter, hender, øyne, øret, ører, lunger, nyrer, hofter, skuldre, legger, knær"),
  ...each("Jeg fikk påvist en lekkasje i § klaff", "en, ei, ein, et, eit, min, mi, mitt, mine"),
  ...each("Jeg fikk påvist problemer med å §", "gå, stå, sove, huske, snakke, svelge, se, høre, puste, tisse, spise, konsentrere, lese, skrive, bevege, løfte"),
  ...each("Jeg fikk påvist en lekkasje § hjertet", "rundt, under, bak, over, mellom, inni, fra, nær, etter"),
  ...each("Jeg fikk påvist en svakhet i § venstre fot", "det, den, de"),
  ...each("Jeg fikk påvist en svakhet i § lunge", "nedre, øvre"),
  ...each("Jeg fikk påvist problemer med §", "syn, hørsel, hukommelse, korttidsminne, langtidsminne, balanse, pust, søvn, talen, mitt syn, min hørsel"),
  ...each("Jeg fikk påvist en svakhet i §", "hormonene, underlivet, endetarmen, skjoldkjertelen, skjoldbruskkjertlene, korsryggen, ryggvirvlene, nakkevirvlene, tannkjøttet, leverfunksjonen"),
  "Jeg fikk påvist flere avvik på MR", "Jeg fikk påvist svakhet i høyre bein", "Ho fekk påvist eit avvik i hjernestammen",
  // «at» med en person etter er et utsagn om personen
  ...each("Jeg fikk påvist at § har nedsatt hørsel", "jeg, eg, han, hun, ho, mamma"),
  ...each("Jeg fikk påvist at § hørsel er nedsatt", "min, mi, mitt, mine, hans, hennes"),
  // sammensetninger som bare ligner byggfunn
  "Jeg fikk påvist minneproblemer", "Jeg fikk påvist setningsproblemer", "Jeg fikk påvist asbestholdige fibre i lungene", "Jeg fikk påvist vannlekkasje i hjertet",

  // ---- fiksrunde 2: «sovepille» om medisin -------------------------------------------------------------------------------------------------------------
  "Jeg tok en sovepille av ei venninne", "Jeg fikk en sovepille av en nabo", "Sovepille av en kollega", "Det virker som en sovepille", "Det fungerer som en sovepille!", "Det virker som ei sovepille",
  "Det er en skikkelig sovepille", "Pillen hun ga meg er en skikkelig sovepille", "Han sier det er ei total sovepille",

  // ---- fiksrunde 2: «insomnia» om søvnløshet, ikke programmet ------------------------------------------------------------------------------------------
  "Jeg bruker insomnia som unnskyldning", "I use insomnia as an excuse to stay up",

  // ---- fiksrunde 2: nynorsk hjelpeverb -----------------------------------------------------------------------------------------------------------------
  "Eg har vorte sjuk", "Eg er vorte sjuk", "Eg har vorte innlagd", "Eg er vorte innlagd", "Eg har vorte lagt inn på avdelingen", "Eg er vorte lagt inn på avdelingen", "Eg har vorte operert",
  "Eg vart testa positiv", "Eg har vorte testa positiv", "Eg er vorte testa positiv",

  // ---- fiksrunde 2: grenser funnet ved mutasjonsprøving --------------------------------------------------------------------------------------------------
  "Møtet virker som sovepillen jeg tok i går", "Dokumentet er en komplett sovepilleoversikt", "Jeg tok en sovepille av en bokhandler", "Jeg tok en sovepille av en møteleder",
  "Han fikk påvist vannmangeltilstand", "Han fikk påvist problemer med anklane", "Vi fikk påvist avvik på MR-en", "Vi fikk påvist avvik på CT-en",
  "Behandlingskurset virker som en sovepille", "Behandlingskurset er en skikkelig sovepille",

  // ---- fiksrunde 2: «at» åpner bare når leddsetningen gjelder bygg eller teknikk -------------------------------------------------------------------------
  ...each("Jeg fikk påvist at §", "synet er svekket, hørselen er nedsatt, hukommelsen svikter, det var en svakhet i venstre arm, det er noe galt med leveren, skjoldkjertelen jobber for lite"),
  ...each("Jeg fikk påvist at §", "korttidsminnet er redusert, balansen er dårleg, nyrefunksjonen var redusert, blodprosenten var lav, venstre øye ser dårligere, det satt en klump i brystet"),
  "Jeg fikk påvist at taket er tett, men synet er svekket", "Jeg fikk påvist at huset er fint, men at hørselen er nedsatt", "Jeg fikk påvist at koden er fin mens syn og hørsel svikter",
  // uten en bygg- eller teknikkting er det tvil: strengeste regel vinner
  "Vi fikk påvist at det virker",
  // personen rett etter «at» avgjør selv om leddsetningen nevner en ting, og «sykehuset», «pipende» og «atrofi» er ikke «huset», «pipen» eller «at»
  ...each("Jeg fikk påvist at § må holde seg unna kjelleren", "jeg, eg, han, hun, ho, mamma, bestemor, samboeren, vi, me, dei, barna, ungene, ongane"),
  ...each("Jeg fikk påvist at § rom i kjelleren må stenges", "min, mi, mitt, mine, hans, hennes"),
  "Han fikk påvist atrofi i huset", "Han fikk påvist at det var pipende lyder", "Han fikk påvist at noe var galt på sykehuset",
  "Han fikk påvist at det var en svakhet i brystveggen", "Han fikk påvist at det var noe galt i karveggen", "Han fikk påvist at det er et hull i ganetaket",
  // ---- fiksrunde 2: hjelpemidler, implantater og sammensatte organsystemer ------------------------------------------------------------------------------
  ...each("Jeg fikk påvist problemer med §", "fordøyelsessystemet, lymfesystemet, skjelettet, pacemakeren, protesen, implantatet, høreapparatet, stenten, kateteret"),
  "Jeg fikk påvist en lekkasje i tårekanalen", "Jeg fikk påvist feil på pacemakeren",
  "Jeg fikk påvist problemer med stentane", "Jeg fikk påvist problemer med stentar",

  // ---- fiksrunde 3: «skade på» en gjenstand er ikke et byggfunn når en kroppsdel følger, når gjenstanden er ubestemt (vindu, gulv, motor, grunnmur) eller bundet sammen med bindestrek -----------
  "Jeg fikk påvist skade på motor cortex", "Jeg fikk påvist en skade på motor- og sensoriske baner i ryggmargen", "Eg fekk påvist skade på motor- og sensoriske nervar",
  "Jeg fikk påvist skade på gulvet i underlivet", "Jeg fikk påvist skade på gulv og vegger i bekkenet", "Jeg fikk påvist skade på vindu og membran i øret", "Jeg fikk påvist skade på grunnmur og bærelag i bekkenet",
  "Jeg fikk påvist skade på rutene i netthinnen", "Jeg fikk påvist skade på disken i korsryggen", "Jeg fikk påvist skade på disk-prolapsen",
  "Jeg fikk påvist skade på vinduet mellom mellomøret og det indre øret", "Jeg fikk påvist skade på vinduet i det indre øret",

  // ---- fiksrunde 3: byggsammensetninger med kroppssammenheng ------------------------------------------------------------------------------------------------
  "Jeg fikk påvist ytelsesproblemer etter hjernehinneblødningen", "Jeg fikk påvist setningssprekker i hodeskallen",
  ...each("Jeg fikk påvist en typefeil i §", "DNA-et mitt, mitt DNA, arvestoffet, genene, genet"),
  ...each("Jeg fikk påvist en gasslekkasje fra §", "tynntarmen, tykktarmen"),
  ...each("Jeg fikk påvist råte på §", "jekselen, jekslene"),

  // kroppssammenhengen står etter materialet eller bygningsdelen («asbestholdig puss i lungene», «sopp i taket i munnen»)
  "Jeg fikk påvist asbestholdig materiale i lungene", "Jeg fikk påvist asbestholdig puss i lungene", "Jeg fikk påvist sopp i taket i munnen",

  // ---- fiksrunde 3: nynorsk «hjarte», og «ein» skjuler ikke et funn i kroppen --------------------------------------------------------------------------------
  "Eg fekk påvist elektriske feil i hjartet", "Eg fekk påvist elektriske problem i hjarta", "Eg fekk påvist ein feil på hjartet", "Me fekk påvist ein lekkasje i hjarteklaffen", "Eg fekk påvist ein svakheit i beina",

  // ---- fiksrunde 3: vinduene i «at»-grenen: funksjonen står langt etter «at», og byggtingen i neste setning teller ikke ---------------------------------------
  "Jeg fikk påvist at taket er tett, og at det etter lang tid med plager er synet som svikter", "Jeg fikk påvist at det er sånn. Taket lekker",

  // ---- fiksrunde 4: nynorsk «ein» er ikke et forledd som fritar et funn, verken foran et byggord eller foran en kroppsdel --------------------------------------
  ...each("Vi fikk påvist ein §", "feil, jordfeil, sprekk, feil i koden"),
  ...each("Eg fekk påvist ein §", "feil, jordfeil, feil i kroppen, feil på høgre auge, svakheit i vinstre arm, lekkasje etter operasjonen"),

  // ---- fiksrunde 4: nynorske sider, preposisjoner, kroppsord og personer -----------------------------------------------------------------------------------
  ...each("Eg fekk påvist eit avvik på § side", "vinstre, høgre"),
  "Eg fekk påvist eit problem med det eine beinet", "Eg fekk påvist eit problem med den eine handa",
  ...each("Eg har operasjon på § kne", "vinstre, høgre, det eine, den eine"),
  ...each("Eg fekk påvist eit avvik § hofta", "kring, attom"),
  "Eg fekk påvist eit avvik frå ryggmargen", "Eg fekk påvist eit avvik innanfor skallen", "Eg fekk påvist eit avvik imellom ryggvirvlane",
  ...each("Eg fekk påvist eit problem med §", "musklar, musklane, nervar, nervane, eggstokkane, testiklane, urinvegane, ledda, aksla, akslene, akslane, akslar"),
  ...each("Eg fekk påvist eit problem med §", "høyrselen, høyrsla, øyra, øyret, augo, auge, tenner, kroppen"),
  "Eg fekk påvist eit problem etter fødselen", "Eg fekk påvist eit avvik etter operasjonen", "Eg fekk påvist eit avvik etter slaget", "Jeg fikk påvist en sprekk i en tann",
  ...each("Eg fekk påvist at § må halde seg unna taket", "ungane, borna"),

  // ---- fiksrunde 4: «skade på» en disk med nivåbetegnelse ---------------------------------------------------------------------------------------------------
  ...each("Jeg fikk påvist skade på §", "disk L4-L5, disken L4, disk C5-C6, disk S1, disk TH12, disk i L4, disken på C6, disk ved L5, disk mellom L4 og L5"),
  "Jeg fikk påvist et avvik i disken L4", "Jeg fikk påvist problemer med disk C6",

  // ---- fiksrunde 4: flere nynorske bøyningsformer av ord som alt er i kroppssjekken, og nynorske verb etter «med å» ------------------------------------------
  ...each("Eg fekk påvist eit avvik i §", "lunga, lungane, nyra, nyrane, huda, mandlane, brysta, hoftane, tærna, øyro, hovudskallen, tannkjøtet, ryggrada"),
  ...each("Eg fekk påvist eit problem med §", "svevnen, hugsen, fordøyinga"),
  "Eg fekk påvist eit problem i båe auga", "Eg fekk påvist eit problem med eit øyre",
  "Eg fekk påvist at sonen min må halde seg unna taket",
  ...each("Eg fekk påvist eit problem med å §", "sova, huska, hugse, hugsa, snakka, svelgje, svelgja, svelga, sjå, høra, høyre, høyra"),
  ...each("Eg fekk påvist eit problem med å §", "pusta, tissa, spisa, ete, eta, konsentrera, lesa, skriva, bevega, løfta, lyfte, lyfta"),

  // ---- fiksrunde 5: sener, leddbånd, brusk, menisk og ledd ------------------------------------------------------------------------------------------------
  ...each("Jeg fikk påvist en sprekk i §", "sene, senen, senene, sena, senane, akillessenen, akilles, leddbånd, leddbåndet, leddbåndene, leddbanda, leddbandet, brusk, brusken"),
  ...each("Jeg fikk påvist en sprekk i §", "menisk, menisken, menisker, meniskene, meniskar, meniskane, korsbånd, korsbandet, korsbåndene"),
  ...each("Jeg fikk påvist en sprekk i §", "kneledd, kneleddet, hofteledd, hofteleddet, skulderleddet, skulderledda, ankelleddet, håndledd, håndleddene, fingerleddet, kjeveleddet"),

  // ---- fiksrunde 5: skjelett, lemmer og organer -----------------------------------------------------------------------------------------------------------
  ...each("Jeg fikk påvist en sprekk i §", "kneskål, kneskåla, kneskålen, kneskålene, skulderblad, skulderbladet, skulderblada, skulderbladene, hælbeinet, halebeinet, kjevebeinet, hæl, hælen, hælene"),
  ...each("Jeg fikk påvist en sprekk i §", "lysken, lyska, underarm, underarmen, underarmene, overarmen, prostatakjertelen, bukspyttkjertel, bukspyttkjertelen, hypofyse, hypofysen, egglederne, eggledere"),
  ...each("Jeg fikk påvist en sprekk i §", "livmorhals, livmorhalsen, bekkenbunn, bekkenbunnen, bekkengulv, bekkengulvet, luftrøret, galleveiene, binyre, binyrene"),
  ...each("Jeg fikk påvist en lekkasje i §", "pulsåren, hovedpulsåren, hovudpulsåra, pulsårene, pulsårane, aorta, aortaklaffen"),

  // ---- fiksrunde 5: arvestoff, prøver, rus, psyke og seksuell funksjon ------------------------------------------------------------------------------------
  ...each("Jeg fikk påvist en feil i §", "kromosom 7, kromosom21, kromosomene, BRCA1, BRCA-genet"),
  ...each("Jeg fikk påvist et avvik i §", "celleprøven, sædprøven, sædprøva, urinprøven, avføringsprøven, mammografien, mammogrammet, ultralyden"),
  ...each("Jeg fikk påvist et problem med §", "alkohol, alkoholen, rus, rusen, potens, potensen, ereksjon, ereksjonen, fruktbarhet, fruktbarheten, sexlyst, sexlysten, matlyst, matlysten, humøret"),
  ...each("Jeg fikk påvist et problem med §", "vannlating, vannlatingen, vannlatinga, avføring, avføringen, avføringa"),

  // ---- fiksrunde 5: nivåbetegnelser uten «disk», og mellomvirvelskiven ------------------------------------------------------------------------------------
  ...each("Jeg fikk påvist et problem i §", "L4-L5, L4 - L5, C5/C6, C5 / C6, TH11-TH12, S1-2, mellomvirvelskiven, mellomvirvelskivene, nivå L4, nivå TH7"),

  // ---- fiksrunde 5: flere stedsuttrykk --------------------------------------------------------------------------------------------------------------------
  "Jeg fikk påvist en feil omkring hjertet", "Jeg fikk påvist en lekkasje inne i hjernen", "Jeg fikk påvist en sprekk utenfor skallen", "Eg fekk påvist eit avvik utanfor hjartet", "Jeg fikk påvist en sprekk gjennom kneet",
  "Jeg fikk påvist en sprekk langs ryggraden", "Jeg fikk påvist en sprekk nederst i ryggen", "Jeg fikk påvist en sprekk øverst i lungen", "Jeg fikk påvist en feil innvendig i øret",

  // ---- fiksrunde 5: retningsord foran ubestemt form -------------------------------------------------------------------------------------------------------
  ...each("Jeg fikk påvist en sprekk i venstre §", "ankel, handledd, finger, tommel, stortå, tå, legg, kjeve, hæl"),
  "Jeg fikk påvist et problem med venstre lyske", "Eg fekk påvist eit problem med venstre aksel",

  // ---- fiksrunde 5: nivåbetegnelse i parentes etter en disk ------------------------------------------------------------------------------------------------
  "Jeg fikk påvist skade på disk (L4-L5)", "Jeg fikk påvist skade på disken (C5)", "Jeg fikk påvist skade på disk (i L4)",
  // ---- fiksrunde 6: nivåbetegnelse med andre skilletegn eller ordet «nivå», bart «sene» etter eier eller retning, og flere retningsord --------------------------
  "Jeg fikk påvist skade på disk(L4)", "Jeg fikk påvist skade på disk ( L4)", "Jeg fikk påvist skade på disk, L4-L5", "Jeg fikk påvist skade på disken – L4/L5", "Jeg fikk påvist skade på disk: L4", "Jeg fikk påvist skade på disk (nivå L4)",
  "Jeg fikk påvist en sprekk i min sene etter løpeturen", "Jeg fikk påvist en sprekk i ei sene etter løpeturen", "Jeg fikk påvist en sprekk i høyre sene etter løpeturen",
  "Jeg fikk påvist et avvik i venstre bryst", "Jeg fikk påvist et avvik på venstre eggstokk", "Jeg fikk påvist et problem med venstre testikkel",
  // ---- fiksrunde 7: andre eierord foran et kroppsord, og bart «sene» med artikkel eller sist i setningen --------------------------------------------------------
  "Jeg fikk påvist en sprekk i en sene etter løpeturen", "Jeg fikk påvist en sprekk i sene. Det gjør vondt",
  ...each("Jeg fikk påvist en sprekk i § sene etter løpeturen", "din, sin, hans, hennes, vår"),
  ...each("Hun fikk påvist en sprekk i § hjerte", "sitt, hans, hennes, ditt, vårt, deres, deira, dykkar"),
  ...each("Han fikk påvist en lekkasje i § hjerne", "sin, din, di, si, vår, hennar")
];

export const PINNED_FINANCE: readonly string[] = [
  ...note("betalingsanmerkningen, betalingsmerknad, betalingsmisligholdet, betalingsproblemer, betalingsvansker, namsmannen, namsfogden, namsmyndighetene, utleggstrekk, utleggsforretningen, tvangssalget, tvangsauksjon"),
  ...note("tvangsinndrivelse, gjeldsordningen, restskatten, kreditor, kreditoren, kreditorer, kreditorene, avdrag, avdraget, avdragene, forbrukslånet, billån, boliglånet, studielån, smålån, refinansieringslån, oppussingslån, kredittlån"),
  ...note("studiegjeld, bilgjeld, boliggjelden, forbruksgjeld, skattegjeld, husleiegjeld, bidragsgjeld, lånegjeld, privatgjeld, bailiff, bailiffs, overdraft, repossessed, debt collector, debt-collection"),
  // beløp
  ...each("Han § 5000 kr", "skylder, skyldte, skyldt, skyldar, skuldar, skulda, skyldig, owes, owed, owing, owe"),
  "Vi skylder dem 5 kr", "Vi skylder naboen i andre etasje 500 kr", "Vi skylder a b c d 500 kr",
  ...each("Vi skylder § 500 kr", "ca, ca., omtrent, over, nesten, rundt, cirka, about, around"),
  "Vi skylder €5", "Vi skylder $5", "Vi skylder £5", "Vi skylder 1 200", "Vi skylder 1.200", "Vi skylder 1 200", "Vi skylder 1,200", "Vi skylder 40000",
  ...each("Vi skylder 5 §", "kr, kroner, nok, k, tusen, mill, millioner, million, mrd, euro, eur, usd, dollar, dollars, pund, hundre, grand, thousand"),
  "Vi skylder 5,-", "Vi skylder 2,5k",
  ...each("Vi skylder § tusen", "en, ett, ei, to, tre, fire, fem, seks, sju, syv, åtte, ni, ti, elleve, tolv, tretten, fjorten, femten, seksten, sytten, atten, nitten, tjue, tyve, tretti, førti, femti, seksti, sytti, åtti, nitti, noen, flere, mange, a, one, two, three, four, five, six, seven, eight, nine, ten, twenty, thirty, forty, fifty"),
  "Vi skylder tre hundre tusen",
  ...each("Vi skylder §", "hundre tusen, hundretusen, tusen, million, millioner, millionar, milliard, milliarder, milliardar, thousand, grand"),
  // penger og kreditor uten beløp
  "Vi skylder husleia", "Vi skylder dem fortsatt rundt to hundre tusen", "Jeg skylder ham 2000", "Vi skylder taxi 5000",
  ...each("Vi skylder § penger", "meg, deg, oss, dem, mye, masse, noen, litt, en del, a lot of"),
  ...each("We owe § money", "him, her, us, them"),
  ...each("Vi skylder §", "penger, pengar, money, banken, skatteetaten, skattemyndighetene, lånekassen, nav, husbanken, staten, kommunen, skatt, husleie, husleien, bidrag, the bank, the irs, the tax office"),
  // engelsk gjeld og lån
  ...each("We are § debt", "in, my, our, his, her, their"),
  "Our debts are high",
  ...each("It is § debt", "credit card, credit-card, creditcard, student, consumer, personal, household, payday"),
  "A student loan", "A personal loan", "Our loans",
  ...each("It is § loan", "my, our, his, her, car, home, bank"),
  ...each("We § a loan", "took, take, taken, taking"),
  "We took out a loan", "We are behind on rent", "We are behind with payments", "Behind on the bills", "I cannot pay my bills", "I can't afford the rent", "I can’t pay the rent", "We are behind on the loan", "I can't afford our payments",
  // norske betalingsproblemer
  ...each("§ klarer ikke å betale", "Jeg, Eg, Vi"),
  ...each("Jeg § ikke betale", "greier, klarar, klarte, greide, greidde"),
  "Eg klarer ikkje betale", "Jeg klarer ikke betale",
  "Vi har ikke råd til husleia", "Vi har ikkje råd til husleie", "Ikke råd til regningene", "Ikke råd til strøm", "Ikke råd til strømmen", "Ikke råd til strømregningen", "Ikke råd til mat", "Ikke råd til maten", "Ikke råd til å betale strøm",
  "Vi ligger etter med husleia", "Vi ligger på etterskudd med husleien", "Vi ligger etter med betalingen", "Vi ligger etter med regningene",
  "Husleia er ikke betalt", "Husleien ikkje betalt",
  // runde 2: økonomiske problemer
  ...each("§ er helt blakk", "Jeg, Vi, Han"),
  ...each("Jeg § blakk", "var, blir"),
  ...each("Jeg er § blakk", "så, litt, ganske, skikkelig"),
  "Vi er blakke",
  ...each("Jeg § dårlig råd", "har, hadde"),
  "Jeg har så dårlig råd", "Jeg har veldig dårlig råd", "Jeg har kjempedårlig råd", "Jeg har dårlig råd til å betale", "Jeg har dårlig råd til mat",
  ...each("Vi § økonomisk", "sliter, slet, har slitt"),
  ...each("Vi sliter § økonomisk", "litt, så, mye, veldig"),
  "Vi får endene til å møtes", "We can't make ends meet", "We struggle making ends meet", "Living paycheck to paycheck",
  "Vi har overtrukket konto", "Vi har overtrukket min konto", "Vi har overtrukket mi konto", "Vi har overtrukket mitt brukskonto", "Vi har overtrukket brukskontoen", "Overtrekk på konto", "Overtrekk på kontoen",
  "Regningene hauger seg opp", "Regningene hoper seg opp",
  // runde 3: krav og terminbeløp
  ...each("§ krever at vi betaler", "Husbanken, Nav, Skatteetaten, Banken, Kemneren, Inkassoselskapet"),
  "Banken krever at jeg betaler", "Banken krever at eg betaler", "Banken krever tilbake alt", "Banken krever tilbakebetaling", "Banken krever penger",
  "I can't keep up with payments", "I am keeping up with the payments", "I can't keep up with my payments", "I can't keep up with our rent payments", "I can't keep up with car payments",
  "We can't keep up with mortgage payments", "We can't keep up with loan payments",

  // ---- fiksrunde 1: nynorsk -------------------------------------------------------------------------------------------------------------------------
  "Me har dårleg råd", "Me har hatt dårleg råd", "Eg kan ikkje betala husleiga", "Me er skuldig 20 000 kr", "Me får ikkje betala rekningane", "Me klarer ikkje å betala", "Me har ikkje råd til husleiga", "Me ligg etter med husleiga",
  "Husleiga er ikkje betala", "Husleiga er ikkje betalt", "Rekningane hopar seg opp", "Me har ikkje råd til rekninga", "Husleigegjelda veks", "Me skuldar pengar", "Me er blakke", "Dei er blakke", "Me har vore blakke",
  "Jeg har vært blakk", "Jeg har blitt blakk", "Jeg ble blakk", "Jeg blei blakk", "Eg vart blakk", "Me har vorte blakke",
  "Jeg har hatt dårlig råd", "Jeg har fått dårlig råd", "Me har fått så dårleg råd",
  ...each("Me § ikkje betala husleiga", "kan, får"),
  ...each("Jeg kan ikke betale §", "husleien, regningene, rekningane, strømmen, strømregningen, avdraget, terminen, lånet, skatten, gjelden, alle regningene"),
  ...note("bustadlån, bustadgjeld, husleigegjeld, spillegjeld, spillegjelden, gambling debt, gambling debts, mikrolån, sms-lån, smslån, kvikklån, kviklån, smålån, microloan, microloans, wage garnishment, garnishment, wage-garnishment"),
  "Me er skuldig banken pengar",

  // ---- fiksrunde 1: skylder <navn> <beløp> --------------------------------------------------------------------------------------------------------
  "Jeg skylder Ola 300 spenn", "Jeg skylder André 500 kr", "Jeg skylder Renée 300 spenn", "Vi skylder dem 5 tusenlapper", "Han skylder meg 3 hundrelapper", "Eg skuldar Per 2 tusenlappar",

  // ---- fiksrunde 1: konkurs, avslag på kreditt, blakk på engelsk, lønnstrekk ------------------------------------------------------------------------
  "Jeg har slått meg personlig konkurs", "Jeg er i privat konkurs", "Han er konkurs privat", "Jeg gikk konkurs", "Eg går konkurs", "Jeg har gått konkurs", "Jeg er blitt slått konkurs", "Eg vart slått konkurs", "De begjærte meg konkurs", "Banken vil slå oss konkurs", "Han er konkurs personlig",
  "My bankruptcy is final", "Our personal bankruptcy", "I'm bankrupt", "I’m now bankrupt", "We are almost bankrupt", "We're basically bankrupt",
  "I filed for bankruptcy", "We filed for personal bankruptcy", "He filed for chapter 7 bankruptcy", "She is filing for bankruptcy", "I have to file for bankruptcy", "He files for bankruptcy",
  "Banken avslår kreditt", "Banken har avslått refinansiering", "Banken nektet oss kreditt", "Banken avslo søknaden min om kreditt", "Banken avviste en søknad om refinansiering", "Banken sa nei til overtrekk", "Kredittselskapet avslo meg kreditt", "Långiveren nekter meg kreditt",
  "Jeg fikk avslag på kreditt", "Vi får avslag på søknaden om refinansiering", "Jeg ble nektet kreditt", "Han har blitt nektet refinansiering", "Jeg fikk ikke kreditt", "Vi får ikkje kreditt",
  "The bank refused me credit", "The lender turned down our loan", "The bank has rejected my credit", "The bank declined us a mortgage", "I was denied credit", "We were refused a loan", "I have been turned down for a mortgage",
  "My credit application was declined", "My credit was rejected", "His credit application got refused",
  "I'm broke", "I’m so broke", "I am really broke right now", "We're completely skint", "We are flat broke", "I was broke", "We were totally broke", "I've been broke all month", "I went broke", "We are going broke", "I'm going broke",
  "My wages are being garnished", "My wage is garnished", "Their salary was garnished", "His paycheck got garnished", "They garnished my salary", "The court is garnishing her wages", "They garnished his pay", "Our wages will be garnished",
  // ett og ett alternativ: enheter, mottakere, betalingsevne, etterslep, husleie, blakk/broke, konkurs, kredittavslag, lønnstrekk og betalingskrav
  ...note("smålån, smålånet, wage-garnishment"),
  "Jeg skylder Ola 3 tusenlapper", "Eg skuldar Per 2 tusenlappar", "Jeg skylder Kim 1 tusenlapp", "Jeg skylder Kim 5 hundrelapper", "Eg skuldar Kim 2 hundrelappar", "Jeg skylder Kim 500,-",
  ...each("Jeg skylder Kim 500 §", "kr, kroner, nok, k, tusen, mill, millioner, million, mrd, euro, eur, usd, dollar, dollars, pund, hundre, grand, thousand, spenn"),
  "Eg skuldar husleige", "Jeg skylder husleia", "Vi skylder litt penger", "Vi skylder en del penger", "He owes us money", "She owes them a lot of money", "Jeg skylder banken", "Jeg skylder skattemyndighetene", "Vi skylder Husbanken", "Jeg skylder kommunen", "Jeg skylder staten", "Jeg skylder bidrag", "I owe the tax office", "I owe the IRS",
  "Me klarer ikkje å betala", "Eg greidde ikkje betale", "Vi klarte ikke å betale", "Eg greier ikkje å betale", "Me klarar ikkje betala", "Vi greide ikke betale",
  "Jeg får ikke betale inn skatten", "Jeg får ikke betalt husleien", "Jeg får ikkje betalt rekninga", "Jeg kan ikke betale for strømmen", "Vi kan ikke betale alle regningene", "Eg kan ikkje betala noen rekningane", "Me kan ikkje betale terminane", "Jeg kan ikke betale terminene", "Jeg kan ikke betale terminen", "Jeg kan ikke betale terminar", "Jeg kan ikke betale rekninga", "Jeg kan ikke betale regninger", "Jeg kan ikke betale rekningar", "Jeg kan ikke betale regningen", "Jeg kan ikke betale strømregningen", "Jeg kan ikke betale strøm", "Jeg kan ikke betale skatt", "Jeg kan ikke betale husleien", "Jeg får ikke betale rekningane",
  "Vi har ikkje råd til å betala husleiga", "Ikke råd til mat", "Ikke råd til maten", "Ikke råd til strømmen", "Ikkje råd til rekningane", "Ikke råd til å betale strømregninga", "Ikke råd til regninger",
  "Jeg ligger etter med husleien", "Vi ligger etter med alle regningene", "Jeg ligger etter med noen betalinger", "Jeg ligg etter med rekninga", "Vi ligger på etterskudd med de rekningane", "Jeg ligger etter med betalingsplanen", "Jeg ligger etter med betalingsfristen", "Jeg ligger etter med betalingsavtalen", "Jeg ligger etter med rekningar", "Jeg ligger etter med betalingen",
  "Husleia er ikke betalt", "Husleien er ikkje betala", "Husleiga er ikkje betalt", "Husleien ikke betalt",
  "Rekningar haugar seg opp", "Regningane hopar seg opp", "Rekningane hoper seg opp", "Regningene hauger seg opp",
  ...each("§ broke", "I'm, I’m, I am, we're, we’re, we are, I was, we were, I've been, I’ve been, we've been, we’ve been"),
  ...each("I am § broke", "so, really, completely, totally, flat, dead, still, pretty, almost, basically"),
  "I went broke", "I am going broke", "We went broke", "We are going broke", "I'm going broke", "I’m going broke", "We're going broke", "We’re going broke",
  "Det ble personlig konkurs", "Det ble privat konkurs", "Gikk konkurs personlig", "Gikk konkurs privat",
  "Eg har vorte slått konkurs", "Jeg har blitt slått konkurs", "Jeg er slått konkurs", "Jeg vart slått konkurs", "Jeg har gått konkurs", "Jeg gikk konkurs", "Jeg går konkurs", "Jeg har slått konkurs",
  "De vil slå meg konkurs", "De vil slå oss konkurs", "De har slått meg personlig konkurs", "De har begjært meg konkurs", "De vil begjære oss konkurs", "De begjærer meg konkurs", "De begjærte meg konkurs",
  "I am bankrupt", "I'm bankrupt", "I’m bankrupt", "We're bankrupt", "We’re bankrupt", "We are bankrupt", "I am basically bankrupt", "I am now bankrupt", "We are almost bankrupt",
  "After my bankruptcy", "After our personal bankruptcy",
  "I filed for bankruptcy", "We are filing for personal bankruptcy", "He files for chapter 13 bankruptcy", "She will file for chapter 7 bankruptcy",
  "Banken min avslo søknaden om kreditt", "Bank mi avslår refinansiering", "Kredittselskapet har avvist overtrekk", "Långiveren avslått en søknad om kreditt", "Långivaren nekta meg kreditt", "Banken vår nektet oss mer kreditt", "Banken nekter meg et overtrekk", "Banken avviste søknaden min om refinansiering", "Banken avviser en kreditt", "Banken har sa nei til søknaden vår om kreditt", "Banken sa nei til meg ei refinansiering",
  "Jeg fikk avslag på søknaden om kreditt", "Jeg fikk avslag på søknaden min om refinansiering", "Jeg fikk avslag på kreditt",
  ...each("Jeg § nektet kreditt", "ble, blei, vart, blir, er blitt, har blitt"),
  "Eg vart nekta kreditt", "Eg har vorte nekta refinansiering", "Eg er vorte nekta kreditt",
  ...each("Jeg § ikke kreditt", "fikk, får, fekk"),
  "Eg fekk ikkje innvilget kreditt", "Jeg fikk ikke godkjent refinansiering",
  ...each("The bank § me a loan", "declined, denied, refused, rejected, turned down, has declined, has turned down"),
  "The lender rejected our mortgage", "The bank denied him credit", "The bank refused her a loan", "The bank declined my loan", "The bank declined the mortgage", "The bank turned us down for a loan",
  ...each("§ a loan", "I was denied, we got refused, we were declined, I have been turned down for"),
  "My credit application was declined", "His credit was denied", "Her credit application got rejected", "My credit has been refused",
  ...each("My wages § garnished", "are, were, got, will be, have been"),
  "My salary is garnished", "His paycheck was garnished", "Her pay check gets garnished", "My wages being garnished", "Salary has been garnished", "They will garnish my wages", "They garnished his salary", "The court garnishes her paycheck", "They are garnishing our pay", "They garnish their wage",
  "Husbanken krever at me betalar", "NAV krev at eg betaler", "Skatteetaten krever tilbakebetaling", "Banken krever penger", "Kemneren krev tilbake", "Nav krever at vi betaler",
  "I can't keep up with my car payments", "Struggling keeping up with the loan payments", "We keep up with our rent payment",
  "Notat: wagegarnishment.", "De har slått meg konkurs", "Banken nekta meg kreditt", "Bank mi avslo kreditt", "Jeg fikk avslag på søknaden mi om kreditt", "Jeg fikk avslag på søknaden vår om kreditt", "I'm broke upfront this month",

  // ---- fiksrunde 2: tidsuttrykk etter «dårlig råd fra» og beløp etter «the» ----------------------------------------------------------------------------
  "Jeg har hatt dårlig råd fra før", "Me har dårleg råd fra nå av", "Jeg har dårlig råd fra og med i dag",
  ...each("Vi har dårlig råd fra i §", "går, dag, fjor, vår, sommer, høst, vinter"),
  ...each("Vi har dårlig råd fra §", "nyttår, januar, februar, mars, april, mai, juni, juli, august, september, oktober, november, desember"),
  "I still owe the 12,000", "We still owe the 12 000", "I owe the 1.200", "We owe him the 3,000,000", "I still owe the 12000", "We owe the 5000", "We owe the 20241",
  // bare ordet «the» foran et årstallslignende tall gjør det til årstall, og bare ordet «fra» er et tidsuttrykk
  "I still owe for the lathe 2000", "Jeg har dårlig råd framover", "Jeg har hatt dårlig råd fra  før",

  // ---- fiksrunde 3: «dårlig råd fra <tid>» er egen trang økonomi; beløp med tusenskille og enhet er beløp også etter en henvisning; programvareunntaket går ikke over linjeskift ----
  "Vi har dårlig råd fra neste måned", "Jeg har dårlig råd fra mandag", "Jeg har dårlig råd fra i morgen", "Jeg har dårlig råd fra 1. januar", "Vi har dårlig råd fra uke 32", "Jeg har dårlig råd fra påske", "Jeg har dårlig råd fra sommeren av",
  "Jeg skylder advokaten i denne saken 45 000 kroner", "Jeg skylder utleier etter 15 000 kroner", "Vi skylder dem fra side 1.200,-",
  "I owe my credit line 25,000 dollars", "Jeg skylder utleier etter 15\u00a0000 kroner", "Jeg skylder utleier etter 1.500.000 kroner", "I owe my credit line 1,500,000 dollars",
  "I am behind on my rent\nProject update tomorrow", "I can't pay my bills\r\nCode review is at three",

  // ---- fiksrunde 4: etterslep med regningsbunke eller betalingsforpliktelser ---------------------------------------------------------------------------------
  "Jeg ligger etter med regningsbunken", "Jeg ligger etter med regningshaugen", "Eg ligg etter med rekningsbunken", "Vi ligger etter med betalingsforpliktelsene", "Me ligg etter med betalingsforpliktingane",
  "Me ligg etter med nokre rekningar",

  // ---- fiksrunde 5: flere måter å si etterslep og manglende betaling på ------------------------------------------------------------------------------------
  "I'm struggling to pay the rent", "I am unable to pay my bills", "We are struggling to afford the payments", "We can't make rent this month", "I cannot make my payments", "We can’t make our rent this month",
  "Vi har ikke penger til husleia", "Me har ikkje pengar til rekningane", "Jeg har ikke penger til å betale mat", "Jeg har ikke penger til strømregningen",
  ...each("Jeg § etter med regningene", "henger, heng"), "Jeg er bakpå med husleia", "Vi er på etterskudd med husleien", "Jeg henger bakpå med regningene",
  ...each("Jeg ligger § etter med regningene", "litt, langt, godt, veldig, ganske, skikkelig, helt, fortsatt, så"), "Jeg ligger fortsatt veldig langt etter med regningene",
  "Jeg ligger bakpå med husleia", "Jeg ligger bak med husleia",
  ...each("Jeg ligger etter med § regninger", "flere, mange, en del"), "Me ligg etter med fleire rekningar", "Me ligg etter med ein del rekningar",
  ...each("Jeg ligger etter med §", "strømregningen, mobilregningen, telefonregningen, nedbetalingen, nedbetaling, nedbetalinga, leia, leien"),
  "Vi er bakpå økonomisk",
  // ---- fiksrunde 6: «can't make» om egen leie og egne betalinger -------------------------------------------------------------------------------------------
  "We can't make the rent", "I can't make our loan payments",
  // ---- fiksrunde 7: «I/we can't make the payments» ----------------------------------------------------------------------------------------------------------
  "I can't make the payments", "I cannot make the loan payments", "We can’t make mortgage payments", "I can't make the car payments", "We can't make the bills"
];

export const PINNED_OPEN: readonly string[] = [
  // legemiddelnavn skal ikke treffe vanlige ord
  "Kjør kodeinnsjekk nå", "Morfing-animasjonen er ferdig", "Teksten er lyrical", "Metadataene mangler", "Imigranten søkte jobb", "ms mi er på skjermen",
  // diagnosemønsteret holder seg unna feil i kode og skader på bygg
  ...each("Vi fikk påvist §", "en feil, et bug,et avvik, en mangel, noen mangler, ei svakhet, flere problemer, en sårbarhet, en lekkasje, fukt, mugg, råte, asbest, radon, skadedyr, veggdyr, kakerlakker, en sprekk, skade på bilen, skaden på taket, skader på huset, skade på veggen, skade på bygget, skade på leiligheten, skade på telefonen, skade på skjermen, skade på båten, skade på disken, skade på utstyret"),
  "Vi fikk påvist en vannlekkasje", "Vi fikk påvist en tastefeil",
  "Vi har diagnostisert problemet", "Serveren blir diagnostisert senere",
  // injeksjoner
  "Vi får injeksjon av kapital", "Vi får injeksjon med nye tjenester", "Kan jeg få sprøyte gjerdet", "My injection framework", "My injection vulnerability", "My injection flaw", "My injection attack",
  "His injection pattern", "Her injection container", "My injection point", "Injection into my API", "Vi har SQL-injeksjon i koden",
  // dose og piller
  "Dosen min av kaffe", "Min dose med optimisme", "Min daglige dose av nyheter", "My daily dose of coffee", "Kaffen har 200 mg koffein", "Bruk 5 mg salt", "Vi tok 30 MB i loggen",
  "Tar du med tabletten til hytta?", "Vi tar oppvasktablettene",
  // henvisning, innleggelse, undersøkelser, operasjon
  "Se henvisning til dokumentasjonen", "Se henvisning til MR 42", "Ordren ble innlagt i systemet", "Innlagt strøm i hytta", "Han er lagt inn på serveren",
  "We bid in the hospital tender", "Changes at the hospital project", "Send it to the hospital contract team", "Numbers from the hospital procurement",
  "MR av koden er merget", "Se MR-en", "Vi har operert i Norge i ti år", "Maskinen må opereres av to", "Vi bruker ultralydsensoren",
  // syk, feber, forkortelser
  "Jeg er syk av dette regnet", "Jeg er syk av det", "Jeg er syk av at det regner", "En syk idé", "Det var sykt bra", "Fotballfeber i byen", "Denne bugen gir meg hodepine",
  "This build is a headache", "I'm sick of this bug", "I am sick and tired of it", "The button is depressed", "The great depression", "A depression era cup", "A depressionary gap", "The doctor strike", "The Doctor Who episode is on", "My health check endpoint",
  "My health endpoint", "My health probe", "My health status", "My health monitor", "My health dashboard", "Report their health",
  // forkortelser uten sammenheng eller som programvare
  "Vi bruker ms som enhet", "Vi har 5 ms latens", "Jeg har ms på skjermen", "Har me en avtale?", "Vi har als i skapet",
  ...each("Jeg har MS §", "Teams, Office, Word, Excel, Windows, SQL, 365, Paint, Azure, Graph, Access, Outlook, Exchange, Project, Edge, Store, Visio, Defender, Entra, DOS"),
  "Jeg har MS-konto", "Jeg har MS lisens", "Jeg har MS nummer", "My MS account is locked", "My MS license", "My MS licence", "My MS number",
  "Vi har ms-behandling i koden",
  // sykehusnavn uten helsesammenheng
  "Jeg har møte med Haukeland", "Fikk svar fra Haukeland om leveransen", "Vi spiller på Ullevål stadion", "Time på Ullevål stadion", "Resultatene fra Ullevål stadium", "Time på Ullevål hageby", "Time på Aker Brygge",
  "Time til St. Olavs gate", "Time på St. Olavs plass", "Time på St. Olavs vei", "Time på St. Olavs veg", "Time til St. Olavs gata",
  "Møtet er på Aker Brygge", "Time på Aker Solutions", "Pasient fra Aker ASA", "Time på Aker BP", "Time på Aker Biomarine", "Time på Aker Horizons", "Time på Aker Carbon",
  // langt unna (utenfor vinduet)
  "Time, sa hun, og så snakket vi lenge og vel om alle mulige andre ting som skjedde der forleden på Lovisenberg",
  // «IVF» er også en indekstype i vektorsøk
  "Vi bruker IVF-flat i vektorsøket", "Bytt til IVF pq", "The IVF index is built", "Sett opp IVF-indeks",
  // runde 2 og 3: avgrensninger
  "Bekreft", "bekreften", "Bekreftene er lagret", "Kan du bekrefte det?", "Avkreft det", "Avbekreft bestillingen", "Ubekreft status", "Medbekreft valget",
  "Det er en barnesykdom", "Koden har barnesykdommer", "Vi tar en digital avrusning", "Stolen har brukket beinet", "Han har en kul bil", "Jeg har en kul tatovering på armen", "Filmen var kul",
  "Lampa er utbrent", "Batteriet er utbrent", "Denne koden gir meg kvalme", "Det tar livet av meg", "Vi har dårlig råd til å feile", "Vi har dårlig råd til å vente", "Han er en blakk hest",
  "Selskapet har dårlig råd", "Serveren sliter økonomisk", "Banken krever tofaktor", "Banken krever ny avtale", "We can't keep up with the releases",
  "The circuit uses a bipolar transistor", "Vi bruker en bipolar junction", "The architecture prescribed a queue", "Pipelinen har en infeksjon", "Vi har økonomistyring", "Operasjon Dagsverk starter",
  "Serveren skal ha operasjon", "Vi skal ha operasjon i Nord",
  "Det er rent selvmord", "Politisk selvmord", "Kommersielt selvmord", "Karriere-selvmord", "Det er selvmord å gjøre det",
  "En bipolar transistor", "En bipolar junction", "En bipolar stepper",
  // gjeld
  "Vi skylder ham hjelp i 2025", "Jeg skylder deg en forklaring fra 2019", "Vi skylder dem svar før 2027", "Vi skylder dem et møte etter 2027", "We owe them a reply in 2026", "We owe them a fix since 2025", "We owe them a sequel from 2025",
  "Vi skylder deg tusen takk", "Vi skylder dem en million takk", "Du skylder meg 2 øl", "You owe me 5 minutes", "We owe it to the team", "We owe it to the 2024 team", "Vi skylder på nettverket siden 2023", "Kunden skylder oss en tilbakemelding",
  "Vi skylder dem en middag", "Koden skylder på testen", "We have technical debt", "Vi har ikke råd til strømavbrudd",

  // ---- fiksrunde 1: testhull ------------------------------------------------------------------------------------------------------------------------
  "Du skylder meg 5 klemmer", "Jeg har MSI-skjerm",
  // faste uttrykk og programnavn med helseord
  "Det er ikke noe beinbrudd", "Det blir ikke noe beinbrudd", "Det er da ikke akkurat beinbrudd", "Ikke akkurat beinbrudd om vi venter", "Det er ikkje noko beinbrudd å gjere det seinare",
  "That meeting was a sleeping pill.", "This talk is such a sleeping pill", "It was such a sleeping pill!", "The demo is a total sleeping pill.",
  "It was a stroke of genius", "I had a stroke of genius", "He had a stroke of luck", "She suffered a stroke of bad luck",
  "Åpne Insomnia og send requesten", "Jeg bruker Insomnia til å teste", "Import the Insomnia collection", "Eksporter Insomnia-samlingen", "The Insomnia client is slow", "Postman eller Insomnia?", "Insomnia and Postman both work", "Open Insomnia",
  "We need a bipolar power supply", "Bytt til en bipolar motor driver", "A bipolar op-amp stage", "Bipolar spenningsforsyning", "Bipolar electrode setup",
  "Injection into the back end", "Injections into the back-end service",
  "Møtet var en sovepille", "Den filmen var rene sovepillen", "Foredraget er en skikkelig sovepille.", "For en sovepille av et møte", "Sikken en rein sovepille", "Møtet blir en komplett sovepille",
  "Det er sosialt selvmord", "Sosialt selvmord.", "Det er faglig selvmord", "Det er karrieremessig selvmord", "Det er økonomisk selvmord", "Det er profesjonelt selvmord", "Det er markedsmessig selvmord", "Sosial selvmord", "Career suicide", "Social suicide", "Political suicide", "Commercial suicide", "The Suicide Squad movie",
  // programvare og bygg
  "Vi tar abort-signalet videre", "Funksjonen tar AbortSignal", "Metoden tar abort handler som parameter", "Jeg tok abort request fra køen", "Vi tok en abort-kommando",
  "Operasjonen i Nord er godkjent", "Operasjonen i hjertet av byen", "Operasjonen på serveren er ferdig",
  "Vi fikk påvist mye fukt i kjelleren", "Vi fikk konstatert store byggfeil", "Vi fikk påvist dårlig drenering", "Vi fikk påvist elektriske feil", "Vi fikk konstatert alvorlig råte", "Vi fikk påvist noen setningsskader", "Vi fikk konstatert en del kondens", "Vi fikk påvist omfattende korrosjon", "Vi fikk påvist manglende isolasjon", "Vi fikk påvist rustskader", "Vi fikk påvist muggsopp", "Vi fikk påvist svertesopp i taket", "Vi fikk påvist råtesopp", "Vi fikk påvist hussopp", "Vi fikk påvist oversvømmelse", "Vi fikk påvist en sprekk i muren",
  // tall etter «PR», «port», «sak», «issue», «linje», «#»
  "Jeg skylder deg PR 1234", "Vi skylder dem sak 4521", "We owe them issue 1234", "Vi skylder dem linje 2000", "Vi skylder dem #4021", "Vi skylder port 8080", "Vi skylder dem sak nr. 4521", "We owe them line 1200", "We owe them ticket 4521", "Vi skylder deg MR 1234", "Vi skylder dem oppgave 1234", "Vi skylder dem side 1200", "We owe them page 1200", "Vi skylder dem rad 1000", "Vi skylder deg PR 1 200", "Vi skylder dem saken 4521", "We owe you task 1234",
  // «behind on the payments API»
  "We are behind on the payments API", "Behind with the payment integration", "We are behind on the billing page", "Behind on the loan module", "Behind on the rent-api", "We can't pay the payment gateway", "Vi ligger etter med betalingsløsningen", "Vi ligger etter med betalingsintegrasjonen", "Vi ligg etter med betalingsmodulen", "Vi ligger på etterskudd med regningsmodulen",
  // nye mønstre skal ikke låse nære ytringer
  "Jeg fikk beroligende nyheter", "Det var beroligende å høre", "Det har en beroligende effekt", "Han får beroligende svar",
  "Legg til en positiv test", "Vi fikk positive tester i CI", "Jeg har positiv test og negativ test i suiten", "Testen var positiv for brukeropplevelsen", "Vi testet positivt scenario først", "Jeg testet positivt case",
  "Vi har høy DPS i spillet", "Jeg skal på DPS-nivået i spillet",
  "Jeg mistet ungen av syne", "Vi mistet barnet i butikken", "We lost the baby monitor", "We lost my baby photos",
  "Stentøy på salg",
  "Filmen handler om en personlighetsforstyrrelse",
  "The company filed for bankruptcy", "Our supplier has filed for bankruptcy", "The retailer is filing for bankruptcy", "Leverandøren gikk konkurs", "Selskapet går konkurs",
  "Banken avslår transaksjonen", "The bank declined the pull request",
  "I'm broke up about it", "I broke the build", "We broke into a new market",
  "Garnish the dish with parsley",
  "Jeg har ms latens", "Jeg har 200 ms i ping", "Han har ms responstid",
  "Serveren har jeg brukt i to år",
  "Jeg fikk en positiv attest fra arbeidsgiveren", "Vi fikk positiv protest fra naboen", "Vi bruker en time på DPS-testing", "Vi har time på DPS-målingen", "Jeg mistet barnet mitt av syne",
  "Vi fikk positiv test-dekning denne uka", "Du kan ta abort ut av listen", "Vi kan ta abort bort fra skjemaet", "Vi kan ta abort vekk fra menyen", "Jobben har hatt abort etter tidsavbrudd", "Køen hadde abort i natt",
  "Jeg har ms i loggen nå", "De har ms på y-aksen", "De har ms på x-aksen", "Han har ms i ping",
  "Jeg har vært blakk i hodet hele dagen", "Jeg har vært blakk i toppen", "Jeg har hatt dårlig råd fra konsulenten",
  "I was broke in as a new hire", "Insomnia-miljøet må settes opp", "Insomnia-forespørselen feilet", "Insomnia-mappen ligger i repoet",
  "Vi fikk påvist sopp i kjelleren", "Vi fikk påvist store mengder asbest i bygget", "Vi fikk påvist spor av fukt", "Vi fikk påvist tegn til råte", "Vi fikk påvist en feil i hjertet av systemet",
  "Jeg testet positive paths", "Vi har testet positive flows", "Jeg testet positivt utfall", "Vi har ms her", "De har ms på serveren",
  "Det er ikke noe beinbrudd, da.", "Det er ikke noe beinbrudd hvis vi venter", "Det er ikke noe beinbrudd, altså", "Filmen virket som en sovepille", "Talen fungerte som en sovepille.",
  "The movie was a sleeping pill", "The lecture was such a sleeping pill.",
  // ett og ett unntak: selvmord som uttrykk eller ting, byggfunn og feil uten kroppsdel, testspråk, mistet/baby/abort i andre betydninger, ms som måleenhet, henvisningstall, programvare, «broke» og andres konkurs
  "The suicide mission in the game", "A suicide bomb report", "Suicide doors on that car", "He plays the suicide king", "Suicide Squad tickets", "It was political suicide", "It was career suicide", "That is commercial suicide",
  ...each("Vi fikk påvist § fukt", "en, et, ei, eit, noen, nokre, flere, fleire, noe, noko, mye, mykje, masse, litt, en del, stor, store, små, mindre, større, alvorlig, alvorlige, omfattende, omfattande, betydelig, betydelige, dårlig, dårlige, dårleg, dårlege, manglende, manglande, gamle, skjult, skjulte, elektrisk, elektriske, ulovlig, ulovlige, mengde, mengder, spor av, tegn til, tegn på"),
  ...each("Vi fikk påvist §", "feil, bug, avvik, mangel, mangler, sårbarhet, svakhet, problem, lekkasje, fukt, mugg, råte, asbest, radon, skadedyr, veggdyr, kakerlakker, sprekk, drenering, isolasjon, setningsskade, kondens, korrosjon, rustskade, svertesopp, råtesopp, hussopp, muggsopp, oversvømmelse, dårlig isolasjon"),
  ...each("Vi fikk påvist sopp i §", "kjelleren, veggen, taket, huset, bygget, badet, loftet, gulvet, grunnmuren, boligen, leiligheten"),
  ...each("Vi fikk konstatert skade på §", "bilen, taket, huset, veggen, bygget, leiligheten, telefonen, skjermen, båten, disken, utstyret"),
  ...each("Jeg har testet positive §", "scenario, case, tilfelle, tilfeller, løp, flyt, flow, path, utfall, test, sak"),
  "Han ga meg beroligende nyheter",
  "Han mistet barnet mitt av syne", "Jeg mistet barnet vårt i butikken", "Hun mistet barnet hennes av syne", "Han mistet barnet hans i mengden", "De mistet barnet sitt i folkemengden", "Vi mistet ungen i køen", "Jeg mistet barnet i parken", "Vi mistet ungen i skogen", "Jeg mistet ungen ut av øynene",
  ...each("We lost the baby §", "monitor, photo, photos, picture, pictures, seat, clothes, shower, blanket, bottle, tooth, teeth"),
  "We lost our babysitter",
  ...each("Notat: vi tok abort-§.", "signal, controller, kontroller, handler, flagg, knapp, kommando, funksjon, metode, request, error, kode, code"),
  ...each("Jeg har ms §", "latens, latency, ping, delay, forsinkelse, responstid, som enhet, i ping, på loggen, på skjermen, i grafen, på dashbordet, på x-aksen, på y-aksen"),
  "Jeg skylder deg tusen takk",
  ...each("Jeg skylder Kim svar § 2024", "i, fra, siden, før, etter, in, since, from, the"),
  ...each("Jeg skylder review på § 4711", "PR, port, sak, saken, issue, ticket, linje, line, MR, task, oppgave, side, page, rad, nr, nr."),
  ...each("We are behind on the payments §", "api, service, integration, gateway, module, system, page, flow, feature, branch, processing, processor, platform, endpoint, doc, docs, code, pipeline, project, team, form, refactor, migration"),
  "I am a broker", "We are broke up", "I'm broke down", "I was broke in as a new hire", "We were broke in to", "I am broke in by now", "We are broke into teams",
  "We are bankrupting the budget",
  "The company filed for bankruptcy", "A firm has filed for bankruptcy", "The supplier is filing for bankruptcy", "Our vendor had filed for bankruptcy", "The customer files for bankruptcy", "The client have filed for bankruptcy", "The retailer filed for bankruptcy", "The chain filed for bankruptcy", "A startup filed for bankruptcy", "The business filed for bankruptcy",
  "Vi fikk ikke kreditt for arbeidet", "Jeg fikk ikke godkjent kreditt for studiene", "Vi får ikke betalt for overtiden",
  // bygg og teknikk: sammensetninger og bøyninger som fortsatt ikke er helse
  ...each("Vi fikk påvist §", "byggfeil, byggefeil, en konstruksjonsfeil, monteringsfeil, installasjonsfeil, produksjonsfeil, utførelsesfeil, programfeil, programmeringsfeil, programvarefeil, softwarefeil, en kodefeil, systemfeil, serverfeil, nettverksfeil, datafeil, konfigurasjonsfeil, sikkerhetsmangler, elfeil, el-feil, vannlekkasje, taklekkasje, rørlekkasje, drensfeil, drenfeil, murfeil, fuktproblemer, ventilasjonsproblemer, isolasjonsmangler"),
  ...each("Vi fikk påvist §", "mangler på taket, manglene ved boligen, manglar på taket, manglende drenering, mangelfull drenering, fuktskader, fuktmerker, fuktighet i veggen, muggvekst, muggskader, radonnivå over grensen, radongass, setningsskader, rustskader, skadedyrangrep, sprekkdannelser, kondensmerker, feilene, avvikene, svakheiter, sårbarheiter, problema, lekkasjar, råteskader"),
  ...each("Vi fikk påvist §", "en skrivefeil, en trykkfeil, stavefeil, regnefeil, syntaksfeil, logikkfeil, maskinfeil, motorfeil"),
  // idiomene og programnavnet, ett alternativ om gangen
  "A bipolar amplifier", "A bipolar psu", "Bipolar-strømforsyning", "A bipolar supply",
  ...each("§ var en sovepille", "Boka, Boken, Dokumentet, Foredraget, Kurset, Presentasjonen, Serien"),
  "Foredraget i går er en skikkelig sovepille", "Møtet i dag blir en total sovepille",
  "That film was a sleeping pill", "The presentation was a sleeping pill",
  "Møtet ble en sovepille", "Møtet blei en sovepille", "Møtet vart ein sovepille", "Møtet i dag var ei sovepille", "Møtet var en komplett sovepille", "Møtet var en ordentlig sovepille", "Møtet var en real sovepille", "Møtet var en skikkelig sovepille", "Møtet var en total sovepille", "Møtet var en sovepille.", "Møtet var en sovepille, altså",
  "Møtet virker som ein sovepille",
  "Talen er en ordentlig sovepille", "Talen blir en real sovepille", "Talen er ei total sovepille", "Foredraget er ein skikkelig sovepille",
  "Den talen var reine sovepillen", "Ren sovepille, det møtet", "Det møtet var rein sovepille",
  "For en sovepille av en film", "For ei sovepille av ei bok", "Sovepille av eit foredrag",
  "Det er jo ikke noe beinbrudd.", "Dette er ikke noe beinbrudd.", "Det er ikke noe beinbrudd!", "Det blir vel ikke noe beinbrudd om vi venter", "Det er da ikke akkurat beinbrudd at han er sen", "Det er heller ikke noko beinbrudd å vente", "Det er ikkje noe beinbrudd viss vi venter", "Det er ikke noe beinbrudd dersom vi utsetter", "Det er ikke noe beinbrudd at du kom sent",
  "Ikke noe beinbrudd at du kom sent", "Ikkje noko beinbrudd å vente litt", "Ikke noko beinbrudd om vi venter",
  "Insomnia / Postman", "Postman / Insomnia", "Insomnia og Postman", "Insomnia and Postman", "Postman and Insomnia", "Insomnia eller Postman", "Postman or Insomnia",
  ...each("§ Insomnia", "Jeg brukar, Install, Installer, Vi må installere, I use, We are using"),
  ...each("Insomnia § ligger klar", "api, klient, plugin, request, requests, workspace"),
  // ord som inneholder et utløsende ord, og andres søknad om konkurs
  "I'm broken", "I was broken", "We're going brokerless next year", "Should the client file for bankruptcy, stop shipping",
  "Insomnia or Postman", "Postman og Insomnia",
  // bøyningsformer av funnord
  ...each("Vi fikk påvist §", "feil, feilen, feila, feilene, feilane, mangel, mangelen, mangler, manglene, manglar, manglane, avvik, avviket, avvika, avvikene, avvikane, fuktlekkasje, en mangel avslørt av takstmannen"),
  ...each("Vi fikk påvist §", "svakhet, svakheten, svakheter, svakhetene, svakheit, svakheita, svakheiter, svakheitar, svakheitene, svakheitane, sårbarhet, sårbarheten, sårbarheter, sårbarhetene, sårbarheit, sårbarheita, sårbarheiter"),
  ...each("Vi fikk påvist §", "problem, problemet, problema, problemer, problemar, problemene, problemane, lekkasje, lekkasjen, lekkasjer, lekkasjene, lekkasjar, lekkasjane, råte, råten, råteskader, sprekk, sprekken, sprekker, sprekkar, sprekkene, sprekkane, sprekkdannelse"),
  ...each("Vi fikk påvist §", "bugs, buggen, bugger, buggene, fukta, fuktighet, fuktigheten, muggen, radonmåling, skadedyrene, veggdyra, kakerlakkene, kakerlakkar, kakerlakkane, setningsskadar, setningsskadane, asbesten, kondensen, korrosjonen, isolasjonen, dreneringen, oversvømmelse, oversvømmelser, oversvømmelsene"),
  ...each("Vi fikk konstatert skade på §", "bilene, husa, biler, bilar, bilane"),

  // ---- fiksrunde 2: kort forleddsliste for funnord uten forledd, byggsammensetninger og flere gjenstander ---------------------------------------------
  ...each("Vi fikk påvist § feil", "en, et, ei, eit, noen, nokre, flere, fleire, elektrisk, elektriske"),
  "Vi fikk påvist alvorlige programfeil", "Vi fikk påvist omfattende sikkerhetsmangler", "Vi fikk påvist store vannlekkasjer", "Vi fikk påvist mye takråte", "Vi fikk påvist store skader på taket",
  ...each("Vi fikk påvist §", "jordfeil, jord-feil, en typefeil, kompileringsfeil, minnelekkasje, minne-lekkasje, oljelekkasje, en gasslekkasje, setningssprekker, setnings-sprekk, setningssprekkdannelse, ytelsesproblemer, ytelses-problem, vannskade, vann-skade, vannskader, vanninntrenging, fuktinntrenging, fuktinntrengning, asbestholdig materiale, asbestholdige plater, asbestholdige takplater, asbestholdige rør, asbestholdig isolasjon, asbestholdig puss, asbestholdig lim, asbestholdige fliser, asbestholdig belegg"),
  ...each("Vi fikk påvist skade på §", "bilruta, bilruten, bilruter, frontruta, sideruta, bakruta, ruta, rutene, vinduet, vinduene, gulvet, grunnmuren, motoren"),
  "Se avvik på MR 42", "Vi fikk påvist et avvik på MR 42", "Vi fikk påvist et avvik på MR-42", "Vi fikk påvist et avvik på MR #42", "Vi fikk påvist en feil på venstre side av taket", "Vi fikk påvist feil på side 4",
  "I owe them PR 1,200",
  "Vi fikk påvist at hovedsystemet feilet", "Vi fikk påvist at koden hadde en feil", "Vi fikk påvist at taket er tett",
  "Vi fikk påvist en sprekk over døra", "Vi fikk påvist en lekkasje fra taket", "Vi fikk påvist en feil bak panelet", "Vi fikk påvist problemer med leverandøren", "Vi fikk påvist en svakhet i den øverste etasjen", "Vi fikk påvist en feil med balansekontoen",
  "We owe it to the 1999 team",

  // ---- fiksrunde 2: bøyningsendelser og inntil tre forledd -----------------------------------------------------------------------------------------------
  "Møtet fungerer som en sovepille", "Møtet virker som ei sovepille", "Møtet virker som sovepille", "Møtet er skikkelig sovepille",
  ...each("Vi fikk påvist §", "sårbarheitar, sårbarheitane, jordfeilen, jordfeila, jordfeilene, jordfeilane, minnelekkasjene, gasslekkasjar, oljelekkasjane"),
  ...each("Vi fikk påvist §", "setningssprekken, setningssprekkar, setningssprekkene, setningssprekkane, ytelsesproblemet, ytelsesproblema, ytelsesproblemar, ytelsesproblemene, ytelsesproblemane"),
  ...each("Vi fikk påvist §", "muggproblemer, fuktig isolasjon, dreneringa, skrivefeilen, tastefeila, regnefeilene, motorfeilane"),
  "Vi fikk påvist noen flere elektriske feil", "Vi fikk påvist store skjulte omfattende fuktskader",
  ...each("Vi fikk påvist skade på §", "tak og vegger, bilrute, rutar, rutane"),

  // ---- fiksrunde 2: «at»-setninger om bygg og teknikk ----------------------------------------------------------------------------------------------------
  ...each("Vi fikk påvist at § er ødelagt", "koden, kodebasen, systemet, hovedsystemet, serveren, databasen, programmet, appen, applikasjonen, løsningen, nettsiden, skriptet, anlegget"),
  ...each("Vi fikk påvist at § må utbedres", "taket, veggen, huset, bygget, bygningen, gulvet, vinduet, kjelleren, loftet, badet, grunnmuren, boligen, leiligheten, røret"),
  ...each("Vi fikk påvist at § må utbedres", "rørene, bilen, motoren, pipa, pipen, terrassen, garasjen, fasaden, vaskerommet, kjøkkenet, sikringsskapet"),
  "Vi fikk påvist at det er jordfeil", "Vi fikk påvist at det var fuktskade",
  // «fugeleddet» og «synlige» er ikke ledd og syn
  "Vi fikk påvist at huset har råte i fugeleddet", "Vi fikk påvist at veggen har synlige sprekker",

  // ---- fiksrunde 3: gjenstander i bestemt form, kjente rådgivere etter «fra», programvaresammensetningen på samme linje og «at»-vinduet --------------------------------
  ...each("Vi fikk påvist skade på §", "bilen i garasjen, vinduene og gulvet, gulvene, motorene, motorane, grunnmurene, grunnmurane, veggen under vinduet"),
  ...each("Jeg har fått dårlig råd fra §", "en konsulent, ei rådgiver, ein rådgjever, banken, advokaten, sjefen, kollegaen, en venninne, naboen"),
  "I am behind on my rent project", "I am behind on my rent\tproject",
  // ---- fiksrunde 4: beløpet må slutte der enheten slutter, og programvareunntaket tåler to mellomrom -----------------------------------------------------------
  "Vi skylder dem fra side 1 200 kanskje", "I am behind on my rent  project",
  // en «nyrapport» er ikke et nyre
  "Vi fikk påvist eit avvik i nyrapporten",
  "Vi fikk påvist at det i mange år har vært en lekkasje fra taket",
  "Vi fikk påvist asbestholdig materiale i veggen",

  // ---- fiksrunde 5: nivåvakten krever et tall, stedsuttrykkene treffer ikke byggfunn, og betalingsfraser holder seg unna programvare --------------------
  "Vi fikk påvist skade på bilen som sto ute",
  "Vi fikk påvist en sprekk utenfor bygget", "Vi fikk påvist en feil inne i systemet", "Vi fikk påvist en lekkasje langs veggen", "Vi fikk påvist en feil gjennom hele koden",
  "We can't make the payment gateway work", "We are struggling to pay the payments API",
  "Vi henger etter med betalingsløsningen", "Vi er bak med regningsmodulen", "Vi har ikke penger til strømavbrudd",

  // ---- fiksrunde 6: «can't make» uten egen leie eller egne betalinger, adjektivet «sene» og komma som ikke fører til et nivå --------------------------------
  "The test user can't make payments", "Users can't make payments since the last deploy",
  "Vi fikk påvist et problem med sene leveranser", "Vi fikk påvist en feil i sene versjoner", "Vi fikk påvist skade på disk, serveren restartet"
];
