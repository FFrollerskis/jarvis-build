import { describe, expect, it } from "vitest";
import {
  EXTENDED_SLOS, EXTENDED_SLO_CATALOG, EXTENDED_THRESHOLDS as X, ExecutiveService, OUTCOME_COST_NOTE_PREFIX, SLO_CATALOG, SLO_NOT_MEASURED, composeSloReport, computeDataQuality, detectEvalDrift,
  detectOutcomeCostDrift, evaluateSlo, extendedNotMeasured, mergeDrift, pickIntegrationWindow, pickWorkerWindow, shapeSloReportForCloud,
  type DataQualityCounts, type DriftReport, type EvalSuiteWindows, type OutcomeCostSpaceWindows, type SeriesWindow, type SloDefinition, type SloResult, type SloStatus, type ValueRuntimeFacts
} from "../src/index.ts";
import type { ToolGateway } from "@jarvis/tool-gateway";

/** WP-EV2 (rene regler): nye tjenestemål, baselines og «ikke målt». Ukjent er aldri OK, og brukerkorrigeringer er aldri null. */
const FROM = new Date("2026-12-20T00:00:00.000Z");
const TO = new Date("2026-12-20T12:00:00.000Z");
const NOW = TO.toISOString();
const def = (id: string): SloDefinition => EXTENDED_SLOS.find((d) => d.id === id)!;
const window = (over: Partial<SeriesWindow> = {}): SeriesWindow => ({ from: FROM.toISOString(), to: NOW, count: 0, ok: 0, p50_ms: null, p95_ms: null, ttft_p95_ms: null, cost_ore: 0, ...over });

describe("de nye tjenestemålene", () => {
  it("er tre nye mål i tillegg til de seks grunnmålene, med egne min-utvalg", () => {
    expect(EXTENDED_SLOS.map((d) => d.id)).toEqual(["worker_availability", "integration_success", "memory_extract_success"]);
    expect(EXTENDED_SLO_CATALOG.map((d) => d.id)).toEqual([...SLO_CATALOG.map((d) => d.id), ...EXTENDED_SLOS.map((d) => d.id)]);
  });

  it.each(["worker_availability", "integration_success", "memory_extract_success"])("%s er UNKNOWN uten data (aldri OK)", (id) => {
    const r = evaluateSlo(def(id), window(), NOW);
    expect(r.status).toBe("UNKNOWN");
    expect(r.value).toBeNull();
  });

  it.each([
    ["worker_availability", 288, 273, "BREACH"],
    ["worker_availability", 288, 274, "OK"],
    ["integration_success", 10, 8, "BREACH"],
    ["integration_success", 10, 9, "OK"],
    ["memory_extract_success", 20, 17, "BREACH"],
    ["memory_extract_success", 20, 18, "OK"]
  ])("%s med %i målinger og %i vellykkede gir %s", (id, count, ok, status) => {
    expect(evaluateSlo(def(id), window({ count, ok }), NOW).status).toBe(status);
  });

  it("et innfridd mål blir UKJENT når uavklarte utfall kunne snudd det, mens et brutt mål forblir brutt", () => {
    expect(evaluateSlo(def("integration_success"), window({ count: 5, ok: 5, uncertain: 5, subject: "test_alpha" }), NOW)).toMatchObject({ status: "UNKNOWN", subject: "test_alpha" });
    expect(evaluateSlo(def("integration_success"), window({ count: 20, ok: 20, uncertain: 1 }), NOW).status).toBe("OK");
    expect(evaluateSlo(def("integration_success"), window({ count: 10, ok: 5, uncertain: 5 }), NOW).status).toBe("BREACH");
  });

  it("et innfridd mål blir UKJENT når en forventet del ikke kunne måles, og brudd vises fortsatt", () => {
    const unmeasured = "rollen(e) worker har ingen måling";
    const ok = evaluateSlo(def("worker_availability"), window({ count: 288, ok: 288, subject: "api", unmeasured }), NOW);
    expect(ok.status).toBe("UNKNOWN");
    expect(ok.detail).toContain("worker");
    expect(evaluateSlo(def("worker_availability"), window({ count: 288, ok: 100, unmeasured }), NOW).status).toBe("BREACH");
    expect(evaluateSlo(def("worker_availability"), window({ count: 0, ok: 0, unmeasured }), NOW).detail).toContain("worker");
  });

  it("subjektet navngis i teksten", () => {
    expect(evaluateSlo(def("integration_success"), window({ count: 10, ok: 2, subject: "test_beta" }), NOW).detail).toMatch(/^test_beta: /);
  });
});

describe("svakeste verktøy", () => {
  const row = (tool_id: string, ok: number, failed: number, uncertain = 0) => ({ tool_id, ok, failed, uncertain });

  it("velger det verste verktøyet MED nok kall (et verre verktøy med for få kall teller ikke)", () => {
    const w = pickIntegrationWindow([row("test_alpha", 9, 1), row("test_beta", 3, 3), row("test_gamma", 0, X.integration_min_calls - 1)], FROM, TO);
    expect(w).toMatchObject({ subject: "test_beta", count: 6, ok: 3, uncertain: 0 });
  });

  it("uavklarte utfall kan gjøre et verktøy til det svakeste, men et målt brudd går foran", () => {
    expect(pickIntegrationWindow([row("test_alpha", 20, 0), row("test_beta", 5, 0, 5)], FROM, TO)).toMatchObject({ subject: "test_beta", count: 5, uncertain: 5 });
    expect(pickIntegrationWindow([row("test_alpha", 4, 2), row("test_beta", 1, 0, 9)], FROM, TO)).toMatchObject({ subject: "test_alpha" });
  });

  it("uten noe verktøy med nok kall er utfallet UKJENT og uten subjekt", () => {
    const w = pickIntegrationWindow([row("test_alpha", 2, 0), row("test_beta", 1, 1)], FROM, TO);
    expect(w.subject).toBeUndefined();
    expect(evaluateSlo(def("integration_success"), w, NOW).status).toBe("UNKNOWN");
    expect(pickIntegrationWindow([], FROM, TO)).toMatchObject({ count: 0, ok: 0 });
  });

  it("er deterministisk uansett rekkefølge i radene", () => {
    const rows = [row("test_beta", 9, 1), row("test_alpha", 9, 1)];
    expect(pickIntegrationWindow(rows, FROM, TO).subject).toBe("test_alpha");
    expect(pickIntegrationWindow([...rows].reverse(), FROM, TO).subject).toBe("test_alpha");
  });

  it("nøyaktig på målet med uavklarte er innfridd; en til gjør det UKJENT", () => {
    const at = (uncertain: number) => evaluateSlo(def("integration_success"), window({ count: 9, ok: 9, uncertain }), NOW).status;
    expect([at(1), at(2)]).toEqual(["OK", "UNKNOWN"]);
  });

  it("et verktøy med nok kall bare på grunn av uavklarte utfall gjemmes ikke bak et friskt verktøy", () => {
    const w = pickIntegrationWindow([row("test_alpha", 2, 0, 8), row("test_beta", 20, 0)], FROM, TO);
    expect(w).toMatchObject({ subject: "test_alpha", count: 2, ok: 2, uncertain: 8 });
    const r = evaluateSlo(def("integration_success"), w, NOW);
    expect(r.status).toBe("UNKNOWN");
    expect(r.detail).toContain("8 kall har uavklart utfall");
  });

  it("et verktøy med to eller flere mislykkede kall, men for få til å vurderes, gjør et ellers innfridd mål UKJENT (ikke ett enkelt)", () => {
    const rest = row("test_alpha", 20, 0);
    const judge = (...rows: ReturnType<typeof row>[]) => evaluateSlo(def("integration_success"), pickIntegrationWindow(rows, FROM, TO), NOW);
    const hidden = judge(rest, row("test_beta", 0, 2));
    expect(hidden.status).toBe("UNKNOWN");
    expect(hidden.detail).toContain("1 verktøy har flere mislykkede eller uavklarte kall, men for få kall til å vurderes");
    expect(judge(rest, row("test_beta", 1, 1, 1)).status).toBe("UNKNOWN");
    expect(judge(rest, row("test_beta", 0, 1)).status).toBe("OK");
    expect(judge(row("test_alpha", 4, 6), row("test_beta", 0, 2)).status).toBe("BREACH");
    // Et verktøy med mange nok kall vurderes på andelen; to feil av 102 er ikke «for få kall».
    expect(judge(row("test_alpha", 100, 2)).status).toBe("OK");
    // Er alle verktøyene for små til å vurderes, sies det svake likevel.
    const small = judge(row("test_beta", 1, 2));
    expect(small.status).toBe("UNKNOWN");
    expect(small.detail).toContain("1 verktøy har flere mislykkede eller uavklarte kall, men for få kall til å vurderes");
  });
});

describe("worker-tilgjengelighet", () => {
  const role = (name: string, ok: number, total: number) => ({ role: name, percent: total > 0 ? Math.round((ok / total) * 1000) / 10 : null, ok_buckets: ok, total_buckets: total });

  it("velger laveste rolle", () => {
    expect(pickWorkerWindow([role("api", 288, 288), role("worker", 248, 288)], ["api", "worker"], FROM, TO)).toMatchObject({ subject: "worker", count: 288, ok: 248 });
  });

  it("en forventet rolle uten måling (eller med under en time) markeres, så et ellers innfridd mål blir UKJENT", () => {
    const missing = pickWorkerWindow([role("api", 288, 288)], ["api", "worker"], FROM, TO);
    expect(missing.unmeasured).toContain("worker");
    expect(evaluateSlo(def("worker_availability"), missing, NOW).status).toBe("UNKNOWN");
    const short = pickWorkerWindow([role("api", 288, 288), role("worker", 3, 3)], ["api", "worker"], FROM, TO);
    expect(short.unmeasured).toContain("worker");
  });

  it("uten målinger er det UKJENT, og roller utenfor de forventede teller ikke", () => {
    expect(evaluateSlo(def("worker_availability"), pickWorkerWindow([], ["api", "worker"], FROM, TO), NOW).status).toBe("UNKNOWN");
    const extra = pickWorkerWindow([role("api", 288, 288), role("worker", 288, 288), role("vision", 1, 288)], ["api", "worker"], FROM, TO);
    expect(extra.subject).not.toBe("vision");
    expect(evaluateSlo(def("worker_availability"), extra, NOW).status).toBe("OK");
  });
});

const evalWindow = (scored: number, mean: number) => ({ scored, score_sum: scored * mean, needs_human: 0, errors: 0 });
const suite = (baseline: [number, number], recent: [number, number], suite_id = "chat-basics", space = "business"): EvalSuiteWindows =>
  ({ space, suite_id, baseline: evalWindow(...baseline), recent: evalWindow(...recent) });

describe("eval-score som baseline", () => {
  it("krever nok scorede svar i begge vinduer", () => {
    expect(detectEvalDrift([])).toMatchObject({ series: "eval:score", sufficient: false, findings: [] });
    expect(detectEvalDrift([suite([X.eval_min_baseline_scored - 1, 0.9], [50, 0.1])]).sufficient).toBe(false);
    expect(detectEvalDrift([suite([50, 0.9], [X.eval_min_recent_scored - 1, 0.1])]).sufficient).toBe(false);
  });

  it("melder et fall på minst terskelen, ikke mindre", () => {
    const r = detectEvalDrift([suite([25, 0.9], [12, 0.6])]);
    expect(r.sufficient).toBe(true);
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]).toMatchObject({ series: "eval:score", metric: "eval_score", subject: "chat-basics", baseline_samples: 25, recent_samples: 12 });
    expect(r.findings[0]?.detail).toContain("chat-basics");
    expect(r.findings[0]?.cloud_detail).not.toContain("chat-basics");
    expect(detectEvalDrift([suite([25, 0.9], [12, 0.85])]).findings).toEqual([]);
    expect(detectEvalDrift([suite([25, 0.9], [12, 0.8])]).findings).toHaveLength(1);
  });

  it("teller grunnlag med svar men for få til å vurderes: de står aldri som stabile bare fordi et annet grunnlag kunne vurderes", () => {
    const r = detectEvalDrift([suite([25, 0.9], [12, 0.9]), suite([3, 0.9], [3, 0.1], "tiny"), suite([0, 0], [20, 0], "ny-modell")]);
    expect(r).toMatchObject({ sufficient: true, skipped: 2, findings: [] });
  });
});

const cost = (outcomes: number, mean: number, over: Partial<{ without_cost: number; truncated: boolean }> = {}) => ({ outcomes, cost_ore: outcomes * mean, without_cost: 0, truncated: false, ...over });
const space = (baseline: ReturnType<typeof cost>, recent: ReturnType<typeof cost>, name = "business"): OutcomeCostSpaceWindows => ({ space: name, baseline, recent });

describe("kost per vellykket utfall som baseline", () => {
  it("krever nok utfall i begge vinduer og en kostnad over null", () => {
    expect(detectOutcomeCostDrift([])).toMatchObject({ series: "outcome:cost", sufficient: false });
    expect(detectOutcomeCostDrift([space(cost(X.cost_min_baseline_outcomes - 1, 1000), cost(20, 9000))]).sufficient).toBe(false);
    expect(detectOutcomeCostDrift([space(cost(20, 1000), cost(X.cost_min_recent_outcomes - 1, 9000))]).sufficient).toBe(false);
    // En økning fra null kan ikke vurderes relativt: UKJENT, ikke «stabil». Null til null er uendret.
    expect(detectOutcomeCostDrift([space(cost(20, 0), cost(20, 5000))])).toMatchObject({ sufficient: false, findings: [] });
    expect(detectOutcomeCostDrift([space(cost(20, 0), cost(20, 0))])).toMatchObject({ sufficient: true, findings: [] });
  });

  it("melder økning på minst 50 % OG minste absolutte endring", () => {
    const r = detectOutcomeCostDrift([space(cost(12, 1000), cost(6, 3000))]);
    expect(r.findings).toEqual([expect.objectContaining({ metric: "cost_per_outcome_ore", baseline: 1000, recent: 3000, change: 2, subject: "business" })]);
    expect(detectOutcomeCostDrift([space(cost(12, 100), cost(6, 100 + X.cost_min_delta_ore - 1))]).findings).toEqual([]);
    expect(detectOutcomeCostDrift([space(cost(12, 1000), cost(6, 1400))]).findings).toEqual([]);
  });

  it("et avkortet utvalg vurderes ikke (ukjent, ikke stabilt)", () => {
    const r = detectOutcomeCostDrift([space(cost(20, 1000, { truncated: true }), cost(20, 9000))]);
    expect(r).toMatchObject({ sufficient: false, findings: [] });
  });

  it("teller rom med utfall men for lite grunnlag (eller uten positiv basis), aldri rom uten utfall", () => {
    const r = detectOutcomeCostDrift([space(cost(12, 1000), cost(6, 1000)), space(cost(1, 100), cost(0, 0), "home"), space(cost(0, 0), cost(0, 0), "shared"), space(cost(20, 0), cost(20, 5000), "personal")]);
    expect(r).toMatchObject({ sufficient: true, skipped: 2, findings: [] });
  });
});

describe("samlet forverring", () => {
  const base: DriftReport = { findings: [], insufficient: ["tools"], baseline_window: { from: "a", to: "b" }, recent_window: { from: "b", to: "c" } };

  it("slår sammen seriene deterministisk og teller dem", () => {
    const merged = mergeDrift(base, [detectOutcomeCostDrift([space(cost(12, 1000), cost(6, 3000))]), detectEvalDrift([])]);
    expect(merged.series_total).toBe(7);
    expect(merged.insufficient).toEqual(["eval:score", "tools", "user:corrections"]);
    expect(merged.findings.map((f) => f.metric)).toEqual(["cost_per_outcome_ore"]);
  });
});

describe("hva som ikke er målt", () => {
  const coverage = { outcomes: "on", outcomes_with_cost: 5, outcomes_without_cost: 0, outcomes_truncated: false, outcomes_skipped: 0, evals: "on", eval_needs_human: 0, eval_errors: 0, eval_skipped: 0 } as const;

  it("sier at korrigeringsraten er UKJENT (aldri 0), og at tale/mobil/Core ikke måles", () => {
    const lines = extendedNotMeasured(coverage);
    const correction = lines.find((l) => l.startsWith("Brukerkorrigeringsrate"));
    expect(correction).toContain("UKJENT");
    expect(correction).toContain("betyr ikke null korrigeringer");
    expect(lines.join(" ")).toMatch(/Voice/);
    expect(lines.join(" ")).toMatch(/Mobil\/Watch/);
    expect(lines.join(" ")).toMatch(/Core-latens/);
    expect(lines.join(" ")).toContain("jobs_success");
    expect(lines).toContain("Integrasjoner: bare skrivehandlinger (klasse B-D) journalføres, så lesekall (klasse A) er ikke målt; sendinger via Jarvis' egne verktøy (comms, telefoni) er heller ikke med");
    expect(lines.join(" ")).not.toContain("venter på EV-4");
    expect(lines.some((l) => l.startsWith(OUTCOME_COST_NOTE_PREFIX))).toBe(false);
  });

  it("forteller ærlig om utfallslageret, manglende kostnadsføring og utelatte eval-svar", () => {
    expect(extendedNotMeasured({ ...coverage, outcomes: "off" }).join(" ")).toContain("JARVIS_EV_OUTCOME_LEDGER");
    expect(extendedNotMeasured({ ...coverage, outcomes: "failed" }).join(" ")).toContain("kunne ikke leses");
    expect(extendedNotMeasured({ ...coverage, outcomes_without_cost: 3 }).join(" ")).toContain("3 vellykkede utfall uten kostnadsføring");
    expect(extendedNotMeasured({ ...coverage, outcomes_truncated: true }).join(" ")).toContain("avkortet");
    expect(extendedNotMeasured({ ...coverage, eval_needs_human: 2, eval_errors: 1 }).join(" ")).toContain("2 merket for manuell vurdering (eierens vurdering leses ikke) og 1 feil");
    expect(extendedNotMeasured({ ...coverage, evals: "failed" }).join(" ")).toContain("Eval-score: kunne ikke leses");
  });

  it("sier ærlig at kost per utfall ikke kan vurderes når ingen utfall har kostnadsføring (med kostprefikset, så skyen får den ikke)", () => {
    const line = `${OUTCOME_COST_NOTE_PREFIX} kan ikke vurderes ennå: ingen vellykkede utfall har kostnadsføring, og dagens produsent fører utfallssveipets task_id i stedet for arbeidsoppgavens`;
    expect(extendedNotMeasured({ ...coverage, outcomes_with_cost: 0 })).toContain(line);
    expect(extendedNotMeasured({ ...coverage, outcomes_with_cost: 1 })).not.toContain(line);
    expect(extendedNotMeasured({ ...coverage, outcomes: "off", outcomes_with_cost: 0 })).not.toContain(line);
  });

  it("sier hvor mange grunnlag som ikke kunne vurderes; kostlinjen har kostprefikset, så skyen får den ikke", () => {
    const lines = extendedNotMeasured({ ...coverage, eval_skipped: 3, outcomes_skipped: 2 });
    expect(lines).toContain("Eval-score: 3 sammenlikningsgrunnlag (suite og modell) har for få svar til å vurdere forverring");
    expect(lines).toContain(`${OUTCOME_COST_NOTE_PREFIX} 2 minnerom har for lite grunnlag til å vurdere forverring`);
    expect(extendedNotMeasured(coverage).join(" ")).not.toContain("har for");
  });
});

describe("rapporten og skyen", () => {
  const slos: SloResult[] = [{ id: "integration_success", label: "Integrasjoner", status: "BREACH", value: 0.1, target: 0.9, metric: "success_rate", samples: 10, window_hours: 168, source: "tool_executions (per verktøy)", observed_at: NOW, detail: "finance_stripe: 10 % (…)", subject: "finance_stripe", cloud_view: { status: "OK", value: 1, samples: 10, detail: "test_alpha: 100 % (…)", subject: "test_alpha" } }];
  const drift: DriftReport = {
    findings: [
      { series: "model:CHAT", metric: "cost_per_call_ore", baseline: 1, recent: 2, change: 1, baseline_samples: 40, recent_samples: 20, source: "s", detail: "Kostnad per kall økte fra 1 til 2 øre." },
      { series: "outcome:cost", metric: "cost_per_outcome_ore", baseline: 1000, recent: 3000, change: 2, baseline_samples: 12, recent_samples: 6, source: "s", detail: "Kostnad per vellykket utfall (business) økte fra 1000 til 3000 øre.", subject: "business" },
      { series: "eval:score", metric: "eval_score", baseline: 0.9, recent: 0.6, change: 0.3, baseline_samples: 25, recent_samples: 12, source: "s", detail: "Eval-suite chat-basics: score falt.", subject: "chat-basics", cloud_detail: "En eval-suite: eval-score falt." }
    ],
    insufficient: ["user:corrections"], baseline_window: { from: "a", to: "b" }, recent_window: { from: "b", to: "c" }, series_total: 7
  };
  const not_measured = ["Voice: ikke målt", `${OUTCOME_COST_NOTE_PREFIX} 3 vellykkede utfall uten kostnadsføring er holdt utenfor`];

  it("composeSloReport tar imot egen «ikke målt»-liste; standarden er uendret", () => {
    expect(composeSloReport({ as_of: NOW, slos, drift: null, data_quality: null }).not_measured).toEqual([...SLO_NOT_MEASURED]);
    const own = composeSloReport({ as_of: NOW, slos, drift, data_quality: null, not_measured });
    expect(own.not_measured).toEqual(not_measured);
    expect(own.summary_no).toContain("siste periode mot forrige");
    expect(Object.keys(own)).toEqual(["as_of", "slos", "drift", "data_quality", "not_measured", "summary_no"]);
  });

  it("skyen får ingen kostfunn, ingen finansverktøy, ingen suite-navn og ingen kostlinjer", () => {
    const cloud = shapeSloReportForCloud(composeSloReport({ as_of: NOW, slos, drift, data_quality: null, not_measured }));
    const text = JSON.stringify(cloud);
    expect(text).not.toMatch(/finance_stripe|chat-basics|3000|øre|cost_per|cloud_view|cloud_detail/);
    expect(cloud.finance_withheld).toBe(true);
    expect(cloud.drift?.findings.map((f) => f.metric)).toEqual(["eval_score"]);
    expect(cloud.slos[0]).toMatchObject({ status: "OK", value: 1, subject: "test_alpha" });
    expect(cloud.not_measured).toEqual(["Voice: ikke målt"]);
  });

  it("når bare finansverktøy har nok data, har sky-visningen ingen subjekt: finansnavnet og hendelsesteksten tas ut", () => {
    const only: SloResult[] = [{ ...slos[0]!, evidence_detail: "finansverktøy: 10 % (…)", cloud_view: { status: "UNKNOWN", value: null, samples: 0, detail: "For få målinger" } }];
    const cloud = shapeSloReportForCloud(composeSloReport({ as_of: NOW, slos: only, drift: null, data_quality: null }));
    expect(cloud.slos[0]).toMatchObject({ status: "UNKNOWN", detail: "For få målinger" });
    expect(cloud.slos[0]).not.toHaveProperty("subject");
    expect(cloud.slos[0]).not.toHaveProperty("evidence_detail");
    expect(JSON.stringify(cloud)).not.toMatch(/finance_stripe|finansverktøy/);
  });

  it("AV-rapporten (uten de nye feltene) formes nøyaktig som før", () => {
    const bare: SloResult = { ...slos[0]! };
    delete bare.cloud_view;
    delete bare.subject;
    const plain = composeSloReport({ as_of: NOW, slos: [bare], drift: null, data_quality: null });
    expect(JSON.stringify(shapeSloReportForCloud(plain).slos)).toBe(JSON.stringify(plain.slos));
  });
});

describe("datakvalitet med korrupte data og foreldede integrasjoner", () => {
  const counts: DataQualityCounts = { contradictory: async () => 0, duplicate: async () => 0, expiredButActive: async () => 0, staleQuarantine: async () => 0 };

  it("uten de nye tellingene er «korrupte data» fortsatt ikke målt (uendret)", async () => {
    const r = await computeDataQuality(counts, TO);
    expect(r.checks.at(-1)).toMatchObject({ kind: "corrupted", count: null });
  });

  it("med tellingene måles begge, og ingen synk-tilstand er UKJENT, aldri 0", async () => {
    const r = await computeDataQuality({ ...counts, corrupted: async () => 3, staleIntegration: async () => 2 }, TO);
    expect(r.checks.map((c) => c.kind)).toEqual(["contradictory", "duplicate", "expired_but_active", "stale_quarantine", "corrupted", "stale_integration"]);
    expect(r.checks.slice(-2).map((c) => c.count)).toEqual([3, 2]);
    const none = await computeDataQuality({ ...counts, corrupted: async () => 0, staleIntegration: async () => null }, TO);
    expect(none.checks.at(-1)).toMatchObject({ count: null, deferred: expect.stringContaining("ingen synk-tilstand") });
    const failed = await computeDataQuality({ ...counts, corrupted: async () => { throw new Error("x"); }, staleIntegration: async () => { throw new Error("y"); } }, TO);
    expect(failed.checks.slice(-2).map((c) => c.count)).toEqual([null, null]);
  });
});

describe("change freeze (V3-beredskap) og de utvidede målene", () => {
  const gateway = { list: () => [], hasSecret: async () => false, health: new Map() } as unknown as ToolGateway;
  const facts: ValueRuntimeFacts = {
    v1_delivery_configured: true, v2_push: { enabled: false, channel_configured: true, max_per_day: 3, quiet_hours: "22-07" }, v5_proposals_enabled: false,
    ev0: { constitution_verified: true, ledger_ok: true }, kill_switch_active: false, declared_gates: []
  };
  const result = (id: string, status: SloStatus): SloResult => ({ id, label: id, status, value: null, target: 1, metric: "success_rate", samples: 0, window_hours: 24, source: "t", observed_at: NOW, detail: "" });
  const freeze = async (slos: SloResult[]) => {
    const svc = new ExecutiveService(gateway, {
      value: { source: { measure: async () => ({ windows: { d7: { from: NOW, to: NOW }, d30: { from: NOW, to: NOW } }, measurements: [{ id: "ops.incidents_open_now", state: "measured" as const, now: 0 }] }) }, facts: () => facts },
      slo: { report: async () => composeSloReport({ as_of: NOW, slos, drift: null, data_quality: null }) }
    });
    return (await svc.getValueReport("tenant-A")).builder_loop.requirements.find((q) => q.id === "change_freeze_off")?.met;
  };

  it("kun utvidede mål med data er ikke observerbarhet (frys), et grunnmål er", async () => {
    expect(await freeze([result("chat_success", "UNKNOWN"), result("worker_availability", "OK"), result("integration_success", "OK")])).toBe(false);
    expect(await freeze([result("chat_success", "OK"), result("worker_availability", "UNKNOWN")])).toBe(true);
  });

  it("et brudd på et utvidet mål teller som brudd (strengere, aldri løsere)", async () => {
    expect(await freeze([result("chat_success", "OK"), result("memory_extract_success", "BREACH")])).toBe(false);
  });

  it("en lesing som feilet (`read_failed`) fryser sveipet også når et grunnmål er målt: samme regel som utgivelsesporten", async () => {
    const failed = (id: string): SloResult => ({ ...result(id, "UNKNOWN"), read_failed: true });
    for (const id of ["worker_availability", "integration_success", "memory_extract_success", "jobs_success"]) {
      expect(await freeze([result("chat_success", "OK"), failed(id)]), id).toBe(false);
    }
  });

  it("uten feltet `read_failed` (grunnrapporten, flagg AV) er svaret som før: et målt grunnmål er nok", async () => {
    expect(await freeze([result("chat_success", "OK"), result("jobs_success", "UNKNOWN")])).toBe(true);
    expect(await freeze([result("chat_success", "UNKNOWN"), result("jobs_success", "UNKNOWN")])).toBe(false);
    expect(await freeze([result("chat_success", "OK"), result("jobs_success", "BREACH")])).toBe(false);
  });
});
