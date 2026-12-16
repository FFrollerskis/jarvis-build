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

/**
 * Fiksrunde 2 (F6): grensene for hvor mye struktur kortet viser er EKSAKTE, ikke bare «langt over». Roten teller som én node, hvert element i en liste og hver verdi i et objekt som én; nøkler er ikke noder. Opptil 2000 noder og dybde 12 går;
 * én node til eller ett nivå til gir `too_complex_for_card`. Testes mot vakten direkte: kortets egen størrelsesgrense (4000 tegn) stopper en så stor verdi før en eksakt grense kan sees gjennom `describeBoundCall`.
 */
describe("F6: node- og dybdegrensene er eksakte", () => {
  const strings = (n: number): string[] => Array.from({ length: n }, () => "a");
  const chain = (depth: number, leaf: unknown = "a"): unknown => {
    let v = leaf;
    for (let i = 0; i < depth; i++) v = i % 2 === 0 ? [v] : { k: v };
    return v;
  };

  it("liste: roten + 1999 elementer = 2000 noder går; 2000 elementer = 2001 noder gir too_complex_for_card", () => {
    expect(findCardCharacterProblem(strings(1999))).toBeNull();
    expect(findCardCharacterProblem(strings(2000))).toBe("too_complex_for_card");
    expect(findCardCharacterProblem(strings(1))).toBeNull();
    expect(findCardCharacterProblem(strings(0))).toBeNull();
  });

  it("andre blader teller likt: tall, null og boolske verdier er også noder", () => {
    expect(findCardCharacterProblem(Array.from({ length: 1999 }, () => 1))).toBeNull();
    expect(findCardCharacterProblem(Array.from({ length: 2000 }, () => 1))).toBe("too_complex_for_card");
    expect(findCardCharacterProblem(Array.from({ length: 2000 }, () => null))).toBe("too_complex_for_card");
    expect(findCardCharacterProblem(Array.from({ length: 2000 }, () => true))).toBe("too_complex_for_card");
  });

  it("objekt: nøkler er ikke noder, hver verdi er én (1999 verdier går, 2000 gir too_complex_for_card)", () => {
    const keys = (n: number): Record<string, string> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, "v"]));
    expect(findCardCharacterProblem(keys(1999))).toBeNull();
    expect(findCardCharacterProblem(keys(2000))).toBe("too_complex_for_card");
  });

  it("nøstet liste: den indre listen er én node til", () => {
    expect(findCardCharacterProblem([strings(1998)])).toBeNull(); // 1 + 1 + 1998 = 2000
    expect(findCardCharacterProblem([strings(1999)])).toBe("too_complex_for_card"); // 2001
  });

  it("tellingen går på tvers av søsken, ikke per gren", () => {
    expect(findCardCharacterProblem([strings(999), strings(998)])).toBeNull(); // 1 + 2 + 1997 = 2000
    expect(findCardCharacterProblem([strings(999), strings(999)])).toBe("too_complex_for_card"); // 2001
    expect(findCardCharacterProblem({ a: strings(999), b: strings(998) })).toBeNull();
    expect(findCardCharacterProblem({ a: strings(999), b: strings(999) })).toBe("too_complex_for_card");
  });

  it("dybde: bladet på nivå 12 går, nivå 13 gir too_complex_for_card (lister, objekter og blandet)", () => {
    for (const make of [
      (d: number): unknown => { let v: unknown = "a"; for (let i = 0; i < d; i++) v = [v]; return v; },
      (d: number): unknown => { let v: unknown = "a"; for (let i = 0; i < d; i++) v = { k: v }; return v; },
      (d: number): unknown => chain(d)
    ]) {
      expect(findCardCharacterProblem(make(11))).toBeNull();
      expect(findCardCharacterProblem(make(12))).toBeNull();
      expect(findCardCharacterProblem(make(13))).toBe("too_complex_for_card");
      expect(findCardCharacterProblem(make(14))).toBe("too_complex_for_card");
    }
  });

  it("en tom liste på nivå 13 teller også som for dyp (nivået sjekkes ved inngangen, før innholdet)", () => {
    let v: unknown = [];
    for (let i = 0; i < 13; i++) v = [v];
    expect(findCardCharacterProblem(v)).toBe("too_complex_for_card");
    let w: unknown = [];
    for (let i = 0; i < 12; i++) w = [w];
    expect(findCardCharacterProblem(w)).toBeNull();
  });
});
