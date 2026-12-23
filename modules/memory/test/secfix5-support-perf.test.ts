import { describe, expect, it } from "vitest";
import { ownerSupport, ownerTextSupports } from "@jarvis/memory";

/**
 * WP-SECFIX5: støttereglene kjører synkront på hendelsesløkken, så de skal være lineære også på fiendtlig tekst. Hvert tilfelle er
 * 200 000 tegn, både som eierens tekst og som innhold (streng modus går da gjennom alle reglene) og som eierens tekst for et felt.
 * Grensen er romslig (over ti ganger målt tid), så testen ikke flakker under last; et kvadratisk uttrykk bruker titalls sekunder.
 */
const SIZE = 200_000;
const fill = (unit: string): string => unit.repeat(Math.ceil(SIZE / unit.length)).slice(0, SIZE);
const BASE = "Husk at betalingen til leverandor konto gjelder";
const cp = (code: number): string => String.fromCodePoint(code);

const CASES: Array<[string, () => string, number]> = [
  ["bokstaver", () => fill("a"), 10_000], ["punktum", () => fill("."), 10_000], ["a.", () => fill("a."), 10_000], ["a+", () => fill("a+"), 10_000],
  ["sifre med mellomrom", () => fill("1 "), 10_000], ["sifre med strek", () => fill("1-"), 10_000], ["tusengrupper", () => fill("1 000 "), 10_000],
  ["punktumgrupper", () => fill("1.000."), 10_000], ["lang lenke", () => `http://x${".".repeat(SIZE)}a`, 10_000], ["mellomrom", () => `ikke${" ".repeat(SIZE)}x`, 10_000],
  ["e-postlignende", () => `x@${fill("a")}`, 10_000], ["strek før @", () => `${fill("a-")}@x`, 10_000], ["sammensatte tallord", () => fill("femten"), 10_000],
  ["mange @", () => fill("a@"), 10_000], ["limte adresser", () => fill("a@b.test_"), 10_000], ["lang lokal del med @", () => `${fill("a_+%..")}@x.no`, 10_000],
  ["ledd etter «..»", () => fill("a..b."), 10_000],
  ["kombinerende tegn", () => fill(`${cp(0x316)}${cp(0x301)}`), 10_000], ["halvbredde stemmemerker", () => fill(`${cp(0xff9e)}${cp(0xff9f)}`), 10_000],
  ["kombinerende med usynlige mellom", () => fill(`${cp(0x316)}${cp(0x200b)}${cp(0x301)}${cp(0x34f)}`), 10_000],
  ["ulike ord", () => Array.from({ length: 30_000 }, (_, i) => `ord${i.toString(36)}`).join(" "), 10_000], ["klokkeslett", () => fill("12:34 "), 10_000],
  ["hevede sifre", () => fill(cp(0xb2)), 10_000], ["brøker", () => fill(`${cp(0xbd)} `), 20_000], ["tegn ved tall", () => fill(" -1%$"), 10_000],
  // NFKC gjør tegnet til 18 tegn (3,6 millioner i alt): fortsatt lineært, men med egen grense.
  ["tegn NFKC utvider", () => fill(cp(0xfdfa)), 60_000]
];

describe("støttereglene er lineære på fiendtlig tekst", () => {
  it.each(CASES)("%s", (_name, make, limit) => {
    const text = `${BASE} ${make()}`;
    for (const [what, run] of [
      ["uttrekk/streng", () => ownerTextSupports(text, text, undefined, { requireAll: true })],
      ["felt", () => ownerSupport(text).field("emne", { words: true, strictNumbers: true })]
    ] as const) {
      const started = performance.now();
      run();
      expect(performance.now() - started, what).toBeLessThan(limit);
    }
  }, 180_000);
});
