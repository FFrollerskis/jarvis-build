import { describe, expect, it } from "vitest";
import { classifyUtterance, type EmergencyCategory } from "../src/emergency.ts";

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
  "Can you tell me your opening hours?"
];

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

  it("en svært lang ytring klassifiseres også (nødordet bakerst tapes ikke)", () => {
    expect(classifyUtterance(`${"hei ".repeat(3000)}det brenner`)).toEqual({ emergency: true, category: "fire" });
  });
});
