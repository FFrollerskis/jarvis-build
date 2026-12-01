import { describe, expect, it } from "vitest";
import { evaluatePublication, eligibleScopes, parseExpertPack } from "../src/publication-gate.ts";
import { audienceFor, itemScopeBelowAudience, analyzeProvenance, deriveMaxPackScope, packScopeAllowed, taintOfSource } from "../src/provenance.ts";
import { audienceOfContext, exportPack, filterPackByRights } from "../src/export-filter.ts";
import { ExpertPackSchema, SourceSchema, type ExpertPack } from "../src/pack-schema.ts";
import { LanguageSchema, assertValidNow, isoToMs, locatorIssue } from "../src/primitives.ts";
import { RIGHTS_PURPOSES, SourceRightsSchema, evaluateSourceRights, exportDenied, isLicenseExpired, isReviewOverdue, retentionPolicyOf, shareCeilingOfRights, type RightsPurpose } from "../src/rights.ts";
import { PACK_SCOPES, type PackScope } from "../src/scope.ts";
import { catalogFromEntries, validateToolRequirements, type CapabilityCatalog } from "../src/tool-requirements.ts";
import { GLOBAL_SCOPE, NOW, claim, companyScope, empireScope, empireSharedSource, internalSource, licensedSource, minimalPack, prng, privateScope, publicSource, rights, validPack, type Raw } from "./fixtures.ts";

/**
 * Fiks-runde 1: A-M2 (ugyldig `now` i rettigheter/porter/eksport), A-M3 (eksport/deling og deklarert `evidence_scope`), A-L1 (lokator), A-L2 (verktoykrav), A-L3 (retensjon), A-L7 (publikumsreferanser),
 * testhull A12 (spraakkode-lengde) og H08 (katalognoekkel). Syntetiske fixturer (ingen ekte navn/verdier).
 */
const R = (over: Raw = {}) => SourceRightsSchema.parse(rights(over));
const DAY = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();

const BAD_NOWS: Array<[string, unknown]> = [
  ["Invalid Date", new Date(Number.NaN)],
  ["Date(Infinity)", new Date(Number.POSITIVE_INFINITY)],
  ["streng", "2026-11-26T12:00:00.000Z"],
  ["tall", 1_795_000_000_000],
  ["null", null],
  ["undefined", undefined],
  ["objekt med getTime", { getTime: () => 1_795_000_000_000 }]
];

describe("A-M2: felles klokkevakt (assertValidNow)", () => {
  it("gyldig Date gir millisekunder; alt annet kaster RangeError(invalid_now)", () => {
    expect(assertValidNow(NOW)).toBe(NOW.getTime());
    expect(assertValidNow(new Date(0))).toBe(0);
    expect(assertValidNow(new Date(-1))).toBe(-1);
    expect(assertValidNow(new Date(8.64e15))).toBe(8.64e15);
    for (const [name, value] of BAD_NOWS) expect(() => assertValidNow(value as Date), name).toThrow(new RangeError("invalid_now"));
  });

  it("isoToMs gir aldri NaN: regex-gyldige tidspunkt Date.parse ikke kan tolke gir null", () => {
    expect(isoToMs("2026-11-26T12:00:00.000Z")).toBe(Date.parse("2026-11-26T12:00:00.000Z"));
    expect(isoToMs("2026-11-26")).toBe(Date.parse("2026-11-26T00:00:00.000Z"));
    for (const value of ["", "garbage", "2026-02-30", "2026-11-26T25:00:00Z", "9999-12-31T23:59:59.999999999Z", "0000-01-01T00:00:00Z", "275760-09-13T00:00:00.000Z"]) {
      const ms = isoToMs(value);
      expect(ms === null || Number.isFinite(ms), value).toBe(true);
    }
  });
});

describe("A-M2: rettigheter feiler ikke aapent paa ugyldig `now` (utloept lisens, forfalt gjennomgang, retensjon)", () => {
  const expired = R({ license_id: "lic-1", license_expires_at: "2020-01-01T00:00:00.000Z" });
  const overdue = R({ review_due_at: "2020-01-01" });
  const limited = R({ retention_days: 1 });

  it("hver rettighetsfunksjon kaster for hver ugyldig verdi (ogsaa naar kilden ikke har noe aa utloepe)", () => {
    for (const [name, bad] of BAD_NOWS) {
      const now = bad as Date;
      for (const purpose of RIGHTS_PURPOSES) {
        expect(() => evaluateSourceRights(expired, { purpose, now, target_scope: "global", retrieved_at: "2020-01-01T00:00:00.000Z" }), `${name}/${purpose}/utloept`).toThrow(RangeError);
        expect(() => evaluateSourceRights(R(), { purpose, now, target_scope: "global" }), `${name}/${purpose}/ren`).toThrow(RangeError);
      }
      expect(() => isLicenseExpired(expired, now), name).toThrow(RangeError);
      expect(() => isLicenseExpired(R(), now), `${name}/ingen utloep`).toThrow(RangeError);
      expect(() => isReviewOverdue(overdue, now), name).toThrow(RangeError);
      expect(() => isReviewOverdue(R(), now), `${name}/ingen frist`).toThrow(RangeError);
      expect(() => exportDenied(expired, now), name).toThrow(RangeError);
      expect(() => exportDenied(R({ export: "denied" }), now), `${name}/eksport nektet fra foer`).toThrow(RangeError);
      expect(() => shareCeilingOfRights(expired, now), name).toThrow(RangeError);
      expect(() => evaluateSourceRights(limited, { purpose: "raw_retention", now, retrieved_at: "2020-01-01T00:00:00.000Z" }), `${name}/retensjon`).toThrow(RangeError);
    }
  });

  it("med gyldig `now` er de samme kildene riktig vurdert (kontroll: unntaket skyldes `now`, ikke kilden)", () => {
    expect(isLicenseExpired(expired, NOW)).toBe(true);
    expect(isReviewOverdue(overdue, NOW)).toBe(true);
    expect(exportDenied(expired, NOW)).toBe(true);
    expect(shareCeilingOfRights(expired, NOW)).toBe("none");
    expect(evaluateSourceRights(expired, { purpose: "access", now: NOW }).reasons).toEqual(["license_expired"]);
  });

  it("grenser: lisens og gjennomgang er utloept FRA OG MED tidspunktet (+-1 ms); skuddaar og brøkdeler", () => {
    const at = Date.parse("2026-11-26T12:00:00.000Z");
    const lic = R({ license_id: "lic-1", license_expires_at: "2026-11-26T12:00:00.000Z" });
    expect(isLicenseExpired(lic, new Date(at - 1))).toBe(false);
    expect(isLicenseExpired(lic, new Date(at))).toBe(true);
    expect(isLicenseExpired(lic, new Date(at + 1))).toBe(true);
    const frac = R({ license_id: "lic-1", license_expires_at: "2026-11-26T12:00:00.5Z" });
    expect(isLicenseExpired(frac, new Date(at + 499))).toBe(false);
    expect(isLicenseExpired(frac, new Date(at + 500))).toBe(true);
    const due = R({ review_due_at: "2026-11-26" });
    const midnight = Date.parse("2026-11-26T00:00:00.000Z");
    expect(isReviewOverdue(due, new Date(midnight - 1))).toBe(false);
    expect(isReviewOverdue(due, new Date(midnight))).toBe(true);
    const leap = R({ review_due_at: "2028-02-29" });
    expect(isReviewOverdue(leap, new Date(Date.parse("2028-02-28T23:59:59.999Z")))).toBe(false);
    expect(isReviewOverdue(leap, new Date(Date.parse("2028-02-29T00:00:00.000Z")))).toBe(true);
  });
});

describe("A-L3: retensjon - samme grensesemantikk som lisensen (>=) og ingen fremtidsdatert innhenting", () => {
  const limited = R({ retention_days: 30 });
  const retrieved = "2026-11-01T12:00:00.000Z";
  const edge = Date.parse(retrieved) + 30 * DAY;
  const ctx = (nowMs: number, retrievedAt: string = retrieved) => ({ purpose: "raw_retention" as const, now: new Date(nowMs), retrieved_at: retrievedAt });

  it("+-1 ms rundt fristen: foer er innenfor, paa og etter er elapsed", () => {
    expect(evaluateSourceRights(limited, ctx(edge - 1)).allowed).toBe(true);
    expect(evaluateSourceRights(limited, ctx(edge)).reasons).toEqual(["retention_window_elapsed"]);
    expect(evaluateSourceRights(limited, ctx(edge + 1)).reasons).toEqual(["retention_window_elapsed"]);
  });

  it("retrieved_at i fremtiden er ugyldig (retrieved_at_in_future) og forlenger aldri retensjonen; grensen er +-1 ms", () => {
    expect(evaluateSourceRights(limited, { purpose: "raw_retention", now: NOW, retrieved_at: "9999-12-31T23:59:59.000Z" }).reasons).toEqual(["retrieved_at_in_future"]);
    expect(evaluateSourceRights(limited, { purpose: "raw_retention", now: NOW, retrieved_at: iso(NOW.getTime() + 1) }).reasons).toEqual(["retrieved_at_in_future"]);
    expect(evaluateSourceRights(limited, { purpose: "raw_retention", now: NOW, retrieved_at: iso(NOW.getTime()) }).allowed).toBe(true);
    expect(evaluateSourceRights(limited, { purpose: "raw_retention", now: NOW, retrieved_at: iso(NOW.getTime() - 1) }).allowed).toBe(true);
    // Ubegrenset retensjon trenger ikke retrieved_at og kontrollerer det heller ikke.
    expect(evaluateSourceRights(R({ retention_days: null }), { purpose: "raw_retention", now: NOW, retrieved_at: "9999-12-31T23:59:59.000Z" }).allowed).toBe(true);
  });

  it("retentionPolicyOf gir fortsatt slettefrist som ren data (uendret)", () => {
    expect(retentionPolicyOf(limited, retrieved)).toEqual({ kind: "until", at_ms: edge });
  });
});

/** Pakker med en utloept lisens: porten/eksporten ville sett dem som gyldige under `now = Invalid Date` (A sin k5_invalid_now_e2e). */
describe("A-M2 ende-til-ende: porter og eksport kaster paa ugyldig `now` (aldri ok=true for en utloept lisens)", () => {
  const raw = minimalPack({ scope: companyScope(), sources: [publicSource("s-1", { rights: rights({ license_id: "lic", license_expires_at: "2020-01-01T00:00:00.000Z" }) })], claims: [claim("c-1", { evidence_refs: ["s-1"], evidence_scope: "company" })] });
  const pack = ExpertPackSchema.parse(raw);

  it("kontroll: med gyldig `now` er pakken IKKE publiserbar, og eksporten har ingen kilde", () => {
    expect(evaluatePublication(raw, { now: NOW }).ok).toBe(false);
    expect(exportPack(pack, { now: NOW }).pack).toBeNull();
  });

  it("hver port og hvert eksportinnslag kaster RangeError(invalid_now) for hver ugyldig verdi", () => {
    for (const [name, bad] of BAD_NOWS) {
      const now = bad as Date;
      expect(() => evaluatePublication(raw, { now }), `${name}/evaluatePublication`).toThrow(RangeError);
      expect(() => evaluatePublication({ not: "a pack" }, { now }), `${name}/evaluatePublication ugyldig pakke`).toThrow(RangeError);
      expect(() => eligibleScopes(raw, now), `${name}/eligibleScopes`).toThrow(RangeError);
      expect(() => exportPack(pack, { now }), `${name}/exportPack`).toThrow(RangeError);
      expect(() => filterPackByRights(pack, { now, purpose: "share" }), `${name}/filter`).toThrow(RangeError);
      expect(() => analyzeProvenance(pack, now), `${name}/analyzeProvenance`).toThrow(RangeError);
      expect(() => deriveMaxPackScope(pack, now), `${name}/deriveMaxPackScope`).toThrow(RangeError);
      expect(() => packScopeAllowed(pack, "company", now), `${name}/packScopeAllowed`).toThrow(RangeError);
      expect(() => taintOfSource(pack.sources[0]!, now), `${name}/taintOfSource`).toThrow(RangeError);
    }
  });

  it("evaluatePublication med ukjent target_scope er schema_invalid (aldri en beslutning mot et scope som ikke finnes)", () => {
    for (const bad of ["evil", "__proto__", "constructor", "", "GLOBAL", 5, null]) {
      const d = evaluatePublication(raw, { now: NOW, target_scope: bad as never });
      expect(d.ok, String(bad)).toBe(false);
      expect(d.violations.map((v) => `${v.rule}:${v.detail}`), String(bad)).toEqual(["schema_invalid:invalid_target_scope"]);
    }
  });
});

describe("A-M3: eksport/deling respekterer deklarert evidence_scope (samme regel som porten)", () => {
  const PUB = { evidence_class: "public_shareable", origin_ref: null };
  const parse = (raw: Raw): ExpertPack => ExpertPackSchema.parse(raw);

  it("en claim som deklarerer `company` eksporteres ikke til et globalt publikum (og porten avviser den for Global)", () => {
    const pack = parse(minimalPack({ scope: companyScope(), sources: [publicSource("s-pub")], claims: [claim("c-company-only", { evidence_refs: ["s-pub"], taint: PUB, evidence_scope: "company", statement: "COMPANY_SCOPE_DECLARED" }), claim("c-global", { evidence_refs: ["s-pub"], taint: PUB, evidence_scope: "global" })] }));
    const gate = evaluatePublication(pack, { now: NOW, target_scope: "global" });
    expect(gate.violations.filter((v) => v.rule === "pack_scope_exceeds_item_scope").map((v) => v.item_id)).toEqual(["c-company-only"]);
    for (const purpose of ["share", "export", "durable"] as const) {
      const out = filterPackByRights(pack, { now: NOW, purpose, audience_scope: "global" });
      expect(out.pack?.claims.map((c) => c.claim_id), purpose).toEqual(["c-global"]);
      expect(out.excluded, purpose).toEqual([{ kind: "claim", id: "c-company-only", reasons: ["audience:item_scope_below_audience"] }]);
      expect(JSON.stringify(out.pack), purpose).not.toContain("COMPANY_SCOPE_DECLARED");
    }
    expect(exportPack(pack, { now: NOW, audience_scope: "global" }).pack?.claims.map((c) => c.claim_id)).toEqual(["c-global"]);
  });

  it("internt: en BU-claim i en selskapspakke deles ikke til selskapspublikummet; samme scope og bredere deklarasjon beholdes", () => {
    const pack = parse(
      minimalPack({ scope: companyScope(), sources: [publicSource("s-1")], claims: [claim("c-bu", { evidence_refs: ["s-1"], evidence_scope: "business_unit" }), claim("c-co", { evidence_refs: ["s-1"], evidence_scope: "company" }), claim("c-emp", { evidence_refs: ["s-1"], evidence_scope: "empire" }), claim("c-glob", { evidence_refs: ["s-1"], evidence_scope: "global" })] })
    );
    const gate = evaluatePublication(pack, { now: NOW });
    expect(gate.violations.map((v) => `${v.item_id}:${v.rule}`)).toEqual(["c-bu:pack_scope_exceeds_item_scope"]);
    const share = filterPackByRights(pack, { now: NOW, purpose: "share" });
    expect(share.pack?.claims.map((c) => c.claim_id)).toEqual(["c-co", "c-emp", "c-glob"]);
    expect(share.excluded.map((e) => `${e.id}:${e.reasons.join("+")}`)).toEqual(["c-bu:audience:item_scope_below_audience"]);
  });

  it("alle innholdstyper (prosedyre, tre, eksempel, sjekkliste, kjent ukjent) utelukkes naar de deklarerer et smalere scope", () => {
    const raw = validPack();
    for (const section of ["procedures", "decision_trees", "examples", "checklists", "known_unknowns"]) for (const item of raw[section] as Raw[]) item["evidence_scope"] = "private";
    (raw["expert"] as Raw)["scope"] = companyScope();
    const pack = ExpertPackSchema.parse(raw);
    const out = filterPackByRights(pack, { now: NOW, purpose: "share" });
    expect(out.pack?.procedures).toEqual([]);
    expect(out.pack?.decision_trees).toEqual([]);
    expect(out.pack?.examples).toEqual([]);
    expect(out.pack?.checklists).toEqual([]);
    expect(out.pack?.known_unknowns).toEqual([]);
    const kinds = out.excluded.filter((e) => e.reasons.includes("audience:item_scope_below_audience")).map((e) => e.kind).sort();
    expect(kinds).toEqual(["checklist", "decision_tree", "example", "known_unknown", "procedure"]);
    expect(findDangling(out.pack)).toEqual([]);
  });

  it("itemScopeBelowAudience: nøyaktig `audience > evidence_scope` over hele gitteret (inkl. usammenlignbare scope)", () => {
    // Uavhengig definisjon (gitterbildet: private < {restricted, business_unit} < company < empire < global; de to i midten er usammenlignbare): publikumsscopet maa vaere hoeyst like bredt som innholdets scope.
    const rank: Record<PackScope, number> = { private: 0, restricted: 1, business_unit: 1, company: 2, empire: 3, global: 4 };
    let below = 0;
    for (const evidence of PACK_SCOPES) {
      for (const audience of PACK_SCOPES) {
        const a = { scope: audience, company_ref: null, empire_ref: null, user_ref: null };
        const audienceWithin = audience === evidence || rank[audience] < rank[evidence];
        if (!audienceWithin) below += 1;
        expect(itemScopeBelowAudience(evidence, a), `${evidence} / ${audience}`).toBe(!audienceWithin);
      }
    }
    expect(below).toBe(16);
  });
});

function findDangling(pack: ExpertPack | null): string[] {
  if (pack === null) return [];
  const claimIds = new Set(pack.claims.map((c) => c.claim_id));
  const sourceIds = new Set(pack.sources.map((s) => s.source_id));
  const bad: string[] = [];
  for (const c of pack.claims) for (const r of c.derived_from) if (!claimIds.has(r)) bad.push(r);
  for (const c of pack.claims) for (const r of c.evidence_refs) if (!sourceIds.has(r)) bad.push(r);
  return bad;
}

/** Differensial: for hver tilfeldig pakke/maal/publikum er mengden elementer porten flagger paa de sikkerhets-/scope-reglene LIK mengden filteret utelukker (A sin diff-gate-filter, naa ogsaa for deklarert scope). */
describe("A-M3 differensial: portens regler og delingsfilterets utelukkelser stemmer per element", () => {
  const SECURITY_RULES = new Set(["internal_provenance", "restricted_redistribution", "rights_unusable", "foreign_origin", "pack_scope_exceeds_item_scope"]);

  it("4000 tilfeldige pakker x maal x publikum: 0 avvik (alt porten flagger er utelukket; ingen uforklart utelukkelse), og begge sider er ofte ikke-tomme (testen er ikke vakuum)", () => {
    const rnd = prng(424242);
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
    const REDIS = ["unrestricted", "unrestricted", "unrestricted", "empire", "company", "business_unit", "none", "unknown"] as const;
    const mostlyGranted = (): string => (rnd() < 0.93 ? "granted" : pick(["denied", "unknown"]));
    const mkRights = (): Raw =>
      rights({
        access: mostlyGranted(),
        derivative: mostlyGranted(),
        export: mostlyGranted(),
        redistribution: pick(REDIS),
        license_id: "lic-1",
        license_expires_at: rnd() < 0.93 ? null : pick(["2020-01-01T00:00:00Z", "2030-01-01T00:00:00Z"]),
        review_due_at: rnd() < 0.93 ? null : pick(["2020-01-01", "2030-01-01"])
      });
    const KINDS = ["pub", "lic", "ia", "ib", "emp", "prv"] as const;
    const SCOPES: readonly PackScope[] = PACK_SCOPES;
    let cases = 0;
    let deviations = 0;
    let flagged = 0;
    let clean = 0;
    let scopeFlagged = 0;
    const examples: unknown[] = [];
    for (let n = 0; n < 4000; n++) {
      const kinds = KINDS.filter(() => rnd() < 0.45);
      if (!kinds.includes("pub")) kinds.unshift("pub");
      const sources: Raw[] = [];
      const taintOf: Record<string, Raw> = {};
      for (const k of kinds) {
        if (k === "pub") {
          sources.push(publicSource("s-pub", { rights: rights({ redistribution: pick(["unrestricted", "unrestricted", "company"]) }) }));
          taintOf["s-pub"] = { evidence_class: "public_shareable", origin_ref: null };
        } else if (k === "lic") {
          sources.push(licensedSource("s-lic", { rights: mkRights() }));
          taintOf["s-lic"] = { evidence_class: "licensed_restricted", origin_ref: null };
        } else if (k === "ia") {
          sources.push(internalSource("s-ia", "company:alpha", { rights: mkRights() }));
          taintOf["s-ia"] = { evidence_class: "internal_company", origin_ref: "company:alpha" };
        } else if (k === "ib") {
          sources.push(internalSource("s-ib", "company:beta", { rights: mkRights() }));
          taintOf["s-ib"] = { evidence_class: "internal_company", origin_ref: "company:beta" };
        } else if (k === "emp") {
          const e = pick(["empire:omega", "empire:other"]);
          sources.push(empireSharedSource("s-emp", e, { rights: mkRights() }));
          taintOf["s-emp"] = { evidence_class: "internal_empire_shared", origin_ref: e };
        } else {
          const u = pick(["user:u1", "user:u2"]);
          sources.push(publicSource("s-prv", { kind: "user_provided", evidence_class: "private", origin_ref: u, locator: "internal:p", publisher: null, published_at: null, rights: mkRights() }));
          taintOf["s-prv"] = { evidence_class: "private", origin_ref: u };
        }
      }
      const ids = Object.keys(taintOf);
      const claims: Raw[] = [];
      for (let i = 0; i < 5; i++) {
        const declaredScope = rnd() < 0.6 ? "global" : pick(SCOPES);
        const parent = i > 0 && rnd() < 0.35 ? `c-${Math.floor(rnd() * i)}` : null;
        if (parent === null) {
          const sid = pick(ids);
          claims.push(claim(`c-${i}`, { evidence_refs: [sid], taint: rnd() < 0.9 ? taintOf[sid] : { evidence_class: "public_shareable", origin_ref: null }, evidence_scope: declaredScope }));
        } else claims.push(claim(`c-${i}`, { evidence_refs: [], derived_from: [parent], kind: "summary", taint: { evidence_class: "public_shareable", origin_ref: null }, evidence_scope: declaredScope }));
      }
      const packScope = pick([GLOBAL_SCOPE, companyScope("company:alpha"), companyScope("company:alpha"), empireScope("empire:omega"), privateScope("user:u1", "company:alpha")]);
      const raw = minimalPack({ scope: packScope, sources, claims });
      const parsed = ExpertPackSchema.safeParse(raw);
      if (!parsed.success) continue;
      const target = pick(SCOPES);
      const refs = pick([undefined, undefined, { company_ref: "company:alpha" }, { company_ref: "company:beta" }, { empire_ref: "empire:omega" }, { company_ref: "company:alpha", empire_ref: "empire:other" }, { user_ref: "user:u1" }, { user_ref: "user:u2" }]);
      const gate = evaluatePublication(raw, { now: NOW, target_scope: target, ...(refs === undefined ? {} : { audience_refs: refs }) });
      const gateItems = new Set(gate.violations.filter((v) => SECURITY_RULES.has(v.rule)).map((v) => `${v.item_kind}:${v.item_id}`));
      const filt = filterPackByRights(parsed.data, { now: NOW, purpose: "share", audience_scope: target, ...(refs === undefined ? {} : { audience_refs: refs }) });
      const filterItems = new Set(filt.excluded.map((e) => `${e.kind}:${e.id}`));
      cases++;
      // Portens funn er ALLTID utelukket av filteret (gate-only = ingenting), og filteret utelukker ingenting naar porten er stille. Filteret kan i tillegg utelukke avledede elementer av et utelukket
      // element (en claim som hviler paa en utelukket forelder): de har alltid en propagerings-aarsak, aldri en uforklart utelukkelse.
      const gateOnly = [...gateItems].filter((x) => !filterItems.has(x));
      const explainedByPropagation = (id: string): boolean => (filt.excluded.find((e) => `${e.kind}:${e.id}` === id)?.reasons ?? []).some((r) => /^(?:derived_from_excluded|source_excluded|claim_excluded):/.test(r));
      const filterOnly = [...filterItems].filter((x) => !gateItems.has(x) && !explainedByPropagation(x));
      const silentGateLoudFilter = gateItems.size === 0 && filterItems.size > 0;
      if (gateOnly.length > 0 || filterOnly.length > 0 || silentGateLoudFilter) {
        deviations++;
        if (examples.length < 5) examples.push({ packScope: (packScope as Raw)["kind"], target, refs, gateOnly, filterOnly, silentGateLoudFilter });
      }
      if (gateItems.size > 0) flagged++;
      else clean++;
      if (gate.violations.some((v) => v.rule === "pack_scope_exceeds_item_scope")) scopeFlagged++;
    }
    expect(examples).toEqual([]);
    expect(deviations).toBe(0);
    expect(cases).toBeGreaterThan(3000);
    expect(flagged).toBeGreaterThan(500);
    expect(clean).toBeGreaterThan(100);
    expect(scopeFlagged).toBeGreaterThan(300);
  }, 120_000);
});

describe("A-L7: audience_refs plukker kun company_ref/empire_ref/user_ref", () => {
  const pack = ExpertPackSchema.parse(
    minimalPack({
      scope: companyScope(),
      sources: [publicSource("s-pub"), internalSource("s-int", "company:alpha")],
      claims: [claim("c-pub", { evidence_refs: ["s-pub"] }), claim("c-int", { evidence_refs: ["s-int"], taint: { evidence_class: "internal_company", origin_ref: "company:alpha" }, evidence_scope: "company" })]
    })
  );

  it("et uvalidert `scope` i audience_refs kan ikke endre publikumsscopet (eksport til global tar ikke med interne selskapsclaims)", () => {
    const honest = exportPack(pack, { now: NOW, audience_scope: "global" });
    const spoof = exportPack(pack, { now: NOW, audience_scope: "global", audience_refs: { scope: "company", company_ref: "company:alpha" } as never });
    expect(honest.pack?.claims.map((c) => c.claim_id)).toEqual(["c-pub"]);
    expect(spoof.pack?.claims.map((c) => c.claim_id)).toEqual(["c-pub"]);
    const gate = evaluatePublication(pack, { now: NOW, target_scope: "global", audience_refs: { scope: "company", company_ref: "company:alpha" } as never });
    expect(gate.violations.some((v) => v.rule === "internal_provenance")).toBe(true);
  });

  it("audienceFor: kun tre noekler, undefined = ikke oppgitt, annet enn tekst/null = null, arvede egenskaper telles ikke", () => {
    const scope = pack.expert.scope;
    const own = audienceFor(scope, "company", undefined);
    expect(own).toEqual({ scope: "company", company_ref: "company:alpha", empire_ref: null, user_ref: null });
    expect(audienceFor(scope, "global", { company_ref: "company:beta" })).toEqual({ scope: "global", company_ref: "company:beta", empire_ref: null, user_ref: null });
    expect(audienceFor(scope, "company", { company_ref: null })).toEqual({ scope: "company", company_ref: null, empire_ref: null, user_ref: null });
    expect(audienceFor(scope, "company", { company_ref: undefined as never })).toEqual(own);
    expect(audienceFor(scope, "company", { company_ref: 5 as never, empire_ref: {} as never, user_ref: ["x"] as never })).toEqual({ scope: "company", company_ref: null, empire_ref: null, user_ref: null });
    const spoofed = audienceFor(scope, "company", { scope: "global", taint: "x", extra: 1, company_ref: "company:beta" } as never);
    expect(Object.keys(spoofed).sort()).toEqual(["company_ref", "empire_ref", "scope", "user_ref"]);
    expect(spoofed.scope).toBe("company");
    const inherited = Object.create({ company_ref: "company:evil" }) as Record<string, unknown>;
    expect(audienceFor(scope, "company", inherited as never)).toEqual(own);
    for (const bad of [null, 5, "x", true]) expect(audienceFor(scope, "company", bad as never), String(bad)).toEqual(own);
    expect(audienceOfContext(pack, { audience_scope: "empire", audience_refs: { empire_ref: "empire:omega" } })).toEqual({ scope: "empire", company_ref: "company:alpha", empire_ref: "empire:omega", user_ref: null });
  });
});

describe("A-L1: lokator - ledende/etterfoelgende mellomrom og skjemarelative former avvises", () => {
  const cp = (code: number): string => String.fromCodePoint(code);

  it("hver omgaaelse som WHATWG-URL-parseren ville tolket som et skjema avvises", () => {
    const bad: Array<[string, string, string]> = [
      ["ledende mellomrom + javascript", " javascript:alert(1)", "locator_surrounding_whitespace"],
      ["flere ledende mellomrom", "   javascript:alert(1)", "locator_surrounding_whitespace"],
      ["ledende mellomrom + https med legitimasjon", " https://user:pw@example.org/x", "locator_surrounding_whitespace"],
      ["etterfoelgende mellomrom", "javascript:alert(1) ", "locator_surrounding_whitespace"],
      ["etterfoelgende mellomrom paa fritekst", "Statute 12, section 3 ", "locator_surrounding_whitespace"],
      ["ledende NBSP", `${cp(0x00a0)}javascript:alert(1)`, "locator_surrounding_whitespace"],
      ["ledende ZWSP (formattegn)", `${cp(0x200b)}javascript:alert(1)`, "locator_surrounding_whitespace"],
      ["etterfoelgende ZWSP", `Statute 12${cp(0x200b)}`, "locator_surrounding_whitespace"],
      ["ledende data-skjema", " data:text/html,x", "locator_surrounding_whitespace"],
      ["skjemarelativ //", "//evil.example/x", "locator_scheme_relative"],
      ["skjemarelativ \\\\", "\\\\evil.example\\x", "locator_scheme_relative"],
      ["blandet //\\", "/\\evil.example", "locator_scheme_relative"],
      ["javascript uten mellomrom", "javascript:alert(1)", "locator_scheme_not_allowed"],
      ["http", "http://example.org", "locator_scheme_not_allowed"],
      ["https med legitimasjon", "https://user:pw@example.org/a", "locator_has_credentials"],
      ["kontrolltegn", "https://example.org/a\nb", "locator_control_chars"]
    ];
    for (const [name, locator, code] of bad) {
      expect(locatorIssue(locator), name).toBe(code);
      expect(SourceSchema.safeParse({ ...(publicSource("s-1") as Raw), locator }).success, `${name} (skjema)`).toBe(false);
    }
  });

  it("legitime lokatorer godtas fortsatt (ingen overavvisning)", () => {
    for (const ok of ["Statute 12, section 3", "https://example.org/a", "urn:isbn:0451450523", "doi:10.1000/182", "internal:doc-12", "A single-slash /path style citation", "Chapter 4/5 of the guide"]) {
      expect(locatorIssue(ok), ok).toBeNull();
    }
  });
});

describe("A12: spraakkode maks 35 tegn (BCP 47)", () => {
  it("noeyaktig 35 tegn er gyldig, 36 avvises (grensen er presis)", () => {
    const at35 = "en-abcdefgh-abcdefgh-abcdefgh-abcde";
    const at36 = "en-abcdefgh-abcdefgh-abcdefgh-abcdef";
    expect(at35).toHaveLength(35);
    expect(at36).toHaveLength(36);
    expect(LanguageSchema.safeParse(at35).success).toBe(true);
    expect(LanguageSchema.safeParse(at36).success).toBe(false);
    expect(LanguageSchema.safeParse("en").success).toBe(true);
    expect(LanguageSchema.safeParse(`en${"-ab".repeat(2000)}`).success).toBe(false);
  });
});

describe("A-L2: verktoykrav - ukjent verktoey og ukjent risikoklasse er aldri `known`/lav", () => {
  const raw = { requirements: [{ tool_id: "fs", action: "read", necessity: "required" }] };
  const asCatalog = (lookup: CapabilityCatalog["lookup"]): CapabilityCatalog => ({ lookup });

  it("en katalog som svarer `undefined` (JS Map.get) gir ukjent verktoey, aldri known=true", () => {
    const map = new Map<string, unknown>();
    const catalog = asCatalog(((tool: string, action: string) => map.get(`${tool}.${action}`)) as never);
    const v = validateToolRequirements(raw, catalog);
    expect(v.ok).toBe(false);
    expect(v.findings.map((f) => f.code)).toEqual(["unknown_capability"]);
    expect(v.resolved).toEqual([{ tool_id: "fs", action: "read", necessity: "required", known: false, risk: null, effect: null, step_up_required: null }]);
  });

  it("en ugyldig risikoklasse (E, d, undefined, 5, tom) passerer aldri max_risk og gir `risk_unknown`", () => {
    for (const risk of ["E", "d", undefined, 5, "", "constructor", "__proto__"]) {
      const catalog = asCatalog(() => ({ tool_id: "fs", action: "read", risk: risk as never }));
      for (const options of [{}, { max_risk: "D" as const }, { max_risk: "A" as const }]) {
        const v = validateToolRequirements(raw, catalog, options);
        expect(v.ok, `${String(risk)} / ${JSON.stringify(options)}`).toBe(false);
        expect(v.findings.map((f) => f.code), `${String(risk)} / ${JSON.stringify(options)}`).toEqual(["risk_unknown"]);
        expect(v.resolved[0]).toMatchObject({ known: true, risk: null });
      }
    }
  });

  it("gyldige klasser: grensen er uendret (A-D), og en ugyldig max_risk avviser alt (fail-closed)", () => {
    const catalog = (risk: string) => asCatalog(() => ({ tool_id: "fs", action: "read", risk: risk as never }));
    expect(validateToolRequirements(raw, catalog("B"), { max_risk: "B" }).ok).toBe(true);
    expect(validateToolRequirements(raw, catalog("C"), { max_risk: "B" }).findings).toEqual([{ code: "risk_above_limit", path: "requirements.0", detail: "fs.read:C>B" }]);
    expect(validateToolRequirements(raw, catalog("A"), { max_risk: "E" as never }).findings.map((f) => f.code)).toEqual(["risk_above_limit"]);
    expect(validateToolRequirements(raw, catalog("D")).ok).toBe(true);
  });

  it("H08: katalognoekkelen er en tuppel: (a.b, c) og (a, b.c) er ulike oppfoeringer (ingen duplikat, riktige oppslag)", () => {
    const catalog = catalogFromEntries([
      { tool_id: "a.b", action: "c", risk: "A" },
      { tool_id: "a", action: "b.c", risk: "D" }
    ]);
    expect(catalog.lookup("a.b", "c")?.risk).toBe("A");
    expect(catalog.lookup("a", "b.c")?.risk).toBe("D");
    expect(catalog.lookup("a", "b")).toBeNull();
    expect(() => catalogFromEntries([{ tool_id: "a", action: "b", risk: "A" }, { tool_id: "a", action: "b", risk: "B" }])).toThrow("duplicate_capability:a.b");
  });
});
