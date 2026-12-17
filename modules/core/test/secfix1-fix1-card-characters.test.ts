import { describe, expect, it } from "vitest";
import type { JsonValue } from "@jarvis/contracts";
import { describeBoundCall, findCardCharacterProblem } from "../src/index.ts";

/**
 * WP-SECFIX1 fiksrunde 1 (F8): kortet vises ikke hvis det eieren leser kan avvike fra det som utføres. Usynlige og nesten usynlige tegn (fyll-tegn, blank braille, variasjonsvelgere), ikke-tilordnede kodepunkter og lange rekker av
 * kombinerende tegn avvises i ALLE felt. I mottaker-, mål- og beløpsfelt får verdier med uvanlige tegn (alt utenfor ASCII og æøåÆØÅ) en fast merknad på SAMME linje, og domenet vises også i punycode-form.
 * Tegn bygges ved kjøring (`String.fromCodePoint`); adressene er syntetiske.
 */
const cp = (...codes: number[]): string => String.fromCodePoint(...codes);
const show = (p: Record<string, JsonValue>): string => {
  const r = describeBoundCall(p);
  return r.ok ? r.detail : `DENIED:${r.reason}`;
};

describe("F8: usynlige og nesten usynlige tegn avvises i alle felt", () => {
  const invisible: Array<[string, string]> = [
    ["hangul-fyll U+3164", cp(0x3164)], ["halvbredde hangul-fyll U+FFA0", cp(0xffa0)], ["hangul choseong-fyll U+115F", cp(0x115f)], ["hangul jungseong-fyll U+1160", cp(0x1160)],
    ["blank braille U+2800", cp(0x2800)], ["combining grapheme joiner U+034F", cp(0x34f)], ["khmer U+17B4", cp(0x17b4)], ["khmer U+17B5", cp(0x17b5)],
    ["mongolsk velger U+180B", cp(0x180b)], ["mongolsk velger U+180C", cp(0x180c)], ["mongolsk velger U+180D", cp(0x180d)], ["mongolsk vokalskille U+180E", cp(0x180e)], ["mongolsk velger U+180F", cp(0x180f)],
    ["variasjonsvelger U+FE00", cp(0xfe00)], ["variasjonsvelger U+FE0E", cp(0xfe0e)], ["variasjonsvelger-tillegg U+E0100", cp(0xe0100)], ["variasjonsvelger-tillegg U+E01EF", cp(0xe01ef)]
  ];
  for (const [name, ch] of invisible) {
    it(`${name}: avvist i verdi og i nøkkel`, () => {
      expect(show({ to: "a@b.test", body: `x${ch}y` })).toBe("DENIED:hidden_characters");
      expect(show({ to: `a${ch}@b.test` })).toBe("DENIED:hidden_characters");
      expect(show({ [`k${ch}`]: "x" })).toBe("DENIED:hidden_characters");
    });
  }

  it("variasjonsvelger U+FE0F er KUN tillatt rett etter et piktogram (hjerte-emoji), ellers avvist", () => {
    expect(show({ body: `hjerte ${cp(0x2764, 0xfe0f)}` })).toContain("hjerte");
    expect(show({ body: `a${cp(0xfe0f)}b` })).toBe("DENIED:hidden_characters");
    expect(show({ body: `${cp(0xfe0f)}` })).toBe("DENIED:hidden_characters");
    expect(show({ body: `${cp(0x2764, 0xfe0f, 0xfe0f)}` })).toBe("DENIED:hidden_characters");
  });

  it("ikke-tilordnede kodepunkter (Cn) avvises, ikke strippes", () => {
    expect(show({ to: `a${cp(0x378)}@b.test` })).toBe("DENIED:hidden_characters");
    expect(show({ body: `a${cp(0x378)}b` })).toBe("DENIED:hidden_characters");
    expect(show({ body: `a${cp(0xfffe)}b` })).toBe("DENIED:hidden_characters");
  });

  it("mer enn tre kombinerende tegn på rad avvises; tre er greit; aksenter og norske tegn er greit", () => {
    expect(show({ body: `a${cp(0x300).repeat(4)}b` })).toBe("DENIED:hidden_characters");
    expect(show({ body: `a${cp(0x300).repeat(1500)}b` })).toBe("DENIED:hidden_characters");
    expect(show({ to: `a@b.test${cp(0x338).repeat(30)}` })).toBe("DENIED:hidden_characters");
    expect(show({ body: `a${cp(0x300).repeat(3)}b` })).toContain("body:");
    expect(show({ body: "Ærlig Åse på Ødegård, café" })).toContain("Ærlig Åse");
  });

  it("ZWJ er tillatt KUN mellom to piktogrammer (familie-emoji), aldri ellers og aldri i mottaker-, mål- og beløpsfelt", () => {
    const family = cp(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467);
    // Kortets visning fjerner selve ZWJ (renseren), så sekvensen vises som enkeltpiktogrammer; det er gyldig å utføre og avvises ikke.
    expect(show({ body: `fam ${family}` })).toBe(`body: fam ${cp(0x1f468, 0x1f469, 0x1f467)}`);
    expect(show({ body: `a${cp(0x200d)}b` })).toBe("DENIED:hidden_characters");
    expect(show({ body: `${cp(0x200d)}${cp(0x1f468)}` })).toBe("DENIED:hidden_characters");
    expect(show({ body: `${cp(0x1f468)}${cp(0x200d)}` })).toBe("DENIED:hidden_characters");
    expect(show({ body: `${cp(0x1f468)}${cp(0x200d)}x` })).toBe("DENIED:hidden_characters");
    expect(show({ body: `${cp(0x1f469, 0x1f3fd, 0x200d, 0x1f4bb)}` }).startsWith("body: ")).toBe(true);
    expect(show({ body: `${cp(0x2764, 0xfe0f, 0x200d, 0x1f525)}` }).startsWith("body: ")).toBe(true);
    for (const key of ["to", "recipient", "channel", "repo", "url", "amount", "value"]) {
      expect(show({ [key]: family }), key).toBe("DENIED:hidden_characters");
    }
    expect(show({ to: [`x${family}`] })).toBe("DENIED:hidden_characters");
    expect(show({ to: { navn: family } })).toBe("DENIED:hidden_characters");
    // nøkler (også nøstede) tillater aldri ZWJ
    expect(show({ [`n${family}`]: "x" })).toBe("DENIED:hidden_characters");
    expect(show({ body: { [family]: "x" } })).toBe("DENIED:hidden_characters");
  });

  it("LRM/RLM avvises fortsatt (kjent begrensning, dokumentert)", () => {
    expect(show({ body: `a${cp(0x200e)}b` })).toBe("DENIED:hidden_characters");
    expect(show({ body: `a${cp(0x200f)}b` })).toBe("DENIED:hidden_characters");
  });

  it("de gamle reglene gjelder: bidi, nullbredde, tag-tegn og kontrolltegn", () => {
    for (const bad of [cp(0x202e), cp(0x200b), cp(0x2066), cp(0xe0041), cp(0x0), cp(0x1b), cp(0xfeff)]) {
      expect(show({ body: `a${bad}b` }), JSON.stringify(bad)).toBe("DENIED:hidden_characters");
    }
  });
});

describe("F8: dybde- og nodegrensene har sin egen kode (ikke `hidden_characters`)", () => {
  const nested = (depth: number): Record<string, JsonValue> => JSON.parse(`${'{"a":'.repeat(depth)}1${"}".repeat(depth)}`) as Record<string, JsonValue>;

  it("dybde 12 går, dybde 13 gir `too_complex_for_card`", () => {
    expect(describeBoundCall(nested(12)).ok).toBe(true);
    expect(describeBoundCall(nested(13))).toEqual({ ok: false, reason: "too_complex_for_card" });
  });

  it("mer enn 2000 noder gir `too_complex_for_card`", () => {
    expect(describeBoundCall({ to: Array.from({ length: 2100 }, () => 1) })).toEqual({ ok: false, reason: "too_complex_for_card" });
  });

  it("findCardCharacterProblem skiller de tre utfallene", () => {
    expect(findCardCharacterProblem({ a: "ok" })).toBeNull();
    expect(findCardCharacterProblem({ a: cp(0x3164) })).toBe("hidden_characters");
    expect(findCardCharacterProblem(nested(20))).toBe("too_complex_for_card");
  });
});

describe("F10: lister i mottaker-, mål- og beløpsfelt viser antallet FØRST", () => {
  it("51 mottakere: «51 mottakere: [...]» på linjen, og 1 gir entall", () => {
    const many = Array.from({ length: 51 }, (_, i) => `u${i}@kunde.test`);
    const line = show({ to: many }).split("\n")[0]!;
    expect(line.startsWith("Mottaker (to): 51 mottakere: [u0@kunde.test, ")).toBe(true);
    expect(line.endsWith("u50@kunde.test]")).toBe(true);
    expect(show({ to: ["a@kunde.test"] })).toBe("Mottaker (to): 1 mottaker: [a@kunde.test]");
  });

  it("mål og beløp har egne ord; en ikke-liste får ingen telling; andre felt får aldri telling", () => {
    expect(show({ repo: ["a/b", "c/d"] })).toBe("Mål (repo): 2 mål: [a/b, c/d]");
    expect(show({ amount: [1, 2, 3] })).toBe("Beløp (amount): 3 beløp: [1, 2, 3]");
    expect(show({ to: "a@kunde.test" })).toBe("Mottaker (to): a@kunde.test");
    expect(show({ tags: ["a", "b"] })).toBe("tags: [a, b]");
  });
});

describe("F8: uvanlige tegn i mottaker, mål og beløp gir en fast merknad på SAMME linje", () => {
  it("kyrillisk «а» i en e-postadresse: merknad med kodepunktet og domenet i punycode-form", () => {
    const lookalike = `a@${cp(0x430)}pple.test`;
    const detail = show({ to: lookalike });
    const line = detail.split("\n")[0]!;
    expect(line).toContain("Mottaker (to): ");
    expect(line).toContain("[OBS: uvanlige tegn (1): U+0430]");
    expect(line).toContain("xn--pple-43d.test");
  });

  it("rene ASCII- og æøåÆØÅ-verdier får ingen merknad (heller ikke ved domener med æøå, der punycode likevel vises)", () => {
    expect(show({ to: "kari@kunde.test" })).toBe("Mottaker (to): kari@kunde.test");
    expect(show({ to: "Åse Ødegård <ase@kunde.test>" })).not.toContain("OBS");
    const no = show({ to: "ola@bjørn.test" });
    expect(no).not.toContain("OBS");
    expect(no).toContain("xn--bjrn-hra.test");
  });

  it("gjelder mål- og beløpsnøkler også, og hver verdi i en liste", () => {
    expect(show({ repo: `eier/rep${cp(0x43e)}` })).toContain("[OBS: uvanlige tegn (1): U+043E]");
    expect(show({ amount: `1${cp(0xff10, 0xff10)}` })).toContain("[OBS: uvanlige tegn (1): U+FF10]");
    expect(show({ to: ["ok@kunde.test", `x@${cp(0x435)}x.test`] })).toContain("[OBS: uvanlige tegn (1): U+0435]");
  });

  it("URL-er: domenet vises i punycode-form", () => {
    const detail = show({ url: `https://${cp(0x430)}pple.test/sti` });
    expect(detail).toContain("[OBS: uvanlige tegn (1): U+0430]");
    expect(detail).toContain("xn--pple-43d.test");
  });

  it("høyst 8 tegn vises, resten telles", () => {
    const many = Array.from({ length: 12 }, (_, i) => cp(0x430 + i)).join("");
    const line = show({ to: `${many}@kunde.test` }).split("\n")[0]!;
    expect(line).toContain("[OBS: uvanlige tegn (12): ");
    expect(line).toContain("U+0430");
    expect(line).toContain("U+0437");
    expect(line).not.toContain("U+0438");
    expect(line).toContain("+4 til");
  });

  it("andre felt (body) får IKKE merknaden", () => {
    expect(show({ body: `hei ${cp(0x430)}` })).not.toContain("OBS");
  });

  it("merknaden står på samme linje som verdien, ikke på en egen linje", () => {
    const lines = show({ to: `a@${cp(0x430)}.test`, body: "x" }).split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^Mottaker \(to\): .*\[OBS: /);
  });
});
