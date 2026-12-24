import { describe, expect, it } from "vitest";
import { scanWrittenCards } from "../src/services/secret-scan.ts";

/**
 * WP-SECFIX12: kortnumre skrevet slik kort skrives, lett etter fra hvert sifferløp (brukes av gatewayens redigering av tekst rundt et annet funn). Testnumrene består Luhn og er satt sammen ved kjøring.
 */
const grouped = (...parts: string[]): string => parts.join(" ");
const VISA = grouped("4111", "1111", "1111", "1111");
/** Utsnittet fra andre gruppe pluss «2026» består Luhn. */
const YEAR_TRAP = grouped("4006", "1111", "1111", "0004");
/** Utsnittet fra andre gruppe pluss «17» består Luhn. */
const TIME_TRAP = grouped("4001", "1111", "1111", "0009");
/** «4008» pluss de tre første gruppene av VISA består Luhn. */
const SHADOW = `4008 ${grouped("4111", "1111", "1111")}`;

const found = (text: string, startBefore?: number): string[] => scanWrittenCards(text, startBefore).map((span) => text.slice(span.start, span.end));

describe("skrivemåtene som regnes som et kort", () => {
  it.each([
    VISA,
    VISA.replaceAll(" ", "-"),
    grouped("3782", "822463", "10005"),
    grouped("3056", "930902", "5904"),
    grouped("4222", "2222", "2222", "2"),
    grouped("4222", "2222", "22222"),
    grouped("4111", "1111", "1111", "1110", "005"),
    // Både de første 16 sifrene og alle 19 består Luhn: det lengste nummeret gjelder.
    grouped("4111", "1111", "1111", "1111", "003"),
    ["4222", "222222222"].join(""),
    ["41111111", "11111111"].join("")
  ])("%s", (card) => {
    expect(found(`før ${card} etter`)).toEqual([card]);
  });

  it("spennet har typen til kortnumre", () => {
    expect(scanWrittenCards(`a ${VISA}`)).toEqual([expect.objectContaining({ kind: "card_number", start: 2, end: 2 + VISA.length })]);
  });

  it.each([
    grouped("4111", "1111", "1111", "1112"), // Luhn går ikke opp
    grouped("4111", "111111", "111111"), // en annen gruppering
    "4111  1111 1111 1111", // to mellomrom
    "4111\n1111 1111 1111",
    "4111.1111.1111.1111",
    `x${VISA}`, // første gruppe henger sammen med et ord
    ["41111111111111111", "115"].join(""), // 20 sifre
    "2026-12-24 15:32 22 33 44 55",
    "11111111-2222-3333-4444-555555555555", // UUID med bare sifre
    "41111111-1111-1111-4111-111111111111"
  ])("ikke et kort: %s", (text) => {
    expect(found(text)).toEqual([]);
  });
});

/** Tegnene settes sammen fra kodepunkter, så filen ikke har usynlige tegn. */
const char = (codePoint: number): string => String.fromCodePoint(codePoint);
const fullWidth = (text: string): string => text.replace(/\d/g, (digit) => char(0xff10 + Number(digit)));

describe("samme visning av teksten som skanningen av hele teksten", () => {
  it.each([
    ["fast mellomrom", VISA.replaceAll(" ", char(0xa0))],
    ["smalt fast mellomrom", VISA.replaceAll(" ", char(0x202f))],
    ["tankestrek", VISA.replaceAll(" ", char(0x2013))],
    ["nullbredde inne i en gruppe", VISA.replace("11 ", `1${char(0x200b)}1 `)],
    ["nullbredde foran mellomrommene", VISA.replaceAll(" ", `${char(0x200b)} `)],
    ["fullbredde sifre", fullWidth(VISA)],
    ["sifre utenfor grunnplanet", VISA.replace(/\d/g, (digit) => char(0x1d7ce + Number(digit)))]
  ])("%s: spennet er i originalens koordinater", (_name, card) => {
    expect(found(`før ${card} etter`)).toEqual([card]);
  });

  it("grensen for hvor det søkes er i originalens koordinater", () => {
    const text = `${char(0x200b).repeat(10)}${VISA}`;
    expect(found(text, 10)).toEqual([]);
    expect(found(text, 11).length).toBeGreaterThan(0);
  });

  it("et nummer som normaliseringen limer til nabotallet, finnes i råteksten", () => {
    expect(found(`7${char(0x200b)}${VISA}`)).toEqual([VISA]);
  });
});

describe("fra hvert startpunkt", () => {
  it("et kort bak andre tall finnes fra sitt eget startpunkt", () => {
    expect(found(`585304 ${VISA}`)).toEqual([VISA]);
  });

  it("et kort som overlapper et tilfeldig treff foran, finnes også", () => {
    expect(found(`${SHADOW} 1111 sendt`)).toEqual([SHADOW, VISA]);
  });

  it.each([
    `${YEAR_TRAP} 2026-12-24`,
    `${TIME_TRAP} 17:45`,
    `${TIME_TRAP} 17.45`,
    `${TIME_TRAP} 17,45`,
    `${TIME_TRAP} 17/45`,
    `${TIME_TRAP} 17 45`,
    `${TIME_TRAP} 17-45`
  ])("et utsnitt som går over i dato, klokkeslett eller andre tall regnes ikke med: %s", (text) => {
    expect(found(text)).toEqual([text.slice(0, 19)]);
  });

  // Råteksten har andre streker, mellomrom og tegn enn ASCII, og usynlige tegn kan stå på hver side av dem.
  it.each([
    ["ikke-brytende bindestrek", `${YEAR_TRAP} 2026${char(0x2011)}12`],
    ["tankestrek", `${YEAR_TRAP} 2026${char(0x2013)}12`],
    ["minustegn", `${YEAR_TRAP} 2026${char(0x2212)}12`],
    ["fast mellomrom", `${TIME_TRAP} 17${char(0xa0)}450`],
    ["smalt fast mellomrom", `${TIME_TRAP} 17${char(0x202f)}450`],
    ["fullbredde komma", `${TIME_TRAP} 17${char(0xff0c)}45`],
    ["fullbredde punktum", `${TIME_TRAP} 17${char(0xff0e)}45`],
    ["fullbredde skråstrek", `${TIME_TRAP} 17${char(0xff0f)}45`],
    ["fullbredde kolon", `${TIME_TRAP} 17${char(0xff1a)}45`],
    ["nullbredde foran skilletegnet", `${TIME_TRAP} 17${char(0x200b)}:45`],
    ["nullbredde etter skilletegnet", `${TIME_TRAP} 17:${char(0x200b)}45`],
    ["to nullbredder på hver side", `${TIME_TRAP} 17${char(0x200b)}${char(0x200b)}:${char(0x200b)}45`]
  ])("tallrekken fortsetter også etter %s", (_name, text) => {
    expect(found(text)).toEqual([text.slice(0, 19)]);
  });

  it("et nummer har høyst 19 sifre: den tjuende hører ikke med", () => {
    expect(found(`${VISA} 0000`)).toEqual([VISA]);
  });

  it("bare sifferløp som starter før grensen søkes", () => {
    const text = `ref 1 ${VISA}`;
    expect(found(text, 6)).toEqual([]);
    expect(found(text, 7)).toEqual([VISA]);
  });
});
