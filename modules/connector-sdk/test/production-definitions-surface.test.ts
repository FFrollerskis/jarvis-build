import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { ToolDefinition, ToolTransport } from "@jarvis/tool-gateway";
import * as main from "../src/index.ts";
import { productionConnectorDefinitions } from "../src/index.ts";
import * as testing from "../src/testing.ts";
import { productionConnectorDefinitionsWith } from "../src/testing.ts";

/**
 * WP-I2a: hovedinngangen kan ikke brukes til å legge en transport inn i produksjonens verktøydefinisjoner. Varianten med innsprøyting finnes bare på `./testing`. Typedelen (`@ts-expect-error`) håndheves av `tsc --noEmit`
 * (pakkens typecheck omfatter testene); kjøretidsdelen og kildepinnen av vitest.
 */

// @ts-expect-error hovedinngangen eksporterer ikke typen for innsprøyting
type MainOptions = import("../src/index.ts").ProductionDefinitionOptions;
void (null as unknown as MainOptions);

const keysOf = (defs: readonly ToolDefinition[]): string[] => defs.map((d) => `${d.tool_id}.${d.action}`);
const marker = { name: "marker-transport", execute: async () => { throw new Error("marker-transport skal aldri kalles"); } } as unknown as ToolTransport;
const sourceOf = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

describe("hovedinngangens produksjonsdefinisjoner kan ikke få innsprøytet transporter", () => {
  it("funksjonen tar ingen argumenter: typen avviser options, og kilden deklarerer en tom parameterliste", () => {
    // @ts-expect-error en options-parameter finnes ikke på hovedinngangen
    productionConnectorDefinitions({ transports: {} });
    const source = sourceOf("../src/production-definitions.ts");
    expect(source).toMatch(/export function productionConnectorDefinitions\(\): ToolDefinition\[\]/);
    expect(source).not.toMatch(/ProductionDefinitionOptions|transports\s*\?/);
  });

  it("en transport og et flagg gitt likevel (forbi typesystemet) har ingen virkning: samme handlinger og aldri den innlagte transporten", () => {
    const baseline = productionConnectorDefinitions();
    // forutsetning: valgene virker på testvarianten, så en uvirksom hovedinngang er et resultat av koden og ikke av valgene
    expect(keysOf(productionConnectorDefinitionsWith({ classCExtensions: true })).length).toBeGreaterThan(baseline.length);
    const injected = (productionConnectorDefinitions as unknown as (options: unknown) => ToolDefinition[])({
      transports: { github: marker, email: marker }, cloudTransports: { cloudflare: marker }, classCExtensions: true, cloudflareMutationZones: new Set(["zone-x"])
    });
    expect(keysOf(injected)).toEqual(keysOf(baseline));
    for (const d of injected) expect(d.transport, `${d.tool_id}.${d.action}`).not.toBe(marker);
  });

  it("hovedinngangen eksporterer verken innsprøytingsvarianten eller noen annen produksjonsdefinisjons-funksjon enn den argumentløse", () => {
    const names = Object.keys(main);
    expect(names).not.toContain("productionConnectorDefinitionsWith");
    expect(names.filter((n) => /production.*definition/i.test(n))).toEqual(["productionConnectorDefinitions"]);
  });

  it("varianten med innsprøyting finnes på ./testing, legger inn transporten, og gir uten valg NØYAKTIG hovedinngangens liste (ingen drift mellom de to)", () => {
    expect(Object.keys(testing)).toContain("productionConnectorDefinitionsWith");
    expect(keysOf(productionConnectorDefinitionsWith())).toEqual(keysOf(productionConnectorDefinitions()));
    expect(keysOf(productionConnectorDefinitionsWith({}))).toEqual(keysOf(productionConnectorDefinitions()));
    const github = productionConnectorDefinitionsWith({ transports: { github: marker } }).filter((d) => d.tool_id === "github");
    expect(github.length).toBeGreaterThan(0);
    for (const d of github) expect(d.transport, `${d.tool_id}.${d.action}`).toBe(marker);
    const cloud = productionConnectorDefinitionsWith({ cloudTransports: { cloudflare: marker } }).filter((d) => d.tool_id === "cloudflare");
    expect(cloud.length).toBeGreaterThan(0);
    for (const d of cloud) expect(d.transport, `${d.tool_id}.${d.action}`).toBe(marker);
  });
});
