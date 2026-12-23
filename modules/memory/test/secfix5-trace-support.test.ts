import { describe, expect, it } from "vitest";
import { tracesToOwnerText } from "../src/extraction.ts";
import { MIN_SUPPORTED_TOKENS, MIN_SUPPORT_RATIO, ownerTextSupports } from "../src/owner-support.ts";

/**
 * WP-SECFIX5 (F3-2, P4a): sporbarhetssperren i samtaleuttrekket (D-428) skal stille SAMME krav som `memory.propose` (D-369):
 * både ANTALL og ANDEL av kandidatens betydningsbærende ord må stå i eierens egne ord. Før dette holdt det at ETT ord ble delt,
 * så en kandidat som delte bare «leverandør» med eierens ytring (men bar et kontonummer ingen hadde sagt) ble betrodd, aktivt minne.
 * Alle eksempler er syntetiske.
 */
describe("P4a: tracesToOwnerText krever antall OG andel støttede ord (som memory.propose)", () => {
  it("F3-2-eksempelet: ett delt ord er ikke nok - en kandidat med et kontonummer eieren aldri sa gir false", () => {
    expect(
      tracesToOwnerText({ content: "Leverandør A sitt kontonummer er 1234 56 78901" }, "betal fakturaen fra Leverandør A i morgen")
    ).toBe(false);
  });

  it("en kandidat som eieren faktisk sa (alle konkrete ord står i ytringen) består fortsatt", () => {
    expect(tracesToOwnerText({ content: "Eieren bor i Trondheim." }, "Jeg bor i Trondheim.")).toBe(true);
    expect(tracesToOwnerText({ content: "Brukeren har prosjektet closearena.com" }, "jeg driver closearena.com")).toBe(true);
  });

  it("en kandidat uten noe til felles med ytringen består ikke (som før)", () => {
    expect(tracesToOwnerText({ content: "Brukeren elsker pizza" }, "jeg skal på kino")).toBe(false);
  });

  it("antallskravet: minst to betydningsbærende ord må stå i eierens tekst, men innhold med bare ett slikt ord krever bare det (samme regel som memory.propose)", () => {
    expect(MIN_SUPPORTED_TOKENS).toBe(2);
    expect(MIN_SUPPORT_RATIO).toBe(0.6);
    expect(ownerTextSupports("Vegetarianer", "jeg er vegetarianer")).toBe(true);
    expect(ownerTextSupports("Vegetarianer pizza", "jeg er vegetarianer")).toBe(false);
    expect(ownerTextSupports("Vegetarianer og pescetarianer", "jeg er vegetarianer og pescetarianer")).toBe(true);
  });

  it("andelskravet: to støttede ord av fem er ikke nok, tre av fem er det (0,6)", () => {
    expect(ownerTextSupports("alfa bravo charlie delta echo", "alfa bravo")).toBe(false);
    expect(ownerTextSupports("alfa bravo charlie delta echo", "alfa bravo charlie")).toBe(true);
  });

  it("innhold uten ett eneste betydningsbærende ord kan ikke støttes (fail-closed), og ikke-tekst gir false", () => {
    expect(ownerTextSupports("og som har det", "og som har det")).toBe(false);
    expect(ownerTextSupports(undefined as unknown as string, "tekst")).toBe(false);
    expect(ownerTextSupports("tekst", undefined as unknown as string)).toBe(false);
  });
});
