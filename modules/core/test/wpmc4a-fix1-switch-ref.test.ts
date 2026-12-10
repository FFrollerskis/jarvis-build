import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { scanStructuredForSecrets } from "@jarvis/core";
import { newSwitchRef } from "../src/services/org-session-service.ts";

/**
 * WP-MC4a fiks-runde 1 (MC3-oppfølging B-I8, «MC3-flaken»): `switch_ref` (16 hex fra `crypto.randomBytes`) ble av og til redigert til `[REDACTED:card_number]` av hemmelighetsskannerens kortnummerregel (`writeAudit` skanner hele nyttelasten) når ALLE 16 tegn var
 * desimalsiffer og referansen besto Luhn (ca. 5,4e-5 pr referanse). Nå trekkes det på nytt til referansen har minst ett a-f-tegn. Testene er DETERMINISTISKE (en injisert tilfeldighetskilde tvinger frem det Luhn-gyldige sifferløpet).
 */
function luhn(digits: string): boolean {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}
const sequence = (...hexes: string[]): ((size: number) => Buffer) => {
  let i = 0;
  return () => Buffer.from(hexes[Math.min(i++, hexes.length - 1)] as string, "hex");
};
const SPENT = ["4111", "1111", "1111", "1111"].join(""); // 16 sifre, består Luhn

describe("switch_ref kan aldri bli et kortnummer", () => {
  it("forutsetningen: et rent, Luhn-gyldig sifferløp REDIGERES av skanneren (deterministisk repro av flaken)", () => {
    expect(luhn(SPENT)).toBe(true);
    const scanned = scanStructuredForSecrets({ direction: "in", switch_ref: SPENT });
    expect(JSON.stringify(scanned.value)).toContain("REDACTED");
    expect((scanned.value as Record<string, unknown>)["switch_ref"]).not.toBe(SPENT);
  });

  it("et sifferløp som består Luhn forkastes og trekkes på nytt; referansen som returneres har et a-f-tegn og går uredigert gjennom skanneren", () => {
    const ref = newSwitchRef(sequence(SPENT, SPENT, "0123456789abcdef"));
    expect(ref).toBe("0123456789abcdef");
    expect(/[a-f]/.test(ref)).toBe(true);
    const scanned = scanStructuredForSecrets({ direction: "in", switch_ref: ref });
    expect(scanned.findings).toEqual([]);
    expect((scanned.value as Record<string, unknown>)["switch_ref"]).toBe(ref);
  });

  it("ethvert rent sifferløp forkastes (ikke bare det Luhn-gyldige): 0000000000000000, 9999999999999999 og et ugyldig-Luhn-løp trekkes også på nytt", () => {
    for (const digits of ["0000000000000000", "9999999999999999", "1234567890123456"]) expect(newSwitchRef(sequence(digits, "00000000000000ab")), digits).toBe("00000000000000ab");
  });

  it("en referanse med minst ett a-f-tegn returneres UENDRET i første forsøk (ingen unødig omtrekking: akkurat ÉN trekning), og formen er alltid 16 små hex-tegn", () => {
    // Trekningene telles: den faste reserveformen (`a` + resten) gir samme tekst som en enslig `a`, så uten telling ville en klasse som forkaster en enslig `a` (og trekker 64 ganger) ikke blitt sett.
    for (const hex of ["a000000000000000", "000000000000000f", "4111111111111c11", "deadbeefdeadbeef", "0000000b00000000", "000e000000000000"]) {
      let draws = 0;
      const random = (): Buffer => {
        draws += 1;
        return Buffer.from(hex, "hex");
      };
      expect(newSwitchRef(random), hex).toBe(hex);
      expect(draws, `${hex}: akseptert i første trekning`).toBe(1);
    }
    for (let i = 0; i < 2_000; i += 1) {
      const ref = newSwitchRef();
      expect(ref).toMatch(/^[0-9a-f]{16}$/);
      expect(ref).toMatch(/[a-f]/);
    }
  });

  it("en defekt tilfeldighetskilde (alltid sifre) gir en gyldig a-f-referanse i stedet for en uendelig løkke", () => {
    const ref = newSwitchRef(() => Buffer.from(SPENT, "hex"));
    expect(ref).toMatch(/^[0-9a-f]{16}$/);
    expect(ref).toMatch(/[a-f]/);
    expect(scanStructuredForSecrets({ switch_ref: ref }).findings).toEqual([]);
  });

  it("20 000 ekte referanser: ingen redigeres av skanneren (ca. 1 av 19 000 ville blitt redigert uten fiksen)", () => {
    let redacted = 0;
    for (let i = 0; i < 20_000; i += 1) if (scanStructuredForSecrets({ switch_ref: newSwitchRef(randomBytes) }).findings.length > 0) redacted += 1;
    expect(redacted).toBe(0);
  });
});
