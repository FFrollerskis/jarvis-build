import { describe, expect, it } from "vitest";
import { PACK_SCOPES, SCOPE_BREADTH, ceilingLeq, ceilingMeet, fitsCeiling, isPackScope, scopeLeq, scopeMeet, type PackScope, type ScopeCeiling } from "../src/scope.ts";

const CEILINGS: ScopeCeiling[] = [...PACK_SCOPES, "none"];

describe("K4: scope-gitteret", () => {
  it("er en partiell orden (refleksiv, antisymmetrisk, transitiv) over alle par", () => {
    for (const a of PACK_SCOPES) {
      expect(scopeLeq(a, a), `refleksiv ${a}`).toBe(true);
      for (const b of PACK_SCOPES) {
        if (scopeLeq(a, b) && scopeLeq(b, a)) expect(a, `antisymmetri ${a}/${b}`).toBe(b);
        for (const c of PACK_SCOPES) if (scopeLeq(a, b) && scopeLeq(b, c)) expect(scopeLeq(a, c), `transitiv ${a}<=${b}<=${c}`).toBe(true);
      }
    }
  });

  it("global er toppen og private er bunnen", () => {
    for (const s of PACK_SCOPES) {
      expect(scopeLeq(s, "global"), `${s} <= global`).toBe(true);
      expect(scopeLeq("private", s), `private <= ${s}`).toBe(true);
    }
    expect(scopeLeq("global", "empire")).toBe(false);
    expect(scopeLeq("empire", "company")).toBe(false);
  });

  it("business_unit og restricted er uten innbyrdes rekkefoelge, og meet er private", () => {
    expect(scopeLeq("business_unit", "restricted")).toBe(false);
    expect(scopeLeq("restricted", "business_unit")).toBe(false);
    expect(scopeMeet("business_unit", "restricted")).toBe("private");
    expect(scopeMeet("restricted", "business_unit")).toBe("private");
  });

  it("meet er den STOERSTE nedre skranken: kommutativ, assosiativ, idempotent og under begge", () => {
    for (const a of PACK_SCOPES) {
      expect(scopeMeet(a, a)).toBe(a);
      for (const b of PACK_SCOPES) {
        const m = scopeMeet(a, b);
        expect(scopeMeet(b, a), `kommutativ ${a}/${b}`).toBe(m);
        expect(scopeLeq(m, a) && scopeLeq(m, b), `under begge ${a}/${b}`).toBe(true);
        // Enhver felles nedre skranke er under meet.
        for (const x of PACK_SCOPES) if (scopeLeq(x, a) && scopeLeq(x, b)) expect(scopeLeq(x, m), `${x} er under meet(${a},${b})`).toBe(true);
        for (const c of PACK_SCOPES) expect(scopeMeet(scopeMeet(a, b), c), `assosiativ ${a}/${b}/${c}`).toBe(scopeMeet(a, scopeMeet(b, c)));
      }
    }
  });

  it("konkrete meet-verdier", () => {
    expect(scopeMeet("global", "company")).toBe("company");
    expect(scopeMeet("empire", "business_unit")).toBe("business_unit");
    expect(scopeMeet("company", "restricted")).toBe("restricted");
    expect(scopeMeet("empire", "private")).toBe("private");
  });

  it("grenser: none er bunnen og tillater ingen pakke-scope", () => {
    for (const s of PACK_SCOPES) {
      expect(fitsCeiling(s, "none"), `${s} under none`).toBe(false);
      expect(ceilingMeet(s, "none")).toBe("none");
      expect(ceilingMeet("none", s)).toBe("none");
      expect(ceilingLeq("none", s)).toBe(true);
      expect(ceilingLeq(s, "none")).toBe(false);
    }
    expect(ceilingLeq("none", "none")).toBe(true);
    expect(ceilingMeet("none", "none")).toBe("none");
  });

  it("fitsCeiling er scopeLeq for ekte grenser, og ceilingMeet speiler scopeMeet", () => {
    for (const a of CEILINGS) {
      for (const b of CEILINGS) {
        if (a !== "none" && b !== "none") expect(ceilingMeet(a, b)).toBe(scopeMeet(a, b));
        if (a !== "none") expect(fitsCeiling(a, b), `${a} under ${b}`).toBe(b !== "none" && scopeLeq(a, b));
      }
    }
  });

  it("isPackScope og bredde-rang (kun for sortering)", () => {
    expect(PACK_SCOPES.every(isPackScope)).toBe(true);
    expect(isPackScope("none")).toBe(false);
    expect(isPackScope(42)).toBe(false);
    const order = [...PACK_SCOPES].sort((a, b) => SCOPE_BREADTH[a] - SCOPE_BREADTH[b]);
    expect(order).toEqual<PackScope[]>(["private", "restricted", "business_unit", "company", "empire", "global"]);
  });
});
