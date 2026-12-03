import { describe, expect, it } from "vitest";
import { hasControlOrInvalidUnicode, isValidTenantIdInput } from "@jarvis/contracts";

/**
 * WP-MC3 fiks-runde 2: `hasControlOrInvalidUnicode` (kontrolltegn og ugyldig Unicode i ubetrodde id-er og tokens) mot et UAVHENGIG orakel.
 *  A. et løst høyt surrogat avvises uansett hva som følger, også et tegn OVER det lave surrogatintervallet (U+E000..U+FFFF), i enhver posisjon.
 *  B. gyldige surrogatpar og tegn rett utenfor surrogatintervallet avvises ikke.
 *  C. løse surrogater i alle andre stillinger (sist, foran høyt, foran tegn under intervallet, løst lavt) avvises.
 *  D. differensial: alle strenger på 0-3 kodeenheter over et grensealfabet gir samme svar som orakelet (kontrolltegn: tallintervaller; surrogater: strengiteratoren, som skiller par fra løse enheter).
 * Alle strenger bygges ved kjøring fra kodeenheter: ingen rå uparede surrogater, kontrolltegn eller uvanlige mellomrom i kildefilen.
 */
const units = (...codeUnits: number[]): string => String.fromCharCode(...codeUnits);

/** Høye surrogater (første, midt, siste), lave surrogater, og tegn OVER det lave intervallet. */
const HIGH = [0xd800, 0xd83d, 0xdbff] as const;
const LOW = [0xdc00, 0xde00, 0xdfff] as const;
const ABOVE_LOW_RANGE = [0xe000, 0xe001, 0xf000, 0xfe0f, 0xfffd, 0xffff] as const;

describe("A: et løst høyt surrogat etterfulgt av et tegn over 0xDFFF (U+E000..U+FFFF)", () => {
  it("flagges i enhver posisjon (alene, først, midt, sist) uansett hvilket høyt surrogat og hvilket tegn over intervallet", () => {
    for (const high of HIGH) {
      for (const next of ABOVE_LOW_RANGE) {
        const bad = units(high, next);
        for (const value of [bad, `ab${bad}`, `${bad}ab`, `a${bad}b`, `tenant-a${bad}`, `${bad}${bad}`]) {
          expect(hasControlOrInvalidUnicode(value), `${high.toString(16)}+${next.toString(16)}: ${JSON.stringify(value)}`).toBe(true);
        }
      }
    }
  });

  it("som token og som tenant-id: en streng med et slikt par er aldri en gyldig id (den eksplisitte nekten er et lag i tillegg til formen)", () => {
    for (const high of HIGH) {
      for (const next of ABOVE_LOW_RANGE) {
        expect(isValidTenantIdInput(`tenant-a${units(high, next)}`), `${high.toString(16)}+${next.toString(16)}`).toBe(false);
        expect(isValidTenantIdInput(units(high, next)), `${high.toString(16)}+${next.toString(16)}`).toBe(false);
      }
    }
  });

  it("selve tegnene over intervallet er ikke ugyldige når de står uten et løst høyt surrogat foran", () => {
    for (const next of ABOVE_LOW_RANGE) {
      expect(hasControlOrInvalidUnicode(units(next)), next.toString(16)).toBe(false);
      expect(hasControlOrInvalidUnicode(`ab${units(next)}cd`), next.toString(16)).toBe(false);
    }
  });
});

describe("B: gyldige surrogatpar og tegn rett utenfor surrogatintervallet", () => {
  it("høyt etterfulgt av lavt (alle kombinasjoner av kantene og midten) er gyldig, også mellom annen tekst og etter hverandre", () => {
    for (const high of HIGH) {
      for (const low of LOW) {
        const pair = units(high, low);
        for (const value of [pair, `ab${pair}`, `${pair}ab`, `a${pair}b`, `${pair}${pair}`]) {
          expect(hasControlOrInvalidUnicode(value), `${high.toString(16)}+${low.toString(16)}: ${JSON.stringify(value)}`).toBe(false);
        }
      }
    }
  });

  it("kodeenheten rett under (0xD7FF) og rett over (0xE000) intervallet er ikke et surrogat", () => {
    expect(hasControlOrInvalidUnicode(units(0xd7ff))).toBe(false);
    expect(hasControlOrInvalidUnicode(units(0xe000))).toBe(false);
    expect(hasControlOrInvalidUnicode(units(0xd7ff, 0xe000))).toBe(false);
  });
});

describe("C: løse surrogater i alle andre stillinger", () => {
  it("høyt surrogat sist, foran et høyt, foran et tegn under intervallet og foran et vanlig tegn flagges", () => {
    for (const high of HIGH) {
      expect(hasControlOrInvalidUnicode(units(high)), "alene").toBe(true);
      expect(hasControlOrInvalidUnicode(`ab${units(high)}`), "sist").toBe(true);
      expect(hasControlOrInvalidUnicode(units(high, 0xd800)), "foran høyt").toBe(true);
      expect(hasControlOrInvalidUnicode(units(high, 0xdbff)), "foran siste høye").toBe(true);
      expect(hasControlOrInvalidUnicode(units(high, 0xd7ff)), "foran tegn like under intervallet").toBe(true);
      expect(hasControlOrInvalidUnicode(units(high, 0x41)), "foran vanlig tegn").toBe(true);
    }
  });

  it("lavt surrogat alene, først, etter et vanlig tegn og etter et gyldig par flagges", () => {
    for (const low of LOW) {
      expect(hasControlOrInvalidUnicode(units(low)), "alene").toBe(true);
      expect(hasControlOrInvalidUnicode(`${units(low)}ab`), "først").toBe(true);
      expect(hasControlOrInvalidUnicode(`ab${units(low)}`), "etter vanlig tegn").toBe(true);
      expect(hasControlOrInvalidUnicode(`${units(0xd83d, 0xde00)}${units(low)}`), "etter gyldig par").toBe(true);
      expect(hasControlOrInvalidUnicode(units(low, 0xd83d)), "lavt foran høyt").toBe(true);
    }
  });
});

describe("D: differensial mot et uavhengig orakel (alle strenger på 0-3 kodeenheter over et grensealfabet)", () => {
  /** Kantene til hvert intervall funksjonen skiller på: C0, DEL/C1, linje-/avsnittsskille, surrogatene og tegnene rundt dem. */
  const ALPHABET = [0x00, 0x1f, 0x20, 0x41, 0x7e, 0x7f, 0x9f, 0xa0, 0x2027, 0x2028, 0x2029, 0x202a, 0xd7ff, 0xd800, 0xdbff, 0xdc00, 0xdfff, 0xe000, 0xfffd, 0xffff] as const;

  /** Orakelet for kontrolltegn: rene tallintervaller, uten regulært uttrykk. */
  const isControlUnit = (unit: number): boolean => unit <= 0x1f || (unit >= 0x7f && unit <= 0x9f) || unit === 0x2028 || unit === 0x2029;
  /** Orakelet for ugyldig Unicode: strengiteratoren gir et gyldig par som ÉN verdi (>= 0x10000) og en løs kodeenhet som en verdi i surrogatintervallet. */
  const hasLoneSurrogate = (value: string): boolean => {
    for (const character of value) {
      const codePoint = character.codePointAt(0) as number;
      if (codePoint >= 0xd800 && codePoint <= 0xdfff) return true;
    }
    return false;
  };
  const oracle = (value: string): boolean => {
    for (let index = 0; index < value.length; index += 1) if (isControlUnit(value.charCodeAt(index))) return true;
    return hasLoneSurrogate(value);
  };

  it("orakelet selv er riktig på de kjente tilfellene (kontroll av testen)", () => {
    expect(oracle("")).toBe(false);
    expect(oracle("tenant-a")).toBe(false);
    expect(oracle(units(0xd83d, 0xde00))).toBe(false);
    expect(oracle(units(0xd800, 0xe000))).toBe(true);
    expect(oracle(units(0xdc00))).toBe(true);
    expect(oracle(units(0x00))).toBe(true);
    expect(oracle(units(0x2028))).toBe(true);
    expect(oracle(units(0xa0))).toBe(false);
  });

  it("samme svar som orakelet for alle 8 421 strenger, og begge utfall forekommer (testen er ikke triviell)", () => {
    const strings: string[] = [""];
    for (const a of ALPHABET) {
      strings.push(units(a));
      for (const b of ALPHABET) {
        strings.push(units(a, b));
        for (const c of ALPHABET) strings.push(units(a, b, c));
      }
    }
    expect(strings).toHaveLength(1 + 20 + 400 + 8000);
    const mismatches: string[] = [];
    let flagged = 0;
    let clean = 0;
    for (const value of strings) {
      const got = hasControlOrInvalidUnicode(value);
      if (got !== oracle(value)) mismatches.push(Array.from({ length: value.length }, (_unit, index) => value.charCodeAt(index).toString(16)).join(" "));
      if (got) flagged += 1;
      else clean += 1;
    }
    expect(mismatches.slice(0, 10)).toEqual([]);
    expect(flagged).toBeGreaterThan(1000);
    expect(clean).toBeGreaterThan(100);
  });
});
