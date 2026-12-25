import { describe, expect, it } from "vitest";
import { scanStructuredForSecrets } from "../src/services/secret-scan-structured.ts";
import { redactForLog, scanForSecrets } from "../src/services/secret-scan.ts";

/**
 * WP-SECFIX14: utløp og sikkerhetskode ved et kortnummer redigeres sammen med nummeret. Testverdiene består Luhn og er satt sammen ved kjøring (ingen ekte kort).
 */
const VISA = ["4111", "1111", "1111", "1111"].join(" ");
const SOLID = VISA.replaceAll(" ", "");
const AMEX = ["3782", "822463", "10005"].join(" ");
const CVV = "987";
const CVV4 = "9876";
const MM = "11";
const YY = "29";
const SLASH = `${MM}/${YY}`;
const CARD = "[REDACTED:card_number]";
const DATA = "[REDACTED:card_data]";

const gone = (text: string, ...parts: readonly string[]): void => {
  const out = scanForSecrets(text).text;
  for (const part of parts) expect(out, `${text} -> ${out}`).not.toContain(part);
};

describe("tillegg rett etter kortnummeret", () => {
  it.each([
    ["tre sifre", ` ${CVV}`, [CVV]],
    ["fire sifre", ` ${CVV4}`, [CVV4]],
    ["skråstrek", ` ${SLASH}`, [SLASH]],
    ["mellomrom", ` ${MM} ${YY}`, [` ${MM} ${YY}`]],
    ["bindestrek", ` ${MM}-${YY}`, [`${MM}-${YY}`]],
    ["punktum", ` ${MM}.${YY}`, [`${MM}.${YY}`]],
    ["fire årssifre", ` ${MM}/20${YY}`, [`${MM}/20${YY}`]],
    ["år først", ` 20${YY}-${MM}`, [`20${YY}-${MM}`]],
    ["utløp og kode", ` ${SLASH} ${CVV}`, [SLASH, CVV]],
    ["kode og utløp", ` ${CVV} ${SLASH}`, [CVV, SLASH]],
    ["komma", `, ${SLASH}, ${CVV}`, [SLASH, CVV]],
    ["kommaseparert", `,${CVV},${SLASH}`, [CVV, SLASH]],
    ["skilt med strek", ` | ${SLASH} | ${CVV}`, [SLASH, CVV]],
    ["parentes", ` (${SLASH}) ${CVV}`, [SLASH, CVV]],
    ["linjeskift", `\n${SLASH}\n${CVV}`, [SLASH, CVV]],
    ["linjeskift uten utløp", `\n${CVV}`, [CVV]],
    ["ny linje og så et kort til", `\n${CVV} ${VISA}`, [CVV]],
    ["navn mellom", ` kortholder ${SLASH} ${CVV}`, [SLASH, CVV]],
    ["egne kolonner", `,${MM},20${YY},${CVV}`, [`,${MM},`, `20${YY}`, CVV]],
    ["egne linjer", `\n${MM}\n${YY}\n${CVV}`, [`\n${MM}\n`, CVV]],
    ["kolonner uten ledende null", `,7,${YY},${CVV}`, [`,7,`, `,${YY}`, CVV]],
    ["ett siffer og fire årssifre", ` 7.20${YY}`, [`7.20${YY}`]],
    ["kolon-poster", `:${MM}${YY}:${CVV}`, [`${MM}${YY}`, CVV]],
    ["komma uten mellomrom", `,${MM}${YY},${CVV}`, [`${MM}${YY}`, CVV]],
    ["magnetstripe", `=29${MM}2011000000${CVV}`, [`29${MM}2011`]],
    ["måned og fire årssifre uten skille", ` ${MM}20${YY} ${CVV}`, [`${MM}20${YY}`, CVV]],
    ["poster med skråstrek", `/${MM}/${YY}/${CVV}`, [`${MM}/${YY}`, CVV]],
    ["poster med bindestrek", `-${MM}-${YY}-${CVV}`, [`${MM}-${YY}`, CVV]],
    ["kolon etter skrått utløp", `:${MM}/${YY}:${CVV}`, [`${MM}/${YY}`, CVV]],
    ["tekst etter", ` ${SLASH} ${CVV} takk`, [SLASH, CVV]],
    ["kode, komma og utløp", ` ${CVV},${Number(MM) % 10} / 20${YY}`, [CVV, `/ 20${YY}`]]
  ])("%s", (_name, after, parts) => {
    for (const card of [VISA, SOLID, AMEX]) {
      for (const before of ["", "kort ", "password: "]) gone(`${before}${card}${after}`, ...parts);
    }
  });

  it.each([0x200b, 0x2060, 0xfeff, 0x00ad, 0x0903, 0xe000, 0xfffd, 0x0007])("usynlig tegn (U+%s) mellom feltene skiller dem", (code) => {
    const sep = String.fromCodePoint(code);
    // Koden 123 gjør at nummeret og koden sammen ikke består kontrollsifferet: bare et eget felt kan fange den.
    for (const value of ["123", CVV]) {
      gone(`kort ${SOLID}${sep}${value}`, value);
      gone(`kort ${VISA}${sep}${value}`, value);
    }
    gone(`utløper 20${YY}-${MM}${sep}${SOLID}`, `20${YY}-${MM}`);
  });

  it("brede kolonner skiller ikke nummeret fra feltene", () => {
    gone(`${SOLID}${" ".repeat(60)}${SLASH}${" ".repeat(60)}${CVV}`, SLASH, CVV);
  });

  it("hvert felt får sin egen markør", () => {
    const r = scanForSecrets(`kort ${VISA} ${SLASH} ${CVV} takk`);
    expect(r.text).toBe(`kort ${CARD} ${DATA} ${DATA} takk`);
    expect(r.findings).toEqual([{ kind: "card_number", count: 1 }, { kind: "card_data", count: 2 }]);
  });

  it("rett foran: bare utløpet med skråstrek", () => {
    gone(`${SLASH} ${VISA}`, SLASH);
  });

  it.each([0x2d, 0x2012, 0x2013, 0x2212])("felt limt til kortet med strek (U+%s) redigeres i første omgang", (code) => {
    const dash = String.fromCodePoint(code);
    gone(`${SLASH}${dash}${VISA}`, SLASH);
    gone(`utløper 20${YY}-${MM}${dash}${SOLID}`, `20${YY}-${MM}`);
    gone(`kort ${VISA} ${CVV}${dash}${SOLID}`, CVV);
    for (const text of [`${SLASH}${dash}${VISA}`, `utløper 20${YY}-${MM}${dash}${SOLID}`, `kort ${VISA} ${CVV}${dash}${SOLID}`]) {
      const once = scanForSecrets(text).text;
      expect(scanForSecrets(once).text, text).toBe(once);
    }
  });

  it("samme i loggredigeringen", () => {
    const out = redactForLog(`betaling ${SOLID} ${SLASH} ${CVV}`);
    expect(out).not.toContain(CVV);
    expect(out).not.toContain(SLASH);
  });
});

describe("merkede tillegg", () => {
  it.each([
    [`kort ${VISA}, gyldig til ${SLASH}, sikkerhetskode ${CVV}`, [SLASH, CVV]],
    [`CVC ${CVV}. Kortnummeret er ${VISA}`, [CVV]],
    [`Kortnummer: ${VISA}\nUtløpsdato: ${SLASH}\nKontrollsiffer: ${CVV}`, [SLASH, CVV]],
    [`card ${VISA} expires ${MM}/20${YY} security code is ${CVV}`, [`20${YY}`, CVV]],
    [`${VISA} exp_month: ${MM}, exp_year: 20${YY}`, [`: ${MM}`, `20${YY}`]],
    [`{"number":"${SOLID}","expiryMonth":"${MM}","expiryYear":"20${YY}","securityCode":"${CVV}"}`, [`"${MM}"`, `20${YY}`, CVV]],
    [`Utløper ${SLASH} og tilhører ${VISA}`, [SLASH]],
    [`card[number]=${SOLID}&card[exp_month]=${MM}&card[exp_year]=20${YY}&card[cvc]=${CVV}`, [`=${MM}&`, `=20${YY}`, CVV]],
    [`card%5Bnumber%5D=${SOLID}&card%5Bexp_month%5D=${MM}&card%5Bcvc%5D=${CVV}`, [`=${MM}&`, CVV]],
    [`card%5Bnumber%5D=${SOLID}&card%5Bexpiry%5D=${MM}%2F${YY}&card%5Bsecurity_code%5D=${CVV}`, [`${MM}%2F${YY}`, CVV]],
    [`${CARD} ${SLASH} ${CVV}`, [SLASH, CVV]],
    [`<pan>${SOLID}</pan><expiry_month>${MM}</expiry_month><cvv>${CVV}</cvv>`, [`>${MM}<`, CVV]],
    [`%B${SOLID}^KUNDE/TEST^29${MM}2011000000?`, [`29${MM}2011`]],
    [`cardCvc=${CVV}`, [CVV]],
    [`?pan=${SOLID}&exp=${MM}%2F${YY}`, [`${MM}%2F${YY}`]]
  ])("%s", (text, parts) => {
    gone(text, ...parts);
  });

  it.each([
    [`${VISA}, sikkerhetskoden er ${CVV}`, [CVV]],
    [`${VISA} og sikkerhetsnummeret er ${CVV}`, [CVV]],
    [`${VISA}. CVC-koden er ${CVV}`, [CVV]],
    [`${VISA}, cvv-tallet ${CVV}`, [CVV]],
    [`${VISA}, kontrollsifferet er ${CVV} og kontrollkoden er ${CVV4}`, [CVV, CVV4]],
    [`${VISA} og koden på baksiden er ${CVV}`, [CVV]],
    [`${VISA}, de tre sifrene bak på kortet er ${CVV}`, [CVV]],
    [`${VISA} med tresifret kode ${CVV}`, [CVV]],
    [`${VISA}, the code on the back of the card is ${CVV}`, [CVV]],
    [`${VISA} 3-digit security code ${CVV}`, [CVV]],
    [`${VISA} security codes: ${CVV}`, [CVV]],
    [`${VISA} utløpsdatoen er ${MM}${YY}`, [`${MM}${YY}`]],
    [`${VISA} utløpsmåneden er ${MM} og utløpsåret 20${YY}`, [`er ${MM} `, `20${YY}`]],
    [`${VISA}, gyldigheten er ${MM}${YY}`, [`${MM}${YY}`]],
    [`${VISA}, sikkerhetskode (CVV): ${CVV}`, [CVV]],
    [`${VISA}, CVV (3 siffer): ${CVV}`, [CVV]],
    [`${VISA} CVV nr. ${CVV}`, [CVV]],
    [`${VISA}, sikkerhetskoden din er ${CVV}`, [CVV]],
    [`${VISA} the security code for your card is ${CVV}`, [CVV]],
    [`${VISA} CVV for kortet: ${CVV}`, [CVV]],
    [`${VISA} Exp.dato ${MM}.${YY}`, [`${MM}.${YY}`]],
    [`${VISA}, tallet (sikkerhetsnummer) ${CVV}`, [CVV]]
  ])("vanlige bøyningsformer og omskrivninger: %s", (text, parts) => {
    gone(text, ...parts);
  });

  it.each([`cvv: ${CVV}`, `CVC: ${CVV}`, `cvv2=${CVV4}`, `CVC-kode er ${CVV}`, `CVC-koden er ${CVV}`, `cvv-tallet: ${CVV}`, `CVV nr.: ${CVV}`, `CVV (3 siffer): ${CVV}`, `cvc-koden din er ${CVV}`, `CVV på kortet er ${CVV}`, `the CVC for your card is ${CVV}`, `"cvv": ${CVV}`, `12cvv: ${CVV}`, `cvc er ${CVV}`, `CVV is ${CVV}`, `cardCvc=${CVV}`, `<cvv>${CVV}</cvv>`, `CVC: 2025`, `cvv2 = 2030`])("sikkerhetskode med merkelapp og skilletegn redigeres også uten kortnummer: %s", (text) => {
    expect(scanForSecrets(text).text).toContain("[REDACTED:card_data]");
  });

  it.each([`cvv ${CVV}`, `CVV nr. ${CVV}`, `12cvv ${CVV}`, "CVC 2025 er et fond under forvaltning.", "CVC 500 MNOK investert i nordiske selskaper.", "Central venous catheter (CVC) 100 pasienter", "CVC: 2019 var vårt første år.", "CVC: 500 MNOK i fondet", "CVC er 250 ansatte", "CVV: 250 timer arbeid", "cvc = 1000 rows"])("uten kortnummer står tekst med tall etter: %s", (text) => {
    expect(scanForSecrets(text).text).toBe(text);
  });

  it.each([`cvv ${CVV}`, `CVV nr. ${CVV}`, `12cvv ${CVV}`])("ved et kort redigeres koden også uten skilletegn: %s", (text) => {
    gone(`kort ${VISA}, ${text}`, CVV);
  });
});

describe("flere skrivemåter for merkede tillegg ved et kort", () => {
  const PIN = "4826";
  const escaped = (value: string): string => JSON.stringify({ content: value });

  it.each([
    [`kort ${VISA} CVC: **${CVV}**`, [CVV]],
    [`| ${VISA} | CVC | ${CVV} |`, [CVV]],
    [`kort ${VISA} **CVC:** ${CVV}`, [CVV]],
    [`kort ${VISA}. ${CVV}`, [CVV]],
    [`kort ${VISA}. ${SLASH}. ${CVV}.`, [SLASH, CVV]],
    [`kort ${VISA}.${CVV}`, [CVV]],
    [`kort ${VISA}.${SLASH}`, [SLASH]],
    [escaped(`Kort ${VISA}\n${CVV}`), [CVV]],
    [escaped(`Kort ${VISA}\n${SLASH}\n${CVV}`), [SLASH, CVV]],
    [escaped(`Kort:\n${VISA}\nCVC\n${CVV}`), [CVV]],
    [escaped(`Kort ${VISA}\r\n${CVV}\r\nOla`), [CVV]],
    [`kort ${VISA}\\t${CVV}`, [CVV]],
    [`kort ${VISA} ccv ${CVV}`, [CVV]],
    [`kort ${VISA} CID ${CVV4}`, [CVV4]],
    [`CID: ${CVV4} og kort ${VISA}`, [CVV4]],
    [`kort ${VISA} pin ${PIN}`, [PIN]],
    [`kort ${VISA}, PIN-kode ${PIN}`, [PIN]],
    [`kort ${VISA} pinkoden ${PIN}`, [PIN]]
  ])("%s", (text, parts) => {
    gone(text, ...parts);
  });

  it.each([{ cvvCode: CVV }, { cvc_code: CVV }, { cid: CVV4 }, { sikkerhetskoden: CVV }, { "CVC-kode": CVV }, { "CVV2 code": CVV }, { ccv: CVV }, { "Sikkerhetsnummeret": CVV }, { kontrollsifferet: CVV }])("feltnavn: %j", (field) => {
    for (const value of [{ number: SOLID, ...field }, { kort: { visning: CARD }, ...field }]) {
      const out = JSON.stringify(scanStructuredForSecrets(value).value);
      for (const part of Object.values(field)) expect(out, out).not.toContain(part);
    }
  });

  it.each([`CVC: **${CVV}**`, `| CVC | ${CVV} |`, `ccv: ${CVV}`, `**CVV**: ${CVV}`])("uten kortnummer: %s", (text) => {
    gone(text, CVV);
    gone(escaped(`sikkerhet\n${text}`), CVV);
  });

  // Tallene er valgt slik at nummeret og tallet sammen ikke består kontrollsifferet.
  it.each(["100 €", "100€", "251 $", "500 £", "1 200 €", "100 MNOK", "120 pasienter", "301 ansatte", "450 ¥"])("beløp og mengder etter nummeret står: %s", (after) => {
    const out = scanForSecrets(`kort ${VISA} ${after}`).text;
    expect(out, out).toContain(after);
  });
});

describe("kolonnerekker etter nummeret", () => {
  const Y = ["20", "29"].join("");
  const q = (parts: readonly string[], sep: string): string => parts.map((part) => `"${part}"`).join(sep);

  it.each([
    [`${SOLID},${CVV},11,29`, [CVV, ",11,", ",29"]],
    [`${SOLID},${CVV},11,${Y}`, [CVV, ",11,", Y]],
    [`${SOLID};${CVV};11;29;Ola Nordmann`, [CVV, ";11;", ";29;"]],
    [`${CARD}:11:29:${CVV}`, [CVV, ":11:", ":29:"]],
    [`${SOLID}:${CVV4}:1:29`, [CVV4, ":1:", ":29"]],
    [q([SOLID, "11", "29", CVV], ","), [CVV, `"11"`, `"29"`]],
    [q([SOLID, CVV, "11", "29"], ","), [CVV, `"11"`, `"29"`]],
    [q([CARD, "11", Y, CVV], ";"), [CVV, `"11"`, Y]],
    [`${SOLID}|${CVV}|11|29|100`, [CVV, "|11|", "|29|"]],
    [`${SOLID}\t${CVV}\t11\t29`, [CVV, "\t11\t", "\t29"]],
    [`${CARD}\n11,29,${CVV}`, [CVV, "11,29"]]
  ])("%s", (text, parts) => {
    gone(text, ...parts);
  });

  it("navnet og beløpet bak står", () => {
    const out = scanForSecrets(`${SOLID},${CVV},11,29,Ola Nordmann,450`).text;
    expect(out).toContain(",Ola Nordmann,450");
  });

  it.each([`${SOLID},100,13,29`, `${SOLID} og 100,11,29`])("ikke en kolonnerekke: %s", (text) => {
    expect(scanForSecrets(text).text, text).toContain("100");
  });
});

describe("flere kortlesninger av samme tall", () => {
  // Gruppene bak nummeret kan sammen med måneden også bestå kontrollsifferet. Utløp og kode skal redigeres likevel.
  const REPEATED = ["4444", "4444", "4444", "0008"].join(" ");
  const BODY: ReadonlyArray<[string, string, string]> = [
    ["skråstrek", `12/27 123`, "27"],
    ["mellomrom", `12 27 123`, "27"],
    ["bindestrek", `12-27 123`, "27"],
    ["annen måned", `04/29 750`, "29"]
  ];
  const clean = (out: string, year: string, code: string): void => {
    const rest = out.replaceAll(CARD, "").replaceAll(DATA, "");
    expect(rest, out).not.toContain(year);
    expect(rest, out).not.toContain(code);
  };

  it.each(BODY)("%s: tekst, lister og objekter", (_name, after, year) => {
    const code = after.slice(-3);
    const text = `${REPEATED} ${after}`;
    clean(scanForSecrets(text).text, year, code);
    clean(redactForLog(text), year, code);
    for (const value of [{ reason: text, note: "x" }, { reason: text }, [text, "x"], { a: { reason: text, note: "" } }]) clean(JSON.stringify(scanStructuredForSecrets(value).value), year, code);
  });

  it("samme for mange ulike nummer og månedsformer", () => {
    let seed = 7;
    const next = (bound: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return (seed >>> 8) % bound;
    };
    const luhnCard = (): string => {
      const body = `4${Array.from({ length: 14 }, () => next(10)).join("")}`;
      for (let d = 0; d < 10; d += 1) {
        let sum = 0;
        for (let i = 0; i < 16; i += 1) {
          let n = Number(`${body}${d}`[15 - i]);
          if (i % 2 === 1) n = n * 2 > 9 ? n * 2 - 9 : n * 2;
          sum += n;
        }
        if (sum % 10 === 0) return (`${body}${d}`.match(/.{4}/g) as string[]).join(" ");
      }
      throw new Error("no check digit");
    };
    const failed: string[] = [];
    for (let i = 0; i < 300; i += 1) {
      const card = luhnCard();
      const month = String(1 + next(12)).padStart(2, "0");
      const year = String(27 + next(8));
      const code = String(100 + next(900));
      for (const sep of ["/", " ", "-"]) {
        const text = `${card} ${month}${sep}${year} ${code}`;
        for (const out of [scanForSecrets(text).text, JSON.stringify(scanStructuredForSecrets({ reason: text, note: "x" }).value)]) {
          const rest = out.replaceAll(CARD, "").replaceAll(DATA, "");
          if (rest.includes(year) || rest.includes(code)) failed.push(`${text} -> ${out}`);
        }
      }
    }
    expect(failed.slice(0, 5)).toEqual([]);
  });
});

describe("vinduet rundt et kort og antall linjeskift", () => {
  // Fyllteksten er ca. 180 tegn uten tall og uten merkelapper.
  const FILL = "og så videre ".repeat(14);

  it("merkede felt et stykke foran nummeret redigeres", () => {
    gone(`Sikkerhetskode ${CVV} ${FILL}${VISA}`, CVV);
    gone(`Utløper ${SLASH} ${FILL}${VISA}`, SLASH);
  });

  it("merkede felt et stykke bak nummeret redigeres", () => {
    gone(`kort ${VISA} ${FILL}sikkerhetskode ${CVV}`, CVV);
    gone(`kort ${VISA} ${FILL}utløper ${SLASH}`, SLASH);
  });

  it.each(["\n", "\r\n", "\\n"])("to linjeskift (%j) mellom nummeret og tallet: tallet redigeres", (br) => {
    gone(`kort ${VISA}${br}${br}${CVV}`, CVV);
  });

  it.each(["\n", "\r\n", "\\n"])("tre linjeskift (%j) mellom nummeret og tallet: tallet står", (br) => {
    const out = scanForSecrets(`kort ${VISA}${br}${br}${br}${CVV}`).text;
    expect(out, out).toContain(CVV);
    expect(out, out).toContain(CARD);
  });
});

describe("andre tall ved et kortnummer beholdes", () => {
  it.each([
    "2026-12-24",
    "24.12.2026",
    "15:32",
    "500 kr",
    "123,50",
    "123.50",
    "7,43",
    "5.47",
    "450 stk",
    "12345",
    "123-456-789",
    "er betalt, 3 rader",
    "\n200 OK"
  ])("etter nummeret: %s", (after) => {
    const out = scanForSecrets(`kort ${VISA} ${after}`).text;
    expect(out.startsWith(`kort ${CARD}`), out).toBe(true);
    // Kortmønsteret kan ta med mellomrommet etter siste siffer; resten står urørt.
    expect(out.slice(`kort ${CARD}`.length).trim(), out).toBe(after.trim());
  });

  it.each([
    `møtet ${SLASH} kl 10`,
    `sikkerhetskode ${CVV} til porten`,
    `kode ${CVV}`,
    `utløper ${SLASH}`,
    `ordre ${CVV} er sendt`,
    `valid until ${MM}/20${YY}`
  ])("uten kortnummer: %s", (text) => {
    expect(scanForSecrets(text).text).toBe(text);
  });

  it("en lang tallrekke etter kortet redigeres ikke i sin helhet", () => {
    const tail = " 101 102 103 104 105 106";
    const out = scanForSecrets(`kort ${VISA}${tail}`).text;
    expect(out, out).toContain("105 106");
    expect(scanForSecrets(out).text).toBe(out);
  });

  it("en dato etter utløpsord ved et kort står", () => {
    const text = `kort ${VISA}, utløper 20${YY}-12-24`;
    expect(scanForSecrets(text).text).toBe(`kort ${CARD}, utløper 20${YY}-12-24`);
  });

  it("samme resultat ved gjentatt skanning", () => {
    for (const text of [`kort ${VISA} ${SLASH} ${CVV} takk`, `cvv ${CVV}`, `${VISA}, gyldig til ${SLASH}`, `${SOLID} ${CVV} ${CVV}`]) {
      const once = scanForSecrets(text).text;
      expect(scanForSecrets(once).text, text).toBe(once);
    }
  });
});

describe("strukturerte felt med kortnummer", () => {
  const json = (value: unknown): string => JSON.stringify(scanStructuredForSecrets(value).value);

  it.each([
    { number: SOLID, exp_month: Number(MM), exp_year: 2000 + Number(YY), cvc: CVV },
    { expiry: SLASH, number: VISA },
    { exp_month: MM, exp_year: YY, kort: VISA },
    { card: { number: SOLID }, expiry: SLASH },
    { number: SOLID, expiry: { month: Number(MM), year: 2000 + Number(YY) } },
    { number: SOLID, month: Number(MM), year: 2000 + Number(YY) },
    { number: VISA, billing: { expiryDate: SLASH } },
    { pan: SOLID, securityCode: CVV },
    { pan: SOLID, verification_value: Number(CVV) },
    { data: [VISA, SLASH, CVV] }
  ])("ingen tillegg står igjen: %j", (input) => {
    const out = json(input);
    for (const part of [SLASH, CVV, `:${MM},`, `:"${MM}"`, `20${YY}`, `"${YY}"`]) expect(out, out).not.toContain(part);
  });

  it.each([
    { expiry: SLASH, note: "uten kort" },
    { exp_month: Number(MM), exp_year: 2000 + Number(YY) },
    { securityCode: CVV },
    { number: SOLID, token_expires_in: 3600, expires_at: `20${YY}-12-24T10:00:00Z`, quantity: 3 }
  ])("uendret uten kort eller uten utløpsform: %j", (input) => {
    const out = scanStructuredForSecrets(input).value as Record<string, unknown>;
    for (const [key, value] of Object.entries(input)) if (key !== "number") expect(out[key], key).toEqual(value);
  });

  it.each([
    { card_number: SOLID, details: { month: Number(MM), year: 2000 + Number(YY), code: CVV } },
    { card_number: VISA, card: { month: MM, year: YY, code: Number(CVV) } },
    { card_number: Number(SOLID), details: { month: Number(MM), year: 2000 + Number(YY), code: CVV } },
    { kortnummer: SOLID, kortdetaljer: { exp_month: MM, exp_year: YY, kode: CVV } },
    { betaling: { card_number: SOLID, detaljer: { måned: MM, år: YY, kode: CVV } } }
  ])("kortfelt i et underobjekt ved kortnummeret redigeres: %j", (input) => {
    const out = json(input);
    for (const part of [`:${MM},`, `:"${MM}"`, `20${YY}`, `"${YY}"`, CVV]) expect(out, out).not.toContain(part);
  });

  const RECORD = { month: Number(MM), year: 2000 + Number(YY), code: "200" };
  it.each([
    ["uten måned og år", { card_number: SOLID, details: { code: "200" } }, ["details"]],
    ["uten år", { card_number: SOLID, details: { month: Number(MM), code: "200" } }, ["details"]],
    ["ikke et kortfeltnavn", { card_number: SOLID, billing: RECORD }, ["billing"]],
    ["ikke ved siden av kortet", { card_number: SOLID, order: { details: RECORD } }, ["order"]],
    ["en kode utenfor kortverdiene", { card_number: SOLID, details: { month: 13, year: 2000 + Number(YY), code: "200" } }, ["details"]],
    ["uten kort", { order_number: "A-1", details: RECORD }, ["details"]]
  ] as ReadonlyArray<[string, Record<string, unknown>, readonly string[]]>)("andre underobjekter står: %s", (_name, input, keys) => {
    const out = scanStructuredForSecrets(input).value as Record<string, unknown>;
    for (const key of keys) expect(out[key], key).toEqual(input[key]);
  });

  it("måned og år i et annet objekt enn kortnummeret står", () => {
    const order = { month: Number(MM), year: 2000 + Number(YY) };
    const out = scanStructuredForSecrets({ order, payment: { number: SOLID } }).value as Record<string, unknown>;
    expect(out["order"]).toEqual(order);
  });

  it("funnene telles", () => {
    const found = scanStructuredForSecrets({ number: SOLID, exp_month: Number(MM), exp_year: 2000 + Number(YY) }).findings;
    expect(found).toEqual([{ kind: "card_number", count: 1 }, { kind: "card_data", count: 2 }]);
  });

  it("feltnavn med utløp og kode redigeres også når kortet ligger i et nøstet objekt, med merket som allerede står", () => {
    const out = json({ kort: { visning: `${CARD} takk` }, securityCode: CVV });
    expect(out).not.toContain(CVV);
  });

  it("et kortnummer lagret som tall redigeres sammen med feltene", () => {
    const input = { number: Number(SOLID), exp_month: Number(MM), cvc: Number(CVV) };
    const out = json(input);
    for (const part of [SOLID, `:${MM},`, `:${CVV}`]) expect(out, out).not.toContain(part);
  });

  it.each([
    { number: 1_735_689_600_000 },
    { number: 4_111_111_111_111_112 },
    { amount: Number(SOLID) }
  ])("tall som ikke er kortnummer i et kortfelt står: %j", (input) => {
    expect(scanStructuredForSecrets(input).value).toBe(input);
  });

  it("søskenfelt uten merkelapp står selv om et annet felt har et kort", () => {
    const input = { visning: VISA, statuskode: "200", antall: "450" };
    const out = scanStructuredForSecrets(input).value as Record<string, unknown>;
    expect(out["statuskode"]).toBe("200");
    expect(out["antall"]).toBe("450");
  });

  it.each([
    { visning: VISA, notat: `utløper ${SLASH}` },
    { betaling: { visning: VISA }, merknad: { tekst: `sikkerhetskode ${CVV}` } },
    { betaling: { visning: VISA }, logg: [`kort avvist ${SLASH}`] }
  ])("merket eller skrått utløp i andre felt redigeres når verdien har et kort: %j", (input) => {
    const out = json(input);
    expect(out, out).not.toContain(SLASH);
    expect(out, out).not.toContain(CVV);
  });
});
