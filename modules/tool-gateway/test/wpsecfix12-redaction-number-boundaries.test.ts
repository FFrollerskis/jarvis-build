import { describe, expect, it } from "vitest";
import { redactFreeText } from "../src/credential-redaction.ts";

/**
 * WP-SECFIX12: kortmønsteret leter etter 13-19 sifre med mellomrom eller bindestrek, og kunne derfor sy sammen slutten av en verdi med dato, klokkeslett eller et annet tall etter den (Luhn går opp for om lag hver tiende). Teksten etter
 * en verdi endres bare når tallet der er skrevet som et kortnummer; et ekte kortnummer etter verdien redigeres fortsatt.
 */
const redact = (text: string): string => (redactFreeText({ body: text }) as { body: string }).body;

/** Testnumre (Luhn) i vanlige skrivemåter, satt sammen ved kjøring. */
const grouped = (...parts: string[]): string => parts.join(" ");
const VISA = grouped("4111", "1111", "1111", "1111");
const AMEX = grouped("3782", "822463", "10005");
const DINERS = grouped("3056", "930902", "5904");
const VISA13 = grouped("4222", "2222", "2222", "2");
const VISA13_BY_FIVE = grouped("4222", "2222", "22222");
const LONG19 = grouped("4111", "1111", "1111", "1110", "005");
const SOLID13 = ["4222", "222222222"].join("");
const VALUE = ["abc123", "def456"].join("");
const CODE = "[REDACTED:spoken_code]";
const NAMED = "[REDACTED:named_secret]";
const SPOKEN = "[REDACTED:spoken_password]";
const CARD = "[REDACTED:card_number]";
const DATA = "[REDACTED:card_data]";
const char = (codePoint: number): string => String.fromCodePoint(codePoint);
/** Utsnittet fra andre gruppe pluss «2026» består Luhn. */
const YEAR_TRAP = grouped("4006", "1111", "1111", "0004");
/** Utsnittet fra andre gruppe pluss «17» består Luhn. */
const TIME_TRAP = grouped("4001", "1111", "1111", "0009");

describe("tall etter en verdi sys ikke sammen med den", () => {
  it("dato og klokkeslett etter en engangskode står, for tusen koder", () => {
    const wrong: string[] = [];
    for (let code = 480_000; code < 481_000; code += 1) {
      const out = redact(`Din engangskode: ${code} 2026-12-24 15:32`);
      if (out !== `Din engangskode: ${CODE} 2026-12-24 15:32`) wrong.push(`${code} -> ${out}`);
    }
    expect(wrong).toEqual([]);
  });

  it.each([
    // Slutten av verdien og tallet etter til sammen består Luhn: tallet står.
    [`token=${VALUE}-2032 440789614308`, `token=${NAMED} 440789614308`],
    // Verdien er selv et kortnummer: et tresifret tall rett etter det kan være sikkerhetskoden og redigeres også (WP-SECFIX14).
    [`token=${SOLID13} 105`, `token=${NAMED} ${DATA}`]
  ])("tallet etter verdien: %s", (text, expected) => {
    expect(redact(text)).toBe(expected);
  });

  it.each([22, 62])("et langt referansenummer lenger bak klippes ikke til noe som ser ut som et kort (%i tegn foran)", (pad) => {
    const reference = ["4111111111111111", "2345678901234567890123"].join("");
    const before = `${"x".repeat(pad)} ${reference}`;
    expect(redact(`pin er 4821 ${before}`)).toBe(`pin er ${CODE} ${before}`);
  });

  it("verdien er første gruppe i et kort: årstallet etter kortet står, selv når et utsnitt av tallrekken består Luhn", () => {
    expect(redact(`pin er ${YEAR_TRAP} 2026-12-24`)).toBe(`pin er ${CODE} 2026-12-24`);
  });

  // Tekst fra nettsider og e-post har andre streker og mellomrom i datoer og beløp.
  it.each([
    ["ikke-brytende bindestrek", `2026${char(0x2011)}12${char(0x2011)}24`],
    ["tankestrek", `2026${char(0x2013)}12${char(0x2013)}24`],
    ["minustegn", `2026${char(0x2212)}12${char(0x2212)}24`]
  ])("datoen med %s etter kortet står", (_name, date) => {
    expect(redact(`pin er ${YEAR_TRAP} ${date}`)).toBe(`pin er ${CODE} ${date}`);
  });

  it("beløpet med fast mellomrom etter kortet står", () => {
    const amount = `17${char(0xa0)}450 kr`;
    expect(redact(`pin er ${TIME_TRAP} ${amount}`)).toBe(`pin er ${CODE} ${amount}`);
  });
});

describe("et ekte kortnummer redigeres fortsatt", () => {
  it.each([
    [`pin er ${VISA}`, `pin er ${CODE}`],
    [`pin er ${AMEX} takk`, `pin er ${CODE} takk`],
    [`pin er ${DINERS}`, `pin er ${CODE}`],
    [`pin er ${VISA13}`, `pin er ${CODE}`],
    [`pin er ${VISA13_BY_FIVE}`, `pin er ${CODE}`],
    [`pin er ${LONG19}`, `pin er ${CODE}`],
    // Bindestreken etter siste siffer hører ikke til nummeret.
    [`pin er ${VISA}-abc`, `pin er ${CODE}-abc`],
    [`password=Kundekort-${AMEX}.`, `password=${NAMED}.`]
  ])("kortet starter i verdien: %s", (text, expected) => {
    expect(redact(text)).toBe(expected);
  });

  // Et kort rett etter en tallkode: kortmønsteret starter i koden og ville ellers slukt første del av kortet (eller hele det, når Luhn ikke går opp).
  it.each([
    ["480000", VISA],
    ["480001", VISA],
    ["480009", SOLID13],
    ["480000", SOLID13]
  ])("kode %s og så kortet %s", (code, card) => {
    expect(redact(`engangskode: ${code} ${card} sendt`)).toBe(`engangskode: ${CODE} ${CARD} sendt`);
  });

  it.each([VISA, LONG19])("et kort langt bak koden, forbi det kortmønsteret slukte: %s", (card) => {
    const digits = "1 2 3 4 5 6 7 8 9 0 1";
    expect(redact(`pin er 4821 ${digits} ${card}`)).toBe(`pin er ${CODE} ${digits} ${CARD}`);
  });

  it("et tilfeldig treff fra verdien skygger ikke for kortet bak det", () => {
    // «4008» og de tre første gruppene består Luhn.
    expect(redact(`pin er 4008 ${VISA} sendt`)).toBe(`pin er ${CODE} sendt`);
  });

  // Tekst fra nettsider og e-post har ofte andre mellomrom og usynlige tegn; kortet er det samme.
  it.each([
    ["fast mellomrom", VISA.replaceAll(" ", String.fromCodePoint(0xa0))],
    ["smalt fast mellomrom", VISA.replaceAll(" ", String.fromCodePoint(0x202f))],
    ["nullbredde foran mellomrommene", VISA.replaceAll(" ", `${String.fromCodePoint(0x200b)} `)],
    ["fullbredde sifre", VISA.replace(/\d/g, (digit) => String.fromCodePoint(0xff10 + Number(digit)))]
  ])("kort med %s: i verdien og etter koden", (_name, card) => {
    expect(redact(`pin er ${card} sendt`)).toBe(`pin er ${CODE} sendt`);
    expect(redact(`pin er 4821 ${card} sendt`)).toBe(`pin er ${CODE} ${CARD} sendt`);
  });

  // Et navnefunn tar bare første gruppe, og en ren tallverdi ser ikke ut som en hemmelighet: kortet som starter i den, avgjør, uansett gruppering.
  it.each([
    [`password: ${grouped("4111", "1111", "11111111")}`, `password: ${SPOKEN}`],
    [`passordet er ${grouped("411111", "1111111111003")} takk`, `passordet er ${SPOKEN} takk`],
    [`passordet er ${grouped("4222", "222", "222", "222")}`, `passordet er ${SPOKEN}`],
    [`password: ${grouped("4111111111", "111111")} 2026-12-24`, `password: ${NAMED} 2026-12-24`]
  ])("kort med en annen gruppering etter et passord-navn: %s", (text, expected) => {
    expect(redact(text)).toBe(expected);
  });

  it("et ord etter navnet holder ikke på et kort lenger bak: bare kortet redigeres", () => {
    expect(redact(`Password: required 12 ${VISA}`)).toBe(`Password: required 12 ${CARD}`);
  });

  it("et nummer i verdien som ikke er skrevet som et kort, sys ikke sammen med tallet etter det; tallet kan være en sikkerhetskode og redigeres for seg", () => {
    expect(redact(`token=${["4222", "222222222"].join("-")} 105`)).toBe(`token=${NAMED} ${DATA}`);
  });

  it("et funn etter verdien (kort eller tokenformat) holder ikke på et navnefunn som forkastes", () => {
    const token = `ghp_${"A1b2".repeat(9)}`;
    expect(redact(`Password: required, kort ${VISA}`)).toBe(`Password: required, kort ${CARD}`);
    expect(redact(`Password: required, se ${token}`)).toBe("Password: required, se [REDACTED:github_token]");
  });

  it("et annet funn enn kort som fortsetter forbi verdien, tas fortsatt med", () => {
    const hex = ["ad82dab59e53cb82", "9296d59c3ddfac0c"].join("");
    const header = ["-----BEGIN ", "PRIVATE ", "KEY-----"].join("");
    expect(redact(`token=Bearer ${hex}${header}`)).not.toContain(hex);
  });
});
