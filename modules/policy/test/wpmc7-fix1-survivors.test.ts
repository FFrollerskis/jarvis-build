import { describe, expect, it } from "vitest";
import { AUTHORITY_AUDIT_TYPES, OWNER_DEFAULT_POLICY, type IdentityContext, type JsonValue, type SignedApprovalV2, type ToolCall } from "@jarvis/contracts";
import { AuthorityV2Gate, RepeatDetector, type AuthorizationRequest, type PolicyGateway } from "../src/index.ts";
import { ACTORS, PAYMENT, RECIPIENT, TENANT_A, TENANT_B, derivePolicy, internalReason, makeWorld, paymentParams, policyRecord, type Actor, type World } from "./support/mc7-harness.ts";

/**
 * WP-MC7 fiks-runde 1 (A-F8, B-L6): ekte tester som dreper de overlevende mutantene fra de to reviewene som gjaldt gate, gjentatt-avslag-telleren, signal- og revisjonsfeltene og minnetakene (mutant-IDene står i hver test).
 * Hver test asserterer observerbar oppførsel (revisjonsrad, signal, utfall), ikke implementasjonen. (G17, G21, X03, X04, X21, Y01, Y02, Y07, Y10, Y13, Y14.)
 */

const tc = (tool_id: string, action: string, capability_class: "A" | "B" | "C" | "D", parameters: Record<string, JsonValue> = {}): ToolCall => ({ tool_id, action, capability_class, parameters });
const NOTE = tc("tasks", "create_note", "B");
const PAY = tc("finance", PAYMENT.action, "D", paymentParams());
const TRANSFER_TO_B = tc("finance", "transfer_between_entities", "D", { target_tenant_id: TENANT_B, memo: "x" });
const TRANSFER_TO_A = tc("finance", "transfer_between_entities", "D", { target_tenant_id: TENANT_A, memo: "x" });
/** En v2-godkjenning som feiler formen: nektes alltid i verifiseringen (`malformed_approval_v2`), uavhengig av fakta. */
const MALFORMED = { contract_version: 2, nonsense: true };

function req(world: World, actor: Actor, toolCall: ToolCall, approval?: unknown, over: Partial<AuthorizationRequest> = {}): AuthorizationRequest {
  return { identity: world.identity(actor), toolCall, ...(approval !== undefined ? { approval } : {}), ...over };
}

function v2For(world: World, approver: Actor, requester: Actor, toolCall: ToolCall, policyVersion: number): SignedApprovalV2 {
  const target = toolCall.action === "transfer_between_entities" ? (toolCall.parameters as Record<string, JsonValue>)["target_tenant_id"] : null;
  return world.sign(approver, { tool_id: toolCall.tool_id, action: toolCall.action, parameters: toolCall.parameters as Record<string, JsonValue>, requester, policy_version: policyVersion, amount: null, currency: null, target: typeof target === "string" ? target : null });
}

async function outcome(gateway: PolicyGateway, request: AuthorizationRequest): Promise<string> {
  const result = await gateway.authorize(request);
  return `${result.decision} ${internalReason(gateway, result)}`;
}

describe("G21: PC-1 `require_distinct_device` håndheves av gaten (pc1-flagget når verifikatoren)", () => {
  it("en gyldig v2-godkjenning UTEN andre-enhet-bevis nektes (second_device_required) på en kryss-enhet-handling når policyen krever det; uten kravet er den samme godkjenningen gyldig", async () => {
    const withRequirement = makeWorld();
    withRequirement.facts.setPolicy(policyRecord(derivePolicy(OWNER_DEFAULT_POLICY, (draft) => { draft.cross_entity.require_distinct_device = true; }), 1, TENANT_A));
    const gateway = withRequirement.policyGateway("enforce");
    const approval = v2For(withRequirement, ACTORS.aOwner, ACTORS.aOwner, TRANSFER_TO_B, 1);
    expect(await outcome(gateway, req(withRequirement, ACTORS.aOwner, TRANSFER_TO_B, approval))).toBe("DENY class_d_v2_second_device_required");
    expect(withRequirement.consumer.used.size).toBe(0);

    const without = makeWorld();
    without.facts.setPolicy(policyRecord(OWNER_DEFAULT_POLICY, 1, TENANT_A));
    const openGateway = without.policyGateway("enforce");
    const fine = v2For(without, ACTORS.aOwner, ACTORS.aOwner, TRANSFER_TO_B, 1);
    expect(await outcome(openGateway, req(without, ACTORS.aOwner, TRANSFER_TO_B, fine))).toBe("ALLOW class_d_v2_valid_signed_approval");
  });
});

describe("X03: observe-raden «ville nektet» er alltid en ALLOW-rad (observe endrer aldri en avgjørelse)", () => {
  it("revisoren (viewer_auditor) i den eksterne tenanten ville blitt nektet av v2 på klasse B: observe gir samme utfall som av, og raden er `authority.would_deny` med avgjørelse ALLOW", async () => {
    const world = makeWorld();
    const observe = world.policyGateway("observe");
    const off = makeWorld().policyGateway("off");
    const observed = await observe.authorize(req(world, ACTORS.bAud, NOTE));
    const reference = await off.authorize(req(makeWorld(), ACTORS.bAud, NOTE));
    expect(observed.decision).toBe(reference.decision);
    expect(observed.reason).toBe(reference.reason);
    const rows = world.audit.entries.filter((entry) => entry.type === AUTHORITY_AUDIT_TYPES.would_deny);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.decision).toBe("ALLOW");
    expect(rows[0]?.payload["mode"]).toBe("observe");
    // ingen rad i observe sier DENY (v2 avgjør ingenting i observe)
    expect(world.audit.entries.some((entry) => entry.decision === "DENY")).toBe(false);
  });
});

describe("X04: gjentatt-avslag-vinduet er eksklusivt i bakkant", () => {
  it("et treff nøyaktig window_ms tilbake er UTENFOR vinduet, ett ms innenfor er innenfor, og telleren nullstilles ved signalet", () => {
    const outside = new RepeatDetector({ threshold: 2, window_ms: 1_000 });
    expect(outside.hit("k", 0)).toBeNull();
    expect(outside.hit("k", 1_000)).toBeNull();
    const inside = new RepeatDetector({ threshold: 2, window_ms: 1_000 });
    expect(inside.hit("k", 0)).toBeNull();
    expect(inside.hit("k", 999)).toBe(2);
    expect(inside.hit("k", 1_000)).toBeNull();
  });
});

describe("X21: «godkjenning kreves» er trinn resolve, kontrakt none, uten beløp/mål/parametre", () => {
  it("en klasse D-betaling uten godkjenning gir ÉN authority.denied-rad med faste felt", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce");
    await gateway.authorize(req(world, ACTORS.bOwner, PAY));
    const rows = world.audit.entries.filter((entry) => entry.type === AUTHORITY_AUDIT_TYPES.denied);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload).toEqual({ mode: "enforce", stage: "resolve", class: "D", policy_version: 1, contract: "none", pc1: false, reasons: ["policy_approval_only"] });
    expect(rows[0]?.reason).toBe("authority_v2_policy_approval_only");
    expect(rows[0]?.decision).toBe("DENY");
    expect(JSON.stringify(rows[0])).not.toContain(RECIPIENT);
    // et avslag uten godkjenning er det normale første steget i flyten: ingen «mistenkelig»-signal og ingen teller
    expect(world.signals.signals).toEqual([]);
  });
});

describe("Y01, Y02, Y07, Y10: signal- og revisjonsfeltene bærer tid, person, enhet, sesjon og modus", () => {
  it("et avvist v2-forsøk gir signalet approval_denied med klokkas tid, personen og enheten, og revisjonsraden bærer sesjon, enhet, tenant, person og modusen enforce", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce");
    await gateway.authorize(req(world, ACTORS.aOwner, TRANSFER_TO_B, MALFORMED));
    const signal = world.signals.signals.find((entry) => entry.kind === "approval_denied");
    expect(signal).toMatchObject({ tenant_id: TENANT_A, at_ms: world.clock.now.getTime(), person_id: ACTORS.aOwner.person, device_id: ACTORS.aOwner.device, code: "malformed_approval_v2" });
    const audit = world.audit.entries.find((entry) => entry.type === AUTHORITY_AUDIT_TYPES.denied);
    expect(audit).toMatchObject({ session_id: `sess-${ACTORS.aOwner.person}`, device_id: ACTORS.aOwner.device, tenant_id: TENANT_A, person_id: ACTORS.aOwner.person });
    expect(audit?.payload).toMatchObject({ mode: "enforce", stage: "approval", contract: "v2", pc1: true });
    // klokka flytter seg: neste signal bærer den nye tiden (ikke en fast verdi)
    world.clock.now = new Date(world.clock.now.getTime() + 5_000);
    await gateway.authorize(req(world, ACTORS.aOwner, TRANSFER_TO_B, MALFORMED));
    const later = world.signals.signals.filter((entry) => entry.kind === "approval_denied");
    expect(later.map((entry) => entry.at_ms)).toEqual([world.clock.now.getTime() - 5_000, world.clock.now.getTime()]);
  });

  it("observe merker revisjonsraden med modusen observe (og enforce med enforce): modusen er gatens, aldri en fast verdi", async () => {
    const world = makeWorld();
    const observe = world.policyGateway("observe");
    await observe.authorize(req(world, ACTORS.bOwner, PAY));
    const enforceWorld = makeWorld();
    const enforce = enforceWorld.policyGateway("enforce");
    await enforce.authorize(req(enforceWorld, ACTORS.bOwner, PAY));
    expect(world.audit.entries.map((entry) => entry.payload["mode"])).toEqual(["observe"]);
    expect(enforceWorld.audit.entries.map((entry) => entry.payload["mode"])).toEqual(["enforce"]);
  });
});

describe("Y13, Y14: minnetakene", () => {
  it("telleren bak gjentatte avslag husker høyst 1024 nøkler (standardtaket), og gatens versjonsminne høyst 4096 tenants (eldste byttes ut)", async () => {
    const detector = new RepeatDetector({ threshold: 99, window_ms: 60_000 });
    for (let i = 0; i < 3_000; i += 1) detector.hit(`k${i}`, i);
    expect(detector.size()).toBeLessThanOrEqual(1_024);
    expect(detector.size()).toBeGreaterThan(1_000);

    const world = makeWorld();
    const gate = world.gate("enforce") as unknown as { noteVersion(identity: IdentityContext, version: number): Promise<void>; lastVersion: Map<string, number> };
    const identity = (tenant: string): IdentityContext => ({ ...world.identity(ACTORS.bOwner), tenant_id: tenant });
    for (let i = 0; i < 5_000; i += 1) await gate.noteVersion(identity(`t-${i}`), 1);
    expect(gate.lastVersion.size).toBeLessThanOrEqual(4_096);
    expect(gate.lastVersion.size).toBeGreaterThan(4_000);
    // den eldste er byttet ut, den nyeste finnes
    expect(gate.lastVersion.has("t-0")).toBe(false);
    expect(gate.lastVersion.has("t-4999")).toBe(true);
  });
});

describe("G17: gjentatte avslag telles per (tenant, enhet, person), aldri på tvers av tenants", () => {
  it("tre avslag i tenant A og to i tenant B for SAMME enhet og person gir IKKE class_d_denials_repeated (terskel 5), men fem i samme tenant gir det", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce");
    const inA = (): AuthorizationRequest => ({ identity: world.identity(ACTORS.aOwner), toolCall: TRANSFER_TO_B, approval: MALFORMED });
    // SAMME person og enhet (aOwner) opptrer i tenant B: kun tenanten skiller telleren
    const inB = (): AuthorizationRequest => ({ identity: world.identity(ACTORS.bOwner, { person_id: ACTORS.aOwner.person, device_id: ACTORS.aOwner.device }), toolCall: TRANSFER_TO_A, approval: MALFORMED });
    const repeated = (): number => world.signals.signals.filter((signal) => signal.kind === "class_d_denials_repeated").length;
    for (let i = 0; i < 3; i += 1) await gateway.authorize(inA());
    for (let i = 0; i < 2; i += 1) await gateway.authorize(inB());
    expect(world.signals.signals.filter((signal) => signal.kind === "approval_denied" && signal.tenant_id === TENANT_B)).toHaveLength(2);
    expect(repeated()).toBe(0);
    for (let i = 0; i < 2; i += 1) await gateway.authorize(inA());
    expect(repeated()).toBe(1);
    const signal = world.signals.signals.find((entry) => entry.kind === "class_d_denials_repeated");
    expect(signal).toMatchObject({ tenant_id: TENANT_A, count: 5, person_id: ACTORS.aOwner.person, device_id: ACTORS.aOwner.device });
  });

  it("kontroll: fem avslag i tenant B alene gir signalet i tenant B (telleren virker per tenant, ikke bare i A)", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce");
    for (let i = 0; i < 5; i += 1) await gateway.authorize({ identity: world.identity(ACTORS.bOwner), toolCall: TRANSFER_TO_A, approval: MALFORMED });
    expect(world.signals.signals.filter((signal) => signal.kind === "class_d_denials_repeated").map((signal) => signal.tenant_id)).toEqual([TENANT_B]);
  });
});

describe("gaten er en AuthorityV2Gate (testens oppsett er ekte)", () => {
  it("world.gate gir en AuthorityV2Gate i enforce; tellerne starter på 0", () => {
    const gate = makeWorld().gate("enforce");
    expect(gate).toBeInstanceOf(AuthorityV2Gate);
    expect(gate.stats()).toEqual({ audit_failures: 0, signal_failures: 0, fact_failures: 0 });
  });
});
