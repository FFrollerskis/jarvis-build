import { describe, expect, it } from "vitest";
import { containsHiddenCharacters, describeBoundCall, findCardCharacterProblem } from "../src/index.ts";

/**
 * WP-SECFIX1 fiksrunde 2 (F2): kortvakten kaster aldri på store inndata. Tidligere ble de synlige kodepunktene spredt som argumenter til `String.fromCodePoint(...)`, som gir `RangeError` når en enkelt streng har ca. 125 000 kodepunkter
 * eller mer; unntaket forplantet seg ut av vakten. Nå svarer vakten riktig (ikke noe unntak) uansett størrelse, og et tegnproblem langt inne i en stor streng oppdages fortsatt.
 */
const cp = (code: number): string => String.fromCodePoint(code);
const ZERO_WIDTH_SPACE = cp(0x200b);
const UNASSIGNED = cp(0x0378);
const GRINNING = cp(0x1f600);
const CJK_EXT_B = cp(0x20000);
const COMBINING_ACUTE = cp(0x0301);

describe("F2: findCardCharacterProblem kaster aldri på store, synlige strenger", () => {
  for (const size of [100_000, 125_000, 200_000, 1_000_000]) {
    it(`${size} vanlige tegn: null (ingen problem, ikke noe unntak)`, () => {
      expect(() => findCardCharacterProblem("a".repeat(size))).not.toThrow();
      expect(findCardCharacterProblem("a".repeat(size))).toBeNull();
      expect(containsHiddenCharacters("a".repeat(size))).toBe(false);
    });
  }

  it("astrale kodepunkter (to UTF-16-enheter hver): null, også langt over 125 000 kodepunkter", () => {
    expect(findCardCharacterProblem(GRINNING.repeat(130_000))).toBeNull();
    expect(findCardCharacterProblem(CJK_EXT_B.repeat(200_000))).toBeNull();
    expect(findCardCharacterProblem(`${GRINNING}${"b".repeat(150_000)}${CJK_EXT_B}`)).toBeNull();
  });

  it("samme i en nøkkel og i en nøstet verdi", () => {
    const big = "a".repeat(200_000);
    expect(findCardCharacterProblem({ [big]: 1 })).toBeNull();
    expect(findCardCharacterProblem({ a: { b: [big] } })).toBeNull();
  });

  it("ZWJ mellom piktogrammer i en stor streng er fortsatt lov; tegnene rundt er uberørt", () => {
    const family = [0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467].map(cp).join("");
    expect(findCardCharacterProblem(family.repeat(50_000))).toBeNull();
  });
});

describe("F2: et tegnproblem inni en stor streng oppdages fortsatt", () => {
  const big = "a".repeat(300_000);
  it("usynlig tegn sist, først og midt i", () => {
    expect(findCardCharacterProblem(`${big}${ZERO_WIDTH_SPACE}`)).toBe("hidden_characters");
    expect(findCardCharacterProblem(`${ZERO_WIDTH_SPACE}${big}`)).toBe("hidden_characters");
    expect(findCardCharacterProblem(`${big}${ZERO_WIDTH_SPACE}${big}`)).toBe("hidden_characters");
    expect(containsHiddenCharacters(`${big}${ZERO_WIDTH_SPACE}`)).toBe(true);
  });

  it("ikke-tilordnet kodepunkt og for mange kombinerende tegn på rad", () => {
    expect(findCardCharacterProblem(`${big}${UNASSIGNED}`)).toBe("hidden_characters");
    expect(findCardCharacterProblem(`${big}a${COMBINING_ACUTE.repeat(4)}`)).toBe("hidden_characters");
  });

  it("ZWJ som ikke ligger mellom to piktogrammer avvises også i en stor streng", () => {
    expect(findCardCharacterProblem(`${big}${cp(0x200d)}${big}`)).toBe("hidden_characters");
  });
});

describe("F2: describeBoundCall gir et riktig avslag for store verdier (ikke noe unntak)", () => {
  it("125 000, 1 000 000 og astrale tegn: too_large_for_card", () => {
    for (const value of ["a".repeat(125_000), "a".repeat(1_000_000), GRINNING.repeat(130_000)]) {
      expect(() => describeBoundCall({ content: value })).not.toThrow();
      expect(describeBoundCall({ content: value })).toEqual({ ok: false, reason: "too_large_for_card" });
    }
  });

  it("et registrert masseinnholdsfelt over 1 000 000 tegn gir fortsatt en sammendragslinje når turen er ren", () => {
    const r = describeBoundCall({ content: "a".repeat(1_000_000) }, { allowBulkDigest: true, tool_id: "drive", action: "create_file" });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.bulk_digest_keys).toEqual(["content"]);
  });
});
