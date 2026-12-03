import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { GUARDED_TEST_FILES, findSkips, guardedSkipFindings } from "./skip-guard.mjs";

/**
 * WP-JX0 (L11): selvtest av META-VAKTEN. En vakt som er `describe.skip`-et gir en grønn kjøring uten å ha sjekket noe, så testfilene som bærer JX-0 vokter hverandre. Meta-vakten er et syntakstre-søk
 * (ikke en tekstsøk): kommentarer, strenger og regulære uttrykk som nevner `describe.skip` er ingen funn, mens beregnet tilgang, alias, `skipIf` og `describe.each(...).skip` er det.
 */
const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const found = (src, name) => findSkips(src, name).length;

describe("meta-vakt: findSkips feller alle måter å slå av en test på", () => {
  it("describe/it/test/suite med skip, todo, only, fails, skipIf og runIf feller (også nøstet og i kjeder)", () => {
    for (const mod of ["skip", "todo", "only", "fails", "skipIf(cond)", "runIf(cond)"]) {
      for (const fn of ["describe", "it", "test", "suite"]) {
        expect(found(`${fn}.${mod}("navn", () => {});`, "a.test.ts"), `${fn}.${mod}`).toBe(1);
        expect(found(`${fn}.${mod}("navn", () => {});`, "a.test.mjs"), `${fn}.${mod} (mjs)`).toBe(1);
      }
    }
    expect(found(`describe("ytre", () => { describe.skip("indre", () => { it("x", () => {}); }); });`, "a.ts")).toBe(1);
    expect(found(`describe("ytre", () => { it.only("x", () => {}); });`, "a.ts")).toBe(1);
    expect(found(`it.skipIf(!existsSync("x"))("navn", () => {});`, "a.mjs")).toBe(1);
    expect(found(`describe.each([1, 2]).skip("navn", () => {});`, "a.ts")).toBe(1);
    expect(found(`it.concurrent.skip("navn", async () => {});`, "a.ts")).toBe(1);
    expect(findSkips(`\n\nit.skip("x", () => {});`, "a.ts")[0]).toBe("linje 3: it...skip");
  });
  it("xit, xtest, xdescribe, fit, fdescribe og ftest feller", () => {
    for (const fn of ["xit", "xtest", "xdescribe", "xspecify", "fit", "fdescribe", "ftest"]) expect(found(`${fn}("navn", () => {});`, "a.ts"), fn).toBe(1);
  });
  it("beregnet tilgang (describe[\"skip\"]), alias (const d = describe) og omdøpt import feller", () => {
    expect(found(`describe["skip"]("navn", () => {});`, "a.ts")).toBe(1);
    expect(found(`const key = "sk" + "ip"; it[key]("navn", () => {});`, "a.ts")).toBe(1);
    expect(found(`const d = describe; d.skip("navn", () => {});`, "a.ts")).toBe(1);
    expect(found(`const t = it.concurrent; t.only("navn", () => {});`, "a.ts")).toBe(1);
    expect(found(`import { describe as suiteFn } from "vitest";\nsuiteFn.skip("navn", () => {});`, "a.ts")).toBe(1);
  });
  it("innpakninger feller, hver for seg: parentes, ikke-null (!), as, satisfies og type-assertion rundt describe/it", () => {
    expect(found(`(describe).skip("navn", () => {});`, "a.ts")).toBe(1);
    expect(found(`((it)).only("navn", () => {});`, "a.mjs")).toBe(1);
    expect(found(`describe!.skip("navn", () => {});`, "a.ts")).toBe(1);
    expect(found(`(describe as unknown as { skip: Function }).skip("navn", () => {});`, "a.ts")).toBe(1);
    expect(found(`(describe satisfies object).skip("navn", () => {});`, "a.ts")).toBe(1);
    expect(found(`(<{ skip: Function }>(<unknown>describe)).skip("navn", () => {});`, "a.ts")).toBe(1);
  });
  it("vanlige tester, andre modifikatorer, og kommentarer, strenger, regulære uttrykk og malstrenger som nevner skip er IKKE funn", () => {
    const clean = [
      `describe("a", () => { it("b", () => { expect(value).toBe(expected); }); });`,
      `describe.each([1, 2])("a %i", (n) => { it.concurrent("b", async () => {}); });`,
      `describe.sequential("a", () => { test("b", () => {}); });`,
      `// describe.skip("x", () => {});\n/* it.only("y", () => {}); */\nit("z", () => {});`,
      `const s = "describe.skip(x) og it.only(y)"; const t = \`test.todo("z")\`; const re = /it\\.skip\\(/; it("z", () => { expect(s + t + re.source).toBeTruthy(); });`,
      `const obj = { skip: 1, only: 2 }; expect(obj.skip + obj.only).toBe(3); [1, 2].forEach((x) => x);`,
      `const items = [1, 2, 3].filter((x) => x > 1).slice(0, 1); expect(items).toEqual([2]);`
    ];
    for (const src of clean) expect(findSkips(src, "a.ts"), src).toEqual([]);
  });
});

describe("meta-vakt: de vaktede testfilene har ingen skip, todo, only eller x-varianter (de vokter hverandre)", () => {
  it("vaktlisten er den ventede og alle filene finnes", () => {
    expect(GUARDED_TEST_FILES).toEqual([
      "modules/core/test/wpjx0-matrix.test.ts",
      "modules/core/test/wpjx0-single-owner.test.ts",
      "modules/core/test/wpjx0-activation-guard.test.ts",
      "modules/core/test/wpjx0-nas-sql.test.ts",
      "ops/acceptance/test/nas-jx-baseline.test.mjs",
      "ops/acceptance/test/jx-matrix-report.test.mjs",
      "ops/acceptance/test/skip-guard.test.mjs"
    ]);
  });
  it("ingen av filene har en deaktivert eller betinget test (K01-K03: describe.skip på vaktene mot virkelige data ville gitt en grønn, tom kjøring)", () => {
    expect(guardedSkipFindings(ROOT)).toEqual([]);
  });
  it("en fil som mangler eller har en skip i en syntetisk rot meldes, med fil og linje", () => {
    const root = mkdtempSync(join(tmpdir(), "jx0-skip-"));
    for (const rel of GUARDED_TEST_FILES) {
      mkdirSync(join(root, rel.split("/").slice(0, -1).join("/")), { recursive: true });
      writeFileSync(join(root, rel), rel.endsWith("nas-jx-baseline.test.mjs") ? `it("a", () => {});\ndescribe.skip("b", () => {});\n` : `it("a", () => {});\n`);
    }
    expect(guardedSkipFindings(root)).toEqual(["ops/acceptance/test/nas-jx-baseline.test.mjs: linje 2: describe...skip"]);
    writeFileSync(join(root, "modules/core/test/wpjx0-matrix.test.ts"), `xdescribe("a", () => {});\n`);
    expect(guardedSkipFindings(root)).toEqual(["modules/core/test/wpjx0-matrix.test.ts: linje 1: xdescribe(...)", "ops/acceptance/test/nas-jx-baseline.test.mjs: linje 2: describe...skip"]);
    expect(guardedSkipFindings(mkdtempSync(join(tmpdir(), "jx0-skip-tom-")))).toHaveLength(GUARDED_TEST_FILES.length);
  });
});
