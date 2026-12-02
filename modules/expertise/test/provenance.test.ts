import { describe, expect, it } from "vitest";
import { CLEAN_TAINT, makeTaint } from "../src/evidence.ts";
import { ClaimSchema, ExpertPackSchema, type Claim } from "../src/pack-schema.ts";
import { analyzeProvenance, audienceOfScope, audienceViolations, deriveClaim, deriveMaxPackScope, itemKeyString, packScopeAllowed, taintOfSource } from "../src/provenance.ts";
import { PACK_SCOPES } from "../src/scope.ts";
import { NOW, claim, companyScope, empireScope, empireSharedSource, internalSource, licensedSource, minimalPack, privateScope, publicSource, rights, setAt, validPack, type Raw } from "./fixtures.ts";

const parse = (raw: Raw) => ExpertPackSchema.parse(raw);
const iso = (ms: number): string => new Date(ms).toISOString();
const day = 86_400_000;

describe("K4: kilde-taint", () => {
  const source = (raw: Raw) => parse(minimalPack({ sources: [raw], claims: [claim("c-1", { evidence_refs: [raw["source_id"]] })] })).sources[0]!;

  it("offentlig kilde gir ren klasse, ingen opphav og ingen scope-grense under global", () => {
    const t = taintOfSource(source(publicSource("s")), NOW);
    expect(t).toEqual(makeTaint({ classes: ["public_shareable"], ceilings: ["global"] }));
    expect(t.restrictions).toEqual([]);
  });

  it("intern kilde bærer klasse, opphav og redistribusjonsgrense", () => {
    const t = taintOfSource(source(internalSource("s", "company:alpha")), NOW);
    expect(t.classes).toEqual(["internal_company"]);
    expect(t.origins).toEqual(["company:alpha"]);
    expect(t.ceilings).toEqual(["company"]);
  });

  it("eksportnekt, ukjent eksport og utloept lisens gir eksportbegrensning som arves", () => {
    for (const r of [rights({ export: "denied" }), rights({ export: "unknown" }), rights({ license_expires_at: iso(NOW.getTime() - day), license_id: "lic-1" })]) {
      expect(taintOfSource(source(publicSource("s", { rights: r })), NOW).restrictions).toEqual(["export_denied"]);
    }
  });

  it("kilde som ikke kan lagres varig faar grense `none` (ukjent redistribusjon, nektet avledet bruk, utloept)", () => {
    for (const r of [rights({ redistribution: "unknown" }), rights({ derivative: "denied" }), rights({ derivative: "unknown" }), rights({ access: "denied" }), rights({ license_expires_at: iso(NOW.getTime() - 1), license_id: "l" })]) {
      expect(taintOfSource(source(publicSource("s", { rights: r })), NOW).ceilings).toEqual(["none"]);
    }
  });

  it("tidspunktet teller: samme kilde er lagringsdyktig foer utloep og ikke etter", () => {
    const s = source(publicSource("s", { rights: rights({ license_expires_at: iso(NOW.getTime() + day), license_id: "l" }) }));
    expect(taintOfSource(s, NOW).ceilings).toEqual(["global"]);
    expect(taintOfSource(s, new Date(NOW.getTime() + 2 * day)).ceilings).toEqual(["none"]);
  });
});

describe("K4: taint overlever syntese og omskriving", () => {
  const base = (): Raw =>
    minimalPack({
      sources: [publicSource("s-pub"), internalSource("s-int", "company:alpha")],
      claims: [
        claim("c-pub", { evidence_refs: ["s-pub"] }),
        claim("c-int", { evidence_refs: ["s-int"], taint: { evidence_class: "internal_company", origin_ref: "company:alpha" }, evidence_scope: "company" }),
        // Omskriving: deklarert offentlig, men avledet fra den interne claimen.
        claim("c-rewrite", { evidence_refs: [], derived_from: ["c-int"] }),
        // Omskriving av omskrivingen (to ledd).
        claim("c-rewrite2", { evidence_refs: [], derived_from: ["c-rewrite"] }),
        // Syntese av en ren og en intern claim.
        claim("c-mix", { evidence_refs: [], derived_from: ["c-pub", "c-int"] })
      ]
    });

  it("effektiv taint arves transitivt gjennom derived_from, uansett deklarert etikett", () => {
    const report = analyzeProvenance(parse(base()), NOW);
    const get = (id: string) => report.byKey.get(itemKeyString({ kind: "claim", id }))!;
    expect(get("c-pub").effective.classes).toEqual(["public_shareable"]);
    for (const id of ["c-int", "c-rewrite", "c-rewrite2", "c-mix"]) {
      expect(get(id).effective.classes, id).toContain("internal_company");
      expect(get(id).effective.origins, id).toEqual(["company:alpha"]);
      expect(get(id).ceiling, id).toBe("company");
    }
    expect(get("c-rewrite2").claim_ids).toEqual(["c-int", "c-rewrite", "c-rewrite2"]);
    expect(get("c-rewrite2").source_ids).toEqual(["s-int"]);
    expect(get("c-mix").claim_ids).toEqual(["c-int", "c-mix", "c-pub"]);
    expect(get("c-mix").source_ids).toEqual(["s-int", "s-pub"]);
  });

  it("en omskrevet claim som deklarerer seg offentlig er `understated` (forsoek paa aa vaske taint)", () => {
    const report = analyzeProvenance(parse(base()), NOW);
    const flag = (id: string) => report.byKey.get(itemKeyString({ kind: "claim", id }))!.understated;
    expect(flag("c-pub")).toBe(false);
    expect(flag("c-int")).toBe(false);
    expect(flag("c-rewrite")).toBe(true);
    expect(flag("c-rewrite2")).toBe(true);
    expect(flag("c-mix")).toBe(true);
  });

  it("prosedyrer, traer, eksempler, sjekklister og kjente ukjente arver taint fra claims de refererer", () => {
    const raw = validPack();
    // Gjoer c-001 intern: kilden den siterer er en intern kilde.
    (raw["sources"] as Raw[]).push(internalSource("src-int", "company:alpha"));
    setAt(raw, ["claims", 0, "evidence_refs"], ["src-int"]);
    const report = analyzeProvenance(parse(raw), NOW);
    const eff = (kind: Parameters<typeof itemKeyString>[0]["kind"], id: string) => report.byKey.get(itemKeyString({ kind, id }))!.effective.classes;
    // c-003 er avledet fra c-001; prosedyren/treet/eksemplet/sjekklisten/den kjente ukjente refererer c-001 eller c-003.
    expect(eff("claim", "c-001")).toContain("internal_company");
    expect(eff("claim", "c-003")).toContain("internal_company");
    expect(eff("procedure", "p-001")).toContain("internal_company");
    expect(eff("decision_tree", "t-001")).toContain("internal_company");
    expect(eff("example", "e-001")).toContain("internal_company");
    expect(eff("known_unknown", "u-001")).toContain("internal_company");
    // Sjekklisten refererer c-001 gjennom et punkt.
    expect(eff("checklist", "k-001")).toContain("internal_company");
    // c-002 er uberoert.
    expect(eff("claim", "c-002")).toEqual(["public_shareable"]);
  });

  it("taint fra et SITERT kildegrunnlag slaar ogsaa gjennom for innhold som kun siterer kilden direkte (ikke via claim)", () => {
    const raw = validPack();
    (raw["sources"] as Raw[]).push(internalSource("src-int", "company:alpha"));
    setAt(raw, ["checklists", 0, "evidence_refs"], ["src-gov", "src-int"]);
    const report = analyzeProvenance(parse(raw), NOW);
    expect(report.byKey.get(itemKeyString({ kind: "checklist", id: "k-001" }))!.effective.origins).toEqual(["company:alpha"]);
  });

  it("deklarert intern etikett paa en claim som kun siterer offentlig kilde er fortsatt intern (etiketten kan bare stramme inn)", () => {
    const raw = minimalPack({
      sources: [publicSource("s-pub")],
      claims: [claim("c-1", { evidence_refs: ["s-pub"], taint: { evidence_class: "internal_company", origin_ref: "company:alpha" }, evidence_scope: "company" })]
    });
    const item = analyzeProvenance(parse(raw), NOW).items[0]!;
    expect(item.effective.classes).toEqual(["public_shareable", "internal_company"]);
    expect(item.understated).toBe(false);
    expect(item.ceiling).toBe("company");
  });
});

describe("K4: pakkens scope = STRENGESTE av alle elementene", () => {
  it("ren offentlig pakke kan vaere global; deriveMaxPackScope = global", () => {
    const pack = parse(validPack());
    expect(deriveMaxPackScope(pack, NOW)).toBe("global");
    for (const scope of PACK_SCOPES) expect(packScopeAllowed(pack, scope, NOW), scope).toBe(true);
  });

  it("ett internt selskapselement i pakken trekker hele pakken ned til company (og dermed bu/restricted/private)", () => {
    const raw = minimalPack({ scope: companyScope(), sources: [publicSource("s-pub"), internalSource("s-int")], claims: [claim("c-1", { evidence_refs: ["s-pub"] }), claim("c-2", { evidence_refs: ["s-int"], taint: { evidence_class: "internal_company", origin_ref: "company:alpha" }, evidence_scope: "company" })] });
    const pack = parse(raw);
    expect(deriveMaxPackScope(pack, NOW)).toBe("company");
    const allowed = PACK_SCOPES.filter((s) => packScopeAllowed(pack, s, NOW));
    expect(allowed).toEqual(["company", "business_unit", "restricted", "private"]);
  });

  it("empire-delt evidens: grense empire; privat evidens: grense restricted; blandingen er private", () => {
    const empire = parse(minimalPack({ scope: empireScope(), sources: [empireSharedSource("s-e")], claims: [claim("c-1", { evidence_refs: ["s-e"], taint: { evidence_class: "internal_empire_shared", origin_ref: "empire:omega" }, evidence_scope: "empire" })] }));
    expect(deriveMaxPackScope(empire, NOW)).toBe("empire");
    const priv = parse(
      minimalPack({
        scope: privateScope(),
        sources: [publicSource("s-p", { kind: "user_provided", evidence_class: "private", origin_ref: "user:u1", rights: rights({ redistribution: "none" }) })],
        claims: [claim("c-1", { evidence_refs: ["s-p"], taint: { evidence_class: "private", origin_ref: "user:u1" }, evidence_scope: "private" })]
      })
    );
    expect(deriveMaxPackScope(priv, NOW)).toBe("private");
  });

  it("licensert kilde begrenser scope til det redistribusjonsretten dekker; ukjent redistribusjon gir ingen scope", () => {
    const lic = parse(minimalPack({ sources: [licensedSource("s-l", { rights: rights({ license_id: "lic-1", redistribution: "company" }) })], claims: [claim("c-1", { evidence_refs: ["s-l"], taint: { evidence_class: "licensed_restricted", origin_ref: null }, evidence_scope: "company" })] }));
    expect(deriveMaxPackScope(lic, NOW)).toBe("company");
    const unknown = parse(minimalPack({ sources: [licensedSource("s-l", { rights: rights({ license_id: "lic-1", redistribution: "unknown" }) })], claims: [claim("c-1", { evidence_refs: ["s-l"], taint: { evidence_class: "licensed_restricted", origin_ref: null }, evidence_scope: "company" })] }));
    expect(deriveMaxPackScope(unknown, NOW)).toBe("none");
    for (const scope of PACK_SCOPES) expect(packScopeAllowed(unknown, scope, NOW), scope).toBe(false);
  });

  it("forfatterens deklarerte claim-scope strammer inn men utvider aldri", () => {
    const narrow = parse(minimalPack({ sources: [publicSource("s")], claims: [claim("c-1", { evidence_refs: ["s"], evidence_scope: "business_unit" })] }));
    expect(deriveMaxPackScope(narrow, NOW)).toBe("business_unit");
  });

  it("en kilde som listes men ikke siteres teller ogsaa (kilden lagres varig i pakken)", () => {
    const pack = parse(minimalPack({ sources: [publicSource("s"), internalSource("s-unused")], claims: [claim("c-1", { evidence_refs: ["s"] })] }));
    expect(deriveMaxPackScope(pack, NOW)).toBe("company");
  });
});

describe("K4: deriveClaim (omskriving som bevarer taint)", () => {
  const parentInternal = ClaimSchema.parse(claim("c-int", { evidence_refs: ["s-int"], taint: { evidence_class: "internal_company", origin_ref: "company:alpha" }, evidence_scope: "company", jurisdictions: ["NO"], tags: ["z"] }));
  const parentPublic = ClaimSchema.parse(claim("c-pub", { evidence_refs: ["s-pub"], jurisdictions: ["GLOBAL"], tags: ["a"] }));

  it("faar strengeste etikett, smaleste scope, foreldrene som derived_from og ingen egne kilder", () => {
    const c = deriveClaim({ claim_id: "c-sum", kind: "summary", statement: "A summary.", as_of: "2026-11-02", parents: [parentPublic, parentInternal] });
    expect(ClaimSchema.safeParse(c).success).toBe(true);
    expect(c.taint).toEqual({ evidence_class: "internal_company", origin_ref: "company:alpha" });
    expect(c.evidence_scope).toBe("company");
    expect(c.derived_from).toEqual(["c-int", "c-pub"]);
    expect(c.evidence_refs).toEqual([]);
    expect(c.jurisdictions).toEqual(["GLOBAL", "NO"]);
  });

  it("er uavhengig av foreldrenes rekkefoelge og har sortert, unik tagliste", () => {
    const a = deriveClaim({ claim_id: "x", kind: "fact", statement: "S.", as_of: "2026-11-02", parents: [parentPublic, parentInternal], tags: ["b", "a", "b"] });
    const b = deriveClaim({ claim_id: "x", kind: "fact", statement: "S.", as_of: "2026-11-02", parents: [parentInternal, parentPublic], tags: ["b", "a", "b"] });
    expect(a).toEqual(b);
    expect(a.tags).toEqual(["a", "b"]);
  });

  it("likt strenge foreldre med ulikt opphav velger leksikalsk minste opphav (deterministisk)", () => {
    const p1 = ClaimSchema.parse(claim("p1", { taint: { evidence_class: "internal_company", origin_ref: "company:beta" }, evidence_scope: "company" }));
    const p2 = ClaimSchema.parse(claim("p2", { taint: { evidence_class: "internal_company", origin_ref: "company:alpha" }, evidence_scope: "company" }));
    expect(deriveClaim({ claim_id: "x", kind: "fact", statement: "S.", as_of: "2026-11-02", parents: [p1, p2] }).taint.origin_ref).toBe("company:alpha");
    expect(deriveClaim({ claim_id: "x", kind: "fact", statement: "S.", as_of: "2026-11-02", parents: [p2, p1] }).taint.origin_ref).toBe("company:alpha");
  });

  it("uten foreldre kan ingen claim utledes", () => {
    expect(() => deriveClaim({ claim_id: "x", kind: "fact", statement: "S.", as_of: "2026-11-02", parents: [] })).toThrow("derive_claim_requires_parents");
  });

  it("en utledet claim i en pakke gir konsistent deklarasjon (ikke understated), men effektiv taint er fortsatt intern", () => {
    const derived: Claim = deriveClaim({ claim_id: "c-sum", kind: "summary", statement: "A rewritten summary.", as_of: "2026-11-02", parents: [parentInternal] });
    const pack = parse(
      minimalPack({
        scope: companyScope(),
        sources: [internalSource("s-int")],
        claims: [claim("c-int", { evidence_refs: ["s-int"], taint: { evidence_class: "internal_company", origin_ref: "company:alpha" }, evidence_scope: "company" }), derived as unknown as Raw]
      })
    );
    const item = analyzeProvenance(pack, NOW).byKey.get(itemKeyString({ kind: "claim", id: "c-sum" }))!;
    expect(item.understated).toBe(false);
    expect(item.effective.classes).toEqual(["internal_company"]);
  });
});

describe("K4: audienceViolations (felles for porten og eksporten)", () => {
  const taint = (classes: Parameters<typeof makeTaint>[0] extends infer P ? (P extends { classes?: infer C } ? C : never) : never, origins: string[]) => makeTaint({ classes, origins });
  const aud = (scope: Parameters<typeof audienceOfScope>[0]["kind"], over: Partial<ReturnType<typeof audienceOfScope>> = {}) => ({ scope, company_ref: null, empire_ref: null, user_ref: null, ...over });

  it("intern klasse kan ikke ligge i bredere publikum (klasse over taket)", () => {
    expect(audienceViolations(taint(["internal_company"], ["company:alpha"]), aud("global", { company_ref: "company:alpha" })).map((v) => v.code)).toEqual(["class_exceeds_audience"]);
    expect(audienceViolations(taint(["internal_company"], ["company:alpha"]), aud("empire", { company_ref: "company:alpha" })).map((v) => v.code)).toEqual(["class_exceeds_audience"]);
    expect(audienceViolations(taint(["internal_company"], ["company:alpha"]), aud("company", { company_ref: "company:alpha" }))).toEqual([]);
    expect(audienceViolations(taint(["private"], ["user:u1"]), aud("company", { user_ref: "user:u1" })).map((v) => v.code)).toContain("class_exceeds_audience");
  });

  it("selskapsopphav maa vaere publikumsselskapet (manglende publikumsselskap feiler lukket)", () => {
    expect(audienceViolations(taint(["internal_company"], ["company:alpha"]), aud("company", { company_ref: "company:beta" })).map((v) => v.code)).toEqual(["foreign_company"]);
    expect(audienceViolations(taint(["internal_company"], ["company:alpha"]), aud("business_unit")).map((v) => v.code)).toEqual(["foreign_company"]);
    expect(audienceViolations(taint(["internal_company"], ["company:alpha"]), aud("restricted", { company_ref: "company:alpha" }))).toEqual([]);
  });

  it("Empire-opphav: ved empire-publikum maa det vaere lik; for smalere publikum avgjoer MC, men en oppgitt Empire maa vaere lik", () => {
    const t = taint(["internal_empire_shared"], ["empire:omega"]);
    expect(audienceViolations(t, aud("empire", { empire_ref: "empire:omega" }))).toEqual([]);
    expect(audienceViolations(t, aud("empire", { empire_ref: "empire:other" })).map((v) => v.code)).toEqual(["foreign_empire"]);
    expect(audienceViolations(t, aud("empire")).map((v) => v.code)).toEqual(["foreign_empire"]);
    expect(audienceViolations(t, aud("company", { company_ref: "company:alpha" }))).toEqual([]);
    expect(audienceViolations(t, aud("company", { company_ref: "company:alpha", empire_ref: "empire:other" })).map((v) => v.code)).toEqual(["foreign_empire"]);
    expect(audienceViolations(t, aud("global")).map((v) => v.code)).toEqual(["class_exceeds_audience"]);
  });

  it("privat opphav: ved privat publikum maa brukeren vaere lik", () => {
    const t = taint(["private"], ["user:u1"]);
    expect(audienceViolations(t, aud("private", { user_ref: "user:u1" }))).toEqual([]);
    expect(audienceViolations(t, aud("private", { user_ref: "user:u2" })).map((v) => v.code)).toEqual(["foreign_user"]);
    expect(audienceViolations(t, aud("private")).map((v) => v.code)).toEqual(["foreign_user"]);
    expect(audienceViolations(t, aud("restricted"))).toEqual([]);
  });

  it("ren taint gir aldri funn, og audienceOfScope henter refs fra pakkens scope", () => {
    for (const scope of PACK_SCOPES) expect(audienceViolations(CLEAN_TAINT, aud(scope)), scope).toEqual([]);
    const bu = parse(minimalPack({ scope: { kind: "business_unit", owner_ref: "bu:x", company_ref: "company:alpha", access_ref: null }, sources: [publicSource("s")], claims: [claim("c-1", { evidence_refs: ["s"] })] }));
    expect(audienceOfScope(bu.expert.scope)).toEqual({ scope: "business_unit", company_ref: "company:alpha", empire_ref: null, user_ref: null });
    const emp = parse(minimalPack({ scope: empireScope(), sources: [publicSource("s")], claims: [claim("c-1", { evidence_refs: ["s"] })] }));
    expect(audienceOfScope(emp.expert.scope)).toEqual({ scope: "empire", company_ref: null, empire_ref: "empire:omega", user_ref: null });
    const prv = parse(minimalPack({ scope: privateScope("user:u9", "company:alpha"), sources: [publicSource("s")], claims: [claim("c-1", { evidence_refs: ["s"] })] }));
    expect(audienceOfScope(prv.expert.scope)).toEqual({ scope: "private", company_ref: "company:alpha", empire_ref: null, user_ref: "user:u9" });
  });
});
