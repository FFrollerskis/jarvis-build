import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { FreshnessSnapshot } from "../src/freshness.ts";
import { REJECTION_PRIORITY, jurisdictionCovers, routeExperts, type CatalogEntry, type RejectionCode, type RouteContext, type RouteDecision, type RouteTask, type RouterCaller } from "../src/router.ts";
import { PACK_SCOPES, fitsCeiling, type PackScope, type ScopeCeiling } from "../src/scope.ts";
import { NOW, prng } from "./fixtures.ts";

const day = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();
const vid = (label: string): string => `exv1_${createHash("sha256").update(`router:${label}`).digest("hex")}`;

const GLOBAL = { kind: "global", owner_ref: null, company_ref: null, access_ref: null } as const;
const scopeOf = (kind: PackScope, caller: RouterCaller = CALLER): CatalogEntry["scope"] => {
  switch (kind) {
    case "global":
      return GLOBAL;
    case "empire":
      return { kind, owner_ref: caller.empire_ref, company_ref: null, access_ref: null };
    case "company":
      return { kind, owner_ref: caller.company_ref, company_ref: caller.company_ref, access_ref: null };
    case "business_unit":
      return { kind, owner_ref: caller.bu_refs[0] ?? "bu:none", company_ref: caller.company_ref, access_ref: null };
    case "restricted":
      return { kind, owner_ref: caller.company_ref, company_ref: caller.company_ref, access_ref: caller.restricted_access_refs[0] ?? "roleset:none" };
    case "private":
      return { kind, owner_ref: caller.user_ref, company_ref: null, access_ref: null };
  }
};

const CALLER: RouterCaller = { user_ref: "user:u1", company_ref: "company:alpha", empire_ref: "empire:omega", bu_refs: ["bu:x"], restricted_access_refs: ["roleset:r1"], step_up_satisfied: false };
const fresh = (over: Partial<FreshnessSnapshot> = {}): FreshnessSnapshot => ({ recalled: false, last_verified_at: iso(NOW.getTime() - 10 * day), window_days: 90, monitor_failed: false, source_changed_since_verified: false, ...over });

function entry(over: Partial<CatalogEntry> & { expert_id?: string } = {}): CatalogEntry {
  const expert_id = over.expert_id ?? "pricing-pack";
  return {
    expert_id,
    version_id: over.version_id ?? vid(`${expert_id}:${over.published_at ?? "v1"}`),
    domain: "pricing",
    jurisdictions: ["GLOBAL"],
    risk_class: "low",
    scope: GLOBAL,
    published: true,
    published_at: "2026-11-01T00:00:00.000Z",
    rights_ceiling: "global",
    rights_valid_until: null,
    freshness: fresh(),
    ...over
  };
}

const task = (over: Partial<RouteTask> = {}): RouteTask => ({ task_id: "t-1", domains: ["pricing"], jurisdictions: [], risk_class: "low", ...over });
const ctx = (over: Partial<RouteContext> = {}): RouteContext => ({ now: NOW, caller: CALLER, output_scope: "company", ...over });
const selectedIds = (d: RouteDecision): string[] => d.selected.map((s) => s.expert_id);
const codesOf = (d: RouteDecision, id: string): RejectionCode[] => d.rejected.find((r) => r.expert_id === id)?.codes ?? [];

describe("K11: grunnvalg og forklarbarhet", () => {
  it("velger paakrevde domener i oppgavens prioriterte rekkefoelge, og avviser resten med domain_mismatch", () => {
    const catalog = [entry({ expert_id: "psych", domain: "sales_psychology" }), entry({ expert_id: "pricing-pack" }), entry({ expert_id: "tax", domain: "tax" })];
    const d = routeExperts(task({ domains: ["pricing", "sales_psychology"] }), catalog, ctx());
    expect(selectedIds(d)).toEqual(["pricing-pack", "psych"]);
    expect(d.selected.map((s) => s.rank)).toEqual([0, 1]);
    expect(codesOf(d, "tax")).toEqual(["domain_mismatch"]);
    expect(d.refusal).toBeNull();
    expect(d.uncovered_domains).toEqual([]);
  });

  it("hvert katalogelement er enten valgt eller avvist med minst en aarsak (aldri stille), og avvisninger er sortert paa prioritet", () => {
    const catalog = [
      entry({ expert_id: "a" }),
      entry({ expert_id: "b", published: false, freshness: fresh({ recalled: true }) }),
      entry({ expert_id: "c", domain: "other" }),
      entry({ expert_id: "d", scope: scopeOf("company", { ...CALLER, company_ref: "company:beta" }) })
    ];
    const d = routeExperts(task(), catalog, ctx());
    const all = [...d.selected.map((s) => s.expert_id), ...d.rejected.map((r) => r.expert_id)].sort();
    expect(all).toEqual(["a", "b", "c", "d"]);
    for (const r of d.rejected) {
      expect(r.codes.length, r.expert_id).toBeGreaterThan(0);
      expect(r.primary).toBe(r.codes[0]);
      const idx = r.codes.map((c) => REJECTION_PRIORITY.indexOf(c));
      expect([...idx].sort((x, y) => x - y)).toEqual(idx);
    }
    expect(codesOf(d, "b")).toEqual(["recalled", "not_published"]);
    expect(codesOf(d, "d")).toEqual(["scope_not_entitled"]);
  });

  it("resultatet har INGEN verktoey-, budsjett-, legitimasjons- eller tilgangsfelt (ruting gir aldri en rettighet)", () => {
    const d = routeExperts(task(), [entry()], ctx());
    expect(Object.keys(d).sort()).toEqual(["refusal", "rejected", "selected", "task_id", "uncovered_domains", "uncovered_jurisdictions"]);
    expect(Object.keys(d.selected[0]!).sort()).toEqual(["domain", "expert_id", "freshness", "rank", "risk_class", "scope_kind", "version_id", "visible_warnings"]);
    for (const key of [...Object.keys(d), ...Object.keys(d.selected[0]!)]) expect(key).not.toMatch(/tool|budget|credential|permission|grant|allow|secret|token/i);
  });

  it("er ren: samme input gir identisk utdata, og input muteres ikke", () => {
    const catalog = Object.freeze([Object.freeze(entry({ expert_id: "a" })), Object.freeze(entry({ expert_id: "b", domain: "other" }))]);
    const t = Object.freeze(task());
    const c = Object.freeze(ctx());
    expect(JSON.stringify(routeExperts(t, catalog, c))).toBe(JSON.stringify(routeExperts(t, catalog, c)));
  });

  it("deterministisk uavhengig av katalogrekkefoelge (100 tilfeldige omstokkinger, fast seed)", () => {
    const catalog = [
      entry({ expert_id: "a", scope: scopeOf("company") }),
      entry({ expert_id: "b" }),
      entry({ expert_id: "c", published_at: "2026-10-01T00:00:00.000Z", freshness: fresh({ last_verified_at: iso(NOW.getTime() - 200 * day) }) }),
      entry({ expert_id: "d", domain: "other" }),
      entry({ expert_id: "e", scope: scopeOf("private") }),
      entry({ expert_id: "f", published: false })
    ];
    const baseline = JSON.stringify(routeExperts(task(), catalog, ctx()));
    const rand = prng(99);
    for (let i = 0; i < 100; i++) {
      const shuffled = [...catalog].sort(() => rand() - 0.5);
      expect(JSON.stringify(routeExperts(task(), shuffled, ctx()))).toBe(baseline);
    }
  });
});

describe("K11/X33: NEKTER recalled, rettighets-inkompatible og hoeyrisiko som er stale/unknown", () => {
  it("recalled versjon rutes aldri, for noen risiko, og aarsaken er `recalled`", () => {
    for (const risk of ["low", "medium", "high"] as const) {
      const d = routeExperts(task({ risk_class: risk, jurisdictions: ["NO"] }), [entry({ risk_class: risk, jurisdictions: ["NO"], freshness: fresh({ recalled: true }) })], ctx());
      expect(d.selected, risk).toEqual([]);
      expect(d.rejected[0]!.primary, risk).toBe("recalled");
    }
  });

  it("rettighets-inkompatibel: rettighetene daekker ikke scopet svaret vises i, og utloept lisens", () => {
    const company = entry({ expert_id: "lic", rights_ceiling: "company" });
    expect(selectedIds(routeExperts(task(), [company], ctx({ output_scope: "company" })))).toEqual(["lic"]);
    expect(selectedIds(routeExperts(task(), [company], ctx({ output_scope: "business_unit" })))).toEqual(["lic"]);
    for (const out of ["empire", "global"] as const) expect(codesOf(routeExperts(task(), [company], ctx({ output_scope: out })), "lic"), out).toEqual(["rights_incompatible"]);
    expect(codesOf(routeExperts(task(), [entry({ expert_id: "none", rights_ceiling: "none" })], ctx({ output_scope: "private" })), "none")).toEqual(["rights_incompatible"]);
    const expired = (until: string | null) => routeExperts(task(), [entry({ expert_id: "x", rights_valid_until: until })], ctx());
    expect(codesOf(expired(iso(NOW.getTime() - 1)), "x")).toEqual(["rights_expired"]);
    expect(codesOf(expired(iso(NOW.getTime())), "x")).toEqual(["rights_expired"]);
    expect(codesOf(expired("garbage"), "x")).toEqual(["rights_expired"]);
    expect(selectedIds(expired(iso(NOW.getTime() + 1)))).toEqual(["x"]);
    expect(selectedIds(expired(null))).toEqual(["x"]);
  });

  it("hoeyrisiko stale/unknown/monitor_failed avvises (freshness_blocked), for BAADE hoeyrisiko-oppgave og hoeyrisiko-pakke", () => {
    const bad: Array<[string, Partial<FreshnessSnapshot>]> = [
      ["stale", { last_verified_at: iso(NOW.getTime() - 400 * day) }],
      ["unknown", { last_verified_at: null }],
      ["monitor_failed", { monitor_failed: true }]
    ];
    for (const [name, snapshot] of bad) {
      const highTask = routeExperts(task({ risk_class: "high", jurisdictions: ["NO"] }), [entry({ risk_class: "high", jurisdictions: ["NO"], freshness: fresh(snapshot) })], ctx());
      expect(codesOf(highTask, "pricing-pack"), name).toEqual(["freshness_blocked"]);
      // Hoeyrisiko-PAKKE paa et lavrisiko-spoersmaal: ogsaa blokkert (en hoeyrisiko-pakke bruker aldri svekket freshness).
      const highPack = routeExperts(task({ risk_class: "low" }), [entry({ risk_class: "high", freshness: fresh(snapshot) })], ctx());
      expect(codesOf(highPack, "pricing-pack"), name).toEqual(["freshness_blocked"]);
    }
  });

  it("lavere risiko fortsetter med SYNLIG degradert konfidens og dato (stale/unknown/monitor_failed)", () => {
    const cases: Array<[string, Partial<FreshnessSnapshot>, number]> = [
      ["stale", { last_verified_at: iso(NOW.getTime() - 400 * day) }, 0.75],
      ["unknown", { last_verified_at: null }, 0.5],
      ["monitor_failed", { monitor_failed: true }, 0.5]
    ];
    for (const risk of ["low", "medium"] as const) {
      for (const [state, snapshot, multiplier] of cases) {
        const d = routeExperts(task({ risk_class: risk }), [entry({ risk_class: risk, freshness: fresh(snapshot) })], ctx());
        expect(selectedIds(d), `${state}/${risk}`).toEqual(["pricing-pack"]);
        const s = d.selected[0]!;
        expect(s.visible_warnings, `${state}/${risk}`).toEqual([state]);
        expect(s.freshness.state).toBe(state);
        expect(s.freshness.policy.confidence_multiplier).toBe(multiplier);
        expect(s.freshness.policy.degraded).toBe(true);
      }
    }
  });

  it("hoeyrisiko med fersk freshness og riktig jurisdiksjon rutes uten advarsel", () => {
    const d = routeExperts(task({ risk_class: "high", jurisdictions: ["NO"] }), [entry({ risk_class: "high", jurisdictions: ["NO"] })], ctx());
    expect(selectedIds(d)).toEqual(["pricing-pack"]);
    expect(d.selected[0]!.visible_warnings).toEqual([]);
    expect(d.selected[0]!.freshness.policy).toMatchObject({ not_blocked: true, degraded: false, confidence_multiplier: 1 });
  });

  it("ikke-publisert versjon rutes aldri", () => {
    expect(codesOf(routeExperts(task(), [entry({ published: false })], ctx()), "pricing-pack")).toEqual(["not_published"]);
  });
});

describe("K11: jurisdiksjon og risiko", () => {
  it("jurisdictionCovers: lik, overordnet region, og GLOBAL kun som fallback", () => {
    expect(jurisdictionCovers(["NO"], "NO", false)).toBe(true);
    expect(jurisdictionCovers(["US"], "US-CA", false)).toBe(true);
    expect(jurisdictionCovers(["US-CA"], "US", false)).toBe(false);
    expect(jurisdictionCovers(["US-CA"], "US-NY", false)).toBe(false);
    expect(jurisdictionCovers(["EU"], "NO", false)).toBe(false);
    expect(jurisdictionCovers(["GLOBAL"], "NO", false)).toBe(false);
    expect(jurisdictionCovers(["GLOBAL"], "NO", true)).toBe(true);
    expect(jurisdictionCovers(["NO", "SE"], "SE", false)).toBe(true);
    expect(jurisdictionCovers([], "NO", true)).toBe(false);
    expect(jurisdictionCovers(["US"], "USA", false)).toBe(false);
  });

  it("lav/middels risiko: GLOBAL-pakke er en gyldig fallback; feil jurisdiksjon avvises", () => {
    const catalog = [entry({ expert_id: "g" }), entry({ expert_id: "no", jurisdictions: ["NO"] }), entry({ expert_id: "us", jurisdictions: ["US"] })];
    const d = routeExperts(task({ jurisdictions: ["NO"] }), catalog, ctx());
    expect(selectedIds(d)).toEqual(["g", "no"]);
    expect(codesOf(d, "us")).toEqual(["jurisdiction_mismatch"]);
    expect(d.uncovered_jurisdictions).toEqual([]);
  });

  it("hoeyrisiko krever EKSPLISITT jurisdiksjonsdekning (GLOBAL er ikke nok), og mangler oppgaven jurisdiksjon er hele oppgaven avvist", () => {
    const catalog = [entry({ expert_id: "g", risk_class: "high" }), entry({ expert_id: "no", risk_class: "high", jurisdictions: ["NO"] })];
    const d = routeExperts(task({ risk_class: "high", jurisdictions: ["NO"] }), catalog, ctx());
    expect(selectedIds(d)).toEqual(["no"]);
    expect(codesOf(d, "g")).toEqual(["jurisdiction_mismatch"]);
    const none = routeExperts(task({ risk_class: "high", jurisdictions: [] }), catalog, ctx());
    expect(none.refusal).toBe("high_risk_requires_jurisdiction");
    expect(none.selected).toEqual([]);
    expect(none.rejected.every((r) => r.primary === "task_refused")).toBe(true);
    expect(none.rejected).toHaveLength(2);
  });

  it("oppgave uten domener er avvist (`no_domains`)", () => {
    const d = routeExperts(task({ domains: [] }), [entry()], ctx());
    expect(d.refusal).toBe("no_domains");
    expect(d.selected).toEqual([]);
  });

  it("gap-rapportering: domener og jurisdiksjoner ingen valgt pakke dekker", () => {
    const d = routeExperts(task({ domains: ["pricing", "tax"], jurisdictions: ["NO", "US"], risk_class: "medium" }), [entry({ jurisdictions: ["NO"], risk_class: "medium" })], ctx());
    expect(d.uncovered_domains).toEqual(["tax"]);
    expect(d.uncovered_jurisdictions).toEqual(["US"]);
  });

  it("en pakke evaluert paa lavere risiko enn oppgaven kan ikke tjene den (risk_below_task); hoeyere er greit", () => {
    expect(codesOf(routeExperts(task({ risk_class: "medium" }), [entry({ risk_class: "low" })], ctx()), "pricing-pack")).toEqual(["risk_below_task"]);
    expect(codesOf(routeExperts(task({ risk_class: "high", jurisdictions: ["NO"] }), [entry({ risk_class: "medium", jurisdictions: ["NO"] })], ctx()), "pricing-pack")).toEqual(["risk_below_task"]);
    expect(selectedIds(routeExperts(task({ risk_class: "low" }), [entry({ risk_class: "high" })], ctx()))).toEqual(["pricing-pack"]);
    expect(selectedIds(routeExperts(task({ risk_class: "medium" }), [entry({ risk_class: "high" })], ctx()))).toEqual(["pricing-pack"]);
  });
});

describe("K11: scope og organisasjonsisolasjon (ruting loesner aldri scope)", () => {
  const route = (scope: CatalogEntry["scope"], caller: RouterCaller = CALLER): RouteDecision => routeExperts(task(), [entry({ expert_id: "p", scope })], ctx({ caller }));

  it("hver scope-type: medlem rutes, ikke-medlem avvises med scope_not_entitled", () => {
    for (const kind of PACK_SCOPES) {
      if (kind === "restricted") continue;
      expect(selectedIds(route(scopeOf(kind))), `${kind} medlem`).toEqual(["p"]);
    }
    expect(codesOf(route(scopeOf("empire", { ...CALLER, empire_ref: "empire:other" })), "p")).toEqual(["scope_not_entitled"]);
    expect(codesOf(route(scopeOf("company", { ...CALLER, company_ref: "company:beta" })), "p")).toEqual(["scope_not_entitled"]);
    expect(codesOf(route(scopeOf("business_unit", { ...CALLER, bu_refs: ["bu:y"] })), "p")).toEqual(["scope_not_entitled"]);
    expect(codesOf(route(scopeOf("private", { ...CALLER, user_ref: "user:u2" })), "p")).toEqual(["scope_not_entitled"]);
  });

  it("selskap A sin pakke rutes ALDRI i selskap B sin oppgave, selv om brukeren er medlem begge steder (org-isolasjon)", () => {
    const aPack = scopeOf("company", { ...CALLER, company_ref: "company:alpha" });
    expect(selectedIds(route(aPack, { ...CALLER, company_ref: "company:alpha" }))).toEqual(["p"]);
    expect(codesOf(route(aPack, { ...CALLER, company_ref: "company:beta" }), "p")).toEqual(["scope_not_entitled"]);
    // BU-pakke fra et annet selskap med samme BU-id:
    const buPack = { kind: "business_unit", owner_ref: "bu:x", company_ref: "company:alpha", access_ref: null } as const;
    expect(codesOf(route(buPack, { ...CALLER, company_ref: "company:beta" }), "p")).toEqual(["scope_not_entitled"]);
  });

  it("restricted: medlem uten step-up faar step_up_required, med step-up rutes, feil rollesett er ALLTID scope_not_entitled", () => {
    const restricted = scopeOf("restricted");
    expect(codesOf(route(restricted), "p")).toEqual(["step_up_required"]);
    expect(selectedIds(route(restricted, { ...CALLER, step_up_satisfied: true }))).toEqual(["p"]);
    expect(codesOf(route(restricted, { ...CALLER, step_up_satisfied: true, restricted_access_refs: ["roleset:other"] }), "p")).toEqual(["scope_not_entitled"]);
    expect(codesOf(route(restricted, { ...CALLER, restricted_access_refs: [] }), "p")).toEqual(["scope_not_entitled"]);
  });

  it("uautentisert kaller (user_ref null) faar ingenting - heller ikke Global", () => {
    const d = routeExperts(task(), [entry({ expert_id: "g" }), entry({ expert_id: "pr", scope: scopeOf("private") })], ctx({ caller: { ...CALLER, user_ref: null } }));
    expect(d.selected).toEqual([]);
    expect(codesOf(d, "g")).toEqual(["scope_not_entitled"]);
    expect(codesOf(d, "pr")).toEqual(["scope_not_entitled"]);
  });

  it("smalest scope foerst naar flere pakker i samme domene velges (privat foer selskap foer global)", () => {
    const catalog = [entry({ expert_id: "g" }), entry({ expert_id: "c", scope: scopeOf("company") }), entry({ expert_id: "p", scope: scopeOf("private") }), entry({ expert_id: "e", scope: scopeOf("empire") })];
    expect(selectedIds(routeExperts(task(), catalog, ctx()))).toEqual(["p", "c", "e", "g"]);
  });
});

describe("K11: versjoner, rekkefoelge og kapasitet", () => {
  it("nyeste egnede versjon per ekspert; eldre er superseded_version", () => {
    const v1 = entry({ expert_id: "x", published_at: "2026-09-01T00:00:00.000Z" });
    const v2 = entry({ expert_id: "x", published_at: "2026-10-01T00:00:00.000Z" });
    const d = routeExperts(task(), [v1, v2], ctx());
    expect(d.selected.map((s) => s.version_id)).toEqual([v2.version_id]);
    expect(d.rejected).toEqual([{ expert_id: "x", version_id: v1.version_id, codes: ["superseded_version"], primary: "superseded_version" }]);
  });

  it("er den NYESTE versjonen recalled, velges en eldre egnet versjon (recall av en versjon er ikke recall av ekspertens historikk), og den recallede avvises", () => {
    const v1 = entry({ expert_id: "x", published_at: "2026-09-01T00:00:00.000Z" });
    const v2 = entry({ expert_id: "x", published_at: "2026-10-01T00:00:00.000Z", freshness: fresh({ recalled: true }) });
    const d = routeExperts(task(), [v1, v2], ctx());
    expect(d.selected.map((s) => s.version_id)).toEqual([v1.version_id]);
    expect(d.rejected.map((r) => [r.version_id, r.primary])).toEqual([[v2.version_id, "recalled"]]);
  });

  it("max_packs begrenser (over_limit paa resten), og 0 gir ingen valgte", () => {
    const catalog = ["a", "b", "c", "d"].map((id) => entry({ expert_id: id }));
    const d = routeExperts(task(), catalog, ctx({ max_packs: 2 }));
    expect(selectedIds(d)).toEqual(["a", "b"]);
    expect(d.rejected.map((r) => [r.expert_id, r.primary])).toEqual([["c", "over_limit"], ["d", "over_limit"]]);
    expect(routeExperts(task(), catalog, ctx({ max_packs: 0 })).selected).toEqual([]);
    expect(routeExperts(task(), catalog, ctx({ max_packs: -3 })).selected).toEqual([]);
    expect(routeExperts(task(), catalog, ctx()).selected).toHaveLength(4);
  });

  it("fersk foer degradert i samme domene og scope", () => {
    const catalog = [entry({ expert_id: "old", freshness: fresh({ last_verified_at: iso(NOW.getTime() - 200 * day) }) }), entry({ expert_id: "new" })];
    expect(selectedIds(routeExperts(task(), catalog, ctx()))).toEqual(["new", "old"]);
  });
});

/** Uavhengig referanseimplementasjon av egnethet (en egen, enkel tolkning av reglene - ikke ruterens kode). */
function referenceEligible(t: RouteTask, e: CatalogEntry, c: RouteContext): boolean {
  if (!e.published || e.freshness.recalled) return false;
  if (!t.domains.includes(e.domain)) return false;
  if (t.risk_class === "high" && t.jurisdictions.length === 0) return false;
  if (t.jurisdictions.length > 0) {
    const covers = t.jurisdictions.some((j) => e.jurisdictions.some((p) => p === j || j.startsWith(`${p}-`) || (t.risk_class !== "high" && p === "GLOBAL")));
    if (!covers) return false;
  }
  const rank = { low: 0, medium: 1, high: 2 } as const;
  if (rank[e.risk_class] < rank[t.risk_class]) return false;
  const s = e.scope;
  const cal = c.caller;
  const member =
    s.kind === "global"
      ? cal.user_ref !== null
      : s.kind === "empire"
        ? s.owner_ref === cal.empire_ref && s.owner_ref !== null
        : s.kind === "company"
          ? s.owner_ref === cal.company_ref && s.owner_ref !== null
          : s.kind === "business_unit"
            ? s.company_ref === cal.company_ref && s.company_ref !== null && cal.bu_refs.includes(s.owner_ref ?? "?")
            : s.kind === "restricted"
              ? s.company_ref === cal.company_ref && s.company_ref !== null && cal.restricted_access_refs.includes(s.access_ref ?? "?") && cal.step_up_satisfied
              : s.owner_ref === cal.user_ref && s.owner_ref !== null;
  if (!member) return false;
  if (e.rights_valid_until !== null && !(Date.parse(e.rights_valid_until) > c.now.getTime())) return false;
  if (!fitsCeiling(c.output_scope, e.rights_ceiling)) return false;
  // Freshness: hoeyrisiko (oppgave ELLER pakke) krever fersk; ellers er alt unntatt recalled tillatt.
  const effectiveRisk = rank[t.risk_class] >= rank[e.risk_class] ? t.risk_class : e.risk_class;
  const verified = e.freshness.last_verified_at === null ? null : Date.parse(e.freshness.last_verified_at);
  const isFresh = !e.freshness.monitor_failed && verified !== null && !Number.isNaN(verified) && verified <= c.now.getTime() && !e.freshness.source_changed_since_verified && c.now.getTime() - verified <= e.freshness.window_days * day;
  if (effectiveRisk === "high" && !isFresh) return false;
  return true;
}

describe("K11: egenskapstest mot en uavhengig referanse (fast seed) - ruteren velger NOEYAKTIG de egnede, og aldri loesner noe", () => {
  it("300 tilfeldige kataloger, oppgaver og kallere", () => {
    const rand = prng(20261201);
    const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;
    let totalSelected = 0;
    let totalRejected = 0;
    for (let n = 0; n < 300; n++) {
      const caller: RouterCaller = {
        user_ref: rand() < 0.9 ? "user:u1" : null,
        company_ref: pick(["company:alpha", "company:beta"]),
        empire_ref: pick(["empire:omega", "empire:other"]),
        bu_refs: rand() < 0.5 ? ["bu:x"] : [],
        restricted_access_refs: rand() < 0.5 ? ["roleset:r1"] : [],
        step_up_satisfied: rand() < 0.5
      };
      // Vektet slik at baade «egnet» og «ikke egnet» forekommer i stort antall.
      const t: RouteTask = { task_id: `t-${n}`, domains: rand() < 0.5 ? ["pricing"] : ["pricing", "tax"], jurisdictions: pick([[], [], ["NO"], ["US-CA"], ["NO", "US"]]), risk_class: pick(["low", "low", "medium", "high"] as const) };
      const c: RouteContext = { now: NOW, caller, output_scope: pick<PackScope>(["company", "business_unit", "private", "company", "global", "empire"]), max_packs: 50 };
      const scopes: PackScope[] = ["global", "global", "empire", "company", "company", "business_unit", "restricted", "private"];
      const catalog: CatalogEntry[] = [];
      for (let i = 0; i < 8; i++) {
        const kind = pick(scopes);
        const other = rand() < 0.15;
        const scope = scopeOf(kind, other ? { ...caller, company_ref: "company:zzz", empire_ref: "empire:zzz", bu_refs: ["bu:zzz"], restricted_access_refs: ["roleset:zzz"], user_ref: "user:zzz" } : caller);
        catalog.push(
          entry({
            expert_id: `e${i}`,
            domain: pick(["pricing", "tax", "pricing"]),
            jurisdictions: pick([["GLOBAL"], ["NO"], ["US"], ["EU"], ["NO", "US"], ["GLOBAL"]]),
            risk_class: pick(["low", "medium", "high", "high"] as const),
            scope,
            published: rand() < 0.95,
            published_at: iso(NOW.getTime() - Math.floor(rand() * 100) * day),
            rights_ceiling: pick<ScopeCeiling>(["global", "global", "global", "global", "empire", "company", "business_unit", "private", "none"]),
            rights_valid_until: pick([null, null, null, iso(NOW.getTime() + day), iso(NOW.getTime() - day)]),
            freshness: fresh({
              recalled: rand() < 0.05,
              last_verified_at: pick([iso(NOW.getTime() - 5 * day), iso(NOW.getTime() - 5 * day), iso(NOW.getTime() - 400 * day), null]),
              monitor_failed: rand() < 0.05,
              source_changed_since_verified: rand() < 0.05
            })
          })
        );
      }
      const d = routeExperts(t, catalog, c);
      const chosen = new Set(d.selected.map((s) => s.expert_id));
      for (const e of catalog) {
        const should = referenceEligible(t, e, c);
        // Ingen avvisning uten aarsak, og hver egnet pakke (en versjon per ekspert her) er med siden max_packs er hoey.
        if (should) expect(chosen.has(e.expert_id), `n=${n} ${e.expert_id} burde vaert valgt`).toBe(true);
        else expect(chosen.has(e.expert_id), `n=${n} ${e.expert_id} er IKKE egnet men ble valgt`).toBe(false);
        if (!should) expect((d.rejected.find((r) => r.expert_id === e.expert_id)?.codes.length ?? 0), `n=${n} ${e.expert_id} mangler aarsak`).toBeGreaterThan(0);
      }
      totalSelected += d.selected.length;
      totalRejected += d.rejected.length;
    }
    expect(totalSelected).toBeGreaterThan(200);
    expect(totalRejected).toBeGreaterThan(1000);
  });
});
