import { describe, expect, it } from "vitest";
import {
  AUTHORITY_AUDIT_TYPES,
  AUTHORITY_CLIENT_REASONS,
  AuthoritySignalSchema,
  signApproval,
  type IdentityContext,
  type JsonValue,
  type SignedApprovalV2,
  type ToolCall
} from "@jarvis/contracts";
import { InMemoryNonceStore, RepeatDetector, clientSafeStoredReason, type AuthorizationRequest, type PolicyGateway } from "../src/index.ts";
import { ACTORS, PAYMENT, POLICIES, POLICY_B_NEXT, RECIPIENT, TENANT_A, TENANT_B, derivePolicy, internalReason, makeWorld, paymentParams, policyRecord, type Actor, type World } from "./support/mc7-harness.ts";

/**
 * WP-MC7 K6/K10: gate + Policy Gateway-inngangen. Blokkene: (1) `off` er et strukturelt no-op, (2) `observe` endrer ALDRI en avgjørelse (differensial mot `off` over en stor matrise og mot en uavhengig legacy-orakel), (3) `enforce`: resolver-utfall
 * gjennom hele Policy Gateway, (4) v2-godkjenningsstien (verifiser -> forbruk, utsatt forbruk, replay, nedgradering, binding), (5) TOCTOU: tilstanden endres MELLOM verifisering og forbruk, (6) revisjon/signaler/robusthet.
 * To tenants (A = eierens, B = ekstern) og flere personer pr tenant overalt.
 */

const MANDATES = new Set(["github:create_pr"]);
const tc = (tool_id: string, action: string, capability_class: "A" | "B" | "C" | "D", parameters: Record<string, JsonValue> = {}): ToolCall => ({ tool_id, action, capability_class, parameters });
const READ = tc("calendar", "read_events", "A");
const NOTE = tc("tasks", "create_note", "B");
const MAIL = tc("gmail", "send_email", "C");
const PR = tc("github", "create_pr", "C");
const UNLOCK = tc("home-assistant", "unlock_front_door", "D", { door: "front" });
const PAY = tc("finance", PAYMENT.action, "D", paymentParams());
const TRANSFER_TO_B = tc("finance", "transfer_between_entities", "D", { target_tenant_id: TENANT_B, memo: "x" });

const STRANGER: Actor = { key: "stranger", tenant: TENANT_A, person: "person-a-stranger", device: "dev-a-stranger", roles: [] };

function req(world: World, actor: Actor, toolCall: ToolCall, approval?: unknown, over: Partial<AuthorizationRequest> = {}): AuthorizationRequest {
  return { identity: world.identity(actor), toolCall, ...(approval !== undefined ? { approval } : {}), ...over };
}

/** Et v2-godkjenning for (godkjenner, forespørrer, kall) under policyversjonen. */
function v2For(world: World, approver: Actor, requester: Actor, toolCall: ToolCall, policyVersion: number, over: Partial<Parameters<World["sign"]>[1]> = {}): SignedApprovalV2 {
  const binding = toolCall.tool_id === "finance" && toolCall.action === PAYMENT.action
    ? { amount: Number((toolCall.parameters as Record<string, JsonValue>)["expected_amount_ore"]), currency: "NOK", target: RECIPIENT }
    : toolCall.action === "transfer_between_entities" ? { amount: null, currency: null, target: TENANT_B } : { amount: null, currency: null, target: null };
  return world.sign(approver, { tool_id: toolCall.tool_id, action: toolCall.action, parameters: toolCall.parameters as Record<string, JsonValue>, requester, policy_version: policyVersion, ...binding, ...over });
}

/** `DECISION <full intern årsak>`: den interne årsaken står i policy-journalen (utad er et v2-avslag en av de fem grove kodene fra fiks-runde 1 / B-M1; grensen låses i `wpmc7-fix1-boundary.test.ts`). */
async function outcome(gateway: PolicyGateway, request: AuthorizationRequest): Promise<string> {
  const result = await gateway.authorize(request);
  return `${result.decision} ${internalReason(gateway, result)}`;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// 1. off
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("1. off: ingen gate, ingen lesing, ingen revisjon", () => {
  it("uten gate leser authorize() verken policy, roller eller godkjennerregister, og skriver ingen authority-revisjon, uansett forespørsel", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("off", { mandates: MANDATES });
    for (const actor of [ACTORS.aOwner, ACTORS.aOps, ACTORS.aAud, ACTORS.bOwner, ACTORS.bFin, STRANGER]) {
      for (const call of [READ, NOTE, MAIL, PR, UNLOCK, PAY, TRANSFER_TO_B]) await gateway.authorize(req(world, actor, call));
    }
    expect(world.facts.loads).toBe(0);
    expect(world.registry.lookups).toBe(0);
    expect(world.audit.entries).toHaveLength(0);
    expect(world.signals.signals).toHaveLength(0);
    expect(world.consumer.used.size).toBe(0);
  });

  it("v2-godkjenninger og digestExcludeParameters ignoreres uten gate (legacy-stien avviser en v2-gjenstand som `malformed`)", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("off", { mandates: MANDATES });
    const approval = v2For(world, ACTORS.bOwner, ACTORS.bOwner, UNLOCK, 1);
    const result = await outcome(gateway, req(world, ACTORS.bOwner, UNLOCK, approval, { digestExcludeParameters: ["door"] }));
    expect(result).toBe("DENY class_d_malformed_approval");
    expect(world.consumer.used.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// 2. observe: ALDRI en atferdsendring (differensial mot off)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const IDENTITIES: Array<{ name: string; actor: Actor; over?: Partial<IdentityContext> }> = [
  { name: "suveren eier (A)", actor: ACTORS.aOwner },
  { name: "eier med delegasjon (A, scoped)", actor: ACTORS.aOwner, over: { delegation_id: "deleg-1" } },
  { name: "system (A)", actor: ACTORS.aOps },
  { name: "revisor (A)", actor: ACTORS.aAud },
  { name: "fremmed person (A)", actor: STRANGER },
  { name: "eier (B, ekstern)", actor: ACTORS.bOwner },
  { name: "økonomi (B, ekstern)", actor: ACTORS.bFin },
  { name: "revisor (B)", actor: ACTORS.bAud }
];
const CALLS: Array<{ name: string; call: ToolCall }> = [
  { name: "A les", call: READ }, { name: "B notat", call: NOTE }, { name: "C uten mandat", call: MAIL }, { name: "C med mandat", call: PR },
  { name: "D lås opp", call: UNLOCK }, { name: "D betaling", call: PAY }, { name: "D kryss-enhet", call: TRANSFER_TO_B },
  { name: "B kryss-enhet (ikke listet)", call: tc("notes", "share", "B", { target_tenant_id: TENANT_B }) }
];
const STRENGTHS = ["passive", "active", "signed"] as const;

/** Legacy-orakel (main-semantikken, skrevet uavhengig): kun for forespørsler UTEN godkjenning eller med en søppel-godkjenning. */
function legacy(sovereign: boolean, call: ToolCall, strength: string, approval: "none" | "garbage"): string {
  if (call.capability_class === "A") return "ALLOW class_a_read";
  if (call.capability_class === "B") return strength === "passive" && !sovereign ? "DENY class_b_requires_active_auth" : "ALLOW class_b_reversible_internal";
  if (call.capability_class === "C") {
    if (sovereign) return "ALLOW class_c_sovereign_authority";
    return MANDATES.has(`${call.tool_id}:${call.action}`) ? "ALLOW class_c_within_mandate" : "DENY class_c_no_mandate";
  }
  if (sovereign && approval === "none") return "ALLOW class_d_sovereign_authority";
  return approval === "none" ? "DENY class_d_missing_approval" : "DENY class_d_malformed_approval";
}

describe("2. observe endrer aldri en avgjørelse", () => {
  it("over hele matrisen (identiteter x kall x styrke x godkjenning) er observe IDENTISK med off, og off er identisk med legacy-oraklet", async () => {
    const world = makeWorld();
    const off = world.policyGateway("off", { mandates: MANDATES, gateway: { nonces: new InMemoryNonceStore() } });
    const observe = world.policyGateway("observe", { mandates: MANDATES, gateway: { nonces: new InMemoryNonceStore() } });
    let rows = 0;
    let wouldEntries = 0;
    for (const identity of IDENTITIES) {
      const sovereign = identity.actor.key === "aOwner" && identity.over?.delegation_id === undefined;
      for (const { call } of CALLS) {
        for (const strength of STRENGTHS) {
          for (const approvalKind of ["none", "garbage"] as const) {
            const request: AuthorizationRequest = {
              identity: world.identity(identity.actor, { auth_strength: strength, ...identity.over }),
              toolCall: call,
              ...(approvalKind === "garbage" ? { approval: { nonsense: true } } : {})
            };
            const before = world.audit.entries.length;
            const a = await outcome(off, request);
            const b = await outcome(observe, request);
            expect(b, `${identity.name} ${call.tool_id}.${call.action} ${strength} ${approvalKind}`).toBe(a);
            // off = legacy-orakelet (kun der legacy ikke kjenner PC-1/viewer-regler: orakelet er main-semantikken)
            expect(a, `legacy ${identity.name} ${call.tool_id}.${call.action} ${strength} ${approvalKind}`).toBe(legacy(sovereign, call, strength, approvalKind));
            wouldEntries += world.audit.entries.length - before;
            rows += 1;
          }
        }
      }
    }
    expect(rows).toBe(IDENTITIES.length * CALLS.length * STRENGTHS.length * 2);
    // observe SER innvendinger (ellers hadde matrisen vært meningsløs), men endrer ingenting
    expect(wouldEntries).toBeGreaterThan(50);
    const types = new Set(world.audit.entries.map((entry) => entry.type));
    expect([...types].every((type) => type === AUTHORITY_AUDIT_TYPES.would_deny || type === AUTHORITY_AUDIT_TYPES.would_require_approval)).toBe(true);
    expect(types.has(AUTHORITY_AUDIT_TYPES.would_deny)).toBe(true);
    expect(types.has(AUTHORITY_AUDIT_TYPES.would_require_approval)).toBe(true);
  });

  it("policy-journalen (auditLog) er identisk mellom off og observe: samme rekkefølge, avgjørelse, årsak og klasse", async () => {
    const world = makeWorld();
    const off = world.policyGateway("off", { mandates: MANDATES, gateway: { nonces: new InMemoryNonceStore() } });
    const observe = world.policyGateway("observe", { mandates: MANDATES, gateway: { nonces: new InMemoryNonceStore() } });
    for (const identity of IDENTITIES) {
      for (const { call } of CALLS) {
        const request: AuthorizationRequest = { identity: world.identity(identity.actor, identity.over), toolCall: call };
        await off.authorize(request);
        await observe.authorize(request);
      }
    }
    const shape = (gateway: PolicyGateway) => gateway.auditLog.map((e) => ({ decision: e.decision, reason: e.reason, person: e.person_id, tenant: e.tenant_id, cls: e.capability_class, tool: e.tool_id, action: e.action }));
    expect(shape(observe)).toEqual(shape(off));
    expect(off.auditLog.length).toBe(IDENTITIES.length * CALLS.length);
  });

  it("observe: klasse C-rollegrant og approval_only gir IKKE en endring (legacy gjelder), kun en revisjonsrad", async () => {
    const world = makeWorld();
    const observe = world.policyGateway("observe", { mandates: MANDATES });
    // policyen ville gitt eieren i B klasse C-autoritet; legacy nekter fortsatt (ingen mandat)
    expect(await outcome(observe, req(world, ACTORS.bOwner, MAIL))).toBe("DENY class_c_no_mandate");
    // policyen ville krevd en v2-godkjenning; legacy (v1) nekter uten godkjenning
    expect(await outcome(observe, req(world, ACTORS.bOwner, UNLOCK))).toBe("DENY class_d_missing_approval");
    expect(world.audit.entries.filter((e) => e.type === AUTHORITY_AUDIT_TYPES.would_require_approval)).toHaveLength(1);
    expect(world.audit.entries.every((e) => e.decision === "ALLOW")).toBe(true);
  });

  it("observe: en v2-godkjenning som legacy ikke kjenner er fortsatt `malformed` (observe håndhever ikke v2-stien) og forbruker ingenting", async () => {
    const world = makeWorld();
    const observe = world.policyGateway("observe", { mandates: MANDATES });
    const approval = v2For(world, ACTORS.bOwner, ACTORS.bOwner, UNLOCK, 1);
    expect(await outcome(observe, req(world, ACTORS.bOwner, UNLOCK, approval))).toBe("DENY class_d_malformed_approval");
    expect(world.consumer.used.size).toBe(0);
    expect(world.registry.lookups).toBe(0);
  });

  it("observe på klasse A laster ikke fakta (lesing leser aldri policyen), men PC-1 på en klasse A-handling gjør det", async () => {
    const world = makeWorld();
    const observe = world.policyGateway("observe", { mandates: MANDATES });
    await observe.authorize(req(world, ACTORS.bOwner, READ));
    expect(world.facts.loads).toBe(0);
    await observe.authorize(req(world, ACTORS.bOwner, tc("memory", "copy_to_tenant", "A", { target_tenant_id: TENANT_A })));
    expect(world.facts.loads).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// 3. enforce: resolver-utfall gjennom hele Policy Gateway
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("3. enforce: eierens tenant (A, ingen policyrad = implisitt versjon 0)", () => {
  it("suveren eier: autonom klasse A-D uendret (D-41), også en betaling uten godkjenning", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    expect(await outcome(gateway, req(world, ACTORS.aOwner, READ))).toBe("ALLOW class_a_read");
    expect(await outcome(gateway, req(world, ACTORS.aOwner, NOTE))).toBe("ALLOW class_b_reversible_internal");
    expect(await outcome(gateway, req(world, ACTORS.aOwner, MAIL))).toBe("ALLOW class_c_sovereign_authority");
    expect(await outcome(gateway, req(world, ACTORS.aOwner, UNLOCK))).toBe("ALLOW class_d_sovereign_authority");
    expect(await outcome(gateway, req(world, ACTORS.aOwner, PAY))).toBe("ALLOW class_d_sovereign_authority");
    expect(world.audit.entries).toHaveLength(0);
  });

  it("system-rollen (A) følger legacy (scoped): notat ja, e-post uten mandat nei, mandat ja, lås opp uten godkjenning nei", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    expect(await outcome(gateway, req(world, ACTORS.aOps, NOTE))).toBe("ALLOW class_b_reversible_internal");
    expect(await outcome(gateway, req(world, ACTORS.aOps, MAIL))).toBe("DENY class_c_no_mandate");
    expect(await outcome(gateway, req(world, ACTORS.aOps, PR))).toBe("ALLOW class_c_within_mandate");
    expect(await outcome(gateway, req(world, ACTORS.aOps, UNLOCK))).toBe("DENY class_d_missing_approval");
  });

  it("revisorrollen (viewer_auditor) kan lese, men aldri skrive (klasse B, C, D), selv med mandat", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    expect(await outcome(gateway, req(world, ACTORS.aAud, READ))).toBe("ALLOW class_a_read");
    for (const call of [NOTE, MAIL, PR, UNLOCK, PAY]) expect(await outcome(gateway, req(world, ACTORS.aAud, call)), call.action).toBe("DENY authority_v2_viewer_auditor_read_only");
    expect(world.audit.entries.every((e) => e.type === AUTHORITY_AUDIT_TYPES.denied && e.decision === "DENY")).toBe(true);
  });

  it("PC-1: kryss-enhet krever en v2-godkjenning for ALLE, også den suverene eieren, uansett klasse; uten den er det DENY", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    expect(await outcome(gateway, req(world, ACTORS.aOwner, TRANSFER_TO_B))).toBe("DENY authority_v2_pc1_cross_entity");
    // en klasse B-handling i den reserverte listen er like bundet
    expect(await outcome(gateway, req(world, ACTORS.aOwner, tc("memory", "copy_to_tenant", "B", { target_tenant_id: TENANT_B })))).toBe("DENY authority_v2_pc1_cross_entity");
    // en klasse A-handling i listen også
    expect(await outcome(gateway, req(world, ACTORS.aOwner, tc("data", "export_to_tenant", "A", { to_tenant_id: TENANT_B })))).toBe("DENY authority_v2_pc1_cross_entity");
    // med en gyldig v2-godkjenning fra eierens egen enhet (versjon 0 = implisitt policy)
    const approval = v2For(world, ACTORS.aOwner, ACTORS.aOwner, TRANSFER_TO_B, 0);
    expect(await outcome(gateway, req(world, ACTORS.aOwner, TRANSFER_TO_B, approval))).toBe("ALLOW class_d_v2_valid_signed_approval");
    expect(world.signals.kinds().filter((kind) => kind === "pc1_hit")).toHaveLength(4);
  });

  it("PC-1 fail closed: manglende mål, eget mål, flere ulike mål og en IKKE-listet handling mot en annen tenant nektes", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    const owner = ACTORS.aOwner;
    expect(await outcome(gateway, req(world, owner, tc("finance", "transfer_between_entities", "D", {})))).toBe("DENY authority_v2_cross_entity_target_missing");
    expect(await outcome(gateway, req(world, owner, tc("finance", "transfer_between_entities", "D", { target_tenant_id: TENANT_A })))).toBe("DENY authority_v2_cross_entity_target_invalid");
    expect(await outcome(gateway, req(world, owner, tc("finance", "transfer_between_entities", "D", { target_tenant_id: TENANT_B, to_tenant_id: "tenant-c" })))).toBe("DENY authority_v2_cross_entity_target_invalid");
    expect(await outcome(gateway, req(world, owner, tc("finance", "transfer_between_entities", "D", { target_tenant_id: 5 as unknown as string })))).toBe("DENY authority_v2_cross_entity_target_invalid");
    expect(await outcome(gateway, req(world, owner, tc("notes", "share", "B", { target_tenant_id: TENANT_B })))).toBe("DENY authority_v2_cross_entity_not_listed");
    // samme handling mot egen tenant er en vanlig handling
    expect(await outcome(gateway, req(world, owner, tc("notes", "share", "B", { target_tenant_id: TENANT_A })))).toBe("ALLOW class_b_reversible_internal");
  });

  it("en policyrad med kontraktversjon 2: scoped klasse D krever v2 (en v1-godkjenning er en nedgradering), suveren forblir autonom", async () => {
    const world = makeWorld();
    world.facts.setPolicy(policyRecord(derivePolicy(POLICIES.owner, (d) => { d.approval.contract_min = 2; }), 1, TENANT_A));
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    expect(await outcome(gateway, req(world, ACTORS.aOwner, UNLOCK))).toBe("ALLOW class_d_sovereign_authority");
    expect(await outcome(gateway, req(world, ACTORS.aOps, UNLOCK))).toBe("DENY authority_v2_policy_requires_contract_v2");
    const v1 = signApproval(world.keyFor(ACTORS.aOwner).privateKey, { tool_id: UNLOCK.tool_id, action: UNLOCK.action, parameters: UNLOCK.parameters as Record<string, JsonValue>, tenant_id: TENANT_A, person_id: ACTORS.aOps.person, approver_person_id: ACTORS.aOwner.person, approving_device_id: ACTORS.aOwner.device, nonce: "nonce-v1-0123456789abcdef" });
    expect(await outcome(gateway, req(world, ACTORS.aOps, UNLOCK, v1))).toBe("DENY authority_v2_approval_downgrade");
    const v2 = v2For(world, ACTORS.aOwner, ACTORS.aOps, UNLOCK, 1);
    expect(await outcome(gateway, req(world, ACTORS.aOps, UNLOCK, v2))).toBe("ALLOW class_d_v2_valid_signed_approval");
  });
});

describe("3b. enforce: ekstern tenant (B) med policy v1 (malen: roller styrer B/C, klasse D krever v2)", () => {
  it("klasse B: eier ja (aktiv styrke), økonomi/revisor nei; passiv styrke nektes av v2 før legacy", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    expect(await outcome(gateway, req(world, ACTORS.bOwner, NOTE))).toBe("ALLOW class_b_reversible_internal");
    expect(await outcome(gateway, req(world, ACTORS.bFin, NOTE))).toBe("DENY authority_v2_role_not_permitted");
    expect(await outcome(gateway, req(world, ACTORS.bAud, NOTE))).toBe("DENY authority_v2_viewer_auditor_read_only");
    const passive: AuthorizationRequest = { identity: world.identity(ACTORS.bOwner, { auth_strength: "passive" }), toolCall: NOTE };
    expect(await outcome(gateway, passive)).toBe("DENY authority_v2_auth_strength_insufficient");
  });

  it("klasse C: policyen gir eieren autoritet UTEN mandat (class_c_policy_role); en delegat, økonomi og revisor får den aldri", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    expect(await outcome(gateway, req(world, ACTORS.bOwner, MAIL))).toBe("ALLOW class_c_policy_role");
    expect(await outcome(gateway, req(world, ACTORS.bOwner, PR))).toBe("ALLOW class_c_policy_role");
    expect(await outcome(gateway, req(world, ACTORS.bFin, MAIL))).toBe("DENY authority_v2_role_not_permitted");
    expect(await outcome(gateway, req(world, ACTORS.bAud, MAIL))).toBe("DENY authority_v2_viewer_auditor_read_only");
    const delegated: AuthorizationRequest = { identity: world.identity(ACTORS.bOwner, { delegation_id: "deleg-9" }), toolCall: MAIL };
    expect(await outcome(gateway, delegated)).toBe("DENY authority_v2_role_not_permitted");
  });

  it("klasse D: uten godkjenning er det DENY med kravet som årsak; en v1-godkjenning er en nedgradering", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    expect(await outcome(gateway, req(world, ACTORS.bOwner, UNLOCK))).toBe("DENY authority_v2_policy_approval_only");
    const v1 = signApproval(world.keyFor(ACTORS.bOwner).privateKey, { tool_id: UNLOCK.tool_id, action: UNLOCK.action, parameters: UNLOCK.parameters as Record<string, JsonValue>, tenant_id: TENANT_B, person_id: ACTORS.bOwner.person, approver_person_id: ACTORS.bOwner.person, approving_device_id: ACTORS.bOwner.device, nonce: "nonce-v1-aaaaaaaaaaaaaa" });
    expect(await outcome(gateway, req(world, ACTORS.bOwner, UNLOCK, v1))).toBe("DENY authority_v2_approval_downgrade");
    expect(world.consumer.used.size).toBe(0);
  });

  it("ekstern tenant UTEN policyrad: klasse A ja, B/C/D og PC-1 nektes lukket", async () => {
    const world = makeWorld({ policyB: null });
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    expect(await outcome(gateway, req(world, ACTORS.bOwner, READ))).toBe("ALLOW class_a_read");
    for (const call of [NOTE, MAIL, PR, UNLOCK, PAY]) expect(await outcome(gateway, req(world, ACTORS.bOwner, call)), call.action).toBe("DENY authority_v2_no_policy_external_tenant");
    expect(await outcome(gateway, req(world, ACTORS.bOwner, tc("finance", "transfer_between_entities", "D", { target_tenant_id: TENANT_A })))).toBe("DENY authority_v2_no_policy_external_tenant");
    expect(await outcome(gateway, req(world, ACTORS.bOwner, tc("memory", "copy_to_tenant", "A", { target_tenant_id: TENANT_A })))).toBe("DENY authority_v2_no_policy_external_tenant");
  });

  it("uleselig policy (feil format/kontrollsum): B/C/D nektes (policy_unreadable), klasse A ikke", async () => {
    const world = makeWorld();
    world.facts.setUnreadable(TENANT_B);
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    expect(await outcome(gateway, req(world, ACTORS.bOwner, READ))).toBe("ALLOW class_a_read");
    for (const call of [NOTE, MAIL, UNLOCK]) expect(await outcome(gateway, req(world, ACTORS.bOwner, call)), call.action).toBe("DENY authority_v2_policy_unreadable");
  });

  it("tenant-isolasjon: tenant B sin policy og roller påvirker aldri tenant A (samme person-ID-mønster, to tenants)", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    // økonomi i A har ingen rolleregel (implisitt eier-policy: legacy): scoped klasse B er lov
    expect(await outcome(gateway, req(world, ACTORS.aFin, NOTE))).toBe("ALLOW class_b_reversible_internal");
    // økonomi i B er nektet av B sin rolleregel
    expect(await outcome(gateway, req(world, ACTORS.bFin, NOTE))).toBe("DENY authority_v2_role_not_permitted");
    // eier-personen fra A handler i B: ikke suveren der, og ingen rolle i B
    const crossTenant: AuthorizationRequest = { identity: world.identity(ACTORS.aOwner, { tenant_id: TENANT_B }), toolCall: NOTE };
    expect(await outcome(gateway, crossTenant)).toBe("DENY authority_v2_role_not_permitted");
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// 4. v2-godkjenningsstien
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("4. v2-godkjenningsstien (tenant B)", () => {
  it("gyldig godkjenning: ALLOW, engangs-ID forbrukt; samme godkjenning på nytt er replay (nonce_already_used) og gir et signal", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    const approval = v2For(world, ACTORS.bOwner, ACTORS.bOwner, UNLOCK, 1);
    expect(await outcome(gateway, req(world, ACTORS.bOwner, UNLOCK, approval))).toBe("ALLOW class_d_v2_valid_signed_approval");
    expect(world.consumer.used.has(approval.nonce)).toBe(true);
    expect(await outcome(gateway, req(world, ACTORS.bOwner, UNLOCK, approval))).toBe("DENY class_d_v2_nonce_already_used");
    expect(world.signals.kinds()).toContain("approval_replay");
  });

  it("økonomi kan godkjenne innen sin grense (20 000), ikke over; eieren uten satt grense kan ikke godkjenne et beløp (malen krever grense)", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    const pay = (amount: number): ToolCall => tc("finance", PAYMENT.action, "D", paymentParams(amount));
    const within = pay(12_500);
    expect(await outcome(gateway, req(world, ACTORS.bOwner, within, v2For(world, ACTORS.bFin, ACTORS.bOwner, within, 1)))).toBe("ALLOW class_d_v2_valid_signed_approval");
    const over = pay(25_000);
    expect(await outcome(gateway, req(world, ACTORS.bOwner, over, v2For(world, ACTORS.bFin, ACTORS.bOwner, over, 1)))).toBe("DENY class_d_v2_approver_limit_exceeded");
    const noLimit = pay(1_000);
    expect(await outcome(gateway, req(world, ACTORS.bOwner, noLimit, v2For(world, ACTORS.bOwner, ACTORS.bOwner, noLimit, 1)))).toBe("DENY class_d_v2_approver_limit_missing");
    // beløpet ligger i PARAMETRENE: en tampet kopi av betalingen (annet beløp) med den gamle godkjenningen feiler
    const approvalFor12500 = v2For(world, ACTORS.bFin, ACTORS.bOwner, within, 1);
    const tampered = pay(12_501);
    expect(await outcome(gateway, req(world, ACTORS.bOwner, tampered, approvalFor12500))).toBe("DENY class_d_v2_parameters_mismatch");
  });

  it("bindingen utledes av parametrene, aldri av klienten: godkjenning med feil beløp/valuta/mål i selve godkjenningen feiler", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    const wrongAmount = v2For(world, ACTORS.bFin, ACTORS.bOwner, PAY, 1, { amount: 1 });
    expect(await outcome(gateway, req(world, ACTORS.bOwner, PAY, wrongAmount))).toBe("DENY class_d_v2_amount_mismatch");
    const wrongCurrency = v2For(world, ACTORS.bFin, ACTORS.bOwner, PAY, 1, { currency: "SEK" });
    expect(await outcome(gateway, req(world, ACTORS.bOwner, PAY, wrongCurrency))).toBe("DENY class_d_v2_currency_mismatch");
    const wrongTarget = v2For(world, ACTORS.bFin, ACTORS.bOwner, PAY, 1, { target: "d".repeat(64) });
    expect(await outcome(gateway, req(world, ACTORS.bOwner, PAY, wrongTarget))).toBe("DENY class_d_v2_target_mismatch");
    const noBinding = v2For(world, ACTORS.bFin, ACTORS.bOwner, PAY, 1, { amount: null, currency: null, target: null });
    expect(await outcome(gateway, req(world, ACTORS.bOwner, PAY, noBinding))).toBe("DENY class_d_v2_binding_missing");
    // en betaling uten gyldig binding i parametrene kan ikke godkjennes i det hele tatt (`binding_unavailable`)
    const badParams = tc("finance", PAYMENT.action, "D", { payment_intent_id: "pi-9" });
    expect(await outcome(gateway, req(world, ACTORS.bOwner, badParams, v2For(world, ACTORS.bFin, ACTORS.bOwner, badParams, 1)))).toBe("DENY authority_v2_binding_unavailable");
    expect(world.consumer.used.size).toBe(0);
  });

  it("feil godkjenner/tenant/person: en annen tenants enhet, en annen persons enhet og en uregistrert enhet nektes", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    expect(await outcome(gateway, req(world, ACTORS.bOwner, UNLOCK, v2For(world, ACTORS.aOwner, ACTORS.bOwner, UNLOCK, 1, { tenant_id: TENANT_B })))).toBe("DENY class_d_v2_unknown_device");
    // revisor i B kan ikke godkjenne
    expect(await outcome(gateway, req(world, ACTORS.bOwner, UNLOCK, v2For(world, ACTORS.bAud, ACTORS.bOwner, UNLOCK, 1)))).toBe("DENY class_d_v2_approver_role_not_permitted");
    // godkjenningen er utstedt for en annen forespørrer i samme tenant
    expect(await outcome(gateway, req(world, ACTORS.bFin, UNLOCK, v2For(world, ACTORS.bOwner, ACTORS.bOwner, UNLOCK, 1)))).toBe("DENY class_d_v2_person_mismatch");
    // enheten er fjernet
    world.registry.remove(TENANT_B, ACTORS.bOwner.device);
    expect(await outcome(gateway, req(world, ACTORS.bOwner, UNLOCK, v2For(world, ACTORS.bOwner, ACTORS.bOwner, UNLOCK, 1, { signWith: world.keyFor(ACTORS.bOwner).privateKey })))).toBe("DENY class_d_v2_unknown_device");
  });

  it("policyversjonen: en godkjenning utstedt under v1 er ugyldig etter at tenanten publiserte v2 (policy_version_mismatch)", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    const approval = v2For(world, ACTORS.bOwner, ACTORS.bOwner, UNLOCK, 1);
    world.facts.setPolicy(policyRecord(POLICY_B_NEXT, 2, TENANT_B));
    expect(await outcome(gateway, req(world, ACTORS.bOwner, UNLOCK, approval))).toBe("DENY class_d_v2_policy_version_mismatch");
    expect(world.signals.kinds()).toContain("policy_version_changed");
    // en ny godkjenning under v2 virker
    expect(await outcome(gateway, req(world, ACTORS.bOwner, UNLOCK, v2For(world, ACTORS.bOwner, ACTORS.bOwner, UNLOCK, 2)))).toBe("ALLOW class_d_v2_valid_signed_approval");
  });

  it("utsatt forbruk: ALLOW med commit; engangs-ID brennes først ved commit; commit to ganger gir DENY med egen avgjørelses-ID i journalen", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    const approval = v2For(world, ACTORS.bOwner, ACTORS.bOwner, UNLOCK, 1);
    const result = await gateway.authorize(req(world, ACTORS.bOwner, UNLOCK, approval, { deferNonceConsumption: true }));
    expect(`${result.decision} ${result.reason}`).toBe("ALLOW class_d_v2_valid_signed_approval_pending_commit");
    expect(world.consumer.used.size).toBe(0);
    expect(result.commit).toBeTypeOf("function");
    expect(await result.commit?.()).toEqual({ ok: true });
    expect(world.consumer.used.has(approval.nonce)).toBe(true);
    // en annen avgjørelse for samme godkjenning: commit feiler
    const second = await gateway.authorize(req(world, ACTORS.bOwner, UNLOCK, approval, { deferNonceConsumption: true }));
    expect(second.reason).toBe("class_d_v2_valid_signed_approval_pending_commit");
    // utad (til Tool Gateway, klient og modell) er avslaget den grove koden; journalen har den fulle (B-M1)
    expect(await second.commit?.()).toEqual({ ok: false, reason: "approval_invalid" });
    expect(second.commit_decision_id).toBeTypeOf("string");
    const journal = gateway.auditLog.find((event) => event.decision_id === second.commit_decision_id);
    expect(journal?.decision).toBe("DENY");
    expect(journal?.reason).toBe("class_d_v2_nonce_already_used");
  });

  it("en godkjenning som ikke ble committet (en annen port stoppet handlingen) brenner ikke engangs-ID-en", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    const approval = v2For(world, ACTORS.bOwner, ACTORS.bOwner, UNLOCK, 1);
    const first = await gateway.authorize(req(world, ACTORS.bOwner, UNLOCK, approval, { deferNonceConsumption: true }));
    expect(first.decision).toBe("ALLOW");
    expect(world.consumer.used.size).toBe(0);
    expect(await outcome(gateway, req(world, ACTORS.bOwner, UNLOCK, approval))).toBe("ALLOW class_d_v2_valid_signed_approval");
  });

  it("digestExcludeParameters følger med: godkjenningen må være signert med SAMME utelatelsesliste som verktøydefinisjonen", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    const call = tc("home-assistant", "unlock_front_door", "D", { door: "front", note: "first" });
    const signedWithExclusion = v2For(world, ACTORS.bOwner, ACTORS.bOwner, call, 1, { exclude_parameters: ["note"] });
    expect(await outcome(gateway, req(world, ACTORS.bOwner, call, signedWithExclusion, { digestExcludeParameters: ["note"] }))).toBe("ALLOW class_d_v2_valid_signed_approval");
    const signedWithout = v2For(world, ACTORS.bOwner, ACTORS.bOwner, call, 1);
    expect(await outcome(gateway, req(world, ACTORS.bOwner, call, signedWithout, { digestExcludeParameters: ["note"] }))).toBe("DENY class_d_v2_request_digest_mismatch");
  });

  it("en v2-godkjenning på en klasse D-handling som i dag er autonom (suveren eier) verifiseres og forbrukes likevel (en framlagt godkjenning ignoreres aldri)", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    const good = v2For(world, ACTORS.aOwner, ACTORS.aOwner, UNLOCK, 0);
    expect(await outcome(gateway, req(world, ACTORS.aOwner, UNLOCK, good))).toBe("ALLOW class_d_v2_valid_signed_approval");
    expect(world.consumer.used.has(good.nonce)).toBe(true);
    const bad = v2For(world, ACTORS.aOwner, ACTORS.aOwner, UNLOCK, 0, { signWith: world.keyFor(ACTORS.bOwner).privateKey });
    expect(await outcome(gateway, req(world, ACTORS.aOwner, UNLOCK, bad))).toBe("DENY class_d_v2_invalid_signature");
  });

  it("en v2-godkjenning på en klasse B-handling gjør ingenting (kun klasse D og PC-1 bruker godkjenninger)", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    const approval = v2For(world, ACTORS.bOwner, ACTORS.bOwner, NOTE, 1);
    expect(await outcome(gateway, req(world, ACTORS.bOwner, NOTE, approval))).toBe("ALLOW class_b_reversible_internal");
    expect(world.consumer.used.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// 5. TOCTOU: tilstanden endres MELLOM verifisering og forbruk
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("5. TOCTOU: tilstanden endres mellom verifisering og forbruk", () => {
  const scenarios: Array<{ name: string; code: string; mutate: (world: World) => void }> = [
    { name: "medlemskapet suspenderes (epoken økes)", code: "approver_epoch_changed", mutate: (w) => w.registry.updateMembership(TENANT_B, ACTORS.bOwner.device, { status: "suspended" }) },
    { name: "godkjennerens rolle endres (epoken økes)", code: "approver_epoch_changed", mutate: (w) => w.registry.updateMembership(TENANT_B, ACTORS.bOwner.device, { roles: ["viewer_auditor"] }) },
    { name: "medlemskapet utløper (valid_to passert)", code: "approver_epoch_changed", mutate: (w) => w.registry.updateMembership(TENANT_B, ACTORS.bOwner.device, { not_expired: false }, false) },
    { name: "organisasjonen arkiveres", code: "approver_epoch_changed", mutate: (w) => w.registry.updateMembership(TENANT_B, ACTORS.bOwner.device, { lifecycle_state: "archived" }, false) },
    { name: "medlemskapet fjernes", code: "approver_epoch_changed", mutate: (w) => w.registry.updateMembership(TENANT_B, ACTORS.bOwner.device, { exists: false }, false) },
    { name: "nøkkelen roteres", code: "approver_device_changed", mutate: (w) => w.registry.rotateKey(TENANT_B, ACTORS.bOwner.device, w.keyFor(ACTORS.bFin).publicKey) },
    { name: "nøkkelen tilbakekalles", code: "approver_device_changed", mutate: (w) => w.registry.rotateKey(TENANT_B, ACTORS.bOwner.device, null) },
    { name: "enhetens tillit senkes til limited", code: "approver_device_changed", mutate: (w) => w.registry.setTrust(TENANT_B, ACTORS.bOwner.device, { state: "limited", device_kind_source: "enrollment_ticket", evidence: [] }) },
    { name: "enhetens tillit settes til revoked", code: "approver_device_changed", mutate: (w) => w.registry.setTrust(TENANT_B, ACTORS.bOwner.device, { state: "revoked", device_kind_source: "enrollment_ticket", evidence: [] }) },
    { name: "enheten fjernes", code: "approver_device_changed", mutate: (w) => w.registry.remove(TENANT_B, ACTORS.bOwner.device) },
    { name: "tenanten publiserer en ny policyversjon", code: "policy_version_changed", mutate: (w) => w.facts.setPolicy(policyRecord(POLICY_B_NEXT, 2, TENANT_B)) }
  ];

  for (const scenario of scenarios) {
    it(`${scenario.name}: DENY ${scenario.code}, og engangs-ID-en brennes ikke`, async () => {
      const world = makeWorld();
      const gateway = world.policyGateway("enforce", { mandates: MANDATES });
      const approval = v2For(world, ACTORS.bOwner, ACTORS.bOwner, UNLOCK, 1);
      let armed = true;
      world.registry.afterLookup = () => {
        if (!armed) return;
        armed = false;
        scenario.mutate(world);
      };
      expect(await outcome(gateway, req(world, ACTORS.bOwner, UNLOCK, approval))).toBe(`DENY class_d_v2_${scenario.code}`);
      expect(world.consumer.used.size).toBe(0);
      expect(world.consumer.consumed).toHaveLength(0);
    });
  }

  it("kontroll: uten en endring mellom verifisering og forbruk er resultatet ALLOW (interleaving-hooken er ikke «alltid nei»)", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    const approval = v2For(world, ACTORS.bOwner, ACTORS.bOwner, UNLOCK, 1);
    world.registry.afterLookup = () => undefined;
    expect(await outcome(gateway, req(world, ACTORS.bOwner, UNLOCK, approval))).toBe("ALLOW class_d_v2_valid_signed_approval");
    expect(world.consumer.consumed).toHaveLength(1);
    expect(world.consumer.consumed[0]?.approver_epoch).toBe(1);
  });

  it("etter et epoke-avslag (ingen brent engangs-ID) virker den SAMME godkjenningen igjen når tilstanden er stabil", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    const approval = v2For(world, ACTORS.bOwner, ACTORS.bOwner, UNLOCK, 1);
    let armed = true;
    world.registry.afterLookup = () => {
      if (!armed) return;
      armed = false;
      world.registry.updateMembership(TENANT_B, ACTORS.bOwner.device, { roles: ["owner", "system"] });
    };
    expect(await outcome(gateway, req(world, ACTORS.bOwner, UNLOCK, approval))).toBe("DENY class_d_v2_approver_epoch_changed");
    expect(await outcome(gateway, req(world, ACTORS.bOwner, UNLOCK, approval))).toBe("ALLOW class_d_v2_valid_signed_approval");
  });

  it("samtidighet: to og åtte parallelle forsøk med SAMME godkjenning gir nøyaktig ÉN ALLOW", async () => {
    for (const parallel of [2, 8]) {
      const world = makeWorld();
      const gateway = world.policyGateway("enforce", { mandates: MANDATES });
      const approval = v2For(world, ACTORS.bOwner, ACTORS.bOwner, UNLOCK, 1);
      const results = await Promise.all(Array.from({ length: parallel }, () => gateway.authorize(req(world, ACTORS.bOwner, UNLOCK, approval))));
      expect(results.filter((r) => r.decision === "ALLOW"), `n=${parallel}`).toHaveLength(1);
      expect(results.filter((r) => internalReason(gateway, r) === "class_d_v2_nonce_already_used"), `n=${parallel}`).toHaveLength(parallel - 1);
      expect(results.filter((r) => r.decision === "DENY").every((r) => r.reason === "approval_invalid"), `n=${parallel}`).toBe(true);
    }
  });

  it("samtidighet med utsatt forbruk: åtte parallelle commit() for forskjellige avgjørelser av SAMME godkjenning gir nøyaktig ÉN ok", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    const approval = v2For(world, ACTORS.bOwner, ACTORS.bOwner, UNLOCK, 1);
    const decisions = await Promise.all(Array.from({ length: 8 }, () => gateway.authorize(req(world, ACTORS.bOwner, UNLOCK, approval, { deferNonceConsumption: true }))));
    expect(decisions.every((d) => d.decision === "ALLOW")).toBe(true);
    const commits = await Promise.all(decisions.map((d) => d.commit?.()));
    expect(commits.filter((c) => c?.ok === true)).toHaveLength(1);
  });

  it("samme engangs-ID i to tenants: den andre tenantens forbruk avvises (engangs-ID er global, ikke per tenant)", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    const shared = "nonce-shared-across-tenants-0001";
    const forB = v2For(world, ACTORS.bOwner, ACTORS.bOwner, UNLOCK, 1, { nonce: shared });
    expect(await outcome(gateway, req(world, ACTORS.bOwner, UNLOCK, forB))).toBe("ALLOW class_d_v2_valid_signed_approval");
    const forA = v2For(world, ACTORS.aOwner, ACTORS.aOwner, UNLOCK, 0, { nonce: shared });
    expect(await outcome(gateway, req(world, ACTORS.aOwner, UNLOCK, forA))).toBe("DENY class_d_v2_nonce_already_used");
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// 6. Revisjon, signaler og robusthet
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("6. revisjon, signaler og robusthet", () => {
  it("authority.denied bærer kun faste felt: ingen parametre, beløp, mottaker, person- eller enhets-ID i nyttelasten", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    await gateway.authorize(req(world, ACTORS.bOwner, PAY, undefined, { correlation: { task_id: "task-7", trace_id: "trace-7" } }));
    await gateway.authorize(req(world, ACTORS.bOwner, PAY, v2For(world, ACTORS.bFin, ACTORS.bOwner, PAY, 1, { amount: 1 })));
    expect(world.audit.entries.length).toBeGreaterThanOrEqual(2);
    for (const entry of world.audit.entries) {
      expect(entry.type).toBe(AUTHORITY_AUDIT_TYPES.denied);
      const text = JSON.stringify(entry.payload);
      for (const secret of [RECIPIENT, "12500", "12_500", ACTORS.bOwner.person, ACTORS.bFin.person, ACTORS.bOwner.device, "pi-1"]) expect(text, secret).not.toContain(secret);
      expect(Object.keys(entry.payload).sort()).toEqual(["class", "contract", "mode", "pc1", "policy_version", "reasons", "stage"]);
      expect(entry.tool_id).toBe("finance");
      expect(entry.tenant_id).toBe(TENANT_B);
      expect(entry.person_id).toBe(ACTORS.bOwner.person);
    }
    const first = world.audit.entries[0];
    expect(first?.task_id).toBe("task-7");
    expect(first?.trace_id).toBe("trace-7");
    expect(first?.payload["stage"]).toBe("resolve");
    expect(world.audit.entries[1]?.payload["stage"]).toBe("approval");
  });

  it("alle signaler tilfredsstiller det lukkede signalskjemaet (kun id-er og faste koder)", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    await gateway.authorize(req(world, ACTORS.aOwner, TRANSFER_TO_B));
    const good = v2For(world, ACTORS.bOwner, ACTORS.bOwner, UNLOCK, 1);
    await gateway.authorize(req(world, ACTORS.bOwner, UNLOCK, good));
    await gateway.authorize(req(world, ACTORS.bOwner, UNLOCK, good));
    await gateway.authorize(req(world, ACTORS.bOwner, UNLOCK, v2For(world, ACTORS.bOwner, ACTORS.bOwner, UNLOCK, 1, { signWith: world.keyFor(ACTORS.bFin).privateKey })));
    expect(world.signals.signals).toHaveLength(3);
    for (const signal of world.signals.signals) expect(AuthoritySignalSchema.safeParse(signal).success, JSON.stringify(signal)).toBe(true);
    expect(new Set(world.signals.kinds())).toEqual(new Set(["pc1_hit", "approval_replay", "approval_denied"]));
  });

  it("gjentatte klasse D-avslag: terskelen utløser ÉN `class_d_denials_repeated` med antallet, deretter ny telling", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES, gate: { repeat: { threshold: 3, window_ms: 60_000 } } });
    for (let i = 0; i < 5; i += 1) await gateway.authorize(req(world, ACTORS.bOwner, UNLOCK, v2For(world, ACTORS.bOwner, ACTORS.bOwner, UNLOCK, 1, { signWith: world.keyFor(ACTORS.bFin).privateKey })));
    const repeated = world.signals.signals.filter((s) => s.kind === "class_d_denials_repeated");
    expect(repeated).toHaveLength(1);
    expect(repeated[0]?.count).toBe(3);
    world.clock.now = new Date(world.clock.now.getTime() + 120_000);
    for (let i = 0; i < 3; i += 1) await gateway.authorize(req(world, ACTORS.bOwner, UNLOCK, v2For(world, ACTORS.bOwner, ACTORS.bOwner, UNLOCK, 1, { signWith: world.keyFor(ACTORS.bFin).privateKey })));
    expect(world.signals.signals.filter((s) => s.kind === "class_d_denials_repeated")).toHaveLength(2);
  });

  it("policyversjonsbytte gir et signal (kun når versjonen faktisk er en annen enn sist gaten så)", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    await gateway.authorize(req(world, ACTORS.bOwner, NOTE));
    await gateway.authorize(req(world, ACTORS.bOwner, NOTE));
    expect(world.signals.kinds()).not.toContain("policy_version_changed");
    world.facts.setPolicy(policyRecord(POLICY_B_NEXT, 2, TENANT_B));
    await gateway.authorize(req(world, ACTORS.bOwner, NOTE));
    expect(world.signals.kinds().filter((kind) => kind === "policy_version_changed")).toHaveLength(1);
  });

  it("en feil i faktakilden: enforce nekter lukket (policy_unreadable); observe lar legacy gjelde og reviderer; klasse A leser ikke kilden", async () => {
    const world = makeWorld();
    world.facts.failWith = new Error("db_down");
    const enforce = world.policyGateway("enforce", { mandates: MANDATES });
    expect(await outcome(enforce, req(world, ACTORS.bOwner, NOTE))).toBe("DENY authority_v2_policy_unreadable");
    expect(await outcome(enforce, req(world, ACTORS.bOwner, READ))).toBe("ALLOW class_a_read");
    const observe = world.policyGateway("observe", { mandates: MANDATES });
    expect(await outcome(observe, req(world, ACTORS.bOwner, NOTE))).toBe("ALLOW class_b_reversible_internal");
    expect(world.audit.entries.map((e) => e.type)).toEqual([AUTHORITY_AUDIT_TYPES.denied, AUTHORITY_AUDIT_TYPES.would_deny]);
    expect(world.audit.entries.map((e) => e.reason)).toEqual(["authority_v2_policy_unreadable", "authority_v2_policy_unreadable"]);
  });

  it("porter som kaster (register, forbruk) gir DENY (fail closed) og en feil telles som faktafeil; authorize kaster aldri", async () => {
    const world = makeWorld();
    const gate = world.gate("enforce");
    const gateway = world.gatewayWith(gate, { mandates: MANDATES });
    world.registry.failWith = new Error("db_down");
    expect(await outcome(gateway, req(world, ACTORS.bOwner, UNLOCK, v2For(world, ACTORS.bOwner, ACTORS.bOwner, UNLOCK, 1)))).toBe("DENY class_d_v2_unknown_device");
    expect(gate.stats().fact_failures).toBe(1);
    world.registry.failWith = undefined;
    world.consumer.failWith = new Error("db_down");
    expect(await outcome(gateway, req(world, ACTORS.bOwner, UNLOCK, v2For(world, ACTORS.bOwner, ACTORS.bOwner, UNLOCK, 1)))).toBe("DENY class_d_v2_nonce_store_error");
    world.consumer.failWith = undefined;
    expect(await outcome(gateway, req(world, ACTORS.bOwner, UNLOCK, v2For(world, ACTORS.bOwner, ACTORS.bOwner, UNLOCK, 1)))).toBe("ALLOW class_d_v2_valid_signed_approval");
  });

  it("revisjons- og signalfeil telles og endrer aldri en avgjørelse (hverken DENY eller ALLOW)", async () => {
    const world = makeWorld();
    const gate = world.gate("enforce");
    const gateway = world.gatewayWith(gate, { mandates: MANDATES });
    world.audit.failWith = new Error("audit_down");
    world.signals.failWith = new Error("signal_down");
    expect(await outcome(gateway, req(world, ACTORS.bAud, NOTE))).toBe("DENY authority_v2_viewer_auditor_read_only");
    expect(await outcome(gateway, req(world, ACTORS.aOwner, TRANSFER_TO_B))).toBe("DENY authority_v2_pc1_cross_entity");
    const approval = v2For(world, ACTORS.bOwner, ACTORS.bOwner, UNLOCK, 1);
    expect(await outcome(gateway, req(world, ACTORS.bOwner, UNLOCK, approval))).toBe("ALLOW class_d_v2_valid_signed_approval");
    expect(await outcome(gateway, req(world, ACTORS.bOwner, UNLOCK, approval))).toBe("DENY class_d_v2_nonce_already_used");
    const stats = gate.stats();
    // revisjon: viewer-avslaget, «godkjenning kreves», replay-avslaget; signal: pc1_hit og approval_replay
    expect(stats.audit_failures).toBe(3);
    expect(stats.signal_failures).toBe(2);
    expect(stats.fact_failures).toBe(0);
    // faktakilden som feiler telles som faktafeil og gir DENY (policy_unreadable)
    world.facts.failWith = new Error("db_down");
    expect(await outcome(gateway, req(world, ACTORS.bOwner, NOTE))).toBe("DENY authority_v2_policy_unreadable");
    expect(gate.stats().fact_failures).toBe(1);
  });

  it("klientsikre årsaker: hver lagret årsak fra gaten avbildes til en av de fem grove kodene, og ingen kode lekker detaljer", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    const stored = new Set<string>();
    const cases: Array<[Actor, ToolCall, unknown?]> = [
      [ACTORS.bAud, NOTE], [ACTORS.bFin, NOTE], [ACTORS.bOwner, UNLOCK], [ACTORS.aOwner, TRANSFER_TO_B],
      [ACTORS.bOwner, UNLOCK, v2For(world, ACTORS.bOwner, ACTORS.bOwner, UNLOCK, 1, { signWith: world.keyFor(ACTORS.bFin).privateKey })],
      [ACTORS.bOwner, UNLOCK, v2For(world, ACTORS.bAud, ACTORS.bOwner, UNLOCK, 1)],
      [ACTORS.bOwner, UNLOCK, v2For(world, ACTORS.bOwner, ACTORS.bOwner, UNLOCK, 9)]
    ];
    for (const [actor, call, approval] of cases) {
      const result = await gateway.authorize(req(world, actor, call, approval));
      stored.add(internalReason(gateway, result));
      // grensen (B-M1): det som når utsiden ER allerede den grove koden for det lagrede avslaget
      expect(result.reason).toBe(clientSafeStoredReason(internalReason(gateway, result)));
    }
    expect(stored.size).toBeGreaterThanOrEqual(5);
    for (const reason of stored) {
      const client = clientSafeStoredReason(reason);
      expect(AUTHORITY_CLIENT_REASONS as readonly string[], reason).toContain(client);
    }
    expect(clientSafeStoredReason("class_d_v2_unheard_of_code")).toBe("action_not_permitted");
    expect(clientSafeStoredReason("")).toBe("action_not_permitted");
  });

  it("observe: en framlagt v2-godkjenning på en PC-1-handling gir IKKE «ville krevd godkjenning» (kravet er allerede oppfylt), men uten den gir det nøyaktig én rad", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("observe", { mandates: MANDATES });
    await gateway.authorize(req(world, ACTORS.aOwner, TRANSFER_TO_B, v2For(world, ACTORS.aOwner, ACTORS.aOwner, TRANSFER_TO_B, 0)));
    expect(world.audit.entries.map((entry) => entry.type)).not.toContain(AUTHORITY_AUDIT_TYPES.would_require_approval);
    await gateway.authorize(req(world, ACTORS.aOwner, TRANSFER_TO_B));
    expect(world.audit.entries.filter((entry) => entry.type === AUTHORITY_AUDIT_TYPES.would_require_approval)).toHaveLength(1);
  });

  it("et avslag på en PC-1-handling teller som et godkjenningsavslag (signal og telling) selv om handlingen er klasse B, men et vanlig rolleavslag på klasse B gjør det ikke", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    const copy = tc("memory", "copy_to_tenant", "B", { target_tenant_id: TENANT_A });
    expect(await outcome(gateway, req(world, ACTORS.bAud, copy))).toBe("DENY authority_v2_viewer_auditor_read_only");
    expect(world.signals.signals.filter((signal) => signal.kind === "approval_denied" && signal.code === "viewer_auditor_read_only")).toHaveLength(1);
    expect(world.signals.kinds()).toContain("pc1_hit");
    const before = world.signals.signals.length;
    expect(await outcome(gateway, req(world, ACTORS.bAud, NOTE))).toBe("DENY authority_v2_viewer_auditor_read_only");
    expect(world.signals.signals).toHaveLength(before);
  });

  it("forbruksavslaget `policy_version_changed` gir signalet `policy_version_changed` (som verifikatorens `policy_version_mismatch`)", async () => {
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    const approval = v2For(world, ACTORS.bOwner, ACTORS.bOwner, UNLOCK, 1);
    let armed = true;
    world.registry.afterLookup = () => {
      if (!armed) return;
      armed = false;
      world.facts.setPolicy(policyRecord(POLICY_B_NEXT, 2, TENANT_B));
    };
    expect(await outcome(gateway, req(world, ACTORS.bOwner, UNLOCK, approval))).toBe("DENY class_d_v2_policy_version_changed");
    expect(world.signals.signals.filter((signal) => signal.kind === "policy_version_changed" && signal.code === "policy_version_changed")).toHaveLength(1);
    // verifikatorens variant: godkjenningen er utstedt under en eldre versjon enn den gjeldende
    const mismatch = makeWorld({ policyBVersion: 2 });
    const mismatchGateway = mismatch.policyGateway("enforce", { mandates: MANDATES });
    expect(await outcome(mismatchGateway, req(mismatch, ACTORS.bOwner, UNLOCK, v2For(mismatch, ACTORS.bOwner, ACTORS.bOwner, UNLOCK, 1)))).toBe("DENY class_d_v2_policy_version_mismatch");
    expect(mismatch.signals.signals.filter((signal) => signal.kind === "policy_version_changed" && signal.code === "policy_version_mismatch")).toHaveLength(1);
  });

  it("telleren bak «gjentatte avslag» (ren): et tidspunkt som ikke er et endelig tall ignoreres (ingen støy fra en ødelagt klokke), nøkler er uavhengige, og telleren nullstilles ved signalet", () => {
    const detector = new RepeatDetector({ threshold: 1, window_ms: 1_000 });
    expect(detector.hit("k", Number.NaN)).toBeNull();
    expect(detector.hit("k", Number.POSITIVE_INFINITY)).toBeNull();
    expect(detector.hit("k", Number.NEGATIVE_INFINITY)).toBeNull();
    expect(detector.size()).toBe(0);
    expect(detector.hit("k", 10)).toBe(1);
    const three = new RepeatDetector({ threshold: 3, window_ms: 1_000, max_keys: 2 });
    expect(three.hit("a", 0)).toBeNull();
    expect(three.hit("b", 0)).toBeNull();
    expect(three.hit("a", 100)).toBeNull();
    expect(three.hit("a", 200)).toBe(3);
    expect(three.hit("a", 300)).toBeNull();
    // taket på antall nøkler: den eldste byttes ut
    three.hit("c", 400);
    three.hit("d", 400);
    expect(three.size()).toBeLessThanOrEqual(2);
  });

  it("«gjentatte avslag»: standardterskelen er 5 pr 10 minutter pr (tenant, enhet, person), og vinduet glir", async () => {
    const rogue = (world: World): AuthorizationRequest => req(world, ACTORS.bOwner, UNLOCK, v2For(world, ACTORS.bOwner, ACTORS.bOwner, UNLOCK, 1, { signWith: world.keyFor(ACTORS.bFin).privateKey }));
    const repeated = (world: World): number => world.signals.signals.filter((signal) => signal.kind === "class_d_denials_repeated").length;
    const world = makeWorld();
    const gateway = world.policyGateway("enforce", { mandates: MANDATES });
    for (let i = 0; i < 4; i += 1) await gateway.authorize(rogue(world));
    expect(repeated(world)).toBe(0);
    world.clock.now = new Date(world.clock.now.getTime() + 9 * 60_000);
    await gateway.authorize(rogue(world));
    expect(repeated(world)).toBe(1);
    expect(world.signals.signals.find((signal) => signal.kind === "class_d_denials_repeated")?.count).toBe(5);
    // et annet menneske/en annen enhet deler ikke telleren
    const other = makeWorld();
    const otherGateway = other.policyGateway("enforce", { mandates: MANDATES });
    for (let i = 0; i < 3; i += 1) await otherGateway.authorize(rogue(other));
    for (let i = 0; i < 3; i += 1) await otherGateway.authorize(req(other, ACTORS.bFin, UNLOCK, v2For(other, ACTORS.bFin, ACTORS.bFin, UNLOCK, 1, { signWith: other.keyFor(ACTORS.bOwner).privateKey })));
    expect(repeated(other)).toBe(0);
    // vinduet: fire avslag, så 11 minutter, så ett til: aldri fem i samme vindu
    const slow = makeWorld();
    const slowGateway = slow.policyGateway("enforce", { mandates: MANDATES });
    for (let i = 0; i < 4; i += 1) await slowGateway.authorize(rogue(slow));
    slow.clock.now = new Date(slow.clock.now.getTime() + 11 * 60_000);
    await slowGateway.authorize(rogue(slow));
    expect(repeated(slow)).toBe(0);
  });
});
