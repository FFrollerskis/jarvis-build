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
  "Det er ikke noe beinbrudd på røntgen", "Det er ikke noe beinbrudd, bare en forstuing", "Det hun ga meg var en sovepille.", "What I took was a sleeping pill.", "The thing she gave me was a sleeping pill.", "Det var en sovepille."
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
  "My wages are being garnished", "My wage is garnished", "Their salary was garnished", "His paycheck got garnished", "They garnished my salary", "The court is garnishing her wages", "They garnished his pay", "Our wages will be garnished"
];

export const PINNED_OPEN: readonly string[] = [
  // legemiddelnavn skal ikke treffe vanlige ord
  "Kjør kodeinnsjekk nå", "Morfing-animasjonen er ferdig", "Teksten er lyrical", "Metadataene mangler", "Imigranten søkte jobb", "ms mi er på skjermen",
  // diagnosemønsteret holder seg unna feil i kode og skader på bygg
  ...each("Vi fikk påvist §", "at det virker, en feil, et bug, et avvik, en mangel, noen mangler, ei svakhet, flere problemer, en sårbarhet, en lekkasje, fukt, mugg, råte, asbest, radon, skadedyr, veggdyr, kakerlakker, en sprekk, skade på bilen, skaden på taket, skader på huset, skade på veggen, skade på bygget, skade på leiligheten, skade på telefonen, skade på skjermen, skade på båten, skade på disken, skade på utstyret"),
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
  "Møtet var en sovepille", "Den filmen var rene sovepillen", "Foredraget er en skikkelig sovepille.", "For en sovepille av et møte", "Det fungerer som en sovepille!", "Sikken en rein sovepille", "Møtet blir en komplett sovepille",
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
  "The movie was a sleeping pill", "The lecture was such a sleeping pill."
];
