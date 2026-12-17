import { describe, expect, it } from "vitest";
import type { JsonValue } from "@jarvis/contracts";
import { describeBoundCall, findCardCharacterProblem } from "../src/index.ts";

/**
 * WP-SECFIX1 fiksrunde 2 (F9): tre tegn som ikke vises, og som ikke ligger i `Cf`, avvises i ALLE felt på lik linje med fyll-tegnene fra fiksrunde 1: khitansk fyll-tegn (U+16FE4), tifinaghsk konsonantforbinder (U+2D7F) og musikalsk
 * null-notehode (U+1D159). Før denne runden ble de bare merket med `[OBS ...]` i mottaker-, mål- og beløpsfelt og slapp igjennom i de øvrige feltene. Nabotegnene som vises er uberørt. Tegn bygges ved kjøring; adressene er syntetiske.
 */
const cp = (...codes: number[]): string => String.fromCodePoint(...codes);
const show = (p: Record<string, JsonValue>): string => {
  const r = describeBoundCall(p);
  return r.ok ? r.detail : `DENIED:${r.reason}`;
};

const HIDDEN: Array<[string, number]> = [
  ["khitansk fyll-tegn U+16FE4", 0x16fe4],
  ["tifinaghsk konsonantforbinder U+2D7F", 0x2d7f],
  ["musikalsk null-notehode U+1D159", 0x1d159]
];

describe("F9: tre tegn uten visning avvises i alle felt", () => {
  for (const [name, code] of HIDDEN) {
    const ch = cp(code);
    it(`${name}: avvist i meldingsfelt, mottaker, nøkkel, nøstet verdi og liste`, () => {
      expect(show({ body: `x${ch}y` })).toBe("DENIED:hidden_characters");
      expect(show({ body: ch })).toBe("DENIED:hidden_characters");
      expect(show({ to: `a${ch}@b.test` })).toBe("DENIED:hidden_characters");
      expect(show({ repo: `eier/rep${ch}` })).toBe("DENIED:hidden_characters");
      expect(show({ amount: `1${ch}` })).toBe("DENIED:hidden_characters");
      expect(show({ [`k${ch}`]: "x" })).toBe("DENIED:hidden_characters");
      expect(show({ meta: { a: [`x${ch}`] } })).toBe("DENIED:hidden_characters");
      expect(show({ to: ["ok@b.test", `x${ch}@b.test`] })).toBe("DENIED:hidden_characters");
    });

    it(`${name}: også i en lang rekke og i en stor streng`, () => {
      expect(show({ body: ch.repeat(3) })).toBe("DENIED:hidden_characters");
      expect(show({ body: ch.repeat(5) })).toBe("DENIED:hidden_characters");
      expect(findCardCharacterProblem(`${"a".repeat(200_000)}${ch}`)).toBe("hidden_characters");
    });
  }
});

describe("F9: nabotegn som vises er uberørt", () => {
  const VISIBLE: Array<[string, number]> = [
    ["old chinese iteration mark U+16FE3", 0x16fe3],
    ["tifinagh modifier U+2D6F", 0x2d6f],
    ["tifinagh separator U+2D70", 0x2d70],
    ["musikalsk svart notehode U+1D158", 0x1d158],
    ["musikalsk halvt notehode U+1D15A", 0x1d15a]
  ];
  for (const [name, code] of VISIBLE) {
    it(`${name}: avvises ikke i meldingsfelt`, () => {
      expect(show({ body: `x${cp(code)}y` })).toBe(`body: x${cp(code)}y`);
      expect(findCardCharacterProblem({ body: `x${cp(code)}y` })).toBeNull();
    });
  }

  it("vanlig tekst og norske tegn er uberørt", () => {
    expect(show({ body: "Ærlig Åse på Ødegård" })).toBe("body: Ærlig Åse på Ødegård");
  });
});
