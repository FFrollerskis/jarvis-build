import { describe, expect, it } from "vitest";
import { idempotencyKeyProblem, shortFingerprint } from "../src/request-digest-gate.ts";

describe("shortFingerprint (HARD1 DA-8: total, så observasjonsraden for en ikke-streng nøkkel kan skrives)", () => {
  it("strenger gir 16 hex (uendret form); en ikke-streng kaster aldri og gir et fast, typet plassholder-merke (verdien hashes ALDRI)", () => {
    expect(shortFingerprint("k-1")).toMatch(/^[0-9a-f]{16}$/);
    expect(shortFingerprint("k-1")).toBe(shortFingerprint("k-1"));
    expect(shortFingerprint("k-1")).not.toBe(shortFingerprint("k-2"));
    for (const value of [undefined, null, 42, true, {}, ["a"], Symbol("k"), 10n, Object.create(null), { toString() { throw new Error("boom"); } }]) {
      expect(() => shortFingerprint(value), String(typeof value)).not.toThrow();
      expect(shortFingerprint(value), String(typeof value)).toMatch(/^[0-9a-f]{16}$/);
    }
    // Verdien teller ikke, kun typen: to ulike objekter/tall gir samme merke (et objekt kunne bære en hemmelighet), og ulike typer gir ulike merker.
    expect(shortFingerprint({ secret: "a" })).toBe(shortFingerprint({ secret: "b" }));
    expect(shortFingerprint(1)).toBe(shortFingerprint(2));
    expect(shortFingerprint(1)).not.toBe(shortFingerprint({}));
    expect(shortFingerprint(1)).not.toBe(shortFingerprint("1"));
  });
});

/**
 * WP-HARD1 (T1b DA-8/N3): `idempotencyKeyProblem` er TOTAL. En JS-kaller kan sende et tall/objekt/null/undefined som nøkkel (typen sier `string`, kjøretiden håndhever den ikke): før kastet `key.includes` et `TypeError` (en avvist `execute()` i observe/enforce);
 * nå gir ikke-strenger koden `not_string`, og strengreglene er uendret.
 */
describe("idempotencyKeyProblem", () => {
  it("ikke-strenger gir `not_string` (aldri et kast), også uten lengdegrense", () => {
    for (const value of [undefined, null, 0, 42, NaN, true, 10n, Symbol("k"), {}, [], ["a"], () => "k", { length: 3, includes: () => false }, new String("k"), Object.create(null)]) {
      expect(() => idempotencyKeyProblem(value), String(typeof value)).not.toThrow();
      expect(idempotencyKeyProblem(value), String(typeof value)).toBe("not_string");
      expect(idempotencyKeyProblem(value, null)).toBe("not_string");
    }
  });
  it("strengreglene er uendret: tom, NUL, ensomt surrogat, for lang (med og uten lengdegrense), og en gyldig nøkkel", () => {
    expect(idempotencyKeyProblem("")).toBe("empty");
    expect(idempotencyKeyProblem("a\u0000b")).toBe("nul");
    expect(idempotencyKeyProblem("a\ud83db")).toBe("lone_surrogate");
    expect(idempotencyKeyProblem("a".repeat(5000))).toBe("too_long");
    expect(idempotencyKeyProblem("a".repeat(5000), null)).toBeNull();
    expect(idempotencyKeyProblem("k-1234:abc")).toBeNull();
    expect(idempotencyKeyProblem(`k-${String.fromCodePoint(0x1f600)}`)).toBeNull();
  });
});
