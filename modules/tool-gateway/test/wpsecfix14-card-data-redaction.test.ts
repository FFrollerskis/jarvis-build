import { describe, expect, it } from "vitest";
import { redactFreeText } from "../src/credential-redaction.ts";

/**
 * WP-SECFIX14: utløp og sikkerhetskode ved et kortnummer redigeres også i gatewayens fritekstfelter. Testverdiene består Luhn og er satt sammen ved kjøring (ingen ekte kort).
 */
const redact = (text: string): string => (redactFreeText({ body: text }) as { body: string }).body;

const VISA = ["4111", "1111", "1111", "1111"].join(" ");
const CVV = "987";
const SLASH = ["11", "29"].join("/");

const luhn = (digits: string): boolean => {
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let n = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) n = n * 2 > 9 ? n * 2 - 9 : n * 2;
    sum += n;
  }
  return sum % 10 === 0;
};
/** Et nummer som består Luhn uten utstedersiffer: gatewayens egen kortregel tar det etter en verdi. */
const otherCard = (): string => {
  const body = "900000000000000";
  for (let d = 0; d < 10; d += 1) if (luhn(`${body}${d}`)) return `${body}${d}`.match(/.{4}/g)!.join(" ");
  throw new Error("no check digit");
};

describe("utløp og sikkerhetskode i fritekst fra leverandøren", () => {
  it.each([
    ["rett etter kortet", `kort ${VISA} ${SLASH} ${CVV}`],
    ["etter en kode og et kort", `pin er 4821 ${VISA} ${CVV}`],
    ["etter et passord-navn", `password: ${VISA} ${SLASH}`],
    ["merket", `kort ${VISA}, gyldig til ${SLASH}, cvv ${CVV}`],
    ["etter en kode og et kort uten utstedersiffer", `pin er 4821 ${otherCard()} ${CVV}`],
    ["etter et kort bare verdisporet finner", `password: ${otherCard()} ${CVV}`]
  ])("%s", (_name, text) => {
    const out = redact(text);
    expect(out, out).not.toContain(CVV);
    expect(out, out).not.toContain(SLASH);
  });

  it("utløp og kode også når gruppene bak nummeret kan leses som et kort til", () => {
    const repeated = ["4444", "4444", "4444", "0008"].join(" ");
    for (const after of ["12/27 123", "12 27 123"]) {
      const out = redact(`kort ${repeated} ${after}`).replaceAll("[REDACTED:card_number]", "").replaceAll("[REDACTED:card_data]", "");
      expect(out, out).not.toContain("27");
      expect(out, out).not.toContain("123");
    }
  });

  it("vanlige tall i teksten ellers står", () => {
    const text = "Ordre 987 ble sendt 2026-12-24 kl 15:32 for 500 kr";
    expect(redact(text)).toBe(text);
  });
});
