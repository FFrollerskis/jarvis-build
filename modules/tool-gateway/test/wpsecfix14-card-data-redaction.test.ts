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

  it("utløp og kode blant andre tall", () => {
    let third = 9000;
    while (!luhn(`12345678${third}${VISA.slice(0, 4)}`)) third += 1;
    for (const before of [`ref 7 ${[6009, 6010, 6011, 6012].join(" ")}`, `1234 5678 ${third}`]) {
      const out = redact(`${before} ${VISA} ${["11", "34"].join(" ")} ${CVV}`);
      expect(out, out).not.toContain("11 34");
      expect(out, out).not.toContain(CVV);
    }
  });

  it("vanlige tall i teksten ellers står", () => {
    const text = "Ordre 987 ble sendt 2026-12-24 kl 15:32 for 500 kr";
    expect(redact(text)).toBe(text);
  });

  it.each<[string, string]>([
    ["2026-12-24 ", ""],
    ["24-12-2026 ", " 1230 1500"],
    ["ordre 12345678 ", ` ${SLASH} ${CVV}`],
    ["tlf +47 91 23 45 67 ", ` ${SLASH}`],
    ["0047 9123 4567 ", " 1500"],
    ["1042 ", " 1230 1500 2000"],
    ["0047 9123 4567 ", " 1230 1500 2000"]
  ])("nummer på en linje med andre tall, linje %#", (before, after) => {
    for (const card of [VISA, `${VISA.replaceAll(" ", "").slice(0, 8)} ${VISA.replaceAll(" ", "").slice(8)}`]) {
      const out = redact(`${before}${card}${after}`);
      const left = out.replace(/\D/g, "");
      expect(left, out).not.toContain(card.replace(/\D/g, "").slice(0, 8));
      expect(left, out).not.toContain(card.replace(/\D/g, "").slice(-8));
      expect(out, out).not.toContain(CVV);
      expect(out, out).not.toContain(SLASH);
    }
  });
});
