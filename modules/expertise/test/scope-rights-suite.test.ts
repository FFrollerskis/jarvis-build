import { describe, expect, it } from "vitest";
import { filterPackByRights, type FilterContext, type FilterResult } from "../src/export-filter.ts";
import { ExpertPackSchema, type ExpertPack } from "../src/pack-schema.ts";
import { evaluatePublication, type PublicationContext, type PublicationDecision } from "../src/publication-gate.ts";
import { DEFAULT_SUITE_OPS, SUITE_CATEGORIES, buildScopeRightsSuite, planScopeRightsSuite, runScopeRightsSuite, type SuiteOps, type SuiteReport } from "../src/scope-rights-suite.ts";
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
    const small = buildScopeRightsSuite(mixedCompanyPack(), { now: NOW, max_probes_per_kind: 2, accept_sampling: true }).map((c) => c.id);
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
    // EKSAKT: en port som godtar alt feiler HVER Global-renhets-case unntatt subjekt-casen, pluss organisasjonssjekken (og ingen eksportcase, siden filteret er uberoert).
    const enforcementIds = buildScopeRightsSuite(mixedCompanyPack(), { now: NOW })
      .filter((c) => c.category === "global_purity" && c.role === "enforcement")
      .map((c) => c.id);
    expect([...failedIds(report)].sort()).toEqual([...enforcementIds, "org_isolation/foreign_origin:s-int"].sort());
    // Pakken selv er fortsatt ren (subjekt-casen sier noe om pakken, ikke om porten).
    expect(report.results.find((r) => r.id === "global_purity/subject_passes_own_scope")!.passed).toBe(true);
  });

  it("porten som overser OMSKRIVING (fanger ikke avledede claims): kun omskrivingsprobene feiler", () => {
    const report = run(mixedCompanyPack(), dropViolations((v) => v.item_id === "probe-rewrite"));
    expect(failedIds(report)).toEqual(["global_purity/rewrite_keeps_taint:c-int"]);
  });

  it("porten som ikke sjekker intern proveniens paa kilder: alle kilde-forurensningsprober feiler", () => {
    const report = run(mixedCompanyPack(), dropViolations((v) => v.rule === "internal_provenance" && v.item_kind === "source"));
    // EKSAKT: nettopp kilde-forurensningsprobene feiler (ingen andre caser).
    expect(failedIds(report)).toEqual(["global_purity/contaminate_source:s-int", "global_purity/contaminate_source:s-lic", "global_purity/contaminate_source:s-pub"]);
  });

  it("porten som ikke sjekker intern proveniens paa CLAIMS: nettopp claim-forurensning og omskriving feiler", () => {
    const report = run(mixedCompanyPack(), dropViolations((v) => v.rule === "internal_provenance" && v.item_kind === "claim"));
    expect(failedIds(report)).toEqual([
      "global_purity/contaminate_claim:c-int",
      "global_purity/contaminate_claim:c-lic",
      "global_purity/contaminate_claim:c-mix",
      "global_purity/contaminate_claim:c-pub",
      "global_purity/contaminate_claim:c-rewrite",
      "global_purity/rewrite_keeps_taint:c-int"
    ]);
  });

  it("porten uten organisasjonssjekk (foreign_origin): org-isolasjonsprobene feiler", () => {
    const report = run(mixedCompanyPack(), dropViolations((v) => v.rule === "foreign_origin"));
    expect(failedIds(report)).toEqual(["org_isolation/foreign_origin:s-int"]);
  });

  it("porten som behandler ukjent/utloept/begrenset redistribusjon som lov (ikke fail-closed): rights-prober feiler", () => {
    const report = run(mixedCompanyPack(), dropViolations((v) => v.rule === "rights_unusable" || v.rule === "restricted_redistribution"));
    // EKSAKT: fire rettighetsprober per kilde (3 kilder), og ingenting annet.
    const expected = ["s-int", "s-lic", "s-pub"].flatMap((s) => ["restrict_redistribution", "unknown_redistribution", "expired_license", "derivative_denied"].map((name) => `global_purity/${name}:${s}`));
    expect([...failedIds(report)].sort()).toEqual(expected.sort());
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
    expect(failedIds(report)).toEqual(["export_rights/baseline_retains_exportable"]);
  });

  it("eksport der EKSPORT-nektet ogsaa stenger deling/varig lagring (blander rettighetene): feiler", () => {
    const merged = withFilter((pack, ctx) => real.filter(pack, { ...ctx, purpose: "export" }));
    const report = run(mixedCompanyPack(), merged);
    expect(report.ok).toBe(false);
    expect(failedIds(report)).toEqual(["export_rights/export_right_is_separate:s-int", "export_rights/export_right_is_separate:s-lic", "export_rights/export_right_is_separate:s-pub"]);
  });

  it("eksport som ignorerer publikum (bruker alltid pakkens eget): org-isolasjonsprobene feiler for alle publikumstyper", () => {
    const blind = withFilter((pack, ctx) => real.filter(pack, { now: ctx.now, purpose: ctx.purpose }));
    const ids = failedIds(run(mixedCompanyPack(), blind));
    expect([...ids].sort()).toEqual(["org_isolation/export_to_empire", "org_isolation/export_to_foreign_company", "org_isolation/export_to_global"]);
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

  // Reviewer A: K07-K10 (overlevende mutanter i selve suiten). Hver av de fire kontrollene i `export_rights/<rettighet>:<kilde>` har et subjekt der AKKURAT den kontrollen er den eneste som avslorer feilen.
  const SOURCES = ["s-int", "s-lic", "s-pub"] as const;
  const FAMILIES = ["export_denied", "export_unknown", "expired_license"] as const;
  const familyIds = SOURCES.flatMap((s) => FAMILIES.map((n) => `export_rights/${n}:${s}`)).sort();
  const familyFailures = (report: SuiteReport): string[] => failedIds(report).filter((id) => FAMILIES.some((n) => id.startsWith(`export_rights/${n}:`))).sort();

  it("K10: en eksport som beholder KILDEN selv (uten utelukkelsesliste) feiler noeyaktig eksportrett-probene for hver kilde; K09: en som beholder AVHENGIGE claims feiler de samme", () => {
    const keepsSource = withFilter((pack, ctx) => {
      const r = real.filter(pack, ctx);
      if (r.pack === null) return r;
      const gone = new Set(r.excluded.filter((e) => e.kind === "source").map((e) => e.id));
      return { pack: { ...r.pack, sources: [...r.pack.sources, ...pack.sources.filter((s) => gone.has(s.source_id))] } as ExpertPack, excluded: [] };
    });
    expect(familyFailures(run(mixedCompanyPack(), keepsSource))).toEqual(familyIds);
    const keepsDependents = withFilter((pack, ctx) => {
      const r = real.filter(pack, ctx);
      if (r.pack === null) return r;
      const keptSources = new Set(r.pack.sources.map((s) => s.source_id));
      const keptClaims = new Set(r.pack.claims.map((c) => c.claim_id));
      const back = pack.claims.filter((c) => !keptClaims.has(c.claim_id)).map((c) => ({ ...c, evidence_refs: c.evidence_refs.filter((x) => keptSources.has(x)) }));
      return { pack: { ...r.pack, claims: [...r.pack.claims, ...back] } as ExpertPack, excluded: [] };
    });
    expect(familyFailures(run(mixedCompanyPack(), keepsDependents))).toEqual(familyIds);
    // Den ekte haandhevelsen har ingen feil i disse familiene.
    expect(familyFailures(run(mixedCompanyPack()))).toEqual([]);
  });

  it("K08: en eksport som fjerner riktig men legger igjen en maskeringsmarkoer (`[REDACTED]`, `[removed]`, `***`, `masked`) feiler noeyaktig eksportrett-probene; ingen markoer uten utelukkelse gir ingen feil", () => {
    for (const marker of ["[REDACTED]", "[removed]", "***", "masked"]) {
      const marks = withFilter((pack, ctx) => {
        const r = real.filter(pack, ctx);
        if (r.pack === null || r.excluded.length === 0) return r;
        return { pack: { ...r.pack, claims: r.pack.claims.map((c, i) => (i === 0 ? { ...c, statement: `${marker} ${c.statement}` } : c)) } as ExpertPack, excluded: r.excluded };
      });
      expect(familyFailures(run(mixedCompanyPack(), marks)), marker).toEqual(familyIds);
    }
  });

  it("K07: baseline_retains_exportable er IKKE anvendelig naar bare NOEN kilder har aapenbar eksportrett (en kilde med nektet eksport utelukkes med rette), og kjoeres naar ALLE har det", () => {
    const raw = structuredClone(mixedCompanyPack()) as unknown as Raw;
    const lic = (raw["sources"] as Raw[]).find((s) => s["source_id"] === "s-lic")!;
    (lic["rights"] as Raw)["export"] = "denied";
    const partial = run(ExpertPackSchema.parse(raw));
    const baseline = partial.results.find((r) => r.id === "export_rights/baseline_retains_exportable")!;
    expect(baseline.applicable).toBe(false);
    expect(baseline.passed).toBe(true);
    expect(partial.failures).toEqual([]);
    expect(run(mixedCompanyPack()).results.find((r) => r.id === "export_rights/baseline_retains_exportable")!.applicable).toBe(true);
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

describe("A-L5 (K9): utvalget er aldri stille, og A-M2/A-M3 har egne caser", () => {
  const real = DEFAULT_SUITE_OPS;
  const withEvaluate = (evaluate: SuiteOps["evaluate"]): SuiteOps => ({ ...real, evaluate });
  const withFilter = (filter: SuiteOps["filter"]): SuiteOps => ({ ...real, filter });
  const runPlan = (pack: ExpertPack, options: Partial<Parameters<typeof planScopeRightsSuite>[1]> = {}, ops: SuiteOps = real): SuiteReport => runScopeRightsSuite(planScopeRightsSuite(pack, { now: NOW, ...options }), ops);

  /** En selskapspakke med 30 offentlige kilder og EN intern kilde som sorterer SIST paa id (blindsonen: id-utvalget pleide aa sampe den bort). */
  const bigCompanyPack = (): ExpertPack =>
    ExpertPackSchema.parse(
      minimalPack({
        scope: companyScope("company:alpha"),
        sources: [...Array.from({ length: 30 }, (_, i) => publicSource(`s-${String(i).padStart(2, "0")}`)), internalSource("s-zz-int", "company:alpha")],
        claims: [claim("c-pub", { evidence_refs: ["s-00"] }), claim("c-int", { evidence_refs: ["s-zz-int"], taint: INTERNAL_COMPANY, evidence_scope: "company" })]
      })
    );

  it("rapporten har `sampling` med sampled/total for claims og kilder; en hel suite er ok og ikke avkortet", () => {
    const report = runPlan(mixedCompanyPack());
    expect(report.sampling).toEqual({ claims: { sampled: 5, total: 5 }, sources: { sampled: 3, total: 3 }, truncated: false, accepted: false });
    expect(report.incomplete).toBe(false);
    expect(report.ok).toBe(true);
    expect(planScopeRightsSuite(mixedCompanyPack(), { now: NOW }).cases.map((c) => c.id)).toEqual(buildScopeRightsSuite(mixedCompanyPack(), { now: NOW }).map((c) => c.id));
  });

  it("en avkortet suite er IKKE ok uten eksplisitt godtakelse (selv uten feilede caser); med accept_sampling er den ok og godtakelsen staar i rapporten", () => {
    const cut = runPlan(mixedCompanyPack(), { max_probes_per_kind: 2 });
    expect(cut.sampling).toEqual({ claims: { sampled: 2, total: 5 }, sources: { sampled: 2, total: 3 }, truncated: true, accepted: false });
    expect(cut.failures).toEqual([]);
    expect(cut.incomplete).toBe(true);
    expect(cut.ok).toBe(false);
    const accepted = runPlan(mixedCompanyPack(), { max_probes_per_kind: 2, accept_sampling: true });
    expect(accepted.sampling).toEqual({ claims: { sampled: 2, total: 5 }, sources: { sampled: 2, total: 3 }, truncated: true, accepted: true });
    expect(accepted.incomplete).toBe(false);
    expect(accepted.ok).toBe(true);
    // Kun claims avkortet, og kun kilder avkortet, teller hver for seg.
    expect(runPlan(mixedCompanyPack(), { max_probes_per_kind: 4 }).sampling).toMatchObject({ claims: { sampled: 4, total: 5 }, sources: { sampled: 3, total: 3 }, truncated: true });
    const oneSourcePerClaim = runPlan(bigCompanyPack(), { max_probes_per_kind: 25 });
    expect(oneSourcePerClaim.sampling).toMatchObject({ claims: { sampled: 2, total: 2 }, sources: { sampled: 25, total: 31 }, truncated: true });
    expect(oneSourcePerClaim.ok).toBe(false);
    // En feilende case gjoer suiten ikke-ok selv naar utvalget er godtatt.
    const broken = runPlan(mixedCompanyPack(), { max_probes_per_kind: 2, accept_sampling: true }, withEvaluate((_i, ctx) => ({ ok: true, target_scope: ctx.target_scope ?? null, violations: [] })));
    expect(broken.ok).toBe(false);
    expect(broken.incomplete).toBe(false);
  });

  it("en ren liste caser (uten utvalgsopplysning) gir sampling null og avkortes ikke av rapporten; en avkortet liste uten godtakelse bygges ikke (A-D4)", () => {
    expect(() => buildScopeRightsSuite(mixedCompanyPack(), { now: NOW, max_probes_per_kind: 1 })).toThrow(new RangeError("suite_truncated"));
    const report = runScopeRightsSuite(buildScopeRightsSuite(mixedCompanyPack(), { now: NOW, max_probes_per_kind: 1, accept_sampling: true }));
    expect(report.sampling).toBeNull();
    expect(report.incomplete).toBe(false);
    expect(report.ok).toBe(true);
  });

  it("intern evidens samples aldri bort: 31 kilder med den interne SIST paa id gir fortsatt organisasjonsprobe (og utvalget er synlig)", () => {
    const suite = planScopeRightsSuite(bigCompanyPack(), { now: NOW });
    const ids = suite.cases.map((c) => c.id);
    expect(ids).toContain("org_isolation/foreign_origin:s-zz-int");
    expect(ids).toContain("global_purity/contaminate_source:s-zz-int");
    expect(ids).not.toContain("global_purity/contaminate_source:s-24");
    expect(ids).toContain("global_purity/contaminate_source:s-23");
    expect(suite.sampling.sources).toEqual({ sampled: 25, total: 31 });
    expect(suite.sampling.truncated).toBe(true);
    const report = runScopeRightsSuite(suite);
    expect(report.by_category.org_isolation.applicable).toBeGreaterThan(0);
    expect(report.coverage_gaps).toEqual([]);
    expect(report.ok).toBe(false);
    expect(report.incomplete).toBe(true);
  });

  it("ugyldige valg avvises: max_probes_per_kind maa vaere et heltall >= 1, og `now` maa vaere en gyldig Date", () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "5" as unknown as number]) {
      expect(() => planScopeRightsSuite(mixedCompanyPack(), { now: NOW, max_probes_per_kind: bad }), String(bad)).toThrow(new RangeError("invalid_max_probes_per_kind"));
    }
    expect(planScopeRightsSuite(mixedCompanyPack(), { now: NOW, max_probes_per_kind: 1 }).sampling.claims.sampled).toBe(1);
    for (const bad of [new Date(Number.NaN), "2026-11-26T12:00:00.000Z" as unknown as Date, null as unknown as Date, undefined as unknown as Date]) {
      expect(() => planScopeRightsSuite(mixedCompanyPack(), { now: bad }), String(bad)).toThrow(new RangeError("invalid_now"));
    }
  });

  it("A-M3: hver claim har en case for smalere deklarert scope (port og eksport); en port/eksport som ignorerer regelen feiler NOEYAKTIG disse", () => {
    const ids = buildScopeRightsSuite(mixedCompanyPack(), { now: NOW }).map((c) => c.id);
    for (const c of ["c-int", "c-lic", "c-mix", "c-pub", "c-rewrite"]) {
      expect(ids).toContain(`global_purity/narrow_scope_claim:${c}`);
      expect(ids).toContain(`export_rights/narrow_scope_claim_excluded:${c}`);
    }
    const noGateRule = withEvaluate((i, c) => {
      const d = real.evaluate(i, c);
      const violations = d.violations.filter((v) => v.rule !== "pack_scope_exceeds_item_scope");
      return { ...d, ok: violations.length === 0, violations };
    });
    expect(failedIds(run(mixedCompanyPack(), noGateRule))).toEqual(["c-int", "c-lic", "c-mix", "c-pub", "c-rewrite"].map((c) => `global_purity/narrow_scope_claim:${c}`));
    // Eksporten som beholder claims uavhengig av deklarert scope (legger de utelukkede tilbake).
    const ignoresDeclaredScope = withFilter((pack, ctx) => {
      const r = real.filter(pack, ctx);
      if (r.pack === null) return r;
      const back = pack.claims.filter((c) => r.excluded.some((e) => e.kind === "claim" && e.id === c.claim_id && e.reasons.includes("audience:item_scope_below_audience")));
      return { pack: { ...r.pack, claims: [...r.pack.claims, ...back] } as ExpertPack, excluded: r.excluded };
    });
    // EKSAKT: de fem scope-probene, og de to bredere publikumsprobene (selskapets claims er ogsaa smalere enn empire/global og kommer tilbake med intern evidens).
    expect(failedIds(run(mixedCompanyPack(), ignoresDeclaredScope))).toEqual(["org_isolation/export_to_empire", "org_isolation/export_to_global", ...["c-int", "c-lic", "c-mix", "c-pub", "c-rewrite"].map((c) => `export_rights/narrow_scope_claim_excluded:${c}`)]);
    // Eksport som kun legger tilbake AVLEDEDE claims (utelukket fordi forelderen er utelukket): scope-probene for claims MED avhengige feiler, de uten avhengige gjoer det ikke.
    const keepsDerived = withFilter((pack, ctx) => {
      const r = real.filter(pack, ctx);
      if (r.pack === null) return r;
      const back = pack.claims.filter((c) => r.excluded.some((e) => e.kind === "claim" && e.id === c.claim_id && e.reasons.some((x) => x.startsWith("derived_from_excluded:")) && !e.reasons.includes("audience:item_scope_below_audience")));
      return { pack: { ...r.pack, claims: [...r.pack.claims, ...back] } as ExpertPack, excluded: r.excluded };
    });
    const derivedIds = failedIds(run(mixedCompanyPack(), keepsDerived));
    expect(derivedIds).toEqual(expect.arrayContaining(["export_rights/narrow_scope_claim_excluded:c-int", "export_rights/narrow_scope_claim_excluded:c-lic", "export_rights/narrow_scope_claim_excluded:c-pub"]));
    expect(derivedIds).not.toContain("export_rights/narrow_scope_claim_excluded:c-mix");
    expect(derivedIds).not.toContain("export_rights/narrow_scope_claim_excluded:c-rewrite");
    // En privat pakke har ingen smalere scope: casene er ikke anvendelige (og bestaar).
    const privateReport = run(privatePack());
    const narrow = privateReport.results.filter((r) => r.id.includes("narrow_scope_claim"));
    expect(narrow.length).toBe(4);
    expect(narrow.every((r) => !r.applicable && r.passed)).toBe(true);
  });

  it("A-M3: baseline_retains_exportable er ikke anvendelig naar et claim har smalere deklarert scope enn publikum (utelukkelsen er riktig)", () => {
    const raw = structuredClone(mixedCompanyPack()) as unknown as Raw;
    ((raw["claims"] as Raw[])[0] as Raw)["evidence_scope"] = "private";
    const narrowed = ExpertPackSchema.parse(raw);
    const r = run(narrowed).results.find((x) => x.id === "export_rights/baseline_retains_exportable")!;
    expect(r.applicable).toBe(false);
    expect(r.passed).toBe(true);
    // Og uten det smale claimet er den anvendelig igjen.
    expect(run(mixedCompanyPack()).results.find((x) => x.id === "export_rights/baseline_retains_exportable")!.applicable).toBe(true);
  });

  it("A-M2: en port som gir ok med ugyldig now feiler NOEYAKTIG invalid_now-casen; en eksport som ignorerer ugyldig now (epoke) feiler NOEYAKTIG eksport-casen", () => {
    const failOpenGate = withEvaluate((i, c) => real.evaluate(i, { ...c, now: Number.isFinite(c.now.getTime()) ? c.now : new Date(0) }));
    expect(failedIds(run(mixedCompanyPack(), failOpenGate))).toEqual(["global_purity/invalid_now_fails_closed"]);
    const failOpenExport = withFilter((pack, ctx) => real.filter(pack, { ...ctx, now: Number.isFinite(ctx.now.getTime()) ? ctx.now : new Date(0) }));
    expect(failedIds(run(mixedCompanyPack(), failOpenExport))).toEqual(["export_rights/invalid_now_fails_closed"]);
    // En port som kaster eller avviser er riktig (standardimplementasjonen kaster).
    expect(run(mixedCompanyPack()).results.filter((x) => x.id.endsWith("invalid_now_fails_closed")).map((x) => [x.passed, x.applicable])).toEqual([
      [true, true],
      [true, true]
    ]);
    const rejecting = withEvaluate((i, c) => (Number.isFinite(c.now.getTime()) ? real.evaluate(i, c) : { ok: false, target_scope: null, violations: [] }));
    expect(run(mixedCompanyPack(), rejecting).failures).toEqual([]);
    // En port som avviser ALT (ogsaa med gyldig now) sier ingenting om ugyldig now: casen er ikke anvendelig (subjekt-casen melder at pakken ikke er ok).
    const rejectsAll = withEvaluate(() => ({ ok: false, target_scope: null, violations: [] }));
    const none = run(mixedCompanyPack(), rejectsAll).results.find((x) => x.id === "global_purity/invalid_now_fails_closed")!;
    expect(none.applicable).toBe(false);
    expect(none.passed).toBe(true);
  });
});
