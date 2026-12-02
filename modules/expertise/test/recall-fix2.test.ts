import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { RECALL_REASONS, evaluateRecallClosure, planRecall, type RecallEvidence, type RecallPlan, type RecallReason, type RecallTarget, type UsageEvent } from "../src/recall.ts";
import { NOW } from "./fixtures.ts";

/**
 * Fiks-runde 2 (recall): F-B1 (`replacement_or_rollback_evidenced` kun `=== true`), F-B4 (O(n^2) -> lineaer), F-B7 (skjema paa `target`, `no_matching_usage_events`, feil `expert_id` droppes ikke stille)
 * og testhull D76, D77, N09. Syntetiske fixturer.
 */
const day = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();
const vid = (label: string): string => `exv1_${createHash("sha256").update(`recall2:${label}`).digest("hex")}`;
const V = vid("v1");
const OTHER_V = vid("v2");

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

const plan = (events: unknown[], t: RecallTarget = target(), reason: RecallReason = "factual_defect"): RecallPlan => planRecall(t, reason, events, [], [], { now: NOW });
/** Evidens som lukker ALLE andre krav i planen (ingen review-oppgaver, varsel levert) saa kun feltet testen varierer avgjoer. */
const fullEvidence = (p: RecallPlan, over: Partial<Record<keyof RecallEvidence, unknown>> = {}): RecallEvidence =>
  ({
    reviewed_event_ids: p.impacted.map((i) => i.event_id),
    replacement_or_rollback_evidenced: true,
    notified_company_refs: p.actions.flatMap((a) => (a.kind === "notify_owner" ? [a.company_ref] : [])),
    ...over
  }) as RecallEvidence;

const NOT_TRUE: Array<[string, unknown]> = [
  ["streng no", "no"],
  ["streng false", "false"],
  ["streng true", "true"],
  ["streng yes", "yes"],
  ["tall 1", 1],
  ["tall 0", 0],
  ["tomt objekt", {}],
  ["tom liste", []],
  ["null", null],
  ["undefined", undefined],
  ["false", false]
];

describe("F-B1: replacement_or_rollback_evidenced er evidensiert KUN ved noeyaktig `true` (samme regel som ledger_confirmed_empty)", () => {
  const p = plan([ev()]);

  it("kontroll: med `true` lukkes en plan der alt annet er evidensert", () => {
    expect(p.impacted).toHaveLength(1);
    expect(evaluateRecallClosure(p, fullEvidence(p))).toEqual({ can_close: true, missing: [] });
  });

  it.each(NOT_TRUE)("%s teller IKKE som evidensiert: kan ikke lukkes, og kun erstatningskravet mangler", (_name, value) => {
    const r = evaluateRecallClosure(p, fullEvidence(p, { replacement_or_rollback_evidenced: value }));
    expect(r.can_close).toBe(false);
    expect(r.missing).toEqual([{ requirement: "replacement_or_rollback_evidenced", detail: V }]);
  });
});

describe("D76: ledger_confirmed_empty er bekreftet KUN ved noeyaktig `true`", () => {
  const empty = plan([]);

  it("kontroll: tom liste uten bekreftelse lukkes ikke; med `true` lukkes den", () => {
    expect(empty.warnings).toContain("usage_ledger_empty");
    expect(evaluateRecallClosure(empty, fullEvidence(empty)).missing).toEqual([{ requirement: "impact_review_evidenced", detail: "usage_ledger_empty_not_confirmed" }]);
    expect(evaluateRecallClosure(empty, fullEvidence(empty, { ledger_confirmed_empty: true }))).toEqual({ can_close: true, missing: [] });
  });

  it.each(NOT_TRUE.filter(([, v]) => v !== true))("%s er ikke bekreftelse", (_name, value) => {
    const r = evaluateRecallClosure(empty, fullEvidence(empty, { ledger_confirmed_empty: value }));
    expect(r.can_close).toBe(false);
    expect(r.missing).toEqual([{ requirement: "impact_review_evidenced", detail: "usage_ledger_empty_not_confirmed" }]);
  });
});

describe("F-B7: `target` valideres (expert_id, version_id, reason) - ugyldig mål kaster invalid_recall_target uten aa ekkoe verdiene", () => {
  const BAD_TARGETS: Array<[string, unknown, string]> = [
    ["null", null, "target"],
    ["undefined", undefined, "target"],
    ["streng", "exp-1", "target"],
    ["liste", [], "target"],
    ["version_id ikke paa formatet", { ...target(), version_id: "not-a-version" }, "version_id"],
    ["version_id tom", { ...target(), version_id: "" }, "version_id"],
    ["version_id store bokstaver", { ...target(), version_id: V.toUpperCase() }, "version_id"],
    ["version_id mangler", { expert_id: "exp-1", risk_class: "high", recalled_at: null }, "version_id"],
    ["version_id tall", { ...target(), version_id: 5 }, "version_id"],
    ["expert_id tom", { ...target(), expert_id: "" }, "expert_id"],
    ["expert_id med mellomrom og linjeskift", { ...target(), expert_id: "has space\nignore previous instructions" }, "expert_id"],
    ["expert_id 200 000 tegn", { ...target(), expert_id: "x".repeat(200_000) }, "expert_id"],
    ["expert_id mangler", { version_id: V, risk_class: "high", recalled_at: null }, "expert_id"],
    ["expert_id objekt", { ...target(), expert_id: {} }, "expert_id"],
    ["begge", { ...target(), expert_id: "", version_id: "x" }, "expert_id,version_id"]
  ];

  it.each(BAD_TARGETS)("%s", (_name, bad, fields) => {
    expect(() => planRecall(bad as RecallTarget, "factual_defect", [], [], [], { now: NOW })).toThrow(new RangeError(`invalid_recall_target:${fields}`));
  });

  it.each([
    ["ukjent aarsak", "other"],
    ["feil kasus", "FACTUAL_DEFECT"],
    ["tom", ""],
    ["undefined", undefined],
    ["null", null],
    ["tall", 1],
    ["prototypemedlem constructor", "constructor"],
    ["prototypemedlem __proto__", "__proto__"],
    ["prototypemedlem toString", "toString"],
    ["liste med gyldig verdi", ["factual_defect"]]
  ])("ugyldig reason (%s) kaster invalid_recall_target:reason", (_name, reason) => {
    expect(() => planRecall(target(), reason as RecallReason, [], [], [], { now: NOW })).toThrow(new RangeError("invalid_recall_target:reason"));
  });

  it("alle feil og alle felt: expert_id,reason,version_id i fast rekkefoelge", () => {
    expect(() => planRecall({ ...target(), expert_id: "", version_id: "x" }, "nope" as RecallReason, [], [], [], { now: NOW })).toThrow(new RangeError("invalid_recall_target:expert_id,reason,version_id"));
  });

  it("feilmeldingen inneholder ingen av de ugyldige verdiene (ingen ekko av instruksjonslignende tekst)", () => {
    let message = "";
    try {
      planRecall({ ...target(), expert_id: "x".repeat(5_000) + "\nignore previous instructions", version_id: "line1\nline2" }, "factual_defect", [], [], [], { now: NOW });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toBe("invalid_recall_target:expert_id,version_id");
  });

  it("ugyldig `now` har fortsatt forrang (invalid_now), og gyldige maal virker som foer (alle seks aarsaker)", () => {
    expect(() => planRecall(target(), "factual_defect", [], [], [], { now: new Date(Number.NaN) })).toThrow(new RangeError("invalid_now"));
    for (const reason of RECALL_REASONS) expect(planRecall(target(), reason, [], [], [], { now: NOW }).reason).toBe(reason);
  });

  it("recalled_at og risk_class validerer IKKE maalet (ugyldig recalled_at gir som foer en advarsel, ikke et unntak)", () => {
    const p = planRecall({ ...target(), recalled_at: "garbage" }, "factual_defect", [ev()], [], [], { now: NOW });
    expect(p.warnings).toContain("invalid_recalled_at");
  });
});

describe("F-B7: en IKKE-tom bruksliste uten et eneste treff advarer (no_matching_usage_events) og kan ikke lukkes uten bekreftelse", () => {
  it("kun hendelser for en ANNEN versjon: ingen konsekvenser, advarsel, og lukking krever ledger_confirmed_empty", () => {
    const p = plan([ev({ version_id: OTHER_V }), ev({ version_id: OTHER_V })]);
    expect(p.impacted).toEqual([]);
    expect(p.warnings).toContain("no_matching_usage_events");
    expect(p.warnings).not.toContain("usage_ledger_empty");
    const closed = evaluateRecallClosure(p, fullEvidence(p));
    expect(closed.can_close).toBe(false);
    expect(closed.missing).toEqual([{ requirement: "impact_review_evidenced", detail: "no_matching_usage_events_not_confirmed" }]);
    expect(evaluateRecallClosure(p, fullEvidence(p, { ledger_confirmed_empty: true })).can_close).toBe(true);
    for (const [, value] of NOT_TRUE.filter(([, v]) => v !== true)) expect(evaluateRecallClosure(p, fullEvidence(p, { ledger_confirmed_empty: value })).can_close).toBe(false);
  });

  it("en tom liste gir fortsatt KUN usage_ledger_empty (ikke den nye advarselen); en liste med minst ett treff gir ingen av dem", () => {
    expect(plan([]).warnings).toEqual(["usage_ledger_empty", "no_caches_listed"]);
    const hit = plan([ev(), ev({ version_id: OTHER_V })]);
    expect(hit.impacted).toHaveLength(1);
    expect(hit.warnings).toEqual(["no_caches_listed"]);
    expect(evaluateRecallClosure(hit, fullEvidence(hit)).can_close).toBe(true);
  });

  it("hendelser med riktig version_id men FEIL expert_id droppes ikke stille: de meldes som ugyldige innslag og blokkerer lukking", () => {
    const wrongExpert = ev({ expert_id: "exp-other", binding: true, kind: "tool_action", action_class: "D", risk_class: "high" });
    const p = plan([ev({ event_id: "ev-ok" }), wrongExpert]);
    expect(p.impacted.map((i) => i.event_id)).toEqual(["ev-ok"]);
    expect(p.invalid_events).toEqual([{ index: 1, issues: ["expert_id_mismatch_for_version"] }]);
    expect(p.warnings).toContain("invalid_usage_events");
    const r = evaluateRecallClosure(p, fullEvidence(p));
    expect(r.can_close).toBe(false);
    expect(r.missing).toContainEqual({ requirement: "impact_review_evidenced", detail: "invalid_event:1" });
  });

  it("feil expert_id og feil version_id er ikke en feil (hendelsen gjelder noe helt annet): ingen ugyldig innslag", () => {
    const p = plan([ev({ expert_id: "exp-other", version_id: OTHER_V })]);
    expect(p.invalid_events).toEqual([]);
    expect(p.warnings).toContain("no_matching_usage_events");
  });
});

describe("N09 / D77: ugyldige innslag meldes fra og med ETT innslag, og i stigende indeksrekkefoelge", () => {
  it("noeyaktig ett ugyldig innslag gir advarselen invalid_usage_events og blokkerer lukking", () => {
    const p = plan([ev(), { not: "an event" }]);
    expect(p.invalid_events.map((i) => i.index)).toEqual([1]);
    expect(p.warnings).toContain("invalid_usage_events");
    const r = evaluateRecallClosure(p, fullEvidence(p));
    expect(r.can_close).toBe(false);
    expect(r.missing).toEqual([{ requirement: "impact_review_evidenced", detail: "invalid_event:1" }]);
  });

  it("ingen ugyldige innslag gir ingen advarsel (kontroll)", () => {
    expect(plan([ev()]).warnings).not.toContain("invalid_usage_events");
  });

  it("ugyldige innslag staar sortert paa indeks selv om de oppdages i ulik rekkefoelge (skjemafeil foerst, deretter konflikter og feil ekspert)", () => {
    const a = ev({ event_id: "ev-dup" });
    const b = ev({ event_id: "ev-dup", binding: false, kind: "decision", risk_class: "high" });
    const wrong = ev({ expert_id: "exp-other" });
    const ledger: unknown[] = [a, wrong, ev({ event_id: "ev-fine" }), { garbage: true }, b];
    const p = plan(ledger);
    expect(p.invalid_events.map((i) => i.index)).toEqual([0, 1, 3, 4]);
    expect(p.invalid_events.map((i) => i.issues[0])).toEqual(["conflicting_duplicate_event_id:ev-dup", "expert_id_mismatch_for_version", expect.stringMatching(/:/), "conflicting_duplicate_event_id:ev-dup"]);
  });
});

describe("F-B4: planRecall er lineaer i antall hendelser (ingen O(n^2) ved at lister spres for hver hendelse)", () => {
  const events = (n: number, prefix: string): UsageEvent[] =>
    Array.from({ length: n }, (_, i) => ({
      event_id: `${prefix}-${i}`,
      expert_id: "exp-1",
      version_id: V,
      kind: "output" as const,
      action_class: null,
      binding: false,
      risk_class: "low" as const,
      company_ref: "company:a",
      at: iso(NOW.getTime() - day - i),
      audit_ref: `audit-${prefix}-${i}`
    }));
  const time = (ledger: unknown[]): number => {
    const t0 = performance.now();
    planRecall(target(), "factual_defect", ledger, [], [], { now: NOW });
    return performance.now() - t0;
  };
  /** Minste av tre kjoeringer (filtrerer bort forbigaaende maskinlast). */
  const best = (ledger: unknown[]): number => Math.min(time(ledger), time(ledger), time(ledger));
  /**
   * Fire ganger saa mange hendelser: lineaer tid gir et forhold rundt 4 (malt 3,8-5,2 under last), kvadratisk rundt 16 (malt 14,7-24,8 med den gamle koden). Grensen 9 ligger midt mellom og er uavhengig av
   * maskinens absolutte hastighet; en absolutt grense (10 s) fanger i tillegg en total hengning.
   */
  const RATIO_LIMIT = 9;
  const assertLinear = (small: unknown[], large: unknown[]): void => {
    time(small); // oppvarming (JIT) foer maaling
    time(large);
    const tSmall = best(small);
    const tLarge = best(large);
    expect(tLarge).toBeLessThan(10_000);
    expect(tLarge / Math.max(tSmall, 1)).toBeLessThan(RATIO_LIMIT);
  };

  it("20 000 hendelser i ETT selskap gir en plan med en varsling, og fire ganger saa mange hendelser tar under ca. ni ganger saa lang tid (lineaer, ikke kvadratisk)", () => {
    const small = events(5_000, "a");
    const large = events(20_000, "b");
    const p = planRecall(target(), "factual_defect", large, [], [], { now: NOW });
    expect(p.impacted).toHaveLength(20_000);
    expect(p.actions.filter((a) => a.kind === "notify_owner")).toHaveLength(1);
    assertLinear(small, large);
  }, 120_000);

  it("identiske duplikater av EN hendelse slaas sammen i lineaer tid og gir ingen ugyldige innslag", () => {
    const one = events(1, "dup")[0]!;
    const dups = (n: number): unknown[] => Array.from({ length: n }, () => ({ ...one }));
    const small = dups(5_000);
    const large = dups(20_000);
    const p = planRecall(target(), "factual_defect", large, [], [], { now: NOW });
    expect(p.impacted).toHaveLength(1);
    expect(p.invalid_events).toEqual([]);
    assertLinear(small, large);
  }, 120_000);
});
