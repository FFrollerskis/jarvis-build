import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildExpertCacheKey, cacheKeysToInvalidate, type CacheEntry } from "../src/cache-key.ts";
import { CLOSURE_REQUIREMENTS, RECALL_REASONS, evaluateRecallClosure, impactScore, planRecall, type DerivedArtifactRef, type RecallAction, type RecallPlan, type RecallTarget, type UsageEvent } from "../src/recall.ts";
import { NOW, prng } from "./fixtures.ts";

const day = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();
const vid = (label: string): string => `exv1_${createHash("sha256").update(`recall:${label}`).digest("hex")}`;
const V = vid("v1");

const target = (over: Partial<RecallTarget> = {}): RecallTarget => ({ expert_id: "exp-1", version_id: V, risk_class: "high", recalled_at: null, ...over });

let counter = 0;
const ev = (over: Partial<UsageEvent> = {}): UsageEvent => ({
  event_id: `ev-${++counter}`,
  expert_id: "exp-1",
  version_id: V,
  kind: "output",
  action_class: null,
  binding: false,
  risk_class: "low",
  company_ref: "company:a",
  at: iso(NOW.getTime() - day),
  audit_ref: `audit-${counter}`,
  ...over
});
const toolAction = (cls: "A" | "B" | "C" | "D", over: Partial<UsageEvent> = {}): UsageEvent => ev({ kind: "tool_action", action_class: cls, ...over });

const cacheEntry = (version: string, slice: string, company = "company:a"): Pick<CacheEntry<unknown>, "key" | "parts"> => {
  const r = buildExpertCacheKey({
    version_id: version,
    sensitivity: "BUSINESS_CONFIDENTIAL",
    scope: { kind: "company", owner_ref: company, company_ref: company, access_ref: null },
    org: { company_ref: company, empire_ref: null, user_ref: null },
    slice,
    combined: false
  });
  if (!r.ok) throw new Error("fixture");
  return { key: r.key, parts: r.parts };
};

const plan = (events: unknown[] = [], caches: Array<Pick<CacheEntry<unknown>, "key" | "parts">> = [], derived: DerivedArtifactRef[] = [], t: RecallTarget = target()): RecallPlan => planRecall(t, "factual_defect", events, caches, derived, { now: NOW });
const kinds = (p: RecallPlan): string[] => p.actions.map((a) => a.kind);
const only = <K extends RecallAction["kind"]>(p: RecallPlan, kind: K): Array<Extract<RecallAction, { kind: K }>> => p.actions.filter((a): a is Extract<RecallAction, { kind: K }> => a.kind === kind);

describe("K13: rekkefoelgen folger planens trinn - blokker FOERST", () => {
  it("mark_recalled og block_routing_and_loading er de to foerste handlingene, foer noen cache-/artefakt-/konsekvenshandling", () => {
    const p = plan([toolAction("D", { binding: true, risk_class: "high" })], [cacheEntry(V, "summary")], [{ artifact_id: "emb-1", kind: "embedding", version_ids: [V] }]);
    expect(kinds(p).slice(0, 2)).toEqual(["mark_recalled", "block_routing_and_loading"]);
    expect(kinds(p)).toEqual(["mark_recalled", "block_routing_and_loading", "invalidate_cache", "invalidate_derived_artifact", "review_impact", "notify_owner", "create_review_task", "require_replacement_candidate"]);
  });

  it("selv uten noe annet (ingen cacher, ingen bruk) er blokkering og krav om erstatning med, og kun de", () => {
    const p = plan();
    expect(kinds(p)).toEqual(["mark_recalled", "block_routing_and_loading", "require_replacement_candidate"]);
    expect(p.warnings).toEqual(["usage_ledger_empty", "no_caches_listed"]);
  });

  it("erstatning er en KORRIGERT kandidat - aldri mutering paa stedet", () => {
    const [r] = only(plan(), "require_replacement_candidate");
    expect(r).toMatchObject({ kind: "require_replacement_candidate", version_id: V, in_place_mutation: false });
  });

  it("alle seks recall-aarsaker er gyldige og havner i planen", () => {
    expect([...RECALL_REASONS]).toEqual(["security_incident", "factual_defect", "rights_breach", "scope_contamination", "invalid_anchor", "poisoned_source"]);
    for (const reason of RECALL_REASONS) {
      const p = planRecall(target(), reason, [], [], [], { now: NOW });
      expect(p.reason).toBe(reason);
      expect(only(p, "mark_recalled")[0]!.reason).toBe(reason);
    }
  });

  it("audit_query peker paa noeyaktig ekspert og versjon, og lukkekravene er de tre fra planen", () => {
    const p = plan();
    expect(p.audit_query).toEqual({ expert_id: "exp-1", version_id: V });
    expect([...p.closure_requirements]).toEqual(["impact_review_evidenced", "replacement_or_rollback_evidenced", "notifications_evidenced"]);
    // Fiks-runde 1 (B-M6): planen har sin EGEN kopi (ikke den delte, frosne konstanten): en kaller som endrer den paavirker ingen annen plan.
    expect(p.closure_requirements).toEqual(CLOSURE_REQUIREMENTS);
    expect(p.closure_requirements).not.toBe(CLOSURE_REQUIREMENTS);
    expect(Object.isFrozen(CLOSURE_REQUIREMENTS)).toBe(true);
  });
});

describe("K13: cacher og avledede artefakter", () => {
  it("kun versjonens cacher ugyldiggjoeres (alle skiver og org-er), unike og sortert; andre versjoner beroeres ikke", () => {
    const caches = [cacheEntry(V, "summary"), cacheEntry(V, "detail:c-001"), cacheEntry(V, "summary", "company:b"), cacheEntry(vid("v2"), "summary"), cacheEntry(V, "summary")];
    const p = plan([], caches);
    const keys = only(p, "invalidate_cache").map((a) => a.cache_key);
    expect(keys).toEqual(cacheKeysToInvalidate(V, caches));
    expect(keys).toHaveLength(3);
    expect(keys).not.toContain(caches[3]!.key);
    expect(p.warnings).not.toContain("no_caches_listed");
  });

  it("avledede artefakter som hviler paa versjonen (alene eller sammen med andre) ugyldiggjoeres, andre ikke; unike og sortert paa id", () => {
    const derived: DerivedArtifactRef[] = [
      { artifact_id: "z-summary", kind: "summary", version_ids: [V] },
      { artifact_id: "a-bundle", kind: "export_bundle", version_ids: [vid("v0"), V] },
      { artifact_id: "other", kind: "embedding", version_ids: [vid("v2")] },
      { artifact_id: "a-bundle", kind: "export_bundle", version_ids: [V] }
    ];
    const actions = only(plan([], [], derived), "invalidate_derived_artifact");
    expect(actions.map((a) => [a.artifact_id, a.artifact_kind])).toEqual([["a-bundle", "export_bundle"], ["z-summary", "summary"]]);
  });
});

describe("K13: impact-rangering (risiko x bruk)", () => {
  it("score er produktet av risiko, type, handlingsklasse, bindende (x2) og bruk-etter-recall (x4)", () => {
    expect(impactScore(ev({ risk_class: "low", kind: "output" }), false)).toBe(1);
    expect(impactScore(ev({ risk_class: "medium", kind: "output" }), false)).toBe(3);
    expect(impactScore(ev({ risk_class: "high", kind: "output" }), false)).toBe(9);
    expect(impactScore(ev({ kind: "recommendation" }), false)).toBe(2);
    expect(impactScore(ev({ kind: "decision" }), false)).toBe(4);
    expect(impactScore(toolAction("A"), false)).toBe(5);
    expect(impactScore(toolAction("B"), false)).toBe(10);
    expect(impactScore(toolAction("C"), false)).toBe(20);
    expect(impactScore(toolAction("D"), false)).toBe(40);
    expect(impactScore(toolAction("D", { binding: true }), false)).toBe(80);
    expect(impactScore(toolAction("D", { binding: true, risk_class: "high" }), false)).toBe(720);
    expect(impactScore(ev(), true)).toBe(4);
  });

  it("score er monoton i hver faktor (egenskapstest, fast seed)", () => {
    const rand = prng(7);
    const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;
    const risks = ["low", "medium", "high"] as const;
    const classes = ["A", "B", "C", "D"] as const;
    for (let i = 0; i < 400; i++) {
      const base = toolAction(pick(classes), { risk_class: pick(risks), binding: rand() < 0.5 });
      const s = impactScore(base, false);
      expect(impactScore(base, true)).toBeGreaterThan(s);
      if (base.risk_class !== "high") expect(impactScore({ ...base, risk_class: base.risk_class === "low" ? "medium" : "high" }, false)).toBeGreaterThan(s);
      if (!base.binding) expect(impactScore({ ...base, binding: true }, false)).toBeGreaterThan(s);
      if (base.action_class !== "D") expect(impactScore({ ...base, action_class: ({ A: "B", B: "C", C: "D" } as const)[base.action_class as "A" | "B" | "C"] }, false)).toBeGreaterThan(s);
    }
  });

  it("rangering: kritisk foer hoey foer normal, deretter score, nyere foer eldre, saa id; rank er 1..n", () => {
    const events = [
      ev({ event_id: "low-output", risk_class: "low", at: iso(NOW.getTime() - 5 * day) }),
      ev({ event_id: "high-decision", kind: "decision", risk_class: "high", at: iso(NOW.getTime() - 4 * day) }),
      toolAction("D", { event_id: "bind-d", binding: true, risk_class: "high", at: iso(NOW.getTime() - 3 * day) }),
      toolAction("C", { event_id: "class-c", at: iso(NOW.getTime() - 2 * day) }),
      ev({ event_id: "low-output-newer", risk_class: "low", at: iso(NOW.getTime() - 1 * day) }),
      toolAction("A", { event_id: "class-a", at: iso(NOW.getTime() - 6 * day) })
    ];
    const p = plan(events);
    expect(p.impacted.map((r) => r.event_id)).toEqual(["bind-d", "high-decision", "class-c", "class-a", "low-output-newer", "low-output"]);
    expect(p.impacted.map((r) => r.rank)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(p.impacted.map((r) => r.priority)).toEqual(["critical", "high", "high", "normal", "normal", "normal"]);
    // class-a (score 5) rangerer over lav output (score 1); nyere output foer eldre output ved lik score.
    expect(p.impacted.find((r) => r.event_id === "bind-d")!.flags).toEqual(["binding_action", "class_d_action", "high_risk"]);
  });

  it("er rekkefoelgen paa input irrelevant (permutasjoner gir identisk plan)", () => {
    const events = [ev({ event_id: "e1" }), toolAction("D", { event_id: "e2", binding: true }), ev({ event_id: "e3", kind: "decision", risk_class: "high" }), toolAction("C", { event_id: "e4" })];
    const baseline = JSON.stringify(plan(events));
    const rand = prng(3);
    for (let i = 0; i < 50; i++) expect(JSON.stringify(plan([...events].sort(() => rand() - 0.5)))).toBe(baseline);
  });

  it("bruk ETTER recall er alltid kritisk og flagges (blokkeringen lekker)", () => {
    const recalledAt = iso(NOW.getTime() - 2 * day);
    const p = plan([ev({ event_id: "before", at: iso(NOW.getTime() - 3 * day) }), ev({ event_id: "after", at: iso(NOW.getTime() - day) }), ev({ event_id: "same-ms", at: recalledAt })], [], [], target({ recalled_at: recalledAt }));
    const after = p.impacted.find((r) => r.event_id === "after")!;
    expect(after.priority).toBe("critical");
    expect(after.flags).toContain("used_after_recall");
    expect(after.rank).toBe(1);
    expect(p.impacted.find((r) => r.event_id === "before")!.flags).toEqual([]);
    expect(p.impacted.find((r) => r.event_id === "same-ms")!.flags).toEqual([]);
  });

  it("uten kjent recall-tidspunkt er `now` grensen (en hendelse i fremtiden er ikke mulig, ingen falske flagg)", () => {
    const p = plan([ev({ event_id: "recent", at: iso(NOW.getTime() - 1000) })]);
    expect(p.impacted[0]!.flags).toEqual([]);
  });
});

describe("K13: varsling og review-oppgaver", () => {
  it("en varsling per selskap (null = uten selskap) med antall, review-antall og hoeyeste prioritet; sortert paa prioritet", () => {
    const events = [
      ev({ event_id: "a1", company_ref: "company:a" }),
      toolAction("D", { event_id: "a2", company_ref: "company:a", binding: true, risk_class: "high" }),
      ev({ event_id: "b1", company_ref: "company:b", kind: "decision", risk_class: "high" }),
      ev({ event_id: "n1", company_ref: null }),
      ev({ event_id: "c1", company_ref: "company:c" })
    ];
    const notifies = only(plan(events), "notify_owner");
    expect(notifies.map((n) => [n.company_ref, n.event_count, n.review_task_count, n.max_priority])).toEqual([
      ["company:a", 2, 1, "critical"],
      ["company:b", 1, 1, "high"],
      [null, 1, 0, "normal"],
      ["company:c", 1, 0, "normal"]
    ]);
  });

  it("review-oppgave kun for kritisk/hoey; normal faar ingen oppgave men er med i konsekvenslisten", () => {
    const p = plan([ev({ event_id: "normal" }), toolAction("C", { event_id: "high" }), toolAction("D", { event_id: "crit", binding: true })]);
    expect(only(p, "create_review_task").map((t) => [t.event_id, t.priority])).toEqual([["crit", "critical"], ["high", "high"]]);
    expect(p.impacted.map((r) => r.event_id)).toContain("normal");
  });

  it("review_impact finnes for HVER konsekvens, i rangert rekkefoelge", () => {
    const p = plan([ev({ event_id: "x1" }), toolAction("D", { event_id: "x2", binding: true }), ev({ event_id: "x3", kind: "decision" })]);
    expect(only(p, "review_impact").map((a) => [a.event_id, a.rank])).toEqual(p.impacted.map((r) => [r.event_id, r.rank]));
  });
});

describe("K13: bruksregisteret - kun denne versjonen, uten duplikater, ugyldige innslag meldes", () => {
  it("hendelser for andre versjoner/eksperter ignoreres, og en IDENTISK gjentatt rad (samme event_id og innhold) telles en gang", () => {
    const mine = ev({ event_id: "mine" });
    // F-B7 (fiks-runde 2): en hendelse med RIKTIG versjon men feil ekspert ignoreres ikke lenger stille (den meldes som ugyldig innslag; se recall-fix2.test.ts). Her er `other-expert` en annen ekspert OG en annen versjon.
    const p = plan([mine, { ...mine }, ev({ event_id: "other-version", version_id: vid("v2") }), ev({ event_id: "other-expert", expert_id: "exp-2", version_id: vid("v2") })]);
    expect(p.impacted.map((r) => r.event_id)).toEqual(["mine"]);
    expect(p.invalid_events).toEqual([]);
  });

  it("ugyldige innslag kastes ikke og skjules ikke: de meldes med indeks og aarsak + advarsel, og blokkerer lukking", () => {
    const p = plan([ev({ event_id: "ok" }), { not: "an event" }, { ...ev({ event_id: "bad-binding" }), binding: true }, null, { ...toolAction("D", { event_id: "x" }), action_class: null }]);
    expect(p.impacted.map((r) => r.event_id)).toEqual(["ok"]);
    expect(p.invalid_events.map((i) => i.index)).toEqual([1, 2, 3, 4]);
    expect(p.invalid_events[2]!.issues.length).toBeGreaterThan(0);
    expect(p.warnings).toContain("invalid_usage_events");
    const closure = evaluateRecallClosure(p, { reviewed_event_ids: [], replacement_or_rollback_evidenced: true, notified_company_refs: ["company:a"] });
    expect(closure.can_close).toBe(false);
    expect(closure.missing.filter((m) => m.detail.startsWith("invalid_event:")).map((m) => m.detail)).toEqual(["invalid_event:1", "invalid_event:2", "invalid_event:3", "invalid_event:4"]);
  });

  it("schemaet er strengt: ukjente felt, binding uten verktoyhandling og handlingsklasse paa en ikke-handling avvises", () => {
    const p = plan([{ ...ev({ event_id: "x" }), extra: 1 }, ev({ event_id: "y", binding: true }), ev({ event_id: "z", action_class: "A" })]);
    expect(p.invalid_events.map((i) => i.index)).toEqual([0, 1, 2]);
    expect(p.impacted).toEqual([]);
  });

  it("tom bruksliste gir en synlig advarsel (aldri tolket som 'ingen konsekvens')", () => {
    expect(plan([]).warnings).toContain("usage_ledger_empty");
    expect(plan([ev()]).warnings).not.toContain("usage_ledger_empty");
  });
});

describe("K13: IDEMPOTENT (samme input gir samme plan, og gjentatt utfoerelse har ingen virkning)", () => {
  const events = [toolAction("D", { event_id: "i1", binding: true, risk_class: "high" }), ev({ event_id: "i2", kind: "decision" }), ev({ event_id: "i3", company_ref: "company:b" })];
  const caches = [cacheEntry(V, "summary"), cacheEntry(V, "detail:c-001")];
  const derived: DerivedArtifactRef[] = [{ artifact_id: "emb-1", kind: "embedding", version_ids: [V] }];

  it("to planlegginger gir identisk plan, og input muteres ikke", () => {
    const frozenEvents = Object.freeze(events.map((e) => Object.freeze({ ...e })));
    const a = planRecall(target(), "poisoned_source", frozenEvents, Object.freeze(caches), Object.freeze(derived), { now: NOW });
    const b = planRecall(target(), "poisoned_source", frozenEvents, Object.freeze(caches), Object.freeze(derived), { now: NOW });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it("re-planlegging etter at versjonen er merket recalled gir samme handlinger (kun already_recalled endres)", () => {
    const first = plan(events, caches, derived);
    const second = plan(events, caches, derived, target({ recalled_at: NOW.toISOString() }));
    expect(only(second, "mark_recalled")[0]!.already_recalled).toBe(true);
    expect(only(first, "mark_recalled")[0]!.already_recalled).toBe(false);
    const strip = (p: RecallPlan): unknown[] => p.actions.map((a) => (a.kind === "mark_recalled" ? { ...a, already_recalled: null } : a));
    expect(strip(second)).toEqual(strip(first));
    expect(second.impacted).toEqual(first.impacted);
  });

  it("idempotensnoekler er unike i planen, stabile mellom kjoeringer og avhengige av versjonen", () => {
    const p = plan(events, caches, derived);
    const keys = p.actions.map((a) => a.idempotency_key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const k of keys) expect(k).toMatch(/^[a-f0-9]{32}$/);
    expect(plan(events, caches, derived).actions.map((a) => a.idempotency_key)).toEqual(keys);
    const other = planRecall(target({ version_id: vid("v9") }), "factual_defect", [], [], [], { now: NOW });
    expect(other.actions.map((a) => a.idempotency_key).filter((k) => keys.includes(k))).toEqual([]);
  });

  it("aa utfoere planen to ganger (simulert, nøkkel-basert lager) er det samme som aa utfoere den en gang", () => {
    const p = plan(events, caches, derived);
    const applied = new Map<string, RecallAction>();
    const apply = (plan_: RecallPlan): number => {
      let effects = 0;
      for (const a of plan_.actions) {
        if (applied.has(a.idempotency_key)) continue;
        applied.set(a.idempotency_key, a);
        effects += 1;
      }
      return effects;
    };
    const first = apply(p);
    expect(first).toBe(p.actions.length);
    expect(apply(p)).toBe(0);
    expect(apply(plan(events, caches, derived))).toBe(0);
  });
});

describe("K13: lukking krever evidens (plan kap. 17 trinn 8)", () => {
  const events = [toolAction("D", { event_id: "k1", binding: true, risk_class: "high", company_ref: "company:a" }), toolAction("C", { event_id: "k2", company_ref: "company:b" }), ev({ event_id: "k3", company_ref: "company:a" })];
  const p = plan(events);

  it("full evidens lukker; mangel paa hvert krav gir ikke lukket, med detalj", () => {
    expect(evaluateRecallClosure(p, { reviewed_event_ids: ["k1", "k2"], replacement_or_rollback_evidenced: true, notified_company_refs: ["company:a", "company:b"] })).toEqual({ can_close: true, missing: [] });
    expect(evaluateRecallClosure(p, { reviewed_event_ids: ["k1"], replacement_or_rollback_evidenced: true, notified_company_refs: ["company:a", "company:b"] }).missing).toEqual([{ requirement: "impact_review_evidenced", detail: "k2" }]);
    expect(evaluateRecallClosure(p, { reviewed_event_ids: ["k1", "k2"], replacement_or_rollback_evidenced: false, notified_company_refs: ["company:a", "company:b"] }).missing).toEqual([{ requirement: "replacement_or_rollback_evidenced", detail: V }]);
    expect(evaluateRecallClosure(p, { reviewed_event_ids: ["k1", "k2"], replacement_or_rollback_evidenced: true, notified_company_refs: ["company:a"] }).missing).toEqual([{ requirement: "notifications_evidenced", detail: "company:b" }]);
    const none = evaluateRecallClosure(p, { reviewed_event_ids: [], replacement_or_rollback_evidenced: false, notified_company_refs: [] });
    expect(none.can_close).toBe(false);
    expect(new Set(none.missing.map((m) => m.requirement))).toEqual(new Set(CLOSURE_REQUIREMENTS));
  });

  it("en recall uten konsekvenser kan lukkes naar erstatning er evidensert OG det er bekreftet at bruksregisteret er tomt (tom bruksliste er en advarsel i planen)", () => {
    const empty = plan();
    expect(empty.warnings).toContain("usage_ledger_empty");
    // Fiks-runde 1 (B-M5): uten bekreftelse er en tom liste ikke nok (kan vaere en feilet henting).
    expect(evaluateRecallClosure(empty, { reviewed_event_ids: [], replacement_or_rollback_evidenced: true, notified_company_refs: [] })).toEqual({ can_close: false, missing: [{ requirement: "impact_review_evidenced", detail: "usage_ledger_empty_not_confirmed" }] });
    expect(evaluateRecallClosure(empty, { reviewed_event_ids: [], replacement_or_rollback_evidenced: true, notified_company_refs: [], ledger_confirmed_empty: true }).can_close).toBe(true);
  });

  it("varsel til selskap uten selskapsreferanse (null) krever null i evidensen", () => {
    const p2 = plan([ev({ event_id: "z1", company_ref: null })]);
    expect(evaluateRecallClosure(p2, { reviewed_event_ids: [], replacement_or_rollback_evidenced: true, notified_company_refs: ["company:a"] }).missing).toEqual([{ requirement: "notifications_evidenced", detail: "unscoped" }]);
    expect(evaluateRecallClosure(p2, { reviewed_event_ids: [], replacement_or_rollback_evidenced: true, notified_company_refs: [null] }).can_close).toBe(true);
  });
});
