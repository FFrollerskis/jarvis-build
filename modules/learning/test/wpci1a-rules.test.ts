import { describe, expect, it } from "vitest";
import { combinedSensitivity } from "../src/classify.ts";
import { erasedSince } from "../src/erasure-cutoffs.ts";
import { identFeature, safeRef } from "../src/features.ts";
import { toolOutcome } from "../src/outcome.ts";
import type { ToolFacts } from "../src/types.ts";

/**
 * WP-CI1a: de rene reglene som databasetestene ikke isolerer (uten database). Hver av dem er et vern: ved tvil utelates materialet, og «utført» er aldri bevis for «virket».
 */
describe("sensitivitet: et kjent SECRET_RESTRICTED avgjør alene, ellers er ukjent ukjent", () => {
  it("SECRET_RESTRICTED vinner også når en annen påkrevd del er ukjent", () => {
    expect(combinedSensitivity(["SECRET_RESTRICTED", undefined])).toBe("SECRET_RESTRICTED");
    expect(combinedSensitivity([undefined, "SECRET_RESTRICTED"])).toBe("SECRET_RESTRICTED");
    expect(combinedSensitivity(["PRIVATE", undefined])).toBeUndefined();
    expect(combinedSensitivity([])).toBeUndefined();
    expect(combinedSensitivity(["PRIVATE", "BUSINESS_CONFIDENTIAL"])).toBe("BUSINESS_CONFIDENTIAL");
  });
});

describe("trekk og referanser: lange sammenhengende tegnrekker slipper aldri gjennom", () => {
  it("grensen går ved 32 tegn, i både trekk og referanser", () => {
    for (const check of [identFeature, safeRef]) {
      expect(check("a".repeat(31))).toBe("a".repeat(31));
      expect(check("a".repeat(32))).toBeUndefined();
      expect(check(`verktoy.${"b".repeat(32)}`)).toBeUndefined();
    }
  });
});

describe("slettegrensen er inkluderende", () => {
  it("en rad opprettet i samme øyeblikk som slettingen ble fullført utelates; en etter den beholdes", () => {
    const cutoffs = { tenantMs: 1_000, personMs: new Map<string, number>([["p", 2_000]]), spaceMs: new Map<string, number>([["home", 3_000]]) };
    expect(erasedSince(cutoffs, 1_000, [], null)).toBe(true);
    expect(erasedSince(cutoffs, 1_001, [], null)).toBe(false);
    expect(erasedSince(cutoffs, 2_000, ["p"], null)).toBe(true);
    expect(erasedSince(cutoffs, 2_001, ["p"], null)).toBe(false);
    expect(erasedSince(cutoffs, 3_000, [], "home")).toBe(true);
    expect(erasedSince(cutoffs, 3_001, [], "home")).toBe(false);
  });
});

describe("utfall: klasse A er suksess kun når handlingen faktisk bare leser", () => {
  it("en klasse A-handling uten leseeffekt er ubekreftet, ikke suksess", () => {
    const facts: ToolFacts = { action_class: "A", effect: "write", data_sensitivity: "PRIVATE", verified_on_success: false };
    const succeeded = { status: "succeeded", resolved: false };
    expect(toolOutcome(succeeded, facts)).toEqual({ status: "UNKNOWN", basis: "unverified" });
    expect(toolOutcome(succeeded, { ...facts, effect: "read" })).toEqual({ status: "SUCCESS", basis: "read_completed" });
    expect(toolOutcome(succeeded, undefined)).toEqual({ status: "UNKNOWN", basis: "unverified" });
  });
});
