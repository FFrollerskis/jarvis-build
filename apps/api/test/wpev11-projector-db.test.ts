import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { OutcomeActionInput, OutcomeDecisionInput, OutcomeExperimentInput, OutcomeExperimentStatusUpdate, OutcomeObservationInput, OutcomeRecorderPort, OutcomeRejectReason, OutcomeWriteContext } from "@jarvis/contracts";
import { PgOutcomeLedgerReader } from "@jarvis/outcome-ledger";
import { OutcomeRecorder } from "@jarvis/outcome-ledger/writer";
import { MEASUREMENT_SOURCE_KIND, PROJECTOR_PERSON, PROJECTOR_SOURCE, projectTenant, readGrowthSources, type ProjectorDeps, type TenantProjectionSummary } from "../src/outcome-ledger-projector.ts";
import {
  addDays, addTenant, growthDigest, growthServices, ledgerOwnersOfSubjects, ledgerRowCounts, ledgerSpaces, ledgerText, ledgerTotalRows, ownerProvenance, readLedger, seedExperiment, startEv11Db,
  type GrowthServices, type H0Db, type LedgerRowCounts, type LedgerView, type Seeded
} from "./support/wpev11-db.ts";

/**
 * WP-EV11 punkt 9: DEN FØRSTE PRODUSENTEN mot EKTE Postgres (RLS: runtime-rollen, NOSUPERUSER/NOBYPASSRLS). Vekstradene lages med de EKTE tjenestene (`GrowthService`, `ExperimentRegistryService`) og føres inn i lageret av den EKTE skriveren.
 * Bevist: de fire avgjørelsene (vinner, ingen vinner, ikke avgjort, forlatt) gir de forventede radene og påstandene; en gjentakelse gir 0 nye rader; en avbrutt kjøring (feil før eller etter commit, ved hvert eneste skrivepunkt) gir ingen duplikater og
 * samme sluttilstand som en uavbrutt kjøring; tenant B havner aldri hos A (og et annet rom enn `business` leses aldri); kilden vurderes av lagerets EGEN vakt (tillit og påstand utledes, aldri oppgis); fritekst fra vekst-radene når aldri lageret;
 * vekst-tabellene røres aldri; uventede feil og avvisninger gir lukkede koder og stopper aldri de andre eksperimentene.
 */
let db: H0Db;
let services: GrowthServices;
let recorder: OutcomeRecorder;
let reader: PgOutcomeLedgerReader;
let deps: ProjectorDeps;
const OPTIONS = { retention_days: 365 } as const;
const ZERO: LedgerRowCounts = { experiments: 0, decisions: 0, actions: 0, observations: 0 };
let runSeq = 0;
const nextRun = (): { task_id: string; session_id: string } => {
  runSeq += 1;
  return { task_id: `sched:ev11-test:${runSeq}`, session_id: `sess-ev11-test-${runSeq}` };
};
let tenantSeq = 0;
const freshTenant = (label: string): Promise<string> => addTenant(db.adminPool, `tenant-ev11-${label}-${(tenantSeq += 1)}`);
const project = (tenant: string, options: { retention_days: number; limit?: number } = OPTIONS): Promise<TenantProjectionSummary> => projectTenant(deps, tenant, nextRun(), options);

function need<T>(value: T | undefined | null, what: string): T {
  if (value === undefined || value === null) throw new Error(`test_missing:${what}`);
  return value;
}
const experimentOf = (view: LedgerView, seeded: Seeded) => need(view.experiments.find((e) => e.idempotency_key === `grw-exp:${seeded.experiment_id}`), `experiment:${seeded.experiment_id}`);
const decisionOf = (view: LedgerView, seeded: Seeded, key: string) => need(view.decisions.find((d) => d.idempotency_key === `grw-dec:${seeded.experiment_id}:${key}`), `decision:${key}`);
const observationOf = (view: LedgerView, seeded: Seeded, key: string) => need(view.observations.find((o) => o.record.idempotency_key === `grw-obs:${need(seeded.outcome_id, "outcome")}:${key}`), `observation:${key}`);
const claimOf = (view: LedgerView, seeded: Seeded, key = "b"): string => `${observationOf(view, seeded, key).assessment.claim}/${observationOf(view, seeded, key).assessment.reason}`;
const iso = (day: string): number => Date.parse(`${day}T00:00:00Z`);

const CONTROL = { impressions: 2000, clicks: 100 } as const;
const STRONG = { impressions: 2000, clicks: 160 } as const;
const FLAT = { impressions: 2000, clicks: 104 } as const;

beforeAll(async () => {
  db = await startEv11Db("wpev11p");
  services = growthServices(db.appPool, db.adminPool);
  recorder = new OutcomeRecorder(db.appPool, { source: "growth_experiment_projector" });
  reader = new PgOutcomeLedgerReader(db.appPool);
  deps = { pool: db.appPool, recorder, reader };
}, 240_000);

afterAll(async () => {
  await db?.stop();
}, 120_000);

describe("A: ingenting å føre", () => {
  it("en tenant uten vekst-eksperimenter, og en tenant som ikke finnes, gir ingenting og skriver ingenting", async () => {
    const empty = await freshTenant("empty");
    const before = await ledgerTotalRows(db.adminPool);
    expect(await project(empty)).toMatchObject({ candidates: 0, capped: false, projected: 0, failed: 0, first_failure_code: null, skipped: {}, observations_unrepresentable: 0, rows_new: { experiments: 0, decisions: 0, observations: 0, status_advances: 0 } });
    expect(await project("tenant-ev11-finnes-ikke")).toMatchObject({ candidates: 0, projected: 0, failed: 0 });
    expect(await ledgerTotalRows(db.adminPool)).toBe(before);
  });

  it("et eksperiment uten avgjørelse (kun plan, varianter og tall) føres ikke: bare avgjorte utfall leses", async () => {
    const tenant = await freshTenant("undecided");
    await seedExperiment(services, tenant, { tag: "undecided", control: CONTROL, treatments: [{ key: "b", arm: STRONG }], decide: null });
    expect(await project(tenant)).toMatchObject({ candidates: 0, projected: 0 });
    expect(await ledgerRowCounts(db.adminPool, tenant)).toEqual(ZERO);
  });
});

describe("B: de fire avgjørelsene gir de forventede radene og påstandene", () => {
  let tenant = "";
  let win!: Seeded;
  let nowin!: Seeded;
  let inconclusive!: Seeded;
  let abandoned!: Seeded;
  let firstRun!: { task_id: string; session_id: string };
  let first!: TenantProjectionSummary;
  let growthBefore = "";
  let growthAfter = "";

  beforeAll(async () => {
    tenant = await freshTenant("four");
    win = await seedExperiment(services, tenant, { tag: "win", control: CONTROL, treatments: [{ key: "b", arm: STRONG }] });
    nowin = await seedExperiment(services, tenant, { tag: "nowin", control: CONTROL, treatments: [{ key: "b", arm: FLAT }] });
    inconclusive = await seedExperiment(services, tenant, { tag: "inconclusive", control: { impressions: 100, clicks: 5 }, treatments: [{ key: "b", arm: { impressions: 100, clicks: 9 } }] });
    abandoned = await seedExperiment(services, tenant, { tag: "abandoned", control: CONTROL, treatments: [{ key: "b", arm: { impressions: 2000, clicks: 130 } }], decide: { by: "owner", verdict: "abandoned" } });
    growthBefore = await growthDigest(db.adminPool, tenant);
    firstRun = nextRun();
    first = await projectTenant(deps, tenant, firstRun, OPTIONS);
    growthAfter = await growthDigest(db.adminPool, tenant);
  }, 180_000);

  it("kildedataene gir de tiltenkte verdiktene og statusene i vekst-registeret (testdataene driver ikke)", () => {
    expect([win.verdict, win.status]).toEqual(["winner", "concluded"]);
    expect([nowin.verdict, nowin.status]).toEqual(["no_winner", "concluded"]);
    expect([inconclusive.verdict, inconclusive.status]).toEqual(["inconclusive", "running"]);
    expect([abandoned.verdict, abandoned.status]).toEqual(["abandoned", "abandoned"]);
  });

  it("oppsummeringen: fire eksperimenter, fire beslutninger, fire observasjoner og tre statusflyttinger (ikke avgjort står på `running`), ingenting hoppet over eller feilet", () => {
    expect(first).toEqual({
      tenant_id: tenant, candidates: 4, capped: false, projected: 4, skipped: {}, observations_unrepresentable: 0, rows_new: { experiments: 4, decisions: 4, observations: 4, status_advances: 3 }, failed: 0, first_failure_code: null
    });
  });

  it("vinner: lukket eksperiment, designet er forhåndsregistrert, og vakten sier `improved` med kontrollert tillit", async () => {
    const view = await readLedger(reader, tenant);
    const experiment = experimentOf(view, win);
    expect(experiment).toMatchObject({
      status: "closed", domain: "ads", method: "ab_test", control_arm_key: "arm_control", treatment_arm_keys: ["arm_b"], primary_metric_key: "ctr", primary_metric_kind: "proportion", expected_direction: "increase", min_sample_per_arm: 1000, control_share_bp: 5000
    });
    expect(Date.parse(experiment.window_start)).toBe(iso(win.window_start));
    expect(Date.parse(experiment.window_end)).toBe(iso(addDays(win.window_start, 7)));
    expect(Date.parse(experiment.registered_at)).toBeLessThan(Date.parse(experiment.window_start));
    expect(decisionOf(view, win, "b")).toMatchObject({
      domain: "ads", decision_kind: "ad_variant_test", strategy_key: "creative", subject_kind: "experiment_variant", subject_id: win.variants["b"], risk_class: "B", expected_metric_key: "ctr", expected_direction: "increase", expected_window_days: 7, arm: "arm_b", experiment_id: experiment.id
    });
    const observation = observationOf(view, win, "b");
    expect(observation.record).toMatchObject({
      treatment: { n: 2000, value: 160 }, control: { n: 2000, value: 100 }, metric_key: "ctr", metric_kind: "proportion", method: "ab_test", source_trust: "deterministic", verifier_kind: "rule", outcome_state: "SUCCESS", data_quality: "ok", confounders: [],
      measurement_source_kind: MEASUREMENT_SOURCE_KIND, measurement_source_id: win.outcome_id, causal_confidence: "high", arm_key: "arm_b", experiment_id: experiment.id
    });
    expect(observation.assessment).toMatchObject({ claim: "improved", reason: "controlled_effect", causal_confidence: "high", controlled: true });
    expect(observation.assessment.effect?.diff).toBeCloseTo(0.03, 12);
    expect(observation.assessment.effect?.ci_low).toBeGreaterThan(0);
  });

  it("ingen vinner: lukket eksperiment, målingen er UNKNOWN (vekstens dom er en øvre grense, F-A2), og vakten sier `insufficient_evidence` med årsaken `outcome_unusable` (aldri `improved`, og heller ikke `no_detectable_change`: vekst sa at ingen vant, ikke at ingenting ble funnet)", async () => {
    const view = await readLedger(reader, tenant);
    expect(experimentOf(view, nowin).status).toBe("closed");
    const observation = observationOf(view, nowin, "b");
    expect(observation.record).toMatchObject({ treatment: { n: 2000, value: 104 }, control: { n: 2000, value: 100 }, outcome_state: "UNKNOWN", source_trust: "deterministic" });
    expect(observation.assessment).toMatchObject({ claim: "insufficient_evidence", reason: "outcome_unusable", controlled: false, effect: null });
  });

  it("kryss-sjekk mot vekst: intervallet vakten utleder i lageret for vinneren er vekstens EGET intervall (`diff_ci` i den lagrede evalueringen, rundet av vekst til 8 desimaler)", async () => {
    const view = await readLedger(reader, tenant);
    const stored = (await db.adminPool.query<{ evidence: { evaluation: { variants: Array<{ variant_key: string; vs_control: { diff_ci: [number, number] | null } | null }> } } }>("SELECT evidence FROM marketing_experiment_outcomes WHERE tenant_id = $1 AND outcome_id = $2", [tenant, need(win.outcome_id, "outcome")])).rows[0];
    const growthCi = need(need(stored?.evidence.evaluation.variants.find((v) => v.variant_key === "b"), "growth_variant").vs_control?.diff_ci, "diff_ci");
    const effect = need(observationOf(view, win, "b").assessment.effect, "effect");
    expect(Math.abs(effect.ci_low - growthCi[0])).toBeLessThan(5e-8);
    expect(Math.abs(effect.ci_high - growthCi[1])).toBeLessThan(5e-8);
    expect(effect.level).toBe(0.95);
  });

  it("ikke avgjort: eksperimentet står på `running`, tilstanden er UNKNOWN og påstanden er `insufficient_evidence` (aldri en påstand fra for lite utvalg)", async () => {
    const view = await readLedger(reader, tenant);
    expect(experimentOf(view, inconclusive).status).toBe("running");
    expect(experimentOf(view, inconclusive).min_sample_per_arm).toBe(1000);
    const observation = observationOf(view, inconclusive, "b");
    expect(observation.record).toMatchObject({ outcome_state: "UNKNOWN", treatment: { n: 100, value: 9 }, control: { n: 100, value: 5 }, causal_confidence: "low" });
    expect(observation.assessment).toMatchObject({ claim: "insufficient_evidence", reason: "outcome_unusable", controlled: false });
  });

  it("forlatt: eksperimentet er `aborted`, tilstanden ABORTED, eieren er avgjører (tillit `owner_confirmed`) og påstanden er `insufficient_evidence`", async () => {
    const view = await readLedger(reader, tenant);
    expect(experimentOf(view, abandoned).status).toBe("aborted");
    const observation = observationOf(view, abandoned, "b");
    expect(observation.record).toMatchObject({ outcome_state: "ABORTED", verifier_kind: "owner", source_trust: "owner_confirmed", causal_confidence: "low" });
    expect(observation.assessment).toMatchObject({ claim: "insufficient_evidence", reason: "outcome_unusable" });
  });

  it("tellingene (rapportens kilde) og de rå radene stemmer: 1 lukket vinner og 3 uten evidens (ingen vinner, ikke avgjort, forlatt)", async () => {
    const counts = await reader.counts({ tenant_id: tenant, memory_space_id: "business" });
    expect(counts).toMatchObject({
      experiments_by_status: { registered: 0, running: 1, closed: 2, aborted: 1 }, decisions: 4, actions: 0, observations: 4, truncated: false,
      claims_by_domain_method: [{ domain: "ads", method: "ab_test", claims: { improved: 1, worsened: 0, no_detectable_change: 0, observed_after: 0, insufficient_evidence: 3 } }]
    });
    expect(counts.last_registered_at).not.toBeNull();
    expect(await ledgerRowCounts(db.adminPool, tenant)).toEqual({ experiments: 4, decisions: 4, actions: 0, observations: 4 });
  });

  it("hver rad er merket: tenant, rom `business`, systemaktør, kilde, og oppgave-/økt-id fra kjøringen", async () => {
    const view = await readLedger(reader, tenant);
    const all = [...view.experiments, ...view.decisions, ...view.observations.map((o) => o.record)];
    expect(all).toHaveLength(12);
    for (const row of all) {
      expect(row).toMatchObject({ tenant_id: tenant, memory_space_id: "business", actor_person_id: PROJECTOR_PERSON, source: PROJECTOR_SOURCE, task_id: firstRun.task_id, session_id: firstRun.session_id });
      expect(row.content_digest).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("en gjentakelse gir 0 nye rader (og endrer ingen eksisterende: oppgave-id står på første kjøring)", async () => {
    const before = await ledgerRowCounts(db.adminPool, tenant);
    const viewBefore = await readLedger(reader, tenant);
    const again = await project(tenant);
    expect(again).toMatchObject({ candidates: 4, projected: 4, skipped: {}, failed: 0, rows_new: { experiments: 0, decisions: 0, observations: 0, status_advances: 0 } });
    expect(await ledgerRowCounts(db.adminPool, tenant)).toEqual(before);
    expect(await readLedger(reader, tenant)).toEqual(viewBefore);
    expect(experimentOf(viewBefore, win).task_id).toBe(firstRun.task_id);
  });

  it("ingen fritekst fra vekst-radene (navn, hypotese, etikett, begrunnelse) når lageret, og vekst-tabellene er uendret", async () => {
    const text = await ledgerText(db.adminPool, tenant);
    expect(text.length).toBeGreaterThan(1000);
    for (const marker of ["merke-win", "merke-nowin", "merke-inconclusive", "merke-abandoned", "Hypotese", "Begrunnelse", "Kontroll merke", "Eksperiment merke"]) expect(text, marker).not.toContain(marker);
    expect(growthAfter).toBe(growthBefore);
  });

  it("alle rader ligger i rommet `business` (de andre lærbare rommene er tomme)", async () => {
    expect(await ledgerSpaces(db.adminPool, tenant)).toEqual(["business"]);
    for (const space of ["personal", "project", "home", "shared"] as const) expect(await readLedger(reader, tenant, space)).toEqual({ experiments: [], decisions: [], actions: [], observations: [] });
  });
});

describe("C: tillit, forhåndsregistrering, metrikker og risikoklasse utledes av lagerets egen vakt", () => {
  let tenant = "";
  const s: Record<"own" | "man" | "drv" | "mix" | "pre" | "cvr" | "cpa" | "bud" | "multi", Seeded> = {} as never;
  let view!: LedgerView;
  let summary!: TenantProjectionSummary;

  beforeAll(async () => {
    tenant = await freshTenant("trust");
    const strong = { control: CONTROL, treatments: [{ key: "b", arm: STRONG }] } as const;
    s.own = await seedExperiment(services, tenant, { tag: "own", ...strong, decide: { by: "owner", verdict: "winner", winner: "b" } });
    s.man = await seedExperiment(services, tenant, { tag: "man", ...strong, source_type: "manual" });
    s.drv = await seedExperiment(services, tenant, { tag: "drv", ...strong, source_type: "derived_from_campaign" });
    // Blandede kilder: alle dagene fra en maskinkilde, men én ekstra manuell rad (med nuller) inne i vinduet. Verdiktet er uendret, men ikke ALLE rader er maskinkilder.
    const mix = await seedExperiment(services, tenant, { tag: "mix", ...strong, decide: null });
    await services.registry.recordObservation(tenant, "business", need(mix.variants["control"], "control"), { observed_on: addDays(mix.window_start, 3), impressions: 0, clicks: 0, source_type: "manual" }, ownerProvenance("mix2"));
    const mixOutcome = await services.registry.recordOutcome(tenant, "business", mix.experiment_id, { decided_by: "rule" }, ownerProvenance("mix3"));
    s.mix = { ...mix, outcome_id: mixOutcome.outcome.outcome_id, verdict: mixOutcome.outcome.verdict, status: mixOutcome.experiment.status };
    s.pre = await seedExperiment(services, tenant, { tag: "pre", ...strong, start_in_days: -1, registered_days_before_window: null });
    s.cvr = await seedExperiment(services, tenant, { tag: "cvr", metric: "cvr", control: { impressions: 2000, clicks: 1000, conversions: 100 }, treatments: [{ key: "b", arm: { impressions: 2000, clicks: 1000, conversions: 150 } }] });
    s.cpa = await seedExperiment(services, tenant, {
      tag: "cpa", metric: "cpa", control: { impressions: 2000, clicks: 100, conversions: 20, spend_ore: 100_000 }, treatments: [{ key: "b", arm: { impressions: 2000, clicks: 100, conversions: 60, spend_ore: 100_000 } }]
    });
    s.bud = await seedExperiment(services, tenant, { tag: "bud", control: CONTROL, treatments: [{ key: "b", arm: STRONG, kind: "budget" }] });
    s.multi = await seedExperiment(services, tenant, { tag: "multi", control: CONTROL, treatments: [{ key: "b", arm: STRONG }, { key: "c", arm: { impressions: 2000, clicks: 103 } }] });
    summary = await project(tenant);
    view = await readLedger(reader, tenant);
  }, 240_000);

  it("alle ni eksperimenter ble ført (ti beslutninger og ti observasjoner: den siste har to behandlingsarmer), og ingen feilet", () => {
    expect(summary).toMatchObject({ candidates: 9, projected: 9, skipped: {}, failed: 0, observations_unrepresentable: 0, rows_new: { experiments: 9, decisions: 10, observations: 10 } });
    for (const [name, seeded] of Object.entries(s)) expect(seeded.verdict, name).not.toBeNull();
  });

  it("eieren avgjorde (selv om tallene er maskinkilder): tillit `owner_confirmed`, aldri mer enn `observed_after`", () => {
    expect(s.own.verdict).toBe("winner");
    expect(observationOf(view, s.own, "b").record).toMatchObject({ source_trust: "owner_confirmed", verifier_kind: "owner", causal_confidence: "low" });
    expect(claimOf(view, s.own)).toBe("observed_after/source_not_deterministic");
  });

  it("regelen avgjorde, men tallene er manuelle: `owner_confirmed` og `observed_after`", () => {
    expect(s.man.verdict).toBe("winner");
    expect(observationOf(view, s.man, "b").record).toMatchObject({ source_trust: "owner_confirmed", verifier_kind: "rule" });
    expect(claimOf(view, s.man)).toBe("observed_after/source_not_deterministic");
  });

  it("regelen avgjorde og tallene er utledet av Jarvis' egne rader (`derived_from_campaign`): deterministisk og `improved`", () => {
    expect(observationOf(view, s.drv, "b").record).toMatchObject({ source_trust: "deterministic", verifier_kind: "rule" });
    expect(claimOf(view, s.drv)).toBe("improved/controlled_effect");
  });

  it("blandede kilder i vinduet (én manuell rad) teller som ikke-maskinkilde: `owner_confirmed` og `observed_after`", () => {
    expect(s.mix.verdict).toBe("winner");
    expect(observationOf(view, s.mix, "b").record.source_trust).toBe("owner_confirmed");
    expect(claimOf(view, s.mix)).toBe("observed_after/source_not_deterministic");
  });

  it("vinduet var allerede startet da planen ble satt: ikke forhåndsregistrert, aldri en kausal påstand (`observed_after`)", () => {
    expect(s.pre.verdict).toBe("winner");
    const experiment = experimentOf(view, s.pre);
    expect(Date.parse(experiment.registered_at)).toBeGreaterThan(Date.parse(experiment.window_start));
    expect(observationOf(view, s.pre, "b").record.source_trust).toBe("deterministic");
    expect(claimOf(view, s.pre)).toBe("observed_after/not_preregistered");
    expect(observationOf(view, s.pre, "b").record.causal_confidence).toBe("low");
  });

  it("konverteringsrate: andelen telles mot KLIKK (utvalget er klikk), og vakten sier `improved`", () => {
    expect(s.cvr.verdict).toBe("winner");
    const experiment = experimentOf(view, s.cvr);
    expect(experiment).toMatchObject({ primary_metric_key: "cvr", primary_metric_kind: "proportion", min_sample_per_arm: 1000 });
    expect(observationOf(view, s.cvr, "b").record).toMatchObject({ treatment: { n: 1000, value: 150 }, control: { n: 1000, value: 100 } });
    expect(claimOf(view, s.cvr)).toBe("improved/controlled_effect");
  });

  it("kost per konvertering er et forholdstall av summer: vakten støtter det ikke (`insufficient_evidence`), uansett hva kilden sa (vinneren er målt, SUCCESS: det er metrikken som stopper påstanden, ikke dommen)", () => {
    expect(s.cpa.verdict).toBe("winner");
    expect(observationOf(view, s.cpa, "b").record).toMatchObject({ metric_kind: "ratio_of_sums", method: "ab_test", outcome_state: "SUCCESS" });
    expect(claimOf(view, s.cpa)).toBe("insufficient_evidence/metric_unsupported");
  });

  it("budsjettvarianten gir risikoklasse C og strategien `budget`; en kreativ variant gir B", () => {
    expect(decisionOf(view, s.bud, "b")).toMatchObject({ risk_class: "C", strategy_key: "budget", subject_id: s.bud.variants["b"] });
    expect(decisionOf(view, s.drv, "b")).toMatchObject({ risk_class: "B", strategy_key: "creative" });
  });

  it("to behandlingsarmer: ett eksperiment, to beslutninger og to observasjoner; kun vinnerarmen er målt (SUCCESS, `improved`), den andre er UNKNOWN (F-A2) og gir `insufficient_evidence`; lik nominell kontrollandel", () => {
    expect(s.multi.verdict).toBe("winner");
    const experiment = experimentOf(view, s.multi);
    expect(experiment.treatment_arm_keys).toEqual(["arm_b", "arm_c"]);
    expect(experiment.control_share_bp).toBe(3333);
    expect(observationOf(view, s.multi, "b").record.outcome_state).toBe("SUCCESS");
    expect(observationOf(view, s.multi, "c").record.outcome_state).toBe("UNKNOWN");
    expect(claimOf(view, s.multi, "b")).toBe("improved/controlled_effect");
    expect(claimOf(view, s.multi, "c")).toBe("insufficient_evidence/outcome_unusable");
    expect(view.decisions.filter((d) => d.experiment_id === experiment.id)).toHaveLength(2);
  });

  it("tellingene summerer påstandene: 4 forbedret, 4 observert etter, 2 uten evidens (kostnad per konvertering og den ikke-vinnende armen; alle i `ads/ab_test`)", async () => {
    const counts = await reader.counts({ tenant_id: tenant, memory_space_id: "business" });
    expect(counts.claims_by_domain_method).toEqual([{ domain: "ads", method: "ab_test", claims: { improved: 4, worsened: 0, no_detectable_change: 0, observed_after: 4, insufficient_evidence: 2 } }]);
    expect(counts.experiments_by_status).toEqual({ registered: 0, running: 0, closed: 9, aborted: 0 });
  });

  it("strategihistorikken per (domene, beslutningsslag, strategi) er RÅDGIVENDE: tre kontrollerte forbedringer av `creative` gir signalet `review_candidate` (et signal til eieren), aldri en tillatelse", async () => {
    const record = await reader.trackRecord({ tenant_id: tenant, memory_space_id: "business" }, { domain: "ads", decision_kind: "ad_variant_test", strategy_key: "creative" });
    expect(record).toEqual({
      key: { domain: "ads", decision_kind: "ad_variant_test", strategy_key: "creative" }, observations: 9, controlled_improved: 3, negative_observed: 0, trust_signal: "review_candidate",
      claims: { improved: 3, worsened: 0, no_detectable_change: 0, observed_after: 4, insufficient_evidence: 2 }
    });
    expect(Object.values(record).filter((v) => typeof v === "boolean")).toEqual([]);
  });
});

describe("C2: vekstens dom er en øvre grense (F-A2): `no_winner` blir aldri `improved`, og bare vinnerarmen er målt", () => {
  let tenant = "";
  const s: Record<"bonf2" | "bonf4" | "mineff" | "conf99" | "runnerup" | "controlwon", Seeded> = {} as never;
  let view!: LedgerView;
  let summary!: TenantProjectionSummary;

  beforeAll(async () => {
    tenant = await freshTenant("upper");
    const control = { impressions: 1000, clicks: 100 } as const;
    // Vekstens EGET verdikt (tjenestene regner det): Bonferroni-justert nivå 0,025 (to behandlinger) og 0,0125 (fire), praktisk terskel 10 % mot et løft på 3 %, og plannivå 0,99. Tallene er valgt slik at vakten ALENE ville sagt `improved` (kryss-testen viser det).
    s.bonf2 = await seedExperiment(services, tenant, { tag: "bonf2", control, treatments: [{ key: "b", arm: { impressions: 1000, clicks: 131 } }, { key: "c", arm: { impressions: 1000, clicks: 131 } }] });
    s.bonf4 = await seedExperiment(services, tenant, { tag: "bonf4", control, treatments: ["b", "c", "d", "e"].map((key) => ({ key, arm: { impressions: 1000, clicks: 134 } })) });
    s.mineff = await seedExperiment(services, tenant, { tag: "mineff", control: { impressions: 200_000, clicks: 20_000 }, treatments: [{ key: "b", arm: { impressions: 200_000, clicks: 20_600 } }], min_effect_pct: 10 });
    s.conf99 = await seedExperiment(services, tenant, { tag: "conf99", control, treatments: [{ key: "b", arm: { impressions: 1000, clicks: 131 } }], confidence_level: 0.99 });
    // En ekte vinner (b) og en toer (c) som også er signifikant bedre enn kontrollen.
    s.runnerup = await seedExperiment(services, tenant, { tag: "runnerup", control, treatments: [{ key: "b", arm: { impressions: 1000, clicks: 160 } }, { key: "c", arm: { impressions: 1000, clicks: 150 } }] });
    // Eieren overstyrer og velger kontrollen som vinner (vekstregisteret tillater det): ingen behandlingsarm er vinneren.
    s.controlwon = await seedExperiment(services, tenant, { tag: "controlwon", control, treatments: [{ key: "b", arm: { impressions: 1000, clicks: 160 } }], decide: { by: "owner", verdict: "winner", winner: "control" } });
    summary = await project(tenant);
    view = await readLedger(reader, tenant);
  }, 240_000);

  const NOT_USABLE = "insufficient_evidence/outcome_unusable";

  it("kildedataene gir de tiltenkte verdiktene i vekst-registeret (testdataene driver ikke): `no_winner` for de fire designene, `winner` for resten", () => {
    expect([s.bonf2.verdict, s.bonf4.verdict, s.mineff.verdict, s.conf99.verdict]).toEqual(["no_winner", "no_winner", "no_winner", "no_winner"]);
    expect([s.runnerup.verdict, s.controlwon.verdict]).toEqual(["winner", "winner"]);
    expect(summary).toMatchObject({ candidates: 6, projected: 6, skipped: {}, failed: 0, rows_new: { experiments: 6, decisions: 11, observations: 11 } });
  });

  it("ingen arm i et `no_winner`-design er målt: tilstanden er UNKNOWN og påstanden er `insufficient_evidence/outcome_unusable` (Bonferroni med 2 og 4 behandlinger, praktisk terskel og plannivå)", () => {
    for (const [name, arms] of [["bonf2", ["b", "c"]], ["bonf4", ["b", "c", "d", "e"]], ["mineff", ["b"]], ["conf99", ["b"]]] as const) {
      for (const key of arms) {
        const seeded = s[name];
        expect(observationOf(view, seeded, key).record.outcome_state, `${name}/${key}`).toBe("UNKNOWN");
        expect(claimOf(view, seeded, key), `${name}/${key}`).toBe(NOT_USABLE);
        expect(observationOf(view, seeded, key).assessment.controlled, `${name}/${key}`).toBe(false);
      }
    }
  });

  it("en ekte `winner`: KUN vinnerarmen er målt (SUCCESS) og får `improved`; toeren, som også er signifikant, er UNKNOWN", () => {
    expect(observationOf(view, s.runnerup, "b").record.outcome_state).toBe("SUCCESS");
    expect(claimOf(view, s.runnerup, "b")).toBe("improved/controlled_effect");
    expect(observationOf(view, s.runnerup, "c").record.outcome_state).toBe("UNKNOWN");
    expect(claimOf(view, s.runnerup, "c")).toBe(NOT_USABLE);
  });

  it("eieren valgte kontrollen som vinner: ingen behandlingsarm er målt, så ingen påstand om en forbedring selv om tallene så slik ut", () => {
    expect(observationOf(view, s.controlwon, "b").record).toMatchObject({ outcome_state: "UNKNOWN", source_trust: "owner_confirmed", verifier_kind: "owner" });
    expect(claimOf(view, s.controlwon, "b")).toBe(NOT_USABLE);
  });

  it("tellingene: nøyaktig én `improved` i hele tenanten (vinneren); de ti andre armene er `insufficient_evidence`; ingen `no_detectable_change` og ingen `worsened` fra denne produsenten", async () => {
    const counts = await reader.counts({ tenant_id: tenant, memory_space_id: "business" });
    expect(counts.claims_by_domain_method).toEqual([{ domain: "ads", method: "ab_test", claims: { improved: 1, worsened: 0, no_detectable_change: 0, observed_after: 0, insufficient_evidence: 10 } }]);
    const record = await reader.trackRecord({ tenant_id: tenant, memory_space_id: "business" }, { domain: "ads", decision_kind: "ad_variant_test", strategy_key: "creative" });
    expect(record).toMatchObject({ observations: 11, controlled_improved: 1, negative_observed: 0, trust_signal: "hold" });
  });

  it("lesingen henter utfallets vinner-id fra utfallets egen kolonne: variant-id for vinneren, ellers ingen", async () => {
    const sources = await readGrowthSources(db.appPool, tenant, { retention_days: 365 });
    const winnerOf = (seeded: Seeded): string | null | undefined => sources.find((x) => x.experiment_id === seeded.experiment_id)?.outcome.winner_variant_id;
    expect(winnerOf(s.runnerup)).toBe(s.runnerup.variants["b"]);
    expect(winnerOf(s.controlwon)).toBe(s.controlwon.variants["control"]);
    for (const seeded of [s.bonf2, s.bonf4, s.mineff, s.conf99]) expect(winnerOf(seeded)).toBeNull();
  });
});

describe("D: avvik og kantfall (hvert i sin egen tenant)", () => {
  it("planen endres etter at designet ble ført: `design_changed` (lageret beholder det opprinnelig registrerte designet, ingenting føres på nytt)", async () => {
    const tenant = await freshTenant("design");
    const seeded = await seedExperiment(services, tenant, { tag: "dc", control: { impressions: 100, clicks: 5 }, treatments: [{ key: "b", arm: { impressions: 100, clicks: 9 } }] });
    expect(seeded.status).toBe("running");
    expect(await project(tenant)).toMatchObject({ projected: 1, skipped: {}, rows_new: { experiments: 1, decisions: 1, observations: 1 } });
    const before = await readLedger(reader, tenant);
    await services.registry.setPlan(tenant, "business", seeded.experiment_id, { primary_metric: "ctr", window_start: seeded.window_start, window_end: addDays(seeded.window_start, 6), min_impressions_per_variant: 500 }, ownerProvenance("dc2"));
    expect(await project(tenant)).toMatchObject({ candidates: 1, projected: 0, skipped: { design_changed: 1 }, failed: 0, rows_new: { experiments: 0, decisions: 0, observations: 0 } });
    expect(await readLedger(reader, tenant)).toEqual(before);
    expect(experimentOf(before, seeded).min_sample_per_arm).toBe(1000);
  });

  it("planens metrikk endres etter avgjørelsen: `evidence_mismatch` (kilden er ikke lenger det evalueringen gjaldt), ingenting føres", async () => {
    const tenant = await freshTenant("mismatch");
    const seeded = await seedExperiment(services, tenant, { tag: "mm", control: { impressions: 100, clicks: 5 }, treatments: [{ key: "b", arm: { impressions: 100, clicks: 9 } }] });
    await services.registry.setPlan(tenant, "business", seeded.experiment_id, { primary_metric: "cvr", window_start: seeded.window_start, window_end: addDays(seeded.window_start, 6) }, ownerProvenance("mm2"));
    expect(await project(tenant)).toMatchObject({ candidates: 1, projected: 0, skipped: { evidence_mismatch: 1 }, failed: 0 });
    expect(await ledgerRowCounts(db.adminPool, tenant)).toEqual(ZERO);
  });

  it("en uleselig evaluering (ødelagt evidens) hoppes over med lukket kode, uten feil og uten rader", async () => {
    const tenant = await freshTenant("evidence");
    const seeded = await seedExperiment(services, tenant, { tag: "ev", control: CONTROL, treatments: [{ key: "b", arm: STRONG }] });
    await db.adminPool.query(`UPDATE marketing_experiment_outcomes SET evidence = '{"evaluation": {"metric": "ctr"}}'::jsonb WHERE tenant_id = $1 AND experiment_id = $2`, [tenant, seeded.experiment_id]);
    expect(await project(tenant)).toMatchObject({ candidates: 1, projected: 0, skipped: { evidence_unreadable: 1 }, failed: 0 });
    expect(await ledgerRowCounts(db.adminPool, tenant)).toEqual(ZERO);
  });

  it("klikk over visninger er en kildefeil: beslutningen føres, men observasjonen føres ikke (telles som uten representasjon)", async () => {
    const tenant = await freshTenant("unrepresentable");
    const seeded = await seedExperiment(services, tenant, { tag: "ur", control: CONTROL, treatments: [{ key: "b", arm: { impressions: 2000, clicks: 2500 } }] });
    expect(seeded.status).toBe("concluded");
    const summary = await project(tenant);
    expect(summary).toMatchObject({ candidates: 1, projected: 1, observations_unrepresentable: 1, failed: 0, rows_new: { experiments: 1, decisions: 1, observations: 0, status_advances: 1 } });
    expect(await ledgerRowCounts(db.adminPool, tenant)).toEqual({ experiments: 1, decisions: 1, actions: 0, observations: 0 });
  });

  it("en ny evaluering erstatter den forrige: den gamle observasjonen blir `superseded`, den nye har påstanden, og statusen flyttes til `closed`", async () => {
    const tenant = await freshTenant("supersede");
    const seeded = await seedExperiment(services, tenant, { tag: "sup", control: { impressions: 100, clicks: 5 }, treatments: [{ key: "b", arm: { impressions: 100, clicks: 9 } }] });
    expect(await project(tenant)).toMatchObject({ projected: 1, rows_new: { experiments: 1, decisions: 1, observations: 1, status_advances: 0 } });
    // Mer data (samme rater) gjør evalueringen avgjørende; en NY regelavgjørelse gir et nytt utfall (ny digest) og avslutter eksperimentet.
    const day = addDays(seeded.window_start, 3);
    const prov = ownerProvenance("sup2");
    await services.registry.recordObservation(tenant, "business", need(seeded.variants["control"], "control"), { observed_on: day, impressions: 3900, clicks: 195, source_type: "provider_sync" }, prov);
    await services.registry.recordObservation(tenant, "business", need(seeded.variants["b"], "b"), { observed_on: day, impressions: 3900, clicks: 351, source_type: "provider_sync" }, prov);
    const second = await services.registry.recordOutcome(tenant, "business", seeded.experiment_id, { decided_by: "rule" }, prov);
    expect(second.outcome.verdict).toBe("winner");
    expect(second.outcome.outcome_id).not.toBe(seeded.outcome_id);
    const done = await project(tenant);
    expect(done).toMatchObject({ candidates: 1, projected: 1, failed: 0, rows_new: { experiments: 0, decisions: 0, observations: 1, status_advances: 1 } });
    const view = await readLedger(reader, tenant);
    expect(view.observations).toHaveLength(2);
    const old = need(view.observations.find((o) => o.record.measurement_source_id === seeded.outcome_id), "old observation");
    const fresh = need(view.observations.find((o) => o.record.measurement_source_id === second.outcome.outcome_id), "new observation");
    expect(fresh.record.supersedes).toBe(old.record.id);
    expect(old.assessment).toMatchObject({ claim: "insufficient_evidence", reason: "superseded" });
    expect(fresh.assessment).toMatchObject({ claim: "improved", reason: "controlled_effect" });
    expect(experimentOf(view, seeded).status).toBe("closed");
    // Tellingen teller den erstattede observasjonen som rad, men ikke som påstand.
    const counts = await reader.counts({ tenant_id: tenant, memory_space_id: "business" });
    expect(counts.observations).toBe(2);
    expect(counts.claims_by_domain_method).toEqual([{ domain: "ads", method: "ab_test", claims: { improved: 1, worsened: 0, no_detectable_change: 0, observed_after: 0, insufficient_evidence: 0 } }]);
    // Og en gjentakelse gir fortsatt 0 nye rader.
    expect(await project(tenant)).toMatchObject({ rows_new: { experiments: 0, decisions: 0, observations: 0, status_advances: 0 } });
  });

  it("en erstatning er en NY MÅLING av det samme (F-A7/L2): en annen skrivers observasjon i samme beslutningstre (eierens egen) blir aldri erstattet, og projektoren erstatter sin EGEN forrige måling", async () => {
    const tenant = await freshTenant("supersede-own");
    const seeded = await seedExperiment(services, tenant, { tag: "so", control: { impressions: 100, clicks: 5 }, treatments: [{ key: "b", arm: { impressions: 100, clicks: 9 } }] });
    expect(await project(tenant)).toMatchObject({ projected: 1, rows_new: { experiments: 1, decisions: 1, observations: 1, status_advances: 0 } });
    const first = observationOf(await readLedger(reader, tenant), seeded, "b").record;
    // eieren fører en egen observasjon i SAMME beslutning (annen skriver og annen målekilde-type); den er den SISTE i treet
    const ownerRecorder = new OutcomeRecorder(db.appPool, { source: "owner_confirmed_entry" });
    const ownerCtx: OutcomeWriteContext = { tenant_id: tenant, memory_space_id: "business", person_id: "owner-person", source: "owner_confirmed_entry", task_id: "task-ev11-owner", session_id: "sess-ev11-owner" };
    const ownerWrite = await ownerRecorder.recordObservation(ownerCtx, {
      idempotency_key: "own-obs-1", decision_id: first.decision_id, experiment_id: need(first.experiment_id, "experiment"), arm_key: need(first.arm_key, "arm"), metric_key: first.metric_key, metric_kind: first.metric_kind,
      treatment: first.treatment, ...(first.control === undefined ? {} : { control: first.control }), window_start: first.window_start, window_end: first.window_end,
      measurement_source_kind: "owner_entry", measurement_source_id: "own-1", source_trust: "owner_confirmed", verifier_kind: "owner", outcome_state: "SUCCESS", data_quality: "ok", confounders: [], method: first.method
    });
    expect(ownerWrite.ok).toBe(true);
    // lokkeobservasjoner (rå rader utenom skriveporten, nyere enn projektorens egen): hver avviker i NØYAKTIG én dimensjon som en erstatning må ha felles (skriver, målekilde-type, metrikknøkkel, metrikkslag, vindusstart)
    const decoy = async (n: number, over: { actor?: string; kind?: string; key?: string; metricKind?: string; spread?: number; startShiftDays?: number }): Promise<string> => {
      const id = `oob_${(0xdec0 + n).toString(16).padStart(32, "0")}`;
      await db.adminPool.query(
        `INSERT INTO outcome_ledger_observations (id, tenant_id, memory_space_id, actor_person_id, source, task_id, session_id, idempotency_key, content_digest, decision_id, experiment_id, arm_key, metric_key, metric_kind,
           treatment_n, treatment_value, treatment_spread, control_n, control_value, control_spread, window_start, window_end, measurement_source_kind, measurement_source_id, source_trust, verifier_kind, outcome_state, data_quality, confounders, method, causal_confidence)
         SELECT $2::text, tenant_id, memory_space_id, COALESCE($3::text, actor_person_id), source, task_id, session_id, $4::text, content_digest, decision_id, experiment_id, arm_key, COALESCE($5::text, metric_key), COALESCE($6::text, metric_kind),
           treatment_n, treatment_value, COALESCE($7::float8, treatment_spread), control_n, control_value, COALESCE($7::float8, control_spread), window_start + (COALESCE($8::int, 0) * interval '1 day'), window_end, COALESCE($9::text, measurement_source_kind), $10::text,
           source_trust, verifier_kind, outcome_state, data_quality, confounders, method, causal_confidence
         FROM outcome_ledger_observations WHERE id = $1`,
        [first.id, id, over.actor ?? null, `decoy-${n}`, over.key ?? null, over.metricKind ?? null, over.spread ?? null, over.startShiftDays ?? null, over.kind ?? null, `decoy-src-${n}`]
      );
      return id;
    };
    const decoys = [
      await decoy(1, { actor: "system-b" }),
      await decoy(2, { kind: "other_source" }),
      await decoy(3, { key: "cvr" }),
      await decoy(4, { metricKind: "mean", spread: 5 }),
      await decoy(5, { startShiftDays: 1 })
    ];
    // to nye regelavgjørelser etter hverandre (mer data): først en uavgjort til (kjede på tre), så en vinner
    const decide = async (offsetDays: number, label: string, control: { impressions: number; clicks: number }, treated: { impressions: number; clicks: number }) => {
      const prov = ownerProvenance(label);
      await services.registry.recordObservation(tenant, "business", need(seeded.variants["control"], "control"), { observed_on: addDays(seeded.window_start, offsetDays), ...control, source_type: "provider_sync" }, prov);
      await services.registry.recordObservation(tenant, "business", need(seeded.variants["b"], "b"), { observed_on: addDays(seeded.window_start, offsetDays), ...treated, source_type: "provider_sync" }, prov);
      return services.registry.recordOutcome(tenant, "business", seeded.experiment_id, { decided_by: "rule" }, prov);
    };
    const second = await decide(1, "so2", { impressions: 200, clicks: 10 }, { impressions: 200, clicks: 18 });
    expect(second.outcome.verdict).toBe("inconclusive");
    expect(await project(tenant)).toMatchObject({ candidates: 1, projected: 1, failed: 0, skipped: {}, rows_new: { experiments: 0, decisions: 0, observations: 1, status_advances: 0 } });
    const third = await decide(3, "so3", { impressions: 3900, clicks: 195 }, { impressions: 3900, clicks: 351 });
    expect(third.outcome.verdict).toBe("winner");
    expect(await project(tenant)).toMatchObject({ candidates: 1, projected: 1, failed: 0, skipped: {}, rows_new: { experiments: 0, decisions: 0, observations: 1, status_advances: 1 } });
    const view = await readLedger(reader, tenant);
    expect(view.observations).toHaveLength(1 + 1 + decoys.length + 2);
    const own = need(view.observations.find((o) => o.record.measurement_source_id === "own-1"), "owner observation");
    const mid = need(view.observations.find((o) => o.record.measurement_source_id === second.outcome.outcome_id), "second observation");
    const fresh = need(view.observations.find((o) => o.record.measurement_source_id === third.outcome.outcome_id), "third observation");
    // hver ny måling erstatter projektorens EGEN forrige (kjeden første -> andre -> tredje), og INGEN annen observasjon i treet blir erstattet
    expect(mid.record.supersedes).toBe(first.id);
    expect(fresh.record.supersedes).toBe(mid.record.id);
    expect(view.observations.filter((o) => o.assessment.reason === "superseded").map((o) => o.record.id).sort()).toEqual([first.id, mid.record.id].sort());
    expect(own.assessment.reason).not.toBe("superseded");
    for (const id of decoys) expect(view.observations.find((o) => o.record.id === id)?.assessment.reason, id).not.toBe("superseded");
    expect(fresh.assessment).toMatchObject({ claim: "improved", reason: "controlled_effect" });
  });

  it("lagerets eksperiment er allerede avbrutt av en annen produsent: å flytte det til `closed` er en ugyldig overgang og hoppes over (`status_conflict`), uten nye observasjoner", async () => {
    const tenant = await freshTenant("conflict");
    const seeded = await seedExperiment(services, tenant, { tag: "cf", control: { impressions: 100, clicks: 5 }, treatments: [{ key: "b", arm: { impressions: 100, clicks: 9 } }] });
    await project(tenant);
    const registered = experimentOf(await readLedger(reader, tenant), seeded);
    const ctx: OutcomeWriteContext = { tenant_id: tenant, memory_space_id: "business", person_id: "system", source: PROJECTOR_SOURCE, task_id: "task-ev11-other", session_id: "sess-ev11-other" };
    expect((await recorder.advanceExperimentStatus(ctx, { experiment_id: registered.id, status: "aborted" })).ok).toBe(true);
    const day = addDays(seeded.window_start, 3);
    const prov = ownerProvenance("cf2");
    await services.registry.recordObservation(tenant, "business", need(seeded.variants["control"], "control"), { observed_on: day, impressions: 3900, clicks: 195, source_type: "provider_sync" }, prov);
    await services.registry.recordObservation(tenant, "business", need(seeded.variants["b"], "b"), { observed_on: day, impressions: 3900, clicks: 351, source_type: "provider_sync" }, prov);
    await services.registry.recordOutcome(tenant, "business", seeded.experiment_id, { decided_by: "rule" }, prov);
    const before = await ledgerRowCounts(db.adminPool, tenant);
    expect(await project(tenant)).toMatchObject({ candidates: 1, projected: 0, skipped: { status_conflict: 1 }, failed: 0, rows_new: { observations: 0, status_advances: 0 } });
    expect(await ledgerRowCounts(db.adminPool, tenant)).toEqual(before);
    expect(experimentOf(await readLedger(reader, tenant), seeded).status).toBe("aborted");
  });

  it("oppbevaringsgrensen: et utfall eldre enn grensen leses ikke (ellers ville produsenten føre tilbake rader som oppbevaringen slettet), og det leses igjen med en lengre grense", async () => {
    const tenant = await freshTenant("horizon");
    const fresh = await seedExperiment(services, tenant, { tag: "fresh", control: CONTROL, treatments: [{ key: "b", arm: STRONG }] });
    // Vinduet ligger FØR utfallet ble lagret (400 døgn siden): et utfall avgjort før vinduet startet er ingen måling (F-A4).
    const old = await seedExperiment(services, tenant, { tag: "old", control: CONTROL, treatments: [{ key: "b", arm: FLAT }], start_in_days: -420 });
    await db.adminPool.query("UPDATE marketing_experiment_outcomes SET created_at = now() - interval '400 days' WHERE tenant_id = $1 AND experiment_id = $2", [tenant, old.experiment_id]);
    expect((await readGrowthSources(db.appPool, tenant, { retention_days: 365 })).map((x) => x.experiment_id)).toEqual([fresh.experiment_id]);
    expect(await project(tenant, { retention_days: 365 })).toMatchObject({ candidates: 1, projected: 1 });
    expect((await readLedger(reader, tenant)).experiments.map((e) => e.idempotency_key)).toEqual([`grw-exp:${fresh.experiment_id}`]);
    expect(await project(tenant, { retention_days: 500 })).toMatchObject({ candidates: 2, projected: 2, rows_new: { experiments: 1 } });
    expect((await readLedger(reader, tenant)).experiments).toHaveLength(2);
  });

  it("taket per kjøring tar de NYESTE utfallene først, er synlig (`capped`), og neste kjøring uten tak fører resten", async () => {
    const tenant = await freshTenant("cap");
    const oldest = await seedExperiment(services, tenant, { tag: "cap1", control: CONTROL, treatments: [{ key: "b", arm: STRONG }] });
    const middle = await seedExperiment(services, tenant, { tag: "cap2", control: CONTROL, treatments: [{ key: "b", arm: FLAT }] });
    const newest = await seedExperiment(services, tenant, { tag: "cap3", control: CONTROL, treatments: [{ key: "b", arm: STRONG }] });
    expect(await project(tenant, { retention_days: 365, limit: 2 })).toMatchObject({ candidates: 2, capped: true, projected: 2, rows_new: { experiments: 2 } });
    expect((await readLedger(reader, tenant)).experiments.map((e) => e.idempotency_key).sort()).toEqual([`grw-exp:${middle.experiment_id}`, `grw-exp:${newest.experiment_id}`].sort());
    expect(await project(tenant)).toMatchObject({ candidates: 3, capped: false, projected: 3, rows_new: { experiments: 1 } });
    expect((await readLedger(reader, tenant)).experiments.map((e) => e.idempotency_key)).toContain(`grw-exp:${oldest.experiment_id}`);
  });
});

describe("E: tenant-isolasjon og rom", () => {
  it("tenant B havner aldri hos A (og omvendt): hver tenants varianter ligger bare under egen tenant, og A ser aldri B sine rader", async () => {
    const a = await freshTenant("iso-a");
    const b = await freshTenant("iso-b");
    const sa = await seedExperiment(services, a, { tag: "iso-a1", control: CONTROL, treatments: [{ key: "b", arm: STRONG }] });
    const sb1 = await seedExperiment(services, b, { tag: "iso-b1", control: CONTROL, treatments: [{ key: "b", arm: STRONG }] });
    const sb2 = await seedExperiment(services, b, { tag: "iso-b2", control: CONTROL, treatments: [{ key: "b", arm: FLAT }] });
    // RLS: lesingen av vekstradene ser KUN egen tenant, også når en annen tenants eksperiment-id er kjent.
    expect((await readGrowthSources(db.appPool, a, { retention_days: 365 })).map((x) => x.experiment_id)).toEqual([sa.experiment_id]);
    expect((await readGrowthSources(db.appPool, b, { retention_days: 365 })).map((x) => x.experiment_id).sort()).toEqual([sb1.experiment_id, sb2.experiment_id].sort());
    expect(await project(a)).toMatchObject({ candidates: 1, projected: 1 });
    expect(await ledgerRowCounts(db.adminPool, b)).toEqual(ZERO);
    expect(await project(b)).toMatchObject({ candidates: 2, projected: 2 });
    expect(await ledgerRowCounts(db.adminPool, a)).toEqual({ experiments: 1, decisions: 1, actions: 0, observations: 1 });
    expect(await ledgerRowCounts(db.adminPool, b)).toEqual({ experiments: 2, decisions: 2, actions: 0, observations: 2 });
    expect(await ledgerOwnersOfSubjects(db.adminPool, Object.values(sa.variants))).toEqual([{ tenant_id: a, memory_space_id: "business" }]);
    expect(await ledgerOwnersOfSubjects(db.adminPool, [...Object.values(sb1.variants), ...Object.values(sb2.variants)])).toEqual([{ tenant_id: b, memory_space_id: "business" }]);
    const viewA = await readLedger(reader, a);
    expect(viewA.experiments.map((e) => e.idempotency_key)).toEqual([`grw-exp:${sa.experiment_id}`]);
    expect(await ledgerText(db.adminPool, a)).not.toContain(sb1.experiment_id);
    expect(await ledgerText(db.adminPool, b)).not.toContain(sa.experiment_id);
  });

  it("et vekst-eksperiment i et ANNET rom (`project`) leses og føres aldri: produsenten ser kun `business`", async () => {
    const tenant = await freshTenant("space");
    const other = await seedExperiment(services, tenant, { tag: "space-project", space: "project", control: CONTROL, treatments: [{ key: "b", arm: STRONG }] });
    expect(other.status).toBe("concluded");
    expect(await readGrowthSources(db.appPool, tenant, { retention_days: 365 })).toEqual([]);
    expect(await project(tenant)).toMatchObject({ candidates: 0, projected: 0 });
    expect(await ledgerRowCounts(db.adminPool, tenant)).toEqual(ZERO);
    expect(await readLedger(reader, tenant, "project")).toEqual({ experiments: [], decisions: [], actions: [], observations: [] });
  });
});

class FlakyRecorder implements OutcomeRecorderPort {
  calls = 0;
  constructor(private readonly inner: OutcomeRecorderPort, private readonly budget: number, private readonly mode: "before" | "after") {}

  private async gate<T>(call: () => Promise<T>): Promise<T> {
    const index = this.calls;
    this.calls += 1;
    if (index < this.budget) return call();
    // «after»: skrivingen COMMITTES, men kalleren får en feil (tapt kvittering); alle senere kall feiler før de rører databasen (prosessen er borte).
    if (index === this.budget && this.mode === "after") {
      await call();
      throw new Error("interrupted_after_commit");
    }
    throw new Error("interrupted");
  }

  registerExperiment(ctx: OutcomeWriteContext, input: OutcomeExperimentInput) {
    return this.gate(() => this.inner.registerExperiment(ctx, input));
  }
  advanceExperimentStatus(ctx: OutcomeWriteContext, update: OutcomeExperimentStatusUpdate) {
    return this.gate(() => this.inner.advanceExperimentStatus(ctx, update));
  }
  recordDecision(ctx: OutcomeWriteContext, input: OutcomeDecisionInput) {
    return this.gate(() => this.inner.recordDecision(ctx, input));
  }
  recordAction(ctx: OutcomeWriteContext, input: OutcomeActionInput) {
    return this.gate(() => this.inner.recordAction(ctx, input));
  }
  recordObservation(ctx: OutcomeWriteContext, input: OutcomeObservationInput) {
    return this.gate(() => this.inner.recordObservation(ctx, input));
  }
}

const fingerprint = async (tenant: string): Promise<{ statuses: string[]; decisions: number; claims: string[]; counts: LedgerRowCounts }> => {
  const view = await readLedger(reader, tenant);
  return {
    statuses: view.experiments.map((e) => e.status).sort(),
    decisions: view.decisions.length,
    claims: view.observations.map((o) => `${o.assessment.claim}/${o.assessment.reason}`).sort(),
    counts: await ledgerRowCounts(db.adminPool, tenant)
  };
};

describe("F: en avbrutt kjøring gir ingen duplikater og samme sluttilstand som en uavbrutt kjøring", () => {
  const seedPair = async (tenant: string, tag: string): Promise<void> => {
    await seedExperiment(services, tenant, { tag: `${tag}-win`, control: CONTROL, treatments: [{ key: "b", arm: STRONG }] });
    await seedExperiment(services, tenant, { tag: `${tag}-ab`, control: CONTROL, treatments: [{ key: "b", arm: { impressions: 2000, clicks: 130 } }], decide: { by: "owner", verdict: "abandoned" } });
  };

  it("avbrudd ved HVERT skrivepunkt (feil før og etter commit): neste kjøring fullfører, radtallene og påstandene er lik referansen, og ingenting dupliseres", async () => {
    const reference = await freshTenant("ref");
    await seedPair(reference, "ref");
    const counting = new FlakyRecorder(recorder, Number.POSITIVE_INFINITY, "before");
    const clean = await projectTenant({ ...deps, recorder: counting }, reference, nextRun(), OPTIONS);
    expect(clean).toMatchObject({ projected: 2, failed: 0 });
    const writes = counting.calls;
    expect(writes).toBe(8);
    const expected = await fingerprint(reference);
    expect(expected.counts).toEqual({ experiments: 2, decisions: 2, actions: 0, observations: 2 });
    expect(expected.statuses).toEqual(["aborted", "closed"]);

    for (const mode of ["before", "after"] as const) {
      for (let budget = 0; budget <= writes; budget += 1) {
        const tenant = await freshTenant(`int-${mode}-${budget}`);
        await seedPair(tenant, `i-${mode}-${budget}`);
        const interrupted = await projectTenant({ ...deps, recorder: new FlakyRecorder(recorder, budget, mode) }, tenant, nextRun(), OPTIONS);
        // Hvert eksperiment bruker fire skrivinger; det første fullføres bare når budsjettet rekker over fire.
        expect(interrupted.failed, `${mode}/${budget}`).toBe(budget >= writes ? 0 : budget >= 4 ? 1 : 2);
        const partial = await ledgerRowCounts(db.adminPool, tenant);
        expect(partial.experiments + partial.decisions + partial.observations, `${mode}/${budget}`).toBeLessThanOrEqual(expected.counts.experiments + expected.counts.decisions + expected.counts.observations);
        const resumed = await project(tenant);
        expect(resumed, `${mode}/${budget}`).toMatchObject({ candidates: 2, projected: 2, failed: 0, skipped: {} });
        expect(await fingerprint(tenant), `${mode}/${budget}`).toEqual(expected);
        // Og en tredje kjøring er en ren gjentakelse.
        expect(await project(tenant), `${mode}/${budget}`).toMatchObject({ failed: 0, rows_new: { experiments: 0, decisions: 0, observations: 0, status_advances: 0 } });
      }
    }
  }, 600_000);
});

describe("G: avvisninger og uventede feil gir lukkede koder og stopper aldri de andre eksperimentene", () => {
  const stub = (overrides: Partial<Record<keyof OutcomeRecorderPort, () => Promise<unknown>>>): OutcomeRecorderPort => {
    const fail = (): Promise<never> => Promise.reject(new Error("stub_not_expected"));
    const pick = (name: keyof OutcomeRecorderPort) => overrides[name] ?? fail;
    return {
      registerExperiment: pick("registerExperiment"), advanceExperimentStatus: pick("advanceExperimentStatus"), recordDecision: pick("recordDecision"), recordAction: pick("recordAction"), recordObservation: pick("recordObservation")
    } as OutcomeRecorderPort;
  };
  const rejection = (reason: OutcomeRejectReason) => () => Promise.resolve({ ok: false as const, reason });
  const seedOne = async (label: string): Promise<string> => {
    const tenant = await freshTenant(label);
    await seedExperiment(services, tenant, { tag: label, control: CONTROL, treatments: [{ key: "b", arm: STRONG }] });
    return tenant;
  };
  const run = (tenant: string, recorderStub: OutcomeRecorderPort) => projectTenant({ ...deps, recorder: recorderStub }, tenant, nextRun(), OPTIONS);

  it("en avvisning fra lageret telles som hopp med lukket grunn (`rejected_<grunn>`), ikke som feil", async () => {
    const tenant = await seedOne("rej");
    for (const reason of ["scope_denied", "secret_detected", "invalid_input", "cross_space_denied", "parent_not_found"] as const) {
      expect(await run(tenant, stub({ registerExperiment: rejection(reason) })), reason).toMatchObject({ projected: 0, failed: 0, first_failure_code: null, skipped: { [`rejected_${reason}`]: 1 } });
    }
  });

  it("samme nøkkel med et annet design (`idempotency_conflict`) er `design_changed`; en ugyldig statusovergang er `status_conflict`", async () => {
    const tenant = await seedOne("conf");
    expect(await run(tenant, stub({ registerExperiment: rejection("idempotency_conflict") }))).toMatchObject({ projected: 0, failed: 0, skipped: { design_changed: 1 } });
    const registered = { ok: true as const, replayed: false, record: { id: "oex_" + "0".repeat(32), status: "running" } };
    const lateConflict = stub({ registerExperiment: () => Promise.resolve(registered), recordDecision: () => Promise.resolve({ ok: true as const, replayed: false, record: { id: "odc_" + "0".repeat(32) } }), advanceExperimentStatus: rejection("status_transition_invalid") });
    expect(await run(tenant, lateConflict)).toMatchObject({ projected: 0, failed: 0, skipped: { status_conflict: 1 } });
  });

  it("`ledger_unavailable` er forbigående: det telles som FEIL (nytt forsøk neste kjøring) med den lukkede koden", async () => {
    const tenant = await seedOne("unavail");
    expect(await run(tenant, stub({ registerExperiment: rejection("ledger_unavailable") }))).toMatchObject({ projected: 0, failed: 1, first_failure_code: "ledger_unavailable", skipped: {} });
  });

  it("et uventet kast gir kun en fast kode (SQLSTATE eller feilnavn), aldri meldingsteksten, og lagerets lukkede grunn bærer sin SQLSTATE", async () => {
    const tenant = await seedOne("throw");
    const driver = Object.assign(new Error("password authentication failed for user with-secret-detail"), { code: "28P01" });
    const summary = await run(tenant, stub({ registerExperiment: () => Promise.reject(driver) }));
    expect(summary).toMatchObject({ projected: 0, failed: 1, first_failure_code: "pg_28P01" });
    expect(JSON.stringify(summary)).not.toContain("with-secret-detail");
    const ledgerError = Object.assign(new Error("detalj som aldri skal ut"), { reason: "ledger_unavailable", sqlstate: "40001" });
    const second = await run(tenant, stub({ registerExperiment: () => Promise.reject(ledgerError) }));
    expect(second.first_failure_code).toBe("ledger_unavailable/pg_40001");
    expect(JSON.stringify(second)).not.toContain("detalj");
    const named = await run(tenant, stub({ registerExperiment: () => Promise.reject(new TypeError("x")) }));
    expect(named.first_failure_code).toBe("TypeError");
  });

  it("én tenants feil stopper ikke de andre eksperimentene: det feilende telles, de øvrige føres", async () => {
    const tenant = await freshTenant("partial");
    const first = await seedExperiment(services, tenant, { tag: "p1", control: CONTROL, treatments: [{ key: "b", arm: STRONG }] });
    await seedExperiment(services, tenant, { tag: "p2", control: CONTROL, treatments: [{ key: "b", arm: FLAT }] });
    let calls = 0;
    const flaky: OutcomeRecorderPort = {
      registerExperiment: (ctx, input) => {
        calls += 1;
        return calls === 1 ? Promise.reject(new Error("forbigaaende")) : recorder.registerExperiment(ctx, input);
      },
      advanceExperimentStatus: (ctx, update) => recorder.advanceExperimentStatus(ctx, update),
      recordDecision: (ctx, input) => recorder.recordDecision(ctx, input),
      recordAction: (ctx, input) => recorder.recordAction(ctx, input),
      recordObservation: (ctx, input) => recorder.recordObservation(ctx, input)
    };
    const summary = await run(tenant, flaky);
    expect(summary).toMatchObject({ candidates: 2, projected: 1, failed: 1, first_failure_code: "Error" });
    expect(await ledgerRowCounts(db.adminPool, tenant)).toEqual({ experiments: 1, decisions: 1, actions: 0, observations: 1 });
    expect(await project(tenant)).toMatchObject({ projected: 2, failed: 0 });
    expect((await readLedger(reader, tenant)).experiments.map((e) => e.idempotency_key)).toContain(`grw-exp:${first.experiment_id}`);
  });
});
