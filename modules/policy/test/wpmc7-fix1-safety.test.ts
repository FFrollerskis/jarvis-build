import { describe, expect, it } from "vitest";
import {
  APPROVAL_BINDING_RULES,
  AUTHORITY_AUDIT_TYPES,
  AuthorityPolicySchema,
  KILL_SWITCH_ACTIONS,
  OWNER_DEFAULT_POLICY,
  PC1_CROSS_ENTITY_ACTIONS,
  SAFETY_SWITCH_ACTIONS,
  SAFETY_TIGHTENING_ACTIONS,
  SELF_RECOVERY_ACTIONS,
  isSafetySwitchAction,
  parseAuthorityPolicy,
  type AuthorityPolicy,
  type JsonValue,
  type ToolCall
} from "@jarvis/contracts";
import {
  EXECUTIVE_SELF_RECOVERY_ACTIONS,
  FINANCE_SELF_RECOVERY_ACTIONS,
  OWNER_CONTROLS_SELF_RECOVERY_ACTIONS,
  SITUATIONS_SELF_RECOVERY_ACTIONS,
  isSelfRecoveryAction,
  resolveAuthority,
  type AuthorityResolveInput
} from "../src/index.ts";
import { ACTORS, TENANT_A, TENANT_B, derivePolicy, internalReason, makeWorld, policyRecord } from "./support/mc7-harness.ts";

/**
 * WP-MC7 fiks-runde 1 (B-M2): nødbrytere og selvgjenoppretting har INGEN unntak å tape på i authority v2. En kode-eid liste (`SAFETY_SWITCH_ACTIONS` i kontraktene: de åtte kill-switch-handlingene + selvgjenopprettingen) hopper over klasseregler og policyfeil i `enforce`,
 * mens PC-1, `invalid_input`, kun-lese-rollen og policyens styrkekrav gjelder som før. Blokkene: (1) listene og pariteten mot `isSelfRecoveryAction`, (2) resolveren (ren), (3) hele Policy Gateway (suveren eier), (4) gaten (faktafeil og revisjon), (5) policyskjemaet.
 */

const tc = (tool_id: string, action: string, capability_class: "A" | "B" | "C" | "D", parameters: Record<string, JsonValue> = {}): ToolCall => ({ tool_id, action, capability_class, parameters });
const split = (key: string): [string, string] => key.split(":") as [string, string];
/**
 * Klassen bryteren har i produksjonsregisteret (kill switch = D, lesing av tilstand = A, de direkte infra-rutene og kortfrysing = B, resten av containment-familien og `restore_credential` = C). Fiks-runde 2: listen er utvidet fra 14 til 37 nøkler (se `wpmc7-fix2-safety`).
 */
const classOf = (key: string): "A" | "B" | "C" | "D" => {
  const [tool, action] = split(key);
  if (action.startsWith("get_")) return "A";
  if (tool === "infra" || key === "finance_wallester:freeze_card") return "B";
  if (action.endsWith("kill_switch")) return "D";
  return "C";
};
const SAFETY_CALLS: ToolCall[] = SAFETY_SWITCH_ACTIONS.map((key) => tc(split(key)[0], split(key)[1], classOf(key)));
const GENERIC = { B: tc("notes", "create_note", "B"), C: tc("gmail", "send_email", "C"), D: tc("home-assistant", "unlock_front_door", "D", { door: "front" }) } as const;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// 1. listene og pariteten
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("1. SAFETY_SWITCH_ACTIONS: kode-eid liste og paritet mot isSelfRecoveryAction", () => {
  it("de åtte kill-switch-handlingene og de åtte selvgjenopprettingshandlingene er nøyaktig disse (håndskrevet), og unionen har 14 distinkte `verktøy:handling`-nøkler", () => {
    expect([...KILL_SWITCH_ACTIONS]).toEqual([
      "owner_controls:activate_kill_switch", "owner_controls:deactivate_kill_switch", "executive:activate_kill_switch", "executive:deactivate_kill_switch",
      "executive:enable_finance_kill_switch", "executive:disable_finance_kill_switch", "finance:enable_kill_switch", "finance:disable_kill_switch"
    ]);
    expect([...SELF_RECOVERY_ACTIONS]).toEqual([
      "owner_controls:get_control_state", "owner_controls:deactivate_kill_switch", "owner_controls:restore_credential", "executive:get_control_surface_status",
      "executive:deactivate_kill_switch", "executive:restore_credential", "situations:get_pause_state", "finance:get_kill_switch"
    ]);
    // fiks-runde 2: unionen er nå FIRE navngitte lister (kill switch 8, selvgjenoppretting 8, direkte bremseruter 3, containment 20; to nøkler står i begge de to første) = 37 distinkte nøkler. De nye listene pinnes ordrett i `wpmc7-fix2-safety`.
    expect(new Set(SAFETY_SWITCH_ACTIONS).size).toBe(37);
    expect(SAFETY_SWITCH_ACTIONS.length).toBe(37);
    for (const key of SAFETY_SWITCH_ACTIONS) expect(key.split(":"), key).toHaveLength(2);
    for (const key of [...KILL_SWITCH_ACTIONS, ...SELF_RECOVERY_ACTIONS]) expect(SAFETY_SWITCH_ACTIONS, key).toContain(key);
  });

  it("listene er frosne (en importerende modul kan ikke utvide dem), og `isSafetySwitchAction` er et EKSAKT treff (ingen prefiks, ingen store/små bokstaver, ingen sammenslåing)", () => {
    for (const list of [KILL_SWITCH_ACTIONS, SELF_RECOVERY_ACTIONS, SAFETY_SWITCH_ACTIONS]) {
      expect(Object.isFrozen(list)).toBe(true);
      expect(() => (list as string[]).push("x:y")).toThrow();
    }
    for (const key of SAFETY_SWITCH_ACTIONS) expect(isSafetySwitchAction(split(key)[0], split(key)[1]), key).toBe(true);
    for (const [tool, action] of [
      ["owner_controls", "activate_kill_switch_now"], ["owner_controls:activate", "kill_switch"], ["Owner_Controls", "activate_kill_switch"], ["owner_controls", "ACTIVATE_KILL_SWITCH"], ["owner_controls ", "activate_kill_switch"],
      ["finance", "submit_payment_intent"], ["infra", "attempt_recovery"], ["infra", "Pause"], ["incidents", "transition"], ["", ""], ["owner_controls", ""], ["owner_controls", "set_connector_credential"], ["owner_controls", "test_connector"], ["constructor", "toString"]
    ] as const) expect(isSafetySwitchAction(tool, action), `${tool}:${action}`).toBe(false);
    expect(isSafetySwitchAction(undefined as unknown as string, "x")).toBe(false);
    expect(isSafetySwitchAction("x", 5 as unknown as string)).toBe(false);
  });

  it("PARITET: selvgjenopprettingslisten er NØYAKTIG det `isSelfRecoveryAction` gir sant for (begge retninger, alle fire verktøy), og de fire private settene er de listen er bygget av", () => {
    const fromCode = new Set<string>([
      ...[...OWNER_CONTROLS_SELF_RECOVERY_ACTIONS].map((a) => `owner_controls:${a}`),
      ...[...EXECUTIVE_SELF_RECOVERY_ACTIONS].map((a) => `executive:${a}`),
      ...[...SITUATIONS_SELF_RECOVERY_ACTIONS].map((a) => `situations:${a}`),
      ...[...FINANCE_SELF_RECOVERY_ACTIONS].map((a) => `finance:${a}`)
    ]);
    expect(new Set(SELF_RECOVERY_ACTIONS)).toEqual(fromCode);
    // funksjonen selv: hvert (verktøy, handling) i universet gir sant hvis og bare hvis nøkkelen står i listen
    const tools = ["owner_controls", "executive", "situations", "finance", "infra", "incidents", "gmail", "notes"];
    const actions = new Set<string>([...SAFETY_SWITCH_ACTIONS.map((key) => split(key)[1]), "freeze_connector", "unfreeze_connector", "revoke_credential", "pause", "resume", "degrade", "transition", "attempt_recovery", "send_email", "create_note"]);
    let checked = 0;
    for (const tool of tools) for (const action of actions) {
      checked += 1;
      expect(isSelfRecoveryAction(tool, action), `${tool}:${action}`).toBe(new Set(SELF_RECOVERY_ACTIONS).has(`${tool}:${action}`));
    }
    expect(checked).toBe(tools.length * actions.size);
  });

  it("listen overlapper aldri PC-1 (reservert kryss-enhet) eller en pengehandling (binding): en nødbryter kan ikke samtidig kreve et mål eller et beløp", () => {
    const pc1 = new Set(PC1_CROSS_ENTITY_ACTIONS.map((entry) => entry.replace(".", ":")));
    const bound = new Set(Object.keys(APPROVAL_BINDING_RULES).map((entry) => entry.replace(".", ":")));
    for (const key of SAFETY_SWITCH_ACTIONS) {
      expect(pc1.has(key), key).toBe(false);
      expect(bound.has(key), key).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// 2. resolveren (ren)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const base = (over: Partial<AuthorityResolveInput> = {}): AuthorityResolveInput => ({
  tenant_id: TENANT_A, tenant_control: "owner_sovereign", sovereign: true, delegated: false, auth_strength: "active", capability_class: "D", tool_id: "notes", action: "x", parameters: {},
  requester_roles: ["owner"], policy: null, policy_unreadable: false, approval_shape: "none", ...over
});
const withPolicy = (patch: (p: AuthorityPolicy) => void) => policyRecord(derivePolicy(OWNER_DEFAULT_POLICY, patch), 3, TENANT_A);

interface State { name: string; affects: ReadonlyArray<"B" | "C" | "D">; nonSovereignOnly?: boolean; input: Partial<AuthorityResolveInput> }
const STATES: State[] = [
  { name: "D = deny", affects: ["D"], input: { policy: withPolicy((p) => { p.classes.D = { authority: "deny", min_auth_strength: "passive" }; }) } },
  { name: "D = approval_only", affects: ["D"], input: { policy: withPolicy((p) => { p.classes.D = { authority: "approval_only", min_auth_strength: "passive" }; }) } },
  { name: "C = deny", affects: ["C"], input: { policy: withPolicy((p) => { p.classes.C = { authority: "deny", roles: [], min_auth_strength: "passive" }; }) } },
  { name: "B = deny", affects: ["B"], input: { policy: withPolicy((p) => { p.classes.B = { authority: "deny", roles: [], min_auth_strength: "passive" }; }) } },
  { name: "B/C krever rollen finance (innehaveren er eier)", affects: ["B", "C"], input: { policy: withPolicy((p) => { p.classes.B = { authority: "roles", roles: ["finance"], min_auth_strength: "passive" }; p.classes.C = { authority: "roles", roles: ["finance"], min_auth_strength: "passive" }; }) } },
  { name: "contract_min 2 (ikke-suveren klasse D krever v2)", affects: ["D"], nonSovereignOnly: true, input: { policy: withPolicy((p) => { p.approval.contract_min = 2; }) } },
  { name: "uleselig policyrad", affects: ["B", "C", "D"], input: { policy: null, policy_unreadable: true } },
  { name: "ekstern tenant uten policy", affects: ["B", "C", "D"], input: { tenant_control: "other", sovereign: false, policy: null } }
];

describe("2. resolveren: en sikkerhetsbryter hoppes over klasseregler og policyfeil (men ikke over PC-1, invalid_input, kun-lese og styrke)", () => {
  it("under HVER policytilstand (D deny/approval_only, C deny, B deny, rollekrav, kontraktskrav, uleselig rad, ekstern uten policy) er hver av de 37 bryterne `allow` i klasse B, C og D, for suveren og ikke-suveren; en vanlig handling i den påvirkede klassen er det ikke", () => {
    let safetyChecks = 0;
    let controlChecks = 0;
    for (const state of STATES) {
      for (const sovereign of [true, false]) {
        if (sovereign && state.input.tenant_control === "other") continue;
        for (const cls of ["B", "C", "D"] as const) {
          const input = { ...state.input, sovereign, capability_class: cls, requester_roles: ["owner"] };
          const affected = state.affects.includes(cls) && !(state.nonSovereignOnly === true && sovereign);
          const control = resolveAuthority(base({ ...input, tool_id: "notes", action: "x" }));
          if (affected) expect(control.decision, `kontroll ${state.name} ${cls} suveren=${sovereign}`).not.toBe("allow");
          else expect(control.decision, `kontroll ${state.name} ${cls} suveren=${sovereign}`).toBe("allow");
          controlChecks += 1;
          for (const key of SAFETY_SWITCH_ACTIONS) {
            const [tool_id, action] = split(key);
            const result = resolveAuthority(base({ ...input, tool_id, action }));
            expect(result.decision, `${key} ${state.name} ${cls} suveren=${sovereign}`).toBe("allow");
            expect(result.reasons, `${key} ${state.name}`).toEqual(["legacy_default"]);
            // ingen rollegrant og ingen krav om godkjenning for en bryter
            expect(result.grants_class_c, `${key} ${state.name}`).toBe(false);
            safetyChecks += 1;
          }
        }
      }
    }
    expect(safetyChecks).toBeGreaterThan(500);
    expect(controlChecks).toBeGreaterThan(40);
  });

  it("klasse A er uberørt (ingen klasseregler) og en uleselig policy gir fortsatt `policy_unreadable` for en VANLIG handling i B/C/D (kontrollen)", () => {
    for (const key of SAFETY_SWITCH_ACTIONS) {
      const [tool_id, action] = split(key);
      expect(resolveAuthority(base({ capability_class: "A", tool_id, action, policy: null, policy_unreadable: true })).decision, key).toBe("allow");
    }
    for (const cls of ["B", "C", "D"] as const) {
      expect(resolveAuthority(base({ capability_class: cls, policy: null, policy_unreadable: true })).reasons, cls).toEqual(["policy_unreadable"]);
      expect(resolveAuthority(base({ capability_class: cls, tenant_control: "other", sovereign: false })).reasons, cls).toEqual(["no_policy_external_tenant"]);
    }
  });

  it("det som GJELDER fortsatt: PC-1 (fremmed mål nektes, selv for en bryter), invalid_input, kun-lese-rollen og policyens styrkekrav", () => {
    for (const key of SAFETY_SWITCH_ACTIONS) {
      const [tool_id, action] = split(key);
      const cls = classOf(key) === "A" ? "B" : classOf(key);
      // PC-1: en bryter med en mål-tenant som ikke er identitetens egen er `cross_entity_not_listed` (ikke-listet handling kan aldri flytte noe mellom tenants)
      const pc1 = resolveAuthority(base({ capability_class: cls, tool_id, action, parameters: { target_tenant_id: TENANT_B } }));
      expect(pc1.decision, `${key} pc1`).toBe("deny");
      expect(pc1.reasons, `${key} pc1`).toContain("cross_entity_not_listed");
      // invalid_input (ukjent klasse)
      expect(resolveAuthority(base({ capability_class: "Z", tool_id, action })).reasons, `${key} invalid`).toEqual(["invalid_input"]);
      // kun-lese-rollen (typede roller kun viewer_auditor) kan aldri utføre en bryter i B+, med en lesbar policy
      const viewer = resolveAuthority(base({ capability_class: cls, tool_id, action, requester_roles: ["viewer_auditor"], sovereign: false, policy: policyRecord(OWNER_DEFAULT_POLICY, 1, TENANT_A) }));
      expect(viewer.decision, `${key} viewer`).toBe("deny");
      expect(viewer.reasons, `${key} viewer`).toEqual(["viewer_auditor_read_only"]);
    }
    // policyens styrkekrav: D krever `signed`. Fiks-runde 2 (dB-L3 b): STRAMMING (kill switch PÅ) nektes aldri av styrkekravet (en bremse må virke selv med redusert autentisering); FRIGJØRING (kill switch AV) følger det: en aktiv økt er for svak, en signert er nok
    const strict = withPolicy((p) => { p.classes.D = { authority: "legacy", min_auth_strength: "signed" }; });
    for (const key of KILL_SWITCH_ACTIONS) {
      const [tool_id, action] = split(key);
      const tightening = SAFETY_TIGHTENING_ACTIONS.includes(key);
      const active = resolveAuthority(base({ capability_class: "D", tool_id, action, policy: strict, auth_strength: "active" }));
      if (tightening) expect(active.decision, key).toBe("allow");
      else expect(active.reasons, key).toEqual(["auth_strength_insufficient"]);
      expect(resolveAuthority(base({ capability_class: "D", tool_id, action, policy: strict, auth_strength: "signed" })).decision, key).toBe("allow");
    }
  });

  it("en bryter med en uleselig rad og en viewer-rolle: uten en lesbar policy er det ingen klasseregler å evaluere, så legacy avgjør (kun-lese-rollen kan aldri bli suveren, så ingen autoritet vinnes)", () => {
    const result = resolveAuthority(base({ capability_class: "D", tool_id: "owner_controls", action: "deactivate_kill_switch", requester_roles: ["viewer_auditor"], sovereign: false, policy: null, policy_unreadable: true }));
    expect(result.decision).toBe("allow");
    expect(result.policy).toBeNull();
    expect(result.policy_version).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// 3. hele Policy Gateway (enforce, suveren eier)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("3. Policy Gateway i enforce: bryterne virker for den suverene eieren under en policy som ellers ville nektet dem", () => {
  const SCENARIOS: Array<{ name: string; policy: AuthorityPolicy | "unreadable"; blocksGeneric: ReadonlyArray<"B" | "C" | "D"> }> = [
    { name: "D = approval_only", policy: derivePolicy(OWNER_DEFAULT_POLICY, (p) => { p.classes.D = { authority: "approval_only", min_auth_strength: "passive" }; }), blocksGeneric: ["D"] },
    { name: "D = deny", policy: derivePolicy(OWNER_DEFAULT_POLICY, (p) => { p.classes.D = { authority: "deny", min_auth_strength: "passive" }; }), blocksGeneric: ["D"] },
    { name: "C = deny", policy: derivePolicy(OWNER_DEFAULT_POLICY, (p) => { p.classes.C = { authority: "deny", roles: [], min_auth_strength: "passive" }; }), blocksGeneric: ["C"] },
    { name: "uleselig policyrad", policy: "unreadable", blocksGeneric: ["B", "C", "D"] }
  ];

  it("kill-switch-aktivering/-deaktivering (`owner_controls.*`, `finance.*`, de fire `executive.*`), `restore_credential` og selvgjenoppretting gir ALLOW som uten authority v2; vanlige klasse C/D-handlinger nektes under samme policy", async () => {
    for (const scenario of SCENARIOS) {
      const world = makeWorld();
      if (scenario.policy === "unreadable") world.facts.setUnreadable(TENANT_A);
      else world.facts.setPolicy(policyRecord(scenario.policy, 1, TENANT_A));
      const off = world.policyGateway("off");
      const enforce = world.policyGateway("enforce");
      for (const toolCall of SAFETY_CALLS) {
        const request = { identity: world.identity(ACTORS.aOwner), toolCall };
        const expected = await off.authorize(request);
        const actual = await enforce.authorize(request);
        expect(expected.decision, `${scenario.name} ${toolCall.tool_id}.${toolCall.action} (off)`).toBe("ALLOW");
        expect(`${actual.decision} ${actual.reason}`, `${scenario.name} ${toolCall.tool_id}.${toolCall.action}`).toBe(`${expected.decision} ${expected.reason}`);
      }
      for (const cls of ["B", "C", "D"] as const) {
        const request = { identity: world.identity(ACTORS.aOwner), toolCall: GENERIC[cls] };
        expect((await off.authorize(request)).decision, `${scenario.name} ${cls} (off)`).toBe("ALLOW");
        const actual = await enforce.authorize(request);
        expect(actual.decision, `${scenario.name} ${cls} (enforce)`).toBe(scenario.blocksGeneric.includes(cls) ? "DENY" : "ALLOW");
        if (actual.decision === "DENY") expect(internalReason(enforce, actual), `${scenario.name} ${cls}`).toMatch(/^authority_v2_(policy_unreadable|class_denied_by_policy|policy_approval_only)$/);
      }
    }
  });

  it("ikke-suveren (system-rollen i eierens tenant) og ekstern tenant: oppførselen for en bryter er IDENTISK med `off` (legacy avgjør: klasse D krever en v1-godkjenning), aldri en v2-årsak", async () => {
    const world = makeWorld({ policyB: null });
    world.facts.setPolicy(policyRecord(derivePolicy(OWNER_DEFAULT_POLICY, (p) => { p.classes.D = { authority: "deny", min_auth_strength: "passive" }; p.classes.C = { authority: "deny", roles: [], min_auth_strength: "passive" }; }), 1, TENANT_A));
    const off = world.policyGateway("off");
    const enforce = world.policyGateway("enforce");
    for (const actor of [ACTORS.aOps, ACTORS.aFin, ACTORS.bOwner, ACTORS.bFin]) {
      for (const toolCall of SAFETY_CALLS) {
        const request = { identity: world.identity(actor), toolCall };
        const expected = await off.authorize(request);
        const actual = await enforce.authorize(request);
        expect(`${actual.decision} ${actual.reason}`, `${actor.key} ${toolCall.tool_id}.${toolCall.action}`).toBe(`${expected.decision} ${expected.reason}`);
        expect(internalReason(enforce, actual), `${actor.key} ${toolCall.action}`).not.toMatch(/^authority_v2_/);
      }
    }
  });

  it("kill switch AKTIV og en uleselig policyrad (reviewerens F1b): eieren kan fortsatt deaktivere bryteren og gjenopprette en credential; en vanlig handling stoppes av kill switchen som før", async () => {
    const world = makeWorld();
    world.facts.setUnreadable(TENANT_A);
    world.killSwitch.activate("test");
    const enforce = world.policyGateway("enforce");
    const owner = world.identity(ACTORS.aOwner);
    expect((await enforce.authorize({ identity: owner, toolCall: tc("owner_controls", "deactivate_kill_switch", "D") })).reason).toBe("class_d_sovereign_authority");
    expect((await enforce.authorize({ identity: owner, toolCall: tc("owner_controls", "restore_credential", "C") })).reason).toBe("class_c_sovereign_authority");
    expect((await enforce.authorize({ identity: owner, toolCall: tc("executive", "get_control_surface_status", "A") })).reason).toBe("class_a_read");
    expect((await enforce.authorize({ identity: owner, toolCall: GENERIC.B })).reason).toBe("kill_switch_active");
    // `activate_kill_switch` er IKKE selvgjenoppretting (kill switchen stopper den som alt annet), men er en bryter for v2: den nektes av kill-switch-sjekken, ikke av policyen
    expect((await enforce.authorize({ identity: owner, toolCall: tc("owner_controls", "activate_kill_switch", "D") })).reason).toBe("kill_switch_active");
  });

  it("PC-1 gjelder fortsatt for en bryter: en mål-tenant som ikke er eierens egen nektes (`cross_entity_not_listed`, grov kode utad), uavhengig av policyfeilen", async () => {
    const world = makeWorld();
    world.facts.setUnreadable(TENANT_A);
    const enforce = world.policyGateway("enforce");
    // med en uleselig rad kjenner resolveren ingen utvidelse, men en ikke-listet handling mot en annen tenant er alltid et avslag
    const result = await enforce.authorize({ identity: world.identity(ACTORS.aOwner), toolCall: tc("owner_controls", "deactivate_kill_switch", "D", { target_tenant_id: TENANT_B }) });
    expect(result).toMatchObject({ decision: "DENY", reason: "action_not_permitted" });
    expect(internalReason(enforce, result)).toBe("authority_v2_cross_entity_not_listed");
  });

  it("observe: ingen «ville nektet»-rader for bryterne (resolveren flagger dem ikke), men for vanlige handlinger under samme policy", async () => {
    const world = makeWorld();
    world.facts.setPolicy(policyRecord(derivePolicy(OWNER_DEFAULT_POLICY, (p) => { p.classes.D = { authority: "deny", min_auth_strength: "passive" }; }), 1, TENANT_A));
    const observe = world.policyGateway("observe");
    for (const toolCall of SAFETY_CALLS) await observe.authorize({ identity: world.identity(ACTORS.aOwner), toolCall });
    expect(world.audit.entries.filter((entry) => entry.type === AUTHORITY_AUDIT_TYPES.would_deny)).toHaveLength(0);
    await observe.authorize({ identity: world.identity(ACTORS.aOwner), toolCall: GENERIC.D });
    expect(world.audit.entries.filter((entry) => entry.type === AUTHORITY_AUDIT_TYPES.would_deny)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// 4. gaten: faktafeil og revisjon
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("4. gaten: en uleselig rad eller en faktakilde som feiler stopper ikke en bryter, og revisjonen viser det", () => {
  it("faktakilden kaster: en VANLIG handling nektes (`authority_v2_policy_unreadable`), en bryter går videre til legacy (ALLOW) og revisjonen har `authority.would_deny` (decision ALLOW), aldri `authority.denied`; faktafeilen telles", async () => {
    const world = makeWorld();
    world.facts.failWith = new Error("db_down");
    const gate = world.gate("enforce");
    const gateway = world.gatewayWith(gate);
    const owner = world.identity(ACTORS.aOwner);
    const generic = await gateway.authorize({ identity: owner, toolCall: GENERIC.D });
    expect(generic).toMatchObject({ decision: "DENY", reason: "action_not_permitted" });
    expect(internalReason(gateway, generic)).toBe("authority_v2_policy_unreadable");
    expect(world.audit.entries.map((entry) => `${entry.type}:${entry.decision}`)).toEqual(["authority.denied:DENY"]);
    const before = world.audit.entries.length;
    const safe = await gateway.authorize({ identity: owner, toolCall: tc("owner_controls", "deactivate_kill_switch", "D") });
    expect(`${safe.decision} ${safe.reason}`).toBe("ALLOW class_d_sovereign_authority");
    expect(world.audit.entries.slice(before).map((entry) => `${entry.type}:${entry.decision}:${entry.reason}`)).toEqual(["authority.would_deny:ALLOW:authority_v2_policy_unreadable"]);
    expect(world.audit.entries.slice(before)[0]?.payload).toEqual({ mode: "enforce", stage: "resolve", class: "D", policy_version: null, contract: "none", pc1: false, reasons: ["policy_unreadable"] });
    expect(gate.stats().fact_failures).toBe(2);
  });

  it("en uleselig policyrad: bryteren går videre, `authority.would_deny` skrives med de faste feltene; en VANLIG handling får `authority.denied`; klasse A skriver ingenting", async () => {
    const world = makeWorld();
    world.facts.setUnreadable(TENANT_A);
    const gateway = world.policyGateway("enforce");
    const owner = world.identity(ACTORS.aOwner);
    await gateway.authorize({ identity: owner, toolCall: tc("owner_controls", "restore_credential", "C") });
    await gateway.authorize({ identity: owner, toolCall: tc("owner_controls", "get_control_state", "A") });
    await gateway.authorize({ identity: owner, toolCall: GENERIC.C });
    expect(world.audit.entries.map((entry) => `${entry.type}:${entry.decision}:${entry.capability_class}:${entry.tool_id}.${entry.action}`)).toEqual([
      "authority.would_deny:ALLOW:C:owner_controls.restore_credential",
      "authority.denied:DENY:C:gmail.send_email"
    ]);
    expect(world.audit.entries[0]?.payload).toEqual({ mode: "enforce", stage: "resolve", class: "C", policy_version: null, contract: "none", pc1: false, reasons: ["policy_unreadable"] });
  });

  it("en lesbar policy gir ingen `would_deny`-rad for en bryter (kun en uleselig rad eller en faktafeil gjør det)", async () => {
    const world = makeWorld();
    world.facts.setPolicy(policyRecord(derivePolicy(OWNER_DEFAULT_POLICY, (p) => { p.classes.D = { authority: "deny", min_auth_strength: "passive" }; }), 1, TENANT_A));
    const gateway = world.policyGateway("enforce");
    for (const toolCall of SAFETY_CALLS) await gateway.authorize({ identity: world.identity(ACTORS.aOwner), toolCall });
    expect(world.audit.entries).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// 5. policyskjemaet
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("5. policyskjemaet: en sikkerhetsbryter kan aldri være en kryss-enhet-handling (PC-1 ville låst den)", () => {
  const withExtra = (tool_id: string, action: string): unknown => derivePolicy(OWNER_DEFAULT_POLICY, (p) => { p.cross_entity.extra_actions = [{ tool_id, action }]; });

  it("hver av de 37 bryterne avvises i `cross_entity.extra_actions` med en egen årsak; en vanlig handling er lov", () => {
    for (const key of SAFETY_SWITCH_ACTIONS) {
      const [tool_id, action] = split(key);
      expect(parseAuthorityPolicy(withExtra(tool_id, action)), key).toEqual({ ok: false, code: "policy_invalid" });
      const issues = AuthorityPolicySchema.safeParse(withExtra(tool_id, action));
      expect(issues.success, key).toBe(false);
      expect(JSON.stringify(issues.error?.issues), key).toContain("kryss_enhet_kan_ikke_vaere_sikkerhetsbryter");
    }
    expect(parseAuthorityPolicy(withExtra("crm", "share_contact")).ok).toBe(true);
    // et nært navn er en vanlig handling (eksakt treff; `freeze_connector` er en bryter fra og med fiks-runde 2, så en annen eier-handling brukes)
    expect(parseAuthorityPolicy(withExtra("owner_controls", "set_connector_credential")).ok).toBe(true);
    expect(parseAuthorityPolicy(withExtra("incidents", "transition")).ok).toBe(true);
  });
});
