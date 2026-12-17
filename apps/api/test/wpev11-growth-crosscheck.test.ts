import { describe, expect, it } from "vitest";
import { OUTCOME_CONFIDENCE_LEVEL, OUTCOME_Z_95 } from "@jarvis/contracts";
import { evaluateExperiment, normalQuantile, twoProportionTest, type PlanInput, type VariantInput } from "@jarvis/growth";
import { classifyClaim, estimateEffect, pooledProportionZ, type ClaimInput } from "@jarvis/outcome-ledger";
import { buildProjection, type GrowthSource } from "../src/outcome-ledger-projector.ts";

/**
 * WP-EV11: KRYSS-TESTEN kontrakten peker på (`packages/contracts/src/outcome-ledger.ts`, «pinnet av en kryss-test i apps/api/test»): effektintervallet lagerets vakt utleder er NØYAKTIG det vekst-modulens `twoProportionTest` gir for samme tall, slik at en observasjon
 * i lageret og en evaluering i vekst-registeret aldri kan gi to ulike intervaller for de samme tallene. De to implementasjonene er bevisst uavhengige (lagerpakken importerer ikke vekst-modulen; grafen er låst av importgraf-testen), så det er DENNE testen som holder dem sammen.
 *
 * Ærlig om det som IKKE er likt (og er dokumentert som begrensning i runbooken): vekst og lager bruker FORSKJELLIGE estimatorer for AVGJØRELSEN. Vekst avgjør på samlet-varians-testens p-verdi mot et Bonferroni-justert nivå (alfa delt på antall sammenligninger), mot konfidensnivået i PLANEN
 * og mot en praktisk terskel (`min_effect_pct`); lageret påstår ut fra Wald-intervallet (usammenslått varians) og krever i tillegg samlet-varians-z, alltid på 95 % og uten justering og uten terskel. Intervallet er det samme når nivået er det samme; avgjørelsen er det IKKE, og avviket er ikke
 * begrenset til en smal randsone rundt z = 1,96 (se «estimatorene er ulike»). Derfor gir projektoren aldri en arm tilstanden SUCCESS som vekst ikke selv pekte ut som vinner (F-A2): lageret motsier aldri vekstens `no_winner` (se «vekstens dom er en øvre grense»).
 */
const TOLERANCE = 1e-9;

/** Utvalgsstørrelser og treff, inkl. kantene (0, 1, n-1, n) og et enkeltutvalg. */
const SIZES = [1, 2, 3, 7, 30, 100, 1000, 2000, 50_000, 1_000_000] as const;
const hitsOf = (n: number): number[] => [...new Set([0, 1, Math.floor(n * 0.05), Math.floor(n / 2), n - 1, n])].filter((x) => x >= 0 && x <= n);

/** En observasjon i et forhåndsregistrert, LUKKET eksperiment med maskinkilde og målt utfall (SUCCESS): hva vakten sier når INGENTING annet enn tallene skiller sakene. */
const WINDOW_START = "2026-03-02T00:00:00.000Z";
const closedClaim = (treatment: { n: number; value: number }, control: { n: number; value: number }, expected_direction: "increase" | "decrease" = "increase"): ClaimInput => ({
  observation: { method: "ab_test", metric_key: "ctr", metric_kind: "proportion", treatment, control, window_start: WINDOW_START, source_trust: "deterministic", data_quality: "ok", outcome_state: "SUCCESS", confounders: [] },
  experiment: { method: "ab_test", min_sample_per_arm: 30, registered_at: "2026-03-01T12:00:00.000Z", window_start: WINDOW_START, status: "closed", closed_at: "2026-03-10T00:00:00.000000Z", expected_direction, primary_metric_key: "ctr", primary_metric_kind: "proportion" },
  superseded: false
});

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

describe("estimatorene er ulike: intervallet er likt, men VEKST avgjør på samlet-varians-testen mens LAGERET påstår fra Wald-intervallet (avviket er ikke begrenset til randsonen)", () => {
  const SAMPLE = [500, 1000, 2000, 5000, 20_000] as const;
  const RATES = [0.01, 0.02, 0.05, 0.1, 0.3] as const;
  const LIFTS = [-0.5, -0.3, -0.1, 0, 0.05, 0.1, 0.2, 0.3, 0.5, 1.0] as const;

  it("PÅ DETTE RUTENETTET (utvalg 500 til 20 000, balanserte og ubalanserte, rater 1 til 30 %) ligger alle avvik mellom «vekst: signifikant (p <= 0,05)» og «lager: intervallet utelukker 0» ved |z| mellom 1,4 og 2,4, i begge retninger; det er en egenskap ved rutenettet, ikke en lov (se neste test)", () => {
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

  it("UTENFOR rutenettet (sjeldne hendelser og ubalanserte utvalg) avviker estimatorene også langt fra |z| = 1,96: «uenige kun i randsonen» er IKKE en egenskap ved estimatorene (pinnede eksempler; vakten gir likevel ingen retningspåstand der)", () => {
    // vekst signifikant (z = 3,16, p = 0,0016), men Wald-intervallet inkluderer 0
    const growthOnly = twoProportionTest(2, 1000, 0, 5000);
    const growthOnlyLedger = estimateEffect({ kind: "proportion", treatment: { n: 1000, value: 2 }, control: { n: 5000, value: 0 } });
    if (growthOnly === null || !growthOnlyLedger.ok) throw new Error("test_fixture");
    expect(growthOnly.p_value).toBeLessThan(0.01);
    expect(growthOnly.z).toBeGreaterThan(3);
    expect(growthOnlyLedger.effect.ci_low).toBeLessThan(0);
    // vekst IKKE signifikant (z = 1,0, p = 0,32), men Wald-intervallet utelukker 0
    const ledgerOnly = twoProportionTest(5, 5000, 0, 1000);
    const ledgerOnlyLedger = estimateEffect({ kind: "proportion", treatment: { n: 5000, value: 5 }, control: { n: 1000, value: 0 } });
    if (ledgerOnly === null || !ledgerOnlyLedger.ok) throw new Error("test_fixture");
    expect(ledgerOnly.p_value).toBeGreaterThan(0.3);
    expect(ledgerOnly.z).toBeLessThan(1.1);
    expect(ledgerOnlyLedger.effect.ci_low).toBeGreaterThan(0);
    // lageret gir ingen retningspåstand for noen av dem (utvalgsporten: minst 5 treff og 5 bom i begge armer)
    const claim = (treatment: { n: number; value: number }, control: { n: number; value: number }) => classifyClaim(closedClaim(treatment, control)).claim;
    expect(claim({ n: 1000, value: 2 }, { n: 5000, value: 0 })).toBe("insufficient_evidence");
    expect(claim({ n: 5000, value: 5 }, { n: 1000, value: 0 })).toBe("insufficient_evidence");
  });
});

describe("påstandsvakten er aldri mildere enn vekstens samlet-varians-test for andeler (F-A1)", () => {
  const hits =(n: number): number[] => [...new Set([0, 1, 4, 5, 6, Math.round(n * 0.1), Math.round(n * 0.25), Math.round(n * 0.5), Math.round(n * 0.75), n - 6, n - 5, n - 4, n - 1, n])].filter((x) => x >= 0 && x <= n).sort((a, b) => a - b);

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

describe("vekstens dom er en øvre grense for lagerets påstand (F-A2): `no_winner` blir aldri `improved`", () => {
  type Counts = { impressions: number; clicks: number; conversions: number; spend_ore: number; revenue_ore: number };
  const arm = (impressions: number, clicks: number): Counts => ({ impressions, clicks, conversions: 0, spend_ore: 0, revenue_ore: 0 });
  const planOf = (over: Partial<PlanInput> = {}): PlanInput => ({ primary_metric: "ctr", min_impressions_per_variant: 1000, min_conversions_per_variant: 0, confidence_level: 0.95, min_effect_pct: 0, ...over });
  const variantsOf = (control: Counts, treatments: readonly Counts[]): VariantInput[] => [
    { variant_id: "grw-xv-control", variant_key: "control", is_control: true, totals: control },
    ...treatments.map((totals, i): VariantInput => ({ variant_id: `grw-xv-t${i}`, variant_key: `t${i}`, is_control: false, totals }))
  ];

  interface ArmClaim { readonly variant_id: string; readonly state: string; readonly claim: string; readonly reason: string; readonly claimIfMeasured: string }
  /** Vekstens EGEN evaluering (`evaluateExperiment`) lagres som utfall (verdikt og vinner-id fra evalueringen, avgjort av regelen), projiseres av den EKTE avbildningen og vurderes av lagerets EKTE vakt (eksperimentet er forhåndsregistrert og lukket, kilden er maskin). */
  function through(plan: PlanInput, variants: readonly VariantInput[]) {
    const evaluation = evaluateExperiment(plan, variants);
    const source: GrowthSource = {
      experiment_id: "grw-ex-1",
      experiment_status: "concluded",
      outcome: { id: "grw-xr-1", verdict: evaluation.verdict, winner_variant_id: evaluation.winner_variant_id, decided_by: "rule", primary_metric: plan.primary_metric, evidence: { evaluation }, created_at: "2026-12-29T00:00:00.000000Z" },
      plan: { primary_metric: plan.primary_metric, metric_direction: "higher_is_better", window_start: "2026-12-20", window_end_exclusive: "2026-12-28", window_days: 8, min_impressions: String(plan.min_impressions_per_variant), updated_at: "2026-12-16T08:00:00.123456Z" },
      variants: variants.map((v, i) => ({ variant_id: v.variant_id, variant_key: v.variant_key, variant_kind: "creative", is_control: v.is_control, created_at: `2026-12-16T08:00:0${i + 1}.000000Z` })),
      observations: { rows: 16, machine_sourced: true }
    };
    const built = buildProjection(source);
    if (!built.ok) throw new Error(`test_fixture: skipped ${built.reason}`);
    const { projection } = built;
    const experiment = { method: "ab_test" as const, min_sample_per_arm: projection.experiment.min_sample_per_arm, registered_at: projection.experiment.registered_at as string, window_start: projection.experiment.window_start, status: "closed" as const, closed_at: "2026-12-30T00:00:00.000000Z", expected_direction: projection.experiment.expected_direction, primary_metric_key: projection.experiment.primary_metric_key, primary_metric_kind: projection.experiment.primary_metric_kind };
    const arms: ArmClaim[] = projection.arms.map((a) => {
      const o = a.observation;
      if (o === null) throw new Error("test_fixture: observation not representable");
      const facts = { method: o.method, metric_key: o.metric_key, metric_kind: o.metric_kind, treatment: o.treatment, control: o.control, window_start: o.window_start, recorded_at: "2026-12-31T00:00:00.000000Z", source_trust: o.source_trust, data_quality: o.data_quality, confounders: o.confounders };
      const assessed = classifyClaim({ observation: { ...facts, outcome_state: o.outcome_state }, experiment, superseded: false });
      // hva vakten HADDE sagt om armen var målt (SUCCESS): beviset for at saken ikke er tom
      const ifMeasured = classifyClaim({ observation: { ...facts, outcome_state: "SUCCESS" }, experiment, superseded: false });
      return { variant_id: a.decision.subject_id, state: o.outcome_state, claim: assessed.claim, reason: assessed.reason, claimIfMeasured: ifMeasured.claim };
    });
    return { evaluation, arms };
  }
  const NOT_USABLE = { claim: "insufficient_evidence", reason: "outcome_unusable" } as const;

  it("Bonferroni med to behandlinger: begge har p ≈ 0,03 (over justert nivå 0,025, under 0,05) → vekst sier `no_winner`, og lageret gir INGEN `improved` (begge armer er UNKNOWN), selv om vakten alene ville sagt `improved`", () => {
    const { evaluation, arms } = through(planOf(), variantsOf(arm(1000, 100), [arm(1000, 131), arm(1000, 131)]));
    expect(evaluation.verdict).toBe("no_winner");
    expect(evaluation.alpha_adjusted).toBe(0.025);
    for (const v of evaluation.variants.filter((x) => !x.is_control)) {
      expect(v.vs_control?.p_value ?? 0).toBeGreaterThan(0.025);
      expect(v.vs_control?.p_value ?? 1).toBeLessThan(0.05);
    }
    expect(arms.map((a) => [a.state, a.claim, a.reason])).toEqual([["UNKNOWN", NOT_USABLE.claim, NOT_USABLE.reason], ["UNKNOWN", NOT_USABLE.claim, NOT_USABLE.reason]]);
    expect(arms.map((a) => a.claimIfMeasured)).toEqual(["improved", "improved"]);
  });

  it("Bonferroni med fire behandlinger: p ≈ 0,018 mot justert nivå 0,0125 → `no_winner`, og ingen av de fire armene blir `improved`", () => {
    const { evaluation, arms } = through(planOf(), variantsOf(arm(1000, 100), [arm(1000, 134), arm(1000, 134), arm(1000, 134), arm(1000, 134)]));
    expect(evaluation.verdict).toBe("no_winner");
    expect(evaluation.alpha_adjusted).toBe(0.0125);
    expect(arms).toHaveLength(4);
    for (const a of arms) expect([a.state, a.claim, a.reason, a.claimIfMeasured]).toEqual(["UNKNOWN", NOT_USABLE.claim, NOT_USABLE.reason, "improved"]);
  });

  it("praktisk terskel: `min_effect_pct` 10 med et løft på 3 % er signifikant men ikke praktisk → `no_winner`, og lageret gir ikke `improved`", () => {
    const { evaluation, arms } = through(planOf({ min_effect_pct: 10 }), variantsOf(arm(200_000, 20_000), [arm(200_000, 20_600)]));
    const vs = evaluation.variants.find((v) => !v.is_control)?.vs_control;
    expect(vs?.significant).toBe(true);
    expect(vs?.practical).toBe(false);
    expect(evaluation.verdict).toBe("no_winner");
    expect(arms.map((a) => [a.state, a.claim, a.reason, a.claimIfMeasured])).toEqual([["UNKNOWN", NOT_USABLE.claim, NOT_USABLE.reason, "improved"]]);
  });

  it("planens konfidensnivå 0,99: vekst sier `no_winner` for tall der lagerets 95 %-intervall utelukker 0, og lageret gir ikke `improved`", () => {
    const { evaluation, arms } = through(planOf({ confidence_level: 0.99 }), variantsOf(arm(1000, 100), [arm(1000, 131)]));
    expect(evaluation.verdict).toBe("no_winner");
    expect(evaluation.variants.find((v) => !v.is_control)?.vs_control?.significant).toBe(false);
    expect(arms.map((a) => [a.state, a.claim, a.reason, a.claimIfMeasured])).toEqual([["UNKNOWN", NOT_USABLE.claim, NOT_USABLE.reason, "improved"]]);
  });

  it("en ekte `winner`: KUN vinnerarmen er målt og får `improved`; en annen arm som også er signifikant men mindre forbedret er UNKNOWN (kjent kostnad: lageret har ikke `improved` for toer)", () => {
    const { evaluation, arms } = through(planOf(), variantsOf(arm(1000, 100), [arm(1000, 160), arm(1000, 150)]));
    expect(evaluation.verdict).toBe("winner");
    expect(evaluation.winner_variant_id).toBe("grw-xv-t0");
    expect(evaluation.variants.find((v) => v.variant_id === "grw-xv-t1")?.vs_control?.significant).toBe(true);
    expect(arms.map((a) => [a.variant_id, a.state, a.claim, a.reason])).toEqual([
      ["grw-xv-t0", "SUCCESS", "improved", "controlled_effect"],
      ["grw-xv-t1", "UNKNOWN", NOT_USABLE.claim, NOT_USABLE.reason]
    ]);
    // uten at toeren er målt ville vakten ellers også gitt den `improved`: det er dommen fra vekst som holder den tilbake
    expect(arms[1]?.claimIfMeasured).toBe("improved");
  });

  it("over et rutenett av design (1 til 4 behandlinger, utvalg, rater, løft, praktisk terskel og plannivå): når vekst IKKE har en vinner gir lageret ingen påstand for noen arm, og ved `winner` kan bare vinnerarmen få en annen grunn enn `outcome_unusable`", () => {
    let evaluated = 0;
    let noWinner = 0;
    let winners = 0;
    let guardWouldHaveClaimed = 0;
    for (const k of [1, 2, 3, 4]) {
      for (const n of [1000, 5000]) {
        for (const rate of [0.05, 0.1]) {
          for (const lift of [0.1, 0.2, 0.3, 0.5]) {
            for (const min_effect_pct of [0, 5, 10, 25]) {
              for (const confidence_level of [0.9, 0.95, 0.99]) {
                const treatment = arm(n, Math.round(n * rate * (1 + lift)));
                const { evaluation, arms } = through(planOf({ min_effect_pct, confidence_level }), variantsOf(arm(n, Math.round(n * rate)), Array.from({ length: k }, () => treatment)));
                const label = `k=${k} n=${n} rate=${rate} lift=${lift} min=${min_effect_pct} level=${confidence_level}`;
                evaluated += 1;
                if (evaluation.verdict !== "winner") {
                  noWinner += 1;
                  expect(arms.every((a) => a.state === "UNKNOWN" && a.claim === NOT_USABLE.claim && a.reason === NOT_USABLE.reason), label).toBe(true);
                  if (arms.some((a) => a.claimIfMeasured === "improved" || a.claimIfMeasured === "worsened")) guardWouldHaveClaimed += 1;
                } else {
                  winners += 1;
                  for (const a of arms) {
                    if (a.variant_id === evaluation.winner_variant_id) expect([a.state, a.reason], label).not.toEqual(["UNKNOWN", NOT_USABLE.reason]);
                    else expect([a.state, a.claim, a.reason], label).toEqual(["UNKNOWN", NOT_USABLE.claim, NOT_USABLE.reason]);
                  }
                }
              }
            }
          }
        }
      }
    }
    expect(evaluated).toBe(4 * 2 * 2 * 4 * 4 * 3);
    // ikke vakuøst: rutenettet har både avgjorte og uavgjorte utfall, og i en rekke `no_winner`-tilfeller ville vakten alene ha gitt en retningspåstand
    expect(winners).toBeGreaterThan(20);
    expect(noWinner).toBeGreaterThan(20);
    expect(guardWouldHaveClaimed).toBeGreaterThan(10);
  });
});
