import { describe, expect, it } from "vitest";
import { APPROVAL_MAX_TTL_MS, APPROVAL_V2_DEFAULT_TTL_MS, signApproval, type JsonValue, type ToolCall } from "@jarvis/contracts";
import type { AuthorizationRequest, PolicyGateway } from "../src/index.ts";
import { ACTORS, NOW, POLICIES, TENANT_A, derivePolicy, internalReason, makeWorld, policyRecord, type Actor, type World } from "./support/mc7-harness.ts";

/**
 * WP-MC7 fiks-runde 2 (dB-L3 a og L-1): SANNHETEN bak to CLI-advarsler om `max_ttl_ms`, målt mot den ekte Policy Gateway (CLI-advarslene selv testes i `apps/api/test/wpmc7-authority-policy-cli.test.ts`).
 *  (1) en v2-godkjenning signert med STANDARD levetid (`APPROVAL_V2_DEFAULT_TTL_MS`, 60 s) avslås med `ttl_exceeded` når policyens `max_ttl_ms` er kortere, og slipper gjennom ved nøyaktig grensen;
 *  (2) en v1-godkjenning bruker ALLTID det globale taket (`APPROVAL_MAX_TTL_MS`) og ser aldri policyens `max_ttl_ms`: derfor omgår den en kortere levetid når klasse D = legacy og contract_min = 1.
 */

const MANDATES = new Set<string>();
const UNLOCK: ToolCall = { tool_id: "home-assistant", action: "unlock_front_door", capability_class: "D", parameters: { door: "front" } };

const req = (world: World, actor: Actor, approval: unknown): AuthorizationRequest => ({ identity: world.identity(actor), toolCall: UNLOCK, approval });
async function outcome(gateway: PolicyGateway, request: AuthorizationRequest): Promise<string> {
  const result = await gateway.authorize(request);
  return `${result.decision} ${internalReason(gateway, result)}`;
}
const params = UNLOCK.parameters as Record<string, JsonValue>;

describe("1. v2: standard levetid mot policyens `max_ttl_ms` (L-1)", () => {
  const withTtl = (maxTtl: number) => {
    const world = makeWorld({ policyB: derivePolicy(POLICIES.external, (d) => { d.approval.max_ttl_ms = maxTtl; }) });
    return { world, gateway: world.policyGateway("enforce", { mandates: MANDATES }) };
  };
  const signedDefault = (world: World, over: Partial<Parameters<World["sign"]>[1]> = {}) =>
    world.sign(ACTORS.bOwner, { tool_id: UNLOCK.tool_id, action: UNLOCK.action, parameters: params, requester: ACTORS.bOwner, policy_version: 1, ...over });

  it("standardsignert (60 s) godkjenning: ALLOW når `max_ttl_ms` er nøyaktig standardlevetiden, `ttl_exceeded` ett millisekund under, og det samme for gulvet (1000 ms)", async () => {
    expect(APPROVAL_V2_DEFAULT_TTL_MS).toBe(60_000);
    const atLimit = withTtl(APPROVAL_V2_DEFAULT_TTL_MS);
    expect(await outcome(atLimit.gateway, req(atLimit.world, ACTORS.bOwner, signedDefault(atLimit.world)))).toBe("ALLOW class_d_v2_valid_signed_approval");
    for (const maxTtl of [APPROVAL_V2_DEFAULT_TTL_MS - 1, 30_000, 1_000]) {
      const { world, gateway } = withTtl(maxTtl);
      expect(await outcome(gateway, req(world, ACTORS.bOwner, signedDefault(world))), String(maxTtl)).toBe("DENY class_d_v2_ttl_exceeded");
      expect(world.consumer.used.size, String(maxTtl)).toBe(0);
    }
  });

  it("en godkjenning signert med en kortere levetid enn policyens tak er gyldig (advarselen sier at klienten må signere med høyst `max_ttl_ms`)", async () => {
    const { world, gateway } = withTtl(30_000);
    expect(await outcome(gateway, req(world, ACTORS.bOwner, signedDefault(world, { ttl_ms: 30_000 })))).toBe("ALLOW class_d_v2_valid_signed_approval");
    const over = withTtl(30_000);
    expect(await outcome(over.gateway, req(over.world, ACTORS.bOwner, signedDefault(over.world, { ttl_ms: 30_001 })))).toBe("DENY class_d_v2_ttl_exceeded");
  });
});

describe("2. v1: godkjenningen bruker det globale taket og ser aldri policyens `max_ttl_ms` (dB-L3 a)", () => {
  it("klasse D = legacy og contract_min = 1 med `max_ttl_ms` = 1000 ms: en v1-godkjenning med levetid `APPROVAL_MAX_TTL_MS` slipper gjennom, mens en v2-godkjenning (standard 60 s) avslås med `ttl_exceeded`; over det globale taket avslår også v1", async () => {
    const world = makeWorld();
    world.facts.setPolicy(policyRecord(derivePolicy(POLICIES.owner, (d) => { d.approval.max_ttl_ms = 1_000; }), 1, TENANT_A));
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    const v1 = (over: { ttl_ms: number; nonce: string }) =>
      signApproval(world.keyFor(ACTORS.aOwner).privateKey, {
        tool_id: UNLOCK.tool_id, action: UNLOCK.action, parameters: params, tenant_id: TENANT_A, person_id: ACTORS.aOps.person, approver_person_id: ACTORS.aOwner.person, approving_device_id: ACTORS.aOwner.device,
        nonce: over.nonce, issued_at: NOW.toISOString(), ttl_ms: over.ttl_ms
      });
    // v1 innenfor det globale taket: gyldig, uavhengig av policyens 1000 ms (ikke-suveren forespørrer, så en godkjenning kreves)
    expect(await outcome(gateway, req(world, ACTORS.aOps, v1({ ttl_ms: APPROVAL_MAX_TTL_MS, nonce: "nonce-v1-ttl-aaaaaaaa" })))).toBe("ALLOW class_d_valid_signed_approval");
    // v1 over det globale taket: avslått av v1-verifikatoren selv
    expect((await outcome(gateway, req(world, ACTORS.aOps, v1({ ttl_ms: APPROVAL_MAX_TTL_MS + 1, nonce: "nonce-v1-ttl-bbbbbbbb" })))).startsWith("DENY class_d_")).toBe(true);
    // v2 med standard levetid under samme policy: policyens tak gjelder
    const v2 = world.sign(ACTORS.aOwner, { tool_id: UNLOCK.tool_id, action: UNLOCK.action, parameters: params, requester: ACTORS.aOps, policy_version: 1 });
    expect(await outcome(gateway, req(world, ACTORS.aOps, v2))).toBe("DENY class_d_v2_ttl_exceeded");
  });
});
