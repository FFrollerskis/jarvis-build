/* eslint-disable @typescript-eslint/no-explicit-any -- testene gjør bevisst policyobjekter UGYLDIGE på dypt nestede steder (ukjente nøkler, feil typer) for å bevise at skjemaet avviser dem; typing av hver ugyldig form ville bare duplisere skjemaet. */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  APPROVAL_V2_DENIAL_CODES,
  APPROVAL_V2_MAX_TTL_MS,
  APPROVAL_V2_REASON_PREFIX,
  AUTHORITY_ALLOW_REASONS,
  AUTHORITY_APPROVAL_REASONS,
  AUTHORITY_AUDIT_TYPES,
  AUTHORITY_CLIENT_REASONS,
  AUTHORITY_DENY_REASONS,
  AUTHORITY_POLICY_FORMAT,
  AUTHORITY_POLICY_MAX_BYTES,
  AUTHORITY_REASONS,
  AUTHORITY_RESOLVE_REASON_PREFIX,
  AUTHORITY_ROLES,
  AUTHORITY_ROLES_ACTIVE,
  AUTHORITY_SIGNAL_KINDS,
  AuthorityClientReasonSchema,
  AuthorityPolicySchema,
  AuthoritySignalSchema,
  EXTERNAL_TENANT_POLICY_TEMPLATE,
  IMPLICIT_POLICY_VERSION,
  MC_AUTHORITY_V2_ENV,
  ORG_ROLES,
  OWNER_DEFAULT_POLICY,
  approvalV2StoredReason,
  authorityBearingRoles,
  authorityPolicyDigest,
  authorityResolveStoredReason,
  authorityAuditPayload,
  authorityV2ConfigProblems,
  authorityV2Mode,
  canonicalStringify,
  clientSafeAuthorityReason,
  errorCodeForLegacy,
  isApprovalV2DenialCode,
  isAuthorityReason,
  isAuthorityRole,
  parseAuthorityPolicy,
  readAuthorityPolicyRow,
  type AuthorityPolicy,
  type JsonValue
} from "../src/index.ts";

/** WP-MC7 K3/K4: flagget, rollene (Day-1), policyformatet, kodelistene og de klientsikre mappingene. Tabellene er håndskrevet. */

const clone = (policy: AuthorityPolicy): Record<string, any> => JSON.parse(JSON.stringify(policy)) as Record<string, any>;

describe("A. flagget JARVIS_MC_AUTHORITY_V2 (eksakte strenger)", () => {
  const env = (value: string | undefined): Record<string, string | undefined> => ({ [MC_AUTHORITY_V2_ENV]: value });

  it("variabelen heter JARVIS_MC_AUTHORITY_V2", () => {
    expect(MC_AUTHORITY_V2_ENV).toBe("JARVIS_MC_AUTHORITY_V2");
  });

  it("usatt, tom streng og off er AV; observe og enforce slår på", () => {
    expect(authorityV2Mode({})).toBe("off");
    expect(authorityV2Mode(env(undefined))).toBe("off");
    expect(authorityV2Mode(env(""))).toBe("off");
    expect(authorityV2Mode(env("off"))).toBe("off");
    expect(authorityV2Mode(env("observe"))).toBe("observe");
    expect(authorityV2Mode(env("enforce"))).toBe("enforce");
  });

  it("alt annet (true, 1, on, store bokstaver, mellomrom, skrivefeil) er en OPPSTARTSFEIL, aldri en stille modus", () => {
    // fiks-runde 1 (A-F8, F05): ALLE store/små-varianter av de tre gyldige verdiene er en oppstartsfeil og aldri en stille modus (også «OBSERVE», «oBSERVE», «Off», «eNFORCE»)
    for (const bad of ["true", "1", "on", "Enforce", "ENFORCE", "Observe", "OBSERVE", "oBSERVE", "ObServe", "eNFORCE", "Off", "oFF", " observe", "enforce ", "observ", "enforced", "false", "0", "yes", "OFF", "off ", " "]) {
      expect(authorityV2ConfigProblems(env(bad)), JSON.stringify(bad)).toEqual(["authority_v2_mode_invalid"]);
      expect(authorityV2Mode(env(bad)), JSON.stringify(bad)).toBe("off");
    }
    for (const ok of [undefined, "", "off", "observe", "enforce"]) expect(authorityV2ConfigProblems(env(ok)), String(ok)).toEqual([]);
  });

  it("meldingen bærer aldri verdien (kun problemkoden)", () => {
    const problems = authorityV2ConfigProblems(env("hemmelig-verdi-123"));
    expect(JSON.stringify(problems)).not.toContain("hemmelig");
  });
});

describe("B. rollene (OS8): lukket vokabular = MC-2, Day-1 aktive roller, kun-lese", () => {
  it("vokabularet er nøyaktig MC-2s ni roller (samme som CHECK-en på person_tenants.org_roles)", () => {
    expect([...AUTHORITY_ROLES]).toEqual(["owner", "viewer_auditor", "system", "admin", "finance", "marketing", "developer", "support", "operator"]);
    expect([...ORG_ROLES]).toEqual([...AUTHORITY_ROLES]);
  });

  it("Day-1 aktive: owner, viewer_auditor og systemrollen; de seks øvrige finnes men er ikke aktive", () => {
    expect([...AUTHORITY_ROLES_ACTIVE]).toEqual(["owner", "viewer_auditor", "system"]);
    for (const role of ["admin", "finance", "marketing", "developer", "support", "operator"]) {
      expect(isAuthorityRole(role), role).toBe(true);
      expect((AUTHORITY_ROLES_ACTIVE as readonly string[]).includes(role), role).toBe(false);
    }
  });

  it("isAuthorityRole er en lukket test (ukjente verdier og prototype-navn er ikke roller)", () => {
    for (const bad of ["service", "superadmin", "OWNER", "", "constructor", "__proto__", null, undefined, 5, {}]) expect(isAuthorityRole(bad), String(bad)).toBe(false);
  });

  it("authorityBearingRoles fjerner kun-lese-rollen, ukjente verdier og duplikater (aldri gjettet)", () => {
    expect(authorityBearingRoles(["owner", "viewer_auditor", "system", "owner", "service", 5, null])).toEqual(["owner", "system"]);
    expect(authorityBearingRoles(["viewer_auditor"])).toEqual([]);
    expect(authorityBearingRoles([])).toEqual([]);
    expect(authorityBearingRoles(["finance", "admin"])).toEqual(["finance", "admin"]);
  });
});

describe("C. policyformatet (K4): strengt, versjonert og kontrollert", () => {
  it("standardpolicyen og eksterne-tenant-malen er gyldige og normaliserte", () => {
    expect(parseAuthorityPolicy(OWNER_DEFAULT_POLICY).ok).toBe(true);
    expect(parseAuthorityPolicy(EXTERNAL_TENANT_POLICY_TEMPLATE).ok).toBe(true);
    expect(OWNER_DEFAULT_POLICY.policy_format).toBe(AUTHORITY_POLICY_FORMAT);
    expect(IMPLICIT_POLICY_VERSION).toBe(0);
  });

  it("eier-standarden er nøyaktig dagens oppførsel: legacy overalt, v1 godtas, kun eieren godkjenner, ingen ekstra krav", () => {
    expect(OWNER_DEFAULT_POLICY.classes).toEqual({
      B: { authority: "legacy", roles: [], min_auth_strength: "passive" },
      C: { authority: "legacy", roles: [], min_auth_strength: "passive" },
      D: { authority: "legacy", min_auth_strength: "passive" }
    });
    expect(OWNER_DEFAULT_POLICY.approval).toEqual({ contract_min: 1, approver_roles: ["owner"], max_ttl_ms: APPROVAL_V2_MAX_TTL_MS, require_limit_for_amount: false, distinct_device_always: false });
    expect(OWNER_DEFAULT_POLICY.thresholds).toEqual([]);
    expect(OWNER_DEFAULT_POLICY.cross_entity).toEqual({ extra_actions: [], require_distinct_device: false });
  });

  it("malen for eksterne organisasjoner er strengere: v2 påkrevd, klasse D alltid med godkjenning, godkjenneren må ha en grense", () => {
    expect(EXTERNAL_TENANT_POLICY_TEMPLATE.approval.contract_min).toBe(2);
    expect(EXTERNAL_TENANT_POLICY_TEMPLATE.approval.require_limit_for_amount).toBe(true);
    expect(EXTERNAL_TENANT_POLICY_TEMPLATE.classes.D.authority).toBe("approval_only");
    expect(EXTERNAL_TENANT_POLICY_TEMPLATE.classes.C).toEqual({ authority: "roles", roles: ["owner"], min_auth_strength: "active" });
  });

  it("standardene er frosset (kan ikke muteres av en importerende modul)", () => {
    expect(Object.isFrozen(OWNER_DEFAULT_POLICY)).toBe(true);
    expect(Object.isFrozen(OWNER_DEFAULT_POLICY.classes)).toBe(true);
    expect(Object.isFrozen(OWNER_DEFAULT_POLICY.approval.approver_roles)).toBe(true);
    expect(Object.isFrozen(EXTERNAL_TENANT_POLICY_TEMPLATE.classes.B.roles)).toBe(true);
  });

  it("alle felt er påkrevd og ukjente nøkler avvises på HVERT nivå", () => {
    const paths: string[][] = [[], ["classes"], ["classes", "B"], ["classes", "C"], ["classes", "D"], ["approval"], ["cross_entity"]];
    for (const path of paths) {
      const policy = clone(OWNER_DEFAULT_POLICY);
      let node: Record<string, any> = policy;
      for (const key of path) node = node[key] as Record<string, any>;
      node["ekstra"] = 1;
      expect(AuthorityPolicySchema.safeParse(policy).success, `ekstra nøkkel ved ${path.join(".") || "roten"}`).toBe(false);
    }
    for (const path of ["policy_format", "classes", "approval", "thresholds", "cross_entity"]) {
      const policy = clone(OWNER_DEFAULT_POLICY);
      delete policy[path];
      expect(AuthorityPolicySchema.safeParse(policy).success, `uten ${path}`).toBe(false);
    }
    for (const field of ["contract_min", "approver_roles", "max_ttl_ms", "require_limit_for_amount", "distinct_device_always"]) {
      const policy = clone(OWNER_DEFAULT_POLICY);
      delete policy["approval"][field];
      expect(AuthorityPolicySchema.safeParse(policy).success, `approval uten ${field}`).toBe(false);
    }
  });

  it("policy_format er literalen 1", () => {
    for (const bad of [0, 2, "1", null]) expect(AuthorityPolicySchema.safeParse({ ...clone(OWNER_DEFAULT_POLICY), policy_format: bad }).success, String(bad)).toBe(false);
  });

  it("klassereglene: `authority`-verdiene er lukket pr klasse", () => {
    const set = (cls: "B" | "C" | "D", authority: string, roles: string[] = []): boolean => {
      const policy = clone(OWNER_DEFAULT_POLICY);
      policy["classes"][cls]["authority"] = authority;
      if (cls === "B" || cls === "C") policy["classes"][cls]["roles"] = roles;
      return AuthorityPolicySchema.safeParse(policy).success;
    };
    // klasse A (lesing) har ingen policyregel: en `A`-nøkkel avvises (strengt), og klassene B, C og D er påkrevd
    const withA = clone(OWNER_DEFAULT_POLICY);
    withA["classes"]["A"] = { authority: "legacy", min_auth_strength: "passive" };
    expect(AuthorityPolicySchema.safeParse(withA).success).toBe(false);
    for (const cls of ["B", "C", "D"]) {
      const without = clone(OWNER_DEFAULT_POLICY);
      delete without["classes"][cls];
      expect(AuthorityPolicySchema.safeParse(without).success, `uten ${cls}`).toBe(false);
    }
    for (const cls of ["B", "C"] as const) {
      expect(set(cls, "legacy")).toBe(true);
      expect(set(cls, "deny")).toBe(true);
      expect(set(cls, "roles", ["owner"])).toBe(true);
      expect(set(cls, "approval_only")).toBe(false);
      expect(set(cls, "allow")).toBe(false);
    }
    expect(set("D", "legacy")).toBe(true);
    expect(set("D", "approval_only")).toBe(true);
    expect(set("D", "deny")).toBe(true);
    expect(set("D", "roles")).toBe(false);
  });

  it("roles-regelen: roller KUN når authority er `roles`, og da minst én", () => {
    for (const cls of ["B", "C"] as const) {
      const mk = (authority: string, roles: string[]): boolean => {
        const policy = clone(OWNER_DEFAULT_POLICY);
        policy["classes"][cls] = { authority, roles, min_auth_strength: "passive" };
        return AuthorityPolicySchema.safeParse(policy).success;
      };
      expect(mk("roles", ["finance"])).toBe(true);
      expect(mk("roles", [])).toBe(false);
      expect(mk("legacy", ["finance"])).toBe(false);
      expect(mk("deny", ["finance"])).toBe(false);
      expect(mk("legacy", [])).toBe(true);
    }
  });

  it("en kun-lese-rolle (viewer_auditor) kan aldri stå i en autoritetsliste (klasse B/C, godkjennere, terskler)", () => {
    const lists: Array<(policy: Record<string, any>) => void> = [
      (p) => { p["classes"]["B"] = { authority: "roles", roles: ["viewer_auditor"], min_auth_strength: "active" }; },
      (p) => { p["classes"]["C"] = { authority: "roles", roles: ["owner", "viewer_auditor"], min_auth_strength: "active" }; },
      (p) => { p["approval"]["approver_roles"] = ["owner", "viewer_auditor"]; },
      (p) => { p["thresholds"] = [{ currency: "NOK", at_least_minor: 100, approver_roles: ["viewer_auditor"], require_distinct_device: false }]; }
    ];
    for (const [index, mutate] of lists.entries()) {
      const policy = clone(OWNER_DEFAULT_POLICY);
      mutate(policy);
      expect(AuthorityPolicySchema.safeParse(policy).success, `liste ${index}`).toBe(false);
    }
  });

  it("ukjente roller (service, tilfeldige navn) og duplikater avvises; modellerte roller (admin, finance ...) er lov å gi autoritet i en policy", () => {
    for (const bad of [["service"], ["owner", "owner"], ["OWNER"], [""], ["superadmin"]]) {
      const policy = clone(OWNER_DEFAULT_POLICY);
      policy["approval"]["approver_roles"] = bad;
      expect(AuthorityPolicySchema.safeParse(policy).success, JSON.stringify(bad)).toBe(false);
    }
    const policy = clone(OWNER_DEFAULT_POLICY);
    policy["approval"]["approver_roles"] = ["owner", "finance", "admin"];
    expect(AuthorityPolicySchema.safeParse(policy).success).toBe(true);
  });

  it("approval: contract_min 1|2, minst én godkjennerrolle, levetid 1000 ms..tak, boolske valg", () => {
    const set = (patch: Record<string, unknown>): boolean => AuthorityPolicySchema.safeParse({ ...clone(OWNER_DEFAULT_POLICY), approval: { ...clone(OWNER_DEFAULT_POLICY)["approval"], ...patch } }).success;
    expect(set({})).toBe(true);
    expect(set({ contract_min: 2 })).toBe(true);
    for (const bad of [0, 3, "2", null]) expect(set({ contract_min: bad }), `contract_min ${String(bad)}`).toBe(false);
    expect(set({ approver_roles: [] })).toBe(false);
    for (const ok of [1_000, 60_000, APPROVAL_V2_MAX_TTL_MS]) expect(set({ max_ttl_ms: ok }), `ttl ${ok}`).toBe(true);
    for (const bad of [0, 999, APPROVAL_V2_MAX_TTL_MS + 1, 1.5, "60000", null]) expect(set({ max_ttl_ms: bad }), `ttl ${String(bad)}`).toBe(false);
    for (const field of ["require_limit_for_amount", "distinct_device_always"]) for (const bad of ["true", 1, null]) expect(set({ [field]: bad }), `${field}=${String(bad)}`).toBe(false);
  });

  it("terskler: valuta, beløp ≥ 1, minst én rolle, ingen duplikater (valuta + grense), maks 8", () => {
    const threshold = { currency: "NOK", at_least_minor: 100_000, approver_roles: ["owner"], require_distinct_device: true };
    const withThresholds = (list: unknown[]): boolean => AuthorityPolicySchema.safeParse({ ...clone(OWNER_DEFAULT_POLICY), thresholds: list }).success;
    expect(withThresholds([threshold])).toBe(true);
    expect(withThresholds([threshold, { ...threshold, at_least_minor: 500_000 }, { ...threshold, currency: "SEK" }])).toBe(true);
    expect(withThresholds([threshold, { ...threshold }])).toBe(false);
    expect(withThresholds([{ ...threshold, currency: "nok" }])).toBe(false);
    expect(withThresholds([{ ...threshold, at_least_minor: 0 }])).toBe(false);
    expect(withThresholds([{ ...threshold, at_least_minor: 1.5 }])).toBe(false);
    expect(withThresholds([{ ...threshold, approver_roles: [] }])).toBe(false);
    expect(withThresholds([{ ...threshold, ekstra: 1 }])).toBe(false);
    expect(withThresholds(Array.from({ length: 8 }, (_v, i) => ({ ...threshold, at_least_minor: i + 1 })))).toBe(true);
    expect(withThresholds(Array.from({ length: 9 }, (_v, i) => ({ ...threshold, at_least_minor: i + 1 })))).toBe(false);
  });

  it("kryss-enhet-utvidelsen: lukkede id-mønstre, ingen duplikater, maks 16, aldri en pengehandling", () => {
    const withExtra = (list: unknown[]): boolean => AuthorityPolicySchema.safeParse({ ...clone(OWNER_DEFAULT_POLICY), cross_entity: { extra_actions: list, require_distinct_device: false } }).success;
    expect(withExtra([{ tool_id: "docs", action: "send_to_partner" }])).toBe(true);
    expect(withExtra([{ tool_id: "docs", action: "a" }, { tool_id: "docs", action: "a" }])).toBe(false);
    for (const bad of [{ tool_id: "Docs", action: "x" }, { tool_id: "docs", action: "x y" }, { tool_id: "", action: "x" }, { tool_id: "docs", action: "x", ekstra: 1 }, { tool_id: "docs" }]) expect(withExtra([bad]), JSON.stringify(bad)).toBe(false);
    // en pengehandling har sin egen binding (mottaker): kan ikke også være kryss-enhet
    expect(withExtra([{ tool_id: "finance", action: "submit_payment_intent" }])).toBe(false);
    expect(withExtra([{ tool_id: "finance_vipps", action: "submit_refund" }])).toBe(false);
    expect(withExtra(Array.from({ length: 16 }, (_v, i) => ({ tool_id: "docs", action: `a${i}` })))).toBe(true);
    expect(withExtra(Array.from({ length: 17 }, (_v, i) => ({ tool_id: "docs", action: `a${i}` })))).toBe(false);
  });

  it("min_auth_strength er en kjent styrke", () => {
    for (const cls of ["B", "C", "D"] as const) {
      for (const strength of ["passive", "active", "signed"]) {
        const policy = clone(OWNER_DEFAULT_POLICY);
        policy["classes"][cls]["min_auth_strength"] = strength;
        expect(AuthorityPolicySchema.safeParse(policy).success, `${cls}/${strength}`).toBe(true);
      }
      const policy = clone(OWNER_DEFAULT_POLICY);
      policy["classes"][cls]["min_auth_strength"] = "strong";
      expect(AuthorityPolicySchema.safeParse(policy).success, `${cls}/strong`).toBe(false);
    }
  });

  it("parseAuthorityPolicy: alt eller ingenting, og teksten har et tak", () => {
    expect(parseAuthorityPolicy(null)).toEqual({ ok: false, code: "policy_invalid" });
    expect(parseAuthorityPolicy("x")).toEqual({ ok: false, code: "policy_invalid" });
    expect(parseAuthorityPolicy({})).toEqual({ ok: false, code: "policy_invalid" });
    expect(AUTHORITY_POLICY_MAX_BYTES).toBe(16_384);
    // den største lovlige policyen (8 terskler + 16 utvidelser) er langt under taket
    const big = clone(OWNER_DEFAULT_POLICY);
    big["thresholds"] = Array.from({ length: 8 }, (_v, i) => ({ currency: "NOK", at_least_minor: i + 1, approver_roles: [...AUTHORITY_ROLES].filter((r) => r !== "viewer_auditor"), require_distinct_device: true }));
    big["cross_entity"]["extra_actions"] = Array.from({ length: 16 }, (_v, i) => ({ tool_id: "t".repeat(60), action: `a${"b".repeat(50)}${i}` }));
    expect(Buffer.byteLength(canonicalStringify(big as unknown as JsonValue), "utf8")).toBeLessThan(AUTHORITY_POLICY_MAX_BYTES);
    expect(parseAuthorityPolicy(big).ok).toBe(true);
  });
});

describe("D. kontrollsum og lesing av en lagret rad (fail closed)", () => {
  const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

  it("digesten er SHA-256 av den kanoniske teksten (uavhengig av nøkkelrekkefølge)", () => {
    expect(authorityPolicyDigest(OWNER_DEFAULT_POLICY)).toBe(sha(canonicalStringify(OWNER_DEFAULT_POLICY as unknown as JsonValue)));
    const reversed = JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(OWNER_DEFAULT_POLICY).reverse()))) as AuthorityPolicy;
    expect(authorityPolicyDigest(reversed)).toBe(authorityPolicyDigest(OWNER_DEFAULT_POLICY));
    expect(authorityPolicyDigest(OWNER_DEFAULT_POLICY)).not.toBe(authorityPolicyDigest(EXTERNAL_TENANT_POLICY_TEMPLATE));
    expect(authorityPolicyDigest(OWNER_DEFAULT_POLICY)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("en endring av ETT felt gir en annen digest", () => {
    const changed = clone(OWNER_DEFAULT_POLICY);
    changed["approval"]["contract_min"] = 2;
    expect(authorityPolicyDigest(changed as AuthorityPolicy)).not.toBe(authorityPolicyDigest(OWNER_DEFAULT_POLICY));
  });

  const row = (patch: Record<string, unknown> = {}) => ({ tenant_id: "tenant-a", version: 3, policy: clone(OWNER_DEFAULT_POLICY), policy_digest: authorityPolicyDigest(OWNER_DEFAULT_POLICY), ...patch });

  it("en gyldig rad leses; versjonen kan komme som streng (bigint/int fra pg)", () => {
    expect(readAuthorityPolicyRow(row())?.version).toBe(3);
    expect(readAuthorityPolicyRow(row({ version: "7" }))?.version).toBe(7);
    expect(readAuthorityPolicyRow(row())?.tenant_id).toBe("tenant-a");
    expect(readAuthorityPolicyRow(row({ version: 2_147_483_647 }))?.version).toBe(2_147_483_647);
  });

  it("uleselig rad = null: feil kontrollsum, ugyldig policy, ugyldig versjon, tom tenant, manglende digest", () => {
    expect(readAuthorityPolicyRow(row({ policy_digest: "0".repeat(64) }))).toBeNull();
    expect(readAuthorityPolicyRow(row({ policy_digest: 5 }))).toBeNull();
    expect(readAuthorityPolicyRow(row({ policy_digest: undefined }))).toBeNull();
    expect(readAuthorityPolicyRow(row({ policy: { ...clone(OWNER_DEFAULT_POLICY), extra: 1 } }))).toBeNull();
    expect(readAuthorityPolicyRow(row({ policy: null }))).toBeNull();
    for (const version of [0, -1, 1.5, 2_147_483_648, "x", null, undefined, Number.NaN]) expect(readAuthorityPolicyRow(row({ version })), String(version)).toBeNull();
    for (const tenant of ["", null, 5, undefined]) expect(readAuthorityPolicyRow(row({ tenant_id: tenant })), String(tenant)).toBeNull();
  });

  it("en rad som er rørt utenom tjenesten (policy endret, digest gammel) er uleselig", () => {
    const tampered = clone(OWNER_DEFAULT_POLICY);
    tampered["approval"]["approver_roles"] = ["owner", "admin"];
    expect(readAuthorityPolicyRow(row({ policy: tampered }))).toBeNull();
  });
});

describe("E. kodelistene og klientsikre mappinger (K3): hver intern kode mapper til ett av fem grove svar", () => {
  it("listene har ingen duplikater, og resolver- og godkjenningskodene overlapper ikke", () => {
    expect(new Set(AUTHORITY_REASONS).size).toBe(AUTHORITY_REASONS.length);
    expect(new Set(APPROVAL_V2_DENIAL_CODES).size).toBe(APPROVAL_V2_DENIAL_CODES.length);
    for (const code of APPROVAL_V2_DENIAL_CODES) expect((AUTHORITY_REASONS as readonly string[]).includes(code), code).toBe(false);
    expect(AUTHORITY_REASONS.length).toBe(AUTHORITY_ALLOW_REASONS.length + AUTHORITY_APPROVAL_REASONS.length + AUTHORITY_DENY_REASONS.length);
  });

  it("det finnes nøyaktig fem klientsikre koder", () => {
    expect([...AUTHORITY_CLIENT_REASONS]).toEqual(["approval_required", "approval_invalid", "approval_not_authorized", "reauthorization_required", "action_not_permitted"]);
    for (const code of AUTHORITY_CLIENT_REASONS) expect(AuthorityClientReasonSchema.safeParse(code).success).toBe(true);
  });

  it("HVER intern kode (resolver og godkjenning) mapper til et medlem av den klientsikre listen", () => {
    for (const code of [...AUTHORITY_REASONS, ...APPROVAL_V2_DENIAL_CODES]) expect((AUTHORITY_CLIENT_REASONS as readonly string[]).includes(clientSafeAuthorityReason(code)), code).toBe(true);
  });

  it("håndskrevne mappinger for hver gruppe (ingen orakel mellom medlemskap, rolle, grense, enhet og policy)", () => {
    const expected: Record<string, string> = {
      pc1_cross_entity: "approval_required", policy_approval_only: "approval_required", policy_requires_contract_v2: "approval_required", approval_downgrade: "approval_invalid",
      role_not_permitted: "action_not_permitted", viewer_auditor_read_only: "action_not_permitted", no_policy_external_tenant: "action_not_permitted", class_denied_by_policy: "action_not_permitted",
      auth_strength_insufficient: "reauthorization_required", cross_entity_not_listed: "action_not_permitted", binding_unavailable: "action_not_permitted",
      approver_device_limited: "approval_not_authorized", approver_device_revoked: "approval_not_authorized", approver_membership_expired: "approval_not_authorized", approver_role_not_permitted: "approval_not_authorized",
      approver_limit_exceeded: "approval_not_authorized", invalid_signature: "approval_invalid", expired: "approval_invalid", nonce_already_used: "approval_invalid",
      policy_version_mismatch: "reauthorization_required", policy_version_changed: "reauthorization_required", approver_epoch_changed: "reauthorization_required", approver_device_changed: "reauthorization_required",
      second_device_required: "approval_required", second_device_unavailable: "approval_not_authorized"
    };
    for (const [code, client] of Object.entries(expected)) expect(clientSafeAuthorityReason(code), code).toBe(client);
  });

  it("ukjente koder, prototype-navn og ikke-strenger mapper til den strengeste (action_not_permitted)", () => {
    for (const bad of ["no_such_code", "", "constructor", "__proto__", "toString", null, undefined, 5, {}]) expect(clientSafeAuthorityReason(bad), String(bad)).toBe("action_not_permitted");
  });

  it("type-vaktene er lukkede", () => {
    expect(isAuthorityReason("pc1_cross_entity")).toBe(true);
    expect(isAuthorityReason("expired")).toBe(false);
    expect(isApprovalV2DenialCode("expired")).toBe(true);
    expect(isApprovalV2DenialCode("pc1_cross_entity")).toBe(false);
    for (const bad of ["constructor", "", null, 5]) {
      expect(isAuthorityReason(bad)).toBe(false);
      expect(isApprovalV2DenialCode(bad)).toBe(false);
    }
  });

  it("lagrede årsaker har faste prefikser (policy-journalen): authority_v2_<kode> og class_d_v2_<kode>", () => {
    expect(AUTHORITY_RESOLVE_REASON_PREFIX).toBe("authority_v2_");
    expect(APPROVAL_V2_REASON_PREFIX).toBe("class_d_v2_");
    expect(authorityResolveStoredReason("role_not_permitted")).toBe("authority_v2_role_not_permitted");
    expect(approvalV2StoredReason("approver_limit_exceeded")).toBe("class_d_v2_approver_limit_exceeded");
    for (const code of APPROVAL_V2_DENIAL_CODES) expect(approvalV2StoredReason(code)).toMatch(/^class_d_v2_[a-z0-9_]+$/);
    for (const reason of AUTHORITY_REASONS) expect(authorityResolveStoredReason(reason)).toMatch(/^authority_v2_[a-z0-9_]+$/);
  });

  it("den fulle rekkefølgen i godkjenningskodene følger verifikasjonsrekkefølgen (struktur -> enhet -> tillit -> medlemskap -> rolle/grense -> signatur -> binding -> tid -> distinct-device -> forbruk)", () => {
    const order = ["malformed_approval_v2", "unknown_device", "approver_device_limited", "approver_membership_missing", "approver_role_not_permitted", "approver_limit_exceeded", "invalid_signature", "tenant_mismatch", "request_digest_mismatch", "issued_in_future", "second_device_required", "nonce_already_used", "policy_version_changed"];
    const positions = order.map((code) => (APPROVAL_V2_DENIAL_CODES as readonly string[]).indexOf(code));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });
});

describe("E2. feilkode-registeret (DX0) dekker hver lagrede årsak - snapshot-oppdatert", () => {
  const POLICY = "modules/policy/src/policy-gateway.ts";

  it("hver resolver-årsak (krev godkjenning og avslag) og hver godkjenningskode har en registrert feilkode i policy-journalen", () => {
    for (const reason of [...AUTHORITY_APPROVAL_REASONS, ...AUTHORITY_DENY_REASONS]) expect(errorCodeForLegacy(POLICY, authorityResolveStoredReason(reason)), reason).not.toBeNull();
    for (const code of APPROVAL_V2_DENIAL_CODES) expect(errorCodeForLegacy(POLICY, approvalV2StoredReason(code)), code).not.toBeNull();
  });

  it("allow-årsakene er ikke feil og har ingen kode", () => {
    for (const reason of AUTHORITY_ALLOW_REASONS) expect(errorCodeForLegacy(POLICY, authorityResolveStoredReason(reason)), reason).toBeNull();
  });

  it("noen håndskrevne koblinger (resolver og godkjenning peker på riktig stabil kode)", () => {
    expect(errorCodeForLegacy(POLICY, "authority_v2_pc1_cross_entity")).toBe("AUTH_TENANT.CROSS_ENTITY_APPROVAL_REQUIRED");
    expect(errorCodeForLegacy(POLICY, "authority_v2_cross_entity_not_listed")).toBe("AUTH_TENANT.CROSS_ENTITY_DENIED");
    expect(errorCodeForLegacy(POLICY, "authority_v2_approval_downgrade")).toBe("AUTH_TENANT.APPROVAL_DOWNGRADE");
    expect(errorCodeForLegacy(POLICY, "authority_v2_auth_strength_insufficient")).toBe("AUTH_TENANT.AUTH_STRENGTH_INSUFFICIENT");
    expect(errorCodeForLegacy(POLICY, "class_d_v2_approver_limit_exceeded")).toBe("AUTH_TENANT.APPROVER_LIMIT_EXCEEDED");
    expect(errorCodeForLegacy(POLICY, "class_d_v2_nonce_already_used")).toBe("AUTH_TENANT.APPROVAL_REPLAYED");
    expect(errorCodeForLegacy(POLICY, "class_d_v2_invalid_signature")).toBe("SECRET_IDENTITY.SIGNATURE_INVALID");
    expect(errorCodeForLegacy(POLICY, "class_d_v2_policy_version_changed")).toBe("AUTH_TENANT.APPROVAL_POLICY_STALE");
    expect(errorCodeForLegacy(POLICY, "class_d_v2_approver_device_revoked")).toBe("AUTH_TENANT.APPROVER_DEVICE_NOT_TRUSTED");
    expect(errorCodeForLegacy(POLICY, "class_d_v2_second_device_unavailable")).toBe("AUTH_TENANT.SECOND_DEVICE_EVIDENCE_REQUIRED");
  });
});

describe("F. revisjon og signaler (K10, K11): faste felt, aldri hemmeligheter", () => {
  it("revisjonstypene er faste", () => {
    expect({ ...AUTHORITY_AUDIT_TYPES }).toEqual({ would_deny: "authority.would_deny", would_require_approval: "authority.would_require_approval", denied: "authority.denied", policy_published: "authority.policy_published" });
    expect(Object.isFrozen(AUTHORITY_AUDIT_TYPES)).toBe(true);
  });

  it("nyttelasten har kun faste felt og kjente koder; alt annet blir `unknown`", () => {
    const payload = authorityAuditPayload({ mode: "enforce", stage: "resolve", cls: "D", policy_version: 3, contract: "v2", pc1: true, reasons: ["pc1_cross_entity", "expired", "SELVFOLGELIG_FRITEKST", "tenant-b"] });
    expect(payload).toEqual({ mode: "enforce", stage: "resolve", class: "D", policy_version: 3, contract: "v2", pc1: true, reasons: ["pc1_cross_entity", "expired", "unknown", "unknown"] });
    expect(Object.keys(payload).sort()).toEqual(["class", "contract", "mode", "pc1", "policy_version", "reasons", "stage"]);
  });

  it("ugyldige verdier blir `unknown`/null (aldri en rå verdi), listen kappes til 8", () => {
    const payload = authorityAuditPayload({ mode: "hemmelig" as never, stage: "x" as never, cls: "Z", policy_version: -4, contract: "v9" as never, pc1: "ja" as never, reasons: Array.from({ length: 20 }, () => "expired") });
    expect(payload).toEqual({ mode: "unknown", stage: "unknown", class: "unknown", policy_version: null, contract: "unknown", pc1: false, reasons: Array(8).fill("expired") });
    expect(authorityAuditPayload({ mode: "observe", stage: "consume", cls: "A", policy_version: 0, contract: "none", pc1: false, reasons: [] }).policy_version).toBe(0);
    expect(authorityAuditPayload({ mode: "observe", stage: "consume", cls: "A", policy_version: 2_147_483_648, contract: "none", pc1: false, reasons: [] }).policy_version).toBeNull();
    expect(authorityAuditPayload({ mode: "observe", stage: "consume", cls: "A", policy_version: 1.5, contract: "none", pc1: false, reasons: [] }).policy_version).toBeNull();
  });

  it("signalene har seks lukkede arter og strengt skjema (ingen parametre, beløp eller fritekst)", () => {
    expect([...AUTHORITY_SIGNAL_KINDS]).toEqual(["approval_denied", "approval_replay", "pc1_hit", "policy_version_changed", "class_d_denials_repeated", "external_tenant_in_owner_tenants"]);
    const good = { kind: "pc1_hit", tenant_id: "tenant-a", at_ms: 1_700_000_000_000, code: "pc1_cross_entity", person_id: "person-1", device_id: "dev-1", count: 3, correlation: "task-1" };
    expect(AuthoritySignalSchema.safeParse(good).success).toBe(true);
    expect(AuthoritySignalSchema.safeParse({ kind: "pc1_hit", tenant_id: "tenant-a", at_ms: 0 }).success).toBe(true);
    for (const bad of [{ ...good, kind: "other" }, { ...good, tenant_id: "" }, { ...good, tenant_id: "has space" }, { ...good, at_ms: -1 }, { ...good, code: "Fritekst Med Mellomrom" }, { ...good, count: 0 }, { ...good, amount: 5 }, { ...good, parameters: {} }, { ...good, person_id: "a b" }]) {
      expect(AuthoritySignalSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});
