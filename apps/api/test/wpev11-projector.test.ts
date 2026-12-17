import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { OutcomeDecisionInputSchema, OutcomeExperimentInputSchema, OutcomeObservationInputSchema } from "@jarvis/contracts";
import { MAX_EXPERIMENTS_PER_TENANT_RUN, SKIP_REASONS, buildProjection, failureCode, type BuildResult, type GrowthSource, type Projection } from "../src/outcome-ledger-projector.ts";

/**
 * WP-EV11 punkt 9 (ren avbildning, uten database): hva projektoren gjør av det vekstregisteret leverer. Hvert valg som avgjør hva lagerets egen vakt kan si er pinnet her (kildetillit, utfallstilstand, registreringstid, nominelle tall, hopp i stedet for gjetting, ingen fritekst).
 * Beviset mot ekte Postgres (rader, påstander, idempotens, avbrudd, isolasjon) er `wpev11-projector-db.test.ts`.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SOURCE = readFileSync(join(ROOT, "apps/api/src/outcome-ledger-projector.ts"), "utf8");

type Totals = { impressions: number; clicks: number; conversions: number; spend_ore: number; revenue_ore: number };
const totals = (over: Partial<Totals> = {}): Totals => ({ impressions: 2000, clicks: 100, conversions: 10, spend_ore: 100_000, revenue_ore: 200_000, ...over });

interface Over {
  status?: string;
  metric?: string;
  verdict?: string;
  evalVerdict?: string;
  decidedBy?: string;
  quality?: string[];
  control?: Partial<Totals>;
  treatment?: Partial<Totals>;
  machine?: boolean;
  rows?: number;
  minImpressions?: string;
  direction?: string;
  kind?: string;
  windowDays?: number;
  planUpdatedAt?: string;
  variantsCreatedAt?: [string, string];
  /** Når utfallet ble lagret i vekstregisteret (UTC, mikrosekund). Standard: etter planlagt vindusslutt. */
  outcomeCreatedAt?: string;
  windowStart?: string;
  windowEndExclusive?: string;
  /** Vinnervariantens id i utfallet (`winner_variant_id`). Standard: behandlingsvarianten `grw-xv-b` ved verdikt `winner`, ellers ingen (som vekstregisterets egen regel: en vinner finnes bare ved `winner`). */
  winner?: string | null;
}
function source(o: Over = {}): GrowthSource {
  const metric = o.metric ?? "ctr";
  const variants = [
    { variant_id: "grw-xv-control", variant_key: "control", is_control: true, totals: totals(o.control) },
    { variant_id: "grw-xv-b", variant_key: "b", is_control: false, totals: totals({ clicks: 160, conversions: 20, spend_ore: 100_000, revenue_ore: 400_000, ...o.treatment }) }
  ];
  return {
    experiment_id: "grw-ex-1",
    experiment_status: o.status ?? "concluded",
    outcome: {
      id: "grw-xr-1", verdict: o.verdict ?? "winner", winner_variant_id: o.winner !== undefined ? o.winner : (o.verdict ?? "winner") === "winner" ? "grw-xv-b" : null, decided_by: o.decidedBy ?? "rule", primary_metric: metric, created_at: o.outcomeCreatedAt ?? "2026-12-29T00:00:00.000000Z",
      evidence: { evaluation: { metric, verdict: o.evalVerdict ?? o.verdict ?? "winner", data_quality: o.quality ?? [], variants }, owner_override: false }
    },
    plan: {
      primary_metric: metric, metric_direction: o.direction ?? "higher_is_better", window_start: o.windowStart ?? "2026-12-20", window_end_exclusive: o.windowEndExclusive ?? "2026-12-28", window_days: o.windowDays ?? 8,
      min_impressions: o.minImpressions ?? "1000", updated_at: o.planUpdatedAt ?? "2026-12-16T08:00:00.123456Z"
    },
    variants: [
      { variant_id: "grw-xv-control", variant_key: "control", variant_kind: "creative", is_control: true, created_at: o.variantsCreatedAt?.[0] ?? "2026-12-16T08:00:01.000000Z" },
      { variant_id: "grw-xv-b", variant_key: "b", variant_kind: o.kind ?? "creative", is_control: false, created_at: o.variantsCreatedAt?.[1] ?? "2026-12-16T08:00:02.000000Z" }
    ],
    observations: { rows: o.rows ?? 16, machine_sourced: o.machine ?? true }
  };
}
const projectionOf = (result: BuildResult): Projection => {
  if (!result.ok) throw new Error(`skipped: ${result.reason}`);
  return result.projection;
};
const reason = (result: BuildResult): string => (result.ok ? "ok" : result.reason);

describe("det normale tilfellet: avgjort av en regel, maskinkilder", () => {
  const p = projectionOf(buildProjection(source()));

  it("eksperimentet: ab_test, domene ads, nøkler utledet av kilde-id, nominell fordeling, utvalgskrav fra planen, vindu fra planen (dagen etter siste dag som slutt)", () => {
    expect(p.experiment).toEqual({
      idempotency_key: "grw-exp:grw-ex-1", domain: "ads", method: "ab_test", control_arm_key: "arm_control", treatment_arm_keys: ["arm_b"], control_share_bp: 5000, min_sample_per_arm: 1000,
      primary_metric_key: "ctr", primary_metric_kind: "proportion", expected_direction: "increase", window_start: "2026-12-20T00:00:00Z", window_end: "2026-12-28T00:00:00Z",
      registered_at: "2026-12-16T08:00:02.000000Z", status: "running"
    });
    expect(p.target_status).toBe("closed");
    expect(p.outcome_id).toBe("grw-xr-1");
  });

  it("beslutningen per behandlingsvariant: peker på varianten (aldri et navn), risikoklasse B, forventet vindu fra planen", () => {
    expect(p.arms).toHaveLength(1);
    expect(p.arms[0]?.decision).toEqual({
      idempotency_key: "grw-dec:grw-ex-1:b", domain: "ads", decision_kind: "ad_variant_test", strategy_key: "creative", subject_kind: "experiment_variant", subject_id: "grw-xv-b", risk_class: "B",
      expected_metric_key: "ctr", expected_direction: "increase", expected_window_days: 8, arm: "arm_b", decided_at: "2026-12-16T08:00:02.000000Z"
    });
  });

  it("observasjonen: oppsummerte tall fra utfallets egen lagrede evaluering, kilden som PEKER, deterministisk kilde, SUCCESS, ingen forstyrrende faktorer", () => {
    expect(p.arms[0]?.observation).toEqual({
      idempotency_key: "grw-obs:grw-xr-1:b", arm_key: "arm_b", metric_key: "ctr", metric_kind: "proportion", treatment: { n: 2000, value: 160 }, control: { n: 2000, value: 100 },
      window_start: "2026-12-20T00:00:00Z", window_end: "2026-12-28T00:00:00Z", measurement_source_kind: "growth_experiment_outcome", measurement_source_id: "grw-xr-1",
      source_trust: "deterministic", verifier_kind: "rule", outcome_state: "SUCCESS", data_quality: "ok", confounders: [], method: "ab_test"
    });
  });

  it("alt som føres passerer lagerets egne skjema (kontrakten): ingen avvisning på formen", () => {
    const experimentId = `oex_${"a".repeat(32)}`;
    const decisionId = `odc_${"b".repeat(32)}`;
    expect(OutcomeExperimentInputSchema.safeParse(p.experiment).success).toBe(true);
    const arm = p.arms[0]!;
    expect(OutcomeDecisionInputSchema.safeParse({ ...arm.decision, experiment_id: experimentId }).success).toBe(true);
    expect(OutcomeObservationInputSchema.safeParse({ ...arm.observation, decision_id: decisionId, experiment_id: experimentId }).success).toBe(true);
  });

  it("produsenten oppgir ALDRI kausal tillit eller en påstand (kun lagerets vakt utleder dem), og verktøyet har ingen fritekst i noe felt", () => {
    const text = JSON.stringify(p);
    for (const forbidden of ["causal_confidence", "claim", "improved", "winner", "no_winner", "rationale", "hypothesis", "result_summary"]) expect(text, forbidden).not.toContain(forbidden);
  });
});

describe("kildetillit: deterministisk KUN når en regel avgjorde OG alle rader i vinduet er maskinkilder", () => {
  const trust = (o: Over): string | undefined => projectionOf(buildProjection(source(o))).arms[0]?.observation?.source_trust;
  it.each([
    { name: "regel + maskinkilder", over: {}, expected: "deterministic" },
    { name: "eieren avgjorde", over: { decidedBy: "owner" }, expected: "owner_confirmed" },
    { name: "en rad som ikke er maskinkilde", over: { machine: false }, expected: "owner_confirmed" },
    { name: "ingen observasjonsrader i vinduet", over: { rows: 0 }, expected: "owner_confirmed" },
    { name: "eieren + manuell", over: { decidedBy: "owner", machine: false }, expected: "owner_confirmed" },
    { name: "ukjent avgjører (aldri deterministisk)", over: { decidedBy: "system" }, expected: "owner_confirmed" }
  ])("$name -> $expected", ({ over, expected }) => {
    expect(trust(over)).toBe(expected);
  });

  it("verifier følger avgjøreren: eieren er `owner`; alt annet er `rule`", () => {
    expect(projectionOf(buildProjection(source({ decidedBy: "owner" }))).arms[0]?.observation?.verifier_kind).toBe("owner");
    expect(projectionOf(buildProjection(source({ decidedBy: "rule" }))).arms[0]?.observation?.verifier_kind).toBe("rule");
  });
});

describe("utfallstilstanden beskriver MÅLINGEN, ikke kildens dom", () => {
  const state = (o: Over): string | undefined => projectionOf(buildProjection(source(o))).arms[0]?.observation?.outcome_state;
  it("winner er SUCCESS for vinnerarmen; no_winner er UNKNOWN (F-A2: vekstens dom er en øvre grense); inconclusive er UNKNOWN; abandoned er ABORTED; et uavgjort utfall der evalueringen selv sa inconclusive er UNKNOWN", () => {
    expect(state({ verdict: "winner" })).toBe("SUCCESS");
    expect(state({ verdict: "no_winner" })).toBe("UNKNOWN");
    expect(state({ verdict: "inconclusive", status: "running" })).toBe("UNKNOWN");
    expect(state({ verdict: "abandoned", evalVerdict: "no_winner", status: "abandoned" })).toBe("ABORTED");
    expect(state({ verdict: "winner", evalVerdict: "inconclusive", decidedBy: "owner" })).toBe("UNKNOWN");
  });

  it("målestatus følger kildens egen status: concluded -> closed, abandoned -> aborted, ellers (running/draft) forblir eksperimentet running", () => {
    const target = (status: string): string => projectionOf(buildProjection(source({ status }))).target_status;
    expect(target("concluded")).toBe("closed");
    expect(target("abandoned")).toBe("aborted");
    expect(target("running")).toBe("running");
    expect(target("draft")).toBe("running");
  });

  it("evalueringens datakvalitetsmerknader gir `degraded`; ingen merknader gir `ok`", () => {
    const quality = (q: string[]): string | undefined => projectionOf(buildProjection(source({ quality: q }))).arms[0]?.observation?.data_quality;
    expect(quality([])).toBe("ok");
    expect(quality(["low_sample"])).toBe("degraded");
    expect(quality(["a", "b"])).toBe("degraded");
  });
});

describe("utfallstilstanden er PER ARM, og vekstens dom er en øvre grense for hva lageret kan påstå (F-A2)", () => {
  /** Kontroll og tre behandlingsarmer (a, b, c); alle med samme tall, så ingenting i tallene skiller dem: bare kildens dom gjør det. */
  const threeArms = (o: Over = {}): GrowthSource => {
    const base = source(o);
    const evaluation = (base.outcome.evidence as { evaluation: { variants: unknown[] } }).evaluation;
    for (const key of ["a", "c"]) evaluation.variants.push({ variant_id: `grw-xv-${key}`, variant_key: key, is_control: false, totals: totals({ clicks: 160, conversions: 20, spend_ore: 100_000, revenue_ore: 400_000 }) });
    return { ...base, variants: [...base.variants, ...["a", "c"].map((key, i) => ({ variant_id: `grw-xv-${key}`, variant_key: key, variant_kind: "creative", is_control: false, created_at: `2026-12-16T08:00:0${3 + i}.000000Z` }))] };
  };
  const states = (s: GrowthSource): Record<string, string | undefined> => Object.fromEntries(projectionOf(buildProjection(s)).arms.map((a) => [a.variant_key, a.observation?.outcome_state]));

  it("`no_winner` gir UNKNOWN for ALLE armer, også en arm med tall som ser ut som en forbedring (vekstens dom bruker flerhetskorreksjon, praktisk terskel og plannivå, som vakten ikke har)", () => {
    expect(states(threeArms({ verdict: "no_winner" }))).toEqual({ a: "UNKNOWN", b: "UNKNOWN", c: "UNKNOWN" });
    expect(states(source({ verdict: "no_winner" }))).toEqual({ b: "UNKNOWN" });
    // også når eieren har avgjort og kildens evaluering sa `winner`: eierens dom er `no_winner`
    expect(states(threeArms({ verdict: "no_winner", evalVerdict: "winner", decidedBy: "owner" }))).toEqual({ a: "UNKNOWN", b: "UNKNOWN", c: "UNKNOWN" });
  });

  it("`winner` gir SUCCESS KUN for armen utfallet pekte ut (`winner_variant_id`); alle andre armer er UNKNOWN, uansett tall", () => {
    expect(states(threeArms({ verdict: "winner", winner: "grw-xv-a" }))).toEqual({ a: "SUCCESS", b: "UNKNOWN", c: "UNKNOWN" });
    expect(states(threeArms({ verdict: "winner", winner: "grw-xv-b" }))).toEqual({ a: "UNKNOWN", b: "SUCCESS", c: "UNKNOWN" });
    expect(states(threeArms({ verdict: "winner", winner: "grw-xv-c" }))).toEqual({ a: "UNKNOWN", b: "UNKNOWN", c: "SUCCESS" });
    expect(states(source({ verdict: "winner" }))).toEqual({ b: "SUCCESS" });
  });

  it("en vinner som ikke peker på en behandlingsarm gir ingen SUCCESS: ingen vinner-id, kontrollen (eieren kan velge den), en id som ikke finnes eller en id med annen skrivemåte", () => {
    for (const winner of [null, "grw-xv-control", "grw-xv-finnes-ikke", "GRW-XV-B", " grw-xv-b", "grw-xv-b ", ""]) {
      expect(states(threeArms({ verdict: "winner", winner })), String(winner)).toEqual({ a: "UNKNOWN", b: "UNKNOWN", c: "UNKNOWN" });
    }
  });

  it("`inconclusive` er UNKNOWN for alle armer og `abandoned` er ABORTED for alle (også om raden bærer en vinner-id: rekkefølgen er forlatt, så ikke avgjort, så vinner)", () => {
    for (const winner of [null, "grw-xv-a", "grw-xv-b"]) {
      expect(states(threeArms({ verdict: "inconclusive", winner, status: "running" })), `inconclusive ${winner}`).toEqual({ a: "UNKNOWN", b: "UNKNOWN", c: "UNKNOWN" });
      // forlatt er forlatt uansett hva evalueringen sa (også en evaluering som selv var `inconclusive`)
      for (const evalVerdict of ["winner", "no_winner", "inconclusive"]) {
        expect(states(threeArms({ verdict: "abandoned", evalVerdict, winner, status: "abandoned" })), `abandoned ${evalVerdict} ${winner}`).toEqual({ a: "ABORTED", b: "ABORTED", c: "ABORTED" });
      }
    }
    // en uavgjort evaluering (eieren avgjorde `winner` mot en evaluering som sa `inconclusive`) gir ingen SUCCESS heller
    expect(states(threeArms({ verdict: "winner", evalVerdict: "inconclusive", decidedBy: "owner", winner: "grw-xv-b" }))).toEqual({ a: "UNKNOWN", b: "UNKNOWN", c: "UNKNOWN" });
  });

  it("et verdikt lageret ikke kjenner gir ingen SUCCESS (feiler lukket), og ingen kombinasjon gir noen gang FAILED eller PARTIAL: lageret setter aldri FAILED på egen hånd (tilstanden heter FAILED i kontrakten)", () => {
    const seen = new Set<string>();
    for (const verdict of ["winner", "no_winner", "inconclusive", "abandoned", "ukjent", "", "WINNER"]) {
      for (const evalVerdict of ["winner", "no_winner", "inconclusive"]) {
        for (const winner of [null, "grw-xv-a", "grw-xv-b", "grw-xv-control"]) {
          for (const decidedBy of ["rule", "owner"]) {
            const result = states(threeArms({ verdict, evalVerdict, winner, decidedBy }));
            for (const state of Object.values(result)) seen.add(state ?? "");
            if (!["winner", "abandoned", "inconclusive", "no_winner"].includes(verdict) || verdict === "no_winner") expect(Object.values(result), `${verdict}/${evalVerdict}/${winner}`).not.toContain("SUCCESS");
          }
        }
      }
    }
    expect([...seen].sort()).toEqual(["ABORTED", "SUCCESS", "UNKNOWN"]);
  });

  it("vinneren leses fra utfallets EGEN kolonne (`winner_variant_id`), ikke fra evalueringen i evidensen: eieren kan overstyre avgjørelsen, og da er evalueringen ikke det som ble besluttet", () => {
    const s = threeArms({ verdict: "winner", winner: "grw-xv-c" });
    const evaluation = (s.outcome.evidence as { evaluation: Record<string, unknown> }).evaluation;
    evaluation["winner_variant_id"] = "grw-xv-a";
    expect(states(s)).toEqual({ a: "UNKNOWN", b: "UNKNOWN", c: "SUCCESS" });
    const reads = SOURCE.slice(SOURCE.indexOf("export async function readGrowthSources"), SOURCE.indexOf("// Føring (skriveporten)"));
    expect(reads).toMatch(/o\.winner_variant_id/);
    expect(reads).toMatch(/winner_variant_id: c\.winner_variant_id/);
  });

  it("vinnerarmen får bare SUCCESS (en måling), aldri en påstand eller kausal tillit fra produsenten: resten av raden er lik for alle armer", () => {
    const p = projectionOf(buildProjection(threeArms({ verdict: "winner", winner: "grw-xv-a" })));
    const rest = p.arms.map((a) => ({ ...a.observation, idempotency_key: "", arm_key: "", outcome_state: "" }));
    expect(rest[0]).toEqual(rest[1]);
    expect(rest[1]).toEqual(rest[2]);
    expect(JSON.stringify(p)).not.toContain("causal_confidence");
  });
});

describe("metrikkene: tallene i metrikkens egne enheter; forholdstall er representert men støttes ikke av lagerets vakt", () => {
  const obs = (metric: string, over: Over = {}) => projectionOf(buildProjection(source({ metric, ...over }))).arms[0]?.observation;
  it("ctr: n = visninger, treff = klikk; cvr: n = klikk, treff = konverteringer (andeler)", () => {
    expect(obs("ctr")).toMatchObject({ metric_kind: "proportion", treatment: { n: 2000, value: 160 }, control: { n: 2000, value: 100 } });
    expect(obs("cvr")).toMatchObject({ metric_kind: "proportion", treatment: { n: 160, value: 20 }, control: { n: 100, value: 10 } });
  });

  it("cpc, cpa, roas: ratio_of_sums med nevneren som n og forholdstallet som verdi (null i nevneren gir 0, aldri NaN eller uendelig)", () => {
    expect(obs("cpc")).toMatchObject({ metric_kind: "ratio_of_sums", treatment: { n: 160, value: 100_000 / 160 }, control: { n: 100, value: 1000 } });
    expect(obs("cpa")).toMatchObject({ metric_kind: "ratio_of_sums", treatment: { n: 20, value: 5000 }, control: { n: 10, value: 10_000 } });
    expect(obs("roas")).toMatchObject({ metric_kind: "ratio_of_sums", treatment: { n: 100_000, value: 4 }, control: { n: 100_000, value: 2 } });
    for (const metric of ["cpc", "cpa", "roas"]) {
      const zero = obs(metric, { treatment: { clicks: 0, conversions: 0, spend_ore: 0, revenue_ore: 0 }, control: { clicks: 0, conversions: 0, spend_ore: 0, revenue_ore: 0 } });
      expect(zero?.treatment.value, metric).toBe(0);
      expect(Number.isFinite(zero?.control?.value), metric).toBe(true);
    }
  });

  it("retningen følger planen: lower_is_better -> decrease, ellers increase", () => {
    expect(projectionOf(buildProjection(source({ metric: "cpa", direction: "lower_is_better" }))).experiment.expected_direction).toBe("decrease");
    expect(projectionOf(buildProjection(source({ metric: "ctr", direction: "higher_is_better" }))).experiment.expected_direction).toBe("increase");
  });

  it("tall som ikke kan representeres (klikk over visninger er en kildefeil) gir en beslutning UTEN observasjon, aldri et avrundet eller avkortet tall", () => {
    const p = projectionOf(buildProjection(source({ treatment: { clicks: 3000 } })));
    expect(p.arms[0]?.decision.idempotency_key).toBe("grw-dec:grw-ex-1:b");
    expect(p.arms[0]?.observation).toBeNull();
    expect(projectionOf(buildProjection(source({ control: { clicks: 2001 } }))).arms[0]?.observation).toBeNull();
  });
});

describe("registreringstiden og risikoklassen", () => {
  it("`registered_at` er den SENESTE av planens `updated_at` og variantenes `created_at` (en omskrevet plan kan aldri stå som forhåndsregistrert)", () => {
    const at = (o: Over): string => projectionOf(buildProjection(source(o))).experiment.registered_at ?? "";
    expect(at({ planUpdatedAt: "2026-12-17T09:00:00.000000Z" })).toBe("2026-12-17T09:00:00.000000Z");
    expect(at({ planUpdatedAt: "2026-12-10T09:00:00.000000Z" })).toBe("2026-12-16T08:00:02.000000Z");
    expect(at({ planUpdatedAt: "2026-12-10T09:00:00.000000Z", variantsCreatedAt: ["2026-12-18T00:00:00.000000Z", "2026-12-12T00:00:00.000000Z"] })).toBe("2026-12-18T00:00:00.000000Z");
  });

  it("budsjett- og budvarianter er klasse C; alt annet er B", () => {
    const risk = (kind: string): string | undefined => projectionOf(buildProjection(source({ kind }))).arms[0]?.decision.risk_class;
    expect(risk("budget")).toBe("C");
    expect(risk("bid")).toBe("C");
    for (const kind of ["creative", "audience", "landing", "targeting", "other"]) expect(risk(kind), kind).toBe("B");
  });

  it("forventet vindu klemmes til 1-366 dager", () => {
    expect(projectionOf(buildProjection(source({ windowDays: 400 }))).arms[0]?.decision.expected_window_days).toBe(366);
    expect(projectionOf(buildProjection(source({ windowDays: 0 }))).arms[0]?.decision.expected_window_days).toBe(1);
  });

  it("utvalgskravet fra planen føres uendret fra gulvet (30) og opp; under gulvet hoppes eksperimentet over (aldri hevet til gulvet, aldri senket)", () => {
    expect(projectionOf(buildProjection(source({ minImpressions: "30" }))).experiment.min_sample_per_arm).toBe(30);
    expect(projectionOf(buildProjection(source({ minImpressions: "31" }))).experiment.min_sample_per_arm).toBe(31);
    expect(projectionOf(buildProjection(source({ minImpressions: "250000" }))).experiment.min_sample_per_arm).toBe(250_000);
    expect(projectionOf(buildProjection(source({ minImpressions: "1000000000" }))).experiment.min_sample_per_arm).toBe(1_000_000_000);
    for (const minImpressions of ["0", "1", "2", "29", "-5", "29.5"]) expect(reason(buildProjection(source({ minImpressions }))), minImpressions).toBe("min_sample_out_of_range");
  });
});

describe("flere behandlingsarmer: deterministisk rekkefølge og nominell fordeling", () => {
  function three(): GrowthSource {
    const s = source();
    const evaluation = (s.outcome.evidence as { evaluation: { variants: unknown[] } }).evaluation;
    evaluation.variants.push({ variant_id: "grw-xv-a", variant_key: "a", is_control: false, totals: totals({ clicks: 90 }) });
    return { ...s, variants: [...s.variants, { variant_id: "grw-xv-a", variant_key: "a", variant_kind: "creative", is_control: false, created_at: "2026-12-16T08:00:03.000000Z" }] };
  }

  it("behandlingsarmene sorteres på variantnøkkel, og kontrollandelen er lik andelen per arm (nominelt)", () => {
    const p = projectionOf(buildProjection(three()));
    expect(p.experiment.treatment_arm_keys).toEqual(["arm_a", "arm_b"]);
    expect(p.experiment.control_share_bp).toBe(3333);
    expect(p.arms.map((a) => a.variant_key)).toEqual(["a", "b"]);
  });

  it("rekkefølgen kilden leverer i endrer ikke resultatet (samme tall inn, samme rader ut)", () => {
    const forward = three();
    const reversed = structuredClone(forward) as unknown as { variants: unknown[]; outcome: { evidence: { evaluation: { variants: unknown[] } } } };
    reversed.variants.reverse();
    reversed.outcome.evidence.evaluation.variants.reverse();
    expect(JSON.stringify(reversed.variants.map((v) => (v as { variant_key: string }).variant_key))).not.toBe(JSON.stringify(forward.variants.map((v) => v.variant_key)));
    expect(buildProjection(reversed as unknown as GrowthSource)).toEqual(buildProjection(forward));
  });
});

describe("målevinduene (F-A4): observasjonens vindu slutter senest når utfallet ble lagret, designets vindu er det planlagte, og et vindu som ikke kan føres hoppes over", () => {
  const observationOf = (o: Over): { window_start: string; window_end: string } => {
    const arm = projectionOf(buildProjection(source(o))).arms[0]?.observation;
    if (arm === null || arm === undefined) throw new Error("ingen observasjon");
    return { window_start: arm.window_start, window_end: arm.window_end };
  };

  it("utfallet lagret ETTER planlagt vindusslutt (eller nøyaktig ved den): vinduet er planens, uendret", () => {
    expect(observationOf({ outcomeCreatedAt: "2026-12-29T00:00:00.000000Z" })).toEqual({ window_start: "2026-12-20T00:00:00Z", window_end: "2026-12-28T00:00:00Z" });
    expect(observationOf({ outcomeCreatedAt: "2026-12-28T00:00:00.000000Z" })).toEqual({ window_start: "2026-12-20T00:00:00Z", window_end: "2026-12-28T00:00:00Z" });
  });

  it("utfallet lagret FØR planlagt vindusslutt (eksperimentet ble avgjort tidlig): observasjonens vindu klippes til lagringstidspunktet (mikrosekund-presis), og designets vindu er fortsatt det planlagte", () => {
    const early = source({ outcomeCreatedAt: "2026-12-24T10:30:15.123456Z" });
    const p = projectionOf(buildProjection(early));
    expect(p.arms[0]?.observation?.window_end).toBe("2026-12-24T10:30:15.123456Z");
    expect(p.arms[0]?.observation?.window_start).toBe("2026-12-20T00:00:00Z");
    expect(p.experiment.window_end).toBe("2026-12-28T00:00:00Z");
    expect(p.experiment.window_start).toBe("2026-12-20T00:00:00Z");
    // det som føres passerer lagerets skjema (vinduet går fremover og er under 366 døgn)
    const experimentId = `oex_${"a".repeat(32)}`;
    const decisionId = `odc_${"b".repeat(32)}`;
    expect(OutcomeObservationInputSchema.safeParse({ ...p.arms[0]?.observation, decision_id: decisionId, experiment_id: experimentId }).success).toBe(true);
    // ett mikrosekund før planlagt slutt klippes også
    expect(observationOf({ outcomeCreatedAt: "2026-12-27T23:59:59.999999Z" }).window_end).toBe("2026-12-27T23:59:59.999999Z");
  });

  it("et klippet vindu uten bredde (utfallet lagret før eller ved vindusstart, eller mindre enn ett millisekund etter) kan ikke føres: window_unusable", () => {
    for (const outcomeCreatedAt of ["2026-12-19T23:59:59.999999Z", "2026-12-20T00:00:00.000000Z", "2026-12-20T00:00:00.000500Z", "2026-11-01T00:00:00.000000Z"]) {
      expect(reason(buildProjection(source({ outcomeCreatedAt }))), outcomeCreatedAt).toBe("window_unusable");
    }
    expect(reason(buildProjection(source({ outcomeCreatedAt: "2026-12-20T00:00:00.001000Z" })))).toBe("ok");
  });

  it("et planlagt vindu over 366 døgn (eller uten bredde) kan ikke føres: window_unusable; 366 døgn er innenfor", () => {
    expect(reason(buildProjection(source({ windowStart: "2025-12-27", windowEndExclusive: "2026-12-28" })))).toBe("ok");
    expect(reason(buildProjection(source({ windowStart: "2025-12-26", windowEndExclusive: "2026-12-28" })))).toBe("window_unusable");
    expect(reason(buildProjection(source({ windowStart: "2025-01-01", windowEndExclusive: "2026-12-28" })))).toBe("window_unusable");
    expect(reason(buildProjection(source({ windowStart: "2026-12-28", windowEndExclusive: "2026-12-28" })))).toBe("window_unusable");
    expect(reason(buildProjection(source({ windowStart: "2026-12-29", windowEndExclusive: "2026-12-28" })))).toBe("window_unusable");
  });

  it("et lagringstidspunkt som ikke har den faste mikrosekundformen er ikke brukbart: window_unusable (aldri en gjetning)", () => {
    for (const outcomeCreatedAt of ["2026-12-24", "2026-12-24T10:30:15Z", "2026-12-24T10:30:15.123Z", "ikke en tid", ""]) {
      expect(reason(buildProjection(source({ outcomeCreatedAt }))), outcomeCreatedAt).toBe("window_unusable");
    }
  });
});

describe("hopp i stedet for gjetting: en lukket årsak, aldri en delvis føring", () => {
  it("plan mangler, uleselig eller uforenlig evaluering, ingen eller flere kontroller, ingen behandling, for mange armer, variant som mangler i registeret, ubrukelige id-er og for stort utvalgskrav", () => {
    const base = source();
    expect(reason(buildProjection({ ...base, plan: null }))).toBe("plan_missing");
    expect(reason(buildProjection({ ...base, outcome: { ...base.outcome, evidence: { not: "an evaluation" } } }))).toBe("evidence_unreadable");
    expect(reason(buildProjection({ ...base, outcome: { ...base.outcome, evidence: null } }))).toBe("evidence_unreadable");
    expect(reason(buildProjection({ ...base, outcome: { ...base.outcome, evidence: { evaluation: { metric: "ctr", verdict: "winner", data_quality: [], variants: [{ variant_id: "x", variant_key: "x", is_control: true, totals: { impressions: -1, clicks: 0, conversions: 0, spend_ore: 0, revenue_ore: 0 } }] } } } }))).toBe("evidence_unreadable");
    expect(reason(buildProjection({ ...base, outcome: { ...base.outcome, primary_metric: "cvr" } }))).toBe("evidence_mismatch");
    expect(reason(buildProjection({ ...base, plan: { ...base.plan!, primary_metric: "cvr" } }))).toBe("evidence_mismatch");
    expect(reason(buildProjection(source({ minImpressions: "1000000001" })))).toBe("min_sample_out_of_range");
    expect(reason(buildProjection(source({ minImpressions: "abc" })))).toBe("min_sample_out_of_range");
    expect(reason(buildProjection({ ...base, experiment_id: "grw ex med mellomrom" }))).toBe("id_unusable");
    expect(reason(buildProjection({ ...base, experiment_id: "x".repeat(130) }))).toBe("id_unusable");
  });

  it("kontroll- og armtellingen: null eller to kontroller er `no_control`, ingen behandling er `no_treatment`, over åtte er `too_many_arms`, en variant uten rad er `variant_missing`", () => {
    const base = source();
    const evaluationOf = (s: GrowthSource) => (s.outcome.evidence as { evaluation: { variants: Array<{ variant_id: string; variant_key: string; is_control: boolean; totals: Totals }> } }).evaluation;
    const noControl = source();
    evaluationOf(noControl).variants[0]!.is_control = false;
    expect(reason(buildProjection(noControl))).toBe("no_control");
    const twoControls = source();
    evaluationOf(twoControls).variants[1]!.is_control = true;
    expect(reason(buildProjection(twoControls))).toBe("no_control");
    const noTreatment = source();
    evaluationOf(noTreatment).variants.splice(1, 1);
    expect(reason(buildProjection(noTreatment))).toBe("no_treatment");
    const nineBase = source();
    for (let i = 0; i < 8; i += 1) evaluationOf(nineBase).variants.push({ variant_id: `grw-xv-n${i}`, variant_key: `n${i}`, is_control: false, totals: totals() });
    const nine: GrowthSource = { ...nineBase, variants: [...nineBase.variants, ...Array.from({ length: 8 }, (_, i) => ({ variant_id: `grw-xv-n${i}`, variant_key: `n${i}`, variant_kind: "creative", is_control: false, created_at: "2026-12-16T08:00:04.000000Z" }))] };
    expect(reason(buildProjection(nine))).toBe("too_many_arms");
    expect(reason(buildProjection({ ...base, variants: base.variants.filter((v) => v.variant_key !== "b") }))).toBe("variant_missing");
  });

  it("årsakene er et lukket ordforråd (også de to skriveårsakene `design_changed` og `status_conflict`)", () => {
    expect([...SKIP_REASONS].sort()).toEqual(["design_changed", "evidence_mismatch", "evidence_unreadable", "id_unusable", "min_sample_out_of_range", "no_control", "no_treatment", "plan_missing", "status_conflict", "too_many_arms", "variant_missing", "window_unusable"]);
  });
});

describe("ingen fritekst og ingen ukjente felt kommer med", () => {
  it("felt i evalueringen og utfallet som ikke er tall eller nøkler (begrunnelser, årsaker, navn) kopieres aldri inn i det som føres", () => {
    const s = source();
    const evaluation = (s.outcome.evidence as { evaluation: Record<string, unknown> }).evaluation;
    evaluation["reasons"] = ["SECRET-TEXT-REASON"];
    evaluation["note"] = "SECRET-TEXT-NOTE";
    (s.outcome.evidence as Record<string, unknown>)["rationale"] = "SECRET-TEXT-RATIONALE";
    const text = JSON.stringify(buildProjection(s));
    expect(text).not.toContain("SECRET-TEXT");
  });
});

describe("failureCode: kun faste koder, aldri meldingsteksten", () => {
  it("SQLSTATE fra serveren, lagerets lukkede grunn (med SQLSTATE), feilens navn, ellers `error`", () => {
    expect(failureCode(Object.assign(new Error("password=hunter2"), { code: "42P01" }))).toBe("pg_42P01");
    expect(failureCode(Object.assign(new Error("x"), { reason: "ledger_unavailable", sqlstate: "40001", code: "40001" }))).toBe("ledger_unavailable/pg_40001");
    expect(failureCode(Object.assign(new Error("x"), { reason: "ledger_unavailable" }))).toBe("ledger_unavailable");
    expect(failureCode(Object.assign(new Error("x"), { reason: "not a closed reason; host=10.0.0.5" }))).toBe("Error");
    expect(failureCode(new TypeError("secret"))).toBe("TypeError");
    expect(failureCode(Object.assign(new Error("x"), { name: "Bad Name; host=10.0.0.5" }))).toBe("error");
    expect(failureCode(Object.assign(new Error("x"), { code: "ECONNREFUSED" }))).toBe("Error");
    for (const odd of [null, undefined, 42, "text", {}]) expect(failureCode(odd), String(odd)).toBe("error");
  });
});

describe("kildevakt: avbildningen er ren, og filen skriver aldri til vekst-tabellene", () => {
  const mappingPart = SOURCE.slice(SOURCE.indexOf("export const PROJECTOR_SOURCE"), SOURCE.indexOf("// Lesing av vekstregisteret"));
  it("den rene avbildningen har ingen klokke, tilfeldighet, prosessmiljø, nettverk eller filsystem (kommentarer teller med)", () => {
    expect(mappingPart.length).toBeGreaterThan(5000);
    expect(mappingPart).not.toMatch(/Math\.random|Date\.now|new Date\(|performance\.now|process\.|fetch\(|setTimeout|from "pg"|node:fs|node:net|node:http|node:child_process/);
  });

  it("filen har ingen skrivende SQL (INSERT, UPDATE, DELETE, TRUNCATE, DDL) og importerer verken skriveren, vekstmodulen eller en leverandør", () => {
    expect(SOURCE).not.toMatch(/\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|TRUNCATE|CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+TABLE)\b/i);
    expect(SOURCE).not.toMatch(/@jarvis\/(outcome-ledger|growth|model-gateway|tool-gateway|policy)/);
    expect(SOURCE).not.toMatch(/from "node:/);
    expect([...SOURCE.matchAll(/^(?:import .*|\})\s*from "([^"]+)";$/gm)].map((m) => m[1]).sort()).toEqual(["@jarvis/contracts", "@jarvis/memory", "pg", "zod"]);
  });

  it("tenant og rom er satt i lesingen (rom-RLS gir ellers stille 0 rader), og lesingen er avgrenset og sortert", () => {
    expect(SOURCE).toMatch(/withMemoryTransaction\(pool, tenantId, \[PROJECTOR_SPACE\]/);
    expect(SOURCE).toMatch(/e\.tenant_id = \$1 AND e\.memory_space_id = 'business'/);
    expect(SOURCE).toMatch(/LIMIT \$3/);
    expect(MAX_EXPERIMENTS_PER_TENANT_RUN).toBe(200);
  });

  it("lesingen henter aldri fritekstkolonnene (navn, hypotese, begrunnelse, resultatsammendrag, kreativt innhold)", () => {
    const reads = SOURCE.slice(SOURCE.indexOf("export async function readGrowthSources"), SOURCE.indexOf("// Føring (skriveporten)"));
    for (const column of ["hypothesis", "rationale", "result_summary", "creative", "label", "name", "external_ref", "source_pointer"]) expect(reads, column).not.toMatch(new RegExp(`\\b${column}\\b`));
  });
});
