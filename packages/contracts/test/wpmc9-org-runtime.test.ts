import { describe, expect, it } from "vitest";
import {
  MC_PER_ORG_FANOUT_ENV, ORG_RUNTIME_AUDIT_TYPES, ORG_RUNTIME_ERROR_CODES, ORG_RUNTIME_JOB_ID_RE, ORG_RUNTIME_SIGNAL_KINDS, OrgRuntimeContextSchema, PER_ORG_FANOUT_MODES, ResolutionScopeSchema, SWEEP_AUDIENCES, SWEEP_CATALOGS, SWEEP_CREDENTIALS,
  SWEEP_EXCLUSION_CODES, SWEEP_IDENTITIES, SWEEP_SCHEDULER_LINKS, SweepFanoutSpecSchema, VAULT_ENVIRONMENTS, VAULT_JOB_CLASSES, isOrgRuntimeErrorCode, isSweepExclusionCode, perOrgFanoutConfigProblems, perOrgFanoutMode
} from "../src/index.ts";

/**
 * WP-MC9 del a (A1): REN logikk i `packages/contracts/src/org-runtime.ts` - flagget (eksakt off|observe|enforce), konteksten (ÉN org + ÉN miljø + ÉT kapabilitetssett; ukjent nøkkel avvises), sveipregisterets radform og de lukkede kodesettene.
 * Alt er deterministisk; ingen I/O.
 */
const code26 = (n: number): string => `${"a".repeat(24)}${"abcdefghijklmnopqrstuvwxyz234567"[n % 32]}${"a"}`;

const validSpec = {
  job_name: "stripe-payment-sync", fn: "runStripePaymentSyncForAllTenants", catalog: "business", identity: "none", credentials: "owner_global", connector_ids: ["stripe"], uses_model: false, audience: "org_internal", retention: false,
  scheduler_link: "direct", reason: "syntetisk testrad"
};
const validContext = { tenant_id: "tenant-a", environment: "prod", job_class: "scheduled", job_id: "stripe-payment-sync", capability: { sweep: "stripe-payment-sync", connector_ids: ["stripe"] } };

describe("flagg: eksakt off|observe|enforce (A1)", () => {
  it("navnet og modusene er nøyaktig de i ordren", () => {
    expect(MC_PER_ORG_FANOUT_ENV).toBe("JARVIS_MC_PER_ORG_FANOUT");
    expect([...PER_ORG_FANOUT_MODES]).toEqual(["off", "observe", "enforce"]);
  });

  it("usatt, tom streng og off er off; observe/enforce slår på", () => {
    expect(perOrgFanoutMode({})).toBe("off");
    expect(perOrgFanoutMode({ JARVIS_MC_PER_ORG_FANOUT: "" })).toBe("off");
    expect(perOrgFanoutMode({ JARVIS_MC_PER_ORG_FANOUT: "off" })).toBe("off");
    expect(perOrgFanoutMode({ JARVIS_MC_PER_ORG_FANOUT: "observe" })).toBe("observe");
    expect(perOrgFanoutMode({ JARVIS_MC_PER_ORG_FANOUT: "enforce" })).toBe("enforce");
  });

  it("store/små bokstaver, mellomrom og ukjente verdier er off OG en oppstartsfeil (aldri en stille off eller en stille enforce)", () => {
    for (const bad of ["Observe", "OBSERVE", "ENFORCE", "Enforce", " observe", "observe ", " enforce", "enforce ", "\tenforce", "true", "1", "on", "enforced", "observe,enforce", "enable", "OFF", "Off", " off", "off ", "false", "0", "disabled", "\u00a0observe"]) {
      expect(perOrgFanoutMode({ JARVIS_MC_PER_ORG_FANOUT: bad }), JSON.stringify(bad)).toBe("off");
      expect(perOrgFanoutConfigProblems({ JARVIS_MC_PER_ORG_FANOUT: bad, JARVIS_ENV: "prod" }), JSON.stringify(bad)).toEqual(["per_org_fanout_mode_invalid"]);
    }
  });

  it("AV har ingen konfigurasjonsproblemer uansett miljø; PÅ krever et lukket JARVIS_ENV", () => {
    for (const mode of [undefined, "", "off"]) for (const env of [undefined, "", "production", "x", "Prod"]) expect(perOrgFanoutConfigProblems({ JARVIS_MC_PER_ORG_FANOUT: mode, JARVIS_ENV: env })).toEqual([]);
    for (const mode of ["observe", "enforce"]) {
      expect(perOrgFanoutConfigProblems({ JARVIS_MC_PER_ORG_FANOUT: mode })).toEqual(["per_org_fanout_environment_missing"]);
      expect(perOrgFanoutConfigProblems({ JARVIS_MC_PER_ORG_FANOUT: mode, JARVIS_ENV: "" })).toEqual(["per_org_fanout_environment_missing"]);
      for (const bad of ["production", "Prod", " prod", "dev ", "test", "PROD"]) expect(perOrgFanoutConfigProblems({ JARVIS_MC_PER_ORG_FANOUT: mode, JARVIS_ENV: bad }), bad).toEqual(["per_org_fanout_environment_invalid"]);
      for (const env of VAULT_ENVIRONMENTS) expect(perOrgFanoutConfigProblems({ JARVIS_MC_PER_ORG_FANOUT: mode, JARVIS_ENV: env })).toEqual([]);
    }
  });

  it("meldingene bærer aldri verdien (kun lukkede koder)", () => {
    const secretLooking = ["p", "w", "-", "x", "y"].join("");
    const problems = perOrgFanoutConfigProblems({ JARVIS_MC_PER_ORG_FANOUT: secretLooking, JARVIS_ENV: "prod" });
    expect(JSON.stringify(problems)).not.toContain(secretLooking);
  });
});

describe("OrgRuntimeContext: ÉN org + ÉN miljø + ÉT kapabilitetssett (A1)", () => {
  it("en gyldig kontekst parses og bærer nøyaktig feltene", () => {
    expect(OrgRuntimeContextSchema.parse(validContext)).toEqual(validContext);
    const minimal = { tenant_id: "tenant-b", environment: "dev", job_class: "scheduled", capability: { connector_ids: [] } };
    expect(OrgRuntimeContextSchema.parse(minimal)).toEqual(minimal);
    const withRefs = { ...validContext, capability: { ...validContext.capability, secret_ref_ids: [`sref_${code26(3)}`] } };
    expect(OrgRuntimeContextSchema.parse(withRefs)).toEqual(withRefs);
  });

  it("en ukjent nøkkel avvises, både øverst og i kapabiliteten (.strict())", () => {
    expect(OrgRuntimeContextSchema.safeParse({ ...validContext, extra: 1 }).success).toBe(false);
    expect(OrgRuntimeContextSchema.safeParse({ ...validContext, tenant_ids: ["tenant-a"] }).success).toBe(false);
    expect(OrgRuntimeContextSchema.safeParse({ ...validContext, capability: { ...validContext.capability, scopes: [] } }).success).toBe(false);
    expect(OrgRuntimeContextSchema.safeParse({ ...validContext, capability: { ...validContext.capability, secret_value: "x" } }).success).toBe(false);
  });

  it("påkrevde felt mangler = avvist; miljø og jobbklasse er de lukkede listene", () => {
    for (const key of ["tenant_id", "environment", "job_class", "capability"] as const) {
      const { [key]: _omitted, ...rest } = validContext;
      void _omitted;
      expect(OrgRuntimeContextSchema.safeParse(rest).success, key).toBe(false);
    }
    expect(OrgRuntimeContextSchema.safeParse({ ...validContext, capability: { sweep: "x-sweep" } }).success).toBe(false);
    for (const environment of VAULT_ENVIRONMENTS) expect(OrgRuntimeContextSchema.safeParse({ ...validContext, environment }).success, environment).toBe(true);
    for (const bad of ["production", "Prod", "test", "", "prod "]) expect(OrgRuntimeContextSchema.safeParse({ ...validContext, environment: bad }).success, bad).toBe(false);
    for (const job_class of VAULT_JOB_CLASSES) expect(OrgRuntimeContextSchema.safeParse({ ...validContext, job_class }).success, job_class).toBe(true);
    for (const bad of ["Scheduled", "cron", "", "scheduled "]) expect(OrgRuntimeContextSchema.safeParse({ ...validContext, job_class: bad }).success, bad).toBe(false);
  });

  it("tenant-id, jobb-id, connector-id og secret_ref-id har sine former", () => {
    for (const bad of ["", "A", "a", "-tenant", "Tenant-A", "tenant a", "tenant/../x", "tenant\u0000", "a".repeat(65)]) expect(OrgRuntimeContextSchema.safeParse({ ...validContext, tenant_id: bad }).success, JSON.stringify(bad)).toBe(false);
    for (const bad of ["", "-job", " job", "job id", "a".repeat(129)]) expect(OrgRuntimeContextSchema.safeParse({ ...validContext, job_id: bad }).success, JSON.stringify(bad)).toBe(false);
    for (const bad of ["Stripe", "s", "1stripe", "str-ipe", "a".repeat(41)]) expect(OrgRuntimeContextSchema.safeParse({ ...validContext, capability: { connector_ids: [bad] } }).success, bad).toBe(false);
    for (const bad of ["sref_short", `SREF_${code26(1)}`, "sref_" + "1".repeat(26)]) expect(OrgRuntimeContextSchema.safeParse({ ...validContext, capability: { connector_ids: [], secret_ref_ids: [bad] } }).success, bad).toBe(false);
  });

  it("jobb-id-formen er den SAMME som vault-scopets (en drift-test): begge avgjør likt for en rekke verdier", () => {
    const samples = ["stripe-payment-sync", "a", "A", "0", "tool-ledger-reconcile", "job:1", "job.2", "job_3", "-x", ".x", "_x", ":x", " x", "x y", "x/y", "x".repeat(128), "x".repeat(129), "", "æ", "x\n"];
    for (const id of samples) {
      const viaScope = ResolutionScopeSchema.safeParse({ tenant_id: "tenant-a", environment: "prod", job_class: "scheduled", job_id: id }).success;
      const viaContext = OrgRuntimeContextSchema.safeParse({ ...validContext, job_id: id }).success;
      expect(viaContext, JSON.stringify(id)).toBe(viaScope);
      expect(ORG_RUNTIME_JOB_ID_RE.test(id), JSON.stringify(id)).toBe(viaScope);
    }
  });
});

describe("SweepFanoutSpec: radformen i sveipregisteret (A3)", () => {
  it("en gyldig rad parses; en rad med indirekte kobling krever indirect_via", () => {
    expect(SweepFanoutSpecSchema.parse(validSpec)).toEqual(validSpec);
    const indirect = { ...validSpec, job_name: "vision-maintenance-sweep", fn: "runVisionMaintenanceSweepForAllTenants", credentials: "none", connector_ids: [], scheduler_link: "indirect", indirect_via: "apps/api/src/vision-runtime.ts" };
    expect(SweepFanoutSpecSchema.parse(indirect)).toEqual(indirect);
  });

  it("en ukjent nøkkel avvises (.strict()) og hvert felt er påkrevd (unntatt indirect_via)", () => {
    expect(SweepFanoutSpecSchema.safeParse({ ...validSpec, extra: true }).success).toBe(false);
    for (const key of Object.keys(validSpec)) {
      const copy: Record<string, unknown> = { ...validSpec };
      delete copy[key];
      expect(SweepFanoutSpecSchema.safeParse(copy).success, key).toBe(false);
    }
  });

  it("verdiene er de lukkede listene; en ukjent verdi avvises", () => {
    expect([...SWEEP_CATALOGS]).toEqual(["business", "all"]);
    expect([...SWEEP_IDENTITIES]).toEqual(["system", "owner", "none"]);
    expect([...SWEEP_CREDENTIALS]).toEqual(["none", "owner_global", "per_org"]);
    expect([...SWEEP_AUDIENCES]).toEqual(["org_internal", "owner"]);
    expect([...SWEEP_SCHEDULER_LINKS]).toEqual(["direct", "indirect"]);
    for (const [key, bad] of [["catalog", "personal"], ["identity", "Owner"], ["credentials", "shared"], ["audience", "member"], ["scheduler_link", "scheduled"]] as const) expect(SweepFanoutSpecSchema.safeParse({ ...validSpec, [key]: bad }).success, key).toBe(false);
    for (const [key, bad] of [["uses_model", "false"], ["retention", 0]] as const) expect(SweepFanoutSpecSchema.safeParse({ ...validSpec, [key]: bad }).success, key).toBe(false);
  });

  it("connector_ids hører sammen med credentials: tom hvis og bare hvis credentials = none; ingen duplikater", () => {
    expect(SweepFanoutSpecSchema.safeParse({ ...validSpec, credentials: "none", connector_ids: ["stripe"] }).success).toBe(false);
    expect(SweepFanoutSpecSchema.safeParse({ ...validSpec, credentials: "owner_global", connector_ids: [] }).success).toBe(false);
    expect(SweepFanoutSpecSchema.safeParse({ ...validSpec, credentials: "per_org", connector_ids: [] }).success).toBe(false);
    expect(SweepFanoutSpecSchema.safeParse({ ...validSpec, credentials: "per_org", connector_ids: ["stripe"] }).success).toBe(true);
    expect(SweepFanoutSpecSchema.safeParse({ ...validSpec, connector_ids: ["stripe", "stripe"] }).success).toBe(false);
    expect(SweepFanoutSpecSchema.safeParse({ ...validSpec, credentials: "none", connector_ids: [] }).success).toBe(true);
  });

  it("scheduler_link og indirect_via hører sammen; navn og funksjon har sine former", () => {
    expect(SweepFanoutSpecSchema.safeParse({ ...validSpec, scheduler_link: "indirect" }).success).toBe(false);
    expect(SweepFanoutSpecSchema.safeParse({ ...validSpec, scheduler_link: "direct", indirect_via: "x" }).success).toBe(false);
    for (const bad of ["Stripe", "s", "stripe_sync", "1abc", "-abc", "a".repeat(65), ""]) expect(SweepFanoutSpecSchema.safeParse({ ...validSpec, job_name: bad }).success, bad).toBe(false);
    for (const bad of ["runStripe", "stripeForAllTenants", "RunStripeForAllTenants", "run_stripe_ForAllTenants", "runForAllTenants", "", "runStripeForAllTenants()"]) expect(SweepFanoutSpecSchema.safeParse({ ...validSpec, fn: bad }).success, bad).toBe(false);
    expect(SweepFanoutSpecSchema.safeParse({ ...validSpec, reason: "" }).success).toBe(false);
    expect(SweepFanoutSpecSchema.safeParse({ ...validSpec, reason: "x".repeat(601) }).success).toBe(false);
  });

  it("grensene, begge sider: jobbnavn 3 til 64 tegn, høyst 16 connectorer per rad og per kapabilitet, høyst 32 hemmelighetsreferanser", () => {
    const name = (n: number): string => `a${"b".repeat(n - 1)}`;
    expect(SweepFanoutSpecSchema.safeParse({ ...validSpec, job_name: name(2) }).success).toBe(false);
    expect(SweepFanoutSpecSchema.safeParse({ ...validSpec, job_name: name(3) }).success).toBe(true);
    expect(SweepFanoutSpecSchema.safeParse({ ...validSpec, job_name: name(64) }).success).toBe(true);
    expect(SweepFanoutSpecSchema.safeParse({ ...validSpec, job_name: name(65) }).success).toBe(false);
    const connectors = (n: number): string[] => Array.from({ length: n }, (_, i) => `conn${String.fromCharCode(97 + Math.floor(i / 26))}${String.fromCharCode(97 + (i % 26))}`);
    expect(SweepFanoutSpecSchema.safeParse({ ...validSpec, connector_ids: connectors(16) }).success).toBe(true);
    expect(SweepFanoutSpecSchema.safeParse({ ...validSpec, connector_ids: connectors(17) }).success).toBe(false);
    expect(OrgRuntimeContextSchema.safeParse({ ...validContext, capability: { connector_ids: connectors(16) } }).success).toBe(true);
    expect(OrgRuntimeContextSchema.safeParse({ ...validContext, capability: { connector_ids: connectors(17) } }).success).toBe(false);
    const refs = (n: number): string[] => Array.from({ length: n }, (_, i) => `sref_${code26(i)}`);
    expect(OrgRuntimeContextSchema.safeParse({ ...validContext, capability: { connector_ids: [], secret_ref_ids: refs(32) } }).success).toBe(true);
    expect(OrgRuntimeContextSchema.safeParse({ ...validContext, capability: { connector_ids: [], secret_ref_ids: refs(33) } }).success).toBe(false);
  });
});

describe("lukkede kodesett (A1)", () => {
  it("ekskluderingskodene er nøyaktig de i ordren, i avgjørelsens prøverekkefølge, uten duplikater", () => {
    expect([...SWEEP_EXCLUSION_CODES]).toEqual([
      "external_tenant_in_owner_tenants", "org_profile_missing", "external_org_owner_identity", "external_org_owner_audience", "external_org_model_egress_unsettled", "external_org_shared_credential", "external_org_no_own_connection", "connection_not_usable"
    ]);
    expect(new Set(SWEEP_EXCLUSION_CODES).size).toBe(SWEEP_EXCLUSION_CODES.length);
  });

  it("feilkodene er lukket, skilt fra ekskluderingskodene (en ekskludering er aldri en feil)", () => {
    expect([...ORG_RUNTIME_ERROR_CODES]).toEqual(["org_facts_unavailable", "org_runtime_nested_org", "org_runtime_context_invalid", "org_runtime_install_conflict", "org_runtime_unknown_sweep"]);
    for (const code of ORG_RUNTIME_ERROR_CODES) expect(isSweepExclusionCode(code), code).toBe(false);
    for (const code of SWEEP_EXCLUSION_CODES) expect(isOrgRuntimeErrorCode(code), code).toBe(false);
  });

  it("typevaktene godtar kun kjente koder (ukjent, tom, annen type og store bokstaver er avvist)", () => {
    for (const code of SWEEP_EXCLUSION_CODES) expect(isSweepExclusionCode(code)).toBe(true);
    for (const code of ORG_RUNTIME_ERROR_CODES) expect(isOrgRuntimeErrorCode(code)).toBe(true);
    for (const bad of ["", "EXTERNAL_ORG_SHARED_CREDENTIAL", "unknown", " org_profile_missing", null, undefined, 1, {}, []]) {
      expect(isSweepExclusionCode(bad)).toBe(false);
      expect(isOrgRuntimeErrorCode(bad)).toBe(false);
    }
  });

  it("revisjonstypene og signalene er nøyaktig de i ordren", () => {
    expect([...ORG_RUNTIME_AUDIT_TYPES]).toEqual(["org_runtime.fanout_excluded", "org_runtime.would_exclude"]);
    expect([...ORG_RUNTIME_SIGNAL_KINDS]).toEqual(["external_tenant_in_owner_tenants"]);
  });

  it("navnevakten (wpmc7-fix1-boundary 5b): ingen kode har _v2_ i navnet", () => {
    for (const code of [...SWEEP_EXCLUSION_CODES, ...ORG_RUNTIME_ERROR_CODES, ...ORG_RUNTIME_AUDIT_TYPES, ...ORG_RUNTIME_SIGNAL_KINDS]) expect(code.includes("_v2_"), code).toBe(false);
  });
});
