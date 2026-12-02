import { describe, expect, it } from "vitest";
import {
  CLEAN_TAINT,
  EVIDENCE_CLASSES,
  INTERNAL_EVIDENCE_CLASSES,
  TaintLabelSchema,
  ceilingOfTaint,
  classCeiling,
  combineAllTaints,
  combineTaint,
  evidenceClassRank,
  isInternalClass,
  makeTaint,
  strictestClass,
  taintEquals,
  taintLeq,
  taintOfLabel,
  type EvidenceClass,
  type Taint
} from "../src/evidence.ts";
import { PACK_SCOPES, ceilingLeq, type ScopeCeiling } from "../src/scope.ts";
import { prng } from "./fixtures.ts";

const ORIGINS = ["company:a", "company:b", "empire:e", "user:u"];
const CEILINGS: ScopeCeiling[] = [...PACK_SCOPES, "none"];

function randomTaint(rand: () => number): Taint {
  const pick = <T>(list: readonly T[]): T[] => list.filter(() => rand() < 0.3);
  return makeTaint({ classes: pick(EVIDENCE_CLASSES), origins: pick(ORIGINS), ceilings: pick(CEILINGS), restrictions: rand() < 0.4 ? ["export_denied"] : [] });
}

describe("K4: combineTaint er en gitter-join (egenskapstester, fast seed)", () => {
  const rand = prng(20261126);
  const samples = Array.from({ length: 400 }, () => [randomTaint(rand), randomTaint(rand), randomTaint(rand)] as const);

  it("er kommutativ", () => {
    for (const [a, b] of samples) expect(taintEquals(combineTaint(a, b), combineTaint(b, a))).toBe(true);
  });

  it("er assosiativ", () => {
    for (const [a, b, c] of samples) expect(taintEquals(combineTaint(combineTaint(a, b), c), combineTaint(a, combineTaint(b, c)))).toBe(true);
  });

  it("er idempotent, og CLEAN er identitet", () => {
    for (const [a] of samples) {
      expect(taintEquals(combineTaint(a, a), a)).toBe(true);
      expect(taintEquals(combineTaint(CLEAN_TAINT, a), a)).toBe(true);
      expect(taintEquals(combineTaint(a, CLEAN_TAINT), a)).toBe(true);
    }
  });

  it("er monoton: resultatet er aldri mindre restriktivt enn noen av delene", () => {
    for (const [a, b] of samples) {
      const c = combineTaint(a, b);
      expect(taintLeq(a, c)).toBe(true);
      expect(taintLeq(b, c)).toBe(true);
    }
  });

  it("er den MINSTE oevre skranken (alt som er over begge er over kombinasjonen)", () => {
    for (const [a, b, c] of samples) {
      const upper = combineTaint(combineTaint(a, b), c);
      if (taintLeq(a, upper) && taintLeq(b, upper)) expect(taintLeq(combineTaint(a, b), upper)).toBe(true);
    }
  });

  it("scope-grensen er ANTITON: mer taint gir aldri bredere scope", () => {
    for (const [a, b] of samples) {
      const c = combineTaint(a, b);
      expect(ceilingLeq(ceilingOfTaint(c), ceilingOfTaint(a))).toBe(true);
      expect(ceilingLeq(ceilingOfTaint(c), ceilingOfTaint(b))).toBe(true);
    }
  });

  it("combineAllTaints folder fra identiteten (tom liste = ren)", () => {
    expect(taintEquals(combineAllTaints([]), CLEAN_TAINT)).toBe(true);
    for (const [a, b, c] of samples.slice(0, 50)) expect(taintEquals(combineAllTaints([a, b, c]), combineTaint(combineTaint(a, b), c))).toBe(true);
  });

  it("makeTaint normaliserer til sorterte, unike mengder (rekkefoelge og duplikater spiller ingen rolle)", () => {
    const x = makeTaint({ classes: ["private", "public_shareable", "private"], origins: ["user:u", "company:a", "user:u"], ceilings: ["company", "global", "company"], restrictions: ["export_denied", "export_denied"] });
    const y = makeTaint({ classes: ["public_shareable", "private"], origins: ["company:a", "user:u"], ceilings: ["global", "company"], restrictions: ["export_denied"] });
    expect(x).toEqual(y);
    expect(x.classes).toEqual(["public_shareable", "private"]);
    expect(Object.isFrozen(x)).toBe(true);
  });

  it("taintLeq er delmengde-relasjonen per felt (ikke bare klasse)", () => {
    const base = makeTaint({ classes: ["public_shareable"] });
    expect(taintLeq(base, makeTaint({ classes: ["public_shareable"], origins: ["company:a"] }))).toBe(true);
    expect(taintLeq(makeTaint({ origins: ["company:a"] }), base)).toBe(false);
    expect(taintLeq(makeTaint({ ceilings: ["company"] }), base)).toBe(false);
    expect(taintLeq(makeTaint({ restrictions: ["export_denied"] }), base)).toBe(false);
  });
});

describe("K4: evidensklasser og scope-grense", () => {
  it("klassegrensene er de planen krever", () => {
    expect(classCeiling("public_shareable")).toBe("global");
    expect(classCeiling("licensed_restricted")).toBe("global");
    expect(classCeiling("internal_empire_shared")).toBe("empire");
    expect(classCeiling("internal_company")).toBe("company");
    expect(classCeiling("private")).toBe("restricted");
  });

  it("intern proveniens er kun de tre interne klassene", () => {
    expect([...INTERNAL_EVIDENCE_CLASSES].sort()).toEqual(["internal_company", "internal_empire_shared", "private"]);
    for (const c of EVIDENCE_CLASSES) expect(isInternalClass(c)).toBe(INTERNAL_EVIDENCE_CLASSES.includes(c));
  });

  it("strenghetsrangeringen er total og strictestClass velger den strengeste", () => {
    const ranks = EVIDENCE_CLASSES.map(evidenceClassRank);
    expect(new Set(ranks).size).toBe(EVIDENCE_CLASSES.length);
    expect(strictestClass([])).toBeNull();
    expect(strictestClass(["public_shareable", "internal_company", "licensed_restricted"])).toBe("internal_company");
    expect(strictestClass(["private", "internal_company"])).toBe("private");
    expect(strictestClass(["public_shareable"])).toBe("public_shareable");
  });

  it("ceilingOfTaint: meet over klasser og rettighetsgrenser; tom taint er global", () => {
    expect(ceilingOfTaint(CLEAN_TAINT)).toBe("global");
    expect(ceilingOfTaint(makeTaint({ classes: ["public_shareable"] }))).toBe("global");
    expect(ceilingOfTaint(makeTaint({ classes: ["internal_company"] }))).toBe("company");
    expect(ceilingOfTaint(makeTaint({ classes: ["internal_empire_shared", "public_shareable"] }))).toBe("empire");
    expect(ceilingOfTaint(makeTaint({ classes: ["private", "internal_company"] }))).toBe("restricted");
    expect(ceilingOfTaint(makeTaint({ classes: ["licensed_restricted"], ceilings: ["company"] }))).toBe("company");
    expect(ceilingOfTaint(makeTaint({ classes: ["public_shareable"], ceilings: ["global", "business_unit"] }))).toBe("business_unit");
    expect(ceilingOfTaint(makeTaint({ classes: ["public_shareable"], ceilings: ["none"] }))).toBe("none");
    // business_unit og restricted er usammenlignbare: meet er private.
    expect(ceilingOfTaint(makeTaint({ ceilings: ["business_unit", "restricted"] }))).toBe("private");
  });

  it("eksportnekt er en arvet begrensning som ikke endrer scope-grensen", () => {
    const t = makeTaint({ classes: ["public_shareable"], restrictions: ["export_denied"] });
    expect(ceilingOfTaint(t)).toBe("global");
    expect(combineTaint(t, CLEAN_TAINT).restrictions).toEqual(["export_denied"]);
  });
});

describe("K4: deklarert etikett", () => {
  it("opphavet maa passe klassen (company/empire/user) og er forbudt for offentlig/lisensiert", () => {
    const ok = (evidence_class: EvidenceClass, origin_ref: string | null): boolean => TaintLabelSchema.safeParse({ evidence_class, origin_ref }).success;
    expect(ok("public_shareable", null)).toBe(true);
    expect(ok("public_shareable", "company:a")).toBe(false);
    expect(ok("licensed_restricted", null)).toBe(true);
    expect(ok("licensed_restricted", "company:a")).toBe(false);
    expect(ok("internal_company", "company:a")).toBe(true);
    expect(ok("internal_company", null)).toBe(false);
    expect(ok("internal_company", "empire:e")).toBe(false);
    expect(ok("internal_empire_shared", "empire:e")).toBe(true);
    expect(ok("internal_empire_shared", "company:a")).toBe(false);
    expect(ok("private", "user:u")).toBe(true);
    expect(ok("private", "company:a")).toBe(false);
  });

  it("er strengt (ukjent noekkel avvises)", () => {
    expect(TaintLabelSchema.safeParse({ evidence_class: "public_shareable", origin_ref: null, extra: 1 }).success).toBe(false);
  });

  it("taintOfLabel gir klasse og opphav, ingen rettighetsgrenser", () => {
    expect(taintOfLabel({ evidence_class: "internal_company", origin_ref: "company:a" })).toEqual(makeTaint({ classes: ["internal_company"], origins: ["company:a"] }));
    expect(taintOfLabel({ evidence_class: "public_shareable", origin_ref: null })).toEqual(makeTaint({ classes: ["public_shareable"] }));
  });
});
