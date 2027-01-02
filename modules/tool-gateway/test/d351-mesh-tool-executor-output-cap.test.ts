import { describe, expect, it } from "vitest";
import type { ToolCallRequest } from "@jarvis/provider-adapters";
import { MeshToolExecutor, type ToolGateway } from "../src/index.ts";
import { listConnectorStatus, CONNECTOR_REGISTRY } from "../src/connector-registry.ts";

/**
 * D-351 (Tobias direkte i chat, live: "ER MANGE FLERE EN DE" - Charlie
 * rapporterte kun ~16 connectorer fra `executive.get_connector_status`, mens
 * `CONNECTOR_REGISTRY` faktisk har 56+). Rotårsak: `MeshToolExecutor` sin
 * `maxOutputChars` var en FLAT 4000-tegns-grense brukt UNIFORMT for ALLE
 * meshverktøy - host-målt (denne testen, DIREKTE mot det ekte registeret):
 * full, uforkortet `listConnectorStatus()`-serialisering er 12 472+ tegn ved
 * dagens registerstørrelse, godt over den forrige grensen. Grensen kappet
 * derfor JSON-arrayet midt i, uten noe tydelig varsel til brukeren.
 * `maxOutputChars` er nå 20_000 (>60 % headroom over dagens fulle
 * størrelse). Denne suiten beviser BÅDE selve trunkeringsmekanismen
 * (uendret oppførsel for genuint store payloads) OG at den EKTE
 * connector-status-payloaden nå overlever et fullt round-trip UTEN
 * trunkering - en "audit-as-code"-test (samme presedens som D-310a) som
 * FEILER dersom registeret vokser forbi den nye grensen igjen, i stedet for
 * å stille gjenta feilen.
 *
 * Kun `MeshToolExecutor.execute()` sin egen trunkeringslogikk testes her -
 * `ToolGateway.execute()` sin fulle policy-/DB-autorisasjon er UENDRET og
 * allerede dekket andre steder (`ua1-p1a-dclass-mesh.test.ts` m.fl.). En
 * MINIMAL fake `ToolGateway` (kun `execute()`, returnerer et ferdig
 * `ToolResult`) brukes derfor - SAMME isolasjonspresedens som
 * `noopTransport`/`noopSecrets` i `d289-full-capability-mesh.test.ts`, kun
 * ett lag lenger inn (gateway-resultatet selv, ikke transporten).
 */

function fakeGatewayReturning(data: unknown): ToolGateway {
  return { execute: async () => ({ ok: true, data }) } as unknown as ToolGateway;
}

function callRequest(toolName: string): ToolCallRequest {
  return { tool_call_id: "call-1", tool_name: toolName, arguments: {}, provider: "test", model: "test" };
}

const ctx = { tenant_id: "tenant-test", idempotency_key: "idem-1" };

describe("D-351: MeshToolExecutor sin output-grense", () => {
  it("payload UNDER grensen returneres UENDRET, ingen trunkering", async () => {
    const smallPayload = { items: ["a", "b", "c"] };
    const executor = new MeshToolExecutor(fakeGatewayReturning(smallPayload), {}, 20_000, [
      { def: { name: "small_tool__read", description: "x", input_schema: {} }, tool_id: "small_tool", action: "read" }
    ]);
    const result = await executor.execute(callRequest("small_tool__read"), ctx);
    expect(result.success).toBe(true);
    expect(result.output).toEqual(smallPayload);
  });

  it("payload OVER grensen kappes til {truncated:true, preview:<de første N tegnene>}", async () => {
    const bigPayload = { blob: "x".repeat(30_000) };
    const executor = new MeshToolExecutor(fakeGatewayReturning(bigPayload), {}, 20_000, [
      { def: { name: "big_tool__read", description: "x", input_schema: {} }, tool_id: "big_tool", action: "read" }
    ]);
    const result = await executor.execute(callRequest("big_tool__read"), ctx);
    expect(result.success).toBe(true);
    const output = result.output as { truncated: boolean; preview: string };
    expect(output.truncated).toBe(true);
    expect(output.preview.length).toBe(20_000);
    expect(JSON.stringify(bigPayload).startsWith(output.preview)).toBe(true);
  });

  // En liten lokal modell videreformidler den ferdige norske oppsummeringen (`summary_no`), ikke den avkuttede JSON-strengen; den må derfor overleve klippingen.
  const runClip = async (data: unknown, max?: number) => {
    const executor = new MeshToolExecutor(fakeGatewayReturning(data), {}, max, [
      { def: { name: "clip_tool__read", description: "x", input_schema: {} }, tool_id: "clip_tool", action: "read" }
    ]);
    return executor.execute(callRequest("clip_tool__read"), ctx);
  };

  it("klippet resultat beholder `summary_no`, og preview krympes så totalen ikke vokser", async () => {
    // Oppsummeringen står SIST i objektet: uten egen bevaring ville den falt utenfor preview.
    const payload = { personal_context: true, blob: "x".repeat(30_000), summary_no: "Jeg er frisk." };
    const result = await runClip(payload);
    const serialized = JSON.stringify(payload);
    expect(result.output).toStrictEqual({ truncated: true, summary_no: "Jeg er frisk.", preview: serialized.slice(0, 20_000 - "Jeg er frisk.".length) });
    expect(result.bounds).toEqual({ truncated: true, max_chars: 20_000 });
  });

  it("klippet resultat uten en strengverdi i `summary_no` er uendret: kun truncated og preview på hele grensen", async () => {
    for (const payload of [{ blob: "x".repeat(30_000) }, { summary_no: 42, blob: "x".repeat(30_000) }, { summary_no: null, blob: "x".repeat(30_000) }, ["x".repeat(30_000)]]) {
      const result = await runClip(payload);
      expect(result.output).toStrictEqual({ truncated: true, preview: JSON.stringify(payload).slice(0, 20_000) });
    }
  });

  it("en for lang `summary_no` klippes til egen grense (6000 tegn, merket avkortet), og preview får resten", async () => {
    const exact = (await runClip({ blob: "x".repeat(30_000), summary_no: "y".repeat(6000) })).output as { summary_no: string; preview: string };
    expect(exact.summary_no).toBe("y".repeat(6000));
    expect(exact.preview).toHaveLength(14_000);

    const payload = { blob: "x".repeat(30_000), summary_no: "y".repeat(10_000) };
    const output = (await runClip(payload)).output as { truncated: boolean; summary_no: string; preview: string };
    expect(output.truncated).toBe(true);
    expect(output.summary_no).toBe(`${"y".repeat(6000 - "…[avkortet]".length)}…[avkortet]`);
    expect(output.preview).toBe(JSON.stringify(payload).slice(0, 14_000));
    expect(output.summary_no.length + output.preview.length).toBe(20_000);
  });

  it("med en liten grense får oppsummeringen høyst halvparten, så begynnelsen av resultatet fortsatt står i preview", async () => {
    // Begynnelsen av preview bærer `personal_context`-merket som samtalemotoren leser av en klippet utdata.
    const payload = { personal_context: true, blob: "x".repeat(300), summary_no: "y".repeat(500) };
    const output = (await runClip(payload, 100)).output as { summary_no: string; preview: string };
    expect(output.summary_no).toHaveLength(50);
    expect(output.preview).toBe(JSON.stringify(payload).slice(0, 50));
    expect(output.preview.startsWith("{\"personal_context\":true")).toBe(true);
  });

  it("med en grense for liten til merket brukes kun preview, og ved alle grenser holder utdata seg innenfor taket", async () => {
    const payload = { blob: "x".repeat(300), summary_no: "y".repeat(500) };
    // Merket er 11 tegn: opp til 21 har oppsummeringen ikke plass (høyst halve taket), fra 22 får den plass.
    for (const max of [0, 1, 10, 21]) {
      const output = (await runClip(payload, max)).output;
      expect(output).toStrictEqual({ truncated: true, preview: JSON.stringify(payload).slice(0, max) });
    }
    for (const max of [22, 23, 40]) {
      const output = (await runClip(payload, max)).output as { summary_no: string; preview: string };
      expect(output.summary_no.endsWith("…[avkortet]")).toBe(true);
      expect(output.summary_no.length + output.preview.length).toBe(max);
    }
  });

  it("kuttet i `summary_no` deler aldri et surrogatpar (emoji ved grensen)", async () => {
    const cutAt = 6000 - "…[avkortet]".length;
    const text = `${"y".repeat(cutAt - 1)}😀${"z".repeat(100)}`;
    const output = (await runClip({ blob: "x".repeat(30_000), summary_no: text })).output as { summary_no: string };
    expect(output.summary_no).toBe(`${"y".repeat(cutAt - 1)}…[avkortet]`);
  });

  it("preview deler aldri et surrogatpar (tegn utenfor grunnplanet nøyaktig ved kuttgrensen), verken uten eller med `summary_no`", async () => {
    const loneSurrogate = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
    const prefix = "{\"blob\":\"".length;
    // Uten `summary_no`: kuttet på 100 faller midt i paret.
    const plain = { blob: `${"x".repeat(100 - prefix - 1)}😀${"x".repeat(200)}` };
    const first = (await runClip(plain, 100)).output as { preview: string };
    expect(first.preview).toBe(JSON.stringify(plain).slice(0, 99));
    expect(first.preview).not.toMatch(loneSurrogate);
    // Med `summary_no` (2 tegn): preview får 98, og paret står på grensen der.
    const withSummary = { blob: `${"x".repeat(98 - prefix - 1)}😀${"x".repeat(200)}`, summary_no: "ok" };
    const second = (await runClip(withSummary, 100)).output as { summary_no: string; preview: string };
    expect(second.summary_no).toBe("ok");
    expect(second.preview).toBe(JSON.stringify(withSummary).slice(0, 97));
    expect(second.preview).not.toMatch(loneSurrogate);
  });

  it("konstruktørens DEFAULT er 20_000 (parameteren utelatt helt) - samme grense som eksplisitt satt", async () => {
    const justUnderDefault = { blob: "x".repeat(19_900) };
    const executor = new MeshToolExecutor(fakeGatewayReturning(justUnderDefault), {}, undefined, [
      { def: { name: "default_tool__read", description: "x", input_schema: {} }, tool_id: "default_tool", action: "read" }
    ]);
    const result = await executor.execute(callRequest("default_tool__read"), ctx);
    expect(result.output).toEqual(justUnderDefault);
  });

  /**
   * Selve regresjonsbeviset for D-351 sitt funn: den EKTE
   * `listConnectorStatus()`-payloaden (hele `CONNECTOR_REGISTRY`, ikke en
   * håndlaget test-fiksjon) må overleve et fullt round-trip gjennom
   * `MeshToolExecutor` UTEN trunkering, akkurat slik `executive`-transporten
   * faktisk returnerer den for `get_connector_status` i produksjon.
   */
  it("REGRESJON: den EKTE connector-status-payloaden (hele CONNECTOR_REGISTRY) overlever UTEN trunkering", async () => {
    const connectorStatus = await listConnectorStatus({ hasSecret: async () => false, health: new Map() });
    expect(connectorStatus).toHaveLength(CONNECTOR_REGISTRY.length);
    const executor = new MeshToolExecutor(fakeGatewayReturning(connectorStatus), {}, undefined, [
      { def: { name: "executive__get_connector_status", description: "x", input_schema: {} }, tool_id: "executive", action: "get_connector_status" }
    ]);
    const result = await executor.execute(callRequest("executive__get_connector_status"), ctx);
    expect(result.success).toBe(true);
    // Ingen `truncated`-felt betyr HELE listen kom gjennom - ALLE 56+ connectorer, ikke et utvalg.
    expect((result.output as { truncated?: boolean }).truncated).toBeUndefined();
    expect(result.output).toEqual(connectorStatus);
  });
});
