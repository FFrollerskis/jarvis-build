import { describe, expect, it } from "vitest";
import { z } from "zod";
import { PackageJsonShapeError, evaluateDependencyChange, parsePackageJson } from "../src/evolution/supply-chain.ts";

/**
 * WP-OPS2b (HIGH-2): formkontrollen i `supply-chain.ts` er skrevet for hånd (porten har ingen avhengigheter). Den skal godta og avvise nøyaktig det samme som zod-skjemaet den erstattet, for alt som kan komme
 * ut av en JSON-tolking.
 */
const NamedMap = z.record(z.string());
const Before = z
  .object({
    dependencies: NamedMap.optional(),
    devDependencies: NamedMap.optional(),
    optionalDependencies: NamedMap.optional(),
    peerDependencies: NamedMap.optional(),
    bundledDependencies: z.union([z.array(z.string()), z.boolean()]).optional(),
    bundleDependencies: z.union([z.array(z.string()), z.boolean()]).optional(),
    overrides: z.unknown().optional(),
    resolutions: z.unknown().optional(),
    pnpm: z.unknown().optional(),
    scripts: z.record(z.string()).optional()
  })
  .passthrough();

const VALUES: unknown[] = [undefined, null, true, false, 0, 1.5, "", "x", [], ["a"], [1], ["a", 1], [null], {}, { a: "1" }, { a: 1 }, { a: null }, { a: { b: "1" } }, { a: ["1"] }, [["a"]]];
const FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "bundledDependencies", "bundleDependencies", "overrides", "resolutions", "pnpm", "scripts", "name", "other"];
const accepts = (fn: () => unknown): boolean => {
  try {
    fn();
    return true;
  } catch {
    return false;
  }
};

describe("parsePackageJson: samme avgjørelse som zod-skjemaet", () => {
  it("hver kombinasjon av felt og verdi (og hele dokumenter med feil type) avgjøres likt", () => {
    const documents: unknown[] = [...VALUES, ...FIELDS.flatMap((field) => VALUES.map((value) => (value === undefined ? {} : { [field]: value })))];
    let rejected = 0;
    for (const doc of documents) {
      const text = JSON.stringify(doc) ?? "undefined";
      const input = doc === undefined ? undefined : JSON.parse(text);
      const want = accepts(() => Before.parse(input));
      let error: unknown;
      expect(accepts(() => { try { return parsePackageJson(input); } catch (err) { error = err; throw err; } }), text).toBe(want);
      if (!want) {
        rejected++;
        // Avvisningen er alltid den navngitte feilen, aldri en tilfeldig TypeError fra en sjekk som er hoppet over.
        expect(error, text).toBeInstanceOf(PackageJsonShapeError);
      }
    }
    expect(documents.length).toBeGreaterThan(200);
    expect(rejected).toBeGreaterThan(50);
  });

  it("feilen er PackageJsonShapeError med feltnavnet (aldri verdien) og evaluateDependencyChange kaster den", () => {
    const secretLike = ["gh", "p_", "x".repeat(36)].join("");
    expect(() => parsePackageJson({ scripts: { build: { token: secretLike } } })).toThrow(PackageJsonShapeError);
    try {
      evaluateDependencyChange({}, { dependencies: [secretLike] });
      expect.unreachable();
    } catch (err) {
      expect((err as Error).name).toBe("PackageJsonShapeError");
      expect((err as Error).message).toContain("dependencies");
      expect((err as Error).message).not.toContain(secretLike);
    }
  });

  it("returnerer dokumentet urørt (ukjente felt beholdes, ingen kopi)", () => {
    const doc = { name: "x", dependencies: { a: "1" }, publishConfig: { access: "public" } };
    expect(parsePackageJson(doc)).toBe(doc);
  });
});
