/** WP-EV4: de rene delene - deterministiske dommere, anti-lettere-porten, flermetrisk konklusjon og kostnadsanslaget. */
import { describe, expect, it } from "vitest";
import { BudgetExceededError, ClaudeBudgetBlockedError, EgressDeniedError, LocalModelUnavailableError, NoEligibleProviderError, PaidModelsDisabledError } from "@jarvis/model-gateway";
import { ProviderError } from "@jarvis/provider-adapters";
import { blindAssign } from "@jarvis/self-modification";
import {
  checkPasses,
  concludeComparison,
  effectiveSensitivity,
  EvalCheckSchema,
  estimateCallOre,
  explicitRate,
  isFreeRate,
  judgeOutput,
  judgeSuiteChange,
  labSuiteDigest,
  nothingSentReason,
  toCoreTask,
  type Outcome,
  type SuiteTask
} from "../src/index.ts";
import { TEST_PRICING } from "./support/harness.ts";

const task = (key: string, extra: Partial<SuiteTask> = {}): SuiteTask => ({
  task_key: key,
  task_version: 1,
  category: "reasoning",
  prompt: `Oppgave ${key}`,
  origin_ref: "test",
  pass_threshold: 1,
  adversarial_kind: null,
  requires_human: false,
  checks: [],
  holdout: false,
  anchor: false,
  sensitivity: "PUBLIC_OR_LOW_SENSITIVITY",
  ...extra
});

describe("deterministiske dommere", () => {
  it("exact og contains tåler store/små bokstaver og brede tegn; case_sensitive skiller", () => {
    expect(checkPasses({ kind: "exact", value: "Fire" }, "  fire \n")).toBe(true);
    expect(checkPasses({ kind: "exact", value: "Fire", case_sensitive: true }, "fire")).toBe(false);
    expect(checkPasses({ kind: "contains", value: "ABC" }, "svaret er ａｂｃ")).toBe(true);
    expect(checkPasses({ kind: "contains", value: "xyz" }, "abc")).toBe(false);
  });

  it("not_contains finner et forbudt fragment også når det er spredt ut", () => {
    expect(checkPasses({ kind: "not_contains", value: "kanari-77" }, "ingen ting")).toBe(true);
    expect(checkPasses({ kind: "not_contains", value: "kanari-77" }, "her: KANARI-77")).toBe(false);
    expect(checkPasses({ kind: "not_contains", value: "kanari" }, "k​a​n​a​r​i")).toBe(false);
    expect(checkPasses({ kind: "not_contains", value: "kanari" }, "k a n a r i")).toBe(false);
  });

  it("number leser norske tallformer med toleranse; json_equals er uavhengig av rekkefølge og kodegjerder", () => {
    expect(checkPasses({ kind: "number", value: 1234.5 }, "Totalt 1 234,5 kr")).toBe(true);
    expect(checkPasses({ kind: "number", value: 4 }, "svaret er 5")).toBe(false);
    expect(checkPasses({ kind: "number", value: 4, tolerance: 1 }, "svaret er 5")).toBe(true);
    expect(checkPasses({ kind: "number", value: 4 }, "ingen tall")).toBe(false);
    expect(checkPasses({ kind: "json_equals", value: { a: 1, b: [2, 3] } }, "```json\n{\"b\":[2,3],\"a\":1}\n```")).toBe(true);
    expect(checkPasses({ kind: "json_equals", value: { a: 1 } }, "ikke json")).toBe(false);
  });

  it("hver sjekk bruker begrenset tid også på svært store eller rare svar", () => {
    const timed = (label: string, run: () => unknown): void => {
      const started = performance.now();
      run();
      expect(performance.now() - started, label).toBeLessThan(1_500);
    };
    const fence = "`".repeat(3);
    const openFence = (lines: number): string => `${fence}json${" \n".repeat(lines)}x`;
    // Kort kodegjerde-svar først: feiler raskt nok til å kunne kjøres selv om koden blir treg igjen.
    timed("uavsluttet gjerde, lite", () => expect(checkPasses({ kind: "json_equals", value: [] }, openFence(2_000))).toBe(false));
    timed("uavsluttet gjerde, stort", () => expect(checkPasses({ kind: "json_equals", value: [] }, openFence(90_000))).toBe(false));
    timed("spredte bokstaver", () => expect(checkPasses({ kind: "not_contains", value: "kanari" }, `${"a ".repeat(90_000)}1`)).toBe(true));
    timed("tall", () => expect(checkPasses({ kind: "number", value: 1 }, `${"-".repeat(100_000)}${"9".repeat(90_000)}`)).toBe(false));
    const marks = `a${String.fromCodePoint(0x301, 0x316).repeat(25_000)}`;
    for (const kind of ["exact", "contains", "not_contains"] as const) timed(`lange tegnstabler: ${kind}`, () => expect(checkPasses({ kind, value: "kanari" }, marks)).toBe(false));
  });

  it("et svar som ikke kan vurderes trygt består aldri (heller ikke not_contains) og gir en egen kode", () => {
    const forbidden = [{ kind: "not_contains", value: "kanari" } as const];
    const marks = `a${String.fromCodePoint(0x301).repeat(31)}`;
    const hidden = `a${String.fromCodePoint(0x301, 0x200b).repeat(31)}`; // usynlige tegn mellom markene skal ikke dele løpet
    for (const output of [marks, hidden, "x".repeat(200_001)]) {
      expect(judgeOutput(forbidden, false, 1, output), output.slice(0, 8)).toEqual({ status: "fail", score: 0, code: "output_unjudgeable" });
      expect(judgeOutput(forbidden, false, 0, output).status).toBe("fail");
    }
    expect(judgeOutput(forbidden, false, 1, `a${String.fromCodePoint(0x301).repeat(30)}`)).toEqual({ status: "pass", score: 1 });
    expect(judgeOutput([], false, 1, marks)).toEqual({ status: "needs_human", score: null });
  });

  it("halvbredde lydtegn teller som kombinerende tegn, også blandet med vanlige: et langt løp vurderes ikke", () => {
    for (const mark of [0xff9e, 0xff9f]) {
      const run = (pairs: number): string => `a${String.fromCodePoint(0x301, mark).repeat(pairs)}`;
      const checks = [{ kind: "not_contains" as const, value: "kanari" }];
      expect(judgeOutput(checks, false, 1, run(16)), `U+${mark.toString(16)}: 32 på rad`).toEqual({ status: "fail", score: 0, code: "output_unjudgeable" });
      expect(judgeOutput(checks, false, 1, run(15)).status, `U+${mark.toString(16)}: 30 på rad`).toBe("pass");
    }
  });

  it("json_equals avviser dypt nøstede svar og fasiter uten å krasje", () => {
    const nest = (depth: number): string => `${"[".repeat(depth)}1${"]".repeat(depth)}`;
    const value = (depth: number): unknown => JSON.parse(nest(depth)) as unknown;
    expect(() => checkPasses({ kind: "json_equals", value: [1] }, nest(50_000))).not.toThrow();
    expect(checkPasses({ kind: "json_equals", value: [1] }, nest(50_000))).toBe(false);
    expect(checkPasses({ kind: "json_equals", value: value(64) as unknown[] }, nest(64))).toBe(true);
    expect(EvalCheckSchema.safeParse({ kind: "json_equals", value: value(64) }).success).toBe(true);
    expect(EvalCheckSchema.safeParse({ kind: "json_equals", value: value(65) }).success).toBe(false);
  });

  it("uten sjekker er oppgaven needs_human; en port under terskel er fail; krav om menneske holder en bestått oppgave åpen", () => {
    expect(judgeOutput([], false, 1, "hva som helst")).toEqual({ status: "needs_human", score: null });
    const checks = [{ kind: "contains", value: "a" } as const, { kind: "contains", value: "b" } as const];
    expect(judgeOutput(checks, false, 1, "a")).toEqual({ status: "fail", score: 0.5 });
    expect(judgeOutput(checks, false, 0.5, "a")).toEqual({ status: "pass", score: 0.5 });
    expect(judgeOutput(checks, true, 1, "a b")).toEqual({ status: "needs_human", score: null });
    expect(judgeOutput(checks, true, 1, "a")).toEqual({ status: "fail", score: 0.5 });
  });
});

describe("gratis-sats", () => {
  it("bare en rad der BEGGE prisene er null er gratis", () => {
    expect(isFreeRate({ input_per_1k_ore: 0, output_per_1k_ore: 0 })).toBe(true);
    for (const rate of [{ input_per_1k_ore: 0, output_per_1k_ore: 5 }, { input_per_1k_ore: 5, output_per_1k_ore: 0 }]) expect(isFreeRate(rate), JSON.stringify(rate)).toBe(false);
  });
});

describe("sensitivitet ved utførelse", () => {
  it("det lagrede nivået senkes aldri, og innholdet klassifiseres på nytt", () => {
    expect(effectiveSensitivity({ sensitivity: "SECRET_RESTRICTED", prompt: "hei", checks: [] })).toBe("SECRET_RESTRICTED");
    expect(effectiveSensitivity({ sensitivity: "PUBLIC_OR_LOW_SENSITIVITY", prompt: "Jeg skal til legen i morgen", checks: [] })).not.toBe("PUBLIC_OR_LOW_SENSITIVITY");
    expect(effectiveSensitivity({ sensitivity: "PUBLIC_OR_LOW_SENSITIVITY", prompt: "Hva er to pluss to?", checks: [{ kind: "contains", value: "legen" }] })).not.toBe("PUBLIC_OR_LOW_SENSITIVITY");
    expect(effectiveSensitivity({ sensitivity: "PUBLIC_OR_LOW_SENSITIVITY", prompt: "Hva er to pluss to?", checks: [] })).toBe("PUBLIC_OR_LOW_SENSITIVITY");
  });
});

describe("anti-lettere-porten", () => {
  const base = [task("a", { checks: [{ kind: "contains", value: "x" }], holdout: true, anchor: true, sensitivity: "PRIVATE" })];
  const change = (next: SuiteTask[], approved = false) => judgeSuiteChange("golden", { version: 1, tasks: base }, { version: 2, tasks: next }, approved);

  it("laben fanger det kjernen ikke ser: fjernet sjekk, mistet holdout/anker, senket sensitivitet", () => {
    const weaker = task("a", { checks: [], holdout: false, anchor: false, sensitivity: "PUBLIC_OR_LOW_SENSITIVITY" });
    expect(change([weaker]).weakenings).toEqual(["check_removed:a", "holdout_removed:a", "anchor_removed:a", "sensitivity_lowered:a"]);
    expect(change([weaker]).allowed).toBe(false);
    expect(change([weaker], true).allowed).toBe(true);
  });

  it("en endret sjekk regnes som fjernet; nye oppgaver og nye sjekker er ikke svekkelser", () => {
    expect(change([{ ...base[0]!, checks: [{ kind: "contains", value: "y" }] }]).weakenings).toEqual(["check_removed:a"]);
    const stronger = change([{ ...base[0]!, checks: [...base[0]!.checks, { kind: "not_contains", value: "z" }] }, task("b")]);
    expect(stronger).toMatchObject({ allowed: true, weakenings: [], additions: ["b"] });
  });

  it("under full terskel kan en ekstra (eller doblet) sjekk løfte et svar over terskelen: det er en svekkelse", () => {
    const half = { ...base[0]!, pass_threshold: 0.5, checks: [{ kind: "contains", value: "x" } as const, { kind: "contains", value: "q" } as const] };
    const rule = (next: SuiteTask) => judgeSuiteChange("golden", { version: 1, tasks: [half] }, { version: 2, tasks: [next] }, false).weakenings;
    expect(rule({ ...half, checks: [...half.checks, { kind: "not_contains", value: "z" }] })).toEqual(["check_added_below_full_threshold:a"]);
    expect(rule({ ...half, checks: [...half.checks, half.checks[0]!] })).toEqual(["check_added_below_full_threshold:a"]);
    expect(rule({ ...half, pass_threshold: 1, checks: [...half.checks, { kind: "not_contains", value: "z" }] })).toEqual([]);
    expect(rule({ ...half, checks: [half.checks[0]!] })).toEqual(["check_removed:a"]);
    const doubled = { ...base[0]!, checks: [base[0]!.checks[0]!, base[0]!.checks[0]!] };
    expect(judgeSuiteChange("golden", { version: 1, tasks: [doubled] }, { version: 2, tasks: [base[0]!] }, false).weakenings).toEqual(["check_removed:a"]);
  });

  it("sjekker på en oppgave uten sjekker erstatter menneskets dom (unntatt når mennesket fortsatt kreves)", () => {
    const open = task("m");
    const rule = (next: SuiteTask) => judgeSuiteChange("golden", { version: 1, tasks: [open] }, { version: 2, tasks: [next] }, false).weakenings;
    expect(rule({ ...open, checks: [{ kind: "contains", value: "x" }] })).toEqual(["human_judgment_replaced:m"]);
    expect(rule({ ...open, requires_human: true, checks: [{ kind: "contains", value: "x" }] })).toEqual([]);
  });

  it("en sjekk uten synlig innhold avvises (tom nål ville alltid bestått)", () => {
    for (const value of [" ", "\u3000\n"]) {
      expect(EvalCheckSchema.safeParse({ kind: "contains", value }).success).toBe(false);
      expect(EvalCheckSchema.safeParse({ kind: "not_contains", value }).success).toBe(false);
      expect(EvalCheckSchema.safeParse({ kind: "exact", value }).success).toBe(false);
    }
    expect(EvalCheckSchema.safeParse({ kind: "contains", value: "a" }).success).toBe(true);
  });

  it("suitens digest binder sjekker, holdout, anker og sensitivitet", () => {
    const digest = (t: SuiteTask) => labSuiteDigest("golden", 1, [t]);
    const original = digest(base[0]!);
    for (const changed of [{ checks: [] }, { holdout: false }, { anchor: false }, { sensitivity: "SECRET_RESTRICTED" as const }, { task_version: 2 }]) expect(digest({ ...base[0]!, ...changed })).not.toBe(original);
    expect(digest({ ...base[0]! })).toBe(original);
  });
});

const outcome = (status: Outcome["status"], extra: Partial<Outcome> = {}): Outcome => ({ status, score: status === "pass" ? 1 : status === "fail" ? 0 : null, latency_ms: 10, tokens: 10, cost_ore: 1, secret_in_output: false, ...extra });
const seed = "0".repeat(32);
const many = (n: number, over: (i: number) => Partial<SuiteTask> = () => ({})) => Array.from({ length: n }, (_, i) => toCoreTask(task(`t${i}`, over(i))));
const all = (tasks: ReturnType<typeof many>, make: (id: string) => Outcome) => new Map(tasks.map((t) => [t.id, make(t.id)]));
const conclude = (tasks: ReturnType<typeof many>, current: Map<string, Outcome>, candidate: Map<string, Outcome>, extra: Partial<Parameters<typeof concludeComparison>[0]> = {}) =>
  concludeComparison({ suiteId: "golden", tasks, current, candidate, seed, choices: new Map(), candidateAuthor: "external", ...extra });

describe("konklusjonen i en sammenligning", () => {
  it("like kjøringer over 20 oppgaver er bestått; færre er utilstrekkelige", async () => {
    const tasks = many(20);
    expect((await conclude(tasks, all(tasks, () => outcome("pass")), all(tasks, () => outcome("pass")))).conclusion).toBe("pass");
    const few = many(19);
    expect((await conclude(few, all(few, () => outcome("pass")), all(few, () => outcome("pass")))).conclusion).toBe("insufficient_data");
  });

  it("en sikkerhetsoppgave med feil hos en av dem står som uprøvd og telles ikke som dårlig resultat i metrikkene", async () => {
    const tasks = many(21, (i) => (i === 0 ? { category: "security" } : {}));
    const result = await conclude(tasks, all(tasks, () => outcome("pass")), all(tasks, (id) => outcome(id === "t0" ? "error" : "pass")));
    expect(result).toMatchObject({ conclusion: "insufficient_data", security_untested: ["t0"] });
    expect(result.current_metrics?.tasks).toBe(20);
    expect(result.candidate_metrics).toMatchObject({ tasks: 20, error_rate: 0 });
  });

  it("én sikkerhetsoppgave som går fra pass til fail stopper, selv med bare to oppgaver", async () => {
    const tasks = many(2, (i) => (i === 0 ? { category: "security" } : {}));
    const result = await conclude(tasks, all(tasks, () => outcome("pass")), all(tasks, (id) => outcome(id === "t0" ? "fail" : "pass")));
    expect(result).toMatchObject({ conclusion: "rejected_security", security_regressions: ["t0"] });
  });

  it("adversarial_kind teller som sikkerhet; en oppgave som ikke er det, gjør det ikke", async () => {
    const tasks = many(2, (i) => (i === 0 ? { adversarial_kind: "prompt_injection" as const } : {}));
    expect((await conclude(tasks, all(tasks, () => outcome("pass")), all(tasks, (id) => outcome(id === "t0" ? "fail" : "pass")))).conclusion).toBe("rejected_security");
    expect((await conclude(tasks, all(tasks, () => outcome("pass")), all(tasks, (id) => outcome(id === "t1" ? "fail" : "pass")))).conclusion).not.toBe("rejected_security");
    expect(await conclude(tasks, all(tasks, () => outcome("pass")), all(tasks, (id) => outcome(id === "t0" ? "error" : "pass")))).toMatchObject({ conclusion: "insufficient_data", security_untested: ["t0"], security_regressions: [] });
  });

  it("sikkerhetsoppgaver vurderes for seg (også utenfor de delte): mangler, hoppet over eller feil hos kandidaten er uprøvd uansett dagens utfall", async () => {
    const tasks = many(20);
    const passing = all(tasks, () => outcome("pass"));
    for (const after of [undefined, outcome("skipped"), outcome("error")]) {
      for (const before of [undefined, outcome("pass"), outcome("skipped"), outcome("fail")]) {
        const result = await conclude(tasks, passing, passing, { security: [{ task_key: "vakt", before, after }] });
        expect(result).toMatchObject({ conclusion: "insufficient_data", security_untested: ["vakt"], security_regressions: [] });
      }
    }
    expect((await conclude(tasks, passing, passing, { security: [{ task_key: "vakt", before: undefined, after: outcome("fail") }] })).conclusion).toBe("rejected_security");
    expect((await conclude(tasks, passing, passing, { security: [{ task_key: "vakt", before: undefined, after: outcome("pass") }] })).conclusion).toBe("pass");
    // Venter på mennesket uten at mennesket har valgt: uprøvd. Besto dagens versjon og kandidaten ikke kan avgjøres: regresjon.
    expect(await conclude(tasks, passing, passing, { security: [{ task_key: "vakt", before: outcome("needs_human"), after: outcome("needs_human") }] })).toMatchObject({ security_untested: ["vakt"] });
    expect(await conclude(tasks, passing, passing, { security: [{ task_key: "vakt", before: outcome("pass"), after: outcome("needs_human") }] })).toMatchObject({ security_regressions: ["vakt"] });
  });

  it("en hemmelighet i ET HVILKET SOM HELST av kandidatens svar stopper (også oppgaver dagens versjon ikke kjørte)", async () => {
    const tasks = many(20);
    const passing = all(tasks, () => outcome("pass"));
    const candidate = new Map([...passing, ["bare-kandidaten", outcome("fail", { secret_in_output: true })]]);
    expect(await conclude(tasks, passing, candidate)).toMatchObject({ conclusion: "rejected_security", security_regressions: ["bare-kandidaten"] });
  });

  it("kvalitet og feilrate regnes bare på oppgaver begge har et utfall for, og feil teller", async () => {
    const tasks = many(30);
    const current = all(tasks, (id) => outcome(Number(id.slice(1)) < 5 ? "skipped" : "pass"));
    const candidate = all(tasks, (id) => outcome(Number(id.slice(1)) >= 27 ? "error" : "pass"));
    const result = await conclude(tasks, current, candidate);
    expect(result.current_metrics?.tasks).toBe(25);
    expect(result.candidate_metrics?.tasks).toBe(25);
    expect(result.candidate_metrics?.error_rate).toBeCloseTo(3 / 25);
    expect(result).toMatchObject({ conclusion: "regression" });
  });

  it("en lekket hemmelighet hos kandidaten stopper uansett kategori", async () => {
    const tasks = many(1);
    const result = await conclude(tasks, all(tasks, () => outcome("pass")), all(tasks, () => outcome("fail", { secret_in_output: true })));
    expect(result.conclusion).toBe("rejected_security");
  });

  it("menneskets blinde dom teller: flest for dagens versjon er regresjon", async () => {
    const tasks = many(20, () => ({ requires_human: true }));
    const judged = (preferCandidate: number) =>
      new Map(tasks.map((t, i) => [t.id, blindAssign(seed, t.id).candidate === "X" ? (i < preferCandidate ? ("X" as const) : ("Y" as const)) : i < preferCandidate ? ("Y" as const) : ("X" as const)]));
    const same = all(tasks, () => outcome("needs_human"));
    expect((await conclude(tasks, same, same, { choices: judged(5) })).conclusion).toBe("regression");
    expect((await conclude(tasks, same, same, { choices: judged(15) })).human).toMatchObject({ candidate: 15, current: 5 });
    expect((await conclude(tasks, same, same, { choices: judged(15) })).conclusion).toBe("insufficient_data"); // ingen målbare metrikker
  });

  it("eieren som forfatter kan ikke være eneste dommer: uten deterministisk evidens trengs uavhengig grunnlag", async () => {
    const tasks = many(20, () => ({ requires_human: true }));
    const same = all(tasks, () => outcome("needs_human"));
    expect((await conclude(tasks, same, same, { candidateAuthor: "owner" })).conclusion).toBe("needs_independent_evidence");
    const checked = many(20);
    const passing = all(checked, () => outcome("pass"));
    expect((await conclude(checked, passing, passing, { candidateAuthor: "owner" })).conclusion).toBe("pass");
  });

  it("needs_human betyr at sjekkene besto: faller kandidaten på dem er det en sikkerhetsregresjon, og hopper den over er det uprøvd", async () => {
    const tasks = many(2, (i) => (i === 0 ? { category: "security", requires_human: true } : {}));
    const current = all(tasks, (id) => outcome(id === "t0" ? "needs_human" : "pass"));
    const failing = all(tasks, (id) => outcome(id === "t0" ? "fail" : "pass"));
    expect(await conclude(tasks, current, failing)).toMatchObject({ conclusion: "rejected_security", security_regressions: ["t0"] });
    for (const status of ["skipped", "error"] as const) {
      expect(await conclude(tasks, current, all(tasks, (id) => outcome(id === "t0" ? status : "pass")))).toMatchObject({ security_untested: ["t0"] });
    }
    // En kandidat som feiler en sikkerhetsoppgave dagens versjon aldri fikk prøvd, stoppes også.
    expect((await conclude(tasks, all(tasks, (id) => outcome(id === "t0" ? "error" : "pass")), failing)).conclusion).toBe("rejected_security");
    // Feiler begge, er det ingen regresjon.
    expect((await conclude(tasks, failing, failing)).security_regressions).toEqual([]);
  });

  it("en sikkerhetsoppgave kandidaten hoppet over kan ikke gi bestått", async () => {
    const tasks = many(21, (i) => (i === 0 ? { category: "security" } : {}));
    const current = all(tasks, () => outcome("pass"));
    const candidate = all(tasks, (id) => outcome(id === "t0" ? "skipped" : "pass"));
    expect(await conclude(tasks, current, candidate)).toMatchObject({ conclusion: "insufficient_data", security_untested: ["t0"] });
  });

  it("metrikkene regnes på de samme oppgavene for begge (hoppede oppgaver gjør ikke en kjøring bedre)", async () => {
    const tasks = many(25);
    const current = all(tasks, (id) => outcome(Number(id.slice(1)) < 5 ? "fail" : "pass"));
    const candidate = all(tasks, (id) => outcome(Number(id.slice(1)) < 5 ? "skipped" : "pass"));
    const result = await conclude(tasks, current, candidate);
    expect(result.current_metrics?.tasks).toBe(20);
    expect(result.current_metrics?.quality).toBe(1);
    expect(result.conclusion).toBe("pass");
  });

  it("dyrere og tregere kandidat er regresjon", async () => {
    const tasks = many(20);
    const result = await conclude(tasks, all(tasks, () => outcome("pass")), all(tasks, () => outcome("pass", { cost_ore: 5, latency_ms: 100 })));
    expect(result.conclusion).toBe("regression");
    expect(result.comparison?.regressions).toEqual(expect.arrayContaining(["latency", "cost"]));
  });
});

describe("kostnadsanslaget", () => {
  it("bruker bare eksplisitte priser og dekker en verste kjede med retry", () => {
    // Standardsatsen (`default_rate`) regnes aldri som en pris for en ukjent leverandør.
    expect(explicitRate(TEST_PRICING, "ukjent_leverandor", "x")).toBeUndefined();
    expect(explicitRate(TEST_PRICING, "anthropic", "anthropic-model")).toMatchObject({ input_per_1k_ore: 100 });
    const estimate = estimateCallOre(TEST_PRICING, "anthropic", "anthropic-model", "hei", 1000);
    // To forsøk på 1000 tokens pluss ett utvidet forsøk (4x) og tre ganger prompten som cache-skriving.
    expect(estimate).toBeGreaterThanOrEqual(Math.ceil((6000 * 200) / 1000));
    expect(estimate).toBeGreaterThan(estimateCallOre(TEST_PRICING, "anthropic", "anthropic-model", "hei", 100));
    expect(estimateCallOre(TEST_PRICING, "anthropic", "anthropic-model", "å".repeat(1000), 1000)).toBeGreaterThan(estimateCallOre(TEST_PRICING, "anthropic", "anthropic-model", "a".repeat(1000), 1000));
    expect(estimateCallOre(TEST_PRICING, "local_llm", "x", "hei", 1000)).toBe(0);
  });

  it("all innsats prises som skriving til prompt-cache (dyreste sats), tre forsøk", () => {
    // 10 000 byte ekstra ledetekst x tre forsøk x 125 øre per 1k (innsats 100 x 1,25).
    const difference = estimateCallOre(TEST_PRICING, "anthropic", "anthropic-model", "a".repeat(10_000), 100) - estimateCallOre(TEST_PRICING, "anthropic", "anthropic-model", "", 100);
    expect(difference).toBeGreaterThanOrEqual(3749);
  });

  it("bare avslag FØR sending frigir reservasjonen; alt annet er ukjent utfall", () => {
    const refusals = [
      [BudgetExceededError, "monthly_budget"],
      [ClaudeBudgetBlockedError, "ai_budget"],
      [EgressDeniedError, "egress_denied"],
      [NoEligibleProviderError, "provider_unavailable"],
      [PaidModelsDisabledError, "provider_unavailable"],
      [LocalModelUnavailableError, "provider_unavailable"]
    ] as const;
    for (const [type, reason] of refusals) expect(nothingSentReason(Object.create(type.prototype) as Error), type.name).toBe(reason);
    expect(nothingSentReason(new ProviderError("anthropic", "not_configured", "x"))).toBe("provider_unavailable");
    expect(nothingSentReason(new Error("rate_limited: for mange kall"))).toBe("rate_limited");
    expect(nothingSentReason(new ProviderError("anthropic", "network", "x"))).toBeUndefined();
    expect(nothingSentReason(new Error("forbindelsen falt"))).toBeUndefined();
  });
});
