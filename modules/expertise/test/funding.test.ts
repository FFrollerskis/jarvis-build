import { describe, expect, it } from "vitest";
import { ExpertManifestSchema, type PackScopeRef } from "../src/pack-schema.ts";
import { BILLING_SCOPE_TYPES, evaluateJobFunding, isValidatedFunding, requireValidatedFunding, type FundingIssueCode, type ValidatedFunding } from "../src/funding.ts";
import { validPack, type Raw } from "./fixtures.ts";

const scope = (s: Raw): PackScopeRef => ExpertManifestSchema.parse({ ...(validPack()["expert"] as Raw), scope: s }).scope;

const SCOPES: Record<string, PackScopeRef> = {
  global: scope({ kind: "global", owner_ref: null, company_ref: null, access_ref: null }),
  empire: scope({ kind: "empire", owner_ref: "empire:omega", company_ref: null, access_ref: null }),
  company: scope({ kind: "company", owner_ref: "company:alpha", company_ref: "company:alpha", access_ref: null }),
  business_unit: scope({ kind: "business_unit", owner_ref: "bu:x", company_ref: "company:alpha", access_ref: null }),
  restricted: scope({ kind: "restricted", owner_ref: "company:alpha", company_ref: "company:alpha", access_ref: "roleset:r1" }),
  private_company: scope({ kind: "private", owner_ref: "user:u1", company_ref: "company:alpha", access_ref: null }),
  private_no_company: scope({ kind: "private", owner_ref: "user:u1", company_ref: null, access_ref: null })
};

const alloc = (shares: Array<[string, number]> = [["company:alpha", 6000], ["company:beta", 4000]]) => ({ policy_ref: "alloc:policy-1", approved_by_ref: "approval:ap-1", shares: shares.map(([legal_entity_ref, basis_points]) => ({ legal_entity_ref, basis_points })) });
const funding = (over: Raw = {}): Raw => ({ billing_scope_type: "company", billing_scope_id: "company:alpha", funding_legal_entity_id: "company:alpha", cost_center: "cc-growth", allocation: null, ...over });
const codes = (input: unknown, s: PackScopeRef): FundingIssueCode[] => {
  const d = evaluateJobFunding(input, s);
  return d.allowed ? [] : [...new Set(d.issues.map((i) => i.code))].sort();
};

describe("K16: gyldig finansiering per scope (alle tillatte kombinasjoner)", () => {
  const valid: Array<[string, Raw]> = [
    ["global", funding({ billing_scope_type: "platform", billing_scope_id: "platform:main", funding_legal_entity_id: "operator:platform" })],
    ["empire", funding({ billing_scope_type: "empire", billing_scope_id: "empire:omega", funding_legal_entity_id: "company:alpha" })],
    ["empire", funding({ billing_scope_type: "empire", billing_scope_id: "empire:omega", funding_legal_entity_id: null, allocation: alloc() })],
    ["company", funding()],
    ["business_unit", funding()],
    ["restricted", funding()],
    ["private_company", funding()]
  ];

  it.each(valid.map((v, i) => [`${v[0]} #${i}`, v[0], v[1]] as const))("%s er tillatt og gir en forseglet, frosset ValidatedFunding", (_name, kind, input) => {
    const d = evaluateJobFunding(input, SCOPES[kind]!);
    expect(d.allowed).toBe(true);
    if (!d.allowed) return;
    expect(d.issues).toEqual([]);
    expect(isValidatedFunding(d.funding)).toBe(true);
    expect(Object.isFrozen(d.funding)).toBe(true);
    expect(d.funding.cost_center).toBe("cc-growth");
    expect(d.funding.payers.length).toBeGreaterThan(0);
    expect(requireValidatedFunding(d.funding)).toBe(d.funding);
  });

  it("betalerne er det som faktisk betaler (sponsor, fordelingens enheter sortert, eller plattformoperatoeren)", () => {
    const sponsor = evaluateJobFunding(funding({ billing_scope_type: "empire", billing_scope_id: "empire:omega", funding_legal_entity_id: "company:beta" }), SCOPES["empire"]!);
    expect(sponsor.allowed && sponsor.funding.payers).toEqual(["company:beta"]);
    const split = evaluateJobFunding(funding({ billing_scope_type: "empire", billing_scope_id: "empire:omega", funding_legal_entity_id: null, allocation: alloc([["company:zeta", 2500], ["company:alpha", 7500]]) }), SCOPES["empire"]!);
    expect(split.allowed && split.funding.payers).toEqual(["company:alpha", "company:zeta"]);
    expect(split.allowed && split.funding.allocation?.shares.map((s) => s.legal_entity_ref)).toEqual(["company:alpha", "company:zeta"]);
    const platform = evaluateJobFunding(funding({ billing_scope_type: "platform", billing_scope_id: "platform:main", funding_legal_entity_id: "operator:platform" }), SCOPES["global"]!);
    expect(platform.allowed && platform.funding.payers).toEqual(["operator:platform"]);
  });
});

describe("K16/T15: jobb uten billing scope og funding owner STARTER IKKE", () => {
  it("manglende finansiering (null/undefined) er funding_missing for ALLE scope", () => {
    for (const [name, s] of Object.entries(SCOPES)) {
      for (const input of [null, undefined]) {
        const d = evaluateJobFunding(input, s);
        expect(d.allowed, name).toBe(false);
        expect(d.issues[0]!.code, name).toBe("funding_missing");
        expect(d.funding).toBeNull();
      }
    }
  });

  it("hvert paakrevd felt mangler for seg: schema_invalid med sti", () => {
    for (const key of ["billing_scope_type", "billing_scope_id", "funding_legal_entity_id", "cost_center", "allocation"]) {
      const input = funding();
      delete input[key];
      const d = evaluateJobFunding(input, SCOPES["company"]!);
      expect(d.allowed, key).toBe(false);
      expect(d.issues.some((i) => i.code === "schema_invalid" && i.path === key), key).toBe(true);
    }
  });

  it("ikke-objekt og tomt objekt avvises, og ukjente felt (strengt) ogsaa", () => {
    for (const bad of ["x", 1, [], {}, funding({ budget_nok: 100 }), funding({ sponsor: "company:alpha" })]) expect(evaluateJobFunding(bad, SCOPES["company"]!).allowed, JSON.stringify(bad)).toBe(false);
  });

  it("cost_center er alltid paakrevd og maa vaere en ID (ikke fritekst)", () => {
    for (const cc of ["", " ", "Growth Marketing", "UPPER", "a".repeat(81), null]) expect(evaluateJobFunding(funding({ cost_center: cc }), SCOPES["company"]!).allowed, String(cc)).toBe(false);
    expect(evaluateJobFunding(funding({ cost_center: "cc-1" }), SCOPES["company"]!).allowed).toBe(true);
  });

  it("billing_scope_type utenfor company/empire/platform avvises", () => {
    expect([...BILLING_SCOPE_TYPES]).toEqual(["company", "empire", "platform"]);
    expect(evaluateJobFunding(funding({ billing_scope_type: "owner" }), SCOPES["company"]!).allowed).toBe(false);
  });
});

describe("K16/D-EX-10: ingen anonym delt kostnad", () => {
  it("Global pakke kan ALDRI belastes et tenant-selskap eller en Empire - heller ikke eksplisitt", () => {
    const g = SCOPES["global"]!;
    expect(codes(funding(), g)).toContain("global_pack_must_be_platform_funded");
    expect(codes(funding({ billing_scope_type: "empire", billing_scope_id: "empire:omega" }), g)).toContain("global_pack_must_be_platform_funded");
    expect(codes(funding({ billing_scope_type: "platform", billing_scope_id: "platform:main", funding_legal_entity_id: "company:alpha" }), g)).toEqual(["platform_requires_operator_entity"]);
    expect(codes(funding({ billing_scope_type: "platform", billing_scope_id: "platform:main", funding_legal_entity_id: null }), g)).toEqual(["funding_entity_required"]);
    expect(codes(funding({ billing_scope_type: "platform", billing_scope_id: "platform:main", funding_legal_entity_id: "operator:platform", allocation: alloc() }), g)).toEqual(["allocation_invalid"]);
    expect(codes(funding({ billing_scope_type: "platform", billing_scope_id: "company:alpha", funding_legal_entity_id: "operator:platform" }), g)).toEqual(["billing_id_mismatch"]);
  });

  it("selskapspakke: selskapet maa vaere pakkens, og finansierende enhet maa vaere selskapet selv", () => {
    for (const kind of ["company", "business_unit", "restricted", "private_company"]) {
      const s = SCOPES[kind]!;
      expect(codes(funding({ billing_scope_id: "company:beta", funding_legal_entity_id: "company:beta" }), s), kind).toEqual(["billing_id_mismatch"]);
      expect(codes(funding({ funding_legal_entity_id: "company:beta" }), s), kind).toEqual(["funding_entity_must_equal_billing_company"]);
      expect(codes(funding({ funding_legal_entity_id: null }), s), kind).toEqual(["funding_entity_required"]);
      expect(codes(funding({ allocation: alloc() }), s), kind).toEqual(["allocation_invalid"]);
      expect(codes(funding({ billing_scope_type: "empire", billing_scope_id: "empire:omega" }), s), kind).toEqual(expect.arrayContaining(["scope_billing_mismatch"]));
      expect(codes(funding({ billing_scope_type: "platform", billing_scope_id: "platform:main", funding_legal_entity_id: "operator:platform" }), s), kind).toEqual(["scope_billing_mismatch"]);
    }
  });

  it("Empire-delt pakke: EN sponsor ELLER en godkjent fordeling - aldri begge, aldri ingen", () => {
    const e = SCOPES["empire"]!;
    const base = { billing_scope_type: "empire", billing_scope_id: "empire:omega" };
    expect(codes(funding({ ...base, funding_legal_entity_id: "company:alpha" }), e)).toEqual([]);
    expect(codes(funding({ ...base, funding_legal_entity_id: null, allocation: alloc() }), e)).toEqual([]);
    expect(codes(funding({ ...base, funding_legal_entity_id: "company:alpha", allocation: alloc() }), e)).toEqual(["sponsor_and_allocation_conflict"]);
    expect(codes(funding({ ...base, funding_legal_entity_id: null, allocation: null }), e)).toEqual(["empire_requires_sponsor_or_allocation"]);
    expect(codes(funding({ ...base, funding_legal_entity_id: "operator:platform" }), e)).toEqual(["funding_entity_required"]);
    expect(codes(funding({ billing_scope_type: "empire", billing_scope_id: "empire:other", funding_legal_entity_id: "company:alpha" }), e)).toEqual(["billing_id_mismatch"]);
    expect(codes(funding({ billing_scope_type: "company", billing_scope_id: "company:alpha" }), e)).toEqual(["scope_billing_mismatch"]);
    expect(codes(funding({ billing_scope_type: "platform", billing_scope_id: "platform:main", funding_legal_entity_id: "operator:platform" }), e)).toEqual(["scope_billing_mismatch"]);
  });

  it("fordelingen maa summere til 10000 bp, ha unike selskapsenheter og minst to deler", () => {
    const e = SCOPES["empire"]!;
    const base = { billing_scope_type: "empire", billing_scope_id: "empire:omega", funding_legal_entity_id: null };
    expect(codes(funding({ ...base, allocation: alloc([["company:a", 5000], ["company:b", 4999]]) }), e)).toEqual(["allocation_invalid"]);
    expect(codes(funding({ ...base, allocation: alloc([["company:a", 5000], ["company:b", 5001]]) }), e)).toEqual(["allocation_invalid"]);
    expect(codes(funding({ ...base, allocation: alloc([["company:a", 5000], ["company:a", 5000]]) }), e)).toEqual(["allocation_invalid"]);
    expect(codes(funding({ ...base, allocation: alloc([["company:a", 10000]]) }), e)).toEqual(["schema_invalid"]);
    expect(codes(funding({ ...base, allocation: alloc([["empire:x", 5000], ["company:b", 5000]]) }), e)).toEqual(["allocation_invalid"]);
    expect(codes(funding({ ...base, allocation: alloc([["company:a", 0], ["company:b", 10000]]) }), e)).toEqual(["schema_invalid"]);
    expect(codes(funding({ ...base, allocation: alloc([["company:a", 3333], ["company:b", 3333], ["company:c", 3334]]) }), e)).toEqual([]);
    expect(codes(funding({ ...base, allocation: { policy_ref: "alloc:p", shares: alloc().shares } }), e)).toEqual(["schema_invalid"]);
  });

  it("privat pakke uten selskap har ingen betaler og starter ikke", () => {
    expect(codes(funding(), SCOPES["private_no_company"]!)).toEqual(["private_pack_without_company"]);
    expect(codes(null, SCOPES["private_no_company"]!)).toEqual(["funding_missing"]);
  });
});

describe("K16: uttommende matrise - noeyaktig de tillatte kombinasjonene er tillatt", () => {
  const variants: Record<string, (billingId: string) => Raw> = {
    none: () => ({ funding_legal_entity_id: null, allocation: null }),
    sponsor_same_company: () => ({ funding_legal_entity_id: "company:alpha", allocation: null }),
    sponsor_other_company: () => ({ funding_legal_entity_id: "company:beta", allocation: null }),
    operator: () => ({ funding_legal_entity_id: "operator:platform", allocation: null }),
    allocation: () => ({ funding_legal_entity_id: null, allocation: alloc() })
  };
  const billingId = (type: string, s: PackScopeRef): string => (type === "company" ? (s.company_ref ?? "company:alpha") : type === "empire" ? (s.kind === "empire" ? (s.owner_ref as string) : "empire:omega") : "platform:main");

  it("105 kombinasjoner (7 scope x 3 faktureringstyper x 5 finansieringskilder): kun 8 er tillatt", () => {
    const allowed: string[] = [];
    let total = 0;
    for (const [name, s] of Object.entries(SCOPES)) {
      for (const type of BILLING_SCOPE_TYPES) {
        for (const [vname, build] of Object.entries(variants)) {
          total += 1;
          const d = evaluateJobFunding(funding({ billing_scope_type: type, billing_scope_id: billingId(type, s), ...build(billingId(type, s)) }), s);
          if (d.allowed) allowed.push(`${name}|${type}|${vname}`);
        }
      }
    }
    expect(total).toBe(105);
    expect(allowed.sort()).toEqual(
      [
        "global|platform|operator",
        "empire|empire|sponsor_same_company",
        "empire|empire|sponsor_other_company",
        "empire|empire|allocation",
        "company|company|sponsor_same_company",
        "business_unit|company|sponsor_same_company",
        "restricted|company|sponsor_same_company",
        "private_company|company|sponsor_same_company"
      ].sort()
    );
  });
});

describe("K16: forseglet finansiering kan ikke forfalskes (funding avgjoeres FOER Authority Plane)", () => {
  it("et vanlig objekt med samme felt er IKKE validert, og requireValidatedFunding kaster", () => {
    const d = evaluateJobFunding(funding(), SCOPES["company"]!);
    if (!d.allowed) throw new Error("fixture");
    const forged = { ...d.funding };
    expect(isValidatedFunding(forged)).toBe(false);
    expect(() => requireValidatedFunding(forged)).toThrow("funding_not_validated");
    for (const v of [null, undefined, 1, "x", {}, []]) expect(isValidatedFunding(v)).toBe(false);
  });

  it("typesystemet nekter en rå verdi der ValidatedFunding kreves", () => {
    const startJob = (f: ValidatedFunding): string => f.cost_center;
    // @ts-expect-error - et rått objekt er ikke en validert finansiering
    expect(() => startJob({ billing_scope_type: "company", billing_scope_id: "company:alpha", funding_legal_entity_id: "company:alpha", cost_center: "cc-1", allocation: null, payers: [] })).not.toThrow();
    const d = evaluateJobFunding(funding(), SCOPES["company"]!);
    if (d.allowed) expect(startJob(d.funding)).toBe("cc-growth");
  });

  it("resultatet er frosset og input muteres ikke; samme input gir samme beslutning", () => {
    const input = funding({ billing_scope_type: "empire", billing_scope_id: "empire:omega", funding_legal_entity_id: null, allocation: alloc([["company:b", 4000], ["company:a", 6000]]) });
    const snapshot = JSON.stringify(input);
    const a = evaluateJobFunding(input, SCOPES["empire"]!);
    const b = evaluateJobFunding(input, SCOPES["empire"]!);
    expect(JSON.stringify(input)).toBe(snapshot);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    if (a.allowed) {
      expect(Object.isFrozen(a.funding.payers)).toBe(true);
      expect(Object.isFrozen(a.funding.allocation)).toBe(true);
    }
  });

  it("funn rapporteres alle (ikke bare det foerste), med sti", () => {
    const d = evaluateJobFunding(funding({ billing_scope_type: "company", billing_scope_id: "company:beta", funding_legal_entity_id: "company:zzz", allocation: alloc() }), SCOPES["company"]!);
    expect(d.allowed).toBe(false);
    expect(new Set(d.issues.map((i) => i.code))).toEqual(new Set(["billing_id_mismatch", "allocation_invalid", "funding_entity_must_equal_billing_company"]));
    for (const i of d.issues) expect(i.detail.length).toBeGreaterThan(0);
  });
});
