import { describe, expect, it } from "vitest";
import type { IdentityContext } from "@jarvis/contracts";
import { REVOKE_ALL_CONFIRM } from "@jarvis/owner-controls";
import type { ToolGateway, ToolResult } from "@jarvis/tool-gateway";
import { ExecutiveService } from "../src/service.ts";
import { ExecutiveTransport, executiveToolDefinitions } from "../src/transport.ts";

/**
 * WP-MC4a K6: `executive.revoke_all_devices` (gjennomslag til `owner_controls.revoke_all_devices`), uten database: flagg AV = verktøylisten er main sin; PÅ = ett klasse C-verktøy til med step-up og lav rate; gjennomslaget videresender
 * identiteten UENDRET og aldri et tenant-parameter (D-175).
 */
const identity: IdentityContext = { person_id: "p-owner", tenant_id: "t-home", memory_space_id: "business", session_id: "s1", device_id: "d1", channel: "web", auth_strength: "signed" };
const valid = { scope: "person", person_id: "p-owner", reason: "mistenkt", confirm: REVOKE_ALL_CONFIRM };

function fakeGateway(): { gateway: ToolGateway; calls: Array<{ identity: IdentityContext; tool_id: string; action: string; parameters: Record<string, unknown> }> } {
  const calls: Array<{ identity: IdentityContext; tool_id: string; action: string; parameters: Record<string, unknown> }> = [];
  const gateway = {
    execute: async (call: { identity: IdentityContext; tool_id: string; action: string; parameters: Record<string, unknown> }): Promise<ToolResult> => {
      calls.push(call);
      return { ok: true, data: { forwarded: true } } as unknown as ToolResult;
    }
  } as unknown as ToolGateway;
  return { gateway, calls };
}

describe("verktøylisten (flagg)", () => {
  const actions = (options: Parameters<typeof executiveToolDefinitions>[1]) => executiveToolDefinitions(new ExecutiveTransport(new ExecutiveService(fakeGateway().gateway)), options).map((d) => d.action);

  it("uten alternativet finnes ikke revoke_all_devices (listen er nøyaktig som før); med alternativet kommer den rett etter revoke_device", () => {
    const base = actions({});
    expect(base).not.toContain("revoke_all_devices");
    expect(actions(undefined)).toEqual(base);
    expect(actions({ deviceTrust: false })).toEqual(base);
    const on = actions({ deviceTrust: true });
    expect(on).toHaveLength(base.length + 1);
    expect(on.filter((a) => a !== "revoke_all_devices")).toEqual(base);
    expect(on.indexOf("revoke_all_devices")).toBe(on.indexOf("revoke_device") + 1);
  });

  it("definisjonen speiler revoke_device (klasse C, scope), men med step-up, lav rate og ikke reverserbar", () => {
    const defs = executiveToolDefinitions(new ExecutiveTransport(new ExecutiveService(fakeGateway().gateway)), { deviceTrust: true });
    const def = defs.find((d) => d.action === "revoke_all_devices");
    const ref = defs.find((d) => d.action === "revoke_device");
    expect(def).toMatchObject({ tool_id: "executive", capability_class: "C", scopes: ["executive.control"], reversible: false, step_up_required: true, rate_limit_per_minute: 5 });
    expect(def?.capability_class).toBe(ref?.capability_class);
    expect(def?.scopes).toEqual(ref?.scopes);
    expect(def?.description).toContain("identity.tenant_id");
    const schema = def?.input_schema;
    expect(schema?.safeParse(valid).success).toBe(true);
    for (const bad of [{ ...valid, confirm: "ja" }, { scope: "person", person_id: "p", reason: "x" }, { ...valid, tenant_id: "t-annen" }, { ...valid, scope: "alle" }]) expect(schema?.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
});

describe("gjennomslaget", () => {
  it("videresender identiteten UENDRET og kun omfang, person, begrunnelse og bekreftelse til owner_controls.revoke_all_devices (aldri et tenant-parameter)", async () => {
    const { gateway, calls } = fakeGateway();
    const transport = new ExecutiveTransport(new ExecutiveService(gateway));
    const out = await transport.invoke("revoke_all_devices", valid, "", { identity });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.identity).toBe(identity);
    expect(calls[0]).toMatchObject({ tool_id: "owner_controls", action: "revoke_all_devices", parameters: { scope: "person", person_id: "p-owner", reason: "mistenkt", confirm: REVOKE_ALL_CONFIRM } });
    expect(Object.keys(calls[0]?.parameters ?? {}).sort()).toEqual(["confirm", "person_id", "reason", "scope"]);
    expect(out.data).toBeDefined();
    await transport.invoke("revoke_all_devices", { scope: "tenant", reason: "alt", confirm: REVOKE_ALL_CONFIRM }, "", { identity });
    expect(Object.keys(calls[1]?.parameters ?? {}).sort()).toEqual(["confirm", "reason", "scope"]);
  });

  it("smuglede felt (tenant_id, actor) videresendes aldri, og manglende kontekst/parametre feiler før gatewayen", async () => {
    const { gateway, calls } = fakeGateway();
    const transport = new ExecutiveTransport(new ExecutiveService(gateway));
    await transport.invoke("revoke_all_devices", { ...valid, tenant_id: "t-annen", actor_person_id: "p-annen" }, "", { identity });
    expect(Object.keys(calls[0]?.parameters ?? {}).sort()).toEqual(["confirm", "person_id", "reason", "scope"]);
    await expect(transport.invoke("revoke_all_devices", valid, "")).rejects.toThrow();
    await expect(transport.invoke("revoke_all_devices", { ...valid, reason: undefined as never }, "", { identity })).rejects.toThrow("missing_parameter:reason");
    await expect(transport.invoke("revoke_all_devices", { ...valid, confirm: undefined as never }, "", { identity })).rejects.toThrow("missing_parameter:confirm");
    expect(calls).toHaveLength(1);
  });
});
