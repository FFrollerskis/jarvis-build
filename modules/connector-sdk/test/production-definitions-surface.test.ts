import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { cloudControlToolDefinitions, firstWaveTools, homeAssistantTools, type ToolDefinition, type ToolTransport } from "@jarvis/tool-gateway";
import * as main from "../src/index.ts";
import { productionConnectorDefinitions } from "../src/index.ts";
import * as testing from "../src/testing.ts";
import { productionConnectorDefinitionsWith } from "../src/testing.ts";
import { z } from "zod";

/**
 * WP-I2a: hovedinngangen kan ikke brukes til å legge en transport inn i produksjonens verktøydefinisjoner. Varianten med innsprøyting finnes bare på `./testing`. Typedelen (`@ts-expect-error`) håndheves av `tsc --noEmit`
 * (pakkens typecheck omfatter testene); kjøretidsdelen og kildepinnen av vitest.
 */

// Byggerne er de ekte, bare innpakket slik at testen kan se hva hovedinngangen gir dem.
vi.mock("@jarvis/tool-gateway", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@jarvis/tool-gateway")>();
  return { ...actual, firstWaveTools: vi.fn(actual.firstWaveTools), homeAssistantTools: vi.fn(actual.homeAssistantTools), cloudControlToolDefinitions: vi.fn(actual.cloudControlToolDefinitions) };
});

// @ts-expect-error hovedinngangen eksporterer ikke typen for innsprøyting
type MainOptions = import("../src/index.ts").ProductionDefinitionOptions;
void (null as unknown as MainOptions);

const keysOf = (defs: readonly ToolDefinition[]): string[] => defs.map((d) => `${d.tool_id}.${d.action}`);
const marker = { name: "marker-transport", execute: async () => { throw new Error("marker-transport skal aldri kalles"); } } as unknown as ToolTransport;
const sourceOf = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

/**
 * En definisjon som sammenlignbar verdi: HVERT felt, transportens klasse og tilstand og skjemaets form (zod: `_def`, med `shape` og `defaultValue` kalt). En funksjon sammenlignes på kildeteksten, så det den har
 * fanget i en closure ses ikke her (det dekker testen av argumentene til byggerne).
 */
function comparable(value: unknown, path: Set<object> = new Set()): unknown {
  if (typeof value === "function") return `function ${String(value)}`;
  if (typeof value !== "object" || value === null) return value;
  if (value instanceof RegExp) return String(value);
  if (path.has(value)) return "(syklus)";
  path.add(value);
  const walk = (v: unknown): unknown => comparable(v, path);
  let out: unknown;
  if (value instanceof Set) out = { set: [...value].map(walk) };
  else if (value instanceof Map) out = { map: [...value].map(([k, v]) => [walk(k), walk(v)]) };
  else if (Array.isArray(value)) out = value.map(walk);
  else if ("_def" in value) out = { zod: walk(value._def) };
  else {
    const zodDef = "typeName" in value;
    out = { class: (Object.getPrototypeOf(value) as { constructor?: { name?: string } } | null)?.constructor?.name, fields: Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(zodDef && (k === "shape" || k === "defaultValue") && typeof v === "function" ? (v as () => unknown)() : v)])) };
  }
  path.delete(value);
  return out;
}
const surfaceOf = (defs: readonly ToolDefinition[]): unknown[] => defs.map((d) => comparable(d));

describe("hovedinngangens produksjonsdefinisjoner kan ikke få innsprøytet transporter", () => {
  it("funksjonen tar ingen argumenter: typen avviser options, og kilden deklarerer en tom parameterliste", () => {
    // @ts-expect-error en options-parameter finnes ikke på hovedinngangen
    productionConnectorDefinitions({ transports: {} });
    const source = sourceOf("../src/production-definitions.ts");
    expect(source).toMatch(/export function productionConnectorDefinitions\(\): ToolDefinition\[\]/);
    expect(source).not.toMatch(/ProductionDefinitionOptions|transports\s*\?/);
  });

  it("hovedinngangen gir byggerne TOMME oppsett (ingen transport, flagg eller sone-liste), også der verdien bare ville vært synlig inne i en closure", () => {
    for (const builder of [firstWaveTools, homeAssistantTools, cloudControlToolDefinitions]) vi.mocked(builder as (...args: unknown[]) => unknown).mockClear();
    productionConnectorDefinitions();
    expect(vi.mocked(firstWaveTools).mock.calls).toEqual([[{}, {}]]);
    expect(vi.mocked(homeAssistantTools).mock.calls).toEqual([[]]);
    expect(vi.mocked(cloudControlToolDefinitions).mock.calls).toEqual([[{}, {}]]);
  });

  it("sammenligningen av definisjoner ser et endret felt, transportens tilstand og skjemaet (så likhetene under ikke er vakuøse)", () => {
    const [first] = productionConnectorDefinitions() as [ToolDefinition];
    const [again] = productionConnectorDefinitions() as [ToolDefinition];
    expect(comparable(again)).toEqual(comparable(first));
    const changed: Array<[string, Partial<ToolDefinition>]> = [
      ["description", { description: `${first.description} ` }], ["rate_limit_per_minute", { rate_limit_per_minute: first.rate_limit_per_minute + 1 }],
      ["transport", { transport: marker }], ["input_schema", { input_schema: z.object({ extra: z.string() }) as unknown as ToolDefinition["input_schema"] }]
    ];
    for (const [label, over] of changed) expect(comparable({ ...first, ...over }), label).not.toEqual(comparable(first));
    expect(comparable(z.object({ a: z.string().max(3) }))).not.toEqual(comparable(z.object({ a: z.string().max(4) })));
    expect(comparable(z.string().default("a"))).not.toEqual(comparable(z.string().default("b")));
  });

  it("en transport og et flagg gitt likevel (forbi typesystemet) har ingen virkning: samme definisjoner og aldri den innlagte transporten", () => {
    const baseline = productionConnectorDefinitions();
    // forutsetning: valgene virker på testvarianten, så en uvirksom hovedinngang er et resultat av koden og ikke av valgene
    expect(keysOf(productionConnectorDefinitionsWith({ classCExtensions: true })).length).toBeGreaterThan(baseline.length);
    const injected = (productionConnectorDefinitions as unknown as (options: unknown) => ToolDefinition[])({
      transports: { github: marker, email: marker }, cloudTransports: { cloudflare: marker }, classCExtensions: true, cloudflareMutationZones: new Set(["zone-x"])
    });
    expect(keysOf(injected)).toEqual(keysOf(baseline));
    expect(surfaceOf(injected)).toEqual(surfaceOf(baseline));
    for (const d of injected) expect(d.transport, `${d.tool_id}.${d.action}`).not.toBe(marker);
  });

  it("hovedinngangen eksporterer verken innsprøytingsvarianten eller noen annen produksjonsdefinisjons-funksjon enn den argumentløse", () => {
    const names = Object.keys(main);
    expect(names).not.toContain("productionConnectorDefinitionsWith");
    expect(names.filter((n) => /production.*definition/i.test(n))).toEqual(["productionConnectorDefinitions"]);
  });

  it("varianten med innsprøyting finnes på ./testing, legger inn transporten, og gir uten valg NØYAKTIG hovedinngangens definisjoner, felt for felt (ingen drift mellom de to)", () => {
    expect(Object.keys(testing)).toContain("productionConnectorDefinitionsWith");
    expect(keysOf(productionConnectorDefinitionsWith())).toEqual(keysOf(productionConnectorDefinitions()));
    expect(surfaceOf(productionConnectorDefinitionsWith())).toEqual(surfaceOf(productionConnectorDefinitions()));
    expect(surfaceOf(productionConnectorDefinitionsWith({}))).toEqual(surfaceOf(productionConnectorDefinitions()));
    const github = productionConnectorDefinitionsWith({ transports: { github: marker } }).filter((d) => d.tool_id === "github");
    expect(github.length).toBeGreaterThan(0);
    for (const d of github) expect(d.transport, `${d.tool_id}.${d.action}`).toBe(marker);
    const cloud = productionConnectorDefinitionsWith({ cloudTransports: { cloudflare: marker } }).filter((d) => d.tool_id === "cloudflare");
    expect(cloud.length).toBeGreaterThan(0);
    for (const d of cloud) expect(d.transport, `${d.tool_id}.${d.action}`).toBe(marker);
  });
});
