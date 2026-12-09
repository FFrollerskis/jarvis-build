import { describe, expect, it } from "vitest";
import {
  EXTERNAL_TENANT_POLICY_TEMPLATE,
  IMPLICIT_POLICY_VERSION,
  OWNER_DEFAULT_POLICY,
  authorityPolicyDigest,
  type AuthorityPolicy,
  type AuthorityPolicyRecord,
  type AuthorityReason,
  type JsonValue
} from "@jarvis/contracts";
import { resolveApprover, resolveAuthority, type ApprovalShape, type AuthorityResolveInput, type TenantControl } from "../src/index.ts";
import { derivePolicy } from "./support/mc7-harness.ts";

/**
 * WP-MC7 K4: AuthorityResolver (ren). (A) håndskrevne rader for hver regel, (B) en UTTØMMENDE kartesisk tabell (tenant-type x suverenitet x delegasjon x klasse x styrke x roller x policy x godkjenningsform x PC-1) mot et uavhengig,
 * deklarativt orakel skrevet i testen (ikke en kopi av resolverens kode), (C) godkjenner-siden (rolle, terskler, grenser, distinct-device).
 */

const record = (policy: AuthorityPolicy, version = 3, tenant = "tenant-a"): AuthorityPolicyRecord => ({ tenant_id: tenant, version, policy, policy_digest: authorityPolicyDigest(policy) });
const asPolicy = (patch: (p: AuthorityPolicy) => void): AuthorityPolicy => derivePolicy(OWNER_DEFAULT_POLICY, patch);

const base = (over: Partial<AuthorityResolveInput> = {}): AuthorityResolveInput => ({
  tenant_id: "tenant-a", tenant_control: "owner_sovereign", sovereign: true, delegated: false, auth_strength: "active", capability_class: "B", tool_id: "notes", action: "create", parameters: {},
  requester_roles: ["owner"], policy: null, policy_unreadable: false, approval_shape: "none", ...over
});
const reasons = (over: Partial<AuthorityResolveInput>): readonly AuthorityReason[] => resolveAuthority(base(over)).reasons;
const decision = (over: Partial<AuthorityResolveInput>): string => resolveAuthority(base(over)).decision;

const PAYMENT = { tool_id: "finance", action: "submit_payment_intent" };
const goodPayment = { payment_intent_id: "pi-1", expected_amount_ore: 12_500, expected_currency: "NOK", expected_recipient: "b".repeat(64) } as Record<string, JsonValue>;

describe("A. håndskrevne rader", () => {
  it("ugyldig input er alltid DENY `invalid_input` (ukjent klasse/styrke/modus/form, tom id, ikke-liste, delegert suveren)", () => {
    const bad: Array<Partial<AuthorityResolveInput>> = [
      { capability_class: "E" }, { capability_class: undefined }, { capability_class: 5 }, { auth_strength: "strong" }, { auth_strength: undefined }, { tenant_control: "x" as TenantControl }, { approval_shape: "v3" as ApprovalShape },
      { tenant_id: "" }, { tool_id: "" }, { action: "" }, { requester_roles: "owner" as unknown as string[] }, { parameters: null as unknown as Record<string, JsonValue> }, { parameters: [] as unknown as Record<string, JsonValue> },
      { sovereign: true, delegated: true }, { sovereign: true, tenant_control: "other" }, { policy_unreadable: "no" as unknown as boolean }
    ];
    for (const patch of bad) {
      const result = resolveAuthority(base(patch));
      expect(result.decision, JSON.stringify(patch)).toBe("deny");
      expect(result.reasons, JSON.stringify(patch)).toEqual(["invalid_input"]);
      expect(result.policy_version).toBeNull();
    }
    expect(resolveAuthority(null as unknown as AuthorityResolveInput).reasons).toEqual(["invalid_input"]);
  });

  it("eier-tenant uten policyrad: dagens oppførsel (allow/legacy_default) med den implisitte versjonen 0; klasse A og lesing krever ingenting", () => {
    for (const cls of ["A", "B", "C", "D"]) {
      const result = resolveAuthority(base({ capability_class: cls }));
      expect(result.decision, cls).toBe("allow");
      expect(result.reasons, cls).toEqual(["legacy_default"]);
      // eier-tenanten er underlagt den implisitte kode-standarden (versjon 0) når raden mangler
      expect(result.policy_version, cls).toBe(IMPLICIT_POLICY_VERSION);
      expect(result.policy, cls).toBe(OWNER_DEFAULT_POLICY);
    }
    // en ekstern tenant uten rad har ingen policy i spill for klasse A
    const external = resolveAuthority(base({ tenant_control: "other", sovereign: false, capability_class: "A" }));
    expect(external.policy_version).toBeNull();
    expect(external.policy).toBeNull();
  });

  it("ekstern tenant uten policyrad: klasse A tillatt, B/C/D nektes lukket (`no_policy_external_tenant`)", () => {
    const external = { tenant_control: "other" as const, sovereign: false };
    expect(decision({ ...external, capability_class: "A" })).toBe("allow");
    for (const cls of ["B", "C", "D"]) expect(reasons({ ...external, capability_class: cls }), cls).toEqual(["no_policy_external_tenant"]);
    // en eier som ikke er suveren i en ekstern tenant får heller ingenting av seg selv
    expect(reasons({ ...external, capability_class: "D", requester_roles: ["owner"] })).toEqual(["no_policy_external_tenant"]);
  });

  it("en uleselig policy nekter B/C/D (`policy_unreadable`), men ikke klasse A (lesing leser aldri policyen)", () => {
    for (const control of [{ tenant_control: "owner_sovereign" as const, sovereign: true }, { tenant_control: "other" as const, sovereign: false }]) {
      for (const cls of ["B", "C", "D"]) expect(reasons({ ...control, capability_class: cls, policy_unreadable: true }), cls).toEqual(["policy_unreadable"]);
      expect(decision({ ...control, capability_class: "A", policy_unreadable: true })).toBe("allow");
    }
    // en uleselig policy vinner over en lagt-ved rad (raden er ikke til å stole på)
    expect(reasons({ capability_class: "B", policy_unreadable: true, policy: record(OWNER_DEFAULT_POLICY) })).toEqual(["policy_unreadable"]);
  });

  it("policyens versjon og innhold følger med avgjørelsen (samme øyeblikksbilde som godkjenningen verifiseres mot)", () => {
    const rec = record(EXTERNAL_TENANT_POLICY_TEMPLATE, 7);
    const result = resolveAuthority(base({ tenant_control: "other", sovereign: false, capability_class: "B", requester_roles: ["owner"], auth_strength: "active", policy: rec }));
    expect(result.policy_version).toBe(7);
    expect(result.policy).toBe(rec.policy);
    expect(result.decision).toBe("allow");
  });

  it("klasse B/C `roles`-regelen: kun en rolle i listen gir lov; kun-lese, tom rolleliste og ukjente roller gir aldri", () => {
    const policy = record(asPolicy((p) => { p["classes"]["B"] = { authority: "roles", roles: ["finance"], min_auth_strength: "passive" }; }));
    const ctl = { tenant_control: "other" as const, sovereign: false, capability_class: "B", policy };
    expect(reasons({ ...ctl, requester_roles: ["finance"] })).toEqual(["legacy_default"]);
    expect(reasons({ ...ctl, requester_roles: ["owner"] })).toEqual(["role_not_permitted"]);
    expect(reasons({ ...ctl, requester_roles: [] })).toEqual(["role_not_permitted"]);
    expect(reasons({ ...ctl, requester_roles: ["viewer_auditor"] })).toEqual(["viewer_auditor_read_only"]);
    expect(reasons({ ...ctl, requester_roles: ["viewer_auditor", "finance"] })).toEqual(["legacy_default"]);
    expect(reasons({ ...ctl, requester_roles: ["service", "superadmin"] })).toEqual(["role_not_permitted"]);
    // en delegat arver aldri roller
    expect(reasons({ ...ctl, requester_roles: ["finance"], delegated: true })).toEqual(["role_not_permitted"]);
  });

  it("klasse C: en policy KAN gi rollen autoritet (`policy_role_grant`, `grants_class_c`), men aldri en delegat eller kun-lese", () => {
    const policy = record(asPolicy((p) => { p["classes"]["C"] = { authority: "roles", roles: ["owner", "finance"], min_auth_strength: "active" }; }));
    const ctl = { tenant_control: "other" as const, sovereign: false, capability_class: "C", policy };
    const granted = resolveAuthority(base({ ...ctl, requester_roles: ["finance"] }));
    expect(granted.decision).toBe("allow");
    expect(granted.reasons).toEqual(["policy_role_grant"]);
    expect(granted.grants_class_c).toBe(true);
    expect(resolveAuthority(base({ ...ctl, requester_roles: ["support"] })).grants_class_c).toBe(false);
    expect(reasons({ ...ctl, requester_roles: ["finance"], delegated: true })).toEqual(["role_not_permitted"]);
    expect(resolveAuthority(base({ ...ctl, requester_roles: ["finance"], auth_strength: "passive" })).reasons).toEqual(["auth_strength_insufficient"]);
    // klasse B med rolleregel gir aldri et klasse C-tillegg
    const b = record(asPolicy((p) => { p["classes"]["B"] = { authority: "roles", roles: ["finance"], min_auth_strength: "passive" }; }));
    expect(resolveAuthority(base({ ...ctl, capability_class: "B", policy: b, requester_roles: ["finance"] })).grants_class_c).toBe(false);
  });

  it("kun-lese-rollen (viewer_auditor) kan aldri utføre klasse B+ selv med `legacy`-regel og suveren identitet; klasse A er uberørt", () => {
    for (const cls of ["B", "C", "D"]) {
      expect(reasons({ capability_class: cls, requester_roles: ["viewer_auditor"] }), cls).toEqual(["viewer_auditor_read_only"]);
      expect(reasons({ capability_class: cls, requester_roles: ["viewer_auditor", "owner"] }), cls).toEqual(["legacy_default"]);
    }
    expect(decision({ capability_class: "A", requester_roles: ["viewer_auditor"] })).toBe("allow");
  });

  it("`deny`-regelen nekter klassen uansett rolle; min_auth_strength nekter for svak styrke (også for suveren)", () => {
    const denied = record(asPolicy((p) => { p["classes"]["B"] = { authority: "deny", roles: [], min_auth_strength: "passive" }; }));
    expect(reasons({ capability_class: "B", policy: denied })).toEqual(["class_denied_by_policy"]);
    const strict = record(asPolicy((p) => { p["classes"]["C"] = { authority: "legacy", roles: [], min_auth_strength: "signed" }; }));
    expect(reasons({ capability_class: "C", policy: strict, auth_strength: "active" })).toEqual(["auth_strength_insufficient"]);
    expect(reasons({ capability_class: "C", policy: strict, auth_strength: "signed" })).toEqual(["legacy_default"]);
    expect(reasons({ capability_class: "C", policy: strict, auth_strength: "passive" })).toEqual(["auth_strength_insufficient"]);
  });

  it("klasse D `deny`-regelen nekter klasse D uansett (suveren eier, framlagt v2-godkjenning), men rører ikke de andre klassene", () => {
    const denyD = record(asPolicy((p) => { p["classes"]["D"] = { authority: "deny", min_auth_strength: "passive" }; }));
    expect(reasons({ capability_class: "D", policy: denyD })).toEqual(["class_denied_by_policy"]);
    expect(reasons({ capability_class: "D", policy: denyD, approval_shape: "v2" })).toEqual(["class_denied_by_policy"]);
    expect(reasons({ capability_class: "D", policy: denyD, tenant_control: "other", sovereign: false })).toEqual(["class_denied_by_policy"]);
    for (const cls of ["A", "B", "C"]) expect(decision({ capability_class: cls, policy: denyD }), cls).toBe("allow");
  });

  it("flere avslagsårsaker kommer i FAST rekkefølge (kun-lese, klasse, rolle, styrke)", () => {
    const policy = record(asPolicy((p) => { p["classes"]["B"] = { authority: "roles", roles: ["finance"], min_auth_strength: "signed" }; }));
    expect(reasons({ tenant_control: "other", sovereign: false, capability_class: "B", policy, requester_roles: ["owner"], auth_strength: "passive" })).toEqual(["role_not_permitted", "auth_strength_insufficient"]);
    expect(reasons({ tenant_control: "other", sovereign: false, capability_class: "B", policy, requester_roles: ["viewer_auditor"], auth_strength: "passive" })).toEqual(["viewer_auditor_read_only", "auth_strength_insufficient"]);
  });

  it("klasse D `approval_only` krever alltid v2, også for suveren eier (D-41: eierens vanlige D forblir autonom med `legacy`)", () => {
    const only = record(asPolicy((p) => { p["classes"]["D"] = { authority: "approval_only", min_auth_strength: "passive" }; }));
    expect(decision({ capability_class: "D", policy: only })).toBe("require_approval_v2");
    expect(reasons({ capability_class: "D", policy: only })).toEqual(["policy_approval_only"]);
    expect(decision({ capability_class: "D" })).toBe("allow");
    expect(decision({ capability_class: "D", policy: record(OWNER_DEFAULT_POLICY) })).toBe("allow");
  });

  it("PC-1: en listet kryss-enhet-handling krever ALLTID v2, også for suveren eier og uansett klasse (A-D); fail closed uten gyldig mål", () => {
    const params = { target_tenant_id: "tenant-b" } as Record<string, JsonValue>;
    for (const cls of ["A", "B", "C", "D"]) {
      const result = resolveAuthority(base({ capability_class: cls, tool_id: "finance", action: "transfer_between_entities", parameters: params }));
      expect(result.decision, cls).toBe("require_approval_v2");
      expect(result.reasons, cls).toEqual(["pc1_cross_entity"]);
      expect(result.pc1, cls).toBe(true);
      expect(result.cross_entity_target, cls).toBe("tenant-b");
      expect(result.binding).toEqual({ amount: null, currency: null, target: "tenant-b" });
      expect(result.binding_required).toBe(true);
    }
    expect(reasons({ capability_class: "D", tool_id: "finance", action: "transfer_between_entities", parameters: {} })).toEqual(["cross_entity_target_missing"]);
    expect(reasons({ capability_class: "D", tool_id: "finance", action: "transfer_between_entities", parameters: { target_tenant_id: "tenant-a" } })).toEqual(["cross_entity_target_invalid"]);
    expect(reasons({ capability_class: "B", tool_id: "notes", action: "create", parameters: { to_tenant_id: "tenant-b" } })).toEqual(["cross_entity_not_listed"]);
    expect(reasons({ capability_class: "A", tool_id: "memory", action: "search", parameters: { target_tenant_id: "tenant-b" } })).toEqual(["cross_entity_not_listed"]);
  });

  it("PC-1 for en EKSTERN tenant uten policy: aldri en godkjenning uten policyversjon (DENY), også for klasse A", () => {
    const params = { target_tenant_id: "tenant-b" } as Record<string, JsonValue>;
    for (const cls of ["A", "B", "C", "D"]) {
      expect(reasons({ tenant_control: "other", sovereign: false, capability_class: cls, tool_id: "finance", action: "transfer_between_entities", parameters: params }), cls).toEqual(["no_policy_external_tenant"]);
    }
  });

  it("policyens kryss-enhet-utvidelse gjelder bare B-D (klasse A leser aldri policyen, `policy: null`) og er additiv", () => {
    const policy = record(asPolicy((p) => { p["cross_entity"]["extra_actions"] = [{ tool_id: "docs", action: "send_to_partner" }]; }));
    const params = { target_tenant_id: "tenant-b" } as Record<string, JsonValue>;
    expect(reasons({ capability_class: "D", tool_id: "docs", action: "send_to_partner", parameters: params, policy })).toEqual(["pc1_cross_entity"]);
    expect(reasons({ capability_class: "D", tool_id: "docs", action: "send_to_partner", parameters: params })).toEqual(["cross_entity_not_listed"]);
    expect(reasons({ capability_class: "B", tool_id: "finance", action: "transfer_between_entities", parameters: params, policy })).toEqual(["pc1_cross_entity"]);
  });

  it("kontraktversjon 2: ikke-suveren klasse D krever v2, suveren fortsatt autonom; en v1-godkjenning er et nedgraderingsforsøk", () => {
    const v2 = record(asPolicy((p) => { p["approval"]["contract_min"] = 2; }));
    expect(reasons({ capability_class: "D", tenant_control: "other", sovereign: false, policy: v2 })).toEqual(["policy_requires_contract_v2"]);
    expect(decision({ capability_class: "D", policy: v2 })).toBe("allow"); // suveren uten godkjenning
    expect(reasons({ capability_class: "D", policy: v2, approval_shape: "v1" })).toEqual(["approval_downgrade"]);
    expect(reasons({ capability_class: "D", tenant_control: "other", sovereign: false, policy: v2, approval_shape: "v1" })).toEqual(["approval_downgrade"]);
    expect(decision({ capability_class: "D", tenant_control: "other", sovereign: false, policy: v2, approval_shape: "v2" })).toBe("require_approval_v2");
    // klasse B med en v1-godkjenning er uberørt (legacy ignorerer godkjenninger utenfor D)
    expect(decision({ capability_class: "B", policy: v2, approval_shape: "v1" })).toBe("allow");
    // kontraktversjon 1: v1 godtas som før
    expect(decision({ capability_class: "D", approval_shape: "v1" })).toBe("allow");
    expect(decision({ capability_class: "D", tenant_control: "other", sovereign: false, policy: record(EXTERNAL_TENANT_POLICY_TEMPLATE), approval_shape: "v1" })).toBe("deny");
  });

  it("en v1-godkjenning på en `approval_only`- eller PC-1-handling er alltid nedgradering (også med kontraktversjon 1)", () => {
    const only = record(asPolicy((p) => { p["classes"]["D"] = { authority: "approval_only", min_auth_strength: "passive" }; }));
    expect(reasons({ capability_class: "D", policy: only, approval_shape: "v1" })).toEqual(["approval_downgrade"]);
    expect(reasons({ capability_class: "C", tool_id: "memory", action: "copy_to_tenant", parameters: { target_tenant_id: "tenant-b" }, approval_shape: "v1" })).toEqual(["approval_downgrade"]);
  });

  it("en pengehandling med v2-godkjenning i spill utleder beløp/valuta/mål av PARAMETRENE; uten gyldig binding er det DENY", () => {
    const only = record(asPolicy((p) => { p["classes"]["D"] = { authority: "approval_only", min_auth_strength: "passive" }; }));
    const ok = resolveAuthority(base({ ...PAYMENT, capability_class: "D", policy: only, parameters: goodPayment }));
    expect(ok.decision).toBe("require_approval_v2");
    expect(ok.binding).toEqual({ amount: 12_500, currency: "NOK", target: "b".repeat(64) });
    expect(ok.binding_required).toBe(true);
    for (const parameters of [{ payment_intent_id: "pi-1" }, { ...goodPayment, expected_amount_ore: 0 }, { ...goodPayment, expected_currency: "nok" }, { ...goodPayment, expected_recipient: "xyz" }] as Array<Record<string, JsonValue>>) {
      expect(reasons({ ...PAYMENT, capability_class: "D", policy: only, parameters }), JSON.stringify(parameters)).toEqual(["binding_unavailable"]);
    }
    // uten en godkjenning i spill (suveren autonom) kreves ingen binding, men handlingen er fortsatt merket som bindingspliktig
    const autonomous = resolveAuthority(base({ ...PAYMENT, capability_class: "D", parameters: { payment_intent_id: "pi-1" } }));
    expect(autonomous.decision).toBe("allow");
    expect(autonomous.binding_required).toBe(true);
    expect(autonomous.binding).toBeNull();
    // en v2-godkjenning som LIGGER ved en autonom klasse D-handling bindes på samme måte
    expect(reasons({ ...PAYMENT, capability_class: "D", parameters: { payment_intent_id: "pi-1" }, approval_shape: "v2" })).toEqual(["binding_unavailable"]);
    expect(resolveAuthority(base({ ...PAYMENT, capability_class: "D", parameters: goodPayment, approval_shape: "v2" })).binding?.amount).toBe(12_500);
  });

  it("en ikke-penge-handling har ingen binding; avgjørelsen kaster aldri for fiendtlige parametere", () => {
    const result = resolveAuthority(base({ capability_class: "D", tool_id: "home", action: "unlock", approval_shape: "v2" }));
    expect(result.binding).toBeNull();
    expect(result.binding_required).toBe(false);
    const hostile = Object.create(null) as Record<string, JsonValue>;
    hostile["__proto__x"] = "y";
    expect(() => resolveAuthority(base({ parameters: hostile }))).not.toThrow();
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// B. UTTØMMENDE kartesisk tabell mot et uavhengig orakel
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

type Stance = { control: TenantControl; sovereign: boolean; delegated: boolean };
const STANCES: Stance[] = [
  { control: "owner_sovereign", sovereign: true, delegated: false },
  { control: "owner_sovereign", sovereign: false, delegated: false },
  { control: "owner_sovereign", sovereign: false, delegated: true },
  { control: "other", sovereign: false, delegated: false },
  { control: "other", sovereign: false, delegated: true }
];
const ROLE_SETS: string[][] = [[], ["owner"], ["viewer_auditor"], ["owner", "viewer_auditor"], ["system"], ["finance"], ["admin"]];
const POLICIES: Array<{ name: string; policy: AuthorityPolicyRecord | null; unreadable: boolean; p: AuthorityPolicy | null }> = [
  { name: "ingen rad", policy: null, unreadable: false, p: null },
  { name: "eier-standard (rad)", policy: record(OWNER_DEFAULT_POLICY), unreadable: false, p: OWNER_DEFAULT_POLICY },
  { name: "ekstern mal", policy: record(EXTERNAL_TENANT_POLICY_TEMPLATE), unreadable: false, p: EXTERNAL_TENANT_POLICY_TEMPLATE },
  { name: "uleselig", policy: null, unreadable: true, p: null },
  { name: "finance på C, B nektet, kontrakt 2", policy: record(asPolicy((p) => { p["classes"]["C"] = { authority: "roles", roles: ["finance", "system"], min_auth_strength: "active" }; p["classes"]["B"] = { authority: "deny", roles: [], min_auth_strength: "passive" }; p["approval"]["contract_min"] = 2; })), unreadable: false, p: null },
  { name: "approval_only med signert styrke", policy: record(asPolicy((p) => { p["classes"]["D"] = { authority: "approval_only", min_auth_strength: "signed" }; })), unreadable: false, p: null }
];
const PC1_PARAMS = { target_tenant_id: "tenant-b" } as Record<string, JsonValue>;

/** Orakelet: samme regler formulert deklarativt, uavhengig av resolverens kontrollflyt. */
function oracle(stance: Stance, cls: string, strength: string, roles: string[], pol: (typeof POLICIES)[number], shape: ApprovalShape, pc1: boolean): { decision: string; reasons: string[] } {
  const rank = { passive: 0, active: 1, signed: 2 } as Record<string, number>;
  // Hvilken policy gjelder?
  let effective: AuthorityPolicy | null = null;
  const denies: string[] = [];
  if (pol.unreadable && cls !== "A") denies.push("policy_unreadable");
  else if (pol.policy !== null) effective = pol.policy.policy;
  else if (stance.control === "owner_sovereign") effective = OWNER_DEFAULT_POLICY;
  else if (cls !== "A") denies.push("no_policy_external_tenant");
  const approvals: string[] = [];
  const bearing = roles.filter((r) => r !== "viewer_auditor" && ["owner", "system", "admin", "finance", "marketing", "developer", "support", "operator"].includes(r));
  let grantsC = false;
  if (effective !== null && cls !== "A") {
    const rule: { authority: string; roles?: readonly string[]; min_auth_strength: string } = cls === "B" ? effective.classes.B : cls === "C" ? effective.classes.C : effective.classes.D;
    if (roles.includes("viewer_auditor") && bearing.length === 0) denies.push("viewer_auditor_read_only");
    if (rule.authority === "deny") denies.push("class_denied_by_policy");
    else if (rule.authority === "roles") {
      const effectiveRoles = stance.delegated ? [] : bearing;
      if (effectiveRoles.some((r) => (rule.roles ?? []).includes(r))) grantsC = cls === "C";
      else if (!(roles.includes("viewer_auditor") && bearing.length === 0)) denies.push("role_not_permitted");
    } else if (rule.authority === "approval_only") approvals.push("policy_approval_only");
    if ((rank[strength] as number) < (rank[rule.min_auth_strength] as number)) denies.push("auth_strength_insufficient");
  }
  const contractMin = effective?.approval.contract_min ?? 1;
  if (pc1) approvals.unshift("pc1_cross_entity");
  if (cls === "D" && effective !== null && contractMin === 2 && !stance.sovereign && approvals.length === 0) approvals.push("policy_requires_contract_v2");
  if (approvals.length > 0 && effective === null && !denies.includes("policy_unreadable") && !denies.includes("no_policy_external_tenant")) denies.push("no_policy_external_tenant");
  if (shape === "v1" && (approvals.length > 0 || (cls === "D" && contractMin === 2)) && (cls === "D" || pc1)) denies.push("approval_downgrade");
  // PC-1-behandling av listede handlinger: PC-1-parametrene gir en gyldig mål-tenant, så ingen `cross_entity_*`-avslag her.
  if (denies.length > 0) return { decision: "deny", reasons: denies };
  if (approvals.length > 0) return { decision: "require_approval_v2", reasons: approvals };
  return { decision: "allow", reasons: [grantsC ? "policy_role_grant" : "legacy_default"] };
}

describe("B. uttømmende kartesisk tabell mot et uavhengig orakel", () => {
  it("alle kombinasjoner av tenant-type/suverenitet/delegasjon, klasse, styrke, roller, policy, godkjenningsform og PC-1 gir orakelets avgjørelse og årsaker", () => {
    let cases = 0;
    const seen = new Set<string>();
    for (const stance of STANCES) {
      for (const cls of ["A", "B", "C", "D"]) {
        for (const strength of ["passive", "active", "signed"]) {
          for (const roles of ROLE_SETS) {
            for (const pol of POLICIES) {
              for (const shape of ["none", "v1", "v2"] as ApprovalShape[]) {
                for (const pc1 of [false, true]) {
                  const input = base({
                    tenant_control: stance.control, sovereign: stance.sovereign, delegated: stance.delegated, capability_class: cls, auth_strength: strength, requester_roles: roles,
                    policy: pol.policy, policy_unreadable: pol.unreadable, approval_shape: shape,
                    tool_id: pc1 ? "finance" : "notes", action: pc1 ? "transfer_between_entities" : "create", parameters: pc1 ? PC1_PARAMS : {}
                  });
                  const got = resolveAuthority(input);
                  const want = oracle(stance, cls, strength, roles, pol, shape, pc1);
                  const label = `${JSON.stringify(stance)} ${cls} ${strength} ${JSON.stringify(roles)} ${pol.name} ${shape} pc1=${pc1}`;
                  expect({ decision: got.decision, reasons: [...got.reasons] }, label).toEqual(want);
                  seen.add(`${got.decision}`);
                  cases += 1;
                }
              }
            }
          }
        }
      }
    }
    expect(cases).toBe(5 * 4 * 3 * 7 * 6 * 3 * 2);
    expect([...seen].sort()).toEqual(["allow", "deny", "require_approval_v2"]);
  });

  it("`grants_class_c` er sant for en rolleinnehaver på klasse C når avgjørelsen ikke er deny (allow OG krav om godkjenning: PC-1 er et EKSTRA krav, så klassereglene med rollegranten avgjør etterpå: B-M3), og aldri for deny eller for en rolle policyen ikke gir autoritet", () => {
    const policy = record(asPolicy((p) => { p["classes"]["C"] = { authority: "roles", roles: ["finance"], min_auth_strength: "passive" }; }));
    const seen = new Set<string>();
    for (const shape of ["none", "v1", "v2"] as ApprovalShape[]) {
      for (const pc1 of [false, true]) {
        const input = { tenant_control: "other" as const, sovereign: false, capability_class: "C", policy, approval_shape: shape, tool_id: pc1 ? "memory" : "notes", action: pc1 ? "copy_to_tenant" : "x", parameters: pc1 ? PC1_PARAMS : {} };
        const holder = resolveAuthority(base({ ...input, requester_roles: ["finance"] }));
        seen.add(holder.decision);
        expect(holder.grants_class_c, `${shape}/${pc1}`).toBe(holder.decision !== "deny");
        // en rolle policyen ikke gir autoritet får aldri en grant, uansett utfall
        expect(resolveAuthority(base({ ...input, requester_roles: ["support"] })).grants_class_c, `support ${shape}/${pc1}`).toBe(false);
      }
    }
    expect([...seen].sort()).toEqual(["allow", "deny", "require_approval_v2"]);
  });

  it("avgjørelsen er deterministisk og muterer ikke input (samme input gir samme svar, input er uendret)", () => {
    const input = base({ capability_class: "D", policy: record(EXTERNAL_TENANT_POLICY_TEMPLATE), tenant_control: "other", sovereign: false, requester_roles: ["owner"] });
    const snapshot = JSON.stringify(input);
    const first = resolveAuthority(input);
    const second = resolveAuthority(input);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(JSON.stringify(input)).toBe(snapshot);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// C. godkjenner-siden
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("C. godkjenner-siden: rolle, terskler, beløpsgrense og distinct-device", () => {
  const policy = (patch: (p: AuthorityPolicy) => void = () => undefined): AuthorityPolicy => asPolicy(patch);
  const binding = (amount: number | null, currency: string | null = "NOK", target: string | null = "tgt") => ({ amount, currency: amount === null ? null : currency, target });
  const approver = (over: Partial<Parameters<typeof resolveApprover>[0]> = {}) => resolveApprover({ policy: policy(), roles: ["owner"], limits: null, binding: null, pc1: false, ...over });

  it("kun roller i policyens godkjennerliste kan godkjenne; kun-lese, tom liste og ukjente roller aldri", () => {
    expect(approver()).toEqual({ ok: true, distinct_device_required: false, max_ttl_ms: 5 * 60 * 1000 });
    for (const roles of [[], ["viewer_auditor"], ["system"], ["finance"], ["service"], ["viewer_auditor", "system"]]) expect(approver({ roles }), JSON.stringify(roles)).toEqual({ ok: false, code: "approver_role_not_permitted" });
    expect(approver({ roles: ["viewer_auditor", "owner"] }).ok).toBe(true);
    const finance = policy((p) => { p["approval"]["approver_roles"] = ["owner", "finance"]; });
    expect(approver({ policy: finance, roles: ["finance"] }).ok).toBe(true);
    expect(approver({ policy: finance, roles: ["admin"] })).toEqual({ ok: false, code: "approver_role_not_permitted" });
  });

  it("terskler: ALLE treffende regler må oppfylles av ÉN og samme rolle; en terskel i en annen valuta eller over beløpet teller ikke", () => {
    const tiered = policy((p) => {
      p["approval"]["approver_roles"] = ["owner", "finance"];
      p["thresholds"] = [
        { currency: "NOK", at_least_minor: 100_000, approver_roles: ["owner"], require_distinct_device: false },
        { currency: "NOK", at_least_minor: 1_000_000, approver_roles: ["owner"], require_distinct_device: true },
        { currency: "SEK", at_least_minor: 1, approver_roles: ["owner"], require_distinct_device: true }
      ];
    });
    // under første terskel: finance kan godkjenne
    expect(approver({ policy: tiered, roles: ["finance"], binding: binding(99_999) }).ok).toBe(true);
    // på terskelen (>=): kun owner
    expect(approver({ policy: tiered, roles: ["finance"], binding: binding(100_000) })).toEqual({ ok: false, code: "approver_role_not_permitted" });
    expect(approver({ policy: tiered, roles: ["owner"], binding: binding(100_000) })).toEqual({ ok: true, distinct_device_required: false, max_ttl_ms: 300_000 });
    // andre terskel krever distinct-device
    expect(approver({ policy: tiered, roles: ["owner"], binding: binding(1_000_000) })).toEqual({ ok: true, distinct_device_required: true, max_ttl_ms: 300_000 });
    // valutaen avgjør hvilke terskler som gjelder
    expect(approver({ policy: tiered, roles: ["finance"], binding: binding(5_000_000, "EUR") }).ok).toBe(true);
    expect(approver({ policy: tiered, roles: ["owner"], binding: binding(1, "SEK") })).toEqual({ ok: true, distinct_device_required: true, max_ttl_ms: 300_000 });
    // uten beløp gjelder ingen terskel
    expect(approver({ policy: tiered, roles: ["finance"], binding: binding(null, null, "tenant-b") }).ok).toBe(true);
    expect(approver({ policy: tiered, roles: ["finance"], binding: null }).ok).toBe(true);
  });

  it("én rolle må oppfylle ALLE treffende terskler (en rolle i grunnlisten alene er ikke nok)", () => {
    const strict = policy((p) => {
      p["approval"]["approver_roles"] = ["owner", "finance", "admin"];
      p["thresholds"] = [
        { currency: "NOK", at_least_minor: 10, approver_roles: ["owner", "finance"], require_distinct_device: false },
        { currency: "NOK", at_least_minor: 20, approver_roles: ["owner", "admin"], require_distinct_device: false }
      ];
    });
    // ved 25 treffer BEGGE terskler: kun en rolle i begge lister (owner) kan godkjenne
    expect(approver({ policy: strict, roles: ["finance"], binding: binding(25) })).toEqual({ ok: false, code: "approver_role_not_permitted" });
    expect(approver({ policy: strict, roles: ["admin"], binding: binding(25) })).toEqual({ ok: false, code: "approver_role_not_permitted" });
    expect(approver({ policy: strict, roles: ["owner"], binding: binding(25) }).ok).toBe(true);
    // finance + admin på samme person: hver rolle oppfyller bare EN terskel, og de legges ikke sammen
    expect(approver({ policy: strict, roles: ["finance", "admin"], binding: binding(25) })).toEqual({ ok: false, code: "approver_role_not_permitted" });
    // ved 15 treffer bare den første terskelen
    expect(approver({ policy: strict, roles: ["finance"], binding: binding(15) }).ok).toBe(true);
    expect(approver({ policy: strict, roles: ["admin"], binding: binding(15) })).toEqual({ ok: false, code: "approver_role_not_permitted" });
    // under begge terskler gjelder bare grunnlisten
    expect(approver({ policy: strict, roles: ["admin"], binding: binding(5) }).ok).toBe(true);
  });

  it("beløpsgrensen: ≤ grensen i SAMME valuta; ellers `approver_limit_exceeded`/`approver_limit_currency_mismatch`", () => {
    const limits = { approval_limit_minor: 50_000, approval_currency: "NOK" };
    expect(approver({ limits, binding: binding(50_000) }).ok).toBe(true);
    expect(approver({ limits, binding: binding(0) }).ok).toBe(true);
    expect(approver({ limits, binding: binding(50_001) })).toEqual({ ok: false, code: "approver_limit_exceeded" });
    expect(approver({ limits, binding: binding(1, "SEK") })).toEqual({ ok: false, code: "approver_limit_currency_mismatch" });
    // uten beløp i bindingen gjelder ingen grense
    expect(approver({ limits, binding: binding(null, null, "tenant-b") }).ok).toBe(true);
  });

  it("uten satt grense: uten krav i policyen er beløpet fritt (dagens oppførsel); med `require_limit_for_amount` er det `approver_limit_missing`", () => {
    expect(approver({ limits: null, binding: binding(1_000_000_000) }).ok).toBe(true);
    const strict = policy((p) => { p["approval"]["require_limit_for_amount"] = true; });
    expect(approver({ policy: strict, limits: null, binding: binding(5) })).toEqual({ ok: false, code: "approver_limit_missing" });
    expect(approver({ policy: strict, limits: null, binding: binding(null, null, "tenant-b") }).ok).toBe(true);
    expect(approver({ policy: strict, limits: { approval_limit_minor: 10, approval_currency: "NOK" }, binding: binding(5) }).ok).toBe(true);
  });

  it("rollen sjekkes FØR grensen (fast rekkefølge)", () => {
    expect(approver({ roles: ["finance"], limits: { approval_limit_minor: 1, approval_currency: "NOK" }, binding: binding(99) })).toEqual({ ok: false, code: "approver_role_not_permitted" });
  });

  it("distinct-device: alltid-flagget, en terskel eller PC-1-flagget krever det; levetidstaket følger policyen", () => {
    expect(approver({ policy: policy((p) => { p["approval"]["distinct_device_always"] = true; }) })).toEqual({ ok: true, distinct_device_required: true, max_ttl_ms: 300_000 });
    const pc1 = policy((p) => { p["cross_entity"]["require_distinct_device"] = true; });
    expect(approver({ policy: pc1, pc1: true, binding: binding(null, null, "tenant-b") }).ok && (approver({ policy: pc1, pc1: true, binding: binding(null, null, "tenant-b") }) as { distinct_device_required: boolean }).distinct_device_required).toBe(true);
    expect((approver({ policy: pc1, pc1: false }) as { distinct_device_required: boolean }).distinct_device_required).toBe(false);
    expect((approver({ policy: policy((p) => { p["approval"]["max_ttl_ms"] = 45_000; }) }) as { max_ttl_ms: number }).max_ttl_ms).toBe(45_000);
  });
});
