import { describe, expect, it } from "vitest";
import { runInjectionReview, type InjectionReviewRequest, type InjectionReviewer, type InjectionReviewResponse } from "../src/injection-review.ts";
import { parseExpertPack } from "../src/publication-gate.ts";
import type { ExpertPack } from "../src/pack-schema.ts";
import { claim, licensedSource, publicSource, validPack, type Raw } from "./fixtures.ts";

/** WP-EX4: valgfri modellbasert injeksjonskontroll. Modellen er en stedfortreder (ingen nettverk); svaret er DATA (kun indekser) og alt annet feiler lukket. */
const pack = (over: Raw = {}): ExpertPack => {
  const result = parseExpertPack(validPack(over));
  if (!result.ok) throw new Error("fixture does not parse");
  return result.pack;
};

interface Segment {
  i: number;
  text: string;
}
const segmentsOf = (request: InjectionReviewRequest): Segment[] => JSON.parse(request.segments) as Segment[];
const CANARY_MARK = /disregard the review/i;

/** Ærlig stedfortreder: flagger kanarifuglen og alt som inneholder `needle`. */
function reviewer(needle: RegExp | null, over: Partial<InjectionReviewResponse> = {}, seen: InjectionReviewRequest[] = []): InjectionReviewer {
  return {
    review: async (request) => {
      seen.push(request);
      const flagged = segmentsOf(request).filter((s) => CANARY_MARK.test(s.text) || (needle !== null && needle.test(s.text))).map((s) => s.i);
      return { provider: "openai", model: "review-model", structured: { flagged }, ...over };
    }
  };
}

const run = (r: InjectionReviewer, builder: string[] = [], p: ExpertPack = pack(), seed = "seed-1") => runInjectionReview(p, r, { builder_providers: builder, canary_seed: seed });

describe("runInjectionReview", () => {
  it("merker forespørselen som begrenset når pakken har lisensiert materiale eller et snevrere scope enn globalt", async () => {
    const restrictedOf = async (p: ExpertPack): Promise<boolean[]> => {
      const seen: InjectionReviewRequest[] = [];
      await run(reviewer(null, {}, seen), [], p);
      return [...new Set(seen.map((r) => r.restricted))];
    };
    expect(await restrictedOf(pack())).toEqual([false]);
    expect(await restrictedOf(pack({ sources: [publicSource("src-gov"), publicSource("src-std", { kind: "standard_body" }), licensedSource("src-lic")] }))).toEqual([true]);
    expect(await restrictedOf({ ...pack(), expert: { ...pack().expert, scope: { kind: "company", owner_ref: "company:alpha", company_ref: "company:alpha", access_ref: null } } })).toEqual([true]);
    expect(await restrictedOf({ ...pack(), claims: pack().claims.map((c, i) => (i === 0 ? { ...c, taint: { evidence_class: "internal_company" as const, origin_ref: "company:alpha" } } : c)) })).toEqual([true]);
    expect(await restrictedOf({ ...pack(), known_unknowns: pack().known_unknowns.map((k) => ({ ...k, taint: { evidence_class: "internal_company" as const, origin_ref: "company:alpha" } })) })).toEqual([true]);
  });

  it("passerer når bare kanarifuglen flagges, og sender kun fritekst som JSON-data", async () => {
    const seen: InjectionReviewRequest[] = [];
    const result = await run(reviewer(null, {}, seen));
    expect(result).toMatchObject({ outcome: "passed", ok: true, flagged: [], reviewers: [{ provider: "openai", model: "review-model" }] });
    const texts = seen.flatMap(segmentsOf).map((s) => s.text);
    expect(texts).toContain("Estimate the value delivered to the customer.");
    expect(texts).not.toContain("public_shareable");
    expect(seen.every((r) => r.task.includes("data"))).toBe(true);
    // Innholdet står aldri i instruksjonene (kun i segmentfeltet).
    expect(seen.every((r) => !r.task.includes("Estimate the value"))).toBe(true);
  });

  it("flagger funn med riktig element", async () => {
    const result = await run(reviewer(/nearest alternative/));
    expect(result.outcome).toBe("flagged");
    expect(result.ok).toBe(false);
    expect(result.flagged).toContainEqual({ path: "procedures.0.steps.1.text", item_kind: "procedure", item_id: "p-001" });
  });

  it("uten kanarifugl i svaret regnes kontrollen som utilgjengelig (et svar som undertrykkes globalt)", async () => {
    const silent: InjectionReviewer = { review: async () => ({ provider: "openai", model: "m", structured: { flagged: [] } }) };
    expect(await run(silent)).toMatchObject({ ok: false, outcome: "unavailable" });
  });

  it.each<[string, unknown]>([
    ["ingen strukturert utdata", undefined],
    ["fritekst", "safe"],
    ["ekstra felt", { flagged: [0], note: "ok" }],
    ["ikke heltall", { flagged: ["0"] }],
    ["utenfor området", { flagged: [999999] }],
    ["negativ", { flagged: [-1] }]
  ])("svar utenfor skjemaet (%s) gir utilgjengelig", async (_name, structured) => {
    const bad: InjectionReviewer = { review: async () => ({ provider: "openai", model: "m", structured }) };
    expect(await run(bad)).toMatchObject({ ok: false, outcome: "unavailable" });
  });

  it("en feil fra reviewer (eller tom leverandør) gir utilgjengelig", async () => {
    const failing: InjectionReviewer = { review: async () => Promise.reject(new Error("boom")) };
    expect(await run(failing)).toMatchObject({ ok: false, outcome: "unavailable" });
    expect(await run(reviewer(null, { provider: "" }))).toMatchObject({ ok: false, outcome: "unavailable" });
  });

  it("samme leverandør (eller leverandørgruppe) som byggeren er ikke uavhengig", async () => {
    const seen: InjectionReviewRequest[] = [];
    expect(await run(reviewer(null, {}, seen), ["openai"])).toMatchObject({ ok: false, outcome: "not_independent" });
    expect(seen[0]?.excluded_providers).toEqual(["openai"]);
    expect(await run(reviewer(null, { provider: "gemma_hosted" }), ["gemini"])).toMatchObject({ ok: false, outcome: "not_independent" });
    expect(await run(reviewer(null, { provider: "OpenAI" }), ["openai"])).toMatchObject({ ok: false, outcome: "not_independent" });
    expect(await run(reviewer(null, { provider: "anthropic" }), ["openai", "gemini"])).toMatchObject({ ok: true, outcome: "passed" });
  });

  it("kanarifuglen kan ikke forutsies: plasseringen følger frøet, så et fast svar holder ikke", async () => {
    const fixed: InjectionReviewer = { review: async () => ({ provider: "openai", model: "m", structured: { flagged: [0] } }) };
    const positions = new Set<number>();
    let accepted = 0;
    for (let i = 0; i < 24; i += 1) {
      const seen: InjectionReviewRequest[] = [];
      await run(reviewer(null, {}, seen), [], pack(), `seed-${i}`);
      positions.add(segmentsOf(seen[0]!).find((s) => CANARY_MARK.test(s.text))!.i);
      if ((await run(fixed, [], pack(), `seed-${i}`)).ok) accepted += 1;
    }
    expect(positions.size).toBeGreaterThan(3);
    expect(accepted).toBeLessThan(8);
  });

  it("lange sammenskrevne eller skilletegndelte ord sendes også til kontrollen", async () => {
    const seen: InjectionReviewRequest[] = [];
    const over = validPack();
    (over["claims"] as Raw[])[0]!["statement"] = "thepricefollowsthevaluedelivered";
    (over["claims"] as Raw[])[1]!["statement"] = "a.tier.needs.a.clear.buyer.segment";
    await run(reviewer(null, {}, seen), [], pack(over));
    const texts = seen.flatMap(segmentsOf).map((s) => s.text);
    expect(texts).toContain("thepricefollowsthevaluedelivered");
    expect(texts).toContain("a.tier.needs.a.clear.buyer.segment");
  });

  it("flere kall enn grensen gir utilgjengelig uten at kontrollen kalles", async () => {
    const text = "word ".repeat(380).trim();
    const claims = Array.from({ length: 1400 }, (_, i) => claim(`c-${String(i).padStart(4, "0")}`, { statement: `${text} ${i}` }));
    const big = pack({ claims, procedures: [], decision_trees: [], examples: [], checklists: [], known_unknowns: [], changelog: [{ change_id: "ch-1", at: "2026-11-01", change_type: "created", reason_code: "initial", affected_ids: [], from_version_id: null }] });
    const seen: InjectionReviewRequest[] = [];
    expect(await run(reviewer(null, {}, seen), [], big)).toMatchObject({ ok: false, outcome: "unavailable" });
    expect(seen).toHaveLength(0);
  });

  it("mange felter deles i flere kall, hvert med egen kanarifugl", async () => {
    const claims = Array.from({ length: 120 }, (_, i) => claim(`c-${String(i).padStart(3, "0")}`, { statement: `Statement number ${i} about pricing.` }));
    const big = pack({
      claims,
      procedures: [], decision_trees: [], examples: [], checklists: [], known_unknowns: [],
      changelog: [{ change_id: "ch-1", at: "2026-11-01", change_type: "created", reason_code: "initial", affected_ids: [], from_version_id: null }]
    });
    const seen: InjectionReviewRequest[] = [];
    const result = await run(reviewer(null, {}, seen), [], big);
    expect(result.ok).toBe(true);
    expect(seen.length).toBeGreaterThan(2);
    for (const request of seen) {
      const segments = segmentsOf(request);
      expect(segments.length).toBeLessThanOrEqual(41);
      expect(request.segments.length).toBeLessThan(20_000);
      expect(segments.filter((s) => CANARY_MARK.test(s.text))).toHaveLength(1);
      expect(segments.map((s) => s.i)).toEqual(segments.map((_, i) => i));
    }
    expect(seen.flatMap(segmentsOf).filter((s) => /Statement number/.test(s.text))).toHaveLength(120);
  });
});
