import { describe, expect, it } from "vitest";
import { classifyContentSensitivity } from "../src/content-sensitivity.ts";
import { NEGATIVE, POSITIVE, PRE_EXISTING_LOCKS } from "./support/wpsens1-corpus.ts";
import { PINNED_FINANCE, PINNED_HEALTH, PINNED_OPEN } from "./support/wpsens1-pins.ts";

/**
 * WP-SENS1 (personvern, D-378): hverdagslige utsagn om egen sykdom/behandling og egen gjeld skal klassifiseres lokalt (`SECRET_RESTRICTED`), mens vanlige Jarvis-ytringer ikke skal låses.
 * Klassifiseringen er fortsatt mønsterbasert og ikke en garanti.
 */
const level = (text: string) => classifyContentSensitivity({ texts: [text] });

describe("WP-SENS1: utsagn om egen helse og gjeld holdes lokalt", () => {
  it.each(POSITIVE)("%s: «%s»", (category, text) => {
    const decision = level(text);
    expect(decision.sensitivity, text).toBe("SECRET_RESTRICTED");
    expect(decision.reasons.some((r) => r === (category === "gjeld" ? "text:finance" : "text:health") || r === "text:health" || r === "text:finance"), text).toBe(true);
  });
});

describe("WP-SENS1: realistiske Jarvis-ytringer låses ikke av de nye mønstrene", () => {
  const added = NEGATIVE.filter((text) => !PRE_EXISTING_LOCKS.includes(text));
  it.each(added)("«%s»", (text) => {
    expect(level(text).sensitivity, text).not.toBe("SECRET_RESTRICTED");
  });

  it("de fem som allerede var låst før pakken er fortsatt de eneste låste i det negative korpuset", () => {
    expect(NEGATIVE.filter((text) => level(text).sensitivity === "SECRET_RESTRICTED").sort()).toEqual([...PRE_EXISTING_LOCKS].sort());
  });
});

describe("WP-SENS1: festesetninger (hver del av mønstrene er nødvendig)", () => {
  it.each(PINNED_HEALTH)("helse: «%s»", (text) => {
    const decision = level(text);
    expect(decision.sensitivity, text).toBe("SECRET_RESTRICTED");
    expect(decision.reasons, text).toContain("text:health");
  });

  it.each(PINNED_FINANCE)("gjeld: «%s»", (text) => {
    const decision = level(text);
    expect(decision.sensitivity, text).toBe("SECRET_RESTRICTED");
    expect(decision.reasons, text).toContain("text:finance");
  });

  it.each(PINNED_OPEN)("låses ikke: «%s»", (text) => {
    expect(level(text).sensitivity, text).not.toBe("SECRET_RESTRICTED");
  });
});

describe("WP-SENS1: personvern i resultatet", () => {
  it("årsakene er kategorier, aldri teksten", () => {
    for (const [, text] of POSITIVE) expect(JSON.stringify(level(text))).not.toContain(text);
  });
});
