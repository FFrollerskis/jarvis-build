import { describe, expect, it } from "vitest";
import { defineFlow, parseFlows, type FlowRow, type FlowsFile } from "../../src/flows.ts";

/**
 * defineFlow og registerskjemaet: reglene flytfilene og vakten flows.guard.test.ts bygger på, prøvd mot syntetiske registre
 * (ZZ-nn-ider; en egen modulinstans per testfil, så de ekte flytene aldri berøres).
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

describe("defineFlow: kun registrerte, testede flyter, én gang", () => {
  it("avviser en id som ikke finnes i registeret", () => {
    expect(() => defineFlow("ZZ-99", file(row()))).toThrow("flow_not_registered:ZZ-99");
  });

  it("avviser en flyt som er planned eller blocked_external (en flytfil kan ikke «late som» en rad er testet)", () => {
    const rows = file(row({ id: "ZZ-02", status: "planned" }), row({ id: "ZZ-03", status: "blocked_external", note: "krever en ytre handling" }));
    expect(() => defineFlow("ZZ-02", rows)).toThrow("flow_not_marked_tested:ZZ-02:planned");
    expect(() => defineFlow("ZZ-03", rows)).toThrow("flow_not_marked_tested:ZZ-03:blocked_external");
  });

  it("avviser at samme flyt defineres to ganger", () => {
    const rows = file(row({ id: "ZZ-04" }));
    defineFlow("ZZ-04", rows);
    expect(() => defineFlow("ZZ-04", rows)).toThrow("flow_defined_twice:ZZ-04");
  });

  it("testnavnene bærer flyt-id og kategori", () => {
    const flow = defineFlow("ZZ-05", file(row({ id: "ZZ-05" })));
    expect(flow.step("a")).toBe("ZZ-05 a");
    expect(flow.negative("b")).toBe("ZZ-05 [negativ] b");
    expect(flow.tenantProbe("c")).toBe("ZZ-05 [tenant-probe] c");
  });
});

describe("assertObligations: raden styrer hva flyten må ha", () => {
  it("kaster når en flyt uten noen steg avsluttes", () => {
    const flow = defineFlow("ZZ-10", file(row({ id: "ZZ-10", tenantProbe: false, note: "ingen tenant-data i denne flyten" })));
    expect(() => flow.assertObligations()).toThrow("flow_obligations_missing:ZZ-10:ingen steg");
  });

  it("kaster når raden krever negativ test eller tenant-probe som aldri ble deklarert, og nevner hva som mangler", () => {
    const flow = defineFlow("ZZ-11", file(row({ id: "ZZ-11", negative: true, tenantProbe: true })));
    flow.step("kun et vanlig steg");
    expect(() => flow.assertObligations()).toThrow(/negativ test mangler,tenant-probe mangler/);
    flow.negative("avvist vei");
    expect(() => flow.assertObligations()).toThrow(/tenant-probe mangler/);
    expect(() => flow.assertObligations()).not.toThrow(/negativ test mangler/);
  });

  it("består når alt raden krever er deklarert, og en rad uten krav trenger bare ett steg", () => {
    const strict = defineFlow("ZZ-12", file(row({ id: "ZZ-12", negative: true, tenantProbe: true })));
    strict.step("a");
    strict.negative("b");
    strict.tenantProbe("c");
    expect(() => strict.assertObligations()).not.toThrow();
    const lenient = defineFlow("ZZ-13", file(row({ id: "ZZ-13", tenantProbe: false, note: "ingen tenant-data i denne flyten" })));
    lenient.step("a");
    expect(() => lenient.assertObligations()).not.toThrow();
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
    ["blocked_external uten begrunnelse", () => parse(row({ status: "blocked_external" })), "blocked_without_reason:ZZ-01"]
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
