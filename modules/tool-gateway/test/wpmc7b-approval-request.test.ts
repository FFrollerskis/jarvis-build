import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requestDigest, type JsonValue } from "@jarvis/contracts";
import { ToolGateway, type ClassDNotification, type ClassDNotifier, type ToolDefinition, type ToolTransport } from "@jarvis/tool-gateway";
import { ACTORS, PAYMENT, RECIPIENT, TENANT_B, makeWorld, paymentParams, type World } from "../../policy/test/support/mc7-harness.ts";

/**
 * WP-MC7b: `ToolResult` bærer `approval_request` videre KUN når Policy Gateway avslo fordi en v2-godkjenning mangler. Ellers er svaret nøyaktig `{ ok: false, reason }`, og transporten kalles aldri.
 */

class Counting implements ToolTransport {
  calls = 0;
  async invoke(): Promise<{ external_id?: string; data?: JsonValue }> {
    this.calls += 1;
    return { external_id: "ext-1", data: { ok: true } };
  }
}
class Notifier implements ClassDNotifier {
  sent: ClassDNotification[] = [];
  ready(): boolean { return true; }
  async notify(n: ClassDNotification): Promise<void> { this.sent.push(n); }
}
/** Ingen database: `deny()` forsøker en revisjonsskriving, og feilen er fanget og logget (en revisjonsfeil endrer aldri svaret). */
const noDb = { connect: async () => { throw new Error("ingen database i denne testen"); }, query: async () => { throw new Error("ingen database i denne testen"); } } as never;

function setup(world: World, mode: "off" | "enforce") {
  const transport = new Counting();
  const gateway = new ToolGateway(noDb, world.policyGateway(mode), { name: "t", get: async () => "x" }, undefined, undefined, { classDPipeline: { enforce: true, notifier: new Notifier() } });
  gateway.register({
    tool_id: "finance", action: PAYMENT.action, description: "test", input_schema: { safeParse: (v: unknown) => ({ success: true, data: v as Record<string, JsonValue> }) } as ToolDefinition["input_schema"],
    capability_class: "D", scopes: [], reversible: true, rollback_procedure: "rull tilbake manuelt", idempotent_external: true, timeout_ms: 5_000, rate_limit_per_minute: 600, credential_ref: "",
    output_trust: "internal", transport, preflight_action: "preflight", preflight_requires_target: true, postcondition_predicate: () => true
  } as unknown as ToolDefinition);
  const exec = (approval?: unknown) =>
    gateway.execute({
      identity: world.identity(ACTORS.bOwner), tool_id: "finance", action: PAYMENT.action, parameters: paymentParams(), idempotency_key: "k-mc7b-1",
      ...(approval !== undefined ? { approval } : {})
    });
  return { exec, transport };
}

describe("WP-MC7b: approval_request gjennom Tool Gateway", () => {
  let errors: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { errors = vi.spyOn(console, "error").mockImplementation(() => undefined); });
  afterEach(() => { errors.mockRestore(); });

  it("manglende godkjenning: avslaget bærer det som skal signeres, og ingenting kalles", async () => {
    const world = makeWorld();
    const { exec, transport } = setup(world, "enforce");
    expect(await exec()).toEqual({
      ok: false,
      reason: "approval_required",
      approval_request: expect.objectContaining({
        contract_version: 2,
        tool_id: "finance",
        action: PAYMENT.action,
        tenant_id: TENANT_B,
        person_id: ACTORS.bOwner.person,
        policy_version: 1,
        amount: 12_500,
        currency: "NOK",
        target: RECIPIENT,
        request_digest: requestDigest({ tool_id: "finance", action: PAYMENT.action, parameters: paymentParams(), tenant_id: TENANT_B, person_id: ACTORS.bOwner.person })
      })
    });
    expect(transport.calls).toBe(0);
  });

  it("ugyldig godkjenning og flagg AV: nøyaktig `{ ok, reason }` som før", async () => {
    const world = makeWorld();
    const wrong = world.sign(ACTORS.bFin, { tool_id: "finance", action: PAYMENT.action, parameters: paymentParams(999), requester: ACTORS.bOwner, policy_version: 1, amount: 999, currency: "NOK", target: RECIPIENT });
    expect(await setup(world, "enforce").exec(wrong)).toEqual({ ok: false, reason: "approval_invalid" });
    expect(await setup(makeWorld(), "off").exec()).toEqual({ ok: false, reason: "class_d_missing_approval" });
  });
});
