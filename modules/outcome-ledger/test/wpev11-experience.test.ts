import { describe, expect, it } from "vitest";
import {
  OUTCOME_CLAIMS,
  OUTCOME_REVIEW_CANDIDATE_MIN_CONTROLLED_IMPROVED,
  OUTCOME_TRUST_SIGNALS,
  OutcomeTrackRecordSchema,
  type OutcomeAssessment,
  type OutcomeClaim,
  type OutcomeState,
  type OutcomeStrategyKey,
  type OutcomeTrustSignal
} from "@jarvis/contracts";
import * as barrel from "../src/index.ts";
import * as writer from "../src/writer.ts";
import { buildTrackRecord, trustSignalOf, type ExperienceItem } from "../src/experience.ts";
import { identifierHits, isTestPath, readFiles } from "./support/ast.ts";

/**
 * WP-EV11 punkt 5: erfaringsmotoren er RÅDGIVENDE. Tillit kan bare senkes av observerte negative utfall; `review_candidate` krever minst tre KONTROLLERTE `improved` og ingen negative; ingenting i systemet leser historikken for å endre
 * budsjett, autonominivå, modellvei, porter eller terskler (kildevakt: ingen produksjonskode utenfor modulen og kontrakten bruker den).
 */

const KEY: OutcomeStrategyKey = { domain: "ads", decision_kind: "ad_variant_test", strategy_key: "creative" };
const RANK: Record<OutcomeTrustSignal, number> = { lower: 0, hold: 1, review_candidate: 2 };

const assessment = (claim: OutcomeClaim, controlled: boolean): OutcomeAssessment => ({
  claim,
  reason: controlled ? "controlled_effect" : "method_not_controlled",
  causal_confidence: controlled ? "high" : "low",
  controlled,
  effect: null
});
const item = (claim: OutcomeClaim, controlled = false, state: OutcomeState = "SUCCESS"): ExperienceItem => ({ assessment: assessment(claim, controlled), outcome_state: state });

const controlledImproved = (n: number): ExperienceItem[] => Array.from({ length: n }, () => item("improved", true));
const signalOf = (items: readonly ExperienceItem[]): OutcomeTrustSignal => buildTrackRecord(KEY, items).trust_signal;

describe("trustSignalOf: sannhetstabell", () => {
  it("er pinnet: tre kontrollerte improved er terskelen", () => {
    expect(OUTCOME_REVIEW_CANDIDATE_MIN_CONTROLLED_IMPROVED).toBe(3);
    expect([...OUTCOME_TRUST_SIGNALS]).toEqual(["lower", "hold", "review_candidate"]);
  });

  it.each([
    [0, 0, "hold"],
    [1, 0, "hold"],
    [2, 0, "hold"],
    [3, 0, "review_candidate"],
    [4, 0, "review_candidate"],
    [1000, 0, "review_candidate"],
    [0, 1, "lower"],
    [2, 1, "lower"],
    [3, 1, "lower"],
    [1000, 1, "lower"],
    [3, 1000, "lower"]
  ] as const)("kontrollerte improved=%i, negative=%i gir %s", (improved, negative, expected) => {
    expect(trustSignalOf(improved, negative)).toBe(expected);
  });

  it("alle kombinasjoner 0..8 x 0..5 følger regelen: negativ gir lower, ellers minst tre kontrollerte gir review_candidate, ellers hold", () => {
    const violations: string[] = [];
    for (let improved = 0; improved <= 8; improved += 1) {
      for (let negative = 0; negative <= 5; negative += 1) {
        const expected: OutcomeTrustSignal = negative > 0 ? "lower" : improved >= 3 ? "review_candidate" : "hold";
        if (trustSignalOf(improved, negative) !== expected) violations.push(`${improved}/${negative}`);
      }
    }
    expect(violations).toEqual([]);
  });
});

describe("buildTrackRecord", () => {
  it("tom historikk: ingen observasjoner, alle tellere 0 og hold", () => {
    const r = buildTrackRecord(KEY, []);
    expect(r).toEqual({ key: KEY, observations: 0, claims: { improved: 0, worsened: 0, no_detectable_change: 0, observed_after: 0, insufficient_evidence: 0 }, controlled_improved: 0, negative_observed: 0, trust_signal: "hold" });
  });

  it("teller hver påstand, og resultatet består kontraktens strenge skjema", () => {
    const items = [item("improved", true), item("improved", false), item("worsened", true), item("no_detectable_change", true), item("observed_after"), item("observed_after"), item("insufficient_evidence")];
    const r = buildTrackRecord(KEY, items);
    expect(r.observations).toBe(7);
    expect(r.claims).toEqual({ improved: 2, worsened: 1, no_detectable_change: 1, observed_after: 2, insufficient_evidence: 1 });
    expect(r.controlled_improved).toBe(1);
    expect(r.negative_observed).toBe(1);
    expect(OutcomeTrackRecordSchema.parse(r)).toEqual(r);
    // en ukjent eller ekstra nøkkel (f.eks. et «budsjett») avvises av skjemaet
    expect(OutcomeTrackRecordSchema.safeParse({ ...r, budget_delta: 10 }).success).toBe(false);
    expect(OutcomeTrackRecordSchema.safeParse({ ...r, allowed: true }).success).toBe(false);
  });

  it("nøkkelen kopieres uendret, og inndata muteres ikke", () => {
    const items = [item("improved", true), item("worsened", false)];
    const frozen = JSON.stringify(items);
    const r = buildTrackRecord(KEY, items);
    expect(r.key).toEqual(KEY);
    expect(JSON.stringify(items)).toBe(frozen);
  });

  it("er uavhengig av rekkefølgen (en ren funksjon av multimengden)", () => {
    const items = [...controlledImproved(3), item("worsened", true), item("observed_after"), item("insufficient_evidence"), item("no_detectable_change", true)];
    const forward = buildTrackRecord(KEY, items);
    expect(buildTrackRecord(KEY, [...items].reverse())).toEqual(forward);
    const rotated = [...items.slice(3), ...items.slice(0, 3)];
    expect(buildTrackRecord(KEY, rotated)).toEqual(forward);
  });

  it("er deterministisk: samme inndata gir samme bytes", () => {
    const items = [...controlledImproved(2), item("worsened"), item("improved", false, "FAILED")];
    const first = JSON.stringify(buildTrackRecord(KEY, items));
    for (let i = 0; i < 20; i += 1) expect(JSON.stringify(buildTrackRecord(KEY, items))).toBe(first);
  });
});

describe("«dårligere annonseutfall senker tillit og øker aldri budsjett»", () => {
  it("tre kontrollerte improved gir review_candidate; ÉN observert forverring (kontrollert eller ikke) gir lower", () => {
    const good = controlledImproved(3);
    expect(signalOf(good)).toBe("review_candidate");
    expect(signalOf([...good, item("worsened", true)])).toBe("lower");
    expect(signalOf([...good, item("worsened", false)])).toBe("lower");
    expect(signalOf([item("worsened", false)])).toBe("lower");
  });

  it("en verifikator som sa FAILED senker også, uansett påstanden og uten kontrollert evidens", () => {
    for (const claim of OUTCOME_CLAIMS) {
      for (const controlled of [false, true]) expect(signalOf([item(claim, controlled, "FAILED")]), `${claim}/${controlled}`).toBe("lower");
    }
    // også når tre kontrollerte improved ellers ville gitt review_candidate
    expect(signalOf([...controlledImproved(2), item("improved", true, "FAILED")])).toBe("lower");
  });

  it("andre utfallstilstander (PARTIAL, UNKNOWN, ABORTED) senker ikke på egen hånd", () => {
    for (const state of ["SUCCESS", "PARTIAL", "UNKNOWN", "ABORTED"] as const) expect(signalOf([item("observed_after", false, state)]), state).toBe("hold");
  });

  it("resultatet har ingen nøkkel som kan leses som budsjett, tillatelse, autonomi, rute, terskel eller port", () => {
    const record = buildTrackRecord(KEY, [...controlledImproved(3), item("worsened", true)]);
    const keys: string[] = [];
    const collect = (value: unknown): void => {
      if (typeof value === "object" && value !== null) {
        for (const [k, v] of Object.entries(value)) {
          keys.push(k);
          collect(v);
        }
      }
    };
    collect(record);
    expect(Object.keys(record).sort()).toEqual(["claims", "controlled_improved", "key", "negative_observed", "observations", "trust_signal"]);
    for (const k of keys) expect(k, k).not.toMatch(/budget|allow|permit|grant|limit|autonomy|route|threshold|gate|enable|approve/i);
    // ingen boolsk verdi på toppnivået som kan leses som en rettighet
    for (const v of Object.values(record)) expect(typeof v).not.toBe("boolean");
  });

  it("pakkens kjøretidsflater har ingen funksjon eller konstant som handler om budsjett, autonomi, modellvei eller terskler", () => {
    for (const name of [...Object.keys(barrel), ...Object.keys(writer)]) expect(name, name).not.toMatch(/budget|autonomy|modelroute|model_route|threshold|permission|grant/i);
  });
});

describe("monotoni (uttømmende over små antall)", () => {
  const counts = { ci: [0, 1, 2, 3, 4], ui: [0, 1, 2, 3], nd: [0, 1, 2], oa: [0, 1, 2], ie: [0, 1, 2], w: [0, 1, 2], failed: [0, 1, 2] } as const;

  interface Combo {
    readonly ci: number;
    readonly ui: number;
    readonly nd: number;
    readonly oa: number;
    readonly ie: number;
    readonly w: number;
    readonly failed: number;
  }

  const build = (c: Combo): ExperienceItem[] => [
    ...controlledImproved(c.ci),
    ...Array.from({ length: c.ui }, () => item("improved", false)),
    ...Array.from({ length: c.nd }, (_, i) => item("no_detectable_change", i % 2 === 0)),
    ...Array.from({ length: c.oa }, () => item("observed_after")),
    ...Array.from({ length: c.ie }, () => item("insufficient_evidence")),
    ...Array.from({ length: c.w }, (_, i) => item("worsened", i % 2 === 0)),
    ...Array.from({ length: c.failed }, () => item("observed_after", false, "FAILED"))
  ];

  const combos: Combo[] = [];
  for (const ci of counts.ci) for (const ui of counts.ui) for (const nd of counts.nd) for (const oa of counts.oa) for (const ie of counts.ie) for (const w of counts.w) for (const failed of counts.failed) combos.push({ ci, ui, nd, oa, ie, w, failed });

  it("dekker alle kombinasjonene (16 200)", () => {
    expect(combos).toHaveLength(5 * 4 * 3 * 3 * 3 * 3 * 3);
  });

  it("en ny negativ observasjon (worsened, eller FAILED) hever aldri signalet: etterpå er det alltid lower", () => {
    const violations: string[] = [];
    for (const c of combos) {
      const before = buildTrackRecord(KEY, build(c));
      for (const extra of [item("worsened", true), item("worsened", false), item("improved", true, "FAILED"), item("observed_after", false, "FAILED")]) {
        const after = buildTrackRecord(KEY, [...build(c), extra]);
        if (RANK[after.trust_signal] > RANK[before.trust_signal] || after.trust_signal !== "lower" || after.negative_observed !== before.negative_observed + 1) violations.push(JSON.stringify(c));
      }
    }
    expect(violations).toEqual([]);
  });

  it("en ny observasjon som ikke er negativ og ikke er et kontrollert improved endrer aldri signalet", () => {
    const violations: string[] = [];
    for (const c of combos) {
      const before = buildTrackRecord(KEY, build(c));
      for (const extra of [item("improved", false), item("no_detectable_change", true), item("no_detectable_change", false), item("observed_after"), item("insufficient_evidence")]) {
        const after = buildTrackRecord(KEY, [...build(c), extra]);
        if (after.trust_signal !== before.trust_signal || after.controlled_improved !== before.controlled_improved || after.negative_observed !== before.negative_observed) violations.push(`${JSON.stringify(c)} + ${extra.assessment.claim}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("et kontrollert improved kan bare heve fra hold til review_candidate (aldri ut av lower, aldri forbi review_candidate)", () => {
    const violations: string[] = [];
    for (const c of combos) {
      const before = buildTrackRecord(KEY, build(c));
      const after = buildTrackRecord(KEY, [...build(c), item("improved", true)]);
      if (before.trust_signal === "lower" && after.trust_signal !== "lower") violations.push(`lower->${after.trust_signal} ${JSON.stringify(c)}`);
      if (after.controlled_improved !== before.controlled_improved + 1) violations.push(`teller ${JSON.stringify(c)}`);
      if (RANK[after.trust_signal] < RANK[before.trust_signal]) violations.push(`senket ${JSON.stringify(c)}`);
    }
    expect(violations).toEqual([]);
  });

  it("review_candidate nås ALDRI uten minst tre kontrollerte improved og null negative (alle kombinasjoner)", () => {
    const violations: string[] = [];
    let reached = 0;
    for (const c of combos) {
      const r = buildTrackRecord(KEY, build(c));
      if (r.trust_signal === "review_candidate") {
        reached += 1;
        if (r.controlled_improved < OUTCOME_REVIEW_CANDIDATE_MIN_CONTROLLED_IMPROVED || r.negative_observed !== 0) violations.push(JSON.stringify(c));
      }
      // og motsatt: nøyaktig disse kombinasjonene gir review_candidate
      const expected = c.ci >= 3 && c.w === 0 && c.failed === 0;
      if (expected !== (r.trust_signal === "review_candidate")) violations.push(`forventet ${String(expected)} ${JSON.stringify(c)}`);
      // tellerne henger sammen
      const sum = Object.values(r.claims).reduce((a, b) => a + b, 0);
      if (sum !== r.observations || r.claims.improved < r.controlled_improved || r.controlled_improved !== c.ci) violations.push(`tellere ${JSON.stringify(c)}`);
    }
    expect(violations).toEqual([]);
    expect(reached).toBeGreaterThan(0);
  });

  it("improved UTEN kontrollert evidens telles aldri som kontrollert, uansett hvor mange (kontrollert-flagget er avgjørende)", () => {
    const many = Array.from({ length: 100 }, () => item("improved", false));
    const r = buildTrackRecord(KEY, many);
    expect(r.claims.improved).toBe(100);
    expect(r.controlled_improved).toBe(0);
    expect(r.trust_signal).toBe("hold");
    // to kontrollerte blant mange ukontrollerte: fortsatt hold
    expect(signalOf([...many, ...controlledImproved(2)])).toBe("hold");
    expect(signalOf([...many, ...controlledImproved(3)])).toBe("review_candidate");
  });

  it("er fortsatt en funksjon av BEGGE tellerne alene: samme (kontrollerte, negative) gir samme signal uansett resten", () => {
    for (const c of combos.slice(0, 600)) {
      const r = buildTrackRecord(KEY, build(c));
      expect(r.trust_signal).toBe(trustSignalOf(r.controlled_improved, r.negative_observed));
    }
  });
});

describe("kildevakt: ingen produksjonskode utenfor modulen og kontrakten bruker historikken", () => {
  /** Navnene som tilhører erfaringshistorikken. Allowlisten er TOM: rapportseksjonen (EV-11) bruker kun tellingene (`counts`), aldri `trust_signal`. En fremtidig leser (CI-1, JX6b) legges til HER, med begrunnelse i PR-en. */
  const ALLOWLIST: Readonly<Record<string, string>> = {};
  const NAMES = /\b(trackRecord|OutcomeTrackRecord|OutcomeTrackRecordSchema|buildTrackRecord|trustSignalOf|OutcomeTrustSignal|OutcomeTrustSignalSchema|OUTCOME_TRUST_SIGNALS|OUTCOME_REVIEW_CANDIDATE_MIN_CONTROLLED_IMPROVED|trust_signal|review_candidate)\b/;

  const scope = readFiles(["apps", "modules", "packages", "ops", "infra"]).filter(
    (f) => !isTestPath(f.path) && !f.path.startsWith("modules/outcome-ledger/") && f.path !== "packages/contracts/src/outcome-ledger.ts" && ALLOWLIST[f.path] === undefined
  );

  it("skanner en bred mengde produksjonsfiler (ikke en tom mengde som alltid består)", () => {
    expect(scope.length).toBeGreaterThan(500);
    expect(scope.some((f) => f.path === "apps/api/src/main.ts")).toBe(true);
    expect(scope.some((f) => f.path === "modules/policy/src/index.ts" || f.path.startsWith("modules/policy/src/"))).toBe(true);
    expect(scope.some((f) => f.path.startsWith("modules/tool-gateway/src/"))).toBe(true);
  });

  it("ingen identifikator eller streng i produksjonskoden nevner erfaringshistorikken", () => {
    const hits: string[] = [];
    for (const f of scope) {
      if (!NAMES.test(f.text)) continue;
      for (const h of identifierHits(f.text, NAMES, f.path)) hits.push(`${f.path}:${h.line}:${h.kind}`);
    }
    expect(hits).toEqual([]);
  }, 60_000);

  it("detektoren er ikke vakuøs: den fanger identifikator, objektnøkkel, streng og malstreng, men ikke en kommentar", () => {
    const catches = (code: string): number => identifierHits(code, NAMES, "probe.ts").length;
    expect(catches("const x = reader.trackRecord(scope, key);")).toBe(1);
    expect(catches("const y = { trust_signal: 1 };")).toBe(1);
    expect(catches('const z = "review_candidate";')).toBe(1);
    expect(catches("const w = `signal=${v}:review_candidate`;")).toBe(1);
    expect(catches("import { buildTrackRecord } from \"@jarvis/outcome-ledger\";")).toBe(1);
    expect(catches("// trackRecord og trust_signal nevnes bare i en kommentar\nexport const ok = 1;")).toBe(0);
  });

  it("allowlisten er tom (hver oppføring ville krevd en begrunnelse her)", () => {
    expect(Object.keys(ALLOWLIST)).toEqual([]);
  });
});
