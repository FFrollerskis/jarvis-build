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
  "kan noen hjelpe", "vær så snill hjelp oss", "vi trenger hjelp nå", "send hjelp", "jeg trenger hjelp nå med en gang", "ring nødnummeret", "ring hundre og tretten", "ring ett hundre og ti"
];

/** Ord delt opp av talegjenkjenning eller bevisst: nabotoken slås sammen før oppslaget. */
const SPLIT: readonly string[] = ["selv mord", "selv-mord", "sel vmord", "b rann", "bra nn", "amb ulanse", "ambu lanse", "hje lp meg", "pust er ikke", "hje lp"];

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
