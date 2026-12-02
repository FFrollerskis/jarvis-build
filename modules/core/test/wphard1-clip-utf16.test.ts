import { describe, expect, it } from "vitest";
import { clipUtf16Safe } from "../src/services/display-text.ts";

/** Velformet UTF-16 (ingen ensomme surrogater); `String.prototype.isWellFormed` finnes ikke i prosjektets TS-lib. */
const isWellFormed = (text: string): boolean => !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text);

/**
 * WP-HARD1 (T1b DA-1): `clipUtf16Safe` kutter til høyst `n` UTF-16-ENHETER uten å dele et surrogatpar. `text.slice(0, n)` midt i et par gir et ensomt surrogat (ugyldig UTF-8/JSON; `request_digest_invalid:lone_surrogate` i `enforce`).
 */
const EMOJI = String.fromCodePoint(0x1f600);

describe("clipUtf16Safe", () => {
  it("kutter aldri midt i et surrogatpar: emoji nøyaktig ved grensen, rett før og rett etter", () => {
    for (const n of [3, 4, 5, 10]) {
      const text = `${"x".repeat(n - 1)}${EMOJI}${"y".repeat(20)}`; // emoji på enhet n-1 og n
      const clipped = clipUtf16Safe(text, n);
      expect(isWellFormed(clipped), `n=${n}`).toBe(true);
      expect(clipped).toBe("x".repeat(n - 1)); // paret tas ikke med (det passer ikke i n enheter)
      expect(isWellFormed(text.slice(0, n)), "kontroll: den rå slice-en er ensomt surrogat").toBe(false);
    }
    expect(clipUtf16Safe(`${"x".repeat(4)}${EMOJI}z`, 6)).toBe(`${"x".repeat(4)}${EMOJI}`); // paret passer nøyaktig
    expect(clipUtf16Safe(`${"x".repeat(4)}${EMOJI}z`, 5)).toBe("xxxx");
  });

  it("uendret når teksten allerede er innenfor grensen; tom, null og negative grenser gir tom/uendret tekst uten kast", () => {
    expect(clipUtf16Safe("abc", 3)).toBe("abc");
    expect(clipUtf16Safe("abc", 100)).toBe("abc");
    expect(clipUtf16Safe("", 0)).toBe("");
    expect(clipUtf16Safe("abc", 0)).toBe("");
    expect(clipUtf16Safe("abc", -5)).toBe("");
    expect(clipUtf16Safe("abc", 2.9)).toBe("ab");
    expect(clipUtf16Safe(EMOJI, 1)).toBe("");
    expect(clipUtf16Safe(EMOJI, 2)).toBe(EMOJI);
  });

  it("et surrogat som allerede er ENSOMT i inndata røres ikke (kun kuttet selv lager ikke nye)", () => {
    const lone = `ab\ud83dcd`;
    expect(clipUtf16Safe(lone, 3)).toBe("ab\ud83d");
    expect(clipUtf16Safe(lone, 4)).toBe("ab\ud83dc");
    expect(clipUtf16Safe("\ude00xx", 2)).toBe("\ude00x");
  });

  it("egenskap (fast frø, 4 000 tilfeller): resultatet er et prefiks, høyst n enheter, velformet når inndata er det, og mister aldri mer enn én enhet", () => {
    let seed = 0x1badc0de;
    const rnd = (k: number): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % k; };
    const alphabet = ["a", "b", " ", "æ", "ø", "å", EMOJI, String.fromCodePoint(0x1f9ea), String.fromCodePoint(0x10ffff), "‍"];
    for (let i = 0; i < 4000; i += 1) {
      const text = Array.from({ length: rnd(40) }, () => alphabet[rnd(alphabet.length)]).join("");
      const n = rnd(60);
      const out = clipUtf16Safe(text, n);
      expect(text.startsWith(out)).toBe(true);
      expect(out.length).toBeLessThanOrEqual(n);
      if (isWellFormed(text)) expect(isWellFormed(out)).toBe(true);
      if (text.length > n) expect(out.length).toBeGreaterThanOrEqual(Math.max(0, n - 1));
      else expect(out).toBe(text);
    }
  });
});
