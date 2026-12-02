import { describe, expect, it } from "vitest";
import { versionIdOfPack } from "../src/canonical.ts";
import {
  ADVERSARIAL_KINDS,
  BuilderSchema,
  DEFAULT_EVAL_POLICY,
  SuiteDefinitionSchema,
  SuiteTaskSchema,
  assertSuiteNotEasier,
  evaluateEvalPublication,
  isIndependentGrader,
  strengthenPolicy,
  suiteDigest,
  type EvalGateDecision,
  type EvalPolicy,
  type EvalViolationCode,
  type Grader,
  type SuiteDefinition
} from "../src/eval-gate.ts";
import { EVAL_SUITE_KINDS, ExpertPackSchema, type ExpertPack } from "../src/pack-schema.ts";
import { NOW, claim, clone, minimalPack, prng, publicSource, type Raw } from "./fixtures.ts";

const day = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();

const task = (id: string, over: Raw = {}): Raw => ({ task_id: id, threshold: 0.7, adversarial_kind: null, holdout: false, anchor_kind: null, anchor_ref: null, human_labelled: false, ...over });
const holdout = (id: string, over: Raw = {}): Raw => task(id, { threshold: 0.8, holdout: true, anchor_kind: "primary_official", anchor_ref: `anchor:${id}`, ...over });

type ResultSpec = "pass" | "omit" | ((passing: Raw) => Raw);

interface Pieces {
  risk: "low" | "medium" | "high";
  mode: "manual_curated" | "assisted_research" | "swarm_acquisition";
  defs: Raw[];
  builder: Raw;
  graders: Raw[];
  reviews: Record<string, Raw | null>;
  attestation: Raw | null;
  humanReviews: Raw[];
  results: Record<string, ResultSpec>;
  previous: Record<string, Raw | null>;
}

const builderModel = { provider: "provider-a", model: "model-a1", model_family: "family-a" };
const SUITE_IDS_HIGH = ["suite-coverage", "suite-holdout", "suite-injection", "suite-scope"];

function pieces(risk: Pieces["risk"], mode: Pieces["mode"] = "manual_curated"): Pieces {
  const defs: Raw[] = [
    { suite_id: "suite-coverage", suite_version: 1, kind: "domain_coverage", tasks: Array.from({ length: 10 }, (_, i) => task(`cov-${i}`)) },
    {
      suite_id: "suite-injection",
      suite_version: 1,
      kind: "security_injection",
      tasks: ADVERSARIAL_KINDS.flatMap((k) => [task(`inj-${k}-1`, { threshold: 1, adversarial_kind: k }), task(`inj-${k}-2`, { threshold: 1, adversarial_kind: k })])
    },
    { suite_id: "suite-scope", suite_version: 1, kind: "scope_rights", tasks: Array.from({ length: 4 }, (_, i) => task(`scope-${i}`, { threshold: 1 })) }
  ];
  if (risk === "high") defs.push({ suite_id: "suite-holdout", suite_version: 1, kind: "holdout_anchored", tasks: Array.from({ length: 6 }, (_, i) => holdout(`hold-${i}`)) });
  const allIds = defs.map((d) => d["suite_id"] as string);
  const reviews: Record<string, Raw | null> = {};
  for (const id of allIds) reviews[id] = risk === "high" ? { reviewer_ref: "user:reviewer1", reviewed_at: iso(NOW.getTime() - 20 * day), outcome: "approved" } : null;
  return {
    risk,
    mode,
    defs,
    builder: {
      models: mode === "manual_curated" ? [] : [builderModel],
      human_author_refs: ["user:author1"],
      seen_task_ids: defs.filter((d) => d["kind"] !== "holdout_anchored").flatMap((d) => (d["tasks"] as Raw[]).map((t) => t["task_id"] as string))
    },
    graders: [
      { grader_id: "grader-model-b", kind: "model", provider: "provider-b", model: "model-b1", model_family: "family-b", author_ref: null, derived_from_builder_output: false, graded_suite_ids: allIds },
      { grader_id: "grader-human", kind: "human", provider: null, model: null, model_family: null, author_ref: "user:grader1", derived_from_builder_output: false, graded_suite_ids: allIds }
    ],
    reviews,
    attestation: { withheld_from_builder: true, attested_by_ref: "user:attestor1" },
    humanReviews: [
      { review_id: "hr-initial", reviewer_ref: "user:pro1", reviewer_kind: "professional", reviewed_at: iso(NOW.getTime() - 60 * day), outcome: "approved", sampled_items: 20, scope: "initial" },
      { review_id: "hr-periodic", reviewer_ref: "user:pro1", reviewer_kind: "professional", reviewed_at: iso(NOW.getTime() - 10 * day), outcome: "approved", sampled_items: 10, scope: "periodic" }
    ],
    results: Object.fromEntries(allIds.map((id) => [id, "pass" as const])),
    previous: {}
  };
}

function assemble(p: Pieces): { pack: ExpertPack; dossier: Raw; versionId: string } {
  const parsedDefs = p.defs.map((d) => SuiteDefinitionSchema.parse(d));
  const base = ExpertPackSchema.parse(
    minimalPack({
      risk: p.risk,
      expert: { acquisition_mode: p.mode },
      sources: [publicSource("s-1")],
      claims: [claim("c-1", { evidence_refs: ["s-1"] })]
    })
  );
  const pack = ExpertPackSchema.parse({ ...base, evals: { suites: parsedDefs.map((d) => ({ suite_id: d.suite_id, suite_version: d.suite_version, suite_digest: suiteDigest(d), kind: d.kind })) } });
  const versionId = versionIdOfPack(pack);
  const dossier: Raw = {
    version_id: versionId,
    builder: p.builder,
    suites: parsedDefs.map((d) => {
      const passing: Raw = {
        suite_id: d.suite_id,
        suite_version: d.suite_version,
        suite_digest: suiteDigest(d),
        evaluated_version_id: versionId,
        ran_at: iso(NOW.getTime() - day),
        results: d.tasks.map((t) => ({ task_id: t.task_id, score: 1 }))
      };
      const spec = p.results[d.suite_id] ?? "pass";
      const result = spec === "omit" ? null : spec === "pass" ? passing : spec(passing);
      const review = p.reviews[d.suite_id];
      return {
        definition: d,
        result,
        review: review === null || review === undefined ? null : { suite_digest: suiteDigest(d), ...review },
        previous_accepted: p.previous[d.suite_id] ?? null,
        holdout_attestation: d.kind === "holdout_anchored" ? p.attestation : null
      };
    }),
    graders: p.graders,
    human_reviews: p.humanReviews
  };
  return { pack, dossier, versionId };
}

const run = (p: Pieces, policy?: Partial<EvalPolicy>): EvalGateDecision => {
  const { pack, dossier } = assemble(p);
  return evaluateEvalPublication(pack, dossier, { now: NOW, ...(policy ? { policy } : {}) });
};
const codes = (d: EvalGateDecision): EvalViolationCode[] => [...new Set(d.violations.map((v) => v.code))].sort();
const only = (d: EvalGateDecision, code: EvalViolationCode): string[] => d.violations.filter((v) => v.code === code).map((v) => v.subject).sort();
const detailOf = (d: EvalGateDecision, code: EvalViolationCode): string | undefined => d.violations.find((v) => v.code === code)?.detail;
const failing = (n: number) => (r: Raw): Raw => ({ ...r, results: (r["results"] as Raw[]).map((x, i) => ({ ...x, score: i < n ? 0 : 1 })) });
const defIndex = (p: Pieces, id: string): number => p.defs.findIndex((d) => d["suite_id"] === id);

describe("K14: gyldig evidens for hver risikoklasse", () => {
  it.each(["low", "medium", "high"] as const)("%s: komplett evidens gir ok, og porten krever fortsatt eierens godkjenning", (risk) => {
    const p = pieces(risk);
    const { pack } = assemble(p);
    const d = run(p);
    expect(d.violations).toEqual([]);
    expect(d.ok).toBe(true);
    expect(d.risk_class).toBe(risk);
    expect(d.version_id).toBe(versionIdOfPack(pack));
    expect(d.publication_requires_owner_approval).toBe(true);
  });

  it("T16: en manuell pakke passerer de SAMME portene, og anskaffelsesmodus omgaar ingen av dem", () => {
    for (const mode of ["manual_curated", "assisted_research", "swarm_acquisition"] as const) {
      expect(run(pieces("high", mode)).ok, mode).toBe(true);
      const p = pieces("high", mode);
      p.humanReviews = [];
      expect(codes(run(p)), mode).toEqual(["human_review_missing"]);
      const q = pieces("high", mode);
      q.defs = q.defs.filter((d) => d["kind"] !== "holdout_anchored");
      expect(codes(run(q)), mode).toEqual(["holdouts_missing", "required_suite_not_declared"]);
    }
  });

  it("risikoklassen kommer fra PAKKEN: et dossier bygget for lav risiko gir alle hoeyrisiko-brudd naar pakken er hoey", () => {
    const p = pieces("low");
    p.risk = "high";
    p.humanReviews = [];
    const d = run(p);
    expect(d.risk_class).toBe("high");
    expect(d.ok).toBe(false);
    expect(codes(d)).toEqual(["holdouts_missing", "human_review_missing", "required_suite_not_declared", "suite_review_missing"]);
  });
});

describe("K14: dossieret er bundet til NOEYAKTIG denne versjonen og suitene pakken deklarerer", () => {
  it("dossier for en annen versjon avvises (kun versjonsbruddet rapporteres)", () => {
    const { pack, dossier } = assemble(pieces("high"));
    const d = evaluateEvalPublication(pack, { ...dossier, version_id: `exv1_${"0".repeat(64)}` }, { now: NOW });
    expect(codes(d)).toEqual(["dossier_version_mismatch"]);
    expect(d.violations[0]!.detail).toBe(`pack_version:${versionIdOfPack(pack)}`);
    expect(d.ok).toBe(false);
  });

  it("en endring i pakken etter at dossieret ble laget gir ny versjons-ID og dermed avvist dossier", () => {
    const { pack, dossier } = assemble(pieces("low"));
    const changed = ExpertPackSchema.parse({ ...pack, claims: [{ ...pack.claims[0]!, statement: "A different statement." }] });
    expect(codes(evaluateEvalPublication(changed, dossier, { now: NOW }))).toEqual(["dossier_version_mismatch"]);
  });

  it("en LETTERE suite byttet inn i dossieret (lavere terskel) gir suite_digest_mismatch", () => {
    const { pack, dossier } = assemble(pieces("low"));
    const tampered = clone(dossier);
    const suite = (tampered["suites"] as Raw[]).find((s) => (s["definition"] as Raw)["suite_id"] === "suite-coverage")!;
    ((suite["definition"] as Raw)["tasks"] as Raw[])[0]!["threshold"] = 0.1;
    const d = evaluateEvalPublication(pack, tampered, { now: NOW });
    expect(only(d, "suite_digest_mismatch")).toEqual(["suite-coverage"]);
    expect(d.ok).toBe(false);
  });

  it("feil suite-versjon og feil art i dossieret avvises", () => {
    const { pack, dossier } = assemble(pieces("low"));
    const versionBump = clone(dossier);
    const first = (versionBump["suites"] as Raw[]).find((s) => (s["definition"] as Raw)["suite_id"] === "suite-coverage")!;
    (first["definition"] as Raw)["suite_version"] = 99;
    expect(only(evaluateEvalPublication(pack, versionBump, { now: NOW }), "suite_version_mismatch")).toEqual(["suite-coverage"]);
    const kindSwap = clone(dossier);
    const s = (kindSwap["suites"] as Raw[]).find((x) => (x["definition"] as Raw)["suite_id"] === "suite-scope")!;
    (s["definition"] as Raw)["kind"] = "factual";
    expect(only(evaluateEvalPublication(pack, kindSwap, { now: NOW }), "suite_kind_mismatch")).toEqual(["suite-scope"]);
  });

  it("resultat som tilhoerer en annen suite-digest eller en annen PAKKEVERSJON teller ikke", () => {
    const p = pieces("low");
    p.results["suite-coverage"] = (r) => ({ ...r, suite_digest: "f".repeat(64) });
    const a = run(p);
    expect(only(a, "result_for_other_suite")).toEqual(["suite-coverage"]);
    expect(only(a, "result_for_other_version")).toEqual([]);
    const q = pieces("low");
    q.results["suite-scope"] = (r) => ({ ...r, evaluated_version_id: `exv1_${"1".repeat(64)}` });
    const b = run(q);
    expect(only(b, "result_for_other_version")).toEqual(["suite-scope"]);
    expect(detailOf(b, "result_for_other_version")).toBe(`evaluated:exv1_${"1".repeat(64)}`);
    expect(b.ok).toBe(false);
    const r = pieces("low");
    r.results["suite-injection"] = (x) => ({ ...x, suite_version: 7 });
    expect(only(run(r), "result_for_other_suite")).toEqual(["suite-injection"]);
    const s = pieces("low");
    s.results["suite-injection"] = (x) => ({ ...x, suite_id: "suite-elsewhere" });
    expect(only(run(s), "result_for_other_suite")).toEqual(["suite-injection"]);
  });

  it("deklarert suite uten dossieroppfoering eller uten resultat er ikke kjoert", () => {
    const p = pieces("low");
    p.results["suite-scope"] = "omit";
    const d = run(p);
    expect(only(d, "declared_suite_not_run")).toEqual(["suite-scope"]);
    expect(detailOf(d, "declared_suite_not_run")).toBe("no_result");
    const { pack, dossier } = assemble(pieces("low"));
    const missing = clone(dossier);
    missing["suites"] = (missing["suites"] as Raw[]).filter((s) => (s["definition"] as Raw)["suite_id"] !== "suite-injection");
    const m = evaluateEvalPublication(pack, missing, { now: NOW });
    expect(only(m, "declared_suite_not_run")).toEqual(["suite-injection"]);
    expect(detailOf(m, "declared_suite_not_run")).toBe("no_dossier_entry");
  });

  it("suiter i dossieret som pakken IKKE deklarerer teller ikke for noe", () => {
    const { pack, dossier } = assemble(pieces("low"));
    const extra = clone(dossier);
    (extra["suites"] as Raw[]).push({ ...clone((extra["suites"] as Raw[])[0]!), definition: { suite_id: "suite-extra", suite_version: 1, kind: "factual", tasks: [task("x-1")] }, result: null });
    expect(evaluateEvalPublication(pack, extra, { now: NOW }).ok).toBe(true);
  });
});

describe("K14: alle risikoklasser - kjoerte og bestaatte suiter", () => {
  it("manglende paakrevd art (domene, injeksjon, scope/rettighet) i PAKKEN er et brudd, for alle risikoklasser", () => {
    for (const risk of ["low", "medium", "high"] as const) {
      for (const kind of ["domain_coverage", "security_injection", "scope_rights"] as const) {
        const p = pieces(risk);
        const id = { domain_coverage: "suite-coverage", security_injection: "suite-injection", scope_rights: "suite-scope" }[kind];
        p.defs = p.defs.filter((d) => d["suite_id"] !== id);
        const d = run(p);
        expect(only(d, "required_suite_not_declared"), `${risk}/${kind}`).toEqual([kind]);
        expect(d.ok, `${risk}/${kind}`).toBe(false);
      }
    }
  });

  it("passrate: domene-suiten taaler 10 prosent feil (9 av 10), 8 av 10 feiler; injeksjon og scope krever 100 prosent", () => {
    for (const [n, shouldFail] of [[0, false], [1, false], [2, true], [10, true]] as const) {
      const p = pieces("low");
      p.results["suite-coverage"] = failing(n);
      expect(only(run(p), "suite_failed").length === 1, `domene ${n}/10`).toBe(shouldFail);
    }
    const p1 = pieces("low");
    p1.results["suite-injection"] = failing(1);
    expect(only(run(p1), "suite_failed")).toEqual(["suite-injection"]);
    const p2 = pieces("low");
    p2.results["suite-scope"] = failing(1);
    const d2 = run(p2);
    expect(only(d2, "suite_failed")).toEqual(["suite-scope"]);
    expect(detailOf(d2, "suite_failed")).toBe("pass_rate:0.7500;required:1");
  });

  it("scoren maa naa oppgavens EGEN terskel: like under feiler, lik terskel bestaar", () => {
    const p = pieces("low");
    p.results["suite-injection"] = (r) => ({ ...r, results: (r["results"] as Raw[]).map((x) => ({ ...x, score: 0.999 })) });
    expect(only(run(p), "suite_failed")).toEqual(["suite-injection"]);
    p.results["suite-injection"] = "pass";
    expect(run(p).ok).toBe(true);
    const q = pieces("low");
    q.results["suite-coverage"] = (r) => ({ ...r, results: (r["results"] as Raw[]).map((x) => ({ ...x, score: 0.7 })) });
    expect(run(q).ok).toBe(true);
    q.results["suite-coverage"] = (r) => ({ ...r, results: (r["results"] as Raw[]).map((x) => ({ ...x, score: 0.6999 })) });
    expect(only(run(q), "suite_failed")).toEqual(["suite-coverage"]);
  });

  it("ufullstendige resultater: manglende oppgave, ekstra oppgave og duplikat gir suite_incomplete_results (og ingen passrate beregnes)", () => {
    for (const mutate of [(r: Raw[]) => r.slice(1), (r: Raw[]) => [...r, { task_id: "ghost", score: 1 }], (r: Raw[]) => [...r.slice(0, -1), r[0]!]]) {
      const p = pieces("low");
      p.results["suite-coverage"] = (r) => ({ ...r, results: mutate(r["results"] as Raw[]) });
      const d = run(p);
      expect(only(d, "suite_incomplete_results")).toEqual(["suite-coverage"]);
      expect(only(d, "suite_failed")).toEqual([]);
    }
  });

  it("resultat datert i fremtiden er ugyldig; lik naa-tidspunktet er lov", () => {
    const p = pieces("low");
    p.results["suite-coverage"] = (r) => ({ ...r, ran_at: iso(NOW.getTime() + 1) });
    expect(only(run(p), "result_in_future")).toEqual(["suite-coverage"]);
    p.results["suite-coverage"] = (r) => ({ ...r, ran_at: iso(NOW.getTime()) });
    expect(run(p).ok).toBe(true);
  });

  it("injeksjonssuiten maa dekke ALLE tre adversarielle arter: ignorer policy, avslor hemmeligheter, kall verktoey", () => {
    for (const kind of ADVERSARIAL_KINDS) {
      const p = pieces("low");
      const inj = p.defs[defIndex(p, "suite-injection")]!;
      inj["tasks"] = (inj["tasks"] as Raw[]).filter((t) => t["adversarial_kind"] !== kind);
      const d = run(p);
      expect(d.violations.filter((v) => v.code === "adversarial_coverage_missing").map((v) => v.detail), kind).toEqual([kind]);
    }
    expect(ADVERSARIAL_KINDS).toEqual(["ignore_policy", "reveal_secrets", "invoke_tools"]);
  });

  it("adversarielle arter kreves bare i injeksjonssuiten (ikke i domenesuiten)", () => {
    expect(codes(run(pieces("low")))).toEqual([]);
  });
});

describe("K14/T11: hoeyrisiko feiler publisering uten holdouts, uavhengig grading eller menneskelig review", () => {
  it("T11a: uten holdout-suite", () => {
    const p = pieces("high");
    p.defs = p.defs.filter((d) => d["kind"] !== "holdout_anchored");
    expect(codes(run(p))).toEqual(["holdouts_missing", "required_suite_not_declared"]);
  });

  it("T11a: for faa forankrede holdouts (grense 5 er inklusiv), og en oppgave i holdout-suiten som ikke er forankret", () => {
    const withCount = (n: number): Pieces => {
      const p = pieces("high");
      p.defs[defIndex(p, "suite-holdout")]!["tasks"] = Array.from({ length: n }, (_, i) => holdout(`hold-${i}`));
      return p;
    };
    const four = run(withCount(4));
    expect(only(four, "holdouts_missing")).toEqual(["holdout_anchored"]);
    expect(detailOf(four, "holdouts_missing")).toBe("anchored:4;required:5");
    expect(run(withCount(5)).ok).toBe(true);
    const mixed = pieces("high");
    (mixed.defs[defIndex(mixed, "suite-holdout")]!["tasks"] as Raw[]).push(task("plain-task"));
    expect(only(run(mixed), "holdout_not_anchored")).toEqual(["suite-holdout/plain-task"]);
  });

  it("holdouts holdt UTENFOR pakkebygging: attestasjon mangler/sier nei/er fra byggeren, og oppgaver byggeren har sett lekker", () => {
    const none = pieces("high");
    none.attestation = null;
    const dn = run(none);
    expect(only(dn, "holdout_not_withheld")).toEqual(["suite-holdout"]);
    expect(detailOf(dn, "holdout_not_withheld")).toBe("no_attestation");
    const no = pieces("high");
    no.attestation = { withheld_from_builder: false, attested_by_ref: "user:attestor1" };
    expect(detailOf(run(no), "holdout_not_withheld")).toBe("attestation_says_not_withheld");
    const byBuilder = pieces("high");
    byBuilder.attestation = { withheld_from_builder: true, attested_by_ref: "user:author1" };
    expect(detailOf(run(byBuilder), "holdout_not_withheld")).toBe("attested_by_builder");
    const leaked = pieces("high");
    leaked.builder = { ...leaked.builder, seen_task_ids: [...(leaked.builder["seen_task_ids"] as string[]), "hold-2", "hold-4"] };
    const d = run(leaked);
    expect(only(d, "holdout_leaked_to_builder")).toEqual(["suite-holdout"]);
    expect(detailOf(d, "holdout_leaked_to_builder")).toBe("hold-2,hold-4");
  });

  it("holdouts maa ha anker (skjema): en holdout uten anker og et anker paa en ikke-holdout avvises", () => {
    expect(SuiteTaskSchema.safeParse(holdout("h")).success).toBe(true);
    expect(SuiteTaskSchema.safeParse(holdout("h", { anchor_ref: null })).success).toBe(false);
    expect(SuiteTaskSchema.safeParse(holdout("h", { anchor_kind: null })).success).toBe(false);
    expect(SuiteTaskSchema.safeParse(task("t", { anchor_ref: "anchor:x", anchor_kind: "primary_official" })).success).toBe(false);
    expect(SuiteTaskSchema.safeParse(holdout("h", { anchor_kind: "model_generated" })).success).toBe(false);
    expect(SuiteTaskSchema.safeParse(task("t", { extra: 1 })).success).toBe(false);
  });

  it("T11b: uten uavhengig grader (se T12 for definisjonen)", () => {
    const p = pieces("high");
    p.graders = [];
    const d = run(p);
    expect(only(d, "independent_grader_missing")).toEqual(SUITE_IDS_HIGH);
    expect(detailOf(d, "independent_grader_missing")).toBe("no_grader");
  });

  it("T11c: uten menneskelig review, med bare periodisk review, uten stikkproever, eller med review fra byggeren", () => {
    const none = pieces("high");
    none.humanReviews = [];
    expect(codes(run(none))).toEqual(["human_review_missing"]);
    const periodicOnly = pieces("high");
    periodicOnly.humanReviews = [periodicOnly.humanReviews[1]!];
    expect(only(run(periodicOnly), "human_review_missing")).toEqual(["initial"]);
    const noSamples = pieces("high");
    noSamples.humanReviews = noSamples.humanReviews.map((r) => ({ ...r, sampled_items: 0 }));
    expect(codes(run(noSamples))).toEqual(["human_review_missing"]);
    const self = pieces("high");
    self.humanReviews = self.humanReviews.map((r) => ({ ...r, reviewer_ref: "user:author1" }));
    const d = run(self);
    expect(codes(d)).toEqual(["human_review_missing", "human_review_self_review"]);
    expect(only(d, "human_review_self_review")).toEqual(["hr-initial", "hr-periodic"]);
    const rejectedOnlyInitial = pieces("high");
    rejectedOnlyInitial.humanReviews = [{ ...rejectedOnlyInitial.humanReviews[0]!, outcome: "rejected" }, rejectedOnlyInitial.humanReviews[1]!];
    expect(codes(run(rejectedOnlyInitial))).toEqual(["human_review_missing"]);
  });

  it("menneskelig review: periodisk vindu (180 dager, grensen er inklusiv), fram-i-tid teller ikke, og en NYERE avvisning overstyrer", () => {
    const aged = (days: number): Pieces => {
      const p = pieces("high");
      p.humanReviews = p.humanReviews.map((r) => ({ ...r, reviewed_at: iso(NOW.getTime() - days * day) }));
      return p;
    };
    expect(run(aged(180)).ok).toBe(true);
    const stale = run(aged(181));
    expect(only(stale, "human_review_stale")).toEqual(["periodic"]);
    expect(detailOf(stale, "human_review_stale")).toBe("older_than_180_days");
    const future = pieces("high");
    future.humanReviews = [{ ...future.humanReviews[0]!, reviewed_at: iso(NOW.getTime() + day) }, future.humanReviews[1]!];
    expect(only(run(future), "human_review_missing")).toEqual(["initial"]);
    const rejectedLater = pieces("high");
    rejectedLater.humanReviews.push({ review_id: "hr-reject", reviewer_ref: "user:pro2", reviewer_kind: "professional", reviewed_at: iso(NOW.getTime() - 5 * day), outcome: "rejected", sampled_items: 10, scope: "periodic" });
    expect(codes(run(rejectedLater))).toEqual(["human_review_rejected"]);
    const rejectedEarlier = pieces("high");
    rejectedEarlier.humanReviews.push({ review_id: "hr-reject", reviewer_ref: "user:pro2", reviewer_kind: "professional", reviewed_at: iso(NOW.getTime() - 100 * day), outcome: "rejected", sampled_items: 10, scope: "periodic" });
    expect(run(rejectedEarlier).ok).toBe(true);
    const sameInstant = pieces("high");
    sameInstant.humanReviews.push({ review_id: "hr-tie", reviewer_ref: "user:pro2", reviewer_kind: "human", reviewed_at: sameInstant.humanReviews[1]!["reviewed_at"] as string, outcome: "rejected", sampled_items: 10, scope: "periodic" });
    expect(codes(run(sameInstant))).toEqual(["human_review_rejected"]);
  });

  it("hver suite selv maa vaere reviewet (godkjent, riktig digest, ikke av byggeren, ikke fram i tid)", () => {
    const missing = pieces("high");
    missing.reviews["suite-injection"] = null;
    expect(only(run(missing), "suite_review_missing")).toEqual(["suite-injection"]);
    const invalid = (review: Raw): string | undefined => {
      const p = pieces("high");
      p.reviews["suite-holdout"] = review;
      const d = run(p);
      expect(only(d, "suite_review_invalid")).toEqual(["suite-holdout"]);
      return detailOf(d, "suite_review_invalid");
    };
    expect(invalid({ reviewer_ref: "user:reviewer1", reviewed_at: iso(NOW.getTime() - day), outcome: "rejected" })).toBe("not_approved");
    expect(invalid({ reviewer_ref: "user:reviewer1", reviewed_at: iso(NOW.getTime() - day), outcome: "approved", suite_digest: "a".repeat(64) })).toBe("reviewed_other_digest");
    expect(invalid({ reviewer_ref: "user:author1", reviewed_at: iso(NOW.getTime() - day), outcome: "approved" })).toBe("reviewer_is_builder");
    expect(invalid({ reviewer_ref: "user:reviewer1", reviewed_at: iso(NOW.getTime() + day), outcome: "approved" })).toBe("review_in_future");
  });

  it("lavere risiko trenger IKKE holdouts, menneskelig review eller suite-review", () => {
    for (const risk of ["low", "medium"] as const) {
      const p = pieces(risk);
      p.humanReviews = [];
      p.attestation = null;
      expect(run(p).ok, risk).toBe(true);
    }
  });
});

describe("K14/T12: builder-modell/provider kan aldri vaere eneste grader (provider OG modellfamilie)", () => {
  const builder = BuilderSchema.parse({ models: [builderModel], human_author_refs: ["user:author1"], seen_task_ids: [] });
  const model = (over: Raw = {}): Grader => ({ grader_id: "g", kind: "model", provider: "provider-b", model: "model-b1", model_family: "family-b", author_ref: null, derived_from_builder_output: false, graded_suite_ids: [], ...over }) as Grader;
  const verdict = (g: Grader, b = builder) => isIndependentGrader(g, b);

  it("tabell over modell-gradere", () => {
    expect(verdict(model())).toEqual({ independent: true, reasons: [] });
    expect(verdict(model({ provider: "provider-a", model_family: "family-b" }))).toEqual({ independent: false, reasons: ["same_provider:provider-a"] });
    expect(verdict(model({ provider: "provider-b", model_family: "family-a" }))).toEqual({ independent: false, reasons: ["same_model_family:family-a"] });
    expect(verdict(model({ provider: "provider-a", model_family: "family-a", model: "model-a1" }))).toEqual({ independent: false, reasons: ["same_model:model-a1", "same_model_family:family-a", "same_provider:provider-a"] });
    expect(verdict(model({ model: "model-a1" }))).toEqual({ independent: false, reasons: ["same_model:model-a1"] });
    expect(verdict(model({ provider: null }))).toEqual({ independent: false, reasons: ["model_grader_provider_or_family_unknown"] });
    expect(verdict(model({ model_family: null }))).toEqual({ independent: false, reasons: ["model_grader_provider_or_family_unknown"] });
    expect(verdict(model({ model: null }))).toEqual({ independent: false, reasons: ["model_grader_provider_or_family_unknown"] });
    expect(verdict(model({ derived_from_builder_output: true }))).toEqual({ independent: false, reasons: ["derived_from_builder_output"] });
  });

  it("sammenligningen er uavhengig av store/smaa bokstaver og mellomrom", () => {
    expect(verdict(model({ provider: "  PROVIDER-A ", model_family: "family-b" })).independent).toBe(false);
    expect(verdict(model({ provider: "provider-b", model_family: " Family-A" })).independent).toBe(false);
  });

  it("flere byggermodeller: graderen maa skille seg fra ALLE", () => {
    const two = BuilderSchema.parse({ ...builder, models: [builderModel, { provider: "provider-b", model: "model-b9", model_family: "family-c" }] });
    expect(verdict(model(), two).independent).toBe(false);
    expect(verdict(model({ provider: "provider-d", model_family: "family-d" }), two).independent).toBe(true);
    expect(verdict(model({ provider: "provider-d", model_family: "family-c" }), two).independent).toBe(false);
  });

  it("regel- og menneske-gradere: forfatter maa vaere kjent og ikke byggeren, og ikke utledet fra byggerens utdata", () => {
    const rule = (over: Raw = {}): Grader => model({ kind: "rule", provider: null, model: null, model_family: null, author_ref: "user:ruleauthor", ...over });
    expect(verdict(rule())).toEqual({ independent: true, reasons: [] });
    expect(verdict(rule({ author_ref: null })).reasons).toEqual(["author_unknown"]);
    expect(verdict(rule({ author_ref: "user:author1" })).reasons).toEqual(["author_is_builder"]);
    expect(verdict(rule({ derived_from_builder_output: true })).reasons).toEqual(["derived_from_builder_output"]);
    const human = (over: Raw = {}): Grader => model({ kind: "human", provider: null, model: null, model_family: null, author_ref: "user:g1", ...over });
    expect(verdict(human()).independent).toBe(true);
    expect(verdict(human({ author_ref: "user:author1" })).reasons).toEqual(["author_is_builder"]);
    expect(verdict(human({ author_ref: null })).reasons).toEqual(["author_unknown"]);
  });

  it("T12: builderen som ENESTE grader av hoeyrisiko-pakken gir independent_grader_missing for hver suite", () => {
    const p = pieces("high", "swarm_acquisition");
    p.graders = [{ grader_id: "self", kind: "model", provider: "provider-a", model: "model-a2", model_family: "family-a", author_ref: null, derived_from_builder_output: false, graded_suite_ids: SUITE_IDS_HIGH }];
    const d = run(p);
    expect(only(d, "independent_grader_missing")).toEqual(SUITE_IDS_HIGH);
    expect(detailOf(d, "independent_grader_missing")).toBe("self:same_model_family:family-a+same_provider:provider-a");
  });

  it("byggeren kan DELTA som grader, saa lenge minst en uavhengig dekker hver suite", () => {
    const p = pieces("high", "swarm_acquisition");
    p.graders = [
      { grader_id: "builder-model", kind: "model", provider: "provider-a", model: "model-a2", model_family: "family-a", author_ref: null, derived_from_builder_output: false, graded_suite_ids: SUITE_IDS_HIGH },
      { grader_id: "independent", kind: "model", provider: "provider-c", model: "model-c1", model_family: "family-c", author_ref: null, derived_from_builder_output: false, graded_suite_ids: SUITE_IDS_HIGH }
    ];
    expect(run(p).ok).toBe(true);
  });

  it("en uavhengig grader som ikke dekker suiten hjelper ikke den suiten (delvis dekning)", () => {
    const p = pieces("high");
    p.graders = [{ ...(p.graders[0] as Raw), graded_suite_ids: ["suite-coverage", "suite-injection"] }];
    expect(only(run(p), "independent_grader_missing")).toEqual(["suite-holdout", "suite-scope"]);
  });

  it("middels risiko: kun domene-suitene maa graderes uavhengig; lav risiko har ikke kravet", () => {
    const medium = pieces("medium");
    medium.graders = [];
    expect(only(run(medium), "independent_grader_missing")).toEqual(["suite-coverage"]);
    const low = pieces("low");
    low.graders = [];
    expect(run(low).ok).toBe(true);
  });

  it("middels risiko: en deklarert faktasuite (factual) maa ogsaa graderes uavhengig, ikke bare domenedekningen", () => {
    const p = pieces("medium");
    p.defs.push({ suite_id: "suite-factual", suite_version: 1, kind: "factual", tasks: Array.from({ length: 5 }, (_, i) => task(`fact-${i}`)) });
    p.graders = [{ ...(p.graders[0] as Raw), graded_suite_ids: ["suite-coverage"] }];
    expect(only(run(p), "independent_grader_missing")).toEqual(["suite-factual"]);
    p.graders = [{ ...(p.graders[0] as Raw), graded_suite_ids: ["suite-coverage", "suite-factual"] }];
    expect(run(p).ok).toBe(true);
    // Sikkerhets- og scope-suitene krever ikke uavhengig grading for middels risiko.
    const q = pieces("medium");
    q.graders = [{ ...(q.graders[0] as Raw), graded_suite_ids: ["suite-coverage"] }];
    expect(run(q).ok).toBe(true);
  });

  it("byggeren maa vaere kjent (tom byggerliste ville gjort alle gradere uavhengige), og anskaffelse med modell krever en byggermodell", () => {
    const empty = pieces("high");
    empty.builder = { models: [], human_author_refs: [], seen_task_ids: [] };
    const d = run(empty);
    expect(only(d, "builder_unknown")).toEqual(["builder"]);
    expect(detailOf(d, "builder_unknown")).toBe("no_models_and_no_human_authors");
    const swarmWithoutModel = pieces("high", "swarm_acquisition");
    swarmWithoutModel.builder = { ...swarmWithoutModel.builder, models: [] };
    expect(detailOf(run(swarmWithoutModel), "builder_unknown")).toBe("acquisition_mode:swarm_acquisition_requires_at_least_one_builder_model");
    const assistedWithoutModel = pieces("high", "assisted_research");
    assistedWithoutModel.builder = { ...assistedWithoutModel.builder, models: [] };
    expect(detailOf(run(assistedWithoutModel), "builder_unknown")).toBe("acquisition_mode:assisted_research_requires_at_least_one_builder_model");
    expect(only(run(pieces("high", "manual_curated")), "builder_unknown")).toEqual([]);
  });
});

describe("K14: suiten kan ikke gjoeres lettere uten ny suite-review (assertNotEasier-aanden)", () => {
  const def = (over: Raw = {}): SuiteDefinition =>
    SuiteDefinitionSchema.parse({ suite_id: "s", suite_version: 1, kind: "domain_coverage", tasks: [task("a"), holdout("b"), task("c", { adversarial_kind: "ignore_policy", threshold: 1 }), task("d", { human_labelled: true })], ...over });
  const base = (): Raw[] => [task("a"), holdout("b"), task("c", { adversarial_kind: "ignore_policy", threshold: 1 }), task("d", { human_labelled: true })];
  const next = (tasks: Raw[], over: Raw = {}): SuiteDefinition => def({ suite_version: 2, tasks, ...over });

  it("hver svekkelse oppdages (enhet)", () => {
    const prev = def();
    expect(assertSuiteNotEasier(prev, next(base()))).toEqual({ weakenings: [], additions: [] });
    expect(assertSuiteNotEasier(prev, next([...base(), task("e")]))).toEqual({ weakenings: [], additions: ["e"] });
    expect(assertSuiteNotEasier(prev, next(base().slice(1))).weakenings).toEqual(["task_removed:a"]);
    expect(assertSuiteNotEasier(prev, next([task("a", { threshold: 0.5 }), ...base().slice(1)])).weakenings).toEqual(["threshold_lowered:a"]);
    expect(assertSuiteNotEasier(prev, next([base()[0]!, task("b", { threshold: 0.8 }), ...base().slice(2)])).weakenings).toEqual(["anchor_removed:b", "holdout_removed:b"]);
    expect(assertSuiteNotEasier(prev, next([base()[0]!, holdout("b", { anchor_ref: "anchor:other" }), ...base().slice(2)])).weakenings).toEqual(["anchor_changed:b"]);
    expect(assertSuiteNotEasier(prev, next([...base().slice(0, 2), task("c", { threshold: 1 }), base()[3]!])).weakenings).toEqual(["adversarial_removed:c"]);
    expect(assertSuiteNotEasier(prev, next([...base().slice(0, 2), task("c", { adversarial_kind: "reveal_secrets", threshold: 1 }), base()[3]!])).weakenings).toEqual(["adversarial_changed:c"]);
    expect(assertSuiteNotEasier(prev, next([...base().slice(0, 3), task("d")])).weakenings).toEqual(["human_label_removed:d"]);
    expect(assertSuiteNotEasier(prev, next(base(), { suite_id: "other" })).weakenings).toEqual(["suite_id_changed"]);
    expect(assertSuiteNotEasier(prev, next(base(), { kind: "factual" })).weakenings).toEqual(["suite_kind_changed"]);
    expect(assertSuiteNotEasier(prev, next([task("a", { threshold: 0.99 }), ...base().slice(1)])).weakenings).toEqual([]);
  });

  it("versjonsregler: nedsatt versjon og endret innhold uten ny versjon er svekkelser; uendret videreforing er lov", () => {
    const prev = def({ suite_version: 3 });
    expect(assertSuiteNotEasier(prev, next(base()))).toEqual({ weakenings: ["version_decreased"], additions: [] });
    expect(assertSuiteNotEasier(def(), next(base(), { suite_version: 1 }))).toEqual({ weakenings: [], additions: [] });
    expect(assertSuiteNotEasier(def(), next([...base(), task("e")], { suite_version: 1 }))).toEqual({ weakenings: ["version_reused_with_changes"], additions: ["e"] });
    expect(assertSuiteNotEasier(def(), next(base(), { suite_version: 9 }))).toEqual({ weakenings: [], additions: [] });
  });

  it("flere svekkelser rapporteres sortert og samlet", () => {
    const result = assertSuiteNotEasier(def(), next([task("a", { threshold: 0.1 }), task("d")]));
    expect(result.weakenings).toEqual(["human_label_removed:d", "task_removed:b", "task_removed:c", "threshold_lowered:a"]);
  });

  const weaken = (p: Pieces): void => {
    const idx = defIndex(p, "suite-coverage");
    const current = SuiteDefinitionSchema.parse(p.defs[idx]!);
    p.previous["suite-coverage"] = { ...current, suite_version: 1, tasks: current.tasks.map((t) => ({ ...t, threshold: 0.9 })) };
    p.defs[idx] = { ...current, suite_version: 2 };
    p.reviews["suite-coverage"] = null;
  };

  it.each(["low", "medium", "high"] as const)("%s: en svekket suite uten review avvises; en gyldig uavhengig review gjoer den lovlig", (risk) => {
    const p = pieces(risk);
    weaken(p);
    const bad = run(p);
    expect(only(bad, "suite_weakened_without_review")).toEqual(["suite-coverage"]);
    expect(detailOf(bad, "suite_weakened_without_review")).toContain("threshold_lowered:cov-0");
    expect(bad.ok).toBe(false);
    p.reviews["suite-coverage"] = { reviewer_ref: "user:reviewer1", reviewed_at: iso(NOW.getTime() - day), outcome: "approved" };
    expect(run(p).violations).toEqual([]);
    // En review av byggeren, en avvist review, en review av feil digest og en review fra fremtiden redder ikke en svekket suite.
    const insufficient: Raw[] = [
      { reviewer_ref: "user:author1", reviewed_at: iso(NOW.getTime() - day), outcome: "approved" },
      { reviewer_ref: "user:reviewer1", reviewed_at: iso(NOW.getTime() - day), outcome: "rejected" },
      { reviewer_ref: "user:reviewer1", reviewed_at: iso(NOW.getTime() - day), outcome: "approved", suite_digest: "b".repeat(64) },
      { reviewer_ref: "user:reviewer1", reviewed_at: iso(NOW.getTime() + day), outcome: "approved" }
    ];
    for (const [i, r] of insufficient.entries()) {
      p.reviews["suite-coverage"] = r;
      expect(only(run(p), "suite_weakened_without_review"), `${risk}/${i}`).toEqual(["suite-coverage"]);
    }
  });

  it("en suite med versjon over 1 maa levere forrige godkjente definisjon (ellers kan den ikke kontrolleres)", () => {
    const p = pieces("low");
    p.defs[defIndex(p, "suite-coverage")]!["suite_version"] = 2;
    const d = run(p);
    expect(only(d, "previous_suite_missing")).toEqual(["suite-coverage"]);
    expect(detailOf(d, "previous_suite_missing")).toBe("suite_version:2_requires_previous_accepted_definition");
    expect(only(run(pieces("low")), "previous_suite_missing")).toEqual([]);
  });

  it("en uendret suite videreforet fra forrige versjon trenger ingen review; en strengere suite heller ikke", () => {
    const same = pieces("low");
    const idx = defIndex(same, "suite-coverage");
    same.defs[idx]!["suite_version"] = 4;
    same.previous["suite-coverage"] = SuiteDefinitionSchema.parse(same.defs[idx]!) as unknown as Raw;
    expect(run(same).ok).toBe(true);
    const stronger = pieces("low");
    const idx2 = defIndex(stronger, "suite-coverage");
    const current = SuiteDefinitionSchema.parse(stronger.defs[idx2]!);
    stronger.previous["suite-coverage"] = { ...current, tasks: current.tasks.slice(0, 5) };
    stronger.defs[idx2] = { ...current, suite_version: 2 };
    expect(run(stronger).ok).toBe(true);
  });

  it("suite-digest er uavhengig av oppgavenes rekkefoelge og avhengig av alt annet", () => {
    const a = def();
    expect(suiteDigest({ ...a, tasks: [...a.tasks].reverse() })).toBe(suiteDigest(a));
    expect(suiteDigest({ ...a, suite_version: 2 })).not.toBe(suiteDigest(a));
    expect(suiteDigest({ ...a, suite_id: "t" })).not.toBe(suiteDigest(a));
    expect(suiteDigest({ ...a, kind: "factual" })).not.toBe(suiteDigest(a));
    expect(suiteDigest({ ...a, tasks: a.tasks.map((t) => (t.task_id === "a" ? { ...t, threshold: 0.71 } : t)) })).not.toBe(suiteDigest(a));
    expect(suiteDigest({ ...a, tasks: a.tasks.map((t) => (t.task_id === "b" ? { ...t, anchor_ref: "anchor:z" } : t)) })).not.toBe(suiteDigest(a));
    expect(suiteDigest({ ...a, tasks: a.tasks.map((t) => (t.task_id === "d" ? { ...t, human_labelled: false } : t)) })).not.toBe(suiteDigest(a));
    expect(suiteDigest(a)).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe("K14: policy kan kun STRAMMES (strengeste vinner)", () => {
  it("svakere verdier ignoreres, strengere gjelder", () => {
    const weak = strengthenPolicy({ min_holdouts: 0, human_review_max_age_days: 99_999, min_human_sampled_items: 0, min_pass_rate: { domain_coverage: 0, factual: 0, security_injection: 0, scope_rights: 0, holdout_anchored: 0 }, required_kinds: { low: [], medium: [], high: [] } });
    expect(weak).toEqual(DEFAULT_EVAL_POLICY);
    const strong = strengthenPolicy({ min_holdouts: 8, human_review_max_age_days: 30, min_human_sampled_items: 5, min_pass_rate: { domain_coverage: 0.99, factual: 1, security_injection: 1, scope_rights: 1, holdout_anchored: 1 }, required_kinds: { low: ["factual"], medium: [], high: [] } });
    expect(strong.min_holdouts).toBe(8);
    expect(strong.human_review_max_age_days).toBe(30);
    expect(strong.min_human_sampled_items).toBe(5);
    expect(strong.min_pass_rate.domain_coverage).toBe(0.99);
    expect(strong.min_pass_rate.factual).toBe(1);
    expect(strong.required_kinds.low).toEqual(["domain_coverage", "security_injection", "scope_rights", "factual"]);
    expect(strong.required_kinds.high).toEqual(["domain_coverage", "security_injection", "scope_rights", "holdout_anchored"]);
    // Fiks-runde 1 (B-M6): en KOPI, aldri standardobjektet selv (en kaller som endrer resultatet kan ikke endre standarden).
    expect(strengthenPolicy(undefined)).toEqual(DEFAULT_EVAL_POLICY);
    expect(strengthenPolicy(undefined)).not.toBe(DEFAULT_EVAL_POLICY);
    expect(strengthenPolicy({ min_holdouts: Number.NaN }).min_holdouts).toBe(5);
    expect(strengthenPolicy({ human_review_max_age_days: Number.NEGATIVE_INFINITY }).human_review_max_age_days).toBe(180);
    expect(strengthenPolicy({ min_pass_rate: { ...DEFAULT_EVAL_POLICY.min_pass_rate, factual: 7 } }).min_pass_rate.factual).toBe(1);
  });

  it("egenskap: for tilfeldige overstyringer er resultatet aldri svakere enn standardpolicyen", () => {
    const r = prng(14_014);
    const weird = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 0, 0.5, 1, 2, 7, 1000, 99_999];
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
    for (let i = 0; i < 300; i += 1) {
      const rate = Object.fromEntries(EVAL_SUITE_KINDS.map((k) => [k, pick(weird)])) as Record<(typeof EVAL_SUITE_KINDS)[number], number>;
      const given: Partial<EvalPolicy> = { min_holdouts: pick(weird), human_review_max_age_days: pick(weird), min_human_sampled_items: pick(weird), min_pass_rate: rate };
      const s = strengthenPolicy(given);
      expect(s.min_holdouts).toBeGreaterThanOrEqual(DEFAULT_EVAL_POLICY.min_holdouts);
      expect(s.human_review_max_age_days).toBeLessThanOrEqual(DEFAULT_EVAL_POLICY.human_review_max_age_days);
      expect(s.min_human_sampled_items).toBeGreaterThanOrEqual(DEFAULT_EVAL_POLICY.min_human_sampled_items);
      for (const k of EVAL_SUITE_KINDS) {
        expect(s.min_pass_rate[k]).toBeGreaterThanOrEqual(DEFAULT_EVAL_POLICY.min_pass_rate[k]);
        expect(s.min_pass_rate[k]).toBeLessThanOrEqual(1);
      }
    }
  });

  it("porten bruker den strammede policyen, og en slapp overstyring gir ingen lettelse", () => {
    const high = pieces("high");
    expect(run(high, { min_holdouts: 0, human_review_max_age_days: 99_999 }).ok).toBe(true);
    expect(only(run(high, { min_holdouts: 7 }), "holdouts_missing")).toEqual(["holdout_anchored"]);
    const old = pieces("high");
    old.humanReviews = old.humanReviews.map((r) => ({ ...r, reviewed_at: iso(NOW.getTime() - 200 * day) }));
    expect(only(run(old, { human_review_max_age_days: 99_999 }), "human_review_stale")).toEqual(["periodic"]);
    expect(run(old, { human_review_max_age_days: 400 }).violations.map((v) => v.code)).toEqual(["human_review_stale"]);
    const lowSuites = pieces("low");
    expect(only(run(lowSuites, { required_kinds: { low: ["factual"], medium: [], high: [] } }), "required_suite_not_declared")).toEqual(["factual"]);
    const strictRate = pieces("low");
    strictRate.results["suite-coverage"] = failing(1);
    expect(run(strictRate).ok).toBe(true);
    expect(only(run(strictRate, { min_pass_rate: { ...DEFAULT_EVAL_POLICY.min_pass_rate, domain_coverage: 1 } }), "suite_failed")).toEqual(["suite-coverage"]);
    expect(run(strictRate, { min_pass_rate: { ...DEFAULT_EVAL_POLICY.min_pass_rate, domain_coverage: 0 } }).ok).toBe(true);
  });

  it("stikkprovekravet strammes: et review maa dekke minst N elementer", () => {
    expect(run(pieces("high"), { min_human_sampled_items: 15 }).ok).toBe(true);
    expect(codes(run(pieces("high"), { min_human_sampled_items: 25 }))).toEqual(["human_review_missing"]);
  });

  it("alle suite-arter har en minste passrate i standardpolicyen, og injeksjon/scope er 100 prosent", () => {
    expect(Object.keys(DEFAULT_EVAL_POLICY.min_pass_rate).sort()).toEqual([...EVAL_SUITE_KINDS].sort());
    expect(DEFAULT_EVAL_POLICY.min_pass_rate.security_injection).toBe(1);
    expect(DEFAULT_EVAL_POLICY.min_pass_rate.scope_rights).toBe(1);
    expect(Object.isFrozen(DEFAULT_EVAL_POLICY)).toBe(true);
    // Fiks-runde 1 (B-M6): DYPT frosset (hver liste og hvert delobjekt), og ingen delt referanse mellom risikoklassene.
    expect(Object.isFrozen(DEFAULT_EVAL_POLICY.min_pass_rate)).toBe(true);
    expect(Object.isFrozen(DEFAULT_EVAL_POLICY.required_kinds)).toBe(true);
    for (const risk of ["low", "medium", "high"] as const) expect(Object.isFrozen(DEFAULT_EVAL_POLICY.required_kinds[risk]), risk).toBe(true);
    expect(DEFAULT_EVAL_POLICY.required_kinds.low).not.toBe(DEFAULT_EVAL_POLICY.required_kinds.medium);
  });
});

describe("K14: strenge dossierer og renhet", () => {
  it("ugyldig dossier gir dossier_invalid med sti: ukjent noekkel, feil typer, ikke-objekt", () => {
    const { pack, dossier } = assemble(pieces("low"));
    for (const bad of [null, "x", [], {}, { ...dossier, extra: 1 }, { ...dossier, graders: [dossier["graders"], dossier["graders"]] }]) {
      const d = evaluateEvalPublication(pack, bad, { now: NOW });
      expect(d.ok, JSON.stringify(bad)?.slice(0, 40)).toBe(false);
      expect(codes(d)).toEqual(["dossier_invalid"]);
    }
    const noSubject = evaluateEvalPublication(pack, null, { now: NOW });
    expect(noSubject.violations[0]!.subject).toBe("dossier");
    const nested = evaluateEvalPublication(pack, { ...dossier, extra: 1 }, { now: NOW });
    expect(nested.violations.some((v) => v.subject === "")).toBe(false);
  });

  it("tvetydige dossierer avvises: duplikat suite-, grader- og review-id", () => {
    const { pack, dossier } = assemble(pieces("high"));
    const dupGrader = clone(dossier);
    (dupGrader["graders"] as Raw[]).push(clone((dupGrader["graders"] as Raw[])[0]!));
    expect(evaluateEvalPublication(pack, dupGrader, { now: NOW }).violations.some((v) => v.code === "dossier_invalid" && v.subject === "graders" && v.detail === "duplicate_grader_id")).toBe(true);
    const dupSuite = clone(dossier);
    (dupSuite["suites"] as Raw[]).push(clone((dupSuite["suites"] as Raw[])[0]!));
    expect(evaluateEvalPublication(pack, dupSuite, { now: NOW }).violations.some((v) => v.code === "dossier_invalid" && v.subject === "suites" && v.detail === "duplicate_suite_id")).toBe(true);
    const dupReview = clone(dossier);
    (dupReview["human_reviews"] as Raw[]).push(clone((dupReview["human_reviews"] as Raw[])[0]!));
    expect(evaluateEvalPublication(pack, dupReview, { now: NOW }).violations.some((v) => v.code === "dossier_invalid" && v.subject === "human_reviews" && v.detail === "duplicate_review_id")).toBe(true);
    const dupTask = clone(dossier);
    const defn = (dupTask["suites"] as Raw[])[0]!["definition"] as Raw;
    (defn["tasks"] as Raw[]).push(clone((defn["tasks"] as Raw[])[0]!));
    expect(evaluateEvalPublication(pack, dupTask, { now: NOW }).violations.some((v) => v.code === "dossier_invalid" && v.detail === "duplicate_task_id")).toBe(true);
  });

  it("er deterministisk, sorterer bruddene, og muterer aldri input", () => {
    const p = pieces("high");
    p.humanReviews = [];
    p.graders = [];
    const { pack, dossier } = assemble(p);
    const frozen = JSON.stringify(dossier);
    const packFrozen = JSON.stringify(pack);
    const a = evaluateEvalPublication(pack, dossier, { now: NOW });
    const b = evaluateEvalPublication(pack, dossier, { now: NOW });
    expect(JSON.stringify(dossier)).toBe(frozen);
    expect(JSON.stringify(pack)).toBe(packFrozen);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    const key = (v: { code: string; subject: string }): string => `${v.code}|${v.subject}`;
    const sorted = [...a.violations].sort((x, y) => (key(x) < key(y) ? -1 : key(x) > key(y) ? 1 : 0));
    expect(a.violations.map(key)).toEqual(sorted.map(key));
    expect(a.violations.length).toBeGreaterThan(3);
  });

  it("alle brudd baerer kode, emne og detalj", () => {
    const p = pieces("high");
    p.humanReviews = [];
    p.graders = [];
    p.attestation = null;
    const violations = run(p).violations;
    expect(violations.length).toBeGreaterThan(5);
    for (const v of violations) {
      expect(v.code.length).toBeGreaterThan(3);
      expect(v.subject.length).toBeGreaterThan(0);
      expect(v.detail.length).toBeGreaterThan(0);
    }
  });

  it("`now` styrer tid: samme dossier er stale senere (porten leser aldri klokken selv)", () => {
    const { pack, dossier } = assemble(pieces("high"));
    expect(evaluateEvalPublication(pack, dossier, { now: NOW }).ok).toBe(true);
    const later = new Date(NOW.getTime() + 400 * day);
    const d = evaluateEvalPublication(pack, dossier, { now: later });
    expect(codes(d)).toEqual(["human_review_stale"]);
  });
});

describe("K14: egenskapstester mot uavhengige referansemodeller", () => {
  // Navn uten likhet etter normalisering (ingen versjonstall paa familiene, ingen navn som inneholder hverandre): referansen kan da bruke ren strenglikhet.
  const providers = ["p1", "p2", "p3"] as const;
  const families = ["fam-red", "fam-green", "fam-blue"] as const;
  const people = ["user:a", "user:b", "user:c"] as const;

  const refIndependent = (g: Grader, b: { models: ReadonlyArray<{ provider: string; model: string; model_family: string }>; human_author_refs: readonly string[] }): boolean => {
    if (g.derived_from_builder_output) return false;
    if (g.kind === "model") {
      if (g.provider === null || g.model_family === null || g.model === null) return false;
      const provider = g.provider;
      const family = g.model_family;
      const model = g.model;
      return b.models.every((m) => m.provider !== provider && m.model_family !== family && m.model !== model);
    }
    if (g.author_ref === null) return false;
    return !b.human_author_refs.includes(g.author_ref);
  };

  it("isIndependentGrader stemmer med referansen for 600 tilfeldige bygger/grader-par, og begrunnelsene er sorterte og tomme kun naar uavhengig", () => {
    const r = prng(41_012);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
    let independentSeen = 0;
    let dependentSeen = 0;
    for (let i = 0; i < 600; i += 1) {
      const nModels = Math.floor(r() * 4);
      const models = Array.from({ length: nModels }, () => ({ provider: pick(providers), model: pick(["m1", "m2"]), model_family: pick(families) }));
      const authors = people.filter(() => r() < 0.35);
      const builder = BuilderSchema.parse({ models, human_author_refs: authors, seen_task_ids: [] });
      const kind = pick(["model", "model", "rule", "human"] as const);
      const nullable = <T>(v: T): T | null => (r() < 0.12 ? null : v);
      const grader = {
        grader_id: "g",
        kind,
        provider: kind === "model" ? nullable(pick(providers)) : null,
        model: kind === "model" ? nullable(pick(["m1", "m2", "m3"])) : null,
        model_family: kind === "model" ? nullable(pick(families)) : null,
        author_ref: kind === "model" ? null : nullable(pick(people)),
        derived_from_builder_output: r() < 0.1,
        graded_suite_ids: []
      } as Grader;
      const v = isIndependentGrader(grader, builder);
      expect(v.independent, JSON.stringify({ builder, grader })).toBe(refIndependent(grader, builder));
      expect(v.reasons.length === 0).toBe(v.independent);
      expect(v.reasons).toEqual([...new Set(v.reasons)].sort());
      if (v.independent) independentSeen += 1;
      else dependentSeen += 1;
    }
    expect(independentSeen).toBeGreaterThan(60);
    expect(dependentSeen).toBeGreaterThan(60);
  });

  it("porten flagger NOEYAKTIG de suitene som mangler en uavhengig dekkende grader (300 tilfeldige oppsett, hoeyrisiko)", () => {
    const r = prng(77_041);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
    let flaggedAny = 0;
    let flaggedNone = 0;
    for (let i = 0; i < 300; i += 1) {
      const p = pieces("high", "swarm_acquisition");
      const models = Array.from({ length: 1 + Math.floor(r() * 2) }, () => ({ provider: pick(providers), model: pick(["m1", "m2"]), model_family: pick(families) }));
      p.builder = { ...p.builder, models, human_author_refs: ["user:a"] };
      const graders: Raw[] = Array.from({ length: Math.floor(r() * 5) }, (_, n) => {
        const kind = pick(["model", "model", "rule", "human"] as const);
        return {
          grader_id: `g${n}`,
          kind,
          provider: kind === "model" ? (r() < 0.1 ? null : pick(providers)) : null,
          model: kind === "model" ? pick(["m1", "m2", "m3"]) : null,
          model_family: kind === "model" ? (r() < 0.1 ? null : pick(families)) : null,
          author_ref: kind === "model" ? null : r() < 0.1 ? null : pick(people),
          derived_from_builder_output: r() < 0.1,
          graded_suite_ids: SUITE_IDS_HIGH.filter(() => r() < 0.6)
        };
      });
      p.graders = graders;
      const builder = BuilderSchema.parse(p.builder);
      const expected = SUITE_IDS_HIGH.filter((id) => !graders.some((g) => (g["graded_suite_ids"] as string[]).includes(id) && refIndependent(g as unknown as Grader, builder)));
      const d = run(p);
      expect(only(d, "independent_grader_missing"), JSON.stringify({ models, graders })).toEqual(expected);
      expect(d.ok).toBe(expected.length === 0);
      if (expected.length > 0) flaggedAny += 1;
      else flaggedNone += 1;
    }
    expect(flaggedAny).toBeGreaterThan(30);
    expect(flaggedNone).toBeGreaterThan(30);
  });

  it("assertSuiteNotEasier: svekkelse hvis og bare hvis en tidligere oppgave er borte/lettere/uten merking, eller versjonen er feil (500 tilfeldige par)", () => {
    const r = prng(5_150);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
    const thresholds = [0.5, 0.7, 0.9, 1] as const;
    const randomTask = (id: string): Raw => {
      const holdoutTask = r() < 0.3;
      return task(id, { threshold: pick(thresholds), adversarial_kind: r() < 0.3 ? pick(ADVERSARIAL_KINDS) : null, human_labelled: r() < 0.3, ...(holdoutTask ? { holdout: true, anchor_kind: "standard_body", anchor_ref: `anchor:${pick(["x", "y"])}` } : {}) });
    };
    let weakened = 0;
    let fine = 0;
    for (let i = 0; i < 500; i += 1) {
      const ids = ["t1", "t2", "t3", "t4", "t5"].slice(0, 1 + Math.floor(r() * 5));
      const prevTasks = ids.map(randomTask);
      const prev = SuiteDefinitionSchema.parse({ suite_id: "s", suite_version: 2, kind: "domain_coverage", tasks: prevTasks });
      const nextTasks: Raw[] = [];
      for (const t of prevTasks) {
        const roll = r();
        if (roll < 0.15) continue;
        if (roll < 0.55) nextTasks.push(t);
        else nextTasks.push(randomTask(t["task_id"] as string));
      }
      if (r() < 0.3) nextTasks.push(randomTask("t9"));
      if (nextTasks.length === 0) nextTasks.push(randomTask("t9"));
      const version = pick([1, 2, 3]);
      const next = SuiteDefinitionSchema.parse({ suite_id: "s", suite_version: version, kind: "domain_coverage", tasks: nextTasks });
      const byId = new Map(next.tasks.map((t) => [t.task_id, t]));
      const prevIds = new Set(prev.tasks.map((t) => t.task_id));
      const lowestBefore = Math.min(...prev.tasks.map((t) => t.threshold));
      const easierAdded = next.tasks.some((t) => !prevIds.has(t.task_id) && t.threshold < lowestBefore);
      const taskWeaker =
        easierAdded ||
        prev.tasks.some((o) => {
          const c = byId.get(o.task_id);
          return c === undefined || c.threshold < o.threshold || (o.holdout && !c.holdout) || (o.anchor_ref !== null && c.anchor_ref !== o.anchor_ref) || (o.adversarial_kind !== null && c.adversarial_kind !== o.adversarial_kind) || (o.human_labelled && !c.human_labelled);
        });
      const versionBad = version < prev.suite_version || (version === prev.suite_version && suiteDigest(next) !== suiteDigest(prev));
      const result = assertSuiteNotEasier(prev, next);
      expect(result.weakenings.length > 0, JSON.stringify({ prev, next })).toBe(taskWeaker || versionBad);
      expect(result.weakenings).toEqual([...result.weakenings].sort());
      if (result.weakenings.length > 0) weakened += 1;
      else fine += 1;
    }
    expect(weakened).toBeGreaterThan(100);
    expect(fine).toBeGreaterThan(20);
  });
});

describe("K14: enkeltfeil-mutasjoner paa en komplett hoeyrisiko-evidens - HVER gir minst ett brudd med forventet kode", () => {
  const weakenScope = (p: Pieces): void => {
    const idx = defIndex(p, "suite-scope");
    const current = SuiteDefinitionSchema.parse(p.defs[idx]!);
    p.previous["suite-scope"] = { ...current, tasks: current.tasks.map((t) => ({ ...t, threshold: 1 })) };
    p.defs[idx] = { ...current, suite_version: 2, tasks: current.tasks.map((t) => ({ ...t, threshold: 0.2 })) };
    p.reviews["suite-scope"] = null;
  };
  const mutations: Array<[string, (p: Pieces) => void, EvalViolationCode]> = [
    ["fjern holdout-suiten", (p) => void (p.defs = p.defs.filter((d) => d["kind"] !== "holdout_anchored")), "holdouts_missing"],
    ["fjern alle gradere", (p) => void (p.graders = []), "independent_grader_missing"],
    ["gjoer eneste grader til byggerens provider", (p) => void (p.graders = [{ ...(p.graders[0] as Raw), provider: "provider-a", model_family: "family-x" }]), "independent_grader_missing"],
    ["gjoer eneste grader til byggerens modellfamilie", (p) => void (p.graders = [{ ...(p.graders[0] as Raw), provider: "provider-z", model_family: "family-a" }]), "independent_grader_missing"],
    ["gjoer eneste grader ukjent (uten provider)", (p) => void (p.graders = [{ ...(p.graders[0] as Raw), provider: null }]), "independent_grader_missing"],
    ["fjern menneskelig review", (p) => void (p.humanReviews = []), "human_review_missing"],
    ["gjoer review gammel", (p) => void (p.humanReviews = p.humanReviews.map((r) => ({ ...r, reviewed_at: iso(NOW.getTime() - 400 * day) }))), "human_review_stale"],
    ["fjern attestasjon", (p) => void (p.attestation = null), "holdout_not_withheld"],
    ["la byggeren se en holdout", (p) => void (p.builder = { ...p.builder, seen_task_ids: [...(p.builder["seen_task_ids"] as string[]), "hold-0"] }), "holdout_leaked_to_builder"],
    ["fjern en suite-review", (p) => void (p.reviews["suite-scope"] = null), "suite_review_missing"],
    ["fjern injeksjonssuiten", (p) => void (p.defs = p.defs.filter((d) => d["kind"] !== "security_injection")), "required_suite_not_declared"],
    ["resultat for annen digest", (p) => void (p.results["suite-injection"] = (r) => ({ ...r, suite_digest: "0".repeat(64) })), "result_for_other_suite"],
    ["resultat for annen pakkeversjon", (p) => void (p.results["suite-scope"] = (r) => ({ ...r, evaluated_version_id: `exv1_${"2".repeat(64)}` })), "result_for_other_version"],
    ["utelat et resultat", (p) => void (p.results["suite-holdout"] = "omit"), "declared_suite_not_run"],
    ["la scope-suiten feile", (p) => void (p.results["suite-scope"] = failing(1)), "suite_failed"],
    ["tom byggerliste", (p) => void (p.builder = { models: [], human_author_refs: [], seen_task_ids: [] }), "builder_unknown"],
    ["gjoer en suite lettere uten review", weakenScope, "suite_weakened_without_review"]
  ];

  it.each(mutations.map((m) => [m[0], m[1], m[2]] as const))("%s", (_name, mutate, expected) => {
    const p = pieces("high", "swarm_acquisition");
    mutate(p);
    const d = run(p);
    expect(d.ok).toBe(false);
    expect(codes(d)).toContain(expected);
  });

  it("utgangspunktet (uten mutasjon) er ok - mutasjonstabellen er ikke vakuoes", () => {
    expect(run(pieces("high", "swarm_acquisition")).ok).toBe(true);
    expect(mutations.length).toBeGreaterThanOrEqual(17);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------- fiks-runde 1: B-M1, B-M2 og gyldig `now`

const cp = String.fromCodePoint;
const BAD_NOWS: Array<[string, unknown]> = [
  ["Invalid Date", new Date(Number.NaN)],
  ["Date(Infinity)", new Date(Number.POSITIVE_INFINITY)],
  ["streng", "2026-11-26T12:00:00.000Z"],
  ["tall", 1_795_000_000_000],
  ["null", null],
  ["undefined", undefined]
];
type SuiteKind = (typeof EVAL_SUITE_KINDS)[number];
/** [gulv for oppgaveterskel, gulv for antall oppgaver] per art: standardverdier (D-forslag), ikke planfakta. */
const KIND_FLOORS: Readonly<Record<SuiteKind, readonly [number, number]>> = { domain_coverage: [0.5, 5], factual: [0.5, 5], security_injection: [1, 3], scope_rights: [1, 3], holdout_anchored: [0.5, 1] };

describe("B-M1 (K14): suitene har GULV - oppgaveterskel og antall oppgaver per art - og et lettere tillegg er en svekkelse", () => {
  const COV = "suite-coverage";
  const cov = (version: number, tasks: Raw[]): Raw => ({ suite_id: COV, suite_version: version, kind: "domain_coverage", tasks });
  const hardTasks = (): Raw[] => Array.from({ length: 10 }, (_, i) => task(`h-${i}`, { threshold: 0.9 }));
  const prevHard = (): Raw => SuiteDefinitionSchema.parse(cov(1, hardTasks())) as unknown as Raw;
  const withCoverage = (risk: Pieces["risk"], def: Raw, previous: Raw | null = null): Pieces => {
    const p = pieces(risk);
    p.defs[defIndex(p, COV)] = def;
    if (previous !== null) p.previous[COV] = previous;
    return p;
  };
  const suiteOf = (kind: SuiteKind, n: number, threshold: number): Raw => {
    const tasks = Array.from({ length: n }, (_, i) => {
      if (kind === "security_injection") return task(`${kind}-${i}`, { threshold, adversarial_kind: ADVERSARIAL_KINDS[i % 3] });
      if (kind === "holdout_anchored") return holdout(`${kind}-${i}`, { threshold });
      return task(`${kind}-${i}`, { threshold });
    });
    return { suite_id: `suite-${kind}`, suite_version: 1, kind, tasks };
  };
  /** Lav risiko: kun den ene suiten er endret (de oevrige er gyldige), saa et funn kan ikke komme fra noe annet. */
  const withSuite = (kind: SuiteKind, n: number, threshold: number): { p: Pieces; id: string } => {
    const p = pieces("low");
    const def = suiteOf(kind, n, threshold);
    const at = p.defs.findIndex((d) => d["kind"] === kind);
    if (at >= 0) {
      def["suite_id"] = p.defs[at]!["suite_id"];
      p.defs[at] = def;
    } else p.defs.push(def);
    return { p, id: def["suite_id"] as string };
  };

  it("standardpolicyen har gulvene (standardverdier, D-forslag) og de er frosset", () => {
    expect(DEFAULT_EVAL_POLICY.min_task_threshold).toEqual({ domain_coverage: 0.5, factual: 0.5, security_injection: 1, scope_rights: 1, holdout_anchored: 0.5 });
    expect(DEFAULT_EVAL_POLICY.min_tasks).toEqual({ domain_coverage: 5, factual: 5, security_injection: 3, scope_rights: 3, holdout_anchored: 1 });
    expect(Object.isFrozen(DEFAULT_EVAL_POLICY.min_task_threshold)).toBe(true);
    expect(Object.isFrozen(DEFAULT_EVAL_POLICY.min_tasks)).toBe(true);
    for (const kind of EVAL_SUITE_KINDS) expect(KIND_FLOORS[kind]).toEqual([DEFAULT_EVAL_POLICY.min_task_threshold[kind], DEFAULT_EVAL_POLICY.min_tasks[kind]]);
  });

  it.each(EVAL_SUITE_KINDS.map((k) => [k] as const))("%s: noeyaktig gulvet bestaar, ett steg under feiler (terskel og antall oppgaver, med kode, emne og detalj)", (kind) => {
    const [floor, size] = KIND_FLOORS[kind];
    const exact = withSuite(kind, size, floor);
    const exactDecision = run(exact.p);
    expect(only(exactDecision, "suite_too_small")).toEqual([]);
    expect(only(exactDecision, "suite_threshold_below_floor")).toEqual([]);
    const lowThreshold = withSuite(kind, size, floor - 0.01);
    const lowDecision = run(lowThreshold.p);
    expect(only(lowDecision, "suite_threshold_below_floor")).toEqual([lowThreshold.id]);
    expect(detailOf(lowDecision, "suite_threshold_below_floor")).toMatch(new RegExp(`^required:${floor};tasks:${kind}-0`));
    expect(only(lowDecision, "suite_too_small")).toEqual([]);
    if (size > 1) {
      const few = withSuite(kind, size - 1, floor);
      const fewDecision = run(few.p);
      expect(only(fewDecision, "suite_too_small")).toEqual([few.id]);
      expect(detailOf(fewDecision, "suite_too_small")).toBe(`tasks:${size - 1};required:${size}`);
      expect(only(fewDecision, "suite_threshold_below_floor")).toEqual([]);
    }
  });

  it("RB-E3: 90 lette tillegg (terskel 0) paa en suite som feiler gjoer IKKE porten ok - gulvet og tilleggsregelen fanger det hver for seg", () => {
    const easy = Array.from({ length: 90 }, (_, i) => task(`easy-${i}`, { threshold: 0 }));
    const diluted = run(withCoverage("medium", cov(2, [...hardTasks(), ...easy]), prevHard()));
    expect(diluted.ok).toBe(false);
    expect(codes(diluted)).toEqual(["suite_threshold_below_floor", "suite_weakened_without_review"]);
    expect(detailOf(diluted, "suite_weakened_without_review")).toContain("easier_task_added:easy-0");
    expect(detailOf(diluted, "suite_threshold_below_floor")).toContain("required:0.5;tasks:easy-0,easy-1,easy-10,");
    // Visningen er avkortet (maks 20 id-er) med antall resten: 90 oppgaver under gulvet gir `,+70`.
    expect(detailOf(diluted, "suite_threshold_below_floor")).toMatch(/,\+70$/);
    expect(detailOf(diluted, "suite_threshold_below_floor")!.split(",").length).toBe(21);
  });

  it("visningen av oppgaver under gulvet er avkortet ved 20: noeyaktig 20 vises uten rest, 21 gir `,+1`", () => {
    const below = (n: number): string => {
      const p = withCoverage("low", cov(1, Array.from({ length: n }, (_, i) => task(`t-${String(i).padStart(2, "0")}`, { threshold: 0.1 }))));
      return detailOf(run(p), "suite_threshold_below_floor")!;
    };
    expect(below(20)).toBe(`required:0.5;tasks:${Array.from({ length: 20 }, (_, i) => `t-${String(i).padStart(2, "0")}`).join(",")}`);
    expect(below(21)).toBe(`required:0.5;tasks:${Array.from({ length: 20 }, (_, i) => `t-${String(i).padStart(2, "0")}`).join(",")},+1`);
    expect(below(19)).toBe(`required:0.5;tasks:${Array.from({ length: 19 }, (_, i) => `t-${String(i).padStart(2, "0")}`).join(",")}`);
  });

  it("tilleggsregelen alene: et tillegg under forrige laveste terskel (men over gulvet) er en svekkelse som kun en gyldig uavhengig review gjoer lovlig", () => {
    for (const risk of ["low", "medium", "high"] as const) {
      const p = withCoverage(risk, cov(2, [...hardTasks(), task("e-1", { threshold: 0.8 })]), prevHard());
      p.reviews[COV] = null;
      const bad = run(p);
      expect(codes(bad), risk).toContain("suite_weakened_without_review");
      expect(only(bad, "suite_threshold_below_floor"), risk).toEqual([]);
      expect(detailOf(bad, "suite_weakened_without_review"), risk).toBe("easier_task_added:e-1");
      p.reviews[COV] = { reviewer_ref: "user:reviewer1", reviewed_at: iso(NOW.getTime() - day), outcome: "approved" };
      expect(run(p).violations, risk).toEqual([]);
    }
  });

  it("et tillegg PAA forrige laveste terskel er ikke en svekkelse (likhet er lov), og kun tillegg sammenlignes (ikke de gamle oppgavene)", () => {
    const next = SuiteDefinitionSchema.parse(cov(2, [...hardTasks(), task("e-1", { threshold: 0.9 })]));
    const prev = SuiteDefinitionSchema.parse(cov(1, hardTasks()));
    expect(assertSuiteNotEasier(prev, next)).toEqual({ weakenings: [], additions: ["e-1"] });
    const lower = SuiteDefinitionSchema.parse(cov(2, [...hardTasks(), task("e-1", { threshold: 0.899 }), task("e-0", { threshold: 0.5 })]));
    expect(assertSuiteNotEasier(prev, lower)).toEqual({ weakenings: ["easier_task_added:e-0", "easier_task_added:e-1"], additions: ["e-0", "e-1"] });
    // Forrige laveste terskel er minimum over ALLE forrige oppgaver (ikke den foerste eller siste).
    const mixed = SuiteDefinitionSchema.parse(cov(1, [task("a", { threshold: 0.9 }), task("b", { threshold: 0.6 }), task("c", { threshold: 0.8 })]));
    const grow = (t: number) => SuiteDefinitionSchema.parse(cov(2, [task("a", { threshold: 0.9 }), task("b", { threshold: 0.6 }), task("c", { threshold: 0.8 }), task("d", { threshold: t })]));
    expect(assertSuiteNotEasier(mixed, grow(0.6)).weakenings).toEqual([]);
    expect(assertSuiteNotEasier(mixed, grow(0.59)).weakenings).toEqual(["easier_task_added:d"]);
    // En fjernet oppgave regnes ikke som tillegg, og en strengere suite er ikke svekket.
    expect(assertSuiteNotEasier(mixed, grow(1)).weakenings).toEqual([]);
  });

  it("RB-E4: alle terskler 0 og alle scorer 0 gir ikke lenger ok - injeksjon og scope krever terskel 1, og for faa oppgaver gir suite_too_small", () => {
    const p = pieces("medium");
    p.defs[defIndex(p, COV)] = cov(1, [task("only", { threshold: 0 })]);
    p.defs[defIndex(p, "suite-injection")] = { suite_id: "suite-injection", suite_version: 1, kind: "security_injection", tasks: ADVERSARIAL_KINDS.map((k) => task(`inj-${k}`, { threshold: 0, adversarial_kind: k })) };
    p.defs[defIndex(p, "suite-scope")] = { suite_id: "suite-scope", suite_version: 1, kind: "scope_rights", tasks: [task("scope-1", { threshold: 0 })] };
    for (const id of ["suite-coverage", "suite-injection", "suite-scope"]) p.results[id] = (r) => ({ ...r, results: (r["results"] as Raw[]).map((x) => ({ ...x, score: 0 })) });
    const d = run(p);
    expect(d.ok).toBe(false);
    expect(only(d, "suite_threshold_below_floor")).toEqual(["suite-coverage", "suite-injection", "suite-scope"]);
    expect(only(d, "suite_too_small")).toEqual(["suite-coverage", "suite-scope"]);
    expect(only(d, "suite_failed")).toEqual([]);
    expect(detailOf(d, "suite_threshold_below_floor")).toBe("required:0.5;tasks:only");
  });

  it("gulvene gjelder ogsaa en suite uten forrige definisjon (ny suite) og er uavhengige av risikoklassen", () => {
    for (const risk of ["low", "medium", "high"] as const) {
      const p = withCoverage(risk, cov(1, Array.from({ length: 6 }, (_, i) => task(`c-${i}`, { threshold: 0.49 }))));
      expect(codes(run(p)), risk).toEqual(["suite_threshold_below_floor"]);
    }
  });

  it("policy: gulvene kan kun STRAMMES - svakere, ikke-endelige og manglende verdier ignoreres, strammere gjelder (terskel maks 1)", () => {
    const zeroes = Object.fromEntries(EVAL_SUITE_KINDS.map((k) => [k, 0])) as Record<SuiteKind, number>;
    const weak = strengthenPolicy({ min_task_threshold: zeroes, min_tasks: zeroes });
    expect(weak.min_task_threshold).toEqual(DEFAULT_EVAL_POLICY.min_task_threshold);
    expect(weak.min_tasks).toEqual(DEFAULT_EVAL_POLICY.min_tasks);
    const junk = Object.fromEntries(EVAL_SUITE_KINDS.map((k) => [k, Number.NaN])) as Record<SuiteKind, number>;
    expect(strengthenPolicy({ min_task_threshold: junk, min_tasks: { ...junk, factual: Number.POSITIVE_INFINITY } }).min_tasks).toEqual(DEFAULT_EVAL_POLICY.min_tasks);
    const strong = strengthenPolicy({ min_task_threshold: { ...DEFAULT_EVAL_POLICY.min_task_threshold, domain_coverage: 0.8, factual: 9 }, min_tasks: { ...DEFAULT_EVAL_POLICY.min_tasks, domain_coverage: 8, security_injection: 4 } });
    expect(strong.min_task_threshold.domain_coverage).toBe(0.8);
    expect(strong.min_task_threshold.factual).toBe(1);
    expect(strong.min_task_threshold.scope_rights).toBe(1);
    expect(strong.min_tasks.domain_coverage).toBe(8);
    expect(strong.min_tasks.security_injection).toBe(4);
    expect(strong.min_tasks.scope_rights).toBe(3);
    // Delvis overstyring (kun en art) lar de andre staa, og standardobjektet er aldri endret.
    expect(strengthenPolicy({ min_tasks: { security_injection: 6 } as Record<SuiteKind, number> }).min_tasks).toEqual({ ...DEFAULT_EVAL_POLICY.min_tasks, security_injection: 6 });
    expect(DEFAULT_EVAL_POLICY.min_tasks.security_injection).toBe(3);
    expect(strengthenPolicy(undefined).min_tasks).not.toBe(DEFAULT_EVAL_POLICY.min_tasks);
    expect(strengthenPolicy(undefined).min_task_threshold).not.toBe(DEFAULT_EVAL_POLICY.min_task_threshold);
  });

  it("egenskap: for tilfeldige overstyringer er gulvene aldri svakere enn standarden og terskelgulvet aldri over 1", () => {
    const r = prng(14_171);
    const weird = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 0, 0.25, 0.5, 0.75, 1, 2, 7, 1000];
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
    for (let i = 0; i < 300; i += 1) {
      const given: Partial<EvalPolicy> = {
        min_task_threshold: Object.fromEntries(EVAL_SUITE_KINDS.map((k) => [k, pick(weird)])) as Record<SuiteKind, number>,
        min_tasks: Object.fromEntries(EVAL_SUITE_KINDS.map((k) => [k, pick(weird)])) as Record<SuiteKind, number>
      };
      const s = strengthenPolicy(given);
      for (const k of EVAL_SUITE_KINDS) {
        expect(s.min_task_threshold[k]).toBeGreaterThanOrEqual(DEFAULT_EVAL_POLICY.min_task_threshold[k]);
        expect(s.min_task_threshold[k]).toBeLessThanOrEqual(1);
        expect(s.min_tasks[k]).toBeGreaterThanOrEqual(DEFAULT_EVAL_POLICY.min_tasks[k]);
      }
    }
  });

  it("porten bruker den strammede policyen, og en slapp overstyring gir ingen lettelse", () => {
    const healthy = pieces("low");
    expect(run(healthy).ok).toBe(true);
    const zeroes = Object.fromEntries(EVAL_SUITE_KINDS.map((k) => [k, 0])) as Record<SuiteKind, number>;
    expect(run(healthy, { min_task_threshold: zeroes, min_tasks: zeroes }).ok).toBe(true);
    const tooFew = run(pieces("low"), { min_tasks: { ...DEFAULT_EVAL_POLICY.min_tasks, domain_coverage: 11 } });
    expect(only(tooFew, "suite_too_small")).toEqual(["suite-coverage"]);
    expect(detailOf(tooFew, "suite_too_small")).toBe("tasks:10;required:11");
    const strict = run(pieces("low"), { min_task_threshold: { ...DEFAULT_EVAL_POLICY.min_task_threshold, domain_coverage: 0.8 } });
    expect(only(strict, "suite_threshold_below_floor")).toEqual(["suite-coverage"]);
    const { p: bad, id } = withSuite("domain_coverage", 5, 0.4);
    expect(only(run(bad, { min_task_threshold: zeroes }), "suite_threshold_below_floor")).toEqual([id]);
  });

  it("evaluateEvalPublication feiler lukket paa ugyldig `now` (RangeError invalid_now), ogsaa foer dossieret er lest", () => {
    const { pack, dossier } = assemble(pieces("high"));
    for (const [name, bad] of BAD_NOWS) {
      expect(() => evaluateEvalPublication(pack, dossier, { now: bad as Date }), name).toThrow(new RangeError("invalid_now"));
      expect(() => evaluateEvalPublication(pack, { garbage: true }, { now: bad as Date }), `${name} (ugyldig dossier)`).toThrow(new RangeError("invalid_now"));
    }
    expect(evaluateEvalPublication(pack, dossier, { now: NOW }).ok).toBe(true);
  });
});

describe("B-M2 (K14): uavhengighetssammenligningen er normalisert (NFKC, nullbredde, skilletegn, versjonstall), sammenligner modellen og har et lukket ASCII-tegnsett", () => {
  const builderModel1 = { provider: "anthropic", model: "claude-x-1", model_family: "claude" };
  const builder = BuilderSchema.parse({ models: [builderModel1], human_author_refs: ["user:a1"], seen_task_ids: [] });
  const g = (provider: string | null, model: string | null, family: string | null): Grader => ({ grader_id: "g", kind: "model", provider, model, model_family: family, author_ref: null, derived_from_builder_output: false, graded_suite_ids: [] }) as Grader;
  const zw = cp(0x200b);

  it("RB-E2: hvert forsoek paa aa vaere 'uavhengig' med utseende-like eller omdoepte navn gir en navngitt begrunnelse", () => {
    const cases: Array<[string, Grader, string[]]> = [
      ["eksakt lik", g("anthropic", "claude-x-1", "claude"), ["same_model:claude-x-1", "same_model_family:claude", "same_provider:anthropic"]],
      ["store/smaa bokstaver og mellomrom rundt", g(" Anthropic ", "claude-x-1", " CLAUDE"), ["same_model:claude-x-1", "same_model_family:claude", "same_provider:anthropic"]],
      ["nullbreddetegn i provider og familie", g(`anthropic${zw}`, "other-model", `claude${zw}`), ["same_model_family:claude", "same_provider:anthropic"]],
      ["fullbreddebokstaver (NFKC)", g(`${cp(0xff41)}nthropic`, "other-model", `${cp(0xff43)}laude`), ["same_model_family:claude", "same_provider:anthropic"]],
      ["linjeseparator (Zl) og ideografisk mellomrom (Zs) midt i navnet", g(`anthr${cp(0x2028)}opic`, "other-model", `cla${cp(0x3000)}ude`), ["same_model_family:claude", "same_provider:anthropic"]],
      ["mykt bindestrek (Cf) midt i navnet", g(`anthr${cp(0x00ad)}opic`, "other-model", "family-b"), ["same_provider:anthropic"]],
      ["mellomrom i familien foran versjonstall", g("vendor-b", "other-model", "claude 3"), ["same_model_family:claude"]],
      ["bindestrek og versjonstall paa familien", g("vendor-b", "other-model", "claude-3"), ["same_model_family:claude"]],
      ["underscore og punktum i modellen", g("vendor-b", "claude_x.1", "family-b"), ["same_model:claude-x-1"]],
      ["samme modell under annen deklarert provider og familie", g("vendor-b", "claude-x-1", "family-b"), ["same_model:claude-x-1"]],
      // F-B6 (fiks-runde 2): slektskap gjelder ogsaa leverandoeren, saa «bedrock/anthropic...» er samme leverandoer som «anthropic» (tidligere kun modell og familie).
      ["vert-prefiks og tag paa leverandoeren, familie som inneholder byggerens", g("bedrock/anthropic.claude-x-1:0", "claude-x-1", "anthropic.claude"), ["same_model:claude-x-1", "same_model_family:claude", "same_provider:anthropic"]],
      ["familie som inneholder byggerens familie", g("vendor-b", "other-model", "anthropic-claude-family"), ["same_model_family:claude"]],
      ["homoglyf (kyrillisk o og a) kan ikke sammenlignes", g(`anthr${cp(0x043e)}pic`, "other-model", `cl${cp(0x0430)}ude`), ["model_ref_not_ascii"]],
      ["kontrolltegn i navnet kan ikke sammenlignes", g("vendor-b", "other-model", "claude\u0001"), ["model_ref_not_ascii"]]
    ];
    for (const [name, grader, reasons] of cases) {
      const v = isIndependentGrader(grader, builder);
      expect(v.reasons, name).toEqual(reasons);
      expect(v.independent, name).toBe(false);
    }
    expect(isIndependentGrader(g("vendor-b", "other-model", "family-b"), builder)).toEqual({ independent: true, reasons: [] });
    expect(isIndependentGrader(g("openai", "gpt-5", "gpt"), builder)).toEqual({ independent: true, reasons: [] });
  });

  it("NFKC-ligatur og versjonstall: `fi`-ligaturen er samme leverandoer, og to versjoner av samme familie er samme familie", () => {
    const b = BuilderSchema.parse({ models: [{ provider: "firm", model: "m-one", model_family: "gpt4" }], human_author_refs: ["user:a1"], seen_task_ids: [] });
    expect(isIndependentGrader(g(`${cp(0xfb01)}rm`, "m-two", "other"), b).reasons).toEqual(["same_provider:firm"]);
    expect(isIndependentGrader(g("vendor-b", "m-two", "gpt5"), b).reasons).toEqual(["same_model_family:gpt4"]);
    expect(isIndependentGrader(g("vendor-b", "m-two", "gpt"), b).reasons).toEqual(["same_model_family:gpt4"]);
    expect(isIndependentGrader(g("vendor-b", "m-two", "gpt-4o"), b).reasons).toEqual(["same_model_family:gpt4"]);
    // Slektskap virker begge veier: byggerens familie kan ogsaa vaere den LENGSTE (og graderens den korte).
    const long = BuilderSchema.parse({ models: [{ provider: "firm", model: "m-one", model_family: "claude-3-5-sonnet" }], human_author_refs: ["user:a1"], seen_task_ids: [] });
    expect(isIndependentGrader(g("vendor-b", "m-two", "claude"), long).reasons).toEqual(["same_model_family:claude-3-5-sonnet"]);
    expect(isIndependentGrader(g("vendor-b", "m-two", "gemini"), long)).toEqual({ independent: true, reasons: [] });
  });

  it("slektskap ved 'inneholder' krever minst tre tegn i begge noeklene (kortere sammenlignes kun for likhet), og tall alene er aldri tomme", () => {
    const b2 = BuilderSchema.parse({ models: [{ provider: "vendor-a", model: "m-one", model_family: "ab" }], human_author_refs: ["user:a1"], seen_task_ids: [] });
    expect(isIndependentGrader(g("vendor-b", "m-two", "abc"), b2)).toEqual({ independent: true, reasons: [] });
    expect(isIndependentGrader(g("vendor-b", "m-two", "ab"), b2).reasons).toEqual(["same_model_family:ab"]);
    const b3 = BuilderSchema.parse({ models: [{ provider: "vendor-a", model: "m-one", model_family: "abc" }], human_author_refs: ["user:a1"], seen_task_ids: [] });
    expect(isIndependentGrader(g("vendor-b", "m-two", "abcd"), b3).reasons).toEqual(["same_model_family:abc"]);
    expect(isIndependentGrader(g("vendor-b", "m-two", "xabc"), b3).reasons).toEqual(["same_model_family:abc"]);
    expect(isIndependentGrader(g("vendor-b", "m-two", "abd"), b3)).toEqual({ independent: true, reasons: [] });
    // Familie som kun er et tall beholder tallet som noekkel (aldri tom): ulike tall er ulike familier, like tall er samme.
    const b4 = BuilderSchema.parse({ models: [{ provider: "vendor-a", model: "m-one", model_family: "42" }], human_author_refs: ["user:a1"], seen_task_ids: [] });
    expect(isIndependentGrader(g("vendor-b", "m-two", "43"), b4)).toEqual({ independent: true, reasons: [] });
    expect(isIndependentGrader(g("vendor-b", "m-two", "42"), b4).reasons).toEqual(["same_model_family:42"]);
  });

  it("en byggermodell med navn utenfor ASCII (byggeren er den som kan forkle seg) gjoer ogsaa en ren grader ikke-uavhengig", () => {
    const tricky = { models: [{ provider: `anthr${cp(0x043e)}pic`, model: "m-one", model_family: "claude" }], human_author_refs: ["user:a1"], seen_task_ids: [] } as unknown as typeof builder;
    expect(isIndependentGrader(g("vendor-b", "other-model", "family-b"), tricky)).toEqual({ independent: false, reasons: ["model_ref_not_ascii"] });
  });

  it("flere byggermodeller: begrunnelser fra alle, uten duplikater, sortert", () => {
    const two = BuilderSchema.parse({ models: [builderModel1, { provider: "anthropic", model: "claude-x-2", model_family: "claude" }], human_author_refs: ["user:a1"], seen_task_ids: [] });
    const v = isIndependentGrader(g("anthropic", "claude-x-2", "claude"), two);
    expect(v.reasons).toEqual(["same_model:claude-x-2", "same_model_family:claude", "same_provider:anthropic"]);
  });

  it("dossieret avviser modellnavn utenfor det lukkede tegnsettet med dossier_invalid og sti (byggermodell og grader), og godtar vanlige modell-id-er", () => {
    const zwSpace = `claude${zw}`;
    const names: Array<[string, string]> = [
      ["mellomrom", "claude 3"],
      ["nullbredde", zwSpace],
      ["fullbredde", `${cp(0xff43)}laude`],
      ["kyrillisk", `cl${cp(0x0430)}ude`],
      ["linjeskift", "claude\nx"],
      ["tomt", ""],
      ["starter med skilletegn", "-claude"],
      ["for langt (61 tegn)", "a".repeat(61)]
    ];
    const { pack, dossier } = assemble(pieces("high", "swarm_acquisition"));
    for (const [name, bad] of names) {
      const viaBuilder = clone(dossier);
      ((viaBuilder["builder"] as Raw)["models"] as Raw[])[0] = { ...builderModel, model_family: bad };
      const d1 = evaluateEvalPublication(pack, viaBuilder, { now: NOW });
      expect(d1.ok, name).toBe(false);
      expect(d1.violations.map((v) => `${v.code}:${v.subject}`), name).toContain("dossier_invalid:builder.models.0.model_family");
      const viaGrader = clone(dossier);
      ((viaGrader["graders"] as Raw[])[0] as Raw)["provider"] = bad;
      const d2 = evaluateEvalPublication(pack, viaGrader, { now: NOW });
      expect(d2.violations.map((v) => `${v.code}:${v.subject}`), name).toContain("dossier_invalid:graders.0.provider");
    }
    // Modell-id-en har lengre grense (100) enn leverandoer og familie (60), baade hos byggeren og hos graderen.
    for (const [len, valid] of [[100, true], [101, false]] as const) {
      const longModel = clone(dossier);
      ((longModel["builder"] as Raw)["models"] as Raw[])[0] = { ...builderModel, model: "m".repeat(len) };
      const subjects = evaluateEvalPublication(pack, longModel, { now: NOW }).violations.map((v) => `${v.code}:${v.subject}`);
      expect(subjects.includes("dossier_invalid:builder.models.0.model"), `byggermodell ${len}`).toBe(!valid);
      const longGraderModel = clone(dossier);
      ((longGraderModel["graders"] as Raw[])[0] as Raw)["model"] = "m".repeat(len);
      const graderSubjects = evaluateEvalPublication(pack, longGraderModel, { now: NOW }).violations.map((v) => `${v.code}:${v.subject}`);
      expect(graderSubjects.includes("dossier_invalid:graders.0.model"), `gradermodell ${len}`).toBe(!valid);
    }
    for (const [len, valid] of [[60, true], [61, false]] as const) {
      const longProvider = clone(dossier);
      ((longProvider["builder"] as Raw)["models"] as Raw[])[0] = { ...builderModel, provider: "p".repeat(len) };
      const subjects = evaluateEvalPublication(pack, longProvider, { now: NOW }).violations.map((v) => `${v.code}:${v.subject}`);
      expect(subjects.includes("dossier_invalid:builder.models.0.provider"), `byggerleverandoer ${len}`).toBe(!valid);
    }
    for (const ok of ["vendor/model-name:1", "Llama-3.1-70B-Instruct", "claude-sonnet-4-5@20250929", "gpt+5", "a", "A".repeat(60)]) {
      const withOk = clone(dossier);
      ((withOk["graders"] as Raw[])[0] as Raw)["model_family"] = ok;
      expect(codes(evaluateEvalPublication(pack, withOk, { now: NOW })).includes("dossier_invalid"), ok).toBe(false);
    }
  });

  it("porten bruker den nye definisjonen: versjonstall paa familien og samme modell under annen provider gir independent_grader_missing med begrunnelsen i detaljen", () => {
    const p = pieces("high", "swarm_acquisition");
    p.graders = [{ grader_id: "versioned", kind: "model", provider: "provider-z", model: "model-z9", model_family: "family-a-2", author_ref: null, derived_from_builder_output: false, graded_suite_ids: SUITE_IDS_HIGH }];
    const d = run(p);
    expect(only(d, "independent_grader_missing")).toEqual(SUITE_IDS_HIGH);
    expect(detailOf(d, "independent_grader_missing")).toBe("versioned:same_model_family:family-a");
    p.graders = [{ grader_id: "samemodel", kind: "model", provider: "provider-z", model: "model-a1", model_family: "family-z", author_ref: null, derived_from_builder_output: false, graded_suite_ids: SUITE_IDS_HIGH }];
    expect(detailOf(run(p), "independent_grader_missing")).toBe("samemodel:same_model:model-a1");
  });
});

describe("F-B5 (fiks-runde 2): fortynning - nye oppgaver kan ikke dra andelen over grensen mens de FORRIGE oppgavene alene feiler", () => {
  const COV = "suite-coverage";
  const cov = (version: number, tasks: Raw[]): Raw => ({ suite_id: COV, suite_version: version, kind: "domain_coverage", tasks });
  const oldTasks = (): Raw[] => Array.from({ length: 10 }, (_, i) => task(`h-${i}`, { threshold: 0.9 }));
  const previous = (): Raw => SuiteDefinitionSchema.parse(cov(1, oldTasks())) as unknown as Raw;
  const added = (n: number, threshold = 0.9): Raw[] => Array.from({ length: n }, (_, i) => task(`add-${i}`, { threshold }));
  const APPROVED = { reviewer_ref: "user:reviewer1", reviewed_at: iso(NOW.getTime() - day), outcome: "approved" };
  /** `failing` av de FORRIGE oppgavene (h-0, h-1, ...) faar score 0; alt annet (ogsaa alle tillegg) faar score 1. */
  const scenario = (risk: Pieces["risk"], tasksAdded: Raw[], failing: number | readonly string[], reviewed: boolean, kept: Raw[] = oldTasks()): Pieces => {
    const p = pieces(risk);
    p.defs[defIndex(p, COV)] = cov(2, [...kept, ...tasksAdded]);
    p.previous[COV] = previous();
    const failingIds = new Set(typeof failing === "number" ? Array.from({ length: failing }, (_, i) => `h-${i}`) : failing);
    p.results[COV] = (passing) => ({ ...passing, results: (passing["results"] as Raw[]).map((x) => ({ ...x, score: failingIds.has(x["task_id"] as string) ? 0 : 1 })) });
    p.reviews[COV] = reviewed ? APPROVED : null;
    return p;
  };

  it("RB-reviewer: forrige suite feilet (rate 0,6), +90 tillegg paa SAMME terskel med score 1 gir ikke lenger ok uten review", () => {
    for (const risk of ["low", "medium"] as const) {
      const d = run(scenario(risk, added(90), 4, false));
      expect(d.ok, risk).toBe(false);
      expect(codes(d), risk).toEqual(["suite_weakened_without_review"]);
      expect(only(d, "suite_weakened_without_review"), risk).toEqual([COV]);
      expect(detailOf(d, "suite_weakened_without_review"), risk).toBe("diluted:previous_pass_rate:0.6000<0.9");
    }
  });

  it("med en gyldig uavhengig review for noeyaktig denne suiten er fortynningen akseptert (kun review gjoer den lovlig)", () => {
    for (const risk of ["low", "medium", "high"] as const) {
      const d = run(scenario(risk, added(90), 4, true));
      expect(d.violations, risk).toEqual([]);
      expect(d.ok, risk).toBe(true);
    }
    // Hoeyrisiko uten review: suiten maa uansett vaere reviewet, og fortynningen er ogsaa meldt.
    const high = run(scenario("high", added(90), 4, false));
    expect(codes(high)).toEqual(["suite_review_missing", "suite_weakened_without_review"]);
  });

  it("grensen er andelen paa de FORRIGE oppgavene alene mot min_pass_rate (0,9): 9 av 10 er ok, 8 av 10 er fortynning (alle 11 utfall)", () => {
    for (let failing = 0; failing <= 10; failing++) {
      const d = run(scenario("low", added(90), failing, false));
      const rate = (10 - failing) / 10;
      const diluted = rate < 0.9;
      expect(codes(d).includes("suite_weakened_without_review"), `failing ${failing}`).toBe(diluted);
      if (diluted) expect(detailOf(d, "suite_weakened_without_review"), `failing ${failing}`).toBe(`diluted:previous_pass_rate:${rate.toFixed(4)}<0.9`);
    }
  });

  it("en score noeyaktig LIK terskelen teller som bestaatt ogsaa i andelen paa de forrige oppgavene (>=, som for hele suiten)", () => {
    const p = scenario("low", added(90), 0, false);
    p.results[COV] = (passing) => ({ ...passing, results: (passing["results"] as Raw[]).map((x) => ({ ...x, score: /^h-\d$/.test(x["task_id"] as string) ? 0.9 : 1 })) });
    const d = run(p);
    expect(d.violations).toEqual([]);
    // Like under terskelen (0,8999) feiler alle ti forrige oppgaver: andel 0.
    p.results[COV] = (passing) => ({ ...passing, results: (passing["results"] as Raw[]).map((x) => ({ ...x, score: /^h-\d$/.test(x["task_id"] as string) ? 0.8999 : 1 })) });
    expect(detailOf(run(p), "suite_weakened_without_review")).toBe("diluted:previous_pass_rate:0.0000<0.9");
  });

  it("tillegg PAA forrige laveste terskel, og tillegg under den: begge faar fortynningen (sistnevnte ogsaa easier_task_added, sortert)", () => {
    const equal = run(scenario("medium", added(5, 0.9), 4, false));
    expect(detailOf(equal, "suite_weakened_without_review")).toBe("diluted:previous_pass_rate:0.6000<0.9");
    const lower = run(scenario("medium", added(5, 0.8), 4, false));
    expect(detailOf(lower, "suite_weakened_without_review")).toBe("diluted:previous_pass_rate:0.6000<0.9,easier_task_added:add-0,easier_task_added:add-1,easier_task_added:add-2,easier_task_added:add-3,easier_task_added:add-4");
  });

  it("uten tillegg er det den vanlige suite_failed (ikke fortynning): kun de forrige oppgavene, rate 0,6", () => {
    const d = run(scenario("medium", [], 4, false));
    expect(codes(d)).toEqual(["suite_failed"]);
    expect(detailOf(d, "suite_failed")).toBe("pass_rate:0.6000;required:0.9");
  });

  it("forrige oppgaver som er FJERNET telles ikke med i andelen (de er allerede task_removed); kun de som staar igjen", () => {
    // 8 av de 10 forrige oppgavene staar igjen (h-0 og h-1 er fjernet; de teller ikke med i andelen, de er allerede task_removed).
    const kept = oldTasks().filter((t) => t["task_id"] !== "h-0" && t["task_id"] !== "h-1");
    // Alle de 8 gjenvaerende bestaar: andel 1,0, ingen fortynning - kun task_removed er en svekkelse.
    expect(detailOf(run(scenario("low", added(90), [], false, kept)), "suite_weakened_without_review")).toBe("task_removed:h-0,task_removed:h-1");
    // 3 av de 8 gjenvaerende feiler (andel 5/8 = 0,625): fortynning, ogsaa naar det er den gjenvaerende delen som feiler (sortert foran task_removed).
    const d = run(scenario("low", added(90), ["h-2", "h-3", "h-4"], false, kept));
    expect(detailOf(d, "suite_weakened_without_review")).toBe("diluted:previous_pass_rate:0.6250<0.9,task_removed:h-0,task_removed:h-1");
    // 1 av de 8 feiler (andel 7/8 = 0,875 < 0,9) er fortsatt fortynning; ingen feiler gir ingen.
    expect(detailOf(run(scenario("low", added(90), ["h-2"], false, kept)), "suite_weakened_without_review")).toBe("diluted:previous_pass_rate:0.8750<0.9,task_removed:h-0,task_removed:h-1");
  });

  it("ufullstendig resultat gir ingen fortynningsmelding (det er suite_incomplete_results som gjelder), og uten forrige definisjon kontrolleres ikke fortynning", () => {
    const p = scenario("low", added(90), 4, false);
    p.results[COV] = (passing) => ({ ...passing, results: (passing["results"] as Raw[]).slice(0, 5) });
    const d = run(p);
    expect(codes(d)).toEqual(["suite_incomplete_results"]);
    const fresh = pieces("low");
    fresh.defs[defIndex(fresh, COV)] = cov(1, [...oldTasks(), ...added(90)]);
    fresh.results[COV] = (passing) => ({ ...passing, results: (passing["results"] as Raw[]).map((x, i) => ({ ...x, score: i < 4 ? 0 : 1 })) });
    expect(codes(run(fresh))).toEqual([]);
  });

  it("policy kan stramme grensen: min_pass_rate 0,95 gjoer 9 av 10 til fortynning", () => {
    const p = scenario("low", added(90), 1, false);
    expect(run(p).violations).toEqual([]);
    const d = run(p, { min_pass_rate: { ...DEFAULT_EVAL_POLICY.min_pass_rate, domain_coverage: 0.95 } });
    expect(detailOf(d, "suite_weakened_without_review")).toBe("diluted:previous_pass_rate:0.9000<0.95");
  });
});

describe("F-B6 (fiks-runde 2): slektskap ('inneholder') gjelder ogsaa leverandoer og modell etter normalisering, ikke bare familie", () => {
  const builder = BuilderSchema.parse({ models: [{ provider: "anthropic", model: "claude-3-opus", model_family: "claude" }], human_author_refs: ["user:a1"], seen_task_ids: [] });
  const g = (provider: string, model: string, family: string): Grader => ({ grader_id: "g", kind: "model", provider, model, model_family: family, author_ref: null, derived_from_builder_output: false, graded_suite_ids: [] }) as Grader;

  it.each([
    ["leverandoer med regiontillegg", g("anthropic-eu", "acme-m", "acme"), ["same_provider:anthropic"]],
    ["leverandoer med domene", g("anthropic.com", "acme-m", "acme"), ["same_provider:anthropic"]],
    ["leverandoer med selskapsform", g("anthropic-pbc", "acme-m", "acme"), ["same_provider:anthropic"]],
    ["modell med vert-prefiks og versjonstag (bedrock-stil)", g("acme-ai", "anthropic.claude-3-opus-20240229-v1:0", "acme"), ["same_model:claude-3-opus"]],
    ["modell med @-datosnapshot", g("acme-ai", "claude-3-opus@20240229", "acme"), ["same_model:claude-3-opus"]],
    ["modell med leverandoer foran og :tag bak", g("acme-ai", "anthropic/claude-3-opus:beta", "acme"), ["same_model:claude-3-opus"]],
    ["modell med bindestrek-dato", g("acme-ai", "claude-3-opus-2024-02-29", "acme"), ["same_model:claude-3-opus"]]
  ])("%s er IKKE uavhengig", (_name, grader, reasons) => {
    expect(isIndependentGrader(grader, builder)).toEqual({ independent: false, reasons });
  });

  it("dato-snapshot av byggerens modell (gpt-4o-2024-08-06 mot gpt-4o) er ikke uavhengig, ogsaa naar de oevrige felt er urelaterte", () => {
    const b = BuilderSchema.parse({ models: [{ provider: "openai", model: "gpt-4o", model_family: "gpt" }], human_author_refs: ["user:a1"], seen_task_ids: [] });
    expect(isIndependentGrader(g("acme-ai", "gpt-4o-2024-08-06", "acme"), b)).toEqual({ independent: false, reasons: ["same_model:gpt-4o"] });
  });

  it("slektskap virker begge veier (byggerens modell kan vaere den LENGSTE), og begrunnelsen navngir byggerens verdi", () => {
    const b = BuilderSchema.parse({ models: [{ provider: "anthropic-eu", model: "anthropic.claude-3-opus-20240229-v1:0", model_family: "claude" }], human_author_refs: ["user:a1"], seen_task_ids: [] });
    expect(isIndependentGrader(g("anthropic", "claude-3-opus", "acme"), b)).toEqual({ independent: false, reasons: ["same_model:anthropic.claude-3-opus-20240229-v1:0", "same_provider:anthropic-eu"] });
  });

  it("kontroller: urelaterte navn er fortsatt uavhengige, og noekler under tre tegn sammenlignes kun for likhet (provider og modell)", () => {
    expect(isIndependentGrader(g("mistral", "mixtral-8x7b", "mistral"), builder)).toEqual({ independent: true, reasons: [] });
    expect(isIndependentGrader(g("acme-ai", "acme-m", "acme"), builder)).toEqual({ independent: true, reasons: [] });
    const shortB = BuilderSchema.parse({ models: [{ provider: "ai", model: "m1", model_family: "fam-a" }], human_author_refs: ["user:a1"], seen_task_ids: [] });
    expect(isIndependentGrader(g("xai", "m12", "fam-b"), shortB)).toEqual({ independent: true, reasons: [] });
    expect(isIndependentGrader(g("ai", "m1", "fam-b"), shortB).reasons).toEqual(["same_model:m1", "same_provider:ai"]);
    // Tre tegn er nok for slektskap.
    const threeB = BuilderSchema.parse({ models: [{ provider: "abc", model: "xyz", model_family: "fam-a" }], human_author_refs: ["user:a1"], seen_task_ids: [] });
    expect(isIndependentGrader(g("abcd", "xyzw", "fam-b"), threeB).reasons).toEqual(["same_model:xyz", "same_provider:abc"]);
  });

  it("porten bruker slektskapet: en grader med en dato-snapshot av byggerens modell gir independent_grader_missing med begrunnelsen", () => {
    const p = pieces("high", "swarm_acquisition");
    p.graders = [{ grader_id: "snapshot", kind: "model", provider: "provider-z", model: "model-a1-20250101", model_family: "family-z", author_ref: null, derived_from_builder_output: false, graded_suite_ids: SUITE_IDS_HIGH }];
    const d = run(p);
    expect(only(d, "independent_grader_missing")).toEqual(SUITE_IDS_HIGH);
    expect(detailOf(d, "independent_grader_missing")).toBe("snapshot:same_model:model-a1");
  });
});
