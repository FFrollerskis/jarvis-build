import { describe, expect, it } from "vitest";
import { OUTCOME_CONFIDENCE_LEVEL, OUTCOME_Z_95 } from "@jarvis/contracts";
import { evaluateExperiment, normalQuantile, twoProportionTest, type PlanInput, type VariantInput } from "@jarvis/growth";
import { classifyClaim, estimateEffect, pooledProportionZ, type ClaimInput } from "@jarvis/outcome-ledger";

/**
 * WP-EV11: KRYSS-TESTEN kontrakten peker på (`packages/contracts/src/outcome-ledger.ts`, «pinnet av en kryss-test i apps/api/test»): effektintervallet lagerets vakt utleder er NØYAKTIG det vekst-modulens `twoProportionTest` gir for samme tall, slik at en observasjon
 * i lageret og en evaluering i vekst-registeret aldri kan gi to ulike intervaller for de samme tallene. De to implementasjonene er bevisst uavhengige (lagerpakken importerer ikke vekst-modulen; grafen er låst av importgraf-testen), så det er DENNE testen som holder dem sammen.
 *
 * Ærlig om det som IKKE er likt (og er dokumentert som begrensning i runbooken): vekst AVGJØR på samlet-varians-testens p-verdi (og Bonferroni-justert nivå, og en praktisk terskel), lageret PÅSTÅR ut fra Wald-intervallet (uten samlet varians, uten justering, uten terskel). Intervallet er
 * det samme; avgjørelsen kan avvike ved marginen (se «avvik kun ved marginen»). Planens eget konfidensnivå føres ikke videre: lageret regner alltid 95 %.
 */
const TOLERANCE = 1e-9;

/** Utvalgsstørrelser og treff, inkl. kantene (0, 1, n-1, n) og et enkeltutvalg. */
const SIZES = [1, 2, 3, 7, 30, 100, 1000, 2000, 50_000, 1_000_000] as const;
const hitsOf = (n: number): number[] => [...new Set([0, 1, Math.floor(n * 0.05), Math.floor(n / 2), n - 1, n])].filter((x) => x >= 0 && x <= n);

describe("konstantene er de samme", () => {
  it("lagerets z for 95 % er vekstens kvantil for 0,975 (vekst bruker bisection med presisjon ~1e-12), og nivået er 0,95 som vekst bruker som standard", () => {
    expect(Math.abs(normalQuantile(0.975) - OUTCOME_Z_95)).toBeLessThan(TOLERANCE);
    expect(OUTCOME_CONFIDENCE_LEVEL).toBe(0.95);
    const defaulted = twoProportionTest(160, 2000, 100, 2000);
    const explicit = twoProportionTest(160, 2000, 100, 2000, OUTCOME_CONFIDENCE_LEVEL);
    expect(defaulted).toEqual(explicit);
  });
});

describe("samme tall gir samme intervall (differanse behandling minus kontroll, Wald, 95 %)", () => {
  it("over et rutenett av utvalg og treff, inkl. kantene (0 treff, alle treff, n = 1): differansen og begge grensene er like innenfor 1e-9", () => {
    let compared = 0;
    for (const n1 of SIZES) {
      for (const n2 of SIZES) {
        for (const x1 of hitsOf(n1)) {
          for (const x2 of hitsOf(n2)) {
            const growth = twoProportionTest(x1, n1, x2, n2);
            const ledger = estimateEffect({ kind: "proportion", treatment: { n: n1, value: x1 }, control: { n: n2, value: x2 } });
            expect(growth, `${x1}/${n1} mot ${x2}/${n2}`).not.toBeNull();
            expect(ledger.ok, `${x1}/${n1} mot ${x2}/${n2}`).toBe(true);
            if (growth === null || !ledger.ok) return;
            expect(Math.abs(ledger.effect.diff - growth.diff), `diff ${x1}/${n1} mot ${x2}/${n2}`).toBeLessThan(TOLERANCE);
            expect(Math.abs(ledger.effect.ci_low - growth.diff_ci[0]), `ci_low ${x1}/${n1} mot ${x2}/${n2}`).toBeLessThan(TOLERANCE);
            expect(Math.abs(ledger.effect.ci_high - growth.diff_ci[1]), `ci_high ${x1}/${n1} mot ${x2}/${n2}`).toBeLessThan(TOLERANCE);
            expect(ledger.effect.level).toBe(0.95);
            // samlet-varians-z som påstandsvakten bruker som andre port er NØYAKTIG vekstens z (samme formel, samme rutenett)
            const pooled = pooledProportionZ({ n: n1, value: x1 }, { n: n2, value: x2 });
            expect(pooled, `z ${x1}/${n1} mot ${x2}/${n2}`).not.toBeNull();
            expect(Math.abs((pooled as number) - growth.z), `z ${x1}/${n1} mot ${x2}/${n2}`).toBeLessThan(TOLERANCE);
            compared += 1;
          }
        }
      }
    }
    // Rutenettet er ikke vakuøst: 10 x 10 utvalg og 4-6 treffverdier per utvalg.
    expect(compared).toBeGreaterThan(2000);
  });

  it("behandlingen er første argument i begge: bytter man arm, bytter differansen fortegn og grensene bytter plass (ingen implisitt omkastning i noen av dem)", () => {
    const a = estimateEffect({ kind: "proportion", treatment: { n: 2000, value: 160 }, control: { n: 1500, value: 90 } });
    const b = estimateEffect({ kind: "proportion", treatment: { n: 1500, value: 90 }, control: { n: 2000, value: 160 } });
    const g = twoProportionTest(160, 2000, 90, 1500);
    if (!a.ok || !b.ok || g === null) throw new Error("test_fixture");
    expect(a.effect.diff).toBeGreaterThan(0);
    expect(Math.abs(a.effect.diff + b.effect.diff)).toBeLessThan(TOLERANCE);
    expect(Math.abs(a.effect.ci_low + b.effect.ci_high)).toBeLessThan(TOLERANCE);
    expect(Math.abs(a.effect.ci_high + b.effect.ci_low)).toBeLessThan(TOLERANCE);
    expect(Math.abs(a.effect.diff - g.diff)).toBeLessThan(TOLERANCE);
  });

  it("samme avvisning for ugyldige tall: tomt utvalg, flere treff enn utvalg og negative treff gir `null` i vekst og `no_numbers` i lageret (aldri et fabrikkert intervall); manglende kontroll finnes bare i lageret", () => {
    const cases: Array<readonly [number, number, number, number]> = [[5, 0, 5, 10], [5, 10, 5, 0], [11, 10, 5, 10], [5, 10, 11, 10], [-1, 10, 5, 10], [5, 10, -1, 10]];
    for (const [x1, n1, x2, n2] of cases) {
      expect(twoProportionTest(x1, n1, x2, n2), `${x1}/${n1} mot ${x2}/${n2}`).toBeNull();
      expect(estimateEffect({ kind: "proportion", treatment: { n: n1, value: x1 }, control: { n: n2, value: x2 } }), `${x1}/${n1} mot ${x2}/${n2}`).toEqual({ ok: false, reason: "no_numbers" });
    }
    expect(estimateEffect({ kind: "proportion", treatment: { n: 10, value: 5 }, control: undefined })).toEqual({ ok: false, reason: "no_numbers" });
  });
});

describe("samme intervall som vekstens EGEN evaluering (`diff_ci` i `evaluateExperiment`, rundet av vekst til 8 desimaler), for begge andelsmetrikkene", () => {
  const plan = (metric: "ctr" | "cvr"): PlanInput => ({ primary_metric: metric, min_impressions_per_variant: 1000, min_conversions_per_variant: 0, confidence_level: 0.95, min_effect_pct: 5 });
  const control: VariantInput = { variant_id: "v-control", variant_key: "control", is_control: true, totals: { impressions: 20_000, clicks: 900, conversions: 90, spend_ore: 0, revenue_ore: 0 } };
  const treatment: VariantInput = { variant_id: "v-b", variant_key: "b", is_control: false, totals: { impressions: 18_000, clicks: 1000, conversions: 130, spend_ore: 0, revenue_ore: 0 } };

  it("ctr: utvalget er visninger og treffene er klikk", () => {
    const evaluation = evaluateExperiment(plan("ctr"), [control, treatment]);
    const ci = evaluation.variants.find((v) => v.variant_key === "b")?.vs_control?.diff_ci;
    const ledger = estimateEffect({ kind: "proportion", treatment: { n: treatment.totals.impressions, value: treatment.totals.clicks }, control: { n: control.totals.impressions, value: control.totals.clicks } });
    if (!ci || !ledger.ok) throw new Error("test_fixture");
    expect(Math.abs(ledger.effect.ci_low - ci[0])).toBeLessThan(5e-9 + TOLERANCE);
    expect(Math.abs(ledger.effect.ci_high - ci[1])).toBeLessThan(5e-9 + TOLERANCE);
  });

  it("cvr: utvalget er klikk og treffene er konverteringer", () => {
    const evaluation = evaluateExperiment(plan("cvr"), [control, treatment]);
    const ci = evaluation.variants.find((v) => v.variant_key === "b")?.vs_control?.diff_ci;
    const ledger = estimateEffect({ kind: "proportion", treatment: { n: treatment.totals.clicks, value: treatment.totals.conversions }, control: { n: control.totals.clicks, value: control.totals.conversions } });
    if (!ci || !ledger.ok) throw new Error("test_fixture");
    expect(Math.abs(ledger.effect.ci_low - ci[0])).toBeLessThan(5e-9 + TOLERANCE);
    expect(Math.abs(ledger.effect.ci_high - ci[1])).toBeLessThan(5e-9 + TOLERANCE);
  });
});

describe("avvik kun ved marginen: intervallet er likt, men VEKST avgjør på samlet-varians-testen mens LAGERET påstår fra Wald-intervallet", () => {
  const SAMPLE = [500, 1000, 2000, 5000, 20_000] as const;
  const RATES = [0.01, 0.02, 0.05, 0.1, 0.3] as const;
  const LIFTS = [-0.5, -0.3, -0.1, 0, 0.05, 0.1, 0.2, 0.3, 0.5, 1.0] as const;

  it("alle avvik mellom «vekst: signifikant (p <= 0,05)» og «lager: intervallet utelukker 0» ligger ved z ≈ 1,96 (|z| mellom 1,4 og 2,4), i begge retninger; langt fra marginen er de enige", () => {
    let compared = 0;
    let ledgerStricter = 0;
    let ledgerLooser = 0;
    for (const n1 of SAMPLE) {
      for (const n2 of SAMPLE) {
        for (const rate of RATES) {
          for (const lift of LIFTS) {
            const x2 = Math.round(n2 * rate);
            const x1 = Math.round(n1 * rate * (1 + lift));
            if (x1 < 0 || x1 > n1) continue;
            const growth = twoProportionTest(x1, n1, x2, n2);
            const ledger = estimateEffect({ kind: "proportion", treatment: { n: n1, value: x1 }, control: { n: n2, value: x2 } });
            if (growth === null || !ledger.ok) throw new Error("test_fixture");
            compared += 1;
            const growthSignificant = growth.p_value <= 0.05;
            const ledgerExcludesZero = ledger.effect.ci_low > 0 || ledger.effect.ci_high < 0;
            if (growthSignificant === ledgerExcludesZero) continue;
            expect(Math.abs(growth.z), `${x1}/${n1} mot ${x2}/${n2}`).toBeGreaterThan(1.4);
            expect(Math.abs(growth.z), `${x1}/${n1} mot ${x2}/${n2}`).toBeLessThan(2.4);
            if (growthSignificant) ledgerStricter += 1;
            else ledgerLooser += 1;
          }
        }
      }
    }
    expect(compared).toBeGreaterThan(1000);
    // Avviket er REELT og går begge veier (ellers ville påstanden «lageret påstår ikke mer enn vekst» vært sann, og den er det ikke): lageret er strengere enn vekst for noen tall og mildere for andre.
    expect(ledgerStricter).toBeGreaterThan(0);
    expect(ledgerLooser).toBeGreaterThan(0);
  });

  it("et konkret eksempel hver vei (pinnet): 38/500 mot 50/1000 er signifikant hos vekst (p ≈ 0,043) men intervallet inkluderer 0 hos lageret; 35/500 mot 100/1000 er ikke signifikant hos vekst (p ≈ 0,056) men intervallet utelukker 0 (negativt) hos lageret", () => {
    const stricter = twoProportionTest(38, 500, 50, 1000);
    const stricterLedger = estimateEffect({ kind: "proportion", treatment: { n: 500, value: 38 }, control: { n: 1000, value: 50 } });
    expect(stricter?.p_value).toBeLessThan(0.05);
    if (!stricterLedger.ok) throw new Error("test_fixture");
    expect(stricterLedger.effect.ci_low).toBeLessThan(0);
    const looser = twoProportionTest(35, 500, 100, 1000);
    const looserLedger = estimateEffect({ kind: "proportion", treatment: { n: 500, value: 35 }, control: { n: 1000, value: 100 } });
    expect(looser?.p_value).toBeGreaterThan(0.05);
    if (!looserLedger.ok) throw new Error("test_fixture");
    expect(looserLedger.effect.ci_high).toBeLessThan(0);
  });
});

describe("påstandsvakten er aldri mildere enn vekstens samlet-varians-test for andeler (F-A1)", () => {
  const WINDOW_START = "2026-03-02T00:00:00.000Z";
  const closedClaim = (treatment: { n: number; value: number }, control: { n: number; value: number }, expected_direction: "increase" | "decrease" = "increase"): ClaimInput => ({
    observation: { method: "ab_test", metric_key: "ctr", metric_kind: "proportion", treatment, control, window_start: WINDOW_START, source_trust: "deterministic", data_quality: "ok", outcome_state: "SUCCESS", confounders: [] },
    experiment: { method: "ab_test", min_sample_per_arm: 30, registered_at: "2026-03-01T12:00:00.000Z", window_start: WINDOW_START, status: "closed", closed_at: "2026-03-10T00:00:00.000000Z", expected_direction, primary_metric_key: "ctr", primary_metric_kind: "proportion" },
    superseded: false
  });
  const hits = (n: number): number[] => [...new Set([0, 1, 4, 5, 6, Math.round(n * 0.1), Math.round(n * 0.25), Math.round(n * 0.5), Math.round(n * 0.75), n - 6, n - 5, n - 4, n - 1, n])].filter((x) => x >= 0 && x <= n).sort((a, b) => a - b);

  it("over et rutenett fra n = 30 og opp: en påstand (improved/worsened) gis bare der vekstens samlet-varians-test også er signifikant (p <= 0,05) i samme retning; vakten er strengere, aldri mildere, og uenighet mellom estimatorene gir ingen påstand", () => {
    const violations: string[] = [];
    let claims = 0;
    let growthOnly = 0;
    let disagree = 0;
    let compared = 0;
    for (const n1 of [30, 31, 40, 64, 100, 500]) {
      for (const n2 of [30, 31, 40, 64, 100, 500]) {
        for (const x1 of hits(n1)) {
          for (const x2 of hits(n2)) {
            const growth = twoProportionTest(x1, n1, x2, n2);
            if (growth === null) throw new Error("test_fixture");
            const a = classifyClaim(closedClaim({ n: n1, value: x1 }, { n: n2, value: x2 }));
            compared += 1;
            const label = `${x1}/${n1} mot ${x2}/${n2}: ${a.claim}/${a.reason}`;
            const growthSignificant = growth.p_value <= 0.05;
            if (a.claim === "improved" || a.claim === "worsened") {
              claims += 1;
              if (!growthSignificant) violations.push(`påstand uten at vekst er signifikant: ${label}`);
              if ((a.claim === "improved") !== growth.diff > 0) violations.push(`retning: ${label}`);
            } else if (growthSignificant) {
              growthOnly += 1;
            }
            if (a.reason === "estimators_disagree") disagree += 1;
          }
        }
      }
    }
    expect(violations.slice(0, 8)).toEqual([]);
    expect(compared).toBeGreaterThan(5000);
    // ikke vakuøst: vakten påstår noe, er strengere enn vekst for noen tall (hendelser, uenighet), og uenighet forekommer
    expect(claims).toBeGreaterThan(0);
    expect(growthOnly).toBeGreaterThan(0);
    expect(disagree).toBeGreaterThan(0);
  });

  it("de to pinnede eksemplene fra gulv-tabellen: 13/30 mot 6/30 (Wald-intervallet utelukker 0, vekstens z = 1,94 gjør det ikke) og 5/30 mot 5/100 (vekstens z = 2,10 er signifikant, Wald-intervallet utelukker ikke 0) gir begge estimators_disagree i lageret", () => {
    const waldOnly = twoProportionTest(13, 30, 6, 30);
    const pooledOnly = twoProportionTest(5, 30, 5, 100);
    expect(waldOnly?.p_value).toBeGreaterThan(0.05);
    expect((waldOnly?.diff_ci[0] ?? 0) > 0).toBe(true);
    expect(pooledOnly?.p_value).toBeLessThan(0.05);
    expect((pooledOnly?.diff_ci[0] ?? 1) <= 0).toBe(true);
    expect(classifyClaim(closedClaim({ n: 30, value: 13 }, { n: 30, value: 6 })).reason).toBe("estimators_disagree");
    expect(classifyClaim(closedClaim({ n: 30, value: 5 }, { n: 100, value: 5 })).reason).toBe("estimators_disagree");
  });
});

describe("planens konfidensnivå føres ikke videre (DEFERRED): lageret regner alltid 95 %", () => {
  it("ved nivå 0,99 gir vekst et videre intervall enn lageret for samme tall, og lageret bærer nivået 0,95 på effekten (aldri et nivå det ikke regnet med)", () => {
    const wide = twoProportionTest(160, 2000, 100, 2000, 0.99);
    const ledger = estimateEffect({ kind: "proportion", treatment: { n: 2000, value: 160 }, control: { n: 2000, value: 100 } });
    if (wide === null || !ledger.ok) throw new Error("test_fixture");
    expect(wide.diff_ci[0]).toBeLessThan(ledger.effect.ci_low);
    expect(wide.diff_ci[1]).toBeGreaterThan(ledger.effect.ci_high);
    expect(ledger.effect.level).toBe(0.95);
  });
});
