import { describe, expect, it } from "vitest";
import { OWNER_DEFAULT_POLICY, type JsonValue, type ToolCall } from "@jarvis/contracts";
import { type AuthorizationRequest, type PolicyGateway } from "../src/index.ts";
import { ACTORS, TENANT_B, derivePolicy, internalReason, makeWorld, policyRecord, type Actor, type World } from "./support/mc7-harness.ts";

/**
 * WP-MC7 fiks-runde 1 (B-M3): en v2-godkjenning for PC-1 på klasse A/B/C er et EKSTRA krav, ikke en erstatning for klassereglene. Klassereglene (aktiv autentisering for B, mandat eller policyens rollegrant for C) vurderes FØRST (en godkjenning brennes aldri av en handling klassen
 * likevel nekter), og deretter kreves den verifiserte og forbrukte v2-godkjenningen. Klasse D er uendret (godkjenningen ER autorisasjonen). `off` og `observe` er uberørt.
 * Reviewer B sine B1/B2 snudd: enforce + en GYLDIG v2-godkjenning på en passiv/ikke-suveren klasse B-handling eller en klasse C-handling uten mandat nektes som i `off`.
 */

const tc = (tool_id: string, action: string, capability_class: "A" | "B" | "C" | "D", parameters: Record<string, JsonValue>): ToolCall => ({ tool_id, action, capability_class, parameters });
const PARAMS = { target_tenant_id: TENANT_B };
const COPY_B = tc("memory", "copy_to_tenant", "B", PARAMS);
const MOVE_C = tc("memory", "move_to_tenant", "C", PARAMS);
const EXPORT_A = tc("data", "export_to_tenant", "A", PARAMS);
const TRANSFER_D = tc("finance", "transfer_between_entities", "D", PARAMS);

/** En gyldig v2-godkjenning (eieren i tenant A godkjenner for `requester`, under den implisitte policyversjonen 0, med mål-tenanten). */
const approvalFor = (world: World, toolCall: ToolCall, requester: Actor) =>
  world.sign(ACTORS.aOwner, { tool_id: toolCall.tool_id, action: toolCall.action, parameters: toolCall.parameters as Record<string, JsonValue>, requester, policy_version: 0, target: TENANT_B });

const ask = (world: World, actor: Actor, toolCall: ToolCall, approval?: unknown, over: Partial<AuthorizationRequest> = {}, identity: Parameters<World["identity"]>[1] = {}): AuthorizationRequest =>
  ({ identity: world.identity(actor, identity), toolCall, ...(approval !== undefined ? { approval } : {}), ...over });

async function result(gateway: PolicyGateway, request: AuthorizationRequest): Promise<string> {
  const r = await gateway.authorize(request);
  return `${r.decision} ${internalReason(gateway, r)}`;
}

describe("1. klasse B: aktiv autentisering gjelder også med en gyldig v2-godkjenning (B1 snudd)", () => {
  it("passiv økt + ikke-suveren: off og enforce nekter likt (`class_b_requires_active_auth`) med OG uten godkjenning, og godkjenningen brennes IKKE", async () => {
    const world = makeWorld();
    const off = world.policyGateway("off");
    const enforce = world.policyGateway("enforce");
    const approval = approvalFor(world, COPY_B, ACTORS.aFin);
    expect(await result(off, ask(world, ACTORS.aFin, COPY_B, undefined, {}, { auth_strength: "passive" }))).toBe("DENY class_b_requires_active_auth");
    expect(await result(enforce, ask(world, ACTORS.aFin, COPY_B, approval, {}, { auth_strength: "passive" }))).toBe("DENY class_b_requires_active_auth");
    // klassereglene avgjør FØRST: uten godkjenning er årsaken også klasseregelen (ikke «godkjenning kreves»)
    expect(await result(enforce, ask(world, ACTORS.aFin, COPY_B, undefined, {}, { auth_strength: "passive" }))).toBe("DENY class_b_requires_active_auth");
    expect(world.consumer.used.size).toBe(0);
    expect(world.audit.entries).toHaveLength(0);
    // godkjenningen er fortsatt gyldig og ubrukt: med en AKTIV økt virker den
    expect(await result(enforce, ask(world, ACTORS.aFin, COPY_B, approval))).toBe("ALLOW class_d_v2_valid_signed_approval");
    expect(world.consumer.used.has(approval.nonce)).toBe(true);
  });

  it("aktiv økt: uten godkjenning kreves den (`authority_v2_pc1_cross_entity`, `approval_required` utad); med en gyldig godkjenning er det ALLOW én gang; replay nektes", async () => {
    const world = makeWorld();
    const enforce = world.policyGateway("enforce");
    const missing = await enforce.authorize(ask(world, ACTORS.aFin, COPY_B));
    expect(missing).toMatchObject({ decision: "DENY", reason: "approval_required" });
    expect(internalReason(enforce, missing)).toBe("authority_v2_pc1_cross_entity");
    const approval = approvalFor(world, COPY_B, ACTORS.aFin);
    expect(await result(enforce, ask(world, ACTORS.aFin, COPY_B, approval))).toBe("ALLOW class_d_v2_valid_signed_approval");
    expect(await result(enforce, ask(world, ACTORS.aFin, COPY_B, approval))).toBe("DENY class_d_v2_nonce_already_used");
    expect(world.consumer.used.size).toBe(1);
  });

  it("den suverene eieren: klasse B tillates også med en passiv økt, så godkjenningen er det eneste ekstra kravet; uten den er det `approval_required`", async () => {
    const world = makeWorld();
    const enforce = world.policyGateway("enforce");
    const approval = approvalFor(world, COPY_B, ACTORS.aOwner);
    expect(await result(enforce, ask(world, ACTORS.aOwner, COPY_B, undefined, {}, { auth_strength: "passive" }))).toBe("DENY authority_v2_pc1_cross_entity");
    expect(await result(enforce, ask(world, ACTORS.aOwner, COPY_B, approval, {}, { auth_strength: "passive" }))).toBe("ALLOW class_d_v2_valid_signed_approval");
  });

  it("ugyldig godkjenning på en klasse B-handling klassen tillater: avslaget er godkjenningens (verifikatoren), og ingenting forbrukes", async () => {
    const world = makeWorld();
    const enforce = world.policyGateway("enforce");
    const valid = approvalFor(world, COPY_B, ACTORS.aFin);
    const forged = world.sign(ACTORS.aOwner, { tool_id: COPY_B.tool_id, action: COPY_B.action, parameters: PARAMS, requester: ACTORS.aFin, policy_version: 0, target: TENANT_B, signWith: world.keyFor(ACTORS.bOwner).privateKey });
    expect(await result(enforce, ask(world, ACTORS.aFin, COPY_B, forged))).toBe("DENY class_d_v2_invalid_signature");
    expect(world.consumer.used.size).toBe(0);
    expect(await result(enforce, ask(world, ACTORS.aFin, COPY_B, valid))).toBe("ALLOW class_d_v2_valid_signed_approval");
  });
});

describe("2. klasse C: mandat (eller policyens rollegrant) gjelder også med en gyldig v2-godkjenning (B2 snudd)", () => {
  it("uten mandat (ikke-suveren): off og enforce nekter likt (`class_c_no_mandate`) med en gyldig godkjenning, og den brennes IKKE; med mandat er det ALLOW", async () => {
    const world = makeWorld();
    const approval = approvalFor(world, MOVE_C, ACTORS.aFin);
    const off = world.policyGateway("off");
    expect(await result(off, ask(world, ACTORS.aFin, MOVE_C))).toBe("DENY class_c_no_mandate");
    const enforce = world.policyGateway("enforce");
    expect(await result(enforce, ask(world, ACTORS.aFin, MOVE_C, approval))).toBe("DENY class_c_no_mandate");
    expect(await result(enforce, ask(world, ACTORS.aFin, MOVE_C))).toBe("DENY class_c_no_mandate");
    expect(world.consumer.used.size).toBe(0);
    const withMandate = world.policyGateway("enforce", { mandates: new Set(["memory:move_to_tenant"]) });
    expect(await result(withMandate, ask(world, ACTORS.aFin, MOVE_C))).toBe("DENY authority_v2_pc1_cross_entity");
    expect(await result(withMandate, ask(world, ACTORS.aFin, MOVE_C, approval))).toBe("ALLOW class_d_v2_valid_signed_approval");
  });

  it("den suverene eieren trenger ikke mandat; godkjenningen er det eneste ekstra kravet", async () => {
    const world = makeWorld();
    const enforce = world.policyGateway("enforce");
    expect(await result(enforce, ask(world, ACTORS.aOwner, MOVE_C))).toBe("DENY authority_v2_pc1_cross_entity");
    expect(await result(enforce, ask(world, ACTORS.aOwner, MOVE_C, approvalFor(world, MOVE_C, ACTORS.aOwner)))).toBe("ALLOW class_d_v2_valid_signed_approval");
  });

  it("policyens rollegrant (`classes.C.authority = roles`) følger med et PC-1-krav: rolleinnehaveren trenger ikke mandat og får ALLOW med godkjenningen; en rolle uten grant nektes (`class_c_no_mandate`) uten å brenne den", async () => {
    const world = makeWorld();
    world.facts.setPolicy(policyRecord(derivePolicy(OWNER_DEFAULT_POLICY, (p) => { p.classes.C = { authority: "roles", roles: ["finance"], min_auth_strength: "active" }; }), 1, "tenant-a"));
    const enforce = world.policyGateway("enforce");
    // aFin (finance) har rollegranten; policyversjonen er nå 1
    const finApproval = world.sign(ACTORS.aOwner, { tool_id: MOVE_C.tool_id, action: MOVE_C.action, parameters: PARAMS, requester: ACTORS.aFin, policy_version: 1, target: TENANT_B });
    expect(await result(enforce, ask(world, ACTORS.aFin, MOVE_C))).toBe("DENY authority_v2_pc1_cross_entity");
    expect(await result(enforce, ask(world, ACTORS.aFin, MOVE_C, finApproval))).toBe("ALLOW class_d_v2_valid_signed_approval");
    // aOps (system) har ikke rollen: resolveren nekter (`role_not_permitted`) FØR godkjenningen vurderes
    const opsApproval = world.sign(ACTORS.aOwner, { tool_id: MOVE_C.tool_id, action: MOVE_C.action, parameters: PARAMS, requester: ACTORS.aOps, policy_version: 1, target: TENANT_B });
    expect(await result(enforce, ask(world, ACTORS.aOps, MOVE_C, opsApproval))).toBe("DENY authority_v2_role_not_permitted");
    expect(world.consumer.used.size).toBe(1);
  });
});

describe("3. klasse A: lesing, men PC-1 krever fortsatt godkjenningen (som før)", () => {
  it("en PC-1-handling registrert som klasse A krever godkjenningen; med den er det ALLOW", async () => {
    const world = makeWorld();
    const enforce = world.policyGateway("enforce");
    expect(await result(enforce, ask(world, ACTORS.aFin, EXPORT_A))).toBe("DENY authority_v2_pc1_cross_entity");
    expect(await result(enforce, ask(world, ACTORS.aFin, EXPORT_A, approvalFor(world, EXPORT_A, ACTORS.aFin)))).toBe("ALLOW class_d_v2_valid_signed_approval");
    // revisoren (kun lese): klasse A har ingen klasseregler, men PC-1 krever godkjenningen også for en leser
    expect(await result(enforce, ask(world, ACTORS.aAud, EXPORT_A))).toBe("DENY authority_v2_pc1_cross_entity");
  });
});

describe("4. utsatt forbruk (deferNonceConsumption): kun en handling klassene tillater får en `commit`, og kun commit() brenner engangs-ID-en", () => {
  it("klasse B: nektet av klassen = ingen commit og ingenting forbrukt; tillatt = ALLOW med commit, og commit() forbruker én gang", async () => {
    const world = makeWorld();
    const enforce = world.policyGateway("enforce");
    const approval = approvalFor(world, COPY_B, ACTORS.aFin);
    const denied = await enforce.authorize(ask(world, ACTORS.aFin, COPY_B, approval, { deferNonceConsumption: true }, { auth_strength: "passive" }));
    expect(denied).toMatchObject({ decision: "DENY", reason: "class_b_requires_active_auth" });
    expect(denied.commit).toBeUndefined();
    expect(world.consumer.used.size).toBe(0);
    const allowed = await enforce.authorize(ask(world, ACTORS.aFin, COPY_B, approval, { deferNonceConsumption: true }));
    expect(allowed).toMatchObject({ decision: "ALLOW", reason: "class_d_v2_valid_signed_approval_pending_commit" });
    expect(world.consumer.used.size).toBe(0);
    expect(await allowed.commit?.()).toEqual({ ok: true });
    expect(world.consumer.used.has(approval.nonce)).toBe(true);
  });
});

describe("5. uendret: klasse D (godkjenningen ER autorisasjonen), og off/observe", () => {
  it("klasse D PC-1: en gyldig godkjenning gir ALLOW uavhengig av økten (ingen klasseregel for D utover godkjenningen); den suverene eieren trenger den også", async () => {
    const world = makeWorld();
    const enforce = world.policyGateway("enforce");
    expect(await result(enforce, ask(world, ACTORS.aFin, TRANSFER_D))).toBe("DENY authority_v2_pc1_cross_entity");
    expect(await result(enforce, ask(world, ACTORS.aFin, TRANSFER_D, approvalFor(world, TRANSFER_D, ACTORS.aFin), {}, { auth_strength: "passive" }))).toBe("ALLOW class_d_v2_valid_signed_approval");
    expect(await result(enforce, ask(world, ACTORS.aOwner, TRANSFER_D))).toBe("DENY authority_v2_pc1_cross_entity");
  });

  it("off og observe: passiv/ikke-suveren klasse B og klasse C uten mandat nektes av klassereglene som alltid, også med en framlagt v2-godkjenning (observe håndhever ingen v2-sti)", async () => {
    for (const mode of ["off", "observe"] as const) {
      const world = makeWorld();
      const gateway = world.policyGateway(mode);
      const b = await gateway.authorize(ask(world, ACTORS.aFin, COPY_B, approvalFor(world, COPY_B, ACTORS.aFin), {}, { auth_strength: "passive" }));
      expect(`${b.decision} ${b.reason}`, mode).toBe("DENY class_b_requires_active_auth");
      const c = await gateway.authorize(ask(world, ACTORS.aFin, MOVE_C, approvalFor(world, MOVE_C, ACTORS.aFin)));
      expect(`${c.decision} ${c.reason}`, mode).toBe("DENY class_c_no_mandate");
      expect(world.consumer.used.size, mode).toBe(0);
    }
  });
});
