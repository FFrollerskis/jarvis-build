import { describe, expect, it } from "vitest";
import { analyzeFlowFile } from "../support/flow-file-rules.ts";

/**
 * Negative kontroller for de statiske flytreglene (`test/support/flow-file-rules.ts`): hver regel feller en bevisst brutt syntetisk flytfil, og en
 * riktig bygget fil gir ingen brudd. Uten dette kunne selve vakten råtne (regexer lar seg lure av kommentarer, strenger og lukkinger som aldri
 * kalles) uten at en eneste flyt merket det.
 */

const GOOD = `import { afterAll, beforeAll, describe, expect } from "vitest";
import { System, defineFlow } from "../../../src/index.ts";

const flow = defineFlow("ZZ-77");

describe("ZZ-77 syntetisk", () => {
  let system: System;

  beforeAll(async () => {
    system = await System.create({ label: "zz" });
    await system.startApi();
  });

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      flow.assertObligations();
    }
  });

  flow.step("a", async () => {
    expect(system).toBeDefined();
  });

  flow.negative("b", async () => {
    expect(system).toBeDefined();
  });

  flow.tenantProbe("c", async () => {
    expect(system).toBeDefined();
  });

  flow.step("slutt", async () => {
    expect(await system.startupFailures()).toEqual([]);
    await system.assertClean();
  });
});
`;

const swap = (from: string, to: string) => (text: string): string => {
  if (!text.includes(from)) throw new Error(`mutasjonen traff ikke: ${from}`);
  return text.replace(from, to);
};

describe("riktig bygget flytfil", () => {
  it("gir ingen brudd, og teller testene per kategori", () => {
    const facts = analyzeFlowFile(GOOD);
    expect(facts.violations).toEqual([]);
    expect(facts.kind).toBe("flow");
    expect(facts.flowId).toBe("ZZ-77");
    expect(facts.counts).toEqual({ step: 2, negative: 1, tenantProbe: 1 });
  });

  it("selvkontrollen (defineSelfCheck) kjennes igjen som egen type", () => {
    // Selvkontrollen har sluttkontrollen i det første steget (den rene kontrollen), se «sluttkontrollens plass» under.
    const final = "expect(await system.startupFailures()).toEqual([]);\n    await system.assertClean();";
    const selfcheck = swap(final, "expect(system).toBeDefined();")(swap('defineFlow("ZZ-77")', "defineSelfCheck()")(GOOD));
    const facts = analyzeFlowFile(swap('flow.step("a", async () => {\n    expect(system).toBeDefined();\n  });', `flow.step("a", async () => {\n    ${final}\n  });`)(selfcheck));
    expect(facts.violations).toEqual([]);
    expect(facts.kind).toBe("selfcheck");
  });
});

describe("sluttkontrollens plass: det siste steget (selvkontrollen: det første)", () => {
  const FINAL = "expect(await system.startupFailures()).toEqual([]);\n    await system.assertClean();";

  it("et return i en nøstet funksjon foran sluttkontrollen forlater ikke testen og er greit", () => {
    const text = swap(FINAL, `const doble = (n: number): number => {\n      return n * 2;\n    };\n    expect(doble(2)).toBe(4);\n    ${FINAL}`)(GOOD);
    expect(analyzeFlowFile(text).violations).toEqual([]);
  });

  it("et return ETTER sluttkontrollen er greit", () => {
    expect(analyzeFlowFile(swap(FINAL, `${FINAL}\n    return;`)(GOOD)).violations).toEqual([]);
  });

  it("et steg registrert etter det som har sluttkontrollen gjør at kontrollen ikke lenger står sist", () => {
    const text = swap("  flow.step(\"slutt\"", '  flow.step("etter", async () => {\n    expect(system).toBeDefined();\n  });\n\n  flow.step("slutt"')(GOOD);
    expect(analyzeFlowFile(text).violations, "«etter» står før «slutt» i kildeorden: fortsatt grønn").toEqual([]);
    const after = GOOD.replace(/\n\}\);\n$/, '\n\n  flow.step("etter", async () => {\n    expect(system).toBeDefined();\n  });\n});\n');
    expect(after).not.toBe(GOOD);
    expect(analyzeFlowFile(after).violations).toEqual(expect.arrayContaining(["missing_assert_clean_statement", "missing_startup_failures_statement"]));
  });

  it("selvkontrollen krever sluttkontrollen i det FØRSTE steget (den rene kontrollen), ikke i det siste (som kjøres etter at systemet er forgiftet)", () => {
    const selfcheck = swap('defineFlow("ZZ-77")', "defineSelfCheck()")(GOOD);
    // GOOD har sluttkontrollen i siste steg: for selvkontrollen er det feil sted.
    expect(analyzeFlowFile(selfcheck).violations).toEqual(expect.arrayContaining(["missing_assert_clean_statement"]));
    const firstStep = swap('flow.step("a", async () => {\n    expect(system).toBeDefined();\n  });', `flow.step("a", async () => {\n    ${FINAL}\n  });`)(swap(FINAL, "expect(system).toBeDefined();")(selfcheck));
    expect(analyzeFlowFile(firstStep).violations).toEqual([]);
  });
});

describe("hver regel feller en bevisst brutt fil", () => {
  const cases: Array<[string, (text: string) => string, RegExp]> = [
    ["R03: en bar flow.negative(navn) uten funksjon (hul forpliktelse)", swap('flow.negative("b", async () => {\n    expect(system).toBeDefined();\n  });', 'flow.negative("b");'), /flow_call_needs_function:negative/],
    ["R03: void flow.tenantProbe(...) som uttrykk i stedet for en setning", swap('flow.tenantProbe("c", async () => {\n    expect(system).toBeDefined();\n  });', 'void flow.tenantProbe("c", async () => {\n    expect(system).toBeDefined();\n  });'), /flow_call_not_statement:tenantProbe/],
    ["R03: et tomt steg", swap('flow.step("a", async () => {\n    expect(system).toBeDefined();\n  });', 'flow.step("a", async () => {});'), /flow_callback_empty:step/],
    ["en flytfil som bruker it(...) i stedet for flow.*", swap('flow.step("a", async () => {', 'it("a", async () => {'), /stray_test_call/],
    ["en flytfil som bruker test(...)", swap('flow.step("a", async () => {', 'test("a", async () => {'), /stray_test_call/],
    ["it.skip", swap('flow.step("a", async () => {', 'it.skip("a", async () => {'), /stray_test_call|banned_member:skip/],
    ["describe.only", swap('describe("ZZ-77 syntetisk", () => {', 'describe.only("ZZ-77 syntetisk", () => {'), /stray_test_call|banned_member:only/],
    ["Q06b: assertClean inne i en lukking som aldri kalles", swap("await system.assertClean();", "const aldriKalt = async (): Promise<void> => {\n      await system.assertClean();\n    };\n    void aldriKalt;"), /missing_assert_clean_statement/],
    ["assertClean bak en betingelse som aldri er sann", swap("await system.assertClean();", "if (Date.now() < 0) {\n      await system.assertClean();\n    }"), /missing_assert_clean_statement/],
    [
      "FIRST_ONLY: begge setningene står kun i første steg, flere steg kommer etter",
      (text) =>
        swap('flow.step("a", async () => {\n    expect(system).toBeDefined();\n  });', 'flow.step("a", async () => {\n    expect(await system.startupFailures()).toEqual([]);\n    await system.assertClean();\n  });')(
          swap("flow.step(\"slutt\", async () => {\n    expect(await system.startupFailures()).toEqual([]);\n    await system.assertClean();", 'flow.step("slutt", async () => {\n    expect(system).toBeDefined();')(text)
        ),
      /missing_assert_clean_statement/
    ],
    [
      "FIRST_ONLY: bare startupFailures står i det siste steget, assertClean kun tidligere",
      (text) =>
        swap('flow.negative("b", async () => {\n    expect(system).toBeDefined();\n  });', 'flow.negative("b", async () => {\n    await system.assertClean();\n  });')(
          swap("flow.step(\"slutt\", async () => {\n    expect(await system.startupFailures()).toEqual([]);\n    await system.assertClean();", 'flow.step("slutt", async () => {\n    expect(await system.startupFailures()).toEqual([]);')(text)
        ),
      /missing_assert_clean_statement/
    ],
    ["COND_RETURN: et betinget return rett før sluttkontrollen", swap("expect(await system.startupFailures()).toEqual([]);\n    await system.assertClean();", "if (Date.now() < 0) return;\n    expect(await system.startupFailures()).toEqual([]);\n    await system.assertClean();"), /return_before_final_check/],
    ["COND_RETURN: et return dypt i en løkke foran sluttkontrollen", swap("expect(await system.startupFailures()).toEqual([]);\n    await system.assertClean();", "for (const x of [1]) {\n      if (x > 5) {\n        return;\n      }\n    }\n    expect(await system.startupFailures()).toEqual([]);\n    await system.assertClean();"), /return_before_final_check/],
    ["assertClean etter et return",swap("expect(await system.startupFailures()).toEqual([]);\n    await system.assertClean();", "return;\n    await system.assertClean();"), /missing_assert_clean_statement/],
    ["assertClean bare i en kommentar", swap("await system.assertClean();", "// await system.assertClean();"), /missing_assert_clean_statement/],
    ["assertClean bare i en streng", swap("await system.assertClean();", 'const tekst = "await system.assertClean();";\n    expect(tekst).toBeTruthy();'), /missing_assert_clean_statement/],
    ["assertClean uten await", swap("await system.assertClean();", "system.assertClean();"), /missing_assert_clean_statement/],
    ["assertClean inni try som svelger feilen", swap("await system.assertClean();", "try {\n      await system.assertClean();\n    } catch {\n      // ignorert\n    }"), /missing_assert_clean_statement/],
    ["startupFailures forventes ikke tom", swap("expect(await system.startupFailures()).toEqual([]);", 'expect(await system.startupFailures()).toEqual(["x"]);'), /missing_startup_failures_statement/],
    ["startupFailures uten await", swap("expect(await system.startupFailures()).toEqual([]);", "expect(system.startupFailures()).toEqual([]);"), /missing_startup_failures_statement/],
    ["afterAll stopper ikke systemet", swap("await system?.stop();", "await Promise.resolve();"), /after_all_missing_system_stop/],
    ["afterAll kaller ikke assertObligations", swap("flow.assertObligations();", "void 0;"), /after_all_missing_assert_obligations/],
    ["en flyttest utenfor describe-kroppen", swap('flow.step("a", async () => {\n    expect(system).toBeDefined();\n  });', 'if (Date.now() < 0) {\n    flow.step("a", async () => {\n      expect(system).toBeDefined();\n    });\n  }'), /flow_call_not_in_describe_body:step/],
    ["flyten starter ikke det ekte systemet", swap("system = await System.create({ label: \"zz\" });", "system = undefined as unknown as System;"), /missing_system_create/],
    ["flyten starter ikke api", swap("await system.startApi();", "await Promise.resolve();"), /missing_start_api/],
    ["process.env i en flytfil", swap('flow.step("a", async () => {\n    expect(system).toBeDefined();', 'flow.step("a", async () => {\n    expect(process.env["X"]).toBeUndefined();'), /process_env/],
    ["to defineFlow", swap("const flow = defineFlow(\"ZZ-77\");", 'const flow = defineFlow("ZZ-77");\nconst other = defineFlow("ZZ-78");\nvoid other;'), /define_calls:2/],
    ["defineFlow med beregnet id", swap('defineFlow("ZZ-77")', "defineFlow(`ZZ-${String(77)}`)"), /define_flow_id_not_literal/],
    ["navnet er ikke en tekst", swap('flow.step("a", async', "flow.step(42 as unknown as string, async"), /flow_call_name_not_string:step/],
    ["ingen tester i det hele tatt", (text) => text.replace(/\n {2}flow\.(?:step|negative|tenantProbe)\([\s\S]*?\n {2}\}\);\n/g, "\n"), /no_flow_tests/]
  ];

  it.each(cases)("%s", (_name, mutate, expected) => {
    const mutated = mutate(GOOD);
    expect(mutated).not.toBe(GOOD);
    const violations = analyzeFlowFile(mutated).violations;
    expect(violations.some((violation) => expected.test(violation)), violations.join(", ")).toBe(true);
  });
});
