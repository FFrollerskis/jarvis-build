import { describe, expect, it } from "vitest";
import { idempotencyKeyProblem } from "../src/request-digest-gate.ts";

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
