import { afterEach, describe, expect, it } from "vitest";
import { SELF_CHECK_ROW, createFlow, defineFlow, defineSelfCheck, parseFlows, vitestRunner, type FlowDefinition, type FlowRow, type FlowRunner, type FlowsFile } from "../../src/flows.ts";

/**
 * defineFlow og registerskjemaet: reglene flytfilene og vakten flows.guard.test.ts bygger på, prøvd mot syntetiske registre
 * (ZZ-nn-ider; en egen modulinstans per testfil, så de ekte flytene aldri berøres). Kjøretiden prøves mot en FALSK testløper
 * (ingen test registreres inne i en annen test): `run()` kjører testen slik løperen ville gjort og melder utfallet til flytens afterEach-lytter.
 */

const row = (over: Partial<FlowRow> = {}): FlowRow => ({
  id: "ZZ-01",
  title: "En syntetisk flyt for vakttesten",
  priority: "P2",
  profile: "baseline",
  flagsOn: [],
  fakes: [],
  classD: false,
  negative: false,
  tenantProbe: true,
  status: "tested",
  ...over
});

const file = (...flows: FlowRow[]): FlowsFile => ({ schema_version: "1.0.0", flows });
const parse = (...flows: FlowRow[]): FlowsFile => parseFlows(JSON.stringify(file(...flows)));

type State = "pass" | "fail" | "skip";

function fakeRunner(): { runner: FlowRunner; names: () => string[]; run: (name: string, state?: State) => Promise<void>; assertionChecks: () => number } {
  const registered: Array<{ name: string; fn: () => Promise<void> }> = [];
  const listeners: Array<(name: string, state: string | undefined) => void> = [];
  let checks = 0;
  const runner: FlowRunner = {
    test: (name, fn) => {
      registered.push({ name, fn });
    },
    onTestResult: (listener) => {
      listeners.push(listener);
    },
    hasAssertions: () => {
      checks += 1;
    }
  };
  return {
    runner,
    names: () => registered.map((t) => t.name),
    assertionChecks: () => checks,
    /** Kjører kroppen (som i løperen) og melder så utfallet; en test som kaster meldes som `fail`. */
    run: async (name, state = "pass") => {
      const test = registered.find((t) => t.name === name);
      if (test === undefined) throw new Error(`ingen test «${name}»`);
      let outcome: State = state;
      if (state === "pass") {
        try {
          await test.fn();
        } catch (error) {
          outcome = "fail";
          for (const listener of listeners) listener(name, outcome);
          throw error;
        }
      }
      for (const listener of listeners) listener(name, outcome);
    }
  };
}

const define = (id: string, rows: FlowsFile, fake = fakeRunner()): { flow: FlowDefinition; fake: ReturnType<typeof fakeRunner> } => ({ flow: defineFlow(id, rows, fake.runner), fake });
const body = (): void => undefined;

describe("defineFlow: kun registrerte, testede flyter, én gang", () => {
  it("avviser en id som ikke finnes i registeret", () => {
    expect(() => define("ZZ-99", file(row()))).toThrow("flow_not_registered:ZZ-99");
  });

  it("avviser en flyt som er planned eller blocked_external (en flytfil kan ikke «late som» en rad er testet)", () => {
    const rows = file(row({ id: "ZZ-02", status: "planned" }), row({ id: "ZZ-03", status: "blocked_external", note: "krever en ytre handling" }));
    expect(() => define("ZZ-02", rows)).toThrow("flow_not_marked_tested:ZZ-02:planned");
    expect(() => define("ZZ-03", rows)).toThrow("flow_not_marked_tested:ZZ-03:blocked_external");
  });

  it("godtar en planned-rad med delbevis, og bare den", () => {
    const rows = file(row({ id: "ZZ-30", status: "planned", partialProof: true, note: "delbevis: en del av tittelen er ikke koblet" }), row({ id: "ZZ-31", status: "planned" }));
    expect(define("ZZ-30", rows).flow.row.status).toBe("planned");
    expect(() => define("ZZ-31", rows)).toThrow("flow_not_marked_tested:ZZ-31:planned");
  });

  it("avviser at samme flyt defineres to ganger", () => {
    const rows = file(row({ id: "ZZ-04" }));
    define("ZZ-04", rows);
    expect(() => define("ZZ-04", rows)).toThrow("flow_defined_twice:ZZ-04");
  });

  it("flow.step/negative/tenantProbe registrerer selv testen, og navnene bærer flyt-id og kategori", () => {
    const { flow, fake } = define("ZZ-05", file(row({ id: "ZZ-05" })));
    flow.step("a", body);
    flow.negative("b", body);
    flow.tenantProbe("c", body);
    expect(fake.names()).toEqual(["ZZ-05 a", "ZZ-05 [negativ] b", "ZZ-05 [tenant-probe] c"]);
  });

  it("avviser en test uten funksjon (en bar `flow.negative(navn)` utenfor en test registrerer ingenting og kan aldri telle) og dupliserte navn", () => {
    const { flow } = define("ZZ-06", file(row({ id: "ZZ-06" })));
    expect(() => (flow.negative as unknown as (name: string) => void)("uten kropp")).toThrow("flow_test_needs_function:ZZ-06:uten kropp");
    flow.step("én gang", body);
    expect(() => flow.step("én gang", body)).toThrow("flow_test_name_duplicate:ZZ-06 én gang");
  });

  it("hver registrert test krever minst én påstand (expect.hasAssertions) FØR kroppen kjører, og kroppens feil forplanter seg", async () => {
    const { flow, fake } = define("ZZ-07", file(row({ id: "ZZ-07" })));
    let ran = false;
    flow.step("kjører", () => {
      ran = true;
    });
    flow.step("feiler", () => {
      throw new Error("kroppen feilet");
    });
    expect(fake.assertionChecks()).toBe(0);
    await fake.run("ZZ-07 kjører");
    expect(ran).toBe(true);
    expect(fake.assertionChecks()).toBe(1);
    await expect(fake.run("ZZ-07 feiler")).rejects.toThrow("kroppen feilet");
    expect(fake.assertionChecks()).toBe(2);
  });

  it("selvkontrollen er en egen, navngitt gruppe (ikke en matriserad), definert én gang, og krever negativ test og tenant-probe", () => {
    const fake = fakeRunner();
    const flow = defineSelfCheck(fake.runner);
    expect(flow.id).toBe("SELF-CHECK");
    expect(flow.row).toMatchObject({ negative: true, tenantProbe: true });
    expect(() => defineSelfCheck(fakeRunner().runner)).toThrow("flow_defined_twice:SELF-CHECK");
  });

  it("selvkontrollens rad er pinnet felt for felt (ingen klasse D, baseline, ingen flagg og fakes, testet): en endring må sees", () => {
    expect(SELF_CHECK_ROW).toMatchObject({
      id: "SELF-CHECK", priority: "P1", profile: "baseline", flagsOn: [], fakes: [], classD: false, negative: true, tenantProbe: true, status: "tested"
    });
  });
});

describe("vitestRunner: den ekte løperen videresender tidsfristen og påstandskravet til vitest", () => {
  const timeouts = new Map<string, number>();
  afterEach(({ task }) => {
    timeouts.set(task.name, task.timeout);
  });
  it("referanse: en vanlig test uten egen tidsfrist", () => {
    expect(timeouts).toBeInstanceOf(Map);
  });
  vitestRunner.test("ZZ ekte løper med tidsfrist", async () => {
    expect(timeouts).toBeInstanceOf(Map);
  }, 123_456);
  vitestRunner.test("ZZ ekte løper uten tidsfrist", async () => {
    expect(timeouts).toBeInstanceOf(Map);
  });
  it("tidsfristen følger testen, uten tidsfrist gjelder konfigurasjonens, og hasAssertions slår på påstandskravet for testen som kjører", () => {
    expect(timeouts.get("ZZ ekte løper med tidsfrist")).toBe(123_456);
    expect(timeouts.get("ZZ ekte løper uten tidsfrist")).toBe(timeouts.get("referanse: en vanlig test uten egen tidsfrist"));
    expect(expect.getState().isExpectingAssertions).toBe(false);
    vitestRunner.hasAssertions();
    expect(expect.getState().isExpectingAssertions).toBe(true);
  });
});

describe("assertObligations: raden styrer hva flyten må ha, og kun BESTÅTTE tester teller", () => {
  it("kaster når en flyt uten noen steg avsluttes", () => {
    const { flow } = define("ZZ-10", file(row({ id: "ZZ-10", tenantProbe: false, note: "ingen tenant-data i denne flyten" })));
    // Nøyaktig melding (ikke bare en delstreng): «ingen bestått test» kommer ikke i tillegg når det ikke finnes noen steg å bestå.
    expect(() => flow.assertObligations()).toThrow(new Error("flow_obligations_missing:ZZ-10:ingen steg"));
  });

  it("kaster når raden krever negativ test eller tenant-probe som aldri ble deklarert, og nevner hva som mangler", async () => {
    const { flow, fake } = define("ZZ-11", file(row({ id: "ZZ-11", negative: true, tenantProbe: true })));
    flow.step("kun et vanlig steg", body);
    await fake.run("ZZ-11 kun et vanlig steg");
    expect(() => flow.assertObligations()).toThrow(/negativ test mangler,tenant-probe mangler/);
    flow.negative("avvist vei", body);
    await fake.run("ZZ-11 [negativ] avvist vei");
    expect(() => flow.assertObligations()).toThrow(/tenant-probe mangler/);
    expect(() => flow.assertObligations()).not.toThrow(/negativ test mangler/);
  });

  it("en negativ test eller tenant-probe som er deklarert men ikke KJØRT eller ikke BESTO, dekker ikke forpliktelsen (R03)", async () => {
    const { flow, fake } = define("ZZ-14", file(row({ id: "ZZ-14", negative: true, tenantProbe: true })));
    flow.step("a", body);
    flow.negative("b", body);
    flow.tenantProbe("c", body);
    // ingenting har kjørt ennå
    expect(() => flow.assertObligations()).toThrow(/ingen bestått test,negativ test mangler,tenant-probe mangler,ikke bestått: ZZ-14 a \| ZZ-14 \[negativ\] b \| ZZ-14 \[tenant-probe\] c/);
    await fake.run("ZZ-14 a");
    await fake.run("ZZ-14 [negativ] b", "fail");
    await fake.run("ZZ-14 [tenant-probe] c", "skip");
    expect(() => flow.assertObligations()).toThrow(/negativ test mangler,tenant-probe mangler,ikke bestått: ZZ-14 \[negativ\] b \| ZZ-14 \[tenant-probe\] c/);
    expect(flow.results().map((r) => [r.name, r.kind, r.passed])).toEqual([
      ["ZZ-14 a", "step", true],
      ["ZZ-14 [negativ] b", "negative", false],
      ["ZZ-14 [tenant-probe] c", "tenantProbe", false]
    ]);
  });

  it("består når alt raden krever BESTO, og en rad uten krav trenger bare ett bestått steg", async () => {
    const strict = define("ZZ-12", file(row({ id: "ZZ-12", negative: true, tenantProbe: true })));
    strict.flow.step("a", body);
    strict.flow.negative("b", body);
    strict.flow.tenantProbe("c", body);
    for (const name of strict.fake.names()) await strict.fake.run(name);
    expect(() => strict.flow.assertObligations()).not.toThrow();
    const lenient = define("ZZ-13", file(row({ id: "ZZ-13", tenantProbe: false, note: "ingen tenant-data i denne flyten" })));
    lenient.flow.step("a", body);
    await lenient.fake.run("ZZ-13 a");
    expect(() => lenient.flow.assertObligations()).not.toThrow();
  });

  it("utfall for ukjente testnavn og ikke-beståtte tilstander (skip, todo, fail) teller aldri", async () => {
    const { flow, fake } = define("ZZ-15", file(row({ id: "ZZ-15", tenantProbe: false, note: "ingen tenant-data i denne flyten" })));
    flow.step("a", body);
    await fake.run("ZZ-15 a", "skip");
    expect(() => flow.assertObligations()).toThrow(/ingen bestått test/);
    await fake.run("ZZ-15 a", "pass");
    expect(() => flow.assertObligations()).not.toThrow();
  });

  it("selvkontrollens forpliktelser følger samme regler", async () => {
    // defineSelfCheck kan bare kalles én gang per modulinstans (registrert over); createFlow prøver samme kjøretid direkte.
    const fake = fakeRunner();
    const flow = createFlow({ ...row({ id: "ZZ-16", negative: true, tenantProbe: true }) }, fake.runner);
    flow.step("a", body);
    await fake.run("ZZ-16 a");
    expect(() => flow.assertObligations()).toThrow(/negativ test mangler,tenant-probe mangler/);
  });
});

describe("registerskjemaet (strengt)", () => {
  it("godtar en gyldig fil", () => {
    expect(parse(row()).flows).toHaveLength(1);
  });

  it.each([
    ["duplikat id", () => parse(row(), row()), "duplicate_flow_id:ZZ-01"],
    ["klasse D uten negativ test", () => parse(row({ classD: true, negative: false })), "class_d_without_negative:ZZ-01"],
    ["ingen tenant-probe uten forklaring", () => parse(row({ tenantProbe: false })), "no_tenant_probe_without_note:ZZ-01"],
    ["blocked_external uten begrunnelse", () => parse(row({ status: "blocked_external" })), "blocked_without_reason:ZZ-01"],
    ["delbevis på en tested rad", () => parse(row({ partialProof: true, note: "delbevis uten planned" })), "partial_proof_only_planned:ZZ-01"],
    ["delbevis uten forklaring", () => parse(row({ status: "planned", partialProof: true })), "partial_proof_without_note:ZZ-01"]
  ])("avviser %s", (_name, make, message) => {
    expect(make).toThrow(message);
  });

  it("avviser ukjent nøkkel, feil id-form, for kort tittel, ukjent fake, feil flaggform og feil skjemaversjon", () => {
    const bad = (patch: Record<string, unknown>): unknown => JSON.stringify({ schema_version: "1.0.0", flows: [{ ...row(), ...patch }] });
    expect(() => parseFlows(bad({ ekstra: 1 }) as string)).toThrow();
    expect(() => parseFlows(bad({ id: "zz-1" }) as string)).toThrow();
    expect(() => parseFlows(bad({ title: "kort" }) as string)).toThrow();
    expect(() => parseFlows(bad({ fakes: ["ukjent"] }) as string)).toThrow();
    expect(() => parseFlows(bad({ flagsOn: ["lavere_case"] }) as string)).toThrow();
    expect(() => parseFlows(bad({ priority: "P9" }) as string)).toThrow();
    expect(() => parseFlows(JSON.stringify({ schema_version: "2.0.0", flows: [row()] }))).toThrow();
    expect(() => parseFlows(JSON.stringify({ schema_version: "1.0.0", flows: [] }))).toThrow();
  });

  it("godtar flagg med verdi (NAVN=verdi) og uten", () => {
    expect(parse(row({ flagsOn: ["JARVIS_X", "JARVIS_Y=on"] })).flows[0]?.flagsOn).toEqual(["JARVIS_X", "JARVIS_Y=on"]);
  });
});

