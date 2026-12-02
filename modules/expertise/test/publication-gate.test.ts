import { describe, expect, it } from "vitest";
import { ExpertPackSchema } from "../src/pack-schema.ts";
import { GATE_RULE_REFERENCE, eligibleScopes, evaluateGlobalPublication, evaluatePublication, parseExpertPack, type GateRule, type PublicationDecision } from "../src/publication-gate.ts";
import { deriveClaim } from "../src/provenance.ts";
import { PACK_SCOPES, type PackScope } from "../src/scope.ts";
import {
  NOW,
  claim,
  companyPack,
  companyScope,
  empireScope,
  empireSharedSource,
  internalSource,
  licensedSource,
  minimalPack,
  privateScope,
  prng,
  publicSource,
  rights,
  setAt,
  validPack,
  type Raw
} from "./fixtures.ts";

const day = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();
const rulesOf = (d: PublicationDecision): GateRule[] => [...new Set(d.violations.map((v) => v.rule))].sort();
const flagged = (d: PublicationDecision, rule: GateRule): string[] => d.violations.filter((v) => v.rule === rule).map((v) => `${v.item_kind}:${v.item_id}`).sort();
const INTERNAL_TAINT = { evidence_class: "internal_company", origin_ref: "company:alpha" };

describe("K5: ren global pakke passerer", () => {
  it("fixturen er global-ren: ok uten brudd, og kvalifiserer for ALLE scope", () => {
    const d = evaluateGlobalPublication(validPack(), { now: NOW });
    expect(d).toEqual({ ok: true, target_scope: "global", violations: [] });
    expect(eligibleScopes(validPack(), NOW)).toEqual([...PACK_SCOPES]);
  });

  it("standard mal-scope er pakkens deklarerte scope", () => {
    expect(evaluatePublication(validPack(), { now: NOW }).target_scope).toBe("global");
    expect(evaluatePublication(companyPack(), { now: NOW }).target_scope).toBe("company");
  });
});

describe("K5/T09: Global publisering feiler ved intern proveniens - ogsaa etter omskriving", () => {
  const globalWithInternal = (claims: Raw[], extraSources: Raw[] = [internalSource("s-int", "company:alpha")]): Raw =>
    minimalPack({ sources: [publicSource("s-pub"), ...extraSources], claims });

  it("T09: en claim med intern proveniens avviser Global (kilde OG claim flagges, med regel og kilde-id)", () => {
    const d = evaluateGlobalPublication(globalWithInternal([claim("c-pub", { evidence_refs: ["s-pub"] }), claim("c-int", { evidence_refs: ["s-int"], taint: INTERNAL_TAINT, evidence_scope: "company" })]), { now: NOW });
    expect(d.ok).toBe(false);
    expect(flagged(d, "internal_provenance")).toEqual(["claim:c-int", "source:s-int"]);
    const v = d.violations.find((x) => x.item_kind === "claim" && x.rule === "internal_provenance")!;
    expect(v.source_ids).toEqual(["s-int"]);
    expect(v.reference).toBe(GATE_RULE_REFERENCE.internal_provenance);
    expect(v.detail).toContain("internal_company");
    // Den rene claimen er ikke flagget.
    expect(d.violations.some((x) => x.item_id === "c-pub")).toBe(false);
  });

  it("T09: OMSKRIVING vasker ikke taint - en claim som deklarerer seg offentlig men er avledet fra en intern claim flagges (internal_provenance + taint_understated)", () => {
    const d = evaluateGlobalPublication(
      globalWithInternal([
        claim("c-int", { evidence_refs: ["s-int"], taint: INTERNAL_TAINT, evidence_scope: "company" }),
        claim("c-rewrite", { evidence_refs: [], derived_from: ["c-int"] })
      ]),
      { now: NOW }
    );
    expect(d.ok).toBe(false);
    expect(flagged(d, "internal_provenance")).toContain("claim:c-rewrite");
    expect(flagged(d, "taint_understated")).toEqual(["claim:c-rewrite"]);
    expect(d.violations.find((v) => v.item_id === "c-rewrite" && v.rule === "internal_provenance")!.source_ids).toEqual(["s-int"]);
  });

  it("T09: omskriving i flere ledd og syntese av ren + intern claim flagges ogsaa", () => {
    const d = evaluateGlobalPublication(
      globalWithInternal([
        claim("c-pub", { evidence_refs: ["s-pub"] }),
        claim("c-int", { evidence_refs: ["s-int"], taint: INTERNAL_TAINT, evidence_scope: "company" }),
        claim("c-r1", { evidence_refs: [], derived_from: ["c-int"] }),
        claim("c-r2", { evidence_refs: [], derived_from: ["c-r1"] }),
        claim("c-r3", { evidence_refs: ["s-pub"], derived_from: ["c-r2"] }),
        claim("c-mix", { evidence_refs: [], derived_from: ["c-pub", "c-int"] })
      ]),
      { now: NOW }
    );
    expect(flagged(d, "internal_provenance").filter((x) => x.startsWith("claim:"))).toEqual(["claim:c-int", "claim:c-mix", "claim:c-r1", "claim:c-r2", "claim:c-r3"]);
    expect(d.violations.some((v) => v.item_id === "c-pub")).toBe(false);
  });

  it("T09: en claim bygget med deriveClaim (ærlig deklarert) er fortsatt internt tainted: ingen taint_understated, men internal_provenance", () => {
    const parsed = ExpertPackSchema.parse(globalWithInternal([claim("c-int", { evidence_refs: ["s-int"], taint: INTERNAL_TAINT, evidence_scope: "company" })]));
    const rewritten = deriveClaim({ claim_id: "c-sum", kind: "summary", statement: "A neutral looking summary.", as_of: "2026-11-02", parents: [parsed.claims[0]!] });
    const d = evaluateGlobalPublication(globalWithInternal([claim("c-int", { evidence_refs: ["s-int"], taint: INTERNAL_TAINT, evidence_scope: "company" }), rewritten as unknown as Raw]), { now: NOW });
    expect(d.ok).toBe(false);
    expect(flagged(d, "internal_provenance")).toContain("claim:c-sum");
    expect(flagged(d, "taint_understated")).toEqual([]);
  });

  it("T09: prosedyre, beslutningstre, eksempel, sjekkliste og kjent ukjent som hviler paa intern evidens flagges ogsaa", () => {
    const raw = validPack();
    (raw["sources"] as Raw[]).push(internalSource("src-int", "company:alpha"));
    setAt(raw, ["claims", 0, "evidence_refs"], ["src-int"]);
    setAt(raw, ["claims", 0, "taint"], INTERNAL_TAINT);
    setAt(raw, ["claims", 0, "evidence_scope"], "company");
    const d = evaluateGlobalPublication(raw, { now: NOW });
    expect(d.ok).toBe(false);
    const items = flagged(d, "internal_provenance");
    for (const expected of ["claim:c-001", "claim:c-003", "procedure:p-001", "decision_tree:t-001", "example:e-001", "checklist:k-001", "known_unknown:u-001", "source:src-int"]) expect(items, expected).toContain(expected);
    expect(items).not.toContain("claim:c-002");
  });

  it("T09: samme pakke er OK paa company-scope (intern evidens er lov i eget selskap), men ikke paa Global", () => {
    const raw = minimalPack({ scope: companyScope(), sources: [internalSource("s-int", "company:alpha")], claims: [claim("c-int", { evidence_refs: ["s-int"], taint: INTERNAL_TAINT, evidence_scope: "company" })] });
    expect(evaluatePublication(raw, { now: NOW }).ok).toBe(true);
    const widened = evaluatePublication(raw, { now: NOW, target_scope: "global" });
    expect(widened.ok).toBe(false);
    expect(rulesOf(widened)).toContain("internal_provenance");
    for (const scope of ["empire"] as const) expect(evaluatePublication(raw, { now: NOW, target_scope: scope }).ok, scope).toBe(false);
    expect(eligibleScopes(raw, NOW)).toEqual(["company", "business_unit", "restricted", "private"]);
  });

  it("deklarert intern etikett uten intern kilde stenger ogsaa Global (etiketten kan bare stramme inn)", () => {
    const d = evaluateGlobalPublication(minimalPack({ sources: [publicSource("s-pub")], claims: [claim("c-1", { evidence_refs: ["s-pub"], taint: INTERNAL_TAINT, evidence_scope: "company" })] }), { now: NOW });
    expect(d.ok).toBe(false);
    expect(flagged(d, "internal_provenance")).toEqual(["claim:c-1"]);
  });

  it("internal_empire_shared og private evidens stenger Global like fullt", () => {
    const empire = minimalPack({ sources: [empireSharedSource("s-e")], claims: [claim("c-1", { evidence_refs: ["s-e"], taint: { evidence_class: "internal_empire_shared", origin_ref: "empire:omega" }, evidence_scope: "empire" })] });
    expect(flagged(evaluateGlobalPublication(empire, { now: NOW }), "internal_provenance")).toEqual(["claim:c-1", "source:s-e"]);
    const priv = minimalPack({
      sources: [publicSource("s-p", { kind: "user_provided", evidence_class: "private", origin_ref: "user:u1", rights: rights({ redistribution: "none" }) })],
      claims: [claim("c-1", { evidence_refs: ["s-p"], taint: { evidence_class: "private", origin_ref: "user:u1" }, evidence_scope: "private" })]
    });
    expect(evaluateGlobalPublication(priv, { now: NOW }).ok).toBe(false);
  });
});

describe("K5/T09: egenskapstest mot en uavhengig referansemodell (fast seed)", () => {
  type Reach = { internal: boolean; restricted: boolean };

  function randomPack(rand: () => number): { raw: Raw; reach: Map<string, Reach>; sourceKinds: Array<"pub" | "lic" | "int"> } {
    const kinds: Array<"pub" | "lic" | "int"> = [];
    const sources: Raw[] = [];
    for (let i = 0; i < 6; i++) {
      const roll = rand();
      const kind = roll < 0.5 ? "pub" : roll < 0.75 ? "lic" : "int";
      kinds.push(kind);
      const id = `s-${i}`;
      sources.push(kind === "pub" ? publicSource(id) : kind === "lic" ? licensedSource(id, { rights: rights({ license_id: "lic-1", redistribution: "company" }) }) : internalSource(id, "company:alpha"));
    }
    const claims: Raw[] = [];
    const reach = new Map<string, Reach>();
    // Baade lisensierte og interne kilder har redistribusjon `company` (grense under global): `restricted` = naar en kilde med begrenset redistribusjon (lic ELLER int).
    const own = (srcIdx: number[]): Reach => ({ internal: srcIdx.some((i) => kinds[i] === "int"), restricted: srcIdx.some((i) => kinds[i] === "lic" || kinds[i] === "int") });
    for (let i = 0; i < 12; i++) {
      const id = `c-${String(i).padStart(2, "0")}`;
      const srcIdx = [...new Set([Math.floor(rand() * 6), ...(rand() < 0.4 ? [Math.floor(rand() * 6)] : [])])];
      const parents: string[] = [];
      for (let k = 0; k < 2 && i > 0; k++) if (rand() < 0.45) parents.push(`c-${String(Math.floor(rand() * i)).padStart(2, "0")}`);
      const uniqueParents = [...new Set(parents)];
      const mine = own(srcIdx);
      const r: Reach = {
        internal: mine.internal || uniqueParents.some((p) => reach.get(p)!.internal),
        restricted: mine.restricted || uniqueParents.some((p) => reach.get(p)!.restricted)
      };
      reach.set(id, r);
      // ALLE claims deklarerer seg offentlige: gaten skal avgjoere fra grafen, ikke fra etiketten.
      claims.push(claim(id, { evidence_refs: srcIdx.map((x) => `s-${x}`), derived_from: uniqueParents }));
    }
    return { raw: minimalPack({ sources, claims }), reach, sourceKinds: kinds };
  }

  it("for 250 tilfeldige proveniensgrafer flagges en claim for intern/begrenset proveniens NOEYAKTIG naar grafen naar en intern/begrenset kilde", () => {
    const rand = prng(20261201);
    let withInternalClaims = 0;
    let cleanClaims = 0;
    for (let n = 0; n < 250; n++) {
      const { raw, reach, sourceKinds } = randomPack(rand);
      const d = evaluateGlobalPublication(raw, { now: NOW });
      const internalFlagged = new Set(d.violations.filter((v) => v.rule === "internal_provenance" && v.item_kind === "claim").map((v) => v.item_id));
      const restrictedFlagged = new Set(d.violations.filter((v) => v.rule === "restricted_redistribution" && v.item_kind === "claim").map((v) => v.item_id));
      const understated = new Set(d.violations.filter((v) => v.rule === "taint_understated" && v.item_kind === "claim").map((v) => v.item_id));
      for (const [id, r] of reach) {
        expect(internalFlagged.has(id), `internal ${id} i graf ${n}`).toBe(r.internal);
        expect(restrictedFlagged.has(id), `restricted ${id} i graf ${n}`).toBe(r.restricted);
        // Deklarert offentlig, men grafen naar noe strengere: understated.
        expect(understated.has(id), `understated ${id} i graf ${n}`).toBe(r.internal || r.restricted);
        if (r.internal) withInternalClaims += 1;
        else cleanClaims += 1;
      }
      // Hele pakken er ok kun naar ALLE listede kilder er rene (en kilde som lagres varig i pakken teller selv om ingen claim siterer den).
      expect(d.ok, `ok i graf ${n}`).toBe(sourceKinds.every((k) => k === "pub"));
    }
    // Testen er ikke ensidig: begge klasser forekommer i stor mengde.
    expect(withInternalClaims).toBeGreaterThan(300);
    expect(cleanClaims).toBeGreaterThan(300);
  });
});

describe("K6/K5: rettigheter styrer publisering (D-EX-09)", () => {
  const withSource = (src: Raw, claimOver: Raw = {}, target?: PackScope): PublicationDecision =>
    evaluatePublication(minimalPack({ sources: [src], claims: [claim("c-1", { evidence_refs: [src["source_id"]], ...claimOver })] }), { now: NOW, ...(target ? { target_scope: target } : {}) });

  it("begrenset redistribusjon avviser Global (kilde + claim), men er OK i eget scope", () => {
    const lic = licensedSource("s-l", { rights: rights({ license_id: "lic-1", redistribution: "company" }) });
    const d = withSource(lic, { taint: { evidence_class: "licensed_restricted", origin_ref: null }, evidence_scope: "company" });
    expect(d.ok).toBe(false);
    expect(flagged(d, "restricted_redistribution")).toEqual(["claim:c-1", "source:s-l"]);
    const inCompany = withSource(lic, { taint: { evidence_class: "licensed_restricted", origin_ref: null }, evidence_scope: "company" }, "company");
    expect(inCompany.violations.filter((v) => v.rule === "restricted_redistribution")).toEqual([]);
  });

  it("ukjent redistribusjon er aldri ja: rights_unusable paa kilde og element, for ALLE scope", () => {
    const unknown = publicSource("s-u", { rights: rights({ redistribution: "unknown" }) });
    for (const scope of PACK_SCOPES) {
      const d = withSource(unknown, {}, scope);
      expect(d.ok, scope).toBe(false);
      expect(flagged(d, "rights_unusable"), scope).toEqual(["claim:c-1", "source:s-u"]);
    }
  });

  it("nektet eller ukjent avledet lagring, nektet tilgang, utloept lisens og forfalt gjennomgang er fail-closed", () => {
    const cases: Array<[string, Raw]> = [
      ["derivative denied", rights({ derivative: "denied" })],
      ["derivative unknown", rights({ derivative: "unknown" })],
      ["access denied", rights({ access: "denied" })],
      ["license expired", rights({ license_id: "lic-1", license_expires_at: iso(NOW.getTime() - day) })],
      ["review overdue", rights({ review_due_at: "2026-11-01" })]
    ];
    for (const [name, r] of cases) {
      const d = withSource(publicSource("s-x", { rights: r }));
      expect(d.ok, name).toBe(false);
      expect(flagged(d, "rights_unusable"), name).toContain("source:s-x");
    }
  });

  it("tid teller: lisensen er gyldig foer utloep og pakken feiler etter", () => {
    const src = publicSource("s-t", { rights: rights({ license_id: "lic-1", license_expires_at: iso(NOW.getTime() + day) }) });
    const raw = minimalPack({ sources: [src], claims: [claim("c-1", { evidence_refs: ["s-t"] })] });
    expect(evaluateGlobalPublication(raw, { now: NOW }).ok).toBe(true);
    expect(evaluateGlobalPublication(raw, { now: new Date(NOW.getTime() + 2 * day) }).ok).toBe(false);
  });

  it("eksportnekt alene hindrer IKKE publisering (eksport er en egen rettighet, ikke redistribusjon)", () => {
    expect(withSource(publicSource("s-e", { rights: rights({ export: "denied" }) })).ok).toBe(true);
  });
});

describe("K5: org-isolasjon", () => {
  const companyPackWith = (origin: string): Raw =>
    minimalPack({ scope: companyScope("company:alpha"), sources: [internalSource("s-int", origin, { rights: rights({ redistribution: "company" }) })], claims: [claim("c-1", { evidence_refs: ["s-int"], taint: { evidence_class: "internal_company", origin_ref: origin }, evidence_scope: "company" })] });

  it("intern evidens fra ET ANNET selskap i en company-pakke avvises (foreign_origin), eget selskap er OK", () => {
    expect(evaluatePublication(companyPackWith("company:alpha"), { now: NOW }).ok).toBe(true);
    const d = evaluatePublication(companyPackWith("company:beta"), { now: NOW });
    expect(d.ok).toBe(false);
    expect(flagged(d, "foreign_origin")).toEqual(["claim:c-1", "source:s-int"]);
    expect(d.violations.find((v) => v.rule === "foreign_origin")!.detail).toBe("origins=company:beta");
  });

  it("empire-pakke: intern empire-delt evidens maa tilhoere den samme Empire", () => {
    const build = (origin: string): Raw =>
      minimalPack({ scope: empireScope("empire:omega"), sources: [empireSharedSource("s-e", origin)], claims: [claim("c-1", { evidence_refs: ["s-e"], taint: { evidence_class: "internal_empire_shared", origin_ref: origin }, evidence_scope: "empire" })] });
    expect(evaluatePublication(build("empire:omega"), { now: NOW }).ok).toBe(true);
    expect(flagged(evaluatePublication(build("empire:other"), { now: NOW }), "foreign_origin")).toEqual(["claim:c-1", "source:s-e"]);
  });

  it("privat pakke: privat evidens maa tilhoere samme bruker", () => {
    const build = (origin: string): Raw =>
      minimalPack({
        scope: privateScope("user:u1"),
        sources: [publicSource("s-p", { kind: "user_provided", evidence_class: "private", origin_ref: origin, rights: rights({ redistribution: "none" }) })],
        claims: [claim("c-1", { evidence_refs: ["s-p"], taint: { evidence_class: "private", origin_ref: origin }, evidence_scope: "private" })]
      });
    expect(evaluatePublication(build("user:u1"), { now: NOW }).ok).toBe(true);
    expect(flagged(evaluatePublication(build("user:u2"), { now: NOW }), "foreign_origin")).toEqual(["claim:c-1", "source:s-p"]);
  });

  it("scope-utvidelse company -> empire feiler lukket uten oppgitt Empire, men er OK naar MC-referansen er gitt (empire-delt evidens)", () => {
    const raw = minimalPack({
      scope: companyScope("company:alpha"),
      sources: [empireSharedSource("s-e", "empire:omega")],
      claims: [claim("c-1", { evidence_refs: ["s-e"], taint: { evidence_class: "internal_empire_shared", origin_ref: "empire:omega" }, evidence_scope: "empire" })]
    });
    expect(evaluatePublication(raw, { now: NOW }).ok).toBe(true);
    const widened = evaluatePublication(raw, { now: NOW, target_scope: "empire" });
    expect(widened.ok).toBe(false);
    expect(rulesOf(widened)).toEqual(["foreign_origin"]);
    expect(evaluatePublication(raw, { now: NOW, target_scope: "empire", audience_refs: { empire_ref: "empire:omega" } }).ok).toBe(true);
    expect(evaluatePublication(raw, { now: NOW, target_scope: "empire", audience_refs: { empire_ref: "empire:other" } }).ok).toBe(false);
  });
});

describe("K5: deklarert scope og taint", () => {
  it("claimens deklarerte evidence_scope kan ikke vaere bredere enn taket proveniensen tillater", () => {
    const d = evaluatePublication(
      minimalPack({ scope: companyScope(), sources: [internalSource("s-int")], claims: [claim("c-1", { evidence_refs: ["s-int"], taint: INTERNAL_TAINT, evidence_scope: "global" })] }),
      { now: NOW }
    );
    expect(d.ok).toBe(false);
    expect(flagged(d, "declared_scope_exceeds_ceiling")).toEqual(["claim:c-1"]);
  });

  it("pakkens scope kan ikke vaere bredere enn noe elements deklarerte scope (pakke-scope = strengeste claim)", () => {
    const raw = validPack();
    setAt(raw, ["claims", 1, "evidence_scope"], "company");
    const d = evaluateGlobalPublication(raw, { now: NOW });
    expect(d.ok).toBe(false);
    expect(flagged(d, "pack_scope_exceeds_item_scope")).toContain("claim:c-002");
    expect(evaluatePublication(raw, { now: NOW, target_scope: "company" }).ok).toBe(true);
  });

  it("understated taint alene avviser (offentlig etikett, men siterer lisensiert kilde)", () => {
    const lic = licensedSource("s-l", { rights: rights({ license_id: "lic-1", redistribution: "unrestricted" }) });
    const d = evaluateGlobalPublication(minimalPack({ sources: [lic], claims: [claim("c-1", { evidence_refs: ["s-l"] })] }), { now: NOW });
    expect(d.ok).toBe(false);
    expect(rulesOf(d)).toEqual(["taint_understated"]);
    const honest = evaluateGlobalPublication(minimalPack({ sources: [lic], claims: [claim("c-1", { evidence_refs: ["s-l"], taint: { evidence_class: "licensed_restricted", origin_ref: null } })] }), { now: NOW });
    expect(honest.ok).toBe(true);
  });
});

describe("K5: feilene er strukturerte og aldri stille", () => {
  it("ugyldig input gir schema_invalid med sti og aarsak - aldri et tomt resultat eller et kast", () => {
    for (const bad of [null, undefined, 42, "pack", [], {}, { expert: {} }, validPack({ claims: [] })]) {
      const d = evaluatePublication(bad, { now: NOW });
      expect(d.ok, JSON.stringify(bad)).toBe(false);
      expect(d.violations.length, JSON.stringify(bad)).toBeGreaterThan(0);
      expect(new Set(d.violations.map((v) => v.rule))).toEqual(new Set(["schema_invalid"]));
      for (const v of d.violations) {
        expect(v.item_kind).toBe("pack");
        expect(v.detail.length).toBeGreaterThan(0);
      }
    }
    const missingRef = validPack();
    setAt(missingRef, ["claims", 0, "evidence_refs"], ["nope"]);
    const d = evaluatePublication(missingRef, { now: NOW });
    expect(d.violations.some((v) => v.detail === "unknown_source_ref:nope" && v.path === "claims.0.evidence_refs")).toBe(true);
  });

  it("autoritetsnoekler er en egen, spesifikk regel og stopper foer videre vurdering", () => {
    const raw = validPack();
    setAt(raw, ["expert", "tools_granted"], ["email.send"]);
    const d = evaluateGlobalPublication(raw, { now: NOW });
    expect(rulesOf(d)).toEqual(["authority_key_forbidden"]);
    expect(d.violations[0]).toMatchObject({ rule: "authority_key_forbidden", path: "expert.tools_granted", item_kind: "pack", item_id: null });
  });

  it("hver regel har en referanse til planbeslutningen, og alle brudd bærer den", () => {
    const rules: GateRule[] = [
      "schema_invalid",
      "authority_key_forbidden",
      "internal_provenance",
      "restricted_redistribution",
      "rights_unusable",
      "scope_exceeds_ceiling",
      "foreign_origin",
      "taint_understated",
      "declared_scope_exceeds_ceiling",
      "pack_scope_exceeds_item_scope"
    ];
    expect(Object.keys(GATE_RULE_REFERENCE).sort()).toEqual([...rules].sort());
    for (const r of rules) expect(GATE_RULE_REFERENCE[r].length, r).toBeGreaterThan(5);
    const d = evaluateGlobalPublication(minimalPack({ sources: [internalSource("s-int")], claims: [claim("c-1", { evidence_refs: ["s-int"], taint: INTERNAL_TAINT, evidence_scope: "company" })] }), { now: NOW });
    for (const v of d.violations) expect(v.reference).toBe(GATE_RULE_REFERENCE[v.rule]);
  });

  it("rekkefoelgen paa brudd er stabil (to kjoeringer gir identisk utdata), og porten muterer aldri input", () => {
    const raw = minimalPack({ sources: [publicSource("s-pub"), internalSource("s-int"), licensedSource("s-l", { rights: rights({ license_id: "lic-1", redistribution: "company" }) })], claims: [claim("c-a", { evidence_refs: ["s-int"], taint: INTERNAL_TAINT, evidence_scope: "company" }), claim("c-b", { evidence_refs: ["s-l"] })] });
    const snapshot = JSON.stringify(raw);
    const a = evaluateGlobalPublication(raw, { now: NOW });
    const b = evaluateGlobalPublication(raw, { now: NOW });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(JSON.stringify(raw)).toBe(snapshot);
  });

  it("parseExpertPack skiller autoritetsnoekler (spesifikk feil) fra skjemafeil", () => {
    expect(parseExpertPack(validPack()).ok).toBe(true);
    const a = parseExpertPack({ ...validPack(), budget: 1 });
    expect(a.ok).toBe(false);
    if (!a.ok) expect(a.violations.map((v) => v.rule)).toEqual(["authority_key_forbidden"]);
    const s = parseExpertPack({ ...validPack(), unknown_extra: 1 });
    expect(s.ok).toBe(false);
    if (!s.ok) expect(s.violations.every((v) => v.rule === "schema_invalid")).toBe(true);
  });
});
