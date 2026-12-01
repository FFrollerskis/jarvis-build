import { describe, expect, it } from "vitest";
import { DependencyContractSchema, FALLBACK_MODES, PhaseRequirementSchema, compareSemver, evaluatePhaseGate, parseSemver, type FallbackMode } from "../src/dependency-contract.ts";
import { NOW, prng, type Raw } from "./fixtures.ts";

const day = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();
const rec = (dependency_id: string, over: Raw = {}): Raw => ({
  dependency_id,
  contract_version: "1.2.0",
  verified_contract_version: "1.2.0",
  verified_at: iso(NOW.getTime() - 10 * day),
  evidence_ref: `docs/evidence/${dependency_id}.md`,
  changed_at: null,
  depends_on: [],
  ...over
});
const req = (dependency_id: string, over: Raw = {}): Raw => ({ dependency_id, min_version: "1.0.0", max_version: null, fallback: "block_phase", ...over });
const gate = (contracts: unknown[], required: unknown[], options: { max_verification_age_days?: number } = {}) => evaluatePhaseGate(contracts, required, { now: NOW, ...options });
const codes = (d: ReturnType<typeof gate>): string[] => [...new Set(d.blockers.map((b) => b.code))].sort();

describe("K17: skjema", () => {
  it("gyldig post parser og er streng (ukjente felt avvises), og semver/evidens har faste moenstre", () => {
    expect(DependencyContractSchema.safeParse(rec("mc.org-sessions")).success).toBe(true);
    expect(DependencyContractSchema.safeParse({ ...rec("x"), extra: 1 }).success).toBe(false);
    for (const bad of ["1.2", "01.2.3", "1.2.3-beta", "v1.2.3", "1.2.3.4", "", "a.b.c", "1.2.1234567"]) expect(DependencyContractSchema.safeParse(rec("x", { contract_version: bad })).success, bad).toBe(false);
    for (const bad of ["has space", "", "a".repeat(201), "-lead"]) expect(DependencyContractSchema.safeParse(rec("x", { evidence_ref: bad })).success, bad).toBe(false);
    expect(DependencyContractSchema.safeParse(rec("x", { evidence_ref: null })).success).toBe(true);
    expect(DependencyContractSchema.safeParse(rec("x", { verified_at: "2026-02-30T00:00:00.000Z" })).success).toBe(false);
  });

  it("verified_at og verified_contract_version er enten begge satt eller begge null; selvavhengighet avvises", () => {
    expect(DependencyContractSchema.safeParse(rec("x", { verified_at: null })).success).toBe(false);
    expect(DependencyContractSchema.safeParse(rec("x", { verified_contract_version: null })).success).toBe(false);
    expect(DependencyContractSchema.safeParse(rec("x", { verified_at: null, verified_contract_version: null })).success).toBe(true);
    expect(DependencyContractSchema.safeParse(rec("x", { depends_on: ["x"] })).success).toBe(false);
    expect(DependencyContractSchema.parse(rec("x", { depends_on: ["b", "a", "b"] })).depends_on).toEqual(["a", "b"]);
  });

  it("fasekrav: strengt, semver, kjente reservelosninger", () => {
    expect([...FALLBACK_MODES]).toEqual(["block_phase", "manual_curated_only", "manual_lookup_outside_tool_context", "manual_review_limited_low_risk", "manual_reverification_no_high_risk_auto_use"]);
    for (const f of FALLBACK_MODES) expect(PhaseRequirementSchema.safeParse(req("x", { fallback: f })).success, f).toBe(true);
    expect(PhaseRequirementSchema.safeParse(req("x", { fallback: "proceed_anyway" })).success).toBe(false);
    expect(PhaseRequirementSchema.safeParse({ ...req("x"), note: "y" }).success).toBe(false);
    expect(PhaseRequirementSchema.safeParse(req("x", { max_version: "1.x" })).success).toBe(false);
  });

  it("semver-sammenligning", () => {
    const v = (s: string) => parseSemver(s)!;
    expect(compareSemver(v("1.2.3"), v("1.2.3"))).toBe(0);
    expect(compareSemver(v("1.2.3"), v("1.2.4"))).toBeLessThan(0);
    expect(compareSemver(v("1.10.0"), v("1.9.9"))).toBeGreaterThan(0);
    expect(compareSemver(v("2.0.0"), v("1.99.99"))).toBeGreaterThan(0);
    expect(parseSemver("1.2")).toBeNull();
  });
});

describe("K17/X02: fasen BLOKKERES naar en avhengighet mangler eller er endret etter verifisering", () => {
  it("alle krav oppfylt: fasen kan starte, ingen blokkering, ingen reservelosning", () => {
    const d = gate([rec("mc.org-sessions"), rec("ua.context-builder")], [req("mc.org-sessions"), req("ua.context-builder")]);
    expect(d).toEqual({ phase_allowed: true, reestimation_required: false, blockers: [], fallbacks: [] });
  });

  it("en fase uten krav har ingenting aa vente paa", () => {
    expect(gate([], [])).toEqual({ phase_allowed: true, reestimation_required: false, blockers: [], fallbacks: [] });
  });

  it("MANGLENDE avhengighet blokkerer (selv om en annen plan sier den kommer), med reservelosning, uten krav om re-estimering", () => {
    const d = gate([rec("ua.context-builder")], [req("ua.context-builder"), req("ev.research-swarm", { fallback: "manual_curated_only" })]);
    expect(d.phase_allowed).toBe(false);
    expect(d.blockers).toEqual([{ dependency_id: "ev.research-swarm", code: "missing_dependency", detail: "not_registered" }]);
    expect(d.fallbacks).toEqual([{ dependency_id: "ev.research-swarm", fallback: "manual_curated_only" }]);
    expect(d.reestimation_required).toBe(false);
    expect(gate([], [req("a")]).phase_allowed).toBe(false);
  });

  it("ENDRET etter verifisering: deklarert kontraktversjon er flyttet -> blokkert OG krav om re-estimering", () => {
    const d = gate([rec("ev.eval-lab", { contract_version: "1.3.0" })], [req("ev.eval-lab", { fallback: "manual_review_limited_low_risk" })]);
    expect(d.phase_allowed).toBe(false);
    expect(d.reestimation_required).toBe(true);
    expect(d.blockers).toEqual([{ dependency_id: "ev.eval-lab", code: "changed_after_verification", detail: "verified:1.2.0;declared:1.3.0" }]);
    expect(d.fallbacks).toEqual([{ dependency_id: "ev.eval-lab", fallback: "manual_review_limited_low_risk" }]);
  });

  it("ENDRET etter verifisering: changed_at er nyere enn verified_at (selv med samme versjon); likt eller eldre tidspunkt er ikke endring", () => {
    const verified = NOW.getTime() - 10 * day;
    expect(codes(gate([rec("a", { changed_at: iso(verified + 1) })], [req("a")]))).toEqual(["changed_after_verification"]);
    expect(gate([rec("a", { changed_at: iso(verified) })], [req("a")]).phase_allowed).toBe(true);
    expect(gate([rec("a", { changed_at: iso(verified - day) })], [req("a")]).phase_allowed).toBe(true);
    expect(gate([rec("a", { changed_at: iso(verified + 1) })], [req("a")]).reestimation_required).toBe(true);
  });

  it("ikke verifisert (aldri) og uten evidens er blokkert; begge faar egen kode", () => {
    const never = gate([rec("a", { verified_at: null, verified_contract_version: null })], [req("a")]);
    expect(codes(never)).toEqual(["unverified"]);
    const noEvidence = gate([rec("a", { evidence_ref: null })], [req("a")]);
    expect(codes(noEvidence)).toEqual(["evidence_missing"]);
    const both = gate([rec("a", { verified_at: null, verified_contract_version: null, evidence_ref: null })], [req("a")]);
    expect(codes(both)).toEqual(["evidence_missing", "unverified"]);
    expect(both.reestimation_required).toBe(false);
  });

  it("verifisering datert i fremtiden er ugyldig (kan ikke stoles paa)", () => {
    expect(codes(gate([rec("a", { verified_at: iso(NOW.getTime() + 1) })], [req("a")]))).toEqual(["verified_in_future"]);
    expect(gate([rec("a", { verified_at: iso(NOW.getTime()) })], [req("a")]).phase_allowed).toBe(true);
  });

  it("verifisert versjon utenfor fasens estimerte intervall krever re-estimering; grensene er inklusive", () => {
    const at = (v: string, r: Raw = {}) => gate([rec("a", { contract_version: v, verified_contract_version: v })], [req("a", r)]);
    expect(at("2.0.0", { max_version: "1.9.9" })).toMatchObject({ phase_allowed: false, reestimation_required: true });
    expect(at("0.9.9", { min_version: "1.0.0" })).toMatchObject({ phase_allowed: false, reestimation_required: true });
    expect(at("1.0.0", { min_version: "1.0.0" }).phase_allowed).toBe(true);
    expect(at("1.9.9", { max_version: "1.9.9" }).phase_allowed).toBe(true);
    expect(at("7.0.0", { max_version: null }).phase_allowed).toBe(true);
    expect(codes(at("2.0.0", { max_version: "1.9.9" }))).toEqual(["version_out_of_range"]);
  });

  it("krav med min over max er ugyldig (blokkerer), og ikke-objekt-krav likeledes", () => {
    expect(codes(gate([rec("a")], [req("a", { min_version: "2.0.0", max_version: "1.0.0" })]))).toEqual(["invalid_requirement"]);
    expect(codes(gate([rec("a")], [null, "x", { dependency_id: "a" }]))).toEqual(["invalid_requirement"]);
    expect(gate([rec("a")], [null]).phase_allowed).toBe(false);
  });

  it("verifiseringen kan ha en maks alder (valgfri policy): eldre enn grensen er utloept", () => {
    const rec10 = rec("a");
    expect(gate([rec10], [req("a")], { max_verification_age_days: 30 }).phase_allowed).toBe(true);
    expect(gate([rec10], [req("a")], { max_verification_age_days: 10 }).phase_allowed).toBe(true);
    expect(codes(gate([rec10], [req("a")], { max_verification_age_days: 9 }))).toEqual(["verification_expired"]);
    expect(gate([rec10], [req("a")]).phase_allowed).toBe(true);
  });
});

describe("K17: ugyldige og tvetydige poster", () => {
  it("en ugyldig post for den paakrevde avhengigheten gir BAADE invalid_record og missing_dependency (den er ikke registrert)", () => {
    const d = gate([{ ...rec("a"), contract_version: "bad" }], [req("a")]);
    expect(codes(d)).toEqual(["invalid_record", "missing_dependency"]);
  });

  it("en ugyldig post for en ANNEN avhengighet blokkerer fortsatt (registeret er ikke tillitsverdig), men skjuler ikke gyldige", () => {
    const d = gate([rec("a"), { dependency_id: "b", nonsense: true }, "garbage"], [req("a")]);
    expect(d.phase_allowed).toBe(false);
    expect(d.blockers.map((b) => [b.dependency_id, b.code]).sort()).toEqual([["#2", "invalid_record"], ["b", "invalid_record"]]);
  });

  it("to poster for samme avhengighet er tvetydig (vi velger aldri mellom dem), ogsaa om de er like", () => {
    expect(codes(gate([rec("a"), rec("a")], [req("a")]))).toEqual(["duplicate_record"]);
    expect(codes(gate([rec("a"), rec("a", { contract_version: "9.9.9" })], [req("a")]))).toEqual(["duplicate_record"]);
  });
});

describe("K17: transitiv blokkering (avhengigheten er ikke bedre enn det den selv hviler paa)", () => {
  it("oppstroems ikke verifisert / manglende / endret blokkerer den som hviler paa den", () => {
    const upstreamUnverified = gate([rec("a", { depends_on: ["b"] }), rec("b", { verified_at: null, verified_contract_version: null })], [req("a")]);
    expect(upstreamUnverified.blockers).toEqual([
      { dependency_id: "a", code: "upstream_blocked", detail: "via:b" },
      { dependency_id: "b", code: "unverified", detail: "never_verified" }
    ]);
    const upstreamMissing = gate([rec("a", { depends_on: ["ghost"] })], [req("a")]);
    expect(upstreamMissing.blockers).toEqual([
      { dependency_id: "a", code: "upstream_blocked", detail: "via:ghost" },
      { dependency_id: "ghost", code: "missing_dependency", detail: "required_by:a" }
    ]);
    const upstreamChanged = gate([rec("a", { depends_on: ["b"] }), rec("b", { changed_at: iso(NOW.getTime() - day) })], [req("a")]);
    expect(codes(upstreamChanged)).toEqual(["changed_after_verification", "upstream_blocked"]);
    expect(gate([rec("a", { depends_on: ["b"] }), rec("b")], [req("a")]).phase_allowed).toBe(true);
  });

  it("en kjede paa tre ledd blokkeres av det dypeste leddet; en syklus avvises", () => {
    const chain = [rec("a", { depends_on: ["b"] }), rec("b", { depends_on: ["c"] }), rec("c", { evidence_ref: null })];
    expect(gate(chain, [req("a")]).phase_allowed).toBe(false);
    expect(gate(chain.slice(0, 2).concat(rec("c")), [req("a")]).phase_allowed).toBe(true);
    const deep = gate(chain, [req("a")]);
    expect(deep.blockers).toEqual([
      { dependency_id: "a", code: "upstream_blocked", detail: "via:b" },
      { dependency_id: "b", code: "upstream_blocked", detail: "via:c" },
      { dependency_id: "c", code: "evidence_missing", detail: "no_evidence_ref" }
    ]);
    const cycle = gate([rec("a", { depends_on: ["b"] }), rec("b", { depends_on: ["a"] })], [req("a")]);
    expect(cycle.phase_allowed).toBe(false);
    expect(cycle.blockers.some((b) => b.code === "dependency_cycle" && b.detail === "a->b->a")).toBe(true);
  });

  it("en ENDRING oppstroems er en endret avhengighet for fasen: re-estimering kreves (rotaarsaken synlig med egen id)", () => {
    const d = gate([rec("a", { depends_on: ["b"] }), rec("b", { contract_version: "2.0.0" })], [req("a")]);
    expect(d.phase_allowed).toBe(false);
    expect(d.reestimation_required).toBe(true);
    expect(d.blockers.find((b) => b.code === "changed_after_verification")?.dependency_id).toBe("b");
  });
});

describe("K17: reservelosninger, determinisme og renhet", () => {
  it("hver blokkert paakrevd avhengighet faar sin reservelosning (sortert paa id); ikke-blokkerte listes ikke", () => {
    const d = gate([rec("ok"), rec("bad-b", { evidence_ref: null })], [req("ok"), req("bad-b", { fallback: "manual_lookup_outside_tool_context" }), req("bad-a", { fallback: "manual_curated_only" })]);
    expect(d.fallbacks).toEqual([{ dependency_id: "bad-a", fallback: "manual_curated_only" }, { dependency_id: "bad-b", fallback: "manual_lookup_outside_tool_context" }]);
    for (const f of d.fallbacks) expect(FALLBACK_MODES as readonly string[]).toContain(f.fallback as FallbackMode);
  });

  it("utdata er sortert og uten duplikater; samme avhengighet krevd to ganger gir ikke dobbelte blokkeringer", () => {
    const d = gate([], [req("z"), req("a"), req("a")]);
    expect(d.blockers.map((b) => b.dependency_id)).toEqual(["a", "z"]);
    expect(d.fallbacks.map((f) => f.dependency_id)).toEqual(["a", "z"]);
  });

  it("er ren: input muteres ikke og samme input gir samme beslutning", () => {
    const contracts = Object.freeze([Object.freeze(rec("a", { contract_version: "1.3.0" }))]);
    const required = Object.freeze([Object.freeze(req("a"))]);
    expect(JSON.stringify(gate(contracts as unknown[], required as unknown[]))).toBe(JSON.stringify(gate(contracts as unknown[], required as unknown[])));
  });
});

describe("K17: egenskapstest mot en uavhengig referanse (fast seed)", () => {
  /** Uavhengig, enkel tolkning av kontrakten. */
  function referenceOk(id: string, registry: Raw[], now: number, range: { min: string; max: string | null } | null, trail: string[] = []): boolean {
    if (trail.includes(id)) return false;
    const matches = registry.filter((r) => r["dependency_id"] === id);
    if (matches.length !== 1) return false;
    const r = matches[0]!;
    if (r["verified_at"] === null || r["verified_contract_version"] === null || r["evidence_ref"] === null) return false;
    const verified = Date.parse(r["verified_at"] as string);
    if (verified > now) return false;
    if (r["contract_version"] !== r["verified_contract_version"]) return false;
    if (r["changed_at"] !== null && Date.parse(r["changed_at"] as string) > verified) return false;
    if (range !== null) {
      const v = (r["verified_contract_version"] as string).split(".").map(Number) as [number, number, number];
      const lo = range.min.split(".").map(Number) as [number, number, number];
      const cmp = (a: number[], b: number[]): number => (a[0]! - b[0]! !== 0 ? a[0]! - b[0]! : a[1]! - b[1]! !== 0 ? a[1]! - b[1]! : a[2]! - b[2]!);
      if (cmp(v, lo) < 0) return false;
      if (range.max !== null && cmp(v, range.max.split(".").map(Number)) > 0) return false;
    }
    return (r["depends_on"] as string[]).every((u) => referenceOk(u, registry, now, null, [...trail, id]));
  }

  it("400 tilfeldige registre og krav: fasen er tillatt NOEYAKTIG naar alle krav er et verifisert, uendret, uten oppstroems-problemer", () => {
    const rand = prng(20261201);
    const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;
    const ids = ["a", "b", "c", "d", "e"];
    let allowed = 0;
    let blocked = 0;
    for (let n = 0; n < 400; n++) {
      const registry: Raw[] = [];
      for (const id of ids) {
        if (rand() < 0.1) continue;
        const verifiedVersion = pick(["1.0.0", "1.2.0", "2.0.0"]);
        const never = rand() < 0.1;
        registry.push({
          dependency_id: id,
          contract_version: rand() < 0.1 ? "9.0.0" : verifiedVersion,
          verified_contract_version: never ? null : verifiedVersion,
          verified_at: never ? null : iso(NOW.getTime() + pick([-30, -10, -1, 1]) * day),
          evidence_ref: rand() < 0.1 ? null : `docs/evidence/${id}.md`,
          changed_at: rand() < 0.15 ? iso(NOW.getTime() + pick([-40, -20, -5]) * day) : null,
          depends_on: ids.filter((u) => u !== id && rand() < 0.2)
        });
        if (rand() < 0.04) registry.push({ ...registry[registry.length - 1]! });
      }
      const wanted = ids.filter(() => rand() < 0.5);
      const required = wanted.map((id) => req(id, { min_version: pick(["1.0.0", "1.2.0"]), max_version: pick([null, "1.9.9", "2.0.0"]) }));
      const d = gate(registry, required);
      const expected = required.every((r) => referenceOk(r["dependency_id"] as string, registry, NOW.getTime(), { min: r["min_version"] as string, max: r["max_version"] as string | null }));
      expect(d.phase_allowed, `n=${n}`).toBe(expected);
      if (d.phase_allowed) {
        allowed += 1;
        expect(d.blockers).toEqual([]);
        expect(d.fallbacks).toEqual([]);
      } else {
        blocked += 1;
        expect(d.blockers.length).toBeGreaterThan(0);
      }
    }
    expect(allowed).toBeGreaterThan(20);
    expect(blocked).toBeGreaterThan(100);
  });
});
