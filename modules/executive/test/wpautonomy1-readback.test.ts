import type { IdentityContext } from "@jarvis/contracts";
import type { ToolGateway, ToolResult } from "@jarvis/tool-gateway";
import { describe, expect, it } from "vitest";
import { ExecutiveService } from "../src/service.ts";

/**
 * WP-AUTONOMY1: tilbakelesingen etter en innvilgelse/gjenoppretting. Sier lesingen noe annet enn skrivingen (eller ingenting), meldes det aldri som utført.
 */
const identity: IdentityContext = { person_id: "p1", tenant_id: "t1", memory_space_id: "business", session_id: "s", device_id: "d", channel: "web", auth_strength: "signed" };
const row = { scope_key: "*", domain: "dom", tool_id: "telegram", action: "notify", enabled: true, parameters: { message: "m" }, max_acts_per_day: 10, expires_at: null };
const ok = (data: unknown): ToolResult => ({ ok: true, data: data as never, output_trust: "internal", deduplicated: false });

/** Falsk gateway: `lists` er svarene på hver `list_autonomy_policies` i rekkefølge (før, så etter); `written` er svaret på skrivekallet. */
function service(lists: ReadonlyArray<readonly unknown[]>, written: ToolResult): ExecutiveService {
  let listed = 0;
  const gateway = {
    execute: async (input: { action: string }): Promise<ToolResult> => (input.action === "list_autonomy_policies" ? ok(lists[Math.min(listed++, lists.length - 1)]) : written)
  } as unknown as ToolGateway;
  return new ExecutiveService(gateway, { autonomyGrantAudited: () => true });
}

describe("innvilgelse: tilbakelesingen må stemme med skrivingen", () => {
  const input = { domain: "dom", tool_id: "telegram", action: "notify", parameters: { message: "m" } };

  it("lik rad = utført (uten parametre i svaret)", async () => {
    const result = await service([[], [row]], ok(row)).setAutonomyBinding(identity, input);
    expect(result).toMatchObject({ ok: true, data: { domain: "dom", scope_key: "*", tool_id: "telegram", replaced: false } });
    expect(JSON.stringify((result as { data: unknown }).data)).not.toContain("parameters");
  });

  it("borte, endret parametre, avslått eller annet tak i lesingen = `autonomy_readback_mismatch`", async () => {
    for (const after of [[], [{ ...row, parameters: { message: "annen" } }], [{ ...row, enabled: false }], [{ ...row, max_acts_per_day: 11 }], [{ ...row, action: "other" }], [{ ...row, scope_key: "rule:x" }], [{ ...row, domain: "annet" }]]) {
      expect(await service([[], after], ok(row)).setAutonomyBinding(identity, input), JSON.stringify(after)).toEqual({ ok: false, reason: "autonomy_readback_mismatch" });
    }
  });

  it("uten før-bildet skrives ingenting, og et avslag fra skrivingen forplanter seg uendret", async () => {
    const denied: ToolResult = { ok: false, reason: "autonomy_grant_refused:delegated_identity" };
    const calls: string[] = [];
    const gateway = { execute: async (i: { action: string }) => { calls.push(i.action); return i.action === "list_autonomy_policies" ? { ok: false, reason: "tool_failed:x" } : denied; } } as unknown as ToolGateway;
    expect(await new ExecutiveService(gateway, { autonomyGrantAudited: () => true }).setAutonomyBinding(identity, input)).toEqual({ ok: false, reason: "before_image_unreadable:tool_failed:x" });
    expect(calls).toEqual(["list_autonomy_policies"]);
    expect(await service([[]], denied).setAutonomyBinding(identity, input)).toEqual(denied);
  });
});

describe("gjenoppretting: hvert skop som meldes gjenopprettet må finnes ved tilbakelesing", () => {
  it("alle skop finnes = utført; ett mangler eller ingen meldt = `autonomy_readback_mismatch`", async () => {
    const written = ok({ restored: true, scopes: ["*", "rule:incident:incident_active"] });
    const both = [row, { ...row, scope_key: "rule:incident:incident_active" }];
    expect(await service([both], written).restoreAutonomyBinding(identity, "dom")).toMatchObject({ ok: true, data: { restored: true, restored_scopes: ["*", "rule:incident:incident_active"] } });
    for (const [rows, result] of [[[row], written], [[], written], [both, ok({ restored: true, scopes: [] })]] as const) {
      expect(await service([rows], result).restoreAutonomyBinding(identity, "dom")).toEqual({ ok: false, reason: "autonomy_readback_mismatch" });
    }
  });
});
