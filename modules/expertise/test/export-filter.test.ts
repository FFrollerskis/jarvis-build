import { describe, expect, it } from "vitest";
import { versionIdOf } from "../src/canonical.ts";
import { exportPack, filterPackByRights, findExportLeaks, type ExcludedItem, type FilterResult } from "../src/export-filter.ts";
import { ExpertPackSchema, type ExpertPack } from "../src/pack-schema.ts";
import { NOW, claim, companyScope, internalSource, licensedSource, minimalPack, publicSource, rights, setAt, validPack, type Raw } from "./fixtures.ts";

const day = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();
const parse = (raw: Raw): ExpertPack => ExpertPackSchema.parse(raw);
const ids = (r: FilterResult): string[] => (r.pack === null ? [] : r.pack.claims.map((c) => c.claim_id));
const excludedOf = (r: FilterResult, kind: ExcludedItem["kind"]): string[] => r.excluded.filter((e) => e.kind === kind).map((e) => e.id).sort();

/** Pakke der kilden `src-std` er sperret: c-002 siterer den direkte, c-003 er avledet fra c-001 og c-002; prosedyre/tre/eksempel/sjekkliste/ukjent peker paa claims. */
const blocked = (over: Raw): Raw => {
  const raw = validPack();
  setAt(raw, ["sources", 1, "rights"], rights(over));
  return raw;
};

describe("K6/T10: ingenting gaar tapt naar alt er tillatt", () => {
  it("eksport av en pakke med full rett er uendret, uten utelukkelser og uten lekkasje", () => {
    const pack = parse(validPack());
    const r = exportPack(pack, { now: NOW });
    expect(r.excluded).toEqual([]);
    expect(r.pack).toEqual(pack);
    expect(findExportLeaks(pack, r.pack, r.excluded)).toEqual([]);
    expect(versionIdOf(r.pack)).toBe(versionIdOf(pack));
  });
});

describe("K6/T10: eksport er FRAVAER, ikke maskering", () => {
  it.each([
    ["eksport nektet", rights({ export: "denied" })],
    ["eksport ukjent", rights({ export: "unknown" })],
    ["lisens utloept", rights({ license_id: "lic-1", license_expires_at: iso(NOW.getTime() - day) })],
    ["gjennomgang forfalt", rights({ review_due_at: "2026-11-01" })],
    ["avledet lagring nektet", rights({ derivative: "denied" })],
    ["avledet lagring ukjent", rights({ derivative: "unknown" })],
    ["redistribusjon ukjent", rights({ redistribution: "unknown" })],
    ["tilgang nektet", rights({ access: "denied" })]
  ])("%s: kilden og alt som hviler paa den er borte (transitivt), og ingenting peker paa det", (_name, r) => {
    const raw = validPack();
    setAt(raw, ["sources", 1, "rights"], r);
    const pack = parse(raw);
    const out = exportPack(pack, { now: NOW });
    expect(out.pack).not.toBeNull();
    // src-std er borte; c-002 (siterer den) og c-003 (avledet fra c-002) er borte; c-001 er igjen.
    expect(out.pack!.sources.map((s) => s.source_id)).toEqual(["src-gov"]);
    expect(ids(out)).toEqual(["c-001"]);
    expect(excludedOf(out, "source")).toEqual(["src-std"]);
    expect(excludedOf(out, "claim")).toEqual(["c-002", "c-003"]);
    // Alt innhold som refererer en fjernet claim er ogsaa borte: prosedyren (steg 2 + c-003), sjekklisten (punkt 2) og kjent-ukjent bruker c-001 (beholdt).
    expect(excludedOf(out, "procedure")).toEqual(["p-001"]);
    expect(excludedOf(out, "checklist")).toEqual(["k-001"]);
    expect(out.pack!.procedures).toEqual([]);
    expect(out.pack!.checklists).toEqual([]);
    expect(out.pack!.known_unknowns.map((k) => k.unknown_id)).toEqual(["u-001"]);
    expect(out.pack!.decision_trees.map((t) => t.tree_id)).toEqual(["t-001"]);
    expect(out.pack!.examples.map((e) => e.example_id)).toEqual(["e-001"]);
    // Ingen maskering: serialisert utdata inneholder verken id-er, tittel, lokator, sjekksum eller claim-tekst fra det utelukkede.
    const text = JSON.stringify(out.pack);
    for (const needle of ["src-std", "c-002", "c-003", "p-001", "k-001", "Public standard", "https://example.org/src-std", "redacted", "[removed]", "REDACTED"]) expect(text, needle).not.toContain(needle);
    expect(text).not.toContain("Statement for c-002");
    expect(findExportLeaks(pack, out.pack, out.excluded)).toEqual([]);
    // Utdata er en gyldig pakke med egen ID (ingen hengende referanser).
    expect(versionIdOf(out.pack)).toMatch(/^exv1_[a-f0-9]{64}$/);
  });

  it("endringsloggen strykes for fjernede id-er, og en oppfoering som KUN pekte paa fjernet innhold utelates (pakken har fortsatt en oppfoering)", () => {
    const raw = blocked({ export: "denied" });
    (raw["changelog"] as Raw[]).push({ change_id: "ch-002", at: "2026-11-02", change_type: "claims_added", reason_code: "source_update", affected_ids: ["c-002", "c-003"], from_version_id: null });
    const out = exportPack(parse(raw), { now: NOW });
    expect(out.pack!.changelog.map((c) => c.change_id)).toEqual(["ch-001"]);
    expect(out.pack!.changelog[0]!.affected_ids).toEqual(["c-001"]);
    // Er ALT i loggen fjernet, beholdes foerste oppfoering uten id-er.
    const raw2 = minimalPack({ sources: [publicSource("s-a"), publicSource("s-b", { rights: rights({ export: "denied" }) })], claims: [claim("c-a", { evidence_refs: ["s-a"] }), claim("c-b", { evidence_refs: ["s-b"] })] });
    (raw2["changelog"] as Raw[])[0]!["affected_ids"] = ["c-b"];
    const out2 = exportPack(parse(raw2), { now: NOW });
    expect(out2.pack!.changelog).toHaveLength(1);
    expect(out2.pack!.changelog[0]!.affected_ids).toEqual([]);
  });

  it("er alle claims utelukket gaar det ikke an aa eksportere noe: pack er null", () => {
    const out = exportPack(parse(minimalPack({ sources: [publicSource("s", { rights: rights({ export: "denied" }) })], claims: [claim("c-1", { evidence_refs: ["s"] })] })), { now: NOW });
    expect(out.pack).toBeNull();
    expect(out.excluded.map((e) => `${e.kind}:${e.id}`)).toEqual(["source:s", "claim:c-1"]);
  });

  it("uavhengige kilder paavirker ikke hverandre: en sperret kilde fjerner kun det som hviler paa den", () => {
    const raw = minimalPack({
      sources: [publicSource("s-ok"), publicSource("s-bad", { rights: rights({ export: "denied" }) })],
      claims: [claim("c-ok", { evidence_refs: ["s-ok"] }), claim("c-bad", { evidence_refs: ["s-bad"] }), claim("c-both", { evidence_refs: ["s-ok", "s-bad"] }), claim("c-derived-ok", { evidence_refs: [], derived_from: ["c-ok"] }), claim("c-derived-bad", { evidence_refs: ["s-ok"], derived_from: ["c-bad"] })]
    });
    const out = exportPack(parse(raw), { now: NOW });
    expect(ids(out)).toEqual(["c-derived-ok", "c-ok"]);
    expect(excludedOf(out, "claim")).toEqual(["c-bad", "c-both", "c-derived-bad"]);
  });

  it("innhold som siterer en sperret kilde DIREKTE (uten aa gaa via en claim) er ogsaa borte, for alle fem innholdstyper", () => {
    const raw = validPack();
    (raw["sources"] as Raw[]).push(publicSource("src-extra", { rights: rights({ export: "denied" }) }));
    for (const key of ["procedures", "decision_trees", "examples", "checklists", "known_unknowns"]) ((raw[key] as Raw[])[0]!["evidence_refs"] as string[]).push("src-extra");
    const pack = parse(raw);
    const out = exportPack(pack, { now: NOW });
    expect(out.pack!.sources.map((s) => s.source_id)).toEqual(["src-gov", "src-std"]);
    expect(ids(out)).toEqual(["c-001", "c-002", "c-003"]);
    expect(excludedOf(out, "source")).toEqual(["src-extra"]);
    expect(excludedOf(out, "claim")).toEqual([]);
    expect(excludedOf(out, "procedure")).toEqual(["p-001"]);
    expect(excludedOf(out, "decision_tree")).toEqual(["t-001"]);
    expect(excludedOf(out, "example")).toEqual(["e-001"]);
    expect(excludedOf(out, "checklist")).toEqual(["k-001"]);
    expect(excludedOf(out, "known_unknown")).toEqual(["u-001"]);
    for (const id of ["p-001", "t-001", "e-001", "k-001", "u-001"]) expect(out.excluded.find((e) => e.id === id)!.reasons, id).toEqual(["source_excluded:src-extra"]);
    expect(out.pack!.procedures).toEqual([]);
    expect(out.pack!.decision_trees).toEqual([]);
    expect(out.pack!.examples).toEqual([]);
    expect(out.pack!.checklists).toEqual([]);
    expect(out.pack!.known_unknowns).toEqual([]);
    expect(findExportLeaks(pack, out.pack, out.excluded)).toEqual([]);
  });

  it("excluded har strukturerte aarsaker (rettighetsgrunn og avhengighetskjede), til INTERN revisjon", () => {
    const out = exportPack(parse(blocked({ export: "unknown" })), { now: NOW });
    expect(out.excluded.find((e) => e.id === "src-std")).toEqual({ kind: "source", id: "src-std", reasons: ["export_unknown"] });
    expect(out.excluded.find((e) => e.id === "c-002")!.reasons).toEqual(["source_excluded:src-std"]);
    expect(out.excluded.find((e) => e.id === "c-003")!.reasons).toEqual(["derived_from_excluded:c-002"]);
  });

  it("eksporten er idempotent: eksport av en eksportert pakke gir samme pakke uten nye utelukkelser", () => {
    const first = exportPack(parse(blocked({ export: "denied" })), { now: NOW });
    const second = exportPack(first.pack!, { now: NOW });
    expect(second.excluded).toEqual([]);
    expect(second.pack).toEqual(first.pack);
  });
});

describe("K6: et omstridt punkt holdes samlet (forbeholdet folger claim-ene)", () => {
  const point = (over: Raw = {}): Raw => ({ unknown_id: "u-d", kind: "disputed", description: "Public sources disagree.", jurisdictions: ["GLOBAL"], claim_refs: ["c-a", "c-b"], evidence_refs: [], taint: { evidence_class: "public_shareable", origin_ref: null }, evidence_scope: "global", ...over });
  /** c-a og c-b staar i samme omstridte punkt, c-der er utledet av c-b, og c-free staar utenfor. */
  const disputed = (first: Raw = {}, unknown: Raw = {}): ExpertPack => {
    const raw = minimalPack({
      sources: [publicSource("s-ok"), publicSource("s-bad", { rights: rights({ export: "denied" }) })],
      claims: [
        claim("c-a", { kind: "heuristic", evidence_refs: ["s-ok"], ...first }),
        claim("c-b", { kind: "heuristic", evidence_refs: ["s-ok"] }),
        claim("c-der", { kind: "summary", evidence_refs: [], derived_from: ["c-b"] }),
        claim("c-free", { evidence_refs: ["s-ok"] })
      ]
    });
    raw["known_unknowns"] = [point(unknown)];
    return parse(raw);
  };

  it("ingen claim sperret: punktet og begge claim-ene eksporteres", () => {
    const out = exportPack(disputed(), { now: NOW });
    expect(out.excluded.map((e) => e.id)).toEqual(["s-bad"]);
    expect(ids(out)).toEqual(["c-a", "c-b", "c-der", "c-free"]);
    expect(out.pack!.known_unknowns.map((k) => k.unknown_id)).toEqual(["u-d"]);
  });

  it.each<[string, Raw, Raw, { kind: "claim" | "known_unknown"; id: string }[]]>([
    ["kilden til den ene claimen", { evidence_refs: ["s-bad"] }, {}, []],
    ["kilden til forbeholdet", {}, { evidence_refs: ["s-bad"] }, []],
    ["den ene claimen (holdt tilbake av kalleren)", {}, {}, [{ kind: "claim", id: "c-a" }]],
    ["forbeholdet (holdt tilbake av kalleren)", {}, {}, [{ kind: "known_unknown", id: "u-d" }]]
  ])("sperres %s, faller hele punktet med det som er utledet av det", (_name, first, unknown, exclude_items) => {
    const pack = disputed(first, unknown);
    const out = exportPack(pack, { now: NOW, exclude_items });
    expect(ids(out)).toEqual(["c-free"]);
    expect(out.pack!.known_unknowns).toEqual([]);
    expect(excludedOf(out, "claim")).toEqual(["c-a", "c-b", "c-der"]);
    expect(out.excluded.find((e) => e.id === "c-b")!.reasons).toEqual(["caveat_excluded:u-d"]);
    expect(findExportLeaks(pack, out.pack, out.excluded)).toEqual([]);
  });

  it("et hull som sperres, tar ingen claims med seg", () => {
    const out = exportPack(disputed({}, { kind: "gap", evidence_refs: ["s-bad"] }), { now: NOW });
    expect(ids(out)).toEqual(["c-a", "c-b", "c-der", "c-free"]);
    expect(out.pack!.known_unknowns).toEqual([]);
  });
});

describe("K6: formaal (durable/share/export) er forskjellige rettigheter", () => {
  const pack = (r: Raw): ExpertPack => parse(blocked(r));

  it("eksport nektet stenger kun eksport - varig lagring og deling er fortsatt lov", () => {
    const p = pack({ export: "denied" });
    expect(filterPackByRights(p, { now: NOW, purpose: "durable" }).excluded).toEqual([]);
    expect(filterPackByRights(p, { now: NOW, purpose: "share" }).excluded).toEqual([]);
    expect(filterPackByRights(p, { now: NOW, purpose: "export" }).excluded.length).toBeGreaterThan(0);
  });

  it("avledet lagring nektet stenger ALLE tre formaal", () => {
    const p = pack({ derivative: "denied" });
    for (const purpose of ["durable", "share", "export"] as const) expect(excludedOf(filterPackByRights(p, { now: NOW, purpose }), "source"), purpose).toEqual(["src-std"]);
  });

  it("begrenset redistribusjon stenger deling/eksport til et bredere publikum, men ikke varig lagring i eget scope", () => {
    const p = parse(minimalPack({ scope: companyScope(), sources: [licensedSource("s-l", { rights: rights({ license_id: "lic-1", redistribution: "company" }) })], claims: [claim("c-1", { evidence_refs: ["s-l"], taint: { evidence_class: "licensed_restricted", origin_ref: null }, evidence_scope: "company" })] }));
    expect(filterPackByRights(p, { now: NOW, purpose: "durable" }).excluded).toEqual([]);
    expect(filterPackByRights(p, { now: NOW, purpose: "share", audience_scope: "company" }).excluded).toEqual([]);
    for (const aud of ["empire", "global"] as const) expect(excludedOf(filterPackByRights(p, { now: NOW, purpose: "share", audience_scope: aud }), "source"), aud).toEqual(["s-l"]);
    expect(excludedOf(filterPackByRights(p, { now: NOW, purpose: "export", audience_scope: "global" }), "claim")).toEqual(["c-1"]);
  });

  it("tid teller: lisensen er gyldig foer utloep, og eksporten er tom for innholdet etterpaa", () => {
    const raw = validPack();
    setAt(raw, ["sources", 1, "rights"], rights({ license_id: "lic-1", license_expires_at: iso(NOW.getTime() + day) }));
    const p = parse(raw);
    expect(exportPack(p, { now: NOW }).excluded).toEqual([]);
    expect(excludedOf(exportPack(p, { now: new Date(NOW.getTime() + 2 * day) }), "source")).toEqual(["src-std"]);
  });
});

describe("K6/T10/K9: publikum - intern klasse og org-isolasjon i eksport", () => {
  const companyPackRaw = (): Raw =>
    minimalPack({
      scope: companyScope("company:alpha"),
      sources: [publicSource("s-pub"), internalSource("s-int", "company:alpha")],
      claims: [
        claim("c-pub", { evidence_refs: ["s-pub"] }),
        claim("c-int", { evidence_refs: ["s-int"], taint: { evidence_class: "internal_company", origin_ref: "company:alpha" }, evidence_scope: "company" }),
        claim("c-rewrite", { evidence_refs: [], derived_from: ["c-int"] })
      ]
    });

  it("eget publikum faar alt; et bredere publikum faar kun det rene (intern kilde, intern claim og omskrivingen er borte)", () => {
    const p = parse(companyPackRaw());
    expect(exportPack(p, { now: NOW }).excluded).toEqual([]);
    for (const aud of ["empire", "global"] as const) {
      const out = exportPack(p, { now: NOW, audience_scope: aud });
      expect(ids(out), aud).toEqual(["c-pub"]);
      expect(out.pack!.sources.map((s) => s.source_id), aud).toEqual(["s-pub"]);
      expect(excludedOf(out, "claim"), aud).toEqual(["c-int", "c-rewrite"]);
      expect(out.excluded.find((e) => e.id === "s-int")!.reasons, aud).toContain("class_exceeds_audience");
      expect(findExportLeaks(p, out.pack, out.excluded), aud).toEqual([]);
    }
  });

  it("org-isolasjon: et annet selskap faar aldri selskapets interne innhold, ogsaa naar scopet er det samme (company)", () => {
    const p = parse(companyPackRaw());
    const own = exportPack(p, { now: NOW, audience_scope: "company", audience_refs: { company_ref: "company:alpha" } });
    expect(own.excluded).toEqual([]);
    const foreign = exportPack(p, { now: NOW, audience_scope: "company", audience_refs: { company_ref: "company:beta" } });
    expect(ids(foreign)).toEqual(["c-pub"]);
    expect(foreign.excluded.find((e) => e.id === "s-int")!.reasons).toContain("foreign_company");
    expect(foreign.excluded.find((e) => e.id === "c-int")!.reasons.some((r) => r.startsWith("audience:foreign_company") || r.startsWith("source_excluded"))).toBe(true);
    // Ukjent publikumsselskap (null) feiler lukket.
    expect(ids(exportPack(p, { now: NOW, audience_scope: "company", audience_refs: { company_ref: null } }))).toEqual(["c-pub"]);
  });

  it("deklarert intern etikett paa en claim som kun siterer offentlig kilde utelukkes ogsaa for bredere publikum (etiketten, ikke bare kilden, teller)", () => {
    const raw = minimalPack({ scope: companyScope(), sources: [publicSource("s-pub")], claims: [claim("c-1", { evidence_refs: ["s-pub"] }), claim("c-label", { evidence_refs: ["s-pub"], taint: { evidence_class: "internal_company", origin_ref: "company:alpha" }, evidence_scope: "company" })] });
    const out = exportPack(parse(raw), { now: NOW, audience_scope: "global" });
    expect(ids(out)).toEqual(["c-1"]);
    // Fiks-runde 1 (A-M3): claimen deklarerer ogsaa `evidence_scope: company`, som er smalere enn publikumsscopet (global): begge grunnene oppgis.
    expect(out.excluded.find((e) => e.id === "c-label")!.reasons).toEqual(["audience:class_exceeds_audience", "audience:item_scope_below_audience"]);
  });

  it("alt eksportert er global-rent: publiseringsporten godtar eksportresultatet for et bredere publikum", async () => {
    const { evaluatePublication } = await import("../src/publication-gate.ts");
    const p = parse(companyPackRaw());
    const out = exportPack(p, { now: NOW, audience_scope: "global" });
    const asGlobal = { ...out.pack!, expert: { ...out.pack!.expert, scope: { kind: "global", owner_ref: null, company_ref: null, access_ref: null } } };
    expect(evaluatePublication(asGlobal, { now: NOW }).ok).toBe(true);
  });
});

describe("K6: lekkasjekontrollen virker (ikke vakuoes)", () => {
  const pack = parse(blocked({ export: "denied" }));
  const clean = exportPack(pack, { now: NOW });

  it("finner en utelukket id som har sneket seg inn i utdata", () => {
    const leaky = { ...clean.pack!, claims: [...clean.pack!.claims, { ...pack.claims[1]! }] } as ExpertPack;
    expect(findExportLeaks(pack, leaky, clean.excluded)).toContain("id:c-002");
  });

  it("finner en hengende referanse til en utelukket claim", () => {
    const dangling = { ...clean.pack!, procedures: [{ ...pack.procedures[0]!, claim_refs: ["c-003"], steps: [pack.procedures[0]!.steps[0]!] }] } as ExpertPack;
    const leaks = findExportLeaks(pack, dangling, clean.excluded);
    expect(leaks).toContain("dangling:c-003");
  });

  it("finner kildetittel/lokator som er kopiert inn i beholdt tekst, og claim-tekst fra en utelukket claim", () => {
    const title = pack.sources[1]!.title;
    const withTitle = { ...clean.pack!, claims: clean.pack!.claims.map((c) => ({ ...c, statement: `${c.statement} (see ${title})` })) } as ExpertPack;
    expect(findExportLeaks(pack, withTitle, clean.excluded)).toContain("source_text:src-std");
    const stmt = pack.claims[1]!.statement;
    const withStatement = { ...clean.pack!, claims: clean.pack!.claims.map((c) => ({ ...c, statement: `${c.statement} ${stmt}` })) } as ExpertPack;
    expect(findExportLeaks(pack, withStatement, clean.excluded)).toContain("claim_text:c-002");
  });

  it("en utelukket tittel som tilfeldigvis er prefiks av en BEHOLDT kildes tittel er ikke en lekkasje (men kopiert inn i claim-tekst er det)", () => {
    const raw = minimalPack({
      sources: [publicSource("s-pub"), publicSource("s-p", { rights: rights({ export: "denied" }) })],
      claims: [claim("c-keep", { evidence_refs: ["s-pub"] }), claim("c-drop", { evidence_refs: ["s-p"] })]
    });
    const p = parse(raw);
    expect(p.sources.find((s) => s.source_id === "s-pub")!.title.startsWith(p.sources.find((s) => s.source_id === "s-p")!.title)).toBe(true);
    const out = exportPack(p, { now: NOW });
    expect(out.pack!.sources.map((s) => s.source_id)).toEqual(["s-pub"]);
    expect(findExportLeaks(p, out.pack, out.excluded)).toEqual([]);
    const copied = { ...out.pack!, claims: out.pack!.claims.map((c) => ({ ...c, statement: `${c.statement} ${p.sources.find((s) => s.source_id === "s-p")!.title}` })) } as ExpertPack;
    expect(findExportLeaks(p, copied, out.excluded)).toContain("source_text:s-p");
  });

  it("null-pakke har ingen lekkasje, og en ren eksport har ingen", () => {
    expect(findExportLeaks(pack, null, clean.excluded)).toEqual([]);
    expect(findExportLeaks(pack, clean.pack, clean.excluded)).toEqual([]);
  });
});
