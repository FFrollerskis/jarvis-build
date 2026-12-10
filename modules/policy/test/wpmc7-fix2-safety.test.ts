import { describe, expect, it } from "vitest";
import {
  AUTHORITY_AUDIT_TYPES,
  CONTAINMENT_ACTIONS,
  DIRECT_ROUTE_BRAKES,
  KILL_SWITCH_ACTIONS,
  OWNER_DEFAULT_POLICY,
  PC1_TARGET_TENANT_KEYS,
  SAFETY_SWITCH_ACTIONS,
  SAFETY_TIGHTENING_ACTIONS,
  SELF_RECOVERY_ACTIONS,
  isSafetySwitchAction,
  isSafetyTighteningAction,
  type JsonValue,
  type ToolCall
} from "@jarvis/contracts";
import { resolveAuthority, type AuthorityResolveInput } from "../src/index.ts";
import { ACTORS, TENANT_A, TENANT_B, derivePolicy, internalReason, makeWorld, policyRecord } from "./support/mc7-harness.ts";

/**
 * WP-MC7 fiks-runde 2 (D-497, leads beslutninger 1, 2, 4 og 5): (1) FIRE navngitte bryterlister (kill switch, selvgjenoppretting, direkte bremseruter, containment) pinnes ORDRETT og unionen er nøyaktig deres union, (2) STRAMMING (`SAFETY_TIGHTENING_ACTIONS`) nektes aldri av policyens
 * `min_auth_strength` mens FRIGJØRING og gjenoppretting følger den, (3) gaten (dB-L1): en bryter med en PC-1-relevant målnøkkel nektes lukket når faktakilden kaster, mens en bryter uten målnøkkel fortsatt virker uten fakta.
 */

const tc = (tool_id: string, action: string, capability_class: "A" | "B" | "C" | "D", parameters: Record<string, JsonValue> = {}): ToolCall => ({ tool_id, action, capability_class, parameters });
const split = (key: string): [string, string] => key.split(":") as [string, string];
/** Klassen bryteren har i produksjonsregisteret (samme regel som i `wpmc7-fix1-safety`): lesing = A, direkte infra-ruter og kortfrysing = B, kill switch = D, resten = C. */
const classOf = (key: string): "A" | "B" | "C" | "D" => {
  const [tool, action] = split(key);
  if (action.startsWith("get_")) return "A";
  if (tool === "infra" || key === "finance_wallester:freeze_card") return "B";
  if (action.endsWith("kill_switch")) return "D";
  return "C";
};

// HÅNDSKREVNE lister (aldri utledet av koden): en ny nøkkel i en av listene feller disse testene til noen har klassifisert den med vilje.
const KILL_LIST = [
  "owner_controls:activate_kill_switch", "owner_controls:deactivate_kill_switch", "executive:activate_kill_switch", "executive:deactivate_kill_switch",
  "executive:enable_finance_kill_switch", "executive:disable_finance_kill_switch", "finance:enable_kill_switch", "finance:disable_kill_switch"
];
const SELF_RECOVERY_LIST = [
  "owner_controls:get_control_state", "owner_controls:deactivate_kill_switch", "owner_controls:restore_credential", "executive:get_control_surface_status",
  "executive:deactivate_kill_switch", "executive:restore_credential", "situations:get_pause_state", "finance:get_kill_switch"
];
const DIRECT_LIST = ["infra:pause", "infra:resume", "infra:degrade"];
const CONTAINMENT_LIST = [
  "owner_controls:freeze_connector", "owner_controls:unfreeze_connector", "owner_controls:revoke_credential", "owner_controls:revoke_device", "owner_controls:revoke_all_devices",
  "executive:freeze_connector", "executive:unfreeze_connector", "executive:revoke_credential", "executive:revoke_device", "executive:revoke_all_devices", "executive:pause_domain", "executive:resume_domain", "executive:revoke_autonomy_binding",
  "situations:pause_domain", "situations:unpause_domain", "situations:pause_all", "situations:unpause_all", "situations:clear_autonomy_policy",
  "finance_wallester:freeze_card", "finance_wallester:unfreeze_card"
];
const TIGHTENING_LIST = [
  "owner_controls:activate_kill_switch", "executive:activate_kill_switch", "executive:enable_finance_kill_switch", "finance:enable_kill_switch",
  "infra:pause", "infra:degrade",
  "owner_controls:freeze_connector", "executive:freeze_connector", "owner_controls:revoke_credential", "executive:revoke_credential", "owner_controls:revoke_device", "executive:revoke_device",
  "owner_controls:revoke_all_devices", "executive:revoke_all_devices", "executive:pause_domain", "situations:pause_domain", "situations:pause_all", "situations:clear_autonomy_policy", "finance_wallester:freeze_card", "executive:revoke_autonomy_binding"
];
/** FRIGJØRING og gjenoppretting: følger policyens styrkekrav. */
const RELEASE_LIST = [
  "owner_controls:deactivate_kill_switch", "executive:deactivate_kill_switch", "executive:disable_finance_kill_switch", "finance:disable_kill_switch",
  "owner_controls:restore_credential", "executive:restore_credential", "infra:resume",
  "owner_controls:unfreeze_connector", "executive:unfreeze_connector", "executive:resume_domain", "situations:unpause_domain", "situations:unpause_all", "finance_wallester:unfreeze_card"
];
/** Lesing av bremsetilstand (klasse A): ingen klasseregler og ingen styrkekrav. */
const READ_LIST = ["owner_controls:get_control_state", "executive:get_control_surface_status", "situations:get_pause_state", "finance:get_kill_switch"];

const sorted = (list: readonly string[]): string[] => [...list].sort();

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// 1. de fire listene, unionen og stramming/frigjøring
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("fiks-runde 2 (1): de fire navngitte listene pinnes ordrett, og SAFETY_SWITCH_ACTIONS er nøyaktig unionen", () => {
  it("hver liste er nøyaktig sin håndskrevne rekkefølge (kill switch 8, selvgjenoppretting 8, direkte bremseruter 3, containment 20, stramming 20), og alle er frosne", () => {
    expect([...KILL_SWITCH_ACTIONS]).toEqual(KILL_LIST);
    expect([...SELF_RECOVERY_ACTIONS]).toEqual(SELF_RECOVERY_LIST);
    expect([...DIRECT_ROUTE_BRAKES]).toEqual(DIRECT_LIST);
    expect([...CONTAINMENT_ACTIONS]).toEqual(CONTAINMENT_LIST);
    expect([...SAFETY_TIGHTENING_ACTIONS]).toEqual(TIGHTENING_LIST);
    for (const list of [DIRECT_ROUTE_BRAKES, CONTAINMENT_ACTIONS, SAFETY_TIGHTENING_ACTIONS]) {
      expect(Object.isFrozen(list)).toBe(true);
      expect(() => (list as string[]).push("x:y")).toThrow();
      expect(new Set(list).size, "ingen duplikater").toBe(list.length);
      for (const key of list) expect(key.split(":"), key).toHaveLength(2);
    }
  });

  it("SAFETY_SWITCH_ACTIONS = kill switch ∪ selvgjenoppretting ∪ direkte bremseruter ∪ containment: 37 distinkte nøkler, og de to nøklene som står i to lister (`deactivate_kill_switch` for eier og executive) telles én gang", () => {
    const union = new Set<string>([...KILL_LIST, ...SELF_RECOVERY_LIST, ...DIRECT_LIST, ...CONTAINMENT_LIST]);
    expect(union.size).toBe(37);
    expect(sorted(SAFETY_SWITCH_ACTIONS)).toEqual(sorted([...union]));
    expect(SAFETY_SWITCH_ACTIONS).toHaveLength(37);
    const overlap = KILL_LIST.filter((key) => SELF_RECOVERY_LIST.includes(key));
    expect(overlap).toEqual(["owner_controls:deactivate_kill_switch", "executive:deactivate_kill_switch"]);
    // de tre øvrige listene overlapper ikke noen av de to første (en direkte rute er aldri et registerverktøy, og containment har egne handlinger)
    for (const key of [...DIRECT_LIST, ...CONTAINMENT_LIST]) {
      expect(KILL_LIST.includes(key) || SELF_RECOVERY_LIST.includes(key), key).toBe(false);
    }
    for (const key of DIRECT_LIST) expect(CONTAINMENT_LIST.includes(key), key).toBe(false);
    // en bryter i unionen kommer fra nøyaktig de listene som er navngitt
    for (const key of SAFETY_SWITCH_ACTIONS) expect([KILL_LIST, SELF_RECOVERY_LIST, DIRECT_LIST, CONTAINMENT_LIST].some((list) => list.includes(key)), key).toBe(true);
  });

  it("HVER bryter er nøyaktig én av stramming, frigjøring/gjenoppretting eller lesing (håndskrevne lister, parvis disjunkte), og stramming er en delmengde av unionen", () => {
    const parts = [TIGHTENING_LIST, RELEASE_LIST, READ_LIST];
    expect(TIGHTENING_LIST).toHaveLength(20);
    expect(RELEASE_LIST).toHaveLength(13);
    expect(READ_LIST).toHaveLength(4);
    const merged = parts.flat();
    expect(new Set(merged).size, "parvis disjunkte").toBe(merged.length);
    expect(sorted(merged)).toEqual(sorted(SAFETY_SWITCH_ACTIONS));
    for (const key of SAFETY_TIGHTENING_ACTIONS) expect(SAFETY_SWITCH_ACTIONS, key).toContain(key);
    for (const key of SAFETY_SWITCH_ACTIONS) expect(isSafetyTighteningAction(split(key)[0], split(key)[1]), key).toBe(TIGHTENING_LIST.includes(key));
    // en lesing er aldri stramming, og enhver `activate_`/`enable_`/`pause`/`freeze`/`revoke`/`degrade`/`clear_` er stramming, aldri frigjøring (`clear_autonomy_policy` fjerner autonomi-bindingen: fiks-runde 3, dB2-1)
    for (const key of READ_LIST) expect(isSafetyTighteningAction(split(key)[0], split(key)[1]), key).toBe(false);
    for (const key of RELEASE_LIST) expect(/^(activate_|enable_|pause|freeze|revoke|degrade|clear_)/.test(split(key)[1]), key).toBe(false);
    for (const key of TIGHTENING_LIST) expect(/^(activate_|enable_|pause|freeze|revoke|degrade|clear_)/.test(split(key)[1]), key).toBe(true);
  });

  it("`isSafetyTighteningAction` er et EKSAKT treff (som `isSafetySwitchAction`): varianter, nære navn, prototype-navn og ikke-strenger er aldri stramming", () => {
    for (const [tool, action] of [
      ["owner_controls", "activate_kill_switch_now"], ["Owner_Controls", "activate_kill_switch"], ["owner_controls", "ACTIVATE_KILL_SWITCH"], ["owner_controls ", "activate_kill_switch"],
      ["infra", "Pause"], ["infra", "pause "], ["infra", "pauses"], ["infra:", "pause"], ["", ""], ["constructor", "toString"], ["__proto__", "pause"], ["infra", "attempt_recovery"], ["incidents", "transition"]
    ] as const) {
      expect(isSafetyTighteningAction(tool, action), `${tool}:${action}`).toBe(false);
    }
    expect(isSafetyTighteningAction(undefined as unknown as string, "pause")).toBe(false);
    expect(isSafetyTighteningAction("infra", 5 as unknown as string)).toBe(false);
    // `incidents:transition` er BEVISST ikke en bryter (lead-beslutning: reversibel hendelseslivssyklus; føres DELVIS i runbook), og eierens `set_connector_credential`/`test_connector` er vanlige handlinger
    for (const [tool, action] of [["incidents", "transition"], ["infra", "attempt_recovery"], ["owner_controls", "set_connector_credential"], ["owner_controls", "test_connector"], ["executive", "cancel_task"]] as const) {
      expect(isSafetySwitchAction(tool, action), `${tool}:${action}`).toBe(false);
    }
  });

  it("fiks-runde 3 (dB2-3, K01/K02: reviewerens overlevende mutanter): typevaktene stenger tvang til streng: en liste eller et objekt hvis `toString()` gir et ekte navn er ALDRI en bryter eller en stramming (malstrengen ville ellers satt det sammen til `infra:pause`), mens de samme strengene er det", () => {
    const lookalike = (text: string): { toString: () => string } => ({ toString: () => text });
    // kontroll (testen er ikke tom): de ekte strengene er både bryter og stramming
    expect(isSafetySwitchAction("infra", "pause")).toBe(true);
    expect(isSafetyTighteningAction("infra", "pause")).toBe(true);
    const nonStrings: Array<[unknown, unknown]> = [
      [["infra"], "pause"], ["infra", ["pause"]], [["infra"], ["pause"]],
      [lookalike("infra"), "pause"], ["infra", lookalike("pause")], [lookalike("infra"), lookalike("pause")]
    ];
    for (const [tool, action] of nonStrings) {
      const label = `${Array.isArray(tool) ? "liste" : typeof tool} / ${Array.isArray(action) ? "liste" : typeof action}`;
      expect(isSafetySwitchAction(tool as never, action as never), `bryter: ${label}`).toBe(false);
      expect(isSafetyTighteningAction(tool as never, action as never), `stramming: ${label}`).toBe(false);
    }
  });

  it("fiks-runde 3 (dB2-1): `situations:clear_autonomy_policy` er en bryter OG en stramming (det nøstede kallet bak `executive:revoke_autonomy_binding`); opprettelse eller lesing av autonomi-bindinger er det IKKE (`set_autonomy_policy` gir autonomi, `list_autonomy_policies` er en vanlig lesing), og verktøyet er eksakt `situations`", () => {
    expect(isSafetySwitchAction("situations", "clear_autonomy_policy")).toBe(true);
    expect(isSafetyTighteningAction("situations", "clear_autonomy_policy")).toBe(true);
    expect(CONTAINMENT_ACTIONS).toContain("situations:clear_autonomy_policy");
    for (const [tool, action] of [
      ["situations", "set_autonomy_policy"], ["situations", "list_autonomy_policies"], ["situations", "clear_autonomy_policies"], ["situations", "clear_autonomy"], ["situations", "release_stuck_act_claim"],
      ["executive", "clear_autonomy_policy"], ["executive", "set_autonomy_policy"], ["owner_controls", "clear_autonomy_policy"], ["Situations", "clear_autonomy_policy"], ["situations ", "clear_autonomy_policy"]
    ] as const) {
      expect(isSafetySwitchAction(tool, action), `${tool}:${action}`).toBe(false);
      expect(isSafetyTighteningAction(tool, action), `${tool}:${action}`).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// 2. resolveren: stramming vs frigjøring mot policyens styrkekrav
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const base = (over: Partial<AuthorityResolveInput> = {}): AuthorityResolveInput => ({
  tenant_id: TENANT_A, tenant_control: "owner_sovereign", sovereign: true, delegated: false, auth_strength: "active", capability_class: "D", tool_id: "notes", action: "x", parameters: {},
  requester_roles: ["owner"], policy: null, policy_unreadable: false, approval_shape: "none", ...over
});
const STRENGTHS = ["passive", "active", "signed"] as const;
const RANK: Record<(typeof STRENGTHS)[number], number> = { passive: 0, active: 1, signed: 2 };
const needing = (need: (typeof STRENGTHS)[number]) => policyRecord(derivePolicy(OWNER_DEFAULT_POLICY, (p) => {
  p.classes.B.min_auth_strength = need;
  p.classes.C.min_auth_strength = need;
  p.classes.D.min_auth_strength = need;
}), 4, TENANT_A);

describe("fiks-runde 2 (4): policyens `min_auth_strength` nekter aldri en STRAMMING, men gjelder frigjøring og gjenoppretting", () => {
  it("matrise over ALLE 37 brytere x kravet (passive/active/signed) x økta (passive/active/signed) x suveren/ikke-suveren: stramming og lesing er alltid `allow`; frigjøring er `allow` bare når økta er sterk nok, ellers nøyaktig `auth_strength_insufficient`", () => {
    let checked = 0;
    for (const key of SAFETY_SWITCH_ACTIONS) {
      const [tool_id, action] = split(key);
      const cls = classOf(key);
      for (const need of STRENGTHS) for (const have of STRENGTHS) for (const sovereign of [true, false]) {
        const result = resolveAuthority(base({ capability_class: cls, tool_id, action, auth_strength: have, sovereign, policy: needing(need) }));
        const label = `${key} krav=${need} økt=${have} suveren=${sovereign}`;
        const weak = RANK[have] < RANK[need];
        if (TIGHTENING_LIST.includes(key) || READ_LIST.includes(key) || !weak) {
          expect(result.decision, label).toBe("allow");
          expect(result.reasons, label).toEqual(["legacy_default"]);
        } else {
          expect(result.decision, label).toBe("deny");
          expect(result.reasons, label).toEqual(["auth_strength_insufficient"]);
        }
        checked += 1;
      }
    }
    expect(checked).toBe(37 * 3 * 3 * 2);
  });

  it("kontroll (matrisen er ikke tom): en VANLIG handling i hver klasse B/C/D med for svak økt er `auth_strength_insufficient`, og en stramming nektes fortsatt av alt annet (PC-1, ugyldig input) selv med svak økt", () => {
    for (const cls of ["B", "C", "D"] as const) {
      const result = resolveAuthority(base({ capability_class: cls, tool_id: "notes", action: "x", auth_strength: "passive", policy: needing("signed") }));
      expect(result.reasons, cls).toEqual(["auth_strength_insufficient"]);
    }
    for (const key of TIGHTENING_LIST) {
      const [tool_id, action] = split(key);
      const cls = classOf(key) === "A" ? "B" : classOf(key);
      const pc1 = resolveAuthority(base({ capability_class: cls, tool_id, action, auth_strength: "passive", policy: needing("signed"), parameters: { target_tenant_id: TENANT_B } }));
      expect(pc1.decision, key).toBe("deny");
      expect(pc1.reasons, key).toEqual(["cross_entity_not_listed"]);
      expect(resolveAuthority(base({ capability_class: "Z", tool_id, action, auth_strength: "passive", policy: needing("signed") })).reasons, key).toEqual(["invalid_input"]);
      const viewer = resolveAuthority(base({ capability_class: cls, tool_id, action, auth_strength: "passive", requester_roles: ["viewer_auditor"], sovereign: false, policy: needing("signed") }));
      expect(viewer.reasons, key).toEqual(["viewer_auditor_read_only"]);
    }
  });

  it("ukjent økt-styrke er `invalid_input` også for en stramming (unntaket gjelder kun et kjent, for svakt nivå)", () => {
    for (const key of TIGHTENING_LIST) {
      const [tool_id, action] = split(key);
      expect(resolveAuthority(base({ capability_class: classOf(key) === "A" ? "B" : classOf(key), tool_id, action, auth_strength: "root" as never, policy: needing("signed") })).reasons, key).toEqual(["invalid_input"]);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// 3. Policy Gateway (enforce og observe) og styrkekravet
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("fiks-runde 2 (4): hele Policy Gateway med en policy som krever `signed` og en aktiv økt", () => {
  const strictPolicy = derivePolicy(OWNER_DEFAULT_POLICY, (p) => {
    p.classes.B.min_auth_strength = "signed";
    p.classes.C.min_auth_strength = "signed";
    p.classes.D.min_auth_strength = "signed";
  });

  it("enforce: hver stramming gir samme svar som uten authority v2 (ALLOW), hver frigjøring gir `reauthorization_required` (intern `authority_v2_auth_strength_insufficient`), og lesing er ALLOW", async () => {
    const world = makeWorld();
    world.facts.setPolicy(policyRecord(strictPolicy, 1, TENANT_A));
    const off = world.policyGateway("off");
    const enforce = world.policyGateway("enforce");
    let tightened = 0;
    let released = 0;
    for (const key of SAFETY_SWITCH_ACTIONS) {
      const [tool_id, action] = split(key);
      const toolCall = tc(tool_id, action, classOf(key));
      const request = { identity: world.identity(ACTORS.aOwner, { auth_strength: "active" }), toolCall };
      const expected = await off.authorize(request);
      expect(expected.decision, `${key} (off)`).toBe("ALLOW");
      const actual = await enforce.authorize(request);
      if (RELEASE_LIST.includes(key)) {
        expect(actual, key).toMatchObject({ decision: "DENY", reason: "reauthorization_required" });
        expect(internalReason(enforce, actual), key).toBe("authority_v2_auth_strength_insufficient");
        released += 1;
      } else {
        expect(`${actual.decision} ${actual.reason}`, key).toBe(`${expected.decision} ${expected.reason}`);
        tightened += TIGHTENING_LIST.includes(key) ? 1 : 0;
      }
    }
    expect(tightened).toBe(20);
    expect(released).toBe(13);
    // kontroll: en vanlig handling nektes av samme krav
    expect(await enforce.authorize({ identity: world.identity(ACTORS.aOwner, { auth_strength: "active" }), toolCall: tc("gmail", "send_email", "C") })).toMatchObject({ decision: "DENY", reason: "reauthorization_required" });
  });

  it("enforce: en signert økt gir ALLOW også for frigjøring (kravet er oppfylt)", async () => {
    const world = makeWorld();
    world.facts.setPolicy(policyRecord(strictPolicy, 1, TENANT_A));
    const enforce = world.policyGateway("enforce");
    for (const key of RELEASE_LIST) {
      const [tool_id, action] = split(key);
      const result = await enforce.authorize({ identity: world.identity(ACTORS.aOwner, { auth_strength: "signed" }), toolCall: tc(tool_id, action, classOf(key)) });
      expect(result.decision, key).toBe("ALLOW");
    }
  });

  it("observe: en stramming gir ingen «ville nektet»-rad (v2 ville tillatt den), en frigjøring gir `authority.would_deny` med `auth_strength_insufficient`; atferden er uendret (ALLOW)", async () => {
    const world = makeWorld();
    world.facts.setPolicy(policyRecord(strictPolicy, 1, TENANT_A));
    const observe = world.policyGateway("observe");
    for (const key of TIGHTENING_LIST) {
      const [tool_id, action] = split(key);
      const result = await observe.authorize({ identity: world.identity(ACTORS.aOwner, { auth_strength: "active" }), toolCall: tc(tool_id, action, classOf(key)) });
      expect(result.decision, key).toBe("ALLOW");
    }
    expect(world.audit.entries, "ingen rader for stramming").toHaveLength(0);
    for (const key of RELEASE_LIST) {
      const [tool_id, action] = split(key);
      const result = await observe.authorize({ identity: world.identity(ACTORS.aOwner, { auth_strength: "active" }), toolCall: tc(tool_id, action, classOf(key)) });
      expect(result.decision, key).toBe("ALLOW");
    }
    expect(world.audit.entries.map((entry) => `${entry.type}:${entry.decision}:${entry.reason}`)).toEqual(RELEASE_LIST.map(() => "authority.would_deny:ALLOW:authority_v2_auth_strength_insufficient"));
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// 4. gaten (dB-L1): PC-1 lukket ved faktafeil for en bryter med målnøkkel
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("fiks-runde 2 (5, dB-L1): PC-1 for en bryter når faktakilden KASTER", () => {
  it("reviewerens funn: en bryter med en fremmed mål-tenant nektes lukket (`action_not_permitted`, intern `authority_v2_policy_unreadable`) både med lesbare fakta (PC-1-avslag) og når faktakilden kaster", async () => {
    const world = makeWorld();
    const target = tc("owner_controls", "deactivate_kill_switch", "D", { target_tenant_id: TENANT_B });
    const readable = world.policyGateway("enforce");
    const ok = await readable.authorize({ identity: world.identity(ACTORS.aOwner), toolCall: target });
    expect(ok).toMatchObject({ decision: "DENY", reason: "action_not_permitted" });
    expect(internalReason(readable, ok)).toBe("authority_v2_cross_entity_not_listed");
    world.facts.failWith = new Error("db_down");
    const gate = world.gate("enforce");
    const failing = world.gatewayWith(gate);
    const closed = await failing.authorize({ identity: world.identity(ACTORS.aOwner), toolCall: target });
    expect(closed).toMatchObject({ decision: "DENY", reason: "action_not_permitted" });
    expect(internalReason(failing, closed)).toBe("authority_v2_policy_unreadable");
    expect(gate.stats().fact_failures).toBe(1);
    expect(world.audit.entries.map((entry) => `${entry.type}:${entry.decision}:${entry.reason}`)).toEqual(["authority.denied:DENY:authority_v2_cross_entity_not_listed", "authority.denied:DENY:authority_v2_policy_unreadable"]);
  });

  it("ALLE 37 brytere (alle klasser) med en fremmed mål-tenant og en faktakilde som kaster: DENY, én `authority.denied`-rad, faktafeilen telles; observe lar legacy avgjøre (ALLOW) med en `would_deny`-rad", async () => {
    for (const key of SAFETY_SWITCH_ACTIONS) {
      const [tool_id, action] = split(key);
      const toolCall = tc(tool_id, action, classOf(key), { target_tenant_id: TENANT_B });
      const world = makeWorld();
      world.facts.failWith = new Error("db_down");
      const gate = world.gate("enforce");
      const gateway = world.gatewayWith(gate);
      const result = await gateway.authorize({ identity: world.identity(ACTORS.aOwner), toolCall });
      expect(result, key).toMatchObject({ decision: "DENY", reason: "action_not_permitted" });
      expect(internalReason(gateway, result), key).toBe("authority_v2_policy_unreadable");
      expect(world.audit.entries.map((entry) => `${entry.type}:${entry.decision}`), key).toEqual(["authority.denied:DENY"]);
      expect(gate.stats().fact_failures, key).toBe(1);

      const observeWorld = makeWorld();
      observeWorld.facts.failWith = new Error("db_down");
      const observe = observeWorld.policyGateway("observe");
      const off = observeWorld.policyGateway("off");
      const request = { identity: observeWorld.identity(ACTORS.aOwner), toolCall };
      const expected = await off.authorize(request);
      const actual = await observe.authorize(request);
      expect(`${actual.decision} ${actual.reason}`, `${key} observe`).toBe(`${expected.decision} ${expected.reason}`);
      expect(observeWorld.audit.entries.map((entry) => `${entry.type}:${entry.decision}:${entry.reason}`), `${key} observe`).toEqual(["authority.would_deny:ALLOW:authority_v2_policy_unreadable"]);
    }
  });

  it("hver av de fem mål-nøklene (`PC1_TARGET_TENANT_KEYS`), en ugyldig verdi og to motstridende nøkler: en bryter nektes lukket når faktakilden kaster", async () => {
    expect([...PC1_TARGET_TENANT_KEYS]).toEqual(["target_tenant_id", "destination_tenant_id", "counterparty_tenant_id", "to_tenant_id", "recipient_tenant_id"]);
    const variants: Array<[string, Record<string, JsonValue>]> = [
      ...PC1_TARGET_TENANT_KEYS.map((name): [string, Record<string, JsonValue>] => [`nøkkel ${name}`, { [name]: TENANT_B }]),
      ["ugyldig verdi (tall)", { target_tenant_id: 5 }],
      ["ugyldig verdi (tom streng)", { to_tenant_id: "" }],
      ["motstridende nøkler", { target_tenant_id: TENANT_B, recipient_tenant_id: "tenant-c" }]
    ];
    for (const [name, parameters] of variants) {
      const world = makeWorld();
      world.facts.failWith = new Error("db_down");
      const gateway = world.policyGateway("enforce");
      const result = await gateway.authorize({ identity: world.identity(ACTORS.aOwner), toolCall: tc("executive", "pause_domain", "C", parameters) });
      expect(result, name).toMatchObject({ decision: "DENY", reason: "action_not_permitted" });
      expect(internalReason(gateway, result), name).toBe("authority_v2_policy_unreadable");
    }
  });

  it("en bryter UTEN målnøkkel virker fortsatt uten fakta (ingen regresjon): ALLOW som uten authority v2, `would_deny` (ALLOW) for klasse B+ og ingenting for klasse A (fakta leses ikke); målnøkkelen satt til eierens EGEN tenant er heller ikke PC-1-relevant", async () => {
    for (const parameters of [{}, { reason: "x" }, { target_tenant_id: TENANT_A }, { to_tenant_id: TENANT_A, recipient_tenant_id: TENANT_A }] as Array<Record<string, JsonValue>>) {
      for (const key of SAFETY_SWITCH_ACTIONS) {
        const [tool_id, action] = split(key);
        const cls = classOf(key);
        const world = makeWorld();
        world.facts.failWith = new Error("db_down");
        const gate = world.gate("enforce");
        const gateway = world.gatewayWith(gate);
        const off = world.policyGateway("off");
        const request = { identity: world.identity(ACTORS.aOwner), toolCall: tc(tool_id, action, cls, parameters) };
        const expected = await off.authorize(request);
        const actual = await gateway.authorize(request);
        const label = `${key} ${JSON.stringify(parameters)}`;
        expect(expected.decision, label).toBe("ALLOW");
        expect(`${actual.decision} ${actual.reason}`, label).toBe(`${expected.decision} ${expected.reason}`);
        if (cls === "A") {
          expect(world.audit.entries, label).toHaveLength(0);
          expect(gate.stats().fact_failures, label).toBe(0);
        } else {
          expect(world.audit.entries.map((entry) => `${entry.type}:${entry.decision}:${entry.reason}`), label).toEqual(["authority.would_deny:ALLOW:authority_v2_policy_unreadable"]);
          expect(gate.stats().fact_failures, label).toBe(1);
        }
      }
    }
  });

  it("kontroll: en VANLIG handling (uten målnøkkel og med) nektes fortsatt lukket når faktakilden kaster, og en nær-bryter (`incidents:transition`, `infra:attempt_recovery`) er ikke en bryter", async () => {
    for (const toolCall of [tc("notes", "create_note", "B"), tc("gmail", "send_email", "C", { target_tenant_id: TENANT_B }), tc("incidents", "transition", "B"), tc("infra", "attempt_recovery", "B"), tc("owner_controls", "set_connector_credential", "D")]) {
      const world = makeWorld();
      world.facts.failWith = new Error("db_down");
      const gateway = world.policyGateway("enforce");
      const result = await gateway.authorize({ identity: world.identity(ACTORS.aOwner), toolCall });
      expect(result, `${toolCall.tool_id}.${toolCall.action}`).toMatchObject({ decision: "DENY", reason: "action_not_permitted" });
      expect(internalReason(gateway, result)).toBe("authority_v2_policy_unreadable");
    }
  });

  it("GT2 (reviewerens overlevende mutant, `gate.ts` `cls !== \"A\"`): en klasse A selvgjenopprettingslesing med en fremmed mål-tenant nektes (faktakilden kaster og lesbare fakta), og med en uleselig policyrad skriver den KUN `authority.denied` (aldri en ekstra `would_deny`-rad, som en klasse B+-bryter får); klasse C får begge", async () => {
    const readCall = tc("owner_controls", "get_control_state", "A", { target_tenant_id: TENANT_B });
    // faktakilden kaster
    const failingWorld = makeWorld();
    failingWorld.facts.failWith = new Error("db_down");
    const failing = failingWorld.policyGateway("enforce");
    expect(await failing.authorize({ identity: failingWorld.identity(ACTORS.aOwner), toolCall: readCall })).toMatchObject({ decision: "DENY", reason: "action_not_permitted" });
    // uleselig policyrad, klasse A: kun avslagsraden
    const unreadable = makeWorld();
    unreadable.facts.setUnreadable(TENANT_A);
    const gateway = unreadable.policyGateway("enforce");
    const denied = await gateway.authorize({ identity: unreadable.identity(ACTORS.aOwner), toolCall: readCall });
    expect(denied).toMatchObject({ decision: "DENY", reason: "action_not_permitted" });
    expect(internalReason(gateway, denied)).toBe("authority_v2_cross_entity_not_listed");
    expect(unreadable.audit.entries.map((entry) => `${entry.type}:${entry.decision}:${entry.capability_class}:${entry.reason}`)).toEqual(["authority.denied:DENY:A:authority_v2_cross_entity_not_listed"]);
    // klasse C (en ekte bryter i B+): «ville nektet»-raden for den uleselige raden FØR avslaget
    const writeWorld = makeWorld();
    writeWorld.facts.setUnreadable(TENANT_A);
    const writeGateway = writeWorld.policyGateway("enforce");
    const writeDenied = await writeGateway.authorize({ identity: writeWorld.identity(ACTORS.aOwner), toolCall: tc("owner_controls", "restore_credential", "C", { target_tenant_id: TENANT_B }) });
    expect(writeDenied).toMatchObject({ decision: "DENY", reason: "action_not_permitted" });
    expect(writeWorld.audit.entries.map((entry) => `${entry.type}:${entry.decision}:${entry.capability_class}:${entry.reason}`)).toEqual([
      "authority.would_deny:ALLOW:C:authority_v2_policy_unreadable",
      "authority.denied:DENY:C:authority_v2_cross_entity_not_listed"
    ]);
    expect(AUTHORITY_AUDIT_TYPES.would_deny).toBe("authority.would_deny");
  });

  it("en bryter med en målnøkkel og LESBARE fakta er uendret: en fremmed mål-tenant nektes av resolveren (`cross_entity_not_listed`), eierens egen tenant slipper gjennom til legacy", async () => {
    for (const key of SAFETY_SWITCH_ACTIONS) {
      const [tool_id, action] = split(key);
      const world = makeWorld();
      const gateway = world.policyGateway("enforce");
      const foreign = await gateway.authorize({ identity: world.identity(ACTORS.aOwner), toolCall: tc(tool_id, action, classOf(key), { target_tenant_id: TENANT_B }) });
      expect(foreign, key).toMatchObject({ decision: "DENY", reason: "action_not_permitted" });
      expect(internalReason(gateway, foreign), key).toBe("authority_v2_cross_entity_not_listed");
      const own = await gateway.authorize({ identity: world.identity(ACTORS.aOwner), toolCall: tc(tool_id, action, classOf(key), { target_tenant_id: TENANT_A }) });
      expect(own.decision, key).toBe("ALLOW");
    }
  });
});
