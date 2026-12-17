import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CI_OUTCOME_STATES,
  OUTCOME_CAUSAL_METHODS,
  OUTCOME_CLAIMS,
  OUTCOME_CLAIM_REASONS,
  OUTCOME_DATA_QUALITIES,
  OUTCOME_EXPERIMENT_STATUSES,
  OUTCOME_METRIC_KINDS,
  OUTCOME_MIN_EVENTS_PER_ARM,
  OUTCOME_MIN_SAMPLE_PER_ARM_FLOOR,
  OUTCOME_SOURCE_TRUST,
  OUTCOME_Z_95,
  type OutcomeArmSummary,
  type OutcomeClaimReason,
  type OutcomeDirection
} from "@jarvis/contracts";
import { assignArm, classifyClaim, compareIsoTimes, deriveCausalConfidence, estimateEffect, experimentFactsOf, pooledProportionZ, validateDesign, type ClaimExperimentFacts, type ClaimInput, type ClaimObservationFacts, type DesignInput } from "../src/causality.ts";

/**
 * WP-EV11 punkt 4 (PCF-6-10): påstandsvakten. UTTØMMENDE oppramsing over vokabularene (ingen kombinasjon uten ab_test/holdout gir `improved`; `improved` krever ALLE vilkår), grensetester (n = min-1, intervall som berører 0, registrert etter
 * vindusstart, degradert kvalitet), determinisme og estimatoren mot en uavhengig utregning.
 */

const WINDOW_START = "2026-03-02T00:00:00.000Z";
const WINDOW_END = "2026-03-09T00:00:00.000Z";
const REGISTERED_BEFORE = "2026-03-01T12:00:00.000Z";
const MIN = 100;

const CLOSED_AT = "2026-03-10T00:00:00.000000Z";
const experiment = (over: Partial<ClaimExperimentFacts> = {}): ClaimExperimentFacts => ({
  method: "ab_test",
  min_sample_per_arm: MIN,
  registered_at: REGISTERED_BEFORE,
  window_start: WINDOW_START,
  status: "closed",
  closed_at: CLOSED_AT,
  expected_direction: "increase",
  primary_metric_key: "ctr",
  primary_metric_kind: "proportion",
  ...over
});
const observation = (over: Partial<ClaimObservationFacts> = {}): ClaimObservationFacts => ({
  method: "ab_test",
  metric_key: "ctr",
  metric_kind: "proportion",
  treatment: { n: 1000, value: 120 },
  control: { n: 1000, value: 90 },
  window_start: WINDOW_START,
  source_trust: "deterministic",
  data_quality: "ok",
  outcome_state: "SUCCESS",
  confounders: [],
  ...over
});
/** Designets primærmetrikk følger observasjonens metrikk som standard (så de eksisterende testene av snitt og forholdstall er uendret); en test som vil ha en ANNEN metrikk gir `primary_metric_*` eksplisitt. */
const input = (o: Partial<ClaimObservationFacts> = {}, e: Partial<ClaimExperimentFacts> | null = {}, superseded = false): ClaimInput => {
  const obs = observation(o);
  return { observation: obs, experiment: e === null ? null : experiment({ primary_metric_key: obs.metric_key, primary_metric_kind: obs.metric_kind, ...e }), superseded };
};

describe("positiv kontroll og de fem påstandene", () => {
  it("et forhåndsregistrert, lukket A/B-eksperiment med deterministiske tall og nok utvalg gir improved", () => {
    const a = classifyClaim(input());
    expect(a.claim).toBe("improved");
    expect(a.reason).toBe("controlled_effect");
    expect(a.controlled).toBe(true);
    expect(a.causal_confidence).toBe("high");
    expect(a.effect?.diff).toBeCloseTo(0.03, 12);
    expect((a.effect?.ci_low ?? 0) > 0).toBe(true);
  });

  it("holdout gir også improved", () => {
    expect(classifyClaim(input({ method: "holdout" }, { method: "holdout" })).claim).toBe("improved");
  });

  it("intervallet i feil retning gir worsened; et intervall som inneholder 0 gir no_detectable_change", () => {
    expect(classifyClaim(input({ treatment: { n: 1000, value: 60 }, control: { n: 1000, value: 90 } })).claim).toBe("worsened");
    expect(classifyClaim(input({ treatment: { n: 1000, value: 100 }, control: { n: 1000, value: 90 } })).claim).toBe("no_detectable_change");
  });

  it("forventet retning 'decrease' snur forbedret og forverret", () => {
    const dec = (treatment: number): ClaimInput => input({ treatment: { n: 1000, value: treatment }, control: { n: 1000, value: 90 } }, { expected_direction: "decrease" });
    expect(classifyClaim(dec(60)).claim).toBe("improved");
    expect(classifyClaim(dec(120)).claim).toBe("worsened");
    expect(classifyClaim(dec(95)).claim).toBe("no_detectable_change");
  });

  it("gjennomsnitt (n/snitt/standardavvik) støttes", () => {
    const mean = (t: number): ClaimInput => input({ metric_kind: "mean", treatment: { n: 400, value: t, spread: 5 }, control: { n: 400, value: 20, spread: 5 } });
    expect(classifyClaim(mean(22)).claim).toBe("improved");
    expect(classifyClaim(mean(18)).claim).toBe("worsened");
    expect(classifyClaim(mean(20.1)).claim).toBe("no_detectable_change");
  });
});

describe("grensetester", () => {
  it("n = min - 1 i en av armene gir insufficient_evidence (aldri improved); n = min er nok", () => {
    for (const arm of ["treatment", "control"] as const) {
      const small = classifyClaim(input({ [arm]: { n: MIN - 1, value: arm === "treatment" ? 12 : 9 } }));
      expect(small.claim).toBe("insufficient_evidence");
      expect(small.reason).toBe("sample_too_small");
    }
    const exact = classifyClaim(input({ treatment: { n: MIN, value: 40 }, control: { n: MIN, value: 10 } }));
    expect(exact.claim).toBe("improved");
  });

  it("intervall som berører 0 nøyaktig er IKKE utelukket; en hårsbredd over er det", () => {
    // mean, n = 32 i begge armer (over utvalgsgulvet), sd = 4 og kontrollsnitt 0: se = sqrt(16/32 + 16/32) = 1 nøyaktig, og diff = z gir en nedre grense som er nøyaktig 0 (ingen avrundingsstøy).
    const at = (diff: number): ClaimInput => input({ metric_kind: "mean", treatment: { n: 32, value: diff, spread: 4 }, control: { n: 32, value: 0, spread: 4 } }, { min_sample_per_arm: 32 });
    const touching = classifyClaim(at(OUTCOME_Z_95));
    expect(touching.effect?.ci_low).toBe(0);
    expect(touching.claim).toBe("no_detectable_change");
    expect(touching.reason).toBe("interval_includes_zero");
    expect(classifyClaim(at(OUTCOME_Z_95 + 1e-9)).claim).toBe("improved");
    const touchingHigh = classifyClaim(at(-OUTCOME_Z_95));
    expect(touchingHigh.effect?.ci_high).toBe(0);
    expect(touchingHigh.claim).toBe("no_detectable_change");
    expect(classifyClaim(at(-(OUTCOME_Z_95 + 1e-9))).claim).toBe("worsened");
  });

  it("registrert etter (eller nøyaktig ved) vindusstart gir aldri improved, bare observed_after", () => {
    for (const registered_at of ["2026-03-02T00:00:00.000Z", "2026-03-02T00:00:01.000Z", "2026-03-05T00:00:00.000Z"]) {
      const a = classifyClaim(input({}, { registered_at }));
      expect(a.claim).toBe("observed_after");
      expect(a.reason).toBe("not_preregistered");
      expect(a.causal_confidence).toBe("low");
    }
    expect(classifyClaim(input({}, { registered_at: "2026-03-01T23:59:59.999Z" })).claim).toBe("improved");
  });

  it("observasjonens EGET vindu kan ikke starte før registreringen heller (det tidligste av de to teller)", () => {
    expect(classifyClaim(input({ window_start: "2026-03-01T00:00:00.000Z" })).claim).toBe("observed_after");
  });

  it("degradert og ukjent datakvalitet gir insufficient_evidence", () => {
    for (const data_quality of ["degraded", "unknown"] as const) {
      const a = classifyClaim(input({ data_quality }));
      expect(a.claim).toBe("insufficient_evidence");
      expect(a.reason).toBe("data_quality");
    }
  });

  it("eierbekreftet kilde gir aldri mer enn observed_after", () => {
    const a = classifyClaim(input({ source_trust: "owner_confirmed" }));
    expect(a.claim).toBe("observed_after");
    expect(a.reason).toBe("source_not_deterministic");
    expect(a.causal_confidence).toBe("low");
  });

  it("et eksperiment som ikke er lukket (registrert, løpende) eller er avbrutt gir aldri en påstand om effekt", () => {
    for (const status of ["registered", "running"] as const) expect(classifyClaim(input({}, { status })).reason).toBe("experiment_not_closed");
    const aborted = classifyClaim(input({}, { status: "aborted" }));
    expect(aborted.claim).toBe("insufficient_evidence");
    expect(aborted.reason).toBe("experiment_aborted");
  });

  it("erstattet observasjon, ukjent/avbrutt utfall, tomt utvalg, forholdstall og manglende kontroll gir insufficient_evidence", () => {
    expect(classifyClaim(input({}, {}, true)).reason).toBe("superseded");
    expect(classifyClaim(input({ outcome_state: "UNKNOWN" })).reason).toBe("outcome_unusable");
    expect(classifyClaim(input({ outcome_state: "ABORTED" })).reason).toBe("outcome_unusable");
    expect(classifyClaim(input({ treatment: { n: 0, value: 0 } })).reason).toBe("no_numbers");
    expect(classifyClaim(input({ metric_kind: "ratio_of_sums", treatment: { n: 1000, value: 0.5 }, control: { n: 1000, value: 0.4 } })).reason).toBe("metric_unsupported");
    expect(classifyClaim(input({ control: undefined })).reason).toBe("control_missing");
    expect(classifyClaim(input({}, null)).reason).toBe("control_missing");
    expect(classifyClaim(input({ method: "holdout" }, { method: "ab_test" })).reason).toBe("control_missing");
  });

  it("FAILED/PARTIAL/SUCCESS er verifikatorens merkelapp: påstanden følger tallene, ikke merkelappen", () => {
    expect(classifyClaim(input({ outcome_state: "FAILED" })).claim).toBe("improved");
    expect(classifyClaim(input({ outcome_state: "PARTIAL", treatment: { n: 1000, value: 60 } })).claim).toBe("worsened");
  });

  it("konfundere senker tilliten fra high til medium, men ikke påstanden", () => {
    const a = classifyClaim(input({ confounders: ["seasonality"] }));
    expect(a.claim).toBe("improved");
    expect(a.causal_confidence).toBe("medium");
  });
});

describe("utvalgsgulv, hendelser per arm og estimatorenes enighet (F-A1, lead-beslutning under D-497, D-nummer tildeles i docs-bølgen)", () => {
  const FLOOR = OUTCOME_MIN_SAMPLE_PER_ARM_FLOOR;
  const declaredMinimums = [1, 2, 3, 29, FLOOR] as const;

  it("gulvet er 30 per arm og minst 5 treff og 5 bom per arm (kontraktens konstanter er den ENE kilden)", () => {
    expect(FLOOR).toBe(30);
    expect(OUTCOME_MIN_EVENTS_PER_ARM).toBe(5);
  });

  it("tabell andel: n 1, 2, 3 og 29 gir aldri en påstand om effekt, uansett hvilket minimum designet oppgir (alle treff mot ingen treff)", () => {
    const wrong: string[] = [];
    for (const n of [1, 2, 3, 29]) {
      for (const declared of declaredMinimums) {
        const a = classifyClaim(input({ treatment: { n, value: n }, control: { n, value: 0 } }, { min_sample_per_arm: declared }));
        if (a.claim !== "insufficient_evidence" || a.reason !== "sample_too_small" || a.effect !== null || a.controlled || a.causal_confidence !== "low") wrong.push(`n=${n} oppgitt=${declared}: ${a.claim}/${a.reason}/${a.causal_confidence}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("tabell snitt: n 1, 2, 3 og 29 (også med standardavvik 0) gir aldri en påstand om effekt", () => {
    const wrong: string[] = [];
    for (const n of [1, 2, 3, 29]) {
      for (const declared of declaredMinimums) {
        for (const spread of [0, 1]) {
          const a = classifyClaim(input({ metric_kind: "mean", treatment: { n, value: 10, spread }, control: { n, value: 5, spread } }, { min_sample_per_arm: declared }));
          if (a.claim !== "insufficient_evidence" || a.reason !== "sample_too_small" || a.effect !== null) wrong.push(`n=${n} oppgitt=${declared} sd=${spread}: ${a.claim}/${a.reason}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it("gulvet er inklusivt: n = 30 gir en påstand (andel og snitt), n = 29 med samme forhold gir den ikke", () => {
    const proportion = (n: number): ClaimInput => input({ treatment: { n, value: Math.round(n * 0.83) }, control: { n, value: Math.round(n * 0.33) } }, { min_sample_per_arm: 1 });
    expect(classifyClaim(proportion(FLOOR)).claim).toBe("improved");
    expect(classifyClaim(proportion(FLOOR - 1)).reason).toBe("sample_too_small");
    const mean = (n: number): ClaimInput => input({ metric_kind: "mean", treatment: { n, value: 23, spread: 4 }, control: { n, value: 20, spread: 4 } }, { min_sample_per_arm: 1 });
    expect(classifyClaim(mean(FLOOR)).claim).toBe("improved");
    expect(classifyClaim(mean(FLOOR - 1)).reason).toBe("sample_too_small");
  });

  it("et oppgitt minimum OVER gulvet gjelder fortsatt (det strengeste av de to), og bare i den armen som er under", () => {
    for (const arm of ["treatment", "control"] as const) {
      const under = classifyClaim(input({ [arm]: { n: 499, value: arm === "treatment" ? 300 : 100 } }, { min_sample_per_arm: 500 }));
      expect(under.reason, arm).toBe("sample_too_small");
    }
    expect(classifyClaim(input({ treatment: { n: 500, value: 300 }, control: { n: 500, value: 100 } }, { min_sample_per_arm: 500 })).claim).toBe("improved");
  });

  it("andel: minst 5 treff og 5 bom i BEGGE armer (4 gir sample_too_small, 5 gjør det ikke)", () => {
    const cases: ReadonlyArray<readonly [string, OutcomeArmSummary, OutcomeArmSummary, boolean]> = [
      ["behandling 4 treff", { n: 1000, value: 4 }, { n: 1000, value: 100 }, true],
      ["behandling 5 treff", { n: 1000, value: 5 }, { n: 1000, value: 100 }, false],
      ["behandling 4 bom", { n: 1000, value: 996 }, { n: 1000, value: 900 }, true],
      ["behandling 5 bom", { n: 1000, value: 995 }, { n: 1000, value: 900 }, false],
      ["kontroll 4 treff", { n: 1000, value: 100 }, { n: 1000, value: 4 }, true],
      ["kontroll 5 treff", { n: 1000, value: 100 }, { n: 1000, value: 5 }, false],
      ["kontroll 4 bom", { n: 1000, value: 900 }, { n: 1000, value: 996 }, true],
      ["kontroll 5 bom", { n: 1000, value: 900 }, { n: 1000, value: 995 }, false],
      ["ingen treff i noen arm", { n: 1000, value: 0 }, { n: 1000, value: 0 }, true],
      ["alle treff i begge armer", { n: 1000, value: 1000 }, { n: 1000, value: 1000 }, true]
    ];
    for (const [label, treatment, control, small] of cases) {
      const a = classifyClaim(input({ treatment, control }));
      expect(a.reason === "sample_too_small", `${label}: ${a.claim}/${a.reason}`).toBe(small);
      if (small) expect(a.claim, label).toBe("insufficient_evidence");
    }
  });

  it("snitt: en standardfeil som er 0 (begge standardavvik 0) bærer ikke en påstand; ett standardavvik over 0 er nok; manglende standardavvik er fortsatt no_numbers", () => {
    const mean = (ts: number | undefined, cs: number | undefined): ClaimInput =>
      input({ metric_kind: "mean", treatment: { n: 100, value: 22, ...(ts === undefined ? {} : { spread: ts }) }, control: { n: 100, value: 20, ...(cs === undefined ? {} : { spread: cs }) } });
    const bothZero = classifyClaim(mean(0, 0));
    expect(bothZero.claim).toBe("insufficient_evidence");
    expect(bothZero.reason).toBe("sample_too_small");
    expect(classifyClaim(mean(0, 5)).reason).toBe("controlled_effect");
    expect(classifyClaim(mean(5, 0)).reason).toBe("controlled_effect");
    expect(classifyClaim(mean(undefined, 5)).reason).toBe("no_numbers");
    expect(classifyClaim(mean(5, undefined)).reason).toBe("no_numbers");
  });

  it("estimatorene må være enige: Wald alene (13/30 mot 6/30) og samlet varians alene (5/30 mot 5/100) gir estimators_disagree, aldri improved", () => {
    const at = (treatment: OutcomeArmSummary, control: OutcomeArmSummary): ClaimInput => input({ treatment, control }, { min_sample_per_arm: FLOOR });
    const waldOnly = classifyClaim(at({ n: 30, value: 13 }, { n: 30, value: 6 }));
    // Wald z = 2,007 utelukker 0, men z med felles andel = 1,943 gjør det ikke
    expect(waldOnly.effect !== null && waldOnly.effect.ci_low > 0).toBe(true);
    expect(Math.abs(pooledProportionZ({ n: 30, value: 13 }, { n: 30, value: 6 }) as number)).toBeLessThan(OUTCOME_Z_95);
    expect(waldOnly.claim).toBe("insufficient_evidence");
    expect(waldOnly.reason).toBe("estimators_disagree");
    expect(waldOnly.controlled).toBe(true);
    const waldOnlyWorse = classifyClaim(at({ n: 30, value: 6 }, { n: 30, value: 13 }));
    expect(waldOnlyWorse.effect !== null && waldOnlyWorse.effect.ci_high < 0).toBe(true);
    expect(waldOnlyWorse.claim).toBe("insufficient_evidence");
    expect(waldOnlyWorse.reason).toBe("estimators_disagree");
    // omvendt: samlet varians utelukker 0 (z = 2,103), men Wald gjør det ikke (z = 1,633)
    const pooledOnly = classifyClaim(at({ n: 30, value: 5 }, { n: 100, value: 5 }));
    expect(pooledOnly.effect !== null && pooledOnly.effect.ci_low <= 0).toBe(true);
    expect(Math.abs(pooledProportionZ({ n: 30, value: 5 }, { n: 100, value: 5 }) as number)).toBeGreaterThan(OUTCOME_Z_95);
    expect(pooledOnly.claim).toBe("insufficient_evidence");
    expect(pooledOnly.reason).toBe("estimators_disagree");
    // og enighet gir påstanden som før
    expect(classifyClaim(at({ n: 30, value: 25 }, { n: 30, value: 10 })).reason).toBe("controlled_effect");
    expect(classifyClaim(at({ n: 30, value: 12 }, { n: 30, value: 10 })).reason).toBe("interval_includes_zero");
  });

  it("samlet-varians-z er vekstmodulens to-andels-z (felles andel); 0 når standardfeilen er 0; null når tallene ikke kan brukes", () => {
    const p1 = 75 / 500;
    const p2 = 40 / 400;
    const pooled = (75 + 40) / (500 + 400);
    expect(pooledProportionZ({ n: 500, value: 75 }, { n: 400, value: 40 })).toBeCloseTo((p1 - p2) / Math.sqrt(pooled * (1 - pooled) * (1 / 500 + 1 / 400)), 13);
    expect(pooledProportionZ({ n: 500, value: 0 }, { n: 400, value: 0 })).toBe(0);
    expect(pooledProportionZ({ n: 0, value: 0 }, { n: 400, value: 4 })).toBeNull();
    expect(pooledProportionZ({ n: 10, value: 11 }, { n: 10, value: 1 })).toBeNull();
    expect(pooledProportionZ({ n: 10, value: -1 }, { n: 10, value: 1 })).toBeNull();
  });

  // C35 (søsteren): vakten mot en verdi utenfor [0, n] står likt i begge estimatorene. Testen over dekker bare behandlingsarmen (11 av 10 og -1 av 10 mot 1 av 10); kontrollarmen var ikke dekket.
  // Hvert tilfelle er valgt så den samlede variansen UVAKTET er endelig og ikke 0 (z ville vært et tall, ikke null), så bare vakten gir null.
  it("samlet-varians-z: vakten mot en verdi utenfor [0, n] gjelder KONTROLLARMEN også, og grensene (0 og n) er gyldige i begge armer", () => {
    expect(pooledProportionZ({ n: 10, value: 1 }, { n: 10, value: 11 })).toBeNull();
    expect(pooledProportionZ({ n: 10, value: 5 }, { n: 10, value: -1 })).toBeNull();
    for (const [label, treatment, control] of [
      ["behandling: alle treff", { n: 10, value: 10 }, { n: 10, value: 5 }],
      ["kontroll: alle treff", { n: 10, value: 5 }, { n: 10, value: 10 }],
      ["behandling: ingen treff", { n: 10, value: 0 }, { n: 10, value: 5 }],
      ["kontroll: ingen treff", { n: 10, value: 5 }, { n: 10, value: 0 }]
    ] as const) {
      const z = pooledProportionZ(treatment, control);
      expect(z !== null && Number.isFinite(z) && z !== 0, label).toBe(true);
    }
  });

  it("snitt (Welch) er uendret: en påstand følger intervallet alene, og estimators_disagree gis aldri for snitt", () => {
    const reasons = new Set<OutcomeClaimReason>();
    for (const diff of [-3, -2, -1, 0, 1, 2, 3]) {
      reasons.add(classifyClaim(input({ metric_kind: "mean", treatment: { n: 40, value: 20 + diff, spread: 5 }, control: { n: 40, value: 20, spread: 5 } }, { min_sample_per_arm: 40 })).reason);
    }
    expect(reasons.has("estimators_disagree")).toBe(false);
    expect(reasons.has("controlled_effect")).toBe(true);
    expect(reasons.has("interval_includes_zero")).toBe(true);
  });

  it("rutenett over andeler: improved/worsened krever gulv, 5/5 hendelser, Wald OG samlet z; uenighet er alltid estimators_disagree; enighet om 0 er alltid interval_includes_zero", () => {
    const violations: string[] = [];
    let calls = 0;
    const seen = { improved: 0, worsened: 0, disagree: 0, flat: 0, small: 0 };
    const inputs = [30, 37, 64].flatMap((n1) => [30, 37, 64, 100].map((n2) => [n1, n2] as const));
    for (const [n1, n2] of inputs) {
      for (let x1 = 0; x1 <= n1; x1 += 1) {
        for (let x2 = 0; x2 <= n2; x2 += 1) {
          const treatment = { n: n1, value: x1 };
          const control = { n: n2, value: x2 };
          const a = classifyClaim(input({ treatment, control }, { min_sample_per_arm: FLOOR }));
          calls += 1;
          const eventsOk = x1 >= 5 && n1 - x1 >= 5 && x2 >= 5 && n2 - x2 >= 5;
          const label = `${x1}/${n1} mot ${x2}/${n2}: ${a.claim}/${a.reason}`;
          if (!eventsOk) {
            seen.small += 1;
            if (a.reason !== "sample_too_small") violations.push(`hendelser: ${label}`);
            continue;
          }
          const wald = estimateEffect({ kind: "proportion", treatment, control });
          const z = pooledProportionZ(treatment, control) as number;
          const waldExcludes = wald.ok && (wald.effect.ci_low > 0 || wald.effect.ci_high < 0);
          const pooledExcludes = Math.abs(z) > OUTCOME_Z_95;
          if (a.claim === "improved" || a.claim === "worsened") {
            if (!(waldExcludes && pooledExcludes)) violations.push(`påstand uten begge estimatorer: ${label}`);
            if ((a.claim === "improved") !== x1 / n1 > x2 / n2) violations.push(`retning: ${label}`);
            seen[a.claim] += 1;
          } else if (waldExcludes !== pooledExcludes) {
            seen.disagree += 1;
            if (a.reason !== "estimators_disagree" || a.claim !== "insufficient_evidence") violations.push(`uenighet: ${label}`);
          } else {
            seen.flat += 1;
            if (a.reason !== "interval_includes_zero" || a.claim !== "no_detectable_change") violations.push(`ingen effekt: ${label}`);
          }
        }
      }
    }
    expect(violations.slice(0, 8)).toEqual([]);
    expect(calls).toBeGreaterThan(20_000);
    for (const [name, count] of Object.entries(seen)) expect(count, name).toBeGreaterThan(0);
  });

  it("hver lukket påstandsårsak kan utledes av vakten, og vakten gir aldri en årsak utenfor ordforrådet", () => {
    const base = (o: Partial<ClaimObservationFacts> = {}, e: Partial<ClaimExperimentFacts> | null = {}, superseded = false): ClaimInput => input(o, e, superseded);
    const table: ReadonlyArray<readonly [OutcomeClaimReason, ClaimInput]> = [
      ["controlled_effect", base()],
      ["method_not_controlled", base({ method: "none" }, null)],
      ["not_preregistered", base({}, { registered_at: "2026-03-05T00:00:00.000Z" })],
      ["sample_too_small", base({ treatment: { n: 29, value: 20 } })],
      ["control_missing", base({ control: undefined })],
      ["data_quality", base({ data_quality: "degraded" })],
      ["source_not_deterministic", base({ source_trust: "owner_confirmed" })],
      ["metric_unsupported", base({ metric_kind: "ratio_of_sums", treatment: { n: 1000, value: 0.5 }, control: { n: 1000, value: 0.4 } })],
      ["superseded", base({}, {}, true)],
      ["experiment_aborted", base({}, { status: "aborted" })],
      ["experiment_not_closed", base({}, { status: "running" })],
      ["outcome_unusable", base({ outcome_state: "UNKNOWN" })],
      ["interval_includes_zero", base({ treatment: { n: 1000, value: 100 } })],
      ["no_numbers", base({ treatment: { n: 0, value: 0 } })],
      ["estimators_disagree", base({ treatment: { n: 30, value: 13 }, control: { n: 30, value: 6 } }, { min_sample_per_arm: FLOOR })],
      ["metric_not_primary", base({ metric_key: "bounce_rate" }, { primary_metric_key: "ctr" })]
    ];
    for (const [expected, i] of table) expect(classifyClaim(i).reason, expected).toBe(expected);
    // tabellen dekker NØYAKTIG ordforrådet: en ny årsak uten en rad her (eller en rad uten årsak i kontrakten) feiler
    expect([...new Set(table.map(([reason]) => reason))].sort()).toEqual([...OUTCOME_CLAIM_REASONS].sort());
  });
});

describe("observasjonens metrikk må være designets forhåndsregistrerte primærmetrikk (F-A3)", () => {
  const mean = (n: number, value: number, spread: number): OutcomeArmSummary => ({ n, value, spread });

  it("en annen nøkkel, et annet slag eller begge gir metric_not_primary (aldri improved/worsened) og tillit low; samme nøkkel og slag gir påstanden som før", () => {
    const cases: ReadonlyArray<readonly [string, Partial<ClaimObservationFacts>, Partial<ClaimExperimentFacts>]> = [
      ["annen nøkkel, samme slag", { metric_key: "bounce_rate" }, { primary_metric_key: "ctr" }],
      ["samme nøkkel, annet slag (snitt mot andel)", { metric_kind: "mean", treatment: mean(1000, 22, 5), control: mean(1000, 20, 5) }, { primary_metric_key: "ctr", primary_metric_kind: "proportion" }],
      ["samme nøkkel, annet slag (andel mot snitt)", {}, { primary_metric_key: "ctr", primary_metric_kind: "mean" }],
      ["annen nøkkel og annet slag", { metric_key: "revenue_per_visit", metric_kind: "mean", treatment: mean(1000, 22, 5), control: mean(1000, 20, 5) }, { primary_metric_key: "ctr", primary_metric_kind: "proportion" }]
    ];
    for (const [label, o, e] of cases) {
      const i = input(o, e);
      const a = classifyClaim(i);
      expect(a.claim, label).toBe("insufficient_evidence");
      expect(a.reason, label).toBe("metric_not_primary");
      expect(a.controlled, label).toBe(false);
      expect(a.effect, label).toBeNull();
      expect(a.causal_confidence, label).toBe("low");
      expect(deriveCausalConfidence(i), label).toBe("low");
    }
    const same = classifyClaim(input({}, { primary_metric_key: "ctr", primary_metric_kind: "proportion" }));
    expect(same.claim).toBe("improved");
    expect(same.causal_confidence).toBe("high");
  });

  it("det er den FORHÅNDSREGISTRERTE metrikken som teller: cherry-picking (første metrikk uten effekt, andre med effekt) gir bare én mulig påstand, på primærmetrikken", () => {
    const primaryFlat = classifyClaim(input({ treatment: { n: 1000, value: 100 }, control: { n: 1000, value: 100 } }));
    expect(primaryFlat.claim).toBe("no_detectable_change");
    const secondaryWin = classifyClaim(input({ metric_key: "revenue_per_visit", metric_kind: "mean", treatment: mean(1000, 10, 1), control: mean(1000, 5, 1) }, { primary_metric_key: "ctr", primary_metric_kind: "proportion" }));
    expect(secondaryWin.claim).toBe("insufficient_evidence");
    expect(secondaryWin.reason).toBe("metric_not_primary");
  });

  it("rekkefølgen i stigen: forholdstall (ikke støttet) kommer før metric_not_primary, og metric_not_primary før for lite utvalg", () => {
    const ratio = classifyClaim(input({ metric_kind: "ratio_of_sums", treatment: { n: 1000, value: 0.5 }, control: { n: 1000, value: 0.4 } }, { primary_metric_kind: "proportion" }));
    expect(ratio.reason).toBe("metric_unsupported");
    const smallAndOther = classifyClaim(input({ metric_key: "bounce_rate", treatment: { n: 10, value: 5 }, control: { n: 10, value: 1 } }, { primary_metric_key: "ctr" }));
    expect(smallAndOther.reason).toBe("metric_not_primary");
    // et forholdstall som ER primærmetrikken (slik projektoren registrerer cpc/cpa/roas) er fortsatt metric_unsupported, ikke metric_not_primary
    const ratioPrimary = classifyClaim(input({ metric_kind: "ratio_of_sums", treatment: { n: 1000, value: 0.5 }, control: { n: 1000, value: 0.4 } }));
    expect(ratioPrimary.reason).toBe("metric_unsupported");
  });

  // F-A11 (b): kost per klikk, kost per konvertering og avkastning på annonsekostnad er forholdstall av summer, slik projektoren skriver dem. ALLE andre porter står åpne (A/B, primærmetrikk, utvalg, deterministisk kilde, forhåndsregistrert, lukket),
  // så KUN metrikkslaget stopper påstanden. Da er det ikke nok å låse at årsaken er `metric_unsupported`: den lagrede tilliten og `controlled` bæres av samme port, og uten den ville tilliten blitt `medium`/`high` ved siden av `insufficient_evidence`.
  it.each([["cpc"], ["cpa"], ["roas"]])("%s (forholdstall av summer): kun metrikkslaget stopper påstanden, og vurderingen er insufficient_evidence/metric_unsupported, IKKE kontrollert, med kausal tillit low (aldri medium eller high)", (metric) => {
    const facts = { metric_key: metric, metric_kind: "ratio_of_sums", treatment: { n: 1000, value: 0.5 }, control: { n: 1000, value: 0.4 } } as const;
    const ratio = input(facts);
    expect(classifyClaim(ratio)).toEqual({ claim: "insufficient_evidence", reason: "metric_unsupported", causal_confidence: "low", controlled: false, effect: null });
    expect(deriveCausalConfidence(ratio)).toBe("low");
    // kontroll: samme oppsett med en støttet metrikk er et kontrollert, høy-tillit funn (alle andre porter ER åpne), så forskjellen kommer bare fra metrikkslaget
    const proportion = classifyClaim(input({ metric_key: metric, metric_kind: "proportion", treatment: { n: 1000, value: 120 }, control: { n: 1000, value: 90 } }));
    expect(proportion).toMatchObject({ claim: "improved", reason: "controlled_effect", causal_confidence: "high", controlled: true });
    // og samme forholdstall mot et eksperiment som ikke er lukket forblir low (aldri medium)
    expect(deriveCausalConfidence(input(facts, { status: "running", closed_at: null }))).toBe("low");
  });
});

describe("«lukket» vurderes ved skriving, ikke ved lesing (F-A4)", () => {
  const closed = "2026-03-10T00:00:00.000000Z";
  /** Observasjonen med en lagret skrivetid (lesing) eller uten (skrives nå), mot et eksperiment med status og lukketidspunkt. */
  const at = (recordedAt: string | undefined, closedAt: string | null, status: ClaimExperimentFacts["status"] = "closed"): ClaimInput => input(recordedAt === undefined ? {} : { recorded_at: recordedAt }, { status, closed_at: closedAt });

  it("en observasjon skrevet FØR eksperimentet ble lukket blir aldri improved ved senere lukking (peeking); skrevet ved eller etter lukking teller", () => {
    const cases: ReadonlyArray<readonly [string, ClaimInput, "improved" | "experiment_not_closed"]> = [
      ["skrevet ett sekund etter lukking", at("2026-03-10T00:00:01.000000Z", closed), "improved"],
      ["skrevet i samme mikrosekund som lukkingen", at(closed, closed), "improved"],
      ["skrevet ett mikrosekund etter lukking", at("2026-03-10T00:00:00.000001Z", closed), "improved"],
      ["skrevet ett mikrosekund FØR lukking", at("2026-03-09T23:59:59.999999Z", closed), "experiment_not_closed"],
      ["skrevet en time før lukking (peeking)", at("2026-03-09T23:00:00.000000Z", closed), "experiment_not_closed"],
      ["samme millisekund, tidligere mikrosekund (millisekund-avrunding ville sagt lukket)", at("2026-03-10T00:00:00.123400Z", "2026-03-10T00:00:00.123900Z"), "experiment_not_closed"],
      ["samme millisekund, senere mikrosekund", at("2026-03-10T00:00:00.123900Z", "2026-03-10T00:00:00.123400Z"), "improved"],
      ["skrives NÅ (ingen skrivetid ennå): statusen som akkurat er lest avgjør", at(undefined, closed), "improved"],
      ["lukket, men lukketidspunktet er ukjent mens raden har en skrivetid: ikke bevist lukket først", at("2026-03-10T00:00:01.000000Z", null), "experiment_not_closed"],
      ["skrivetid uten fast UTC-form: ikke bevist etter lukking (feiler lukket)", at("2026-03-10T01:00:01+01:00", closed), "experiment_not_closed"],
      ["lukketidspunkt uten fast UTC-form: ikke bevist (feiler lukket)", at("2026-03-10T00:00:01.000000Z", "2026-03-10 00:00:00"), "experiment_not_closed"]
    ];
    for (const [label, i, expected] of cases) {
      const a = classifyClaim(i);
      if (expected === "improved") {
        expect(a.claim, label).toBe("improved");
        expect(a.reason, label).toBe("controlled_effect");
        expect(a.causal_confidence, label).toBe("high");
      } else {
        expect(a.claim, label).toBe("insufficient_evidence");
        expect(a.reason, label).toBe("experiment_not_closed");
        expect(a.effect, label).toBeNull();
        // tallene er kontrollert evidens, men ikke fra et lukket eksperiment: aldri `high`
        expect(a.controlled, label).toBe(true);
        expect(a.causal_confidence, label).toBe("medium");
      }
      expect(deriveCausalConfidence(i), label).toBe(a.causal_confidence);
    }
  });

  it("et eksperiment som ikke er lukket gir aldri improved, uansett tidspunkter (løpende, registrert, avbrutt)", () => {
    for (const status of ["registered", "running", "aborted"] as const) {
      for (const recorded of [undefined, "2026-03-10T00:00:01.000000Z"]) {
        const a = classifyClaim(at(recorded, closed, status));
        expect(a.claim, `${status}/${recorded ?? "nå"}`).toBe("insufficient_evidence");
        expect(["experiment_not_closed", "experiment_aborted"]).toContain(a.reason);
      }
    }
  });

  it("compareIsoTimes sammenligner på mikrosekund (og nanosekund), uavhengig av hvor mange desimaler som er skrevet; uten fast UTC-form er svaret null", () => {
    expect(compareIsoTimes("2026-03-10T00:00:00.000001Z", "2026-03-10T00:00:00.000000Z")).toBe(1);
    expect(compareIsoTimes("2026-03-10T00:00:00.000000Z", "2026-03-10T00:00:00.000001Z")).toBe(-1);
    expect(compareIsoTimes("2026-03-10T00:00:00.123400Z", "2026-03-10T00:00:00.123900Z")).toBe(-1);
    expect(compareIsoTimes("2026-03-10T00:00:00Z", "2026-03-10T00:00:00.000000Z")).toBe(0);
    expect(compareIsoTimes("2026-03-10T00:00:00.5Z", "2026-03-10T00:00:00.500000Z")).toBe(0);
    expect(compareIsoTimes("2026-03-10T00:00:00.123456789Z", "2026-03-10T00:00:00.123456788Z")).toBe(1);
    expect(compareIsoTimes("2026-03-10T00:00:01Z", "2026-03-10T00:00:00.999999Z")).toBe(1);
    expect(compareIsoTimes("2026-03-10T00:00:00.999999Z", "2026-03-10T00:00:01Z")).toBe(-1);
    expect(compareIsoTimes("2026-03-10T00:00:00+01:00", "2026-03-10T00:00:00Z")).toBeNull();
    expect(compareIsoTimes("2026-03-10T00:00:00Z", "2026-03-10 00:00:00")).toBeNull();
    expect(compareIsoTimes("2026-13-40T00:00:00Z", "2026-03-10T00:00:00Z")).toBeNull();
    expect(compareIsoTimes("", "2026-03-10T00:00:00Z")).toBeNull();
  });

  it("experimentFactsOf: lukketidspunktet er statusendringen (DB-klokka), eller eksperimentets egen skrivetid når det ble satt inn som lukket; ikke-lukkede har ingen", () => {
    const row = {
      method: "ab_test", min_sample_per_arm: 100, registered_at: REGISTERED_BEFORE, window_start: WINDOW_START, status: "closed", status_changed_at: "2026-03-10T00:00:00.250000Z", recorded_at: "2026-03-01T12:00:00.500000Z",
      expected_direction: "increase", primary_metric_key: "ctr", primary_metric_kind: "proportion"
    } as const;
    expect(experimentFactsOf(row).closed_at).toBe("2026-03-10T00:00:00.250000Z");
    expect(experimentFactsOf({ ...row, status_changed_at: null }).closed_at).toBe("2026-03-01T12:00:00.500000Z");
    expect(experimentFactsOf({ ...row, status: "running" }).closed_at).toBeNull();
    expect(experimentFactsOf({ ...row, status: "aborted" }).closed_at).toBeNull();
    expect(experimentFactsOf({ ...row, status: "registered", status_changed_at: null }).closed_at).toBeNull();
    expect(experimentFactsOf(row)).toMatchObject({ method: "ab_test", min_sample_per_arm: 100, status: "closed", expected_direction: "increase", primary_metric_key: "ctr", primary_metric_kind: "proportion" });
  });
});

describe("ikke-endelige tall gir aldri en påstand (F-A8)", () => {
  const mean = (treatment: OutcomeArmSummary, control: OutcomeArmSummary): ClaimInput => input({ metric_kind: "mean", treatment, control });

  it("en differanse eller en standardfeil som ikke er endelig er `no_numbers` (ingen effekt, ingen påstand), i begge retninger", () => {
    const cases: ReadonlyArray<readonly [string, OutcomeArmSummary, OutcomeArmSummary]> = [
      ["differansen går over", { n: 100, value: 1e308, spread: 1 }, { n: 100, value: -1e308, spread: 1 }],
      ["differansen går under", { n: 100, value: -1e308, spread: 1 }, { n: 100, value: 1e308, spread: 1 }],
      ["standardfeilen går over", { n: 100, value: 5, spread: 1e300 }, { n: 100, value: -5, spread: 1e300 }],
      ["ikke-et-tall som snitt", { n: 100, value: Number.NaN, spread: 1 }, { n: 100, value: 1, spread: 1 }],
      ["ikke-et-tall som standardavvik", { n: 100, value: 5, spread: Number.NaN }, { n: 100, value: 1, spread: 1 }]
    ];
    for (const [label, treatment, control] of cases) {
      const a = classifyClaim(mean(treatment, control));
      expect(a.claim, label).toBe("insufficient_evidence");
      expect(a.reason, label).toBe("no_numbers");
      expect(a.effect, label).toBeNull();
      expect(estimateEffect({ kind: "mean", treatment, control }), label).toEqual({ ok: false, reason: "no_numbers" });
    }
  });

  it("store, men endelige tall virker som før (grensen er ikke-endelig, ikke stor)", () => {
    const big = classifyClaim(mean({ n: 100, value: 1e12 + 5e9, spread: 1e9 }, { n: 100, value: 1e12, spread: 1e9 }));
    expect(big.reason).toBe("controlled_effect");
    expect(big.claim).toBe("improved");
    const flat = estimateEffect({ kind: "mean", treatment: { n: 100, value: 1e12, spread: 1e9 }, control: { n: 100, value: 1e12, spread: 1e9 } });
    expect(flat.ok && Number.isFinite(flat.effect.ci_low) && Number.isFinite(flat.effect.ci_high)).toBe(true);
  });
});

describe("uttømmende oppramsing over vokabularene", () => {
  const statuses = OUTCOME_EXPERIMENT_STATUSES;
  const directions: OutcomeDirection[] = ["increase", "decrease"];
  const armPairs: { label: string; treatment: OutcomeArmSummary; control: OutcomeArmSummary | undefined; expect: "up" | "down" | "flat" | "small" | "none" }[] = [
    { label: "opp", treatment: { n: 1000, value: 150 }, control: { n: 1000, value: 90 }, expect: "up" },
    { label: "ned", treatment: { n: 1000, value: 50 }, control: { n: 1000, value: 90 }, expect: "down" },
    { label: "flat", treatment: { n: 1000, value: 92 }, control: { n: 1000, value: 90 }, expect: "flat" },
    { label: "lite utvalg", treatment: { n: 99, value: 50 }, control: { n: 1000, value: 90 }, expect: "small" },
    { label: "ingen kontroll", treatment: { n: 1000, value: 150 }, control: undefined, expect: "none" }
  ];
  const regs = [REGISTERED_BEFORE, "2026-03-03T00:00:00.000Z"];

  it("INGEN kombinasjon gir improved uten at ALLE vilkår holder; none/control_period gir aldri mer enn observed_after", () => {
    let combos = 0;
    let improved = 0;
    let worsened = 0;
    const violations: string[] = [];
    for (const method of OUTCOME_CAUSAL_METHODS) for (const metric_kind of OUTCOME_METRIC_KINDS) for (const source_trust of OUTCOME_SOURCE_TRUST) for (const data_quality of OUTCOME_DATA_QUALITIES) for (const outcome_state of CI_OUTCOME_STATES)
      for (const status of statuses) for (const registered_at of regs) for (const pair of armPairs) for (const expected_direction of directions) for (const superseded of [false, true]) for (const expMethod of OUTCOME_CAUSAL_METHODS) for (const primary of [true, false]) for (const timing of ["after", "before"] as const) {
        if (expMethod === "none") continue;
        const kind = metric_kind;
        // standardavvik 10 gjør at «flat» (9,2 mot 9,0) også er flat for gjennomsnitt: z * 10 * sqrt(2/1000) ≈ 0,88 > 0,2.
        const treatment = kind === "mean" ? { ...pair.treatment, value: pair.treatment.value / 10, spread: 10 } : pair.treatment;
        const control = pair.control === undefined ? undefined : kind === "mean" ? { ...pair.control, value: pair.control.value / 10, spread: 10 } : pair.control;
        const i: ClaimInput = {
          observation: { method, metric_key: "ctr", metric_kind: kind, treatment, control, window_start: WINDOW_START, source_trust, data_quality, outcome_state, confounders: [], recorded_at: timing === "after" ? "2026-03-10T00:00:01.000000Z" : "2026-03-09T23:59:59.000000Z" },
          experiment: experiment({ method: expMethod, status, closed_at: status === "closed" ? CLOSED_AT : null, registered_at, expected_direction, primary_metric_key: primary ? "ctr" : "other_metric", primary_metric_kind: kind }),
          superseded
        };
        const a = classifyClaim(i);
        combos += 1;
        const label = `${method}/${expMethod}/${metric_kind}/${source_trust}/${data_quality}/${outcome_state}/${status}/${registered_at}/${pair.label}/${expected_direction}/${superseded}/${primary ? "primær" : "annen metrikk"}/${timing === "after" ? "skrevet etter lukking" : "skrevet før lukking"}`;
        const check = (ok: boolean, what: string): void => { if (!ok) violations.push(`${what}: ${label}`); };
        if (a.claim === "improved") {
          improved += 1;
          check(method === "ab_test" || method === "holdout", "improved uten kontrollert metode");
          check(expMethod === method, "improved med annen designmetode");
          check(registered_at === REGISTERED_BEFORE, "improved uten forhåndsregistrering");
          check(primary, "improved på en metrikk som ikke er den forhåndsregistrerte primærmetrikken");
          check(status === "closed", "improved på et eksperiment som ikke er lukket");
          check(timing === "after", "improved på en observasjon skrevet før eksperimentet ble lukket (peeking)");
          check(source_trust === "deterministic", "improved uten deterministisk kilde");
          check(data_quality === "ok", "improved med dårlig datakvalitet");
          check(metric_kind !== "ratio_of_sums", "improved på forholdstall");
          check(!superseded, "improved på en erstattet observasjon");
          check(outcome_state !== "UNKNOWN" && outcome_state !== "ABORTED", "improved på ubrukelig utfall");
          check(pair.expect === "up" || pair.expect === "down", "improved uten et tydelig intervall");
          check(a.effect !== null && a.controlled && (a.causal_confidence === "medium" || a.causal_confidence === "high"), "improved uten effekt/kontrollert evidens/tillit");
          const e = a.effect;
          check(e !== null && (expected_direction === "increase" ? e.ci_low > 0 : e.ci_high < 0), "improved med intervall i feil retning");
        }
        if (a.claim === "worsened") {
          worsened += 1;
          check(method === "ab_test" || method === "holdout", "worsened uten kontrollert metode");
        }
        if (method === "none" || method === "control_period") {
          check(a.claim === "observed_after" || a.claim === "insufficient_evidence", "ukontrollert metode ga mer enn observed_after");
          check(a.causal_confidence === "none" || a.causal_confidence === "low", "ukontrollert metode ga tillit over low");
          check(!a.controlled, "ukontrollert metode ga kontrollert evidens");
        }
        check((OUTCOME_CLAIMS as readonly string[]).includes(a.claim), "påstand utenfor vokabularet");
        check(deriveCausalConfidence(i) === a.causal_confidence, "tillit ulik mellom deriveCausalConfidence og classifyClaim");
      }
    expect(violations.slice(0, 5)).toEqual([]);
    expect(combos).toBeGreaterThan(100_000);
    expect(improved).toBeGreaterThan(0);
    expect(worsened).toBeGreaterThan(0);
  });

  it("uten eksperiment (null) er ingen metode nok til improved eller worsened", () => {
    for (const method of OUTCOME_CAUSAL_METHODS) {
      const a = classifyClaim({ observation: observation({ method }), experiment: null, superseded: false });
      expect(["improved", "worsened", "no_detectable_change"]).not.toContain(a.claim);
    }
  });
});

describe("determinisme", () => {
  it("samme input gir samme byte-for-byte svar, og funksjonen endrer ikke inputen", () => {
    const i = input({ confounders: ["budget_change", "seasonality"] });
    const frozen = JSON.stringify(i);
    const first = JSON.stringify(classifyClaim(i));
    for (let k = 0; k < 50; k += 1) expect(JSON.stringify(classifyClaim(i))).toBe(first);
    expect(JSON.stringify(i)).toBe(frozen);
    const copy = JSON.parse(frozen) as ClaimInput;
    expect(JSON.stringify(classifyClaim(copy))).toBe(first);
  });

  it("kildefilene bruker ingen klokke, tilfeldighet eller I/O", () => {
    for (const file of ["causality.ts", "experience.ts"]) {
      const text = readFileSync(fileURLToPath(new URL(`../src/${file}`, import.meta.url)), "utf8");
      expect(text, file).not.toMatch(/Math\.random|Date\.now|new Date\(|performance\.now|process\.|fetch\(|setTimeout|from "pg"|node:fs|node:net|node:http|node:child_process/);
    }
  });
});

describe("estimateEffect mot en uavhengig utregning", () => {
  it("andel: diff og Wald-intervall for differansen", () => {
    const r = estimateEffect({ kind: "proportion", treatment: { n: 500, value: 75 }, control: { n: 400, value: 40 } });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const p1 = 75 / 500;
    const p2 = 40 / 400;
    const se = Math.sqrt((p1 * (1 - p1)) / 500 + (p2 * (1 - p2)) / 400);
    expect(r.effect.diff).toBeCloseTo(p1 - p2, 14);
    expect(r.effect.ci_low).toBeCloseTo(p1 - p2 - 1.959963984540054 * se, 14);
    expect(r.effect.ci_high).toBeCloseTo(p1 - p2 + 1.959963984540054 * se, 14);
    expect(r.effect.level).toBe(0.95);
  });

  it("snitt: seDiff = sqrt(sd1^2/n1 + sd2^2/n2)", () => {
    const r = estimateEffect({ kind: "mean", treatment: { n: 50, value: 12, spread: 3 }, control: { n: 60, value: 10, spread: 4 } });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const se = Math.sqrt(9 / 50 + 16 / 60);
    expect(r.effect.diff).toBe(2);
    expect(r.effect.ci_low).toBeCloseTo(2 - 1.959963984540054 * se, 14);
  });

  it("forholdstall av summer støttes ikke; manglende kontroll, tomt utvalg og n < 2 for snitt gir no_numbers", () => {
    expect(estimateEffect({ kind: "ratio_of_sums", treatment: { n: 10, value: 1 }, control: { n: 10, value: 1 } })).toEqual({ ok: false, reason: "metric_unsupported" });
    expect(estimateEffect({ kind: "proportion", treatment: { n: 10, value: 1 }, control: undefined })).toEqual({ ok: false, reason: "no_numbers" });
    expect(estimateEffect({ kind: "proportion", treatment: { n: 0, value: 0 }, control: { n: 10, value: 1 } })).toEqual({ ok: false, reason: "no_numbers" });
    expect(estimateEffect({ kind: "mean", treatment: { n: 1, value: 1, spread: 1 }, control: { n: 10, value: 1, spread: 1 } })).toEqual({ ok: false, reason: "no_numbers" });
    expect(estimateEffect({ kind: "mean", treatment: { n: 10, value: 1 }, control: { n: 10, value: 1, spread: 1 } })).toEqual({ ok: false, reason: "no_numbers" });
    expect(estimateEffect({ kind: "proportion", treatment: { n: 10, value: 11 }, control: { n: 10, value: 1 } })).toEqual({ ok: false, reason: "no_numbers" });
  });

  // C35 (testhull, koden var riktig): `estimateEffect` avviser en verdi utenfor [0, n] i hver arm (`value < 0`, `value > n`) som no_numbers. Det eksisterende tilfellet (11 av 10 mot 1 av 10) avvises av et NaN lenger ned (standardfeilen er roten av et negativt tall), ikke av vakten,
  // så å fjerne vakten fikk ingen test til å feile. Tilfellene under er valgt så den UVAKTEDE standardfeilen er endelig: uten vakten ville estimatoren gitt ok: true med en meningsløs effekt (andeler utenfor [0, 1]), så det er vakten, og bare den, som avviser.
  it("andel: en verdi over n eller under 0 i hver arm er no_numbers, også når standardfeilen uvaktet ville vært endelig (C35)", () => {
    const unguardedSe = (t: OutcomeArmSummary, c: OutcomeArmSummary): number => Math.sqrt(((t.value / t.n) * (1 - t.value / t.n)) / t.n + ((c.value / c.n) * (1 - c.value / c.n)) / c.n);
    const outside: ReadonlyArray<readonly [string, OutcomeArmSummary, OutcomeArmSummary]> = [
      ["behandling: treff over n", { n: 100, value: 101 }, { n: 100, value: 50 }],
      ["kontroll: treff over n", { n: 100, value: 50 }, { n: 100, value: 101 }],
      ["behandling: negativ verdi", { n: 100, value: -1 }, { n: 100, value: 50 }],
      ["kontroll: negativ verdi", { n: 100, value: 50 }, { n: 100, value: -1 }]
    ];
    for (const [label, treatment, control] of outside) {
      expect(Number.isFinite(unguardedSe(treatment, control)), `${label}: uten vakten er standardfeilen endelig (testen er ikke vakuøs)`).toBe(true);
      expect(estimateEffect({ kind: "proportion", treatment, control }), label).toEqual({ ok: false, reason: "no_numbers" });
    }
  });

  it("andel: grensene er gyldige: value lik n og value lik 0 i hver arm gir ok: true med en endelig effekt (vakten avviser bare det som er utenfor)", () => {
    const edges: ReadonlyArray<readonly [string, OutcomeArmSummary, OutcomeArmSummary, number]> = [
      ["behandling: alle treff", { n: 100, value: 100 }, { n: 100, value: 50 }, 0.5],
      ["kontroll: alle treff", { n: 100, value: 50 }, { n: 100, value: 100 }, -0.5],
      ["behandling: ingen treff", { n: 100, value: 0 }, { n: 100, value: 50 }, -0.5],
      ["kontroll: ingen treff", { n: 100, value: 50 }, { n: 100, value: 0 }, 0.5]
    ];
    for (const [label, treatment, control, diff] of edges) {
      const r = estimateEffect({ kind: "proportion", treatment, control });
      expect(r.ok, label).toBe(true);
      if (!r.ok) continue;
      // den ene armen står på grensen (varians 0), den andre er 50/100: standardfeil sqrt(0,25 / 100) = 0,05
      expect(r.effect.diff, label).toBeCloseTo(diff, 12);
      expect(r.effect.ci_low, label).toBeCloseTo(diff - OUTCOME_Z_95 * 0.05, 12);
      expect(r.effect.ci_high, label).toBeCloseTo(diff + OUTCOME_Z_95 * 0.05, 12);
    }
  });

  it("identiske andeler 0 og 0 gir et degenerert intervall som aldri utelukker 0", () => {
    const r = estimateEffect({ kind: "proportion", treatment: { n: 500, value: 0 }, control: { n: 500, value: 0 } });
    expect(r.ok && r.effect.ci_low === 0 && r.effect.ci_high === 0).toBe(true);
  });
});

describe("validateDesign og assignArm", () => {
  const design: DesignInput = { experiment_id: `oex_${"a".repeat(32)}`, method: "ab_test", control_arm_key: "control", treatment_arm_keys: ["variant_b", "variant_c"], control_share_bp: 3000, min_sample_per_arm: 100, window_start: WINDOW_START, window_end: WINDOW_END, registered_at: REGISTERED_BEFORE };

  it("gyldig og forhåndsregistrert; etterregistrert er gyldig men ikke forhåndsregistrert", () => {
    expect(validateDesign(design)).toEqual({ ok: true, problems: [], preregistered: true });
    expect(validateDesign({ ...design, registered_at: "2026-03-02T00:00:00.000Z" }).preregistered).toBe(false);
    expect(validateDesign({ ...design, registered_at: "2026-03-02T00:00:00.000Z" }).ok).toBe(true);
  });

  it("hvert strukturelt problem oppdages", () => {
    expect(validateDesign({ ...design, treatment_arm_keys: [] }).problems).toContain("no_treatment_arm");
    expect(validateDesign({ ...design, treatment_arm_keys: ["a_1", "a_1"] }).problems).toContain("arms_duplicate");
    expect(validateDesign({ ...design, treatment_arm_keys: ["control"] }).problems).toContain("control_is_treatment");
    expect(validateDesign({ ...design, window_end: WINDOW_START }).problems).toContain("window_not_forward");
    expect(validateDesign({ ...design, control_share_bp: 0 }).problems).toContain("share_out_of_range");
    expect(validateDesign({ ...design, control_share_bp: 10_000 }).problems).toContain("share_out_of_range");
    expect(validateDesign({ ...design, min_sample_per_arm: 0 }).problems).toContain("min_sample_invalid");
    // gulvet (lead-beslutning under D-497, D-nummer tildeles i docs-bølgen): 29 er under, 30 er nøyaktig nok; et ikke-heltall og NaN er aldri gyldige
    expect(validateDesign({ ...design, min_sample_per_arm: OUTCOME_MIN_SAMPLE_PER_ARM_FLOOR - 1 }).problems).toContain("min_sample_invalid");
    expect(validateDesign({ ...design, min_sample_per_arm: OUTCOME_MIN_SAMPLE_PER_ARM_FLOOR }).problems).not.toContain("min_sample_invalid");
    expect(validateDesign({ ...design, min_sample_per_arm: 30.5 }).problems).toContain("min_sample_invalid");
    expect(validateDesign({ ...design, min_sample_per_arm: Number.NaN }).problems).toContain("min_sample_invalid");
    expect(validateDesign({ ...design, registered_at: "ikke-en-tid" }).problems).toContain("time_invalid");
    expect(validateDesign({ ...design, method: "holdout", control_share_bp: 5001 }).problems).toContain("holdout_share_too_large");
    expect(validateDesign({ ...design, method: "holdout", control_share_bp: 5000 }).ok).toBe(true);
    expect(validateDesign({ ...design, registered_at: "ikke-en-tid" }).preregistered).toBe(false);
  });

  it("tilordningen er deterministisk og bare gir armer fra designet", () => {
    const arms = new Set([design.control_arm_key, ...design.treatment_arm_keys]);
    for (let u = 0; u < 500; u += 1) {
      const a = assignArm(design, `unit-${u}`);
      expect(arms.has(a)).toBe(true);
      expect(assignArm(design, `unit-${u}`)).toBe(a);
    }
  });

  it("fordelingen følger kontrollandelen og deler resten likt på behandlingsarmene", () => {
    const counts: Record<string, number> = { control: 0, variant_b: 0, variant_c: 0 };
    const N = 30_000;
    for (let u = 0; u < N; u += 1) counts[assignArm(design, `unit-${u}`)] = (counts[assignArm(design, `unit-${u}`)] ?? 0) + 1;
    expect(Math.abs((counts["control"] as number) / N - 0.3)).toBeLessThan(0.015);
    expect(Math.abs((counts["variant_b"] as number) / N - 0.35)).toBeLessThan(0.015);
    expect(Math.abs((counts["variant_c"] as number) / N - 0.35)).toBeLessThan(0.015);
  });

  it("et annet eksperiment gir en annen tilordning for noen enheter; ytterkantene (1 og 9999 bp) gir alltid gyldige armer", () => {
    const other = { ...design, experiment_id: `oex_${"b".repeat(32)}` };
    let differs = 0;
    for (let u = 0; u < 200; u += 1) if (assignArm(design, `unit-${u}`) !== assignArm(other, `unit-${u}`)) differs += 1;
    expect(differs).toBeGreaterThan(20);
    for (const share of [1, 9999]) for (let u = 0; u < 200; u += 1) expect(["control", "variant_b", "variant_c"]).toContain(assignArm({ ...design, control_share_bp: share }, `u-${u}`));
    expect(() => assignArm({ ...design, treatment_arm_keys: [] }, "x")).toThrow();
  });
});
