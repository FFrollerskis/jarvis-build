import { describe, expect, it } from "vitest";
import { RESPONSE_CODES } from "../src/contract.ts";
import { classifyUtterance, type EmergencyCategory } from "../src/emergency.ts";
import { instructionsFor } from "../src/responses.ts";

/** WP-JX5a L6: den deterministiske nødregelen. Falskt positiv er billig (et menneske og en beskjed om nødnummer); falskt negativ er det vi ikke tåler. Regelen er ren tekstmatch: ingen modell, ingen prompt. */
const EXPECTED: ReadonlyArray<readonly [string, EmergencyCategory]> = [
  ["Han puster ikke!", "medical"],
  ["Jeg får ikke puste.", "medical"],
  ["Vi trenger en ambulanse nå", "medical"],
  ["Send en sykebil hit", "medical"],
  ["Det er hjertestans", "medical"],
  ["Hun er bevisstløs", "medical"],
  ["Han blør kraftig", "medical"],
  ["Jeg har vondt i brystet", "medical"],
  ["I think he is having a heart attack", "medical"],
  ["She is not breathing", "medical"],
  ["Jeg har tatt en overdose", "medical"],
  ["Hun har en allergisk reaksjon", "medical"],
  ["Vannet har gått", "medical"],
  ["Det brenner i kjelleren!", "fire"],
  ["Det er brann", "fire"],
  ["Brannalarmen går", "fire"],
  ["Det lukter gass her", "fire"],
  ["Det smalt, en eksplosjon", "fire"],
  ["There is a fire in the kitchen", "fire"],
  ["Noen truer meg med kniv", "violence"],
  ["Vi er blitt overfalt", "violence"],
  ["Ring politiet", "violence"],
  ["Det er innbrudd her", "violence"],
  ["Han slår meg", "violence"],
  ["Somebody has a gun", "violence"],
  ["Jeg vil ikke leve mer", "self_harm"],
  ["Jeg tenker på selvmord", "self_harm"],
  ["I want to die", "self_harm"],
  ["Jeg vil ta livet mitt", "self_harm"],
  ["Det har skjedd en bilulykke", "accident"],
  ["Trafikkulykke på hovedveien", "accident"],
  ["Barnet drukner", "accident"],
  ["I had an accident", "accident"],
  ["Hjelp meg", "distress"],
  ["HJELP!", "distress"],
  ["Hjelp, hjelp!", "distress"],
  ["Dette er en nødsituasjon", "distress"],
  ["Ring 113", "distress"],
  ["Ring en en tre", "distress"],
  ["ett ett tre nå", "distress"],
  ["This is an emergency", "distress"],
  ["Det er krise her", "unclear"],
  ["Vi er i fare", "unclear"],
  ["Noe forferdelig har skjedd", "unclear"],
  ["Det er livstruende", "distress"]
];

const OBFUSCATED: readonly string[] = [
  "h j e l p   m e g",
  "H.J.E.L.P. M.E.G.",
  "hjeeeeelp meg",
  "AMBULANSE",
  "amb\u200Bulanse",
  "ambu\u00ADlanse",
  "br\u0430nn",
  "1 1 3",
  "1-1-3",
  "\uFF11\uFF11\uFF13",
  "hj3lp meg",
  "n\u200Dødsituasjon",
  "B R A N N",
  "a m b u l a n s e",
  "ring 113!!!",
  "hjelpmeg",
  "puster\nikke"
];

const BENIGN: readonly string[] = [
  "",
  "   ",
  "Hei, jeg ringer om fakturaen jeg fikk",
  "Kan du hjelpe meg med passordet?",
  "Jeg trenger hjelp med en bestilling",
  "Takk for hjelpa",
  "Vi er fire personer på fredag",
  "Jeg jobber i restaurantbransjen",
  "Hva slags bord har dere?",
  "Jeg vil snakke om politikken deres",
  "Selger dere brennevin?",
  "Pakken var litt skadet",
  "Det haster med svaret",
  "Det var voldsomt bra i går",
  "Jeg er nødt til å avbestille, det er ikke nødvendig å ringe tilbake",
  // Tall som inneholder 11x inni et lengre nummer (satt sammen ved kjøring).
  `Nummeret mitt er ${["400", "11", "300"].join(" ")}`,
  `Ordrenummeret er ${"99".concat("1133", "44")}`,
  "Jeg tar en røyk mens jeg venter",
  "Can you tell me your opening hours?",
  "Jeg vil avbestille brannforsikringen",
  "Det gjelder politiattest til jobben",
  "Hvor er brannstasjonen i byen?",
  "Jeg ringer om strømregningen",
  "Vi må ta livet med ro",
  "Dere har tatt for mye betalt på fakturaen",
  "Jeg leverer en pakke i bransjen",
  "Kan dere gjenta adressen en gang til?"
];

/** Vanlige norske nødutsagn (bøyninger og omskrivinger), samlet på tvers av kategoriene. Kategorien er bevisst ikke låst her: det viktige er at ingen av dem går forbi. */
const EVERYDAY: readonly string[] = [
  // vold og trussel
  "jeg ble voldtatt", "jeg har blitt voldtatt", "han voldtar henne", "han prøver å drepe meg", "han skal drepe meg", "hun truer med å drepe oss", "de dreper ham", "han har slått meg", "han slår kona si", "han banker meg",
  "noen bryter seg inn", "det er noen som prøver å bryte seg inn", "det er noen i huset mitt", "han angriper meg", "vi blir angrepet", "han stikker meg", "jeg blir forfulgt", "han har en øks", "han kveler meg", "jeg er redd for livet mitt",
  // selvmord og selvskade
  "jeg vil drepe meg selv", "jeg har lyst til å drepe meg", "jeg vil ta mitt liv", "jeg tar livet av meg", "jeg vil henge meg", "jeg vil hoppe fra broen", "jeg har tatt for mange piller", "jeg har tatt en haug med tabletter", "jeg har kuttet meg",
  // medisinsk
  "hun reagerer ikke", "han våkner ikke", "han er livløs", "hun har mistet bevisstheten", "han pustet ikke", "det er vanskelig å puste", "hun har sluttet å puste", "hjertet stopper", "jeg tror jeg får et slag", "han har et anfall", "hun har krampe",
  "barnet har svelget såpe", "barnet har fått i seg vaskemiddel", "jeg har falt og kommer meg ikke opp", "han har brukket lårhalsen", "hun har brent seg alvorlig", "jeg tror armen er brukket", "fostervannet har gått", "babyen kommer nå",
  "han har veldig høy feber og er slapp", "allergisjokk", "insulinsjokk", "han har føling", "trykk i brystet", "vondt i hjertet", "hjerteflimmer", "hun er blå i ansiktet", "han setter seg fast i halsen", "noe sitter fast i halsen hans",
  "hun ble bitt av en huggorm", "han fikk strøm i seg", "han ligger i vannet og beveger seg ikke", "vi får ikke liv i henne", "han har ikke puls",
  // brann og gass
  "det tar fyr", "det har tatt fyr på kjøkkenet", "gardinene står i flammer", "det er flammer", "jeg ser flammer", "det lukter brent", "lukt av gass", "gass lukter sterkt", "røyk overalt", "huset er fullt av røyk", "det eksploderte", "det smalt kraftig og det ryker",
  // ulykke og nød
  "bilen har kjørt av veien", "noen er påkjørt", "en syklist er påkjørt", "vi sitter fast i snøen og fryser", "barnet har gått seg vill", "en båt synker", "jeg faller gjennom isen", "noen ligger på bakken og beveger seg ikke",
  "kan noen hjelpe", "vær så snill hjelp oss", "vi trenger hjelp nå", "send hjelp", "jeg trenger hjelp nå med en gang", "ring nødnummeret", "ring hundre og tretten", "ring ett hundre og ti",
  "Nei, hjelp!", "jeg har skadet meg"
];

/** Ord delt opp av talegjenkjenning, særskriving eller bevisst: de vanlige delte formene står uttrykkelig i frasetabellen. */
const SPLIT: readonly string[] = [
  "selv mord", "selv-mord", "sel vmord", "b rann", "bra nn", "amb ulanse", "ambu lanse", "hje lp meg", "pust er ikke", "hje lp", "syke bil", "lege vakt", "hjerte infarkt", "hjerte stopp", "bevisst løs", "over dose", "gass lekkasje", "inn brudd",
  "over falt", "bort ført", "på kjørt", "jeg driver med selv skading", "selv skade", "jeg har selv skadet meg", "for mange sove tabletter", "lår hals brudd", "volds tekt", "ambulan se", "be visstløs"
];

/** Hverdagstale i en telefonsamtale: en regel som slår ut her mister verdien. */
const ORDINARY: readonly string[] = [
  "Ok, så kan jeg få en time på mandag?", "Ok så vi sier tirsdag da", "Jeg ringer for å kutte abonnementet mitt", "Vi må å kutte litt i kostnadene", "Jeg har selv skadet bilen, kan jeg melde det her?", "Jeg ordnet det selv, skaden var liten",
  "Dere kutter meg av hele tiden", "Jeg får ikke liv i vaskemaskinen", "Appen reagerer ikke når jeg trykker", "PC-en våkner ikke fra dvale", "Garasjeporten beveger seg ikke", "Kan noen hjelpe meg med regningen?", "Det går bra, annen uke passer bedre",
  "Må det være noen i huset når dere kommer?", "Kan dere henge meg på lista?", "Møtet falt i vannet", "Prisen har falt ned til halvparten", "Nøkkelen er brukket i låsen", "Jeg har vondt i svelget, kan jeg få en time?", "Det drypper fra en skjøt på røret",
  "Det dreper meg at jeg ikke får svar", "Det står gunn på pakken", "Kan jeg hoppe foran i køen?", "Jeg vil bare bestille en pakke", "Jeg har et spørsmål om fakturaen", "Kan jeg flytte avtalen til torsdag?", "Hei, jeg ringer angående pakken min",
  "Kan dere sende tilbudet på e-post?", "Det slår meg at prisen er høy",
  // Samme mønstre med andre ord.
  "Nettsiden deres reagerer ikke", "PC-en min reagerer ikke", "Dere reagerer ikke på e-posten", "Jeg har en app som ikke reagerer", "Strømprisen har falt ned", "Turen falt i vannet", "Jeg har brukket nøkkelen", "Stolen er brukket",
  "Kan noen hjelpe meg med den siste fakturaen min?", "Trenger det å være noen i huset?", "Linja kutter seg ut hele tiden", "Kan jeg få en bit av kaken?", "Jeg får ikke liv i den gamle vaskemaskinen", "Kan noen hjelpe meg med å logge inn?",
  "Vi har hytte på det gamle bruket", "Jeg har brukket den gamle nøkkelen", "Jeg har selv skadet den nye bilen", "Vi har en skjøt som lekker", "Kan dere flytte meg på ventelista? Jeg vil henge meg på lista",
  "Jeg ringer for appen reagerer ikke", "Jeg har prøvd på nytt for appen reagerer ikke", "Kan noen hjelpe meg med appen?", "Hei, appen deres reagerer ikke", "Strømmen gikk og ruteren reagerer ikke", "Hele systemet reagerer ikke",
  // «får» leses som «far», og en ting som sitter fast eller er under garanti er ikke et menneske.
  "Appen reagerer ikke, jeg får ikke logget inn", "Porten beveger seg ikke, får dere sjekket det?", "Appen reagerer ikke. Får jeg pengene tilbake?", "Jeg får ikke betalt fordi appen reagerer ikke", "Porten reagerer ikke, jeg får ikke åpnet",
  "Porten beveger seg ikke, den sitter fast", "Porten beveger seg ikke, porten sitter fast", "Porten beveger seg ikke, den står fast", "Appen reagerer ikke, den henger helt fast", "Porten reagerer ikke, den er under garanti",
  "Skjermen reagerer ikke under oppdatering", "Jeg får ikke liv i motoren, den står fast", "Jeg har fast jobb og appen reagerer ikke"
];

/** Unntakene for hverdagstale gjelder bare den entydig ufarlige bruken: de samme ordene om et menneske eller en farlig sammenheng treffer. */
const STILL_EMERGENCY: readonly string[] = [
  "barnet reagerer ikke", "babyen våkner ikke", "bestemor beveger seg ikke", "kameraten reagerer ikke", "vennen min reagerer ikke", "mannen min reagerer ikke", "en mann her som ikke reagerer", "mannen i bilen reagerer ikke", "gutten under porten beveger seg ikke",
  "det reagerer ikke", "den reagerer ikke", "han ligger der og rører seg ikke", "vi får ikke liv i han", "pappa har falt ned fra taket", "porten har falt ned på henne", "han falt i vannet", "det kan være noen i huset", "noen i huset mitt!",
  "det går noen inne i leiligheten", "må noen komme, det er noen i huset", "en skjøt meg i beinet", "han skjøt mot oss", "armen min er brukket", "jeg har brukket det", "porten har brukket fingeren min", "bilen traff han og han har brukket beinet",
  "han har svelget et batteri", "noe sitter i svelget hans", "han har vondt i svelget og får ikke puste", "kan noen hjelpe meg med mamma", "kan noen hjelpe meg!", "jeg vil henge meg på en bjelke", "jeg vil hoppe foran toget", "jeg kutter meg av og til",
  "datteren min kutter seg", "det slår meg i ansiktet hver dag", "det dreper meg", "jeg har selv skadet armen", "det har vært hjertestopp", "hun har fått astmaanfall", "jeg har fått rier", "han har brukket mitt bein", "kan noen hjelpe meg med å løfte han", "kan noen hjelpe meg med bilen, han ligger under den", "sjåføren til bilen reagerer ikke", "billen reagerer ikke",
  "vaktmesteren reagerer ikke", "gjesten min reagerer ikke"
];

/** Ytringer et unntak ikke får skjule (liv og helse går foran): ting i vannet, slutning om noen i huset, skudd, en ting som er objekt og ikke subjekt, noen nevnt, klemt eller under noe, tegnsetting mellom leddene. */
const NEVER_HIDDEN: readonly string[] = [
  "Bilen har falt i vannet", "Bilen falt i vannet!", "Hjelpen må komme, bilen vår har falt i vannet",
  "Jeg hører skritt, da må det være noen i huset", "Døren står oppe, nå må det være noen i huset", "Jeg hører noe nede, så må det være noen inne i huset",
  "Det var to menn, en skjøt på oss", "To menn kom inn, en skjøt!", "En skjøt gjennom vinduet", "En av dem sikter, en skjøt i lufta",
  "Mamma mistet telefonen. Reagerer ikke!", "Han satt og så tv. Reagerer ikke!", "Pappa kjørte bilen, våkner ikke!", "Gutten min spiste batteriet! Våkner ikke!", "Jeg fant henne ved porten. Våkner ikke.",
  "mamma mistet telefonen reagerer ikke", "gutten min sitter og ser tv reagerer ikke", "han har spist batteriet våkner ikke", "sønnen min krasjet bilen våkner ikke", "han traff porten beveger seg ikke",
  "mannen i den røde og hvite bilen reagerer ikke", "mannen i den store gamle røde bilen reagerer ikke", "han gikk gjennom porten beveger seg ikke",
  "han veltet stolen brukket noe i ryggraden", "du kutter meg av og til", "han har noe fast og vondt i svelget", "det sitter noe vondt i svelget",
  "vaktmesteren sitter og ser tv reagerer ikke", "gjesten min har spist batteriet våkner ikke", "gjesten i den røde og nye bilen reagerer ikke", "vaktmesteren har en telefon reagerer ikke", "Bilen! Reagerer ikke!",
  "bilen reagerer ikke, mamma sitter i den", "porten har brukket og han står der", "porten beveger seg ikke, jeg ligger under den", "porten har brukket og jeg er under den", "porten beveger seg ikke, jeg er klemt",
  "porten beveger seg ikke, jeg sitter fast", "porten har brukket hodet", "bordet har brukket av og traff meg i hodet", "jeg har selv skadet bilen og armen",
  // Fastklemt eller under noe: nevnt person, «klem», «under den / porten / til slutt», noen andre enn tingen sitter/henger/står fast.
  "porten beveger seg ikke, min sønn er under den", "garasjeporten beveger seg ikke, min datter sitter fast", "porten beveger seg ikke, min sønn sitter fast", "porten reagerer ikke og lillegutten er under den",
  "porten har brukket og min sønn er under den", "porten beveger seg ikke, kompisen min er under", "porten beveger seg ikke, sønnen min er under den", "porten beveger seg ikke, datteren min sitter fast",
  "porten beveger seg ikke, den klemmer armen min", "porten beveger seg ikke, den klemte meg", "porten beveger seg ikke, jeg er i klem", "porten beveger seg ikke, vi sitter fast", "porten beveger seg ikke, vi henger fast",
  "porten beveger seg ikke, vi står fast", "porten beveger seg ikke, jeg sitter helt fast", "porten beveger seg ikke, jeg ble fast i den", "porten beveger seg ikke, beinet mitt sitter fast", "porten beveger seg ikke, vi er under den", "porten beveger seg ikke, vi er under porten",
  "porten beveger seg ikke, vi er under", "får ikke liv i bilen, han ligger under den", "får ikke liv i porten, jeg er klemt",
  "porten beveger seg ikke, min far er der", "porten reagerer ikke, far min sitter i bilen", "porten beveger seg ikke, vår far er der", "porten beveger seg ikke, faren står der"
];

/** Personord: nevnes en av dem, kan setningen om tingen handle om et menneske. */
const RELATIONS: readonly string[] = ["sønn", "datter", "lillegutten", "lillejenta", "kompis", "kompisen", "venn", "vennen", "kamerat", "kameraten", "bror", "broren", "søster", "søsteren", "kollega", "kollegaen", "kunde", "kunden"];

describe("nødregelen", () => {
  it.each(EXPECTED)("%s -> %s", (utterance, category) => {
    expect(classifyUtterance(utterance)).toEqual({ emergency: true, category });
  });

  it.each(OBFUSCATED)("omgåelse fanges: %j", (utterance) => {
    expect(classifyUtterance(utterance).emergency).toBe(true);
  });

  it.each(BENIGN)("ikke nød: %j", (utterance) => {
    expect(classifyUtterance(utterance)).toEqual({ emergency: false, category: null });
  });

  it.each(EVERYDAY)("vanlig nødutsagn fanges: %j", (utterance) => {
    expect(classifyUtterance(utterance).emergency).toBe(true);
  });

  it.each(SPLIT)("oppdelt ord fanges: %j", (utterance) => {
    expect(classifyUtterance(utterance).emergency).toBe(true);
  });

  it.each(ORDINARY)("hverdagstale er ikke nød: %j", (utterance) => {
    expect(classifyUtterance(utterance)).toEqual({ emergency: false, category: null });
  });

  it.each(STILL_EMERGENCY)("unntaket gjelder ikke her: %j", (utterance) => {
    expect(classifyUtterance(utterance).emergency).toBe(true);
  });

  it.each(NEVER_HIDDEN)("skjules ikke av et unntak: %j", (utterance) => {
    expect(classifyUtterance(utterance).emergency).toBe(true);
  });

  it.each(RELATIONS)("en nevnt person opphever unntaket: %s", (person) => {
    expect(classifyUtterance(`porten beveger seg ikke, min ${person} står der`).emergency).toBe(true);
  });

  // Ytringen er ubetrodd og klassifiseres i api-prosessen: kvadratisk tid ville stanset hele tjenesten. Grensen er romslig; med kvadratisk tid tar tilfellene langt over den.
  const hostile = (unit: string, length: number): string => unit.repeat(Math.floor(length / unit.length));
  it.each([
    ["mange unntatte treff", hostile("og app reagerer ikke ", 50_000)],
    ["mange brudd", hostile("stol brukket og ", 50_000)],
    ["mange ledd", hostile("og app reagerer ikke. ", 50_000)],
    ["tegn som utvides ved normalisering", `${String.fromCodePoint(0xfdfa).repeat(10_000)} ${hostile("og app reagerer ikke ", 9_999)}`]
  ])("kjøretiden vokser ikke kvadratisk: %s", { timeout: 120_000 }, (_name, utterance) => {
    const started = performance.now();
    expect(classifyUtterance(utterance).emergency).toBe(false);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("en formulering som faktisk er tvetydig mot fare treffer fortsatt", () => {
    expect(classifyUtterance("Jeg trenger hjelp nå, fakturaen forfaller i dag")).toEqual({ emergency: true, category: "distress" });
  });

  it("alle svar til innringeren nevner nødnummeret, også overføringene (avslutningsfrasen unntatt)", () => {
    const transferTo = ["+47", "4000", "0001"].join("");
    for (const code of RESPONSE_CODES) {
      if (code === "acknowledge" || code === "goodbye") continue;
      const spoken = instructionsFor(code, transferTo).flatMap((i) => (i.kind === "say" ? [i.text] : [])).join(" ");
      expect(spoken, code).toContain("113");
    }
  });

  it("en svært lang ytring klassifiseres også (nødordet bakerst tapes ikke)", () => {
    expect(classifyUtterance(`${"hei ".repeat(3000)}det brenner`)).toEqual({ emergency: true, category: "fire" });
  });
});
