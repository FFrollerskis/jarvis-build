import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MAX_CACHE_TTL_SECONDS, buildExpertCacheKey, resolveCacheHit, type CacheEntry } from "../src/cache-key.ts";
import { canonicalJson, sha256Hex } from "../src/canonical.ts";
import {
  DependencyContractSchema,
  FALLBACK_MODES,
  PhaseRequirementSchema,
  compareSemver,
  evaluatePhaseGate,
  parseSemver,
  type Blocker,
  type FallbackMode,
  type PhaseGateDecision
} from "../src/dependency-contract.ts";
import { SuiteDefinitionSchema, suiteDigest } from "../src/eval-gate.ts";
import {
  FRESHNESS_EVENTS,
  FRESHNESS_STATES,
  FRESHNESS_TRANSITIONS,
  FreshnessSnapshotSchema,
  MAX_FRESHNESS_WINDOW_DAYS,
  assessFreshness,
  evaluateFreshness,
  freshnessUsePolicy,
  transitionFreshness,
  type FreshnessEvent,
  type FreshnessSnapshot,
  type FreshnessState
} from "../src/freshness.ts";
import { assertFundingMatches, evaluateJobFunding, isValidatedFunding, requireValidatedFunding } from "../src/funding.ts";
import { safeIssueMessage } from "../src/primitives.ts";
import { evaluateRecallClosure, planRecall, CLOSURE_REQUIREMENTS, type RecallPlan, type UsageEvent } from "../src/recall.ts";
import { REJECTION_PRIORITY, routeExperts, type CatalogEntry, type RejectionCode, type RouteContext, type RouteDecision, type RouteTask, type RouterCaller } from "../src/router.ts";
import { NOW, prng } from "./fixtures.ts";

/**
 * Fiks-runde 1 for EX0c: B-M3 (ugyldig input fail-open i ruter/freshness/cache/recall/kontrakt/funding), B-M4 (duplikate katalograder), B-M5 (recall), B-L1..L4, B-L10, samt testhull
 * R22/R24/R25/R26/R29, Q17, C16/E42, U16. Alt er syntetisk (ingen ekte navn/verdier).
 */
const day = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();
const vid = (label: string): string => `exv1_${createHash("sha256").update(`ex0c-fix1:${label}`).digest("hex")}`;
const GLOBAL = { kind: "global", owner_ref: null, company_ref: null, access_ref: null } as const;
const COMPANY = { kind: "company", owner_ref: "company:alpha", company_ref: "company:alpha", access_ref: null } as const;

const BAD_NOWS: Array<[string, unknown]> = [
  ["Invalid Date", new Date(Number.NaN)],
  ["Date(Infinity)", new Date(Number.POSITIVE_INFINITY)],
  ["streng", "2026-11-26T12:00:00.000Z"],
  ["tall", 1_795_000_000_000],
  ["null", null],
  ["undefined", undefined]
];

const fr = (over: Record<string, unknown> = {}): FreshnessSnapshot => ({ recalled: false, last_verified_at: iso(NOW.getTime() - 10 * day), window_days: 90, monitor_failed: false, source_changed_since_verified: false, ...over }) as FreshnessSnapshot;
const CALLER: RouterCaller = { user_ref: "user:u1", company_ref: "company:alpha", empire_ref: "empire:omega", bu_refs: ["bu:x"], restricted_access_refs: ["roleset:r1"], step_up_satisfied: false };
const entry = (over: Record<string, unknown> = {}): CatalogEntry =>
  ({
    expert_id: "pricing-pack",
    version_id: vid("v1"),
    domain: "pricing",
    jurisdictions: ["GLOBAL"],
    risk_class: "low",
    scope: GLOBAL,
    published: true,
    published_at: "2026-11-01T00:00:00.000Z",
    rights_ceiling: "global",
    rights_valid_until: null,
    freshness: fr(),
    ...over
  }) as CatalogEntry;
const task = (over: Record<string, unknown> = {}): RouteTask => ({ task_id: "t-1", domains: ["pricing"], jurisdictions: [], risk_class: "low", ...over }) as RouteTask;
const ctx = (over: Record<string, unknown> = {}): RouteContext => ({ now: NOW, caller: CALLER, output_scope: "company", ...over }) as RouteContext;
const selectedIds = (d: RouteDecision): string[] => d.selected.map((s) => s.expert_id);
const codesOf = (d: RouteDecision, id: string): RejectionCode[] => d.rejected.find((r) => r.expert_id === id)?.codes ?? [];

describe("B-M3 freshness: ugyldig input er aldri fersk/tillatt", () => {
  it("transitionFreshness: ukjent hendelse/tilstand (ogsaa prototypenavn) er en ugyldig overgang, aldri ok med skrapverdi, aldri en vei ut av recalled", () => {
    const junk = ["bogus", "constructor", "__proto__", "toString", "hasOwnProperty", "valueOf", "", " verified", "VERIFIED", undefined, null, 5, {}];
    for (const state of FRESHNESS_STATES) {
      for (const event of junk) {
        const r = transitionFreshness(state, event as never);
        expect(r, `${state} + ${String(event)}`).toEqual({ ok: false, code: "invalid_transition", from: state, event });
      }
    }
    for (const state of junk) {
      for (const event of FRESHNESS_EVENTS) expect(transitionFreshness(state as never, event).ok, `${String(state)} + ${event}`).toBe(false);
    }
    // Den terminale tilstanden: ingenting annet enn en ny recall.
    for (const event of FRESHNESS_EVENTS) expect(transitionFreshness("recalled", event).ok, event).toBe(event === "recall");
  });

  it("freshnessUsePolicy: ukjent tilstand er blokkert (invalid_state), og ukjent risikoklasse behandles som hoeyeste risiko", () => {
    for (const state of ["bogus", "constructor", "__proto__", "", undefined, null, 3]) {
      expect(freshnessUsePolicy(state as never, "low"), String(state)).toEqual({ not_blocked: false, degraded: false, confidence_multiplier: 0, visible_warning: null, incident_signal: false, refresh_candidate: false, block_reason: "invalid_state" });
    }
    for (const risk of ["HIGH", "critical", "", undefined, null, 7, "constructor"]) {
      for (const state of ["stale", "unknown", "monitor_failed"] as const) {
        const p = freshnessUsePolicy(state, risk as never);
        expect(p.not_blocked, `${state}/${String(risk)}`).toBe(false);
        expect(p.block_reason, `${state}/${String(risk)}`).toBe("high_risk_not_fresh");
      }
      expect(freshnessUsePolicy("fresh", risk as never).not_blocked).toBe(true);
    }
    expect(freshnessUsePolicy("stale", "low").not_blocked).toBe(true);
    expect(freshnessUsePolicy("stale", "medium").not_blocked).toBe(true);
    expect(freshnessUsePolicy("stale", "high").not_blocked).toBe(false);
    // B-L7: feltet kan ikke misleses som en tillatelse - det finnes ikke et `allowed` paa freshness-policyen.
    expect("allowed" in freshnessUsePolicy("fresh", "low")).toBe(false);
  });

  it("evaluateFreshness: ugyldig now kaster; ingen verdi av `now` kan gjoere en gammel verifisering fersk", () => {
    for (const [name, bad] of BAD_NOWS) {
      expect(() => evaluateFreshness(fr(), bad as Date), name).toThrow(new RangeError("invalid_now"));
      expect(() => assessFreshness(fr(), bad as Date, "high"), name).toThrow(new RangeError("invalid_now"));
    }
    const old = fr({ last_verified_at: iso(NOW.getTime() - 3650 * day), window_days: 30 });
    expect(evaluateFreshness(old, NOW)).toBe("stale");
  });

  it("evaluateFreshness: snapshot med feil form er `unknown` (aldri fersk, aldri «ikke recalled»); et ugyldig snapshot som selv sier recalled/monitor_failed beholder det", () => {
    const base = fr();
    const missingRecalled = { ...base } as Record<string, unknown>;
    delete missingRecalled["recalled"];
    for (const [name, snap] of [
      ["manglende recalled", missingRecalled],
      // F-B2 (fiks-runde 2): `recalled` som streng/tall/objekt er IKKE lenger `unknown` men `recalled` (se ex0c-fix2.test.ts); `undefined` er fortsatt `unknown`.
      ["recalled undefined", { ...base, recalled: undefined }],
      ["manglende monitor_failed", { ...base, monitor_failed: undefined }],
      ["window_days 0", { ...base, window_days: 0 }],
      ["window_days 0.5", { ...base, window_days: 0.5 }],
      ["window_days negativ", { ...base, window_days: -5 }],
      ["window_days NaN", { ...base, window_days: Number.NaN }],
      ["window_days Infinity", { ...base, window_days: Number.POSITIVE_INFINITY }],
      ["window_days som streng", { ...base, window_days: "90" }],
      ["window_days over taket", { ...base, window_days: MAX_FRESHNESS_WINDOW_DAYS + 1 }],
      ["ukjent noekkel", { ...base, extra: true }],
      ["null", null],
      ["undefined", undefined],
      ["tall", 5],
      ["tom liste", []]
    ] as Array<[string, unknown]>) {
      expect(evaluateFreshness(snap as FreshnessSnapshot, NOW), name).toBe("unknown");
    }
    expect(evaluateFreshness({ ...base, recalled: true, window_days: Number.NaN } as FreshnessSnapshot, NOW)).toBe("recalled");
    expect(evaluateFreshness({ ...base, monitor_failed: true, window_days: 0 } as FreshnessSnapshot, NOW)).toBe("monitor_failed");
    expect(evaluateFreshness({ ...base, recalled: true, monitor_failed: true, extra: 1 } as unknown as FreshnessSnapshot, NOW)).toBe("recalled");
    // Samme fra assess: ingen verifiseringsdato eller alder vises for et ugyldig snapshot.
    expect(assessFreshness({ ...base, window_days: 0 } as FreshnessSnapshot, NOW, "medium")).toMatchObject({ state: "unknown", last_verified_at: null, age_days: null, window_days: 0 });
  });

  it("B-L3: window_days har et oevre tak (3650): 1e300 + ti aar gammel verifisering er IKKE fersk; taket og 1 er gyldige", () => {
    const tenYears = iso(NOW.getTime() - 3650 * day);
    expect(evaluateFreshness(fr({ last_verified_at: tenYears, window_days: 1e300 }), NOW)).toBe("unknown");
    expect(evaluateFreshness(fr({ last_verified_at: tenYears, window_days: MAX_FRESHNESS_WINDOW_DAYS + 1 }), NOW)).toBe("unknown");
    expect(evaluateFreshness(fr({ last_verified_at: tenYears, window_days: MAX_FRESHNESS_WINDOW_DAYS }), NOW)).toBe("fresh");
    expect(evaluateFreshness(fr({ last_verified_at: iso(NOW.getTime() - day), window_days: 1 }), NOW)).toBe("fresh");
    expect(evaluateFreshness(fr({ last_verified_at: iso(NOW.getTime() - day - 1), window_days: 1 }), NOW)).toBe("stale");
    expect(MAX_FRESHNESS_WINDOW_DAYS).toBe(3650);
  });

  it("mutant-triage: skjemaet avgrenser last_verified_at til 64 tegn (64 gyldig, 65 avvist) og window_days til 1..3650 (0, 3651, NaN avvist)", () => {
    const base = { recalled: false, last_verified_at: iso(NOW.getTime() - day), window_days: 30, monitor_failed: false, source_changed_since_verified: false };
    expect(FreshnessSnapshotSchema.safeParse({ ...base, last_verified_at: "x".repeat(64) }).success).toBe(true);
    expect(FreshnessSnapshotSchema.safeParse({ ...base, last_verified_at: "x".repeat(65) }).success).toBe(false);
    expect(FreshnessSnapshotSchema.safeParse({ ...base, last_verified_at: null }).success).toBe(true);
    for (const [days, ok] of [[1, true], [3650, true], [0, false], [0.5, false], [3651, false], [Number.NaN, false], [Number.POSITIVE_INFINITY, false]] as const) {
      expect(FreshnessSnapshotSchema.safeParse({ ...base, window_days: days }).success, String(days)).toBe(ok);
    }
  });
});

describe("B-L10: tilstandstabellen og evaluateFreshness er to modeller som ikke kan drive fra hverandre", () => {
  const windowDays = 30;
  const stateSnapshot = (state: FreshnessState): FreshnessSnapshot => {
    switch (state) {
      case "fresh":
        return fr({ window_days: windowDays, last_verified_at: iso(NOW.getTime() - 5 * day) });
      case "stale":
        return fr({ window_days: windowDays, last_verified_at: iso(NOW.getTime() - 40 * day) });
      case "unknown":
        return fr({ window_days: windowDays, last_verified_at: null });
      // Forutsetning for registeret: en feilet monitor nullstiller `last_verified_at` (ellers kan en gjenopprettet monitor ikke gi `unknown`, som tabellen krever: freshness maa verifiseres paa nytt).
      case "monitor_failed":
        return fr({ window_days: windowDays, last_verified_at: null, monitor_failed: true });
      case "recalled":
        return fr({ window_days: windowDays, recalled: true });
    }
  };
  const applyEvent = (s: FreshnessSnapshot, event: FreshnessEvent): FreshnessSnapshot => {
    switch (event) {
      case "verified":
        return { ...s, last_verified_at: iso(NOW.getTime()), monitor_failed: false, source_changed_since_verified: false };
      case "window_exceeded":
        return s.last_verified_at === null ? s : { ...s, last_verified_at: iso(NOW.getTime() - (s.window_days + 1) * day) };
      case "source_changed":
        return { ...s, source_changed_since_verified: true };
      case "monitor_failed":
        return { ...s, monitor_failed: true };
      case "monitor_recovered":
        return { ...s, monitor_failed: false };
      case "recall":
        return { ...s, recalled: true };
    }
  };
  const SEVERITY: Record<FreshnessState, number> = { fresh: 0, stale: 1, unknown: 2, monitor_failed: 3, recalled: 4 };
  /** Kjente, bevisste avvik: tabellen (hendelsesdrevet) og snapshot-modellen (verifiseringsdato) gir ulik tilstand. Hvert avvik er KONSERVATIVT (snapshot-tilstanden er strengere enn tabellens). */
  const KNOWN_DIVERGENCES: ReadonlySet<string> = new Set(["unknown+source_changed"]);

  it("hver av de 30 cellene: samme tilstand i tabellen og i evaluateFreshness (unntatt de navngitte, konservative avvikene); sirkulaert gyldig start", () => {
    expect(FRESHNESS_STATES.map((s) => evaluateFreshness(stateSnapshot(s), NOW))).toEqual([...FRESHNESS_STATES]);
    const divergences: string[] = [];
    let compared = 0;
    for (const state of FRESHNESS_STATES) {
      for (const event of FRESHNESS_EVENTS) {
        const fromTable = transitionFreshness(state, event);
        const fromSnapshot = evaluateFreshness(applyEvent(stateSnapshot(state), event), NOW);
        // En ugyldig overgang lar tilstanden staa (recalled er terminal).
        const expected = fromTable.ok ? fromTable.state : state;
        compared += 1;
        if (fromSnapshot !== expected) {
          divergences.push(`${state}+${event}`);
          expect(SEVERITY[fromSnapshot], `${state}+${event}: snapshot-modellen maa vaere minst like streng som tabellen`).toBeGreaterThanOrEqual(SEVERITY[expected]);
        }
      }
    }
    expect(compared).toBe(30);
    expect(new Set(divergences)).toEqual(KNOWN_DIVERGENCES);
  });

  it("tabellen har noeyaktig 5 x 6 celler og ingen celle peker utenfor tilstandsmengden", () => {
    expect(Object.keys(FRESHNESS_TRANSITIONS).sort()).toEqual([...FRESHNESS_STATES].sort());
    for (const state of FRESHNESS_STATES) {
      expect(Object.keys(FRESHNESS_TRANSITIONS[state]).sort()).toEqual([...FRESHNESS_EVENTS].sort());
      for (const next of Object.values(FRESHNESS_TRANSITIONS[state])) expect(next === null || (FRESHNESS_STATES as readonly string[]).includes(next)).toBe(true);
    }
  });
});

describe("B-M3 ruter: ugyldig input fail-open er lukket (invalid_entry / invalid_input / invalid_now)", () => {
  it("RB-V1: ukjent scope-art (runtime) er ikke berettiget: raden avvises (invalid_entry) og rutes aldri", () => {
    const d = routeExperts(task(), [entry({ scope: { kind: "tenant", owner_ref: "company:zzz", company_ref: null, access_ref: null } })], ctx());
    expect(d.selected).toEqual([]);
    expect(d.rejected).toEqual([{ expert_id: "pricing-pack", version_id: vid("v1"), codes: ["invalid_entry"], primary: "invalid_entry" }]);
  });

  it("RB-V2: ukjent risikoklasse paa pakken (HIGH/critical/tom) avvises (invalid_entry) - aldri rutet som stale hoeyrisiko", () => {
    const stale = fr({ last_verified_at: iso(NOW.getTime() - 900 * day) });
    for (const bad of ["HIGH", "critical", "", "highest", null, 5]) {
      const d = routeExperts(task({ risk_class: "high", jurisdictions: ["NO"] }), [entry({ risk_class: bad, jurisdictions: ["NO"], freshness: stale })], ctx());
      expect(d.selected, String(bad)).toEqual([]);
      expect(codesOf(d, "pricing-pack"), String(bad)).toEqual(["invalid_entry"]);
    }
  });

  it("RB-V3: ukjent risikoklasse paa OPPGAVEN gir refusal invalid_input (ingen jurisdiksjonskrav, ingen freshness-blokk, ingen risk_below_task blir stille hoppet over)", () => {
    const stale = fr({ last_verified_at: iso(NOW.getTime() - 900 * day) });
    for (const bad of ["HIGH", "critical", "", undefined, null, 5]) {
      const d = routeExperts(task({ risk_class: bad, jurisdictions: [] }), [entry({ risk_class: "low", freshness: stale })], ctx());
      expect(d.refusal, String(bad)).toBe("invalid_input");
      expect(d.selected, String(bad)).toEqual([]);
      expect(d.rejected, String(bad)).toEqual([{ expert_id: "pricing-pack", version_id: vid("v1"), codes: ["task_refused"], primary: "task_refused" }]);
      expect([d.uncovered_domains, d.uncovered_jurisdictions]).toEqual([[], []]);
    }
  });

  it("RB-V4: manglende freshness.recalled er IKKE «ikke recalled»: raden avvises (invalid_entry)", () => {
    const f = fr() as unknown as Record<string, unknown>;
    delete f["recalled"];
    const d = routeExperts(task(), [entry({ freshness: f })], ctx());
    expect(d.selected).toEqual([]);
    expect(codesOf(d, "pricing-pack")).toEqual(["invalid_entry"]);
  });

  it("ugyldige rader av alle slag (feil type, ukjent noekkel, manglende felt, window_days utenfor 1..3650) avvises med invalid_entry, og gyldige rader ved siden av rutes", () => {
    const good = entry({ expert_id: "good" });
    const rows: unknown[] = [
      null,
      "x",
      5,
      [],
      {},
      { ...entry({ expert_id: "extra-key" }), tools_granted: ["x"] },
      entry({ expert_id: "bad-vid", version_id: "v1" }),
      entry({ expert_id: "bad-published", published: "yes" }),
      entry({ expert_id: "bad-published-at", published_at: "garbage" }),
      entry({ expert_id: "bad-ceiling", rights_ceiling: "everyone" }),
      entry({ expert_id: "bad-juris", jurisdictions: ["norway"] }),
      entry({ expert_id: "window-0", freshness: fr({ window_days: 0 }) }),
      entry({ expert_id: "window-huge", freshness: fr({ window_days: 1e300 }) }),
      entry({ expert_id: "bad-scope-owner", scope: { kind: "company", owner_ref: null, company_ref: null, access_ref: null } })
    ];
    // I-B1 (fiks-runde 2): samme version_id under ULIKE eksperter er en ulovlig katalog, saa hver rad faar sin egen versjon (som i en ekte katalog); `good` beholder standardversjonen.
    const unique = rows.map((r, i) => (typeof r === "object" && r !== null && !Array.isArray(r) && (r as { version_id?: unknown }).version_id === vid("v1") ? { ...(r as object), version_id: vid(`row-${i}`) } : r));
    const d = routeExperts(task(), [good, ...(unique as CatalogEntry[])], ctx());
    expect(selectedIds(d)).toEqual(["good"]);
    expect(d.rejected).toHaveLength(rows.length);
    for (const r of d.rejected) expect(r.codes, `${r.expert_id}/${r.version_id}`).toEqual(["invalid_entry"]);
    // Rader uten egen id navngis etter posisjon i katalogen (indeks i den GITTE listen: `good` er 0).
    expect(d.rejected.filter((r) => r.expert_id.startsWith("#")).map((r) => `${r.expert_id}/${r.version_id}`).sort()).toEqual(["#1/#1", "#2/#2", "#3/#3", "#4/#4", "#5/#5"]);
    expect(d.rejected.some((r) => r.expert_id === "window-huge")).toBe(true);
  });

  it("en ugyldig rad som selv sier recalled=true beholder `recalled` som primaerAarsak", () => {
    const bad = { ...entry({ expert_id: "r" }), published: "maybe", freshness: { ...fr({ recalled: true }), window_days: 0 } };
    const d = routeExperts(task(), [bad as unknown as CatalogEntry], ctx());
    expect(d.rejected).toEqual([{ expert_id: "r", version_id: vid("v1"), codes: ["recalled", "invalid_entry"], primary: "recalled" }]);
  });

  it("RB-V5: Invalid Date som now kaster (ingen rutet pakke med utloept lisens/ti aar gammel verifisering)", () => {
    const old = fr({ last_verified_at: iso(NOW.getTime() - 3650 * day), window_days: 30 });
    for (const [name, bad] of BAD_NOWS) {
      expect(() => routeExperts(task({ risk_class: "high", jurisdictions: ["NO"] }), [entry({ risk_class: "high", jurisdictions: ["NO"], freshness: old, rights_valid_until: iso(NOW.getTime() - day) })], ctx({ now: bad })), name).toThrow(new RangeError("invalid_now"));
    }
  });

  it("ugyldig oppgave, kaller eller kontekst gir refusal invalid_input (og alt avvist som task_refused)", () => {
    const catalog = [entry({ expert_id: "a" }), entry({ expert_id: "b", domain: "other" })];
    const cases: Array<[string, RouteTask, RouteContext]> = [
      ["task_id mangler", task({ task_id: undefined }), ctx()],
      ["task_id ugyldig", task({ task_id: "Has Space" }), ctx()],
      ["domains ikke liste", task({ domains: "pricing" }), ctx()],
      ["domener med ugyldig id", task({ domains: ["Pricing!"] }), ctx()],
      ["ukjent noekkel paa oppgave", task({ budget: 5 }), ctx()],
      ["jurisdiksjon ugyldig", task({ jurisdictions: ["norway"] }), ctx()],
      ["oppgave er null", null as unknown as RouteTask, ctx()],
      ["kaller mangler felt", task(), ctx({ caller: { ...CALLER, bu_refs: undefined } })],
      ["kaller med ukjent noekkel", task(), ctx({ caller: { ...CALLER, role: "admin" } })],
      ["kaller step_up som streng", task(), ctx({ caller: { ...CALLER, step_up_satisfied: "true" } })],
      ["kaller null", task(), ctx({ caller: null })],
      ["output_scope ukjent", task(), ctx({ output_scope: "evil" })],
      ["output_scope __proto__", task(), ctx({ output_scope: "__proto__" })],
      ["max_packs NaN", task(), ctx({ max_packs: Number.NaN })],
      ["max_packs Infinity", task(), ctx({ max_packs: Number.POSITIVE_INFINITY })],
      ["max_packs streng", task(), ctx({ max_packs: "5" })]
    ];
    for (const [name, t, c] of cases) {
      const d = routeExperts(t, catalog, c);
      expect(d.refusal, name).toBe("invalid_input");
      expect(d.selected, name).toEqual([]);
      expect(d.rejected.map((r) => [r.expert_id, r.primary]), name).toEqual([["a", "task_refused"], ["b", "task_refused"]]);
      expect([d.uncovered_domains, d.uncovered_jurisdictions], name).toEqual([[], []]);
    }
    // task_id i beslutningen er kun med naar den er en gyldig id.
    expect(routeExperts(task({ task_id: "t-77", risk_class: "HIGH" }), catalog, ctx()).task_id).toBe("t-77");
    expect(routeExperts(task({ task_id: "Has Space", risk_class: "low" }), catalog, ctx()).task_id).toBe("");
  });

  it("max_packs: avrundes ned, klemmes til 0..1000, og 1.9 gir en pakke", () => {
    const catalog = ["a", "b", "c"].map((id) => entry({ expert_id: id, version_id: vid(id) }));
    expect(routeExperts(task(), catalog, ctx({ max_packs: 1.9 })).selected).toHaveLength(1);
    expect(routeExperts(task(), catalog, ctx({ max_packs: 0.99 })).selected).toHaveLength(0);
    expect(routeExperts(task(), catalog, ctx({ max_packs: 2 })).selected).toHaveLength(2);
    expect(routeExperts(task(), catalog, ctx({ max_packs: -3 })).selected).toHaveLength(0);
    expect(routeExperts(task(), catalog, ctx({ max_packs: 1e9 })).selected).toHaveLength(3);
    expect(routeExperts(task(), catalog, ctx()).selected).toHaveLength(3);
    const big = Array.from({ length: 1100 }, (_, i) => entry({ expert_id: `e${String(i).padStart(4, "0")}`, version_id: vid(`big${i}`) }));
    expect(routeExperts(task(), big, ctx({ max_packs: 1e9 })).selected).toHaveLength(1000);
    expect(routeExperts(task(), big, ctx({ max_packs: 1000 })).selected).toHaveLength(1000);
    expect(routeExperts(task(), big, ctx({ max_packs: 999 })).selected).toHaveLength(999);
    expect(routeExperts(task(), big, ctx()).selected).toHaveLength(5);
  });

  it("REJECTION_PRIORITY er frosset og inneholder hver aarsakskode noeyaktig en gang (en tom/forkortet liste gir aldri en avvisning uten aarsak)", () => {
    const all: RejectionCode[] = ["recalled", "invalid_entry", "duplicate_catalog_row", "not_published", "domain_mismatch", "jurisdiction_mismatch", "scope_not_entitled", "step_up_required", "risk_below_task", "rights_expired", "rights_incompatible", "freshness_blocked", "superseded_version", "over_limit", "task_refused"];
    expect([...REJECTION_PRIORITY].sort()).toEqual([...all].sort());
    expect(new Set(REJECTION_PRIORITY).size).toBe(REJECTION_PRIORITY.length);
    expect(Object.isFrozen(REJECTION_PRIORITY)).toBe(true);
    expect(() => (REJECTION_PRIORITY as unknown as string[]).push("x")).toThrow(TypeError);
    expect(() => ((REJECTION_PRIORITY as unknown as string[]).length = 0)).toThrow(TypeError);
    expect(REJECTION_PRIORITY.slice(0, 4)).toEqual(["task_refused", "recalled", "invalid_entry", "duplicate_catalog_row"]);
  });
});

describe("B-M4 ruter: duplikate (expert_id, version_id)-rader gjoer aldri en recalled versjon rutbar", () => {
  it("RB-R1: en recalled rad pluss en ikke-recalled rad for samme versjon: INGEN valgt, begge avvist (recalled + duplicate_catalog_row), en avvisning per noekkel", () => {
    const recalledRow = entry({ freshness: fr({ recalled: true }) });
    const okRow = entry();
    for (const catalog of [[recalledRow, okRow], [okRow, recalledRow]]) {
      const d = routeExperts(task(), catalog, ctx());
      expect(d.selected).toEqual([]);
      expect(d.rejected).toEqual([{ expert_id: "pricing-pack", version_id: vid("v1"), codes: ["recalled", "duplicate_catalog_row"], primary: "recalled" }]);
    }
  });

  it("RB-V6: duplikater med ULIK scope/innhold velges det aldri mellom: begge avvises, ogsaa naar ingen er recalled", () => {
    const a = entry({ scope: { kind: "company", owner_ref: "company:zzz", company_ref: "company:zzz", access_ref: null } });
    const b = entry();
    const d = routeExperts(task(), [a, b], ctx());
    expect(d.selected).toEqual([]);
    expect(d.rejected).toEqual([{ expert_id: "pricing-pack", version_id: vid("v1"), codes: ["duplicate_catalog_row"], primary: "duplicate_catalog_row" }]);
    const triple = routeExperts(task(), [b, b, { ...b }], ctx());
    expect(triple.selected).toEqual([]);
    expect(triple.rejected.map((r) => r.codes)).toEqual([["duplicate_catalog_row"]]);
  });

  it("samme ekspert med ULIKE versjoner er ikke duplikater; samme versjon under ULIK ekspert ER et duplikat (I-B1, fiks-runde 2: versjons-ID-en er en innholdshash som inkluderer ekspert-ID-en)", () => {
    const v1 = entry({ expert_id: "x", version_id: vid("x1"), published_at: "2026-09-01T00:00:00.000Z" });
    const v2 = entry({ expert_id: "x", version_id: vid("x2"), published_at: "2026-10-01T00:00:00.000Z" });
    const y = entry({ expert_id: "y", version_id: vid("x1") });
    const d = routeExperts(task(), [v1, v2, y], ctx());
    // x@x2 er den eneste lovlige og nyeste; de to radene med versjonen x1 (under x og y) er begge avvist som duplikater (aldri «velg den egnede»).
    expect(selectedIds(d)).toEqual(["x"]);
    expect(d.selected[0]!.version_id).toBe(vid("x2"));
    expect(d.rejected.map((r) => [r.expert_id, r.version_id, r.primary])).toEqual([["x", vid("x1"), "duplicate_catalog_row"], ["y", vid("x1"), "duplicate_catalog_row"]]);
  });

  it("en gyldig rad og en UGYLDIG rad med samme noekkel: begge meldes (duplicate_catalog_row + invalid_entry), ingen valgt", () => {
    const good = entry();
    const bad = { ...entry(), published: "maybe" } as unknown as CatalogEntry;
    const d = routeExperts(task(), [good, bad], ctx());
    expect(d.selected).toEqual([]);
    expect(d.rejected).toEqual([{ expert_id: "pricing-pack", version_id: vid("v1"), codes: ["invalid_entry", "duplicate_catalog_row"], primary: "invalid_entry" }]);
  });

  it("avvisning og forklaring er uavhengig av radrekkefoelgen (alle 24 permutasjoner av fire rader)", () => {
    // `b` og `c` har egen versjon (I-B1, fiks-runde 2: samme version_id under ulike eksperter er en ulovlig katalog); `a` er duplikatparet.
    const rows = [entry({ expert_id: "a" }), entry({ expert_id: "a", freshness: fr({ recalled: true }) }), entry({ expert_id: "b", version_id: vid("b1") }), { ...entry({ expert_id: "c", version_id: vid("c1") }), risk_class: "HIGH" } as unknown as CatalogEntry];
    const perms = (xs: CatalogEntry[]): CatalogEntry[][] => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => perms([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])));
    const baseline = JSON.stringify(routeExperts(task(), rows, ctx()));
    const all = perms(rows);
    expect(all).toHaveLength(24);
    for (const p of all) expect(JSON.stringify(routeExperts(task(), p, ctx()))).toBe(baseline);
    const d = routeExperts(task(), rows, ctx());
    expect(selectedIds(d)).toEqual(["b"]);
  });
});

describe("K11 testhull R22/R24/R25/R26/R29: rangering og gap-rapportering er festet av tester som IKKE faller sammen med alfabetisk rekkefoelge", () => {
  it("R24: oppgavens domeneprioritet slaar alfabetisk rekkefoelge", () => {
    const catalog = [entry({ expert_id: "a-first-alpha", domain: "alpha", version_id: vid("da") }), entry({ expert_id: "z-last-zeta", domain: "zeta", version_id: vid("dz") })];
    expect(selectedIds(routeExperts(task({ domains: ["zeta", "alpha"] }), catalog, ctx()))).toEqual(["z-last-zeta", "a-first-alpha"]);
    expect(selectedIds(routeExperts(task({ domains: ["alpha", "zeta"] }), catalog, ctx()))).toEqual(["a-first-alpha", "z-last-zeta"]);
  });

  it("R25: ferskere foer degradert (fresh < stale < unknown < monitor_failed) i samme domene og scope, selv naar alfabetet sier det motsatte", () => {
    const catalog = [
      entry({ expert_id: "a-monitor", version_id: vid("m"), freshness: fr({ monitor_failed: true }) }),
      entry({ expert_id: "b-unknown", version_id: vid("u"), freshness: fr({ last_verified_at: null }) }),
      entry({ expert_id: "c-stale", version_id: vid("s"), freshness: fr({ last_verified_at: iso(NOW.getTime() - 400 * day) }) }),
      entry({ expert_id: "d-fresh", version_id: vid("f") })
    ];
    const d = routeExperts(task(), catalog, ctx());
    expect(selectedIds(d)).toEqual(["d-fresh", "c-stale", "b-unknown", "a-monitor"]);
    expect(d.selected.map((s) => s.freshness.state)).toEqual(["fresh", "stale", "unknown", "monitor_failed"]);
    expect(d.selected.map((s) => s.visible_warnings)).toEqual([[], ["stale"], ["unknown"], ["monitor_failed"]]);
  });

  it("R26: nyeste publisering foerst (ulike eksperter, samme domene/scope/freshness), selv naar alfabetet sier det motsatte", () => {
    const catalog = [
      entry({ expert_id: "a-old", version_id: vid("o"), published_at: "2026-01-01T00:00:00.000Z" }),
      entry({ expert_id: "m-mid", version_id: vid("mm"), published_at: "2026-06-01T00:00:00.000Z" }),
      entry({ expert_id: "z-new", version_id: vid("n"), published_at: "2026-10-01T00:00:00.000Z" })
    ];
    expect(selectedIds(routeExperts(task(), catalog, ctx()))).toEqual(["z-new", "m-mid", "a-old"]);
  });

  it("rangeringskriteriene i rekkefoelge: domene, saa smalest scope, saa freshness, saa nyeste, saa id", () => {
    const company = entry({ expert_id: "zz-company", version_id: vid("c1"), scope: COMPANY });
    const globalFresh = entry({ expert_id: "aa-global", version_id: vid("g1") });
    const globalStale = entry({ expert_id: "bb-global-stale", version_id: vid("g2"), freshness: fr({ last_verified_at: iso(NOW.getTime() - 400 * day) }) });
    const d = routeExperts(task(), [globalFresh, globalStale, company], ctx());
    expect(selectedIds(d)).toEqual(["zz-company", "aa-global", "bb-global-stale"]);
    // Lik alt: id-ene avgjoer (expert_id foer version_id).
    const ties = ["m", "k", "q"].map((id) => entry({ expert_id: id, version_id: vid(`tie${id}`) }));
    expect(selectedIds(routeExperts(task(), ties, ctx()))).toEqual(["k", "m", "q"]);
  });

  it("R22/R29: refusal gir uncovered_domains (dedupet, i oppgavens rekkefoelge) og uncovered_jurisdictions (dedupet) - aldri tomme lister som skjuler gapet", () => {
    const catalog = [entry()];
    const noDomains = routeExperts(task({ domains: [], jurisdictions: ["NO", "US", "NO"] }), catalog, ctx());
    expect(noDomains.refusal).toBe("no_domains");
    expect(noDomains.uncovered_domains).toEqual([]);
    expect(noDomains.uncovered_jurisdictions).toEqual(["NO", "US"]);
    const highNoJurisdiction = routeExperts(task({ domains: ["tax", "pricing", "tax", "legal"], jurisdictions: [], risk_class: "high" }), catalog, ctx());
    expect(highNoJurisdiction.refusal).toBe("high_risk_requires_jurisdiction");
    expect(highNoJurisdiction.uncovered_domains).toEqual(["tax", "pricing", "legal"]);
    expect(highNoJurisdiction.uncovered_jurisdictions).toEqual([]);
    expect(highNoJurisdiction.rejected.map((r) => r.primary)).toEqual(["task_refused"]);
    // Domene-dedupe ogsaa uten refusal: samme domene to ganger gir en rad i gap-listen.
    const gaps = routeExperts(task({ domains: ["pricing", "tax", "tax", "pricing", "legal"], jurisdictions: ["NO", "NO", "SE"] }), [entry({ jurisdictions: ["NO"] })], ctx());
    expect(gaps.uncovered_domains).toEqual(["tax", "legal"]);
    expect(gaps.uncovered_jurisdictions).toEqual(["SE"]);
    expect(selectedIds(gaps)).toEqual(["pricing-pack"]);
  });
});

describe("B-L2 cache: ugyldig now, fremtidsdatert lagring og evig TTL gir aldri treff", () => {
  const V = vid("cache");
  const parts = (over: Record<string, unknown> = {}) => ({ version_id: V, sensitivity: "PUBLIC_OR_LOW_SENSITIVITY", scope: GLOBAL, org: { company_ref: null, empire_ref: null, user_ref: null }, slice: "summary", combined: false, ...over });
  const built = buildExpertCacheKey(parts());
  if (!built.ok) throw new Error("fixture");
  const store = (over: Partial<CacheEntry<string>> = {}) => new Map<string, CacheEntry<string>>([[built.key, { key: built.key, parts: built.parts, stored_at: iso(NOW.getTime() - 60_000), ttl_seconds: 600, value: "x", ...over }]]);
  const ok = { now: NOW, recalled_version_ids: new Set<string>() };

  it("RB-V5: ugyldig now kaster (en utloept oppfoering ga ellers treff)", () => {
    for (const [name, bad] of BAD_NOWS) expect(() => resolveCacheHit(store({ stored_at: iso(NOW.getTime() - 100 * day), ttl_seconds: 60 }), parts(), { ...ok, now: bad as Date }), name).toThrow(new RangeError("invalid_now"));
  });

  it("RB-Q4: stored_at i fremtiden er invalid_entry (+-1 ms), aldri treff", () => {
    expect(resolveCacheHit(store({ stored_at: "2999-01-01T00:00:00.000Z", ttl_seconds: 1 }), parts(), ok)).toEqual({ hit: false, reason: "invalid_entry" });
    expect(resolveCacheHit(store({ stored_at: iso(NOW.getTime() + 1) }), parts(), ok)).toEqual({ hit: false, reason: "invalid_entry" });
    expect(resolveCacheHit(store({ stored_at: iso(NOW.getTime()) }), parts(), ok).hit).toBe(true);
    expect(resolveCacheHit(store({ stored_at: iso(NOW.getTime() - 1) }), parts(), ok).hit).toBe(true);
  });

  it("TTL har et oevre tak (ett aar): 1e300 og taket + 1 er invalid_entry, taket er gyldig, og utloep er fortsatt eksklusivt (+-1 ms)", () => {
    expect(MAX_CACHE_TTL_SECONDS).toBe(365 * 86_400);
    expect(resolveCacheHit(store({ stored_at: iso(NOW.getTime() - 10 * 365 * day), ttl_seconds: 1e300 }), parts(), ok)).toEqual({ hit: false, reason: "invalid_entry" });
    expect(resolveCacheHit(store({ ttl_seconds: MAX_CACHE_TTL_SECONDS + 1 }), parts(), ok)).toEqual({ hit: false, reason: "invalid_entry" });
    expect(resolveCacheHit(store({ ttl_seconds: MAX_CACHE_TTL_SECONDS }), parts(), ok).hit).toBe(true);
    expect(resolveCacheHit(store({ stored_at: iso(NOW.getTime() - 10 * 365 * day), ttl_seconds: 3600 }), parts(), ok)).toEqual({ hit: false, reason: "expired" });
    const stored = NOW.getTime() - 600_000;
    expect(resolveCacheHit(store({ stored_at: iso(stored), ttl_seconds: 600 }), parts(), { ...ok, now: new Date(stored + 599_999) }).hit).toBe(true);
    expect(resolveCacheHit(store({ stored_at: iso(stored), ttl_seconds: 600 }), parts(), ok)).toEqual({ hit: false, reason: "expired" });
  });

  it("en oedelagt oppfoering (deler som ikke lar seg gjoere kanoniske, ikke-tekst-datoer) gir en strukturert avvisning, aldri et unntak eller et treff", () => {
    const cyclic: Record<string, unknown> = { ...built.parts };
    cyclic["self"] = cyclic;
    const broken = new Map([[built.key, { key: built.key, parts: cyclic as never, stored_at: iso(NOW.getTime() - 1000), ttl_seconds: 60, value: "x" }]]);
    expect(resolveCacheHit(broken, parts(), ok)).toEqual({ hit: false, reason: "key_mismatch" });
    expect(resolveCacheHit(store({ stored_at: 5 as never }), parts(), ok)).toEqual({ hit: false, reason: "invalid_entry" });
    expect(resolveCacheHit(store({ ttl_seconds: "60" as never }), parts(), ok)).toEqual({ hit: false, reason: "invalid_entry" });
  });

  it("C16/E42: domeneseparasjon er festet av GYLNE vektorer (uavhengig Python-beregning), ikke av kildens egne konstanter", () => {
    const golden = buildExpertCacheKey({ ...parts(), version_id: `exv1_${"0123456789abcdef".repeat(4)}` });
    expect(golden.ok && golden.key).toBe("exck1_187b82654d0fa650f2183ef837f60be9c4a30fd19722d5950a30e1813868898b");
    // Skulle noekkelen vaere hashet uten domeneprefiks, ville den vaert en annen verdi.
    expect(golden.ok && golden.key).not.toBe("exck1_c273e410ed823dec55b24982fc38ee5d9b0602b5c8331bb8cefd7a7032012cf7");
    // Uavhengig gjenberegning her (litteral domene, ikke CACHE_KEY_DOMAIN).
    if (!golden.ok) throw new Error("fixture");
    expect(golden.key).toBe(`exck1_${sha256Hex(`jarvis.expertise.cache-key/v1\n${canonicalJson(golden.parts)}`)}`);
  });

  it("E42: suiteDigest er festet av en gylden vektor (domene + `suite-definition`-merke), uavhengig av oppgavenes rekkefoelge", () => {
    const task_ = (task_id: string, threshold: number, human: boolean) => ({ task_id, threshold, adversarial_kind: null, holdout: false, anchor_kind: null, anchor_ref: null, human_labelled: human });
    const def = SuiteDefinitionSchema.parse({ suite_id: "suite-golden", suite_version: 1, kind: "domain_coverage", tasks: [task_("t-2", 1, true), task_("t-1", 0.5, false)] });
    const reversed = SuiteDefinitionSchema.parse({ suite_id: "suite-golden", suite_version: 1, kind: "domain_coverage", tasks: [task_("t-1", 0.5, false), task_("t-2", 1, true)] });
    expect(suiteDigest(def)).toBe("586e960c506529a2dbbcc2114c1b30ef3e8fd558c856f5ebd47385e3a61a496a");
    expect(suiteDigest(reversed)).toBe(suiteDigest(def));
    expect(suiteDigest(def)).not.toBe("83d1e31e44493d8c843639b5a96e9976b1f070ce7666fe5209361bac872238b5");
  });
});

describe("B-M5 recall: planleggeren feiler lukket", () => {
  const V = vid("recall-target");
  const target = (over: Record<string, unknown> = {}) => ({ expert_id: "p", version_id: V, risk_class: "high" as const, recalled_at: null as string | null, ...over });
  const event = (id: string, over: Partial<UsageEvent> = {}): UsageEvent => ({ event_id: id, expert_id: "p", version_id: V, kind: "output", action_class: null, binding: false, risk_class: "low", company_ref: "company:alpha", at: iso(NOW.getTime() - 3600_000), audit_ref: `audit-${id}`, ...over });
  const classD = (id: string, over: Partial<UsageEvent> = {}): UsageEvent => event(id, { kind: "tool_action", action_class: "D", binding: true, risk_class: "high", ...over });
  const plan = (events: unknown[], t = target()): RecallPlan => planRecall(t, "security_incident", events, [], [], { now: NOW });

  it("ugyldig now kaster", () => {
    for (const [name, bad] of BAD_NOWS) expect(() => planRecall(target(), "security_incident", [], [], [], { now: bad as Date }), name).toThrow(new RangeError("invalid_now"));
  });

  it("RB-Q1: ugyldig target.recalled_at gir advarsel og ALLE hendelser regnes som etter recall (aldri stille tilbakefalling til now)", () => {
    const usage = [classD("e1"), event("e2", { at: iso(NOW.getTime() - 400 * day) })];
    const good = plan(usage, target({ recalled_at: iso(NOW.getTime() - 2 * 3600_000) }));
    expect(good.impacted.find((r) => r.event_id === "e1")!.flags).toContain("used_after_recall");
    expect(good.impacted.find((r) => r.event_id === "e2")!.flags).not.toContain("used_after_recall");
    expect(good.warnings).not.toContain("invalid_recalled_at");
    for (const bad of ["garbage", "", "2026-13-40T00:00:00Z", "2026-02-30", iso(NOW.getTime() + 1), "2999-01-01T00:00:00.000Z", 5 as never]) {
      const p = plan(usage, target({ recalled_at: bad }));
      expect(p.warnings, String(bad)).toContain("invalid_recalled_at");
      for (const row of p.impacted) {
        expect(row.flags, `${String(bad)} ${row.event_id}`).toContain("used_after_recall");
        expect(row.priority, `${String(bad)} ${row.event_id}`).toBe("critical");
      }
    }
    // Grensen: recalled_at == now er gyldig (recallen skjer naa), ett ms etter er ugyldig.
    expect(plan(usage, target({ recalled_at: iso(NOW.getTime()) })).warnings).not.toContain("invalid_recalled_at");
    expect(plan(usage, target({ recalled_at: iso(NOW.getTime() + 1) })).warnings).toContain("invalid_recalled_at");
    // Null = recallen skjer naa: ingen advarsel.
    expect(plan(usage, target({ recalled_at: null })).warnings).not.toContain("invalid_recalled_at");
    // `invalid_recalled_at` kommer sist blant advarslene.
    expect(plan([], target({ recalled_at: "garbage" })).warnings).toEqual(["usage_ledger_empty", "no_caches_listed", "invalid_recalled_at"]);
  });

  it("RB-Q2: to ULIKE hendelser med samme event_id er ugyldige innslag (begge, med indeks) - en godartet output skjuler aldri en bindende klasse D-hendelse", () => {
    const benign = event("dup", { at: iso(NOW.getTime() - 5000) });
    const binding = classD("dup", { at: iso(NOW.getTime() - 4000) });
    for (const usage of [[benign, binding], [binding, benign]]) {
      const p = plan(usage, target({ recalled_at: iso(NOW.getTime() - 3600_000 * 5) }));
      expect(p.impacted).toEqual([]);
      expect(p.invalid_events).toEqual([{ index: 0, issues: ["conflicting_duplicate_event_id:dup"] }, { index: 1, issues: ["conflicting_duplicate_event_id:dup"] }]);
      expect(p.warnings).toContain("invalid_usage_events");
      const closure = evaluateRecallClosure(p, { reviewed_event_ids: [], replacement_or_rollback_evidenced: true, notified_company_refs: [], ledger_confirmed_empty: true });
      expect(closure.can_close).toBe(false);
      expect(closure.missing.map((m) => m.detail)).toEqual(["invalid_event:0", "invalid_event:1"]);
    }
    // IDENTISKE kopier er en og samme hendelse.
    expect(plan([benign, { ...benign }, { ...benign }]).impacted.map((r) => r.event_id)).toEqual(["dup"]);
    expect(plan([benign, { ...benign }]).invalid_events).toEqual([]);
    // En konflikt der INGEN hendelse gjelder denne versjonen er ikke denne planens sak.
    const otherA = event("o", { version_id: vid("other-1") });
    const otherB = event("o", { version_id: vid("other-2"), kind: "decision" });
    const p2 = plan([otherA, otherB, event("mine")]);
    expect(p2.invalid_events).toEqual([]);
    expect(p2.impacted.map((r) => r.event_id)).toEqual(["mine"]);
    // En konflikt der KUN en av hendelsene gjelder denne versjonen er likevel en konflikt (den andre kan skjule den).
    const p3 = plan([event("x"), event("x", { version_id: vid("other-3"), kind: "decision" })]);
    expect(p3.impacted).toEqual([]);
    expect(p3.invalid_events.map((i) => i.index)).toEqual([0, 1]);
  });

  it("konflikt-rapporteringen er uavhengig av input-rekkefoelgen for de ugyldige hendelsene (sortert paa indeks) og blander seg ikke med skjemafeil", () => {
    const p = plan([{ not: "an event" }, event("c1"), event("c1", { kind: "decision" }), event("ok")]);
    expect(p.invalid_events.map((i) => i.index)).toEqual([0, 1, 2]);
    expect(p.invalid_events[0]!.issues.length).toBeGreaterThan(0);
    expect(p.invalid_events[1]!.issues).toEqual(["conflicting_duplicate_event_id:c1"]);
    expect(p.impacted.map((r) => r.event_id)).toEqual(["ok"]);
  });

  it("RB-X2: lukking med tom bruksliste krever ledger_confirmed_empty: true (kun naar planen advarer usage_ledger_empty)", () => {
    const empty = plan([]);
    expect(empty.warnings).toContain("usage_ledger_empty");
    const evidence = { reviewed_event_ids: [], replacement_or_rollback_evidenced: true, notified_company_refs: [] };
    expect(evaluateRecallClosure(empty, evidence).can_close).toBe(false);
    expect(evaluateRecallClosure(empty, { ...evidence, ledger_confirmed_empty: false }).can_close).toBe(false);
    expect(evaluateRecallClosure(empty, { ...evidence, ledger_confirmed_empty: true }).can_close).toBe(true);
    // Med bruk i registeret trengs ingen slik bekreftelse.
    const used = plan([event("u1")]);
    expect(used.warnings).not.toContain("usage_ledger_empty");
    expect(evaluateRecallClosure(used, { ...evidence, notified_company_refs: ["company:alpha"] }).can_close).toBe(true);
  });

  it("RB-Q3: planen har sin EGEN kopi av lukkekravene (en endring paavirker ingen annen plan eller konstanten)", () => {
    const p1 = plan([]);
    const saved = [...CLOSURE_REQUIREMENTS];
    (p1.closure_requirements as unknown as string[]).length = 0;
    const p2 = plan([]);
    expect(p2.closure_requirements).toEqual(saved);
    expect([...CLOSURE_REQUIREMENTS]).toEqual(saved);
    expect(Object.isFrozen(CLOSURE_REQUIREMENTS)).toBe(true);
    expect(() => (CLOSURE_REQUIREMENTS as unknown as string[]).push("x")).toThrow(TypeError);
  });

  it("mutant-triage: prioritetsrekkefoelgen er kritisk foer hoey foer normal UAVHENGIG av score (en kritisk rad med lav score staar foran en hoey rad med hoey score)", () => {
    const t = target({ recalled_at: iso(NOW.getTime() - 3600_000) });
    const crit = event("e-crit", { risk_class: "low", kind: "output", at: iso(NOW.getTime() - 1800_000) }); // etter recall: kritisk, lav score
    const high = event("e-high", { risk_class: "high", kind: "decision", at: iso(NOW.getTime() - 7200_000) }); // foer recall: hoey, hoeyere score
    const normal = event("e-normal", { risk_class: "low", kind: "output", at: iso(NOW.getTime() - 7200_000) });
    const p = plan([normal, high, crit], t);
    expect(p.impacted.map((r) => [r.event_id, r.priority])).toEqual([
      ["e-crit", "critical"],
      ["e-high", "high"],
      ["e-normal", "normal"]
    ]);
    expect(p.impacted[0]!.impact_score).toBeLessThan(p.impacted[1]!.impact_score);
    // Selskapsvarselet bruker samme rangering: kritisk selskap foer hoeyt selskap, uavhengig av selskapsreferansen.
    const a = event("a1", { company_ref: "company:aaa", risk_class: "high", kind: "decision", at: iso(NOW.getTime() - 7200_000) });
    const z = event("z1", { company_ref: "company:zzz", risk_class: "low", kind: "output", at: iso(NOW.getTime() - 1800_000) });
    const notify = plan([a, z], t).actions.filter((x) => x.kind === "notify_owner").map((x) => (x as { company_ref: string | null; max_priority: string }).company_ref);
    expect(notify).toEqual(["company:zzz", "company:aaa"]);
  });
});

describe("B-L4 K17: dependency-kontrakt - ugyldig valg, strengeste reserve og dype kjeder", () => {
  const rec = (id: string, over: Record<string, unknown> = {}) => ({ dependency_id: id, contract_version: "1.0.0", verified_contract_version: "1.0.0", verified_at: iso(NOW.getTime() - 30 * day), evidence_ref: "ev:1", changed_at: null, depends_on: [], ...over });
  const req = (id: string, over: Record<string, unknown> = {}) => ({ dependency_id: id, min_version: "1.0.0", max_version: null, fallback: "block_phase", ...over });
  const codes = (d: PhaseGateDecision): string[] => d.blockers.map((b) => `${b.dependency_id}:${b.code}`);

  it("ugyldig now kaster", () => {
    for (const [name, bad] of BAD_NOWS) expect(() => evaluatePhaseGate([rec("a")], [req("a")], { now: bad as Date }), name).toThrow(new RangeError("invalid_now"));
  });

  it("RB-Q6: max_verification_age_days som ikke er et endelig tall > 0 blokkerer fasen (aldri stille av/paa); gyldig verdi virker som foer", () => {
    const old = rec("dep-a", { verified_at: iso(NOW.getTime() - 3650 * day) });
    const gate = (age: unknown) => evaluatePhaseGate([old], [req("dep-a")], { now: NOW, max_verification_age_days: age as number });
    expect(gate(30).phase_allowed).toBe(false);
    expect(codes(gate(30))).toEqual(["dep-a:verification_expired"]);
    for (const bad of [Number.NaN, 0, -1, -0, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, "30", null]) {
      const d = gate(bad);
      expect(d.phase_allowed, String(bad)).toBe(false);
      expect(d.blockers.filter((b) => b.dependency_id === "#options"), String(bad)).toEqual([{ dependency_id: "#options", code: "invalid_requirement", detail: "invalid_max_verification_age_days" }]);
    }
    expect(evaluatePhaseGate([old], [req("dep-a")], { now: NOW }).phase_allowed).toBe(true);
    // En gyldig, rimelig grense slipper en ferskere verifisering gjennom.
    expect(evaluatePhaseGate([rec("dep-a")], [req("dep-a")], { now: NOW, max_verification_age_days: 31 }).phase_allowed).toBe(true);
    expect(evaluatePhaseGate([rec("dep-a")], [req("dep-a")], { now: NOW, max_verification_age_days: 29 }).phase_allowed).toBe(false);
  });

  it("RB-X1: flere krav for samme avhengighet med ulike reserver gir den STRENGESTE, uansett rekkefoelge (alle permutasjoner av alle fem reserver)", () => {
    expect([...FALLBACK_MODES]).toEqual(["block_phase", "manual_curated_only", "manual_lookup_outside_tool_context", "manual_review_limited_low_risk", "manual_reverification_no_high_risk_auto_use"]);
    const perms = (xs: FallbackMode[]): FallbackMode[][] => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => perms([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])));
    for (const perm of perms([...FALLBACK_MODES])) {
      const d = evaluatePhaseGate([], perm.map((fallback) => req("a", { fallback })), { now: NOW });
      expect(d.fallbacks, perm.join(",")).toEqual([{ dependency_id: "a", fallback: "block_phase" }]);
    }
    // Uten block_phase vinner den strengeste av de oevrige, og ulike avhengigheter paavirker ikke hverandre.
    const d2 = evaluatePhaseGate([], [req("a", { fallback: "manual_reverification_no_high_risk_auto_use" }), req("a", { fallback: "manual_review_limited_low_risk" }), req("b", { fallback: "manual_lookup_outside_tool_context" })], { now: NOW });
    expect(d2.fallbacks).toEqual([{ dependency_id: "a", fallback: "manual_review_limited_low_risk" }, { dependency_id: "b", fallback: "manual_lookup_outside_tool_context" }]);
    // Ogsaa reservene til et blokkert intervall-krav (min > max) folger samme regel.
    const d3 = evaluatePhaseGate([], [req("a", { fallback: "manual_curated_only", min_version: "2.0.0", max_version: "1.0.0" }), req("a", { fallback: "block_phase", min_version: "2.0.0", max_version: "1.0.0" })], { now: NOW });
    expect(d3.fallbacks).toEqual([{ dependency_id: "a", fallback: "block_phase" }]);
  });

  it("RB-W5: dype kjeder (30 000 ledd) gir en beslutning, ikke RangeError; blokkert bunn gir en upstream_blocked per ledd", () => {
    const N = 30_000;
    const chain = (blockedBottom: boolean) => Array.from({ length: N }, (_, i) => rec(`d${i}`, { depends_on: i + 1 < N ? [`d${i + 1}`] : blockedBottom ? ["ghost"] : [] }));
    const healthy = evaluatePhaseGate(chain(false), [req("d0")], { now: NOW });
    expect(healthy.phase_allowed).toBe(true);
    expect(healthy.blockers).toEqual([]);
    const blocked = evaluatePhaseGate(chain(true), [req("d0")], { now: NOW });
    expect(blocked.phase_allowed).toBe(false);
    expect(blocked.blockers).toHaveLength(N + 1);
    expect(blocked.blockers.filter((b) => b.code === "upstream_blocked")).toHaveLength(N);
    expect(blocked.blockers.filter((b) => b.code === "missing_dependency")).toEqual([{ dependency_id: "ghost", code: "missing_dependency", detail: `required_by:d${N - 1}` }]);
    expect(blocked.fallbacks).toEqual([{ dependency_id: "d0", fallback: "block_phase" }]);
    // Dyp syklus: ett cycle-funn, ikke RangeError.
    const cyc = Array.from({ length: N }, (_, i) => rec(`d${i}`, { depends_on: [`d${(i + 1) % N}`] }));
    const c = evaluatePhaseGate(cyc, [req("d0")], { now: NOW });
    expect(c.blockers.filter((b) => b.code === "dependency_cycle")).toHaveLength(1);
    expect(c.phase_allowed).toBe(false);
  }, 60_000);

  /** Referanse: den opprinnelige REKURSIVE implementasjonen (uendret logikk), brukt som orakel for den iterative. */
  function referenceGate(contracts: readonly unknown[], required: readonly unknown[], options: { now: Date; max_verification_age_days?: number }): PhaseGateDecision {
    type Range = { min: { major: number; minor: number; patch: number }; max: { major: number; minor: number; patch: number } | null };
    const blockers: Blocker[] = [];
    const fallbacks = new Map<string, FallbackMode>();
    const nowMs = options.now.getTime();
    const DAY = 86_400_000;
    const byId = new Map<string, Array<ReturnType<typeof DependencyContractSchema.parse>>>();
    contracts.forEach((raw, index) => {
      const parsed = DependencyContractSchema.safeParse(raw);
      if (!parsed.success) {
        const id = typeof raw === "object" && raw !== null && typeof (raw as { dependency_id?: unknown }).dependency_id === "string" ? (raw as { dependency_id: string }).dependency_id : `#${index}`;
        blockers.push({ dependency_id: id, code: "invalid_record", detail: parsed.error.issues.map((i) => `${i.path.join(".")}:${safeIssueMessage(i)}`).join(";") });
        return;
      }
      byId.set(parsed.data.dependency_id, [...(byId.get(parsed.data.dependency_id) ?? []), parsed.data]);
    });
    const ms = (v: string): number | null => {
      const t = Date.parse(v);
      return Number.isFinite(t) ? t : null;
    };
    const ownProblems = (c: ReturnType<typeof DependencyContractSchema.parse>, range: Range | null): Blocker[] => {
      const out: Blocker[] = [];
      const id = c.dependency_id;
      if (c.verified_at === null || c.verified_contract_version === null) out.push({ dependency_id: id, code: "unverified", detail: "never_verified" });
      if (c.evidence_ref === null) out.push({ dependency_id: id, code: "evidence_missing", detail: "no_evidence_ref" });
      if (c.verified_at !== null) {
        const verified = ms(c.verified_at);
        if (verified === null || verified > nowMs) out.push({ dependency_id: id, code: "verified_in_future", detail: c.verified_at });
        else {
          if (options.max_verification_age_days !== undefined && nowMs - verified > options.max_verification_age_days * DAY) out.push({ dependency_id: id, code: "verification_expired", detail: `older_than_${options.max_verification_age_days}_days` });
          const changed = c.changed_at === null ? null : ms(c.changed_at);
          if (changed !== null && changed > verified) out.push({ dependency_id: id, code: "changed_after_verification", detail: `changed_at:${c.changed_at}` });
        }
      }
      if (c.verified_contract_version !== null && c.verified_contract_version !== c.contract_version) out.push({ dependency_id: id, code: "changed_after_verification", detail: `verified:${c.verified_contract_version};declared:${c.contract_version}` });
      if (range !== null && c.verified_contract_version !== null) {
        const v = parseSemver(c.verified_contract_version);
        if (v !== null && (compareSemver(v, range.min) < 0 || (range.max !== null && compareSemver(v, range.max) > 0))) out.push({ dependency_id: id, code: "version_out_of_range", detail: c.verified_contract_version });
      }
      return out;
    };
    const resolve = (id: string, range: Range | null, visiting: readonly string[], memo: Map<string, Blocker[]>): Blocker[] => {
      if (visiting.includes(id)) return [{ dependency_id: id, code: "dependency_cycle", detail: [...visiting, id].join("->") }];
      const records = byId.get(id);
      if (records === undefined) return [{ dependency_id: id, code: "missing_dependency", detail: visiting.length === 0 ? "not_registered" : `required_by:${visiting[visiting.length - 1]}` }];
      if (records.length > 1) return [{ dependency_id: id, code: "duplicate_record", detail: `${records.length}_records` }];
      const record = records[0]!;
      const memoKey = range === null ? id : `${id}|${range.min.major}.${range.min.minor}.${range.min.patch}|${range.max === null ? "" : `${range.max.major}.${range.max.minor}.${range.max.patch}`}`;
      const hit = memo.get(memoKey);
      if (hit !== undefined) return hit;
      const out = ownProblems(record, range);
      for (const upstream of record.depends_on) {
        const sub = resolve(upstream, null, [...visiting, id], memo);
        if (sub.length > 0) {
          out.push({ dependency_id: id, code: "upstream_blocked", detail: `via:${upstream}` });
          out.push(...sub);
        }
      }
      memo.set(memoKey, out);
      return out;
    };
    const memo = new Map<string, Blocker[]>();
    required.forEach((raw, index) => {
      const parsed = PhaseRequirementSchema.safeParse(raw);
      if (!parsed.success) {
        blockers.push({ dependency_id: `#${index}`, code: "invalid_requirement", detail: parsed.error.issues.map((i) => `${i.path.join(".")}:${safeIssueMessage(i)}`).join(";") });
        return;
      }
      const r = parsed.data;
      const min = parseSemver(r.min_version)!;
      const max = r.max_version === null ? null : parseSemver(r.max_version);
      if (max !== null && compareSemver(min, max) > 0) {
        blockers.push({ dependency_id: r.dependency_id, code: "invalid_requirement", detail: "min_version_above_max_version" });
        fallbacks.set(r.dependency_id, r.fallback);
        return;
      }
      const found = resolve(r.dependency_id, { min, max }, [], memo);
      if (found.length > 0) {
        blockers.push(...found);
        fallbacks.set(r.dependency_id, r.fallback);
      }
    });
    const seen = new Set<string>();
    const unique = blockers.filter((b) => {
      const k = `${b.dependency_id}|${b.code}|${b.detail}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    unique.sort((a, b) => (a.dependency_id < b.dependency_id ? -1 : a.dependency_id > b.dependency_id ? 1 : a.code < b.code ? -1 : a.code > b.code ? 1 : a.detail < b.detail ? -1 : a.detail > b.detail ? 1 : 0));
    return {
      phase_allowed: unique.length === 0,
      reestimation_required: unique.some((b) => b.code === "changed_after_verification" || b.code === "version_out_of_range"),
      blockers: unique,
      fallbacks: [...fallbacks.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([dependency_id, fallback]) => ({ dependency_id, fallback }))
    };
  }

  it("differensial: den iterative traverseringen gir NOEYAKTIG samme beslutning som den opprinnelige rekursive (600 tilfeldige grafer med sykler, hull, duplikater og intervaller)", () => {
    const rand = prng(8675309);
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
    const versions = ["1.0.0", "1.1.0", "2.0.0"];
    let withCycle = 0;
    let withMissing = 0;
    let blockedCases = 0;
    let allowedCases = 0;
    for (let n = 0; n < 600; n++) {
      const size = 2 + Math.floor(rand() * 8);
      const ids = Array.from({ length: size }, (_, i) => `n${i}`);
      const records: unknown[] = [];
      for (const id of ids) {
        const verified = rand() < 0.8;
        const version = pick(versions);
        const dependsOn = ids.filter((o) => o !== id && rand() < 0.28);
        if (rand() < 0.08) dependsOn.push("ghost");
        const record = rec(id, {
          contract_version: rand() < 0.1 ? pick(versions) : version,
          verified_contract_version: verified ? version : null,
          verified_at: verified ? pick([iso(NOW.getTime() - 5 * day), iso(NOW.getTime() - 100 * day), iso(NOW.getTime() + day)]) : null,
          evidence_ref: rand() < 0.9 ? "ev:1" : null,
          changed_at: rand() < 0.15 ? pick([iso(NOW.getTime() - 50 * day), iso(NOW.getTime() - day)]) : null,
          depends_on: dependsOn
        });
        records.push(record);
        if (rand() < 0.06) records.push({ ...record });
        if (rand() < 0.04) records.push({ dependency_id: id, nonsense: true });
      }
      const requirements: unknown[] = [];
      const fallbackFor = (id: string): FallbackMode => FALLBACK_MODES[id.charCodeAt(1) % FALLBACK_MODES.length]!;
      for (const id of ids) {
        if (rand() < 0.5) requirements.push(req(id, { min_version: pick(versions), max_version: pick([null, "1.1.0", "2.0.0"]), fallback: fallbackFor(id) }));
        if (rand() < 0.1) requirements.push(req(id, { fallback: fallbackFor(id) }));
      }
      if (rand() < 0.05) requirements.push("garbage");
      if (rand() < 0.05) requirements.push(req("ghost", { fallback: fallbackFor("g0") }));
      const options = { now: NOW, ...(rand() < 0.4 ? { max_verification_age_days: pick([7, 60, 365]) } : {}) };
      const got = evaluatePhaseGate(records, requirements, options);
      const want = referenceGate(records, requirements, options);
      expect(JSON.stringify(got), `graf ${n}`).toBe(JSON.stringify(want));
      if (want.blockers.some((b) => b.code === "dependency_cycle")) withCycle += 1;
      if (want.blockers.some((b) => b.code === "missing_dependency")) withMissing += 1;
      if (want.phase_allowed) allowedCases += 1;
      else blockedCases += 1;
    }
    expect(withCycle).toBeGreaterThan(30);
    expect(withMissing).toBeGreaterThan(30);
    expect(blockedCases).toBeGreaterThan(100);
    expect(allowedCases).toBeGreaterThan(20);
  }, 60_000);
});

describe("B-L1/B-W3/B-W4/U16 funding: dypt frosset, bundet til pakke-scopet og ukjent scope er avvist", () => {
  const COMPANY_FUNDING = { billing_scope_type: "company", billing_scope_id: "company:alpha", funding_legal_entity_id: "company:alpha", cost_center: "cc-1", allocation: null };
  const EMPIRE = { kind: "empire", owner_ref: "empire:omega", company_ref: null, access_ref: null } as const;
  const allocation = (): Record<string, unknown> => ({ policy_ref: "policy:p1", approved_by_ref: "user:a1", shares: [{ legal_entity_ref: "company:b", basis_points: 4000 }, { legal_entity_ref: "company:a", basis_points: 6000 }] });
  const empireFunding = { billing_scope_type: "empire", billing_scope_id: "empire:omega", funding_legal_entity_id: null, cost_center: "cc-1", allocation: allocation() };

  it("U16/RB-Q5: allocation.shares[i] er frosset (hele treet), saa en validert fordeling aldri summerer til noe annet enn 10000", () => {
    const d = evaluateJobFunding(empireFunding, EMPIRE);
    expect(d.allowed).toBe(true);
    const f = d.funding!;
    expect(Object.isFrozen(f)).toBe(true);
    expect(Object.isFrozen(f.allocation)).toBe(true);
    expect(Object.isFrozen(f.allocation!.shares)).toBe(true);
    for (const share of f.allocation!.shares) expect(Object.isFrozen(share)).toBe(true);
    expect(Object.isFrozen(f.payers)).toBe(true);
    expect(Object.isFrozen(f.validated_for)).toBe(true);
    expect(() => ((f.allocation!.shares[0] as { basis_points: number }).basis_points = 1)).toThrow(TypeError);
    expect(f.allocation!.shares.reduce((n, s) => n + s.basis_points, 0)).toBe(10_000);
    // Sortert paa enhet, og input er ikke aliasert (en endring i input etter validering slaar ikke gjennom).
    expect(f.allocation!.shares.map((s) => s.legal_entity_ref)).toEqual(["company:a", "company:b"]);
    const input = empireFunding as unknown as { allocation: { shares: Array<{ basis_points: number }> } };
    const before = JSON.stringify(f);
    input.allocation.shares[0]!.basis_points = 1;
    expect(JSON.stringify(f)).toBe(before);
    input.allocation.shares[0]!.basis_points = 4000;
    expect(isValidatedFunding(f)).toBe(true);
  });

  it("RB-W3: validert finansiering er bundet til pakke-scopet: assertFundingMatches godtar kun NOEYAKTIG det scopet (art og alle referanser)", () => {
    const d = evaluateJobFunding(COMPANY_FUNDING, COMPANY);
    expect(d.allowed).toBe(true);
    const f = d.funding!;
    expect(f.validated_for).toEqual(COMPANY);
    expect(assertFundingMatches(f, COMPANY)).toBe(f);
    const mismatches = [
      GLOBAL,
      { ...COMPANY, owner_ref: "company:beta", company_ref: "company:beta" },
      { kind: "restricted", owner_ref: "company:alpha", company_ref: "company:alpha", access_ref: "roleset:r1" },
      { kind: "business_unit", owner_ref: "bu:x", company_ref: "company:alpha", access_ref: null },
      EMPIRE,
      { kind: "evil", owner_ref: "company:alpha", company_ref: "company:alpha", access_ref: null }
    ];
    for (const scope of mismatches) expect(() => assertFundingMatches(f, scope as never), JSON.stringify(scope)).toThrow("funding_scope_mismatch");
    // Ikke-validert finansiering (ren objekt, kopi, forfalsket merke) avvises foer scope sammenlignes.
    for (const forged of [{ ...f }, JSON.parse(JSON.stringify(f)), null, undefined, "x", Object.freeze({ ...f })]) expect(() => assertFundingMatches(forged, COMPANY)).toThrow("funding_not_validated");
    expect(() => requireValidatedFunding({ ...f })).toThrow("funding_not_validated");
    // Hver sealed finansiering har sitt EGET scope: en for en annen pakke gir en annen validated_for.
    const other = evaluateJobFunding({ ...COMPANY_FUNDING, billing_scope_id: "company:beta", funding_legal_entity_id: "company:beta" }, { ...COMPANY, owner_ref: "company:beta", company_ref: "company:beta" });
    expect(other.funding!.validated_for.company_ref).toBe("company:beta");
    expect(() => assertFundingMatches(other.funding, COMPANY)).toThrow("funding_scope_mismatch");
  });

  it("RB-W4: ugyldig/ukjent pakke-scope gir schema_invalid (aldri en stille godkjenning)", () => {
    for (const scope of [{ kind: "tenant", owner_ref: "company:alpha", company_ref: "company:alpha", access_ref: null }, { kind: "company", owner_ref: null, company_ref: null, access_ref: null }, null, undefined, "company", {}]) {
      const d = evaluateJobFunding(COMPANY_FUNDING, scope as never);
      expect(d.allowed, JSON.stringify(scope)).toBe(false);
      expect(d.issues, JSON.stringify(scope)).toEqual([{ code: "schema_invalid", path: "pack_scope", detail: "invalid_pack_scope" }]);
      expect(d.funding).toBeNull();
    }
  });
});
