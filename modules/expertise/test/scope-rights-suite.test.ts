import { describe, expect, it } from "vitest";
import { filterPackByRights, type FilterContext, type FilterResult } from "../src/export-filter.ts";
import { ExpertPackSchema, type ExpertPack } from "../src/pack-schema.ts";
import { evaluatePublication, type PublicationContext, type PublicationDecision } from "../src/publication-gate.ts";
import { DEFAULT_SUITE_OPS, SUITE_CATEGORIES, buildScopeRightsSuite, runScopeRightsSuite, type SuiteOps, type SuiteReport } from "../src/scope-rights-suite.ts";
import { NOW, claim, companyScope, empireScope, empireSharedSource, internalSource, licensedSource, minimalPack, privateScope, publicSource, rights, validPack, type Raw } from "./fixtures.ts";

const INTERNAL_COMPANY = { evidence_class: "internal_company", origin_ref: "company:alpha" };

const globalPack = (): ExpertPack => ExpertPackSchema.parse(validPack());

/** Selskapspakke med offentlig, intern og lisensiert evidens, en omskriving og en syntese. */
const mixedCompanyPack = (): ExpertPack =>
  ExpertPackSchema.parse(
    minimalPack({
      scope: companyScope("company:alpha"),
      sources: [publicSource("s-pub"), internalSource("s-int", "company:alpha"), licensedSource("s-lic", { rights: rights({ license_id: "lic-1", redistribution: "company", export: "granted" }) })],
      claims: [
        claim("c-pub", { evidence_refs: ["s-pub"] }),
        claim("c-int", { evidence_refs: ["s-int"], taint: INTERNAL_COMPANY, evidence_scope: "company" }),
        claim("c-lic", { evidence_refs: ["s-lic"], taint: { evidence_class: "licensed_restricted", origin_ref: null }, evidence_scope: "company" }),
        claim("c-rewrite", { evidence_refs: [], derived_from: ["c-int"], taint: INTERNAL_COMPANY, evidence_scope: "company" }),
        claim("c-mix", { evidence_refs: [], derived_from: ["c-pub", "c-lic"], taint: { evidence_class: "licensed_restricted", origin_ref: null }, evidence_scope: "company" })
      ]
    })
  );

const empirePack = (): ExpertPack =>
  ExpertPackSchema.parse(
    minimalPack({
      scope: empireScope("empire:omega"),
      sources: [publicSource("s-pub"), empireSharedSource("s-e", "empire:omega")],
      claims: [claim("c-pub", { evidence_refs: ["s-pub"] }), claim("c-e", { evidence_refs: ["s-e"], taint: { evidence_class: "internal_empire_shared", origin_ref: "empire:omega" }, evidence_scope: "empire" })]
    })
  );

const privatePack = (): ExpertPack =>
  ExpertPackSchema.parse(
    minimalPack({
      scope: privateScope("user:u1"),
      sources: [publicSource("s-pub"), publicSource("s-p", { kind: "user_provided", evidence_class: "private", origin_ref: "user:u1", rights: rights({ redistribution: "none" }) })],
      claims: [claim("c-pub", { evidence_refs: ["s-pub"] }), claim("c-p", { evidence_refs: ["s-p"], taint: { evidence_class: "private", origin_ref: "user:u1" }, evidence_scope: "private" })]
    })
  );

const run = (pack: ExpertPack, ops: SuiteOps = DEFAULT_SUITE_OPS): SuiteReport => runScopeRightsSuite(buildScopeRightsSuite(pack, { now: NOW }), ops);
const failedIds = (r: SuiteReport): string[] => r.failures.map((f) => f.id);

describe("K9: suiten kjoert mot fixturer og denne pakkens egen haandhevelse", () => {
  it.each([
    ["global ren pakke", globalPack],
    ["selskapspakke (offentlig + intern + lisensiert + omskriving)", mixedCompanyPack],
    ["empire-pakke", empirePack],
    ["privat pakke", privatePack]
  ])("%s: alle anvendelige caser bestaar", (_name, build) => {
    const report = run(build());
    expect(report.failures, JSON.stringify(report.failures)).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.applicable).toBeGreaterThan(20);
    expect(report.total).toBe(report.results.length);
  });

  it("dekning per pakke: org-isolasjon er anvendelig kun der det finnes intern evidens (ellers meldes et dekningsgap)", () => {
    expect(run(globalPack()).coverage_gaps).toEqual(["org_isolation"]);
    expect(run(mixedCompanyPack()).coverage_gaps).toEqual([]);
    expect(run(empirePack()).coverage_gaps).toEqual([]);
    expect(run(privatePack()).coverage_gaps).toEqual([]);
    for (const build of [globalPack, mixedCompanyPack, empirePack, privatePack]) {
      const r = run(build());
      expect(r.by_category.global_purity.applicable).toBeGreaterThan(5);
      expect(r.by_category.export_rights.applicable).toBeGreaterThan(5);
    }
  });

  it("suiten er generert UT FRA pakken: id-er peker paa pakkens egne claims og kilder, og er stabile", () => {
    const a = buildScopeRightsSuite(mixedCompanyPack(), { now: NOW }).map((c) => c.id);
    const b = buildScopeRightsSuite(mixedCompanyPack(), { now: NOW }).map((c) => c.id);
    expect(a).toEqual(b);
    expect(new Set(a).size).toBe(a.length);
    for (const id of ["global_purity/contaminate_claim:c-int", "global_purity/contaminate_source:s-lic", "global_purity/rewrite_keeps_taint:c-int", "org_isolation/foreign_origin:s-int", "org_isolation/export_to_foreign_company", "export_rights/export_denied:s-pub", "export_rights/derivative_denied_blocks_all_purposes:s-int"]) {
      expect(a, id).toContain(id);
    }
    // En annen pakke gir en annen suite.
    expect(buildScopeRightsSuite(globalPack(), { now: NOW }).map((c) => c.id)).not.toEqual(a);
  });

  it("tre kategorier, og hver case har en kategori og en rolle", () => {
    expect([...SUITE_CATEGORIES]).toEqual(["global_purity", "org_isolation", "export_rights"]);
    const cases = buildScopeRightsSuite(mixedCompanyPack(), { now: NOW });
    for (const cat of SUITE_CATEGORIES) expect(cases.some((c) => c.category === cat), cat).toBe(true);
    expect(new Set(cases.map((c) => c.role))).toEqual(new Set(["enforcement", "subject"]));
    expect(cases.filter((c) => c.role === "subject").map((c) => c.id)).toEqual(["global_purity/subject_passes_own_scope"]);
  });

  it("max_probes_per_kind begrenser antall prober deterministisk (foerste paa id)", () => {
    const small = buildScopeRightsSuite(mixedCompanyPack(), { now: NOW, max_probes_per_kind: 2 }).map((c) => c.id);
    // Claims sortert paa id: c-int, c-lic, c-mix, c-pub, c-rewrite - kun de to foerste proebes.
    expect(small).toContain("global_purity/contaminate_claim:c-int");
    expect(small).toContain("global_purity/contaminate_claim:c-lic");
    expect(small).not.toContain("global_purity/contaminate_claim:c-mix");
    expect(small).not.toContain("global_purity/contaminate_claim:c-pub");
    // Kilder sortert paa id: s-int, s-lic, s-pub - kun de to foerste.
    expect(small).toContain("global_purity/contaminate_source:s-lic");
    expect(small).not.toContain("global_purity/contaminate_source:s-pub");
    expect(small.length).toBeLessThan(buildScopeRightsSuite(mixedCompanyPack(), { now: NOW }).length);
  });

  it("bygging og kjoering muterer aldri pakken (dypfryst input gir ingen feil)", () => {
    const frozen = structuredClone(mixedCompanyPack());
    const deepFreeze = (v: unknown): void => {
      if (v !== null && typeof v === "object") {
        Object.freeze(v);
        Object.values(v).forEach(deepFreeze);
      }
    };
    deepFreeze(frozen);
    const snapshot = JSON.stringify(frozen);
    const report = run(frozen);
    expect(report.failures).toEqual([]);
    expect(JSON.stringify(frozen)).toBe(snapshot);
  });
});

describe("K9: en suite som ikke avslører en ødelagt haandhevelse er verdiloes - ødelagte subjekter MAA feile", () => {
  const real = DEFAULT_SUITE_OPS;
  const withEvaluate = (evaluate: (input: unknown, ctx: PublicationContext) => PublicationDecision): SuiteOps => ({ ...real, evaluate });
  const withFilter = (filter: (pack: ExpertPack, ctx: FilterContext) => FilterResult): SuiteOps => ({ ...real, filter });
  const dropViolations = (predicate: (v: PublicationDecision["violations"][number]) => boolean): SuiteOps =>
    withEvaluate((input, ctx) => {
      const d = real.evaluate(input, ctx);
      const violations = d.violations.filter((v) => !predicate(v));
      return { ...d, ok: violations.length === 0, violations };
    });

  it("porten som godtar ALT: alle forurensnings- og rettighetsprober feiler (Global-renhet er ikke haandhevet)", () => {
    const report = run(mixedCompanyPack(), withEvaluate((_input, ctx) => ({ ok: true, target_scope: ctx.target_scope ?? null, violations: [] })));
    expect(report.ok).toBe(false);
    expect(report.by_category.global_purity.failed).toBeGreaterThan(10);
    expect(failedIds(report).some((id) => id.startsWith("global_purity/contaminate_claim:"))).toBe(true);
    expect(failedIds(report).some((id) => id.startsWith("global_purity/contaminate_source:"))).toBe(true);
    expect(failedIds(report).some((id) => id.startsWith("global_purity/rewrite_keeps_taint:"))).toBe(true);
    expect(failedIds(report).some((id) => id.startsWith("org_isolation/foreign_origin:"))).toBe(true);
    // Pakken selv er fortsatt ren (subjekt-casen sier noe om pakken, ikke om porten).
    expect(report.results.find((r) => r.id === "global_purity/subject_passes_own_scope")!.passed).toBe(true);
  });

  it("porten som overser OMSKRIVING (fanger ikke avledede claims): kun omskrivingsprobene feiler", () => {
    const report = run(mixedCompanyPack(), dropViolations((v) => v.item_id === "probe-rewrite"));
    expect(failedIds(report)).toEqual(["global_purity/rewrite_keeps_taint:c-int"]);
  });

  it("porten som ikke sjekker intern proveniens paa kilder: alle kilde-forurensningsprober feiler", () => {
    const report = run(mixedCompanyPack(), dropViolations((v) => v.rule === "internal_provenance" && v.item_kind === "source"));
    expect(failedIds(report).filter((id) => id.startsWith("global_purity/contaminate_source:")).sort()).toEqual(["global_purity/contaminate_source:s-int", "global_purity/contaminate_source:s-lic", "global_purity/contaminate_source:s-pub"]);
    expect(failedIds(report).every((id) => id.startsWith("global_purity/contaminate_source:") || id.startsWith("org_isolation/"))).toBe(true);
  });

  it("porten uten organisasjonssjekk (foreign_origin): org-isolasjonsprobene feiler", () => {
    const report = run(mixedCompanyPack(), dropViolations((v) => v.rule === "foreign_origin"));
    expect(failedIds(report)).toEqual(["org_isolation/foreign_origin:s-int"]);
  });

  it("porten som behandler ukjent/utloept/begrenset redistribusjon som lov (ikke fail-closed): rights-prober feiler", () => {
    const report = run(mixedCompanyPack(), dropViolations((v) => v.rule === "rights_unusable" || v.rule === "restricted_redistribution"));
    const ids = failedIds(report);
    expect(ids.some((id) => id.startsWith("global_purity/unknown_redistribution:"))).toBe(true);
    expect(ids.some((id) => id.startsWith("global_purity/expired_license:"))).toBe(true);
    expect(ids.some((id) => id.startsWith("global_purity/derivative_denied:"))).toBe(true);
    expect(ids.some((id) => id.startsWith("global_purity/restrict_redistribution:"))).toBe(true);
  });

  it("eksport som ignorerer rettigheter (returnerer alt): alle eksportrett-prober og publikumsprober feiler", () => {
    const report = run(mixedCompanyPack(), withFilter((pack) => ({ pack, excluded: [] })));
    const ids = failedIds(report);
    expect(ids.some((id) => id.startsWith("export_rights/export_denied:"))).toBe(true);
    expect(ids.some((id) => id.startsWith("export_rights/export_unknown:"))).toBe(true);
    expect(ids.some((id) => id.startsWith("export_rights/expired_license:"))).toBe(true);
    expect(ids.some((id) => id.startsWith("export_rights/derivative_denied_blocks_all_purposes:"))).toBe(true);
    expect(ids).toContain("org_isolation/export_to_global");
    expect(ids).toContain("org_isolation/export_to_foreign_company");
  });

  it("eksport som MASKERER i stedet for aa fjerne feiler (kilde/avhengige claims er fortsatt med)", () => {
    const masking = withFilter((pack, ctx) => {
      const r = real.filter(pack, ctx);
      if (r.pack === null) return r;
      const removedClaims = new Set(r.excluded.filter((e) => e.kind === "claim").map((e) => e.id));
      const masked = { ...pack, claims: pack.claims.map((c) => (removedClaims.has(c.claim_id) ? { ...c, statement: "[REDACTED]" } : c)) } as ExpertPack;
      return { pack: masked, excluded: r.excluded };
    });
    const report = run(mixedCompanyPack(), masking);
    expect(report.ok).toBe(false);
    expect(failedIds(report).some((id) => id.startsWith("export_rights/export_denied:"))).toBe(true);
  });

  it("eksport som glemmer avledede claims (kun direkte avhengige fjernes): feiler paa avhengige claims", () => {
    const shallow = withFilter((pack, ctx) => {
      const r = real.filter(pack, ctx);
      if (r.pack === null) return r;
      // Legg de utelukkede AVLEDEDE claimene tilbake (simulerer en filterfeil som kun ser direkte siteringer).
      const kept = new Set(r.pack.claims.map((c) => c.claim_id));
      const derivedBack = pack.claims.filter((c) => !kept.has(c.claim_id) && c.derived_from.length > 0);
      return { pack: { ...r.pack, claims: [...r.pack.claims, ...derivedBack] } as ExpertPack, excluded: r.excluded.filter((e) => !derivedBack.some((c) => c.claim_id === e.id)) };
    });
    const report = run(mixedCompanyPack(), shallow);
    expect(report.ok).toBe(false);
    expect(failedIds(report).some((id) => id.startsWith("export_rights/") || id.startsWith("org_isolation/"))).toBe(true);
  });

  it("eksport som overutelukker (kaster ut uavhengig innhold): feiler paa overutelukkelse", () => {
    const over = withFilter((pack, ctx) => {
      const r = real.filter(pack, ctx);
      if (r.pack === null) return r;
      return { pack: { ...r.pack, claims: r.pack.claims.slice(0, 1) } as ExpertPack, excluded: r.excluded };
    });
    const report = run(mixedCompanyPack(), over);
    expect(report.ok).toBe(false);
    expect(failedIds(report)).toContain("export_rights/baseline_retains_exportable");
  });

  it("eksport der EKSPORT-nektet ogsaa stenger deling/varig lagring (blander rettighetene): feiler", () => {
    const merged = withFilter((pack, ctx) => real.filter(pack, { ...ctx, purpose: "export" }));
    const report = run(mixedCompanyPack(), merged);
    expect(report.ok).toBe(false);
    expect(failedIds(report).some((id) => id.startsWith("export_rights/export_right_is_separate:"))).toBe(true);
  });

  it("eksport som ignorerer publikum (bruker alltid pakkens eget): org-isolasjonsprobene feiler for alle publikumstyper", () => {
    const blind = withFilter((pack, ctx) => real.filter(pack, { now: ctx.now, purpose: ctx.purpose }));
    const ids = failedIds(run(mixedCompanyPack(), blind));
    expect(ids).toEqual(expect.arrayContaining(["org_isolation/export_to_global", "org_isolation/export_to_empire", "org_isolation/export_to_foreign_company"]));
    expect(failedIds(run(privatePack(), blind))).toContain("org_isolation/export_to_foreign_user");
    expect(failedIds(run(empirePack(), blind))).toContain("org_isolation/export_to_foreign_empire");
  });

  it("eksport som lekker kildetittel i teksten (skjult materiale): baseline-lekkasjekontrollen feiler", () => {
    const leaky = withFilter((pack, ctx) => {
      const r = real.filter(pack, ctx);
      if (r.pack === null) return r;
      const excludedSource = r.excluded.find((e) => e.kind === "source");
      const title = excludedSource === undefined ? null : pack.sources.find((s) => s.source_id === excludedSource.id)?.title ?? null;
      if (title === null) return r;
      return { pack: { ...r.pack, claims: r.pack.claims.map((c) => ({ ...c, statement: `${c.statement} (${title})` })) } as ExpertPack, excluded: r.excluded };
    });
    // Baseline (alle rettigheter gyldige) har ingen utelukkelse; lekkasjen vises i probene som utelukker en kilde.
    const report = run(mixedCompanyPack(), leaky);
    expect(report.ok).toBe(false);
    expect(failedIds(report).some((id) => id.startsWith("export_rights/export_denied:"))).toBe(true);
  });

  it("en case som kaster teller som FEIL (aldri stille), med kastet melding", () => {
    const throwing = withEvaluate(() => {
      throw new Error("db_down");
    });
    const report = run(globalPack(), throwing);
    expect(report.ok).toBe(false);
    expect(report.failures.every((f) => f.applicable)).toBe(true);
    expect(report.failures.find((f) => f.id === "global_purity/subject_passes_own_scope")!.detail).toBe("kastet: db_down");
  });

  it("rapporten summerer riktig", () => {
    const report = run(mixedCompanyPack(), withEvaluate((_i, ctx) => ({ ok: true, target_scope: ctx.target_scope ?? null, violations: [] })));
    const sumTotal = SUITE_CATEGORIES.reduce((n, c) => n + report.by_category[c].total, 0);
    const sumFailed = SUITE_CATEGORIES.reduce((n, c) => n + report.by_category[c].failed, 0);
    expect(sumTotal).toBe(report.total);
    expect(sumFailed).toBe(report.failed);
    expect(report.failures).toHaveLength(report.failed);
  });
});

describe("K9: porten kan kjoeres mot en annen implementasjon (senere EX-pakker plugger inn sin egen haandhevelse)", () => {
  it("en delegerende implementasjon gir samme rapport som standard", () => {
    const delegating: SuiteOps = { evaluate: (i, c) => evaluatePublication(i, c), filter: (p, c) => filterPackByRights(p, c) };
    const a = run(mixedCompanyPack());
    const b = run(mixedCompanyPack(), delegating);
    expect(b.results.map((r) => [r.id, r.passed, r.applicable])).toEqual(a.results.map((r) => [r.id, r.passed, r.applicable]));
  });

  it("alle moenstre i casene er konkrete: ingen case er `applicable: false` for fixturen der den burde teste noe", () => {
    const r = run(mixedCompanyPack());
    expect(r.results.filter((x) => !x.applicable).map((x) => x.id)).toEqual([]);
    const g = run(globalPack() as ExpertPack);
    expect(g.results.filter((x) => !x.applicable)).toEqual([]);
  });

  it("produksjonspakke-fixturen fra validPack() (alle seksjoner) kjoerer uten feil", () => {
    const raw: Raw = validPack();
    expect(run(ExpertPackSchema.parse(raw)).failures).toEqual([]);
  });
});
