import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { failOnSweepFailures, OUTCOME_EXPORT_KIND, scheduledRunCorrelation, SweepFailedError, type IdentityContext, type OutcomeLedgerReader, type OutcomeRecorderPort } from "@jarvis/contracts";
import { ErasureService } from "@jarvis/erasure";
import type { SloReport } from "@jarvis/executive";
import { LocalHashEmbedding } from "@jarvis/memory";
import type { MeshStatus } from "@jarvis/model-gateway";
import { CrossSpaceGuard, exportOutcomeLedger, PgOutcomeLedgerReader } from "@jarvis/outcome-ledger";
import { OutcomeRecorder } from "@jarvis/outcome-ledger/writer";
import { InMemoryDeviceRegistry, InMemoryNonceStore, KillSwitch, PolicyGateway } from "@jarvis/policy";
import { DailyScheduler, type ScheduledRun } from "@jarvis/tool-gateway";
import { buildEvolutionReport, type EvolutionSourceDeps } from "../src/evolution-source.ts";
import { OUTCOME_LEDGER_FLAG, OUTCOME_LEDGER_JOB, outcomeLedgerOrExit, runOutcomeLedgerSweepForAllTenants, type OutcomeLedgerRuntime } from "../src/outcome-ledger-wiring.ts";
import {
  addTenant, growthDigest, growthServices, ledgerRowCounts, ledgerText, ledgerTotalRows, readLedger, seedExperiment, startEv11Db, type GrowthServices, type H0Db, type LedgerRowCounts
} from "./support/wpev11-db.ts";

/**
 * WP-EV11 punkt 8-9, FLYTEN: flagget PÅ gjennom den EKTE sammensetningen, uten stubber mellom leddene: `outcomeLedgerOrExit` (som `main.ts` kaller), jobben `main.ts` planlegger (den ekte `DailyScheduler.start` med nøyaktig samme lukning som i `main.ts`,
 * `failOnSweepFailures` og fan-out-funksjonen `runOutcomeLedgerSweepForAllTenants`, uten en installert MC9-runtime: de to hjelperne er da rene gjennomløp), vekst-tjenestene som skriver kilderadene, `buildEvolutionReport` med `extraSections` (slik `main.ts` gir den), den ekte `ErasureService`, eierens eksport og tverr-rom-vakten. Alt mot en EKTE Postgres (RLS).
 * Bevist: avgjorte vekst-eksperimenter -> rader i lageret -> rapportseksjonen viser tallene -> romsletting -> seksjonen viser 0 og ingenting føres tilbake; tenant B står aldri i A sin rapport; tverr-rom og `health` avvises; flagget AV gir ingen seksjon, ingen jobb og
 * ingen rad; en ukjent flaggverdi nekter oppstart; en leser som kaster for ett rom gir en UNKNOWN-seksjon (aldri en fabrikkert null); én tenants feil stopper ikke de andre og eskalerer med lukkede koder.
 */
const NOW = new Date("2026-12-16T10:00:00.000Z");
const A = "tenant-ev11-flow-a";
const B = "tenant-ev11-flow-b";
const OWNER = "person-ev11-flow-owner";
const ON = { [OUTCOME_LEDGER_FLAG]: "on", JARVIS_EV_OUTCOME_RETENTION_DAYS: "180" } as const;
const ZERO: LedgerRowCounts = { experiments: 0, decisions: 0, actions: 0, observations: 0 };

let db: H0Db;
let services: GrowthServices;
let reader: PgOutcomeLedgerReader;
const errorLines: string[] = [];

const slo: SloReport = {
  as_of: NOW.toISOString(), not_measured: [], drift: null, data_quality: null, summary_no: "",
  slos: [{ id: "chat-success", label: "Chat", status: "OK", value: 1, target: 0.9, metric: "success_rate", samples: 50, window_hours: 24, source: "x", observed_at: NOW.toISOString(), detail: "d" }]
};
const mesh: MeshStatus = { providers: [{ provider: "gemma_local", model: "g", state: "LIVE", success: 1, failures: 0 }], router: "HEALTHY", fallback: "LOGIC_ONLY", critic: "READY_SELECTIVE" };

function reportDeps(tenantId: string, runtime: OutcomeLedgerRuntime | null): EvolutionSourceDeps {
  // Nøyaktig det `main.ts` gjør: seksjonen kommer med KUN når kjøringen har en (flagget PÅ).
  const outcomeLedger = runtime;
  return {
    pool: db.appPool, tenantId, now: () => NOW, env: {}, ev0Status: () => null, slo: async () => slo, connectors: async () => [], killSwitchActive: async () => false, mesh: () => mesh,
    ...(outcomeLedger?.section ? { extraSections: [outcomeLedger.section] } : {})
  };
}
const reportOf = async (tenantId: string, runtime: OutcomeLedgerRuntime | null) => {
  const report = await buildEvolutionReport(reportDeps(tenantId, runtime));
  return { report, section: report.sections.find((s) => s.ev === "EV-11") };
};

const scheduledRun = (attempt: number): ScheduledRun => ({ job_name: OUTCOME_LEDGER_JOB, run_date: "2026-12-16", attempt, instance_id: "sched-test", ...scheduledRunCorrelation(OUTCOME_LEDGER_JOB, "2026-12-16", attempt) });
/** Jobbfunksjonen slik `main.ts` gir den til `DailyScheduler.start` (samme tekst; testen under binder den til `main.ts`). `main.ts` kaller fan-out-funksjonen kun bak `outcomeLedger.enabled`: en AV-runtime har ingen jobb. */
const jobOf = (outcomeLedger: OutcomeLedgerRuntime) => (run: ScheduledRun): Promise<void> => {
  if (!outcomeLedger.enabled) throw new Error("ev11_flow_job_needs_enabled_runtime");
  return failOnSweepFailures("evolution-outcome-ledger-sweep", (failures) => runOutcomeLedgerSweepForAllTenants(outcomeLedger.sweep, failures, run));
};

async function until<T>(read: () => Promise<T | null>, what: string, ms = 90_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value !== null) return value;
    if (Date.now() > end) throw new Error(`timeout:${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation((line?: unknown) => {
    errorLines.push(String(line));
  });
  db = await startEv11Db("wpev11f");
  services = growthServices(db.appPool, db.adminPool);
  reader = new PgOutcomeLedgerReader(db.appPool);
}, 240_000);

afterAll(async () => {
  vi.restoreAllMocks();
  await db?.stop();
}, 120_000);

afterEach(() => {
  errorLines.length = 0;
});

describe("A: flagget AV: ingen seksjon, ingen jobb, ingen rad", () => {
  it("usatt, tom og `off` gir det frosne AV-objektet: ingen seksjon i rapporten, en tom sveip og ingen rad i lageret", async () => {
    for (const env of [{}, { [OUTCOME_LEDGER_FLAG]: "" }, { [OUTCOME_LEDGER_FLAG]: "off" }, { [OUTCOME_LEDGER_FLAG]: "off", JARVIS_EV_OUTCOME_RETENTION_DAYS: "ugyldig" }]) {
      const runtime = await outcomeLedgerOrExit(db.appPool, "api", env);
      expect(runtime).toMatchObject({ enabled: false, retention_days: null, section: undefined });
      expect(Object.isFrozen(runtime)).toBe(true);
      expect(await runtime.runSweep()).toMatchObject({ tenants: 0, candidates: 0, projected: 0, rows_new: { experiments: 0, decisions: 0, observations: 0, status_advances: 0 } });
    }
    const { report, section } = await reportOf(A, await outcomeLedgerOrExit(db.appPool, "api", {}));
    expect(section).toBeUndefined();
    expect(report.sections.some((s) => /utfall/i.test(s.title_no))).toBe(false);
    expect(report.sections.filter((s) => s.ev.startsWith("EV-extra"))).toEqual([]);
    expect(await ledgerTotalRows(db.adminPool)).toBe(0);
    expect((await db.adminPool.query("SELECT count(*)::int AS n FROM scheduler_state WHERE job_name = $1", [OUTCOME_LEDGER_JOB])).rows[0].n).toBe(0);
    expect(errorLines).toEqual([]);
  }, 120_000);
});

describe("B: flagget PÅ uten forretnings-tenant: ingenting å føre", () => {
  it("ingen tenant i det hele tatt, og en tenant av arten `person`, gir en tom sveip og ingen rad", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const runtime = await outcomeLedgerOrExit(db.appPool, "api", ON, { log: (line) => lines.push(line) });
    expect(runtime.enabled).toBe(true);
    const empty = await runtime.runSweep();
    expect(empty).toMatchObject({ tenants: 0, failed_tenants: 0, candidates: 0, projected: 0, capped_tenants: 0, skipped: {}, rows_new: { experiments: 0, decisions: 0, observations: 0, status_advances: 0 } });
    await addTenant(db.adminPool, "tenant-ev11-flow-person", "person");
    expect(await runtime.runSweep()).toMatchObject({ tenants: 0, candidates: 0 });
    expect(await ledgerTotalRows(db.adminPool)).toBe(0);
    expect(lines.map((l) => l["msg"])).toEqual(["ev11_outcomes_enabled", "ev11_outcomes_sweep_completed", "ev11_outcomes_sweep_completed"]);
    // Seksjonen på en tenant uten rader sier det eksplisitt (aldri et fabrikkert tall).
    const { section } = await reportOf("tenant-ev11-flow-person", runtime);
    expect(section).toMatchObject({ ev: "EV-11", status: "OK", mode: "observe" });
    expect(section?.findings[0]).toBe("Ingen rader ennå i noe lærbart rom (personal, business, project, home, shared).");
  }, 120_000);
});

describe("C: flagget PÅ: avgjorte vekst-eksperimenter -> jobben -> rader -> rapporten -> sletting", () => {
  let runtime!: OutcomeLedgerRuntime;
  let erasure!: ErasureService;
  const lines: Array<Record<string, unknown>> = [];
  const MAIN = readFileSync(join(__dirname, "..", "src", "main.ts"), "utf8");
  const identity = (tenantId: string): IdentityContext => ({ person_id: OWNER, tenant_id: tenantId, memory_space_id: "business", session_id: `sess-ev11-flow-${tenantId}`, device_id: "dev-ev11-flow", channel: "api", auth_strength: "active" });
  let seededA: Awaited<ReturnType<typeof seedExperiment>>[] = [];
  let expectedTask = "";
  let expectedSession = "";

  beforeAll(async () => {
    await addTenant(db.adminPool, A);
    await addTenant(db.adminPool, B);
    await db.adminPool.query(`INSERT INTO people (person_id, display_name) VALUES ($1, $1)`, [OWNER]);
    await db.adminPool.query(`INSERT INTO person_tenants (person_id, tenant_id) VALUES ($1, $2), ($1, $3)`, [OWNER, A, B]);
    await db.adminPool.query(
      `INSERT INTO memory_spaces (memory_space_id, tenant_id, space) VALUES ('ms-ev11-flow-a-business', $1, 'business'), ('ms-ev11-flow-a-personal', $1, 'personal'), ('ms-ev11-flow-b-business', $2, 'business')`, [A, B]
    );
    erasure = new ErasureService(
      db.appPool,
      new PolicyGateway({ devices: new InMemoryDeviceRegistry(), nonces: new InMemoryNonceStore(), killSwitch: new KillSwitch(), authority: { owner_person_id: OWNER, owner_tenants: [A, B] } }),
      new LocalHashEmbedding()
    );
    runtime = await outcomeLedgerOrExit(db.appPool, "api", ON, { log: (line) => lines.push(line) });
  }, 120_000);

  it("oppstart: flagget PÅ med oppbevaring 180 dager gir seksjon og jobb, og loggen har kun en fast linje med tall", () => {
    expect(runtime).toMatchObject({ enabled: true, retention_days: 180 });
    expect(typeof runtime.section).toBe("function");
    expect(lines).toEqual([{ msg: "ev11_outcomes_enabled", process: "api", retention_days: 180 }]);
  });

  it("før noe er ført: seksjonen er der (observe, OK) og sier eksplisitt at det ikke finnes rader, og den ligger i den gjengitte rapporten", async () => {
    const { report, section } = await reportOf(A, runtime);
    expect(section).toMatchObject({ ev: "EV-11", title_no: "Utfallslager", mode: "observe", status: "OK", observed_at: NOW.toISOString() });
    expect(section?.findings[0]).toBe("Ingen rader ennå i noe lærbart rom (personal, business, project, home, shared).");
    expect(report.summary_no).toContain("EV-11 Utfallslager");
    expect(report.acts).toBe(false);
  }, 120_000);

  it("jobben `main.ts` planlegger (den ekte `DailyScheduler.start` med lukningen fra `main.ts`) fører avgjorte eksperimenter for begge tenanter, og bærer kjøringens oppgave- og spor-id", async () => {
    seededA = [
      await seedExperiment(services, A, { tag: "flow-win", control: { impressions: 2000, clicks: 100 }, treatments: [{ key: "b", arm: { impressions: 2000, clicks: 160 } }] }),
      await seedExperiment(services, A, { tag: "flow-nowin", control: { impressions: 2000, clicks: 100 }, treatments: [{ key: "b", arm: { impressions: 2000, clicks: 104 } }] }),
      await seedExperiment(services, A, { tag: "flow-inconclusive", control: { impressions: 100, clicks: 5 }, treatments: [{ key: "b", arm: { impressions: 100, clicks: 9 } }] }),
      await seedExperiment(services, A, { tag: "flow-abandoned", control: { impressions: 2000, clicks: 100 }, treatments: [{ key: "b", arm: { impressions: 2000, clicks: 130 } }], decide: { by: "owner", verdict: "abandoned" } })
    ];
    await seedExperiment(services, B, { tag: "flow-b-win", control: { impressions: 2000, clicks: 100 }, treatments: [{ key: "b", arm: { impressions: 2000, clicks: 160 } }] });
    // Samme tekst som i `main.ts` (se bindingstesten under): «(run) => failOnSweepFailures("evolution-outcome-ledger-sweep", (failures) => runOutcomeLedgerSweepForAllTenants(outcomeLedger.sweep, failures, run))».
    const outcomeLedger = runtime;
    if (!outcomeLedger.enabled) throw new Error("ev11_flow_expected_enabled_runtime");
    const timer = new DailyScheduler(db.appPool, "evolution-outcome-ledger-sweep", 0).start((run) => failOnSweepFailures("evolution-outcome-ledger-sweep", (failures) => runOutcomeLedgerSweepForAllTenants(outcomeLedger.sweep, failures, run)), 25, 1_000);
    try {
      const state = await until(async () => {
        const row = (await db.adminPool.query<{ run_date: string; attempts: number; completed: boolean; last_error: string | null }>(
          "SELECT run_date::text AS run_date, attempts, completed_at IS NOT NULL AS completed, last_error FROM scheduler_state WHERE job_name = $1", [OUTCOME_LEDGER_JOB]
        )).rows[0];
        return row?.completed ? row : null;
      }, "scheduler_completed");
      expect(state.last_error).toBeNull();
      expect(state.attempts).toBe(1);
      const correlation = scheduledRunCorrelation(OUTCOME_LEDGER_JOB, state.run_date, state.attempts);
      expectedTask = correlation.task_id;
      expectedSession = correlation.trace_id;
    } finally {
      clearInterval(timer);
    }
    expect(await ledgerRowCounts(db.adminPool, A)).toEqual({ experiments: 4, decisions: 4, actions: 0, observations: 4 });
    expect(await ledgerRowCounts(db.adminPool, B)).toEqual({ experiments: 1, decisions: 1, actions: 0, observations: 1 });
    const view = await readLedger(reader, A);
    for (const row of [...view.experiments, ...view.decisions, ...view.observations.map((o) => o.record)]) {
      expect(row).toMatchObject({ tenant_id: A, memory_space_id: "business", actor_person_id: "system", source: "growth_experiment_projector", task_id: expectedTask, session_id: expectedSession });
    }
    expect(expectedTask).toMatch(/^sched:evolution-outcome-ledger-sweep:\d{4}-\d{2}-\d{2}$/);
  }, 240_000);

  it("planleggeren kjører den ikke på nytt samme dag (kjøringen er fullført), og jobbens lukning står ordrett i `main.ts` bak `if (outcomeLedger.enabled)`", async () => {
    expect(await new DailyScheduler(db.appPool, OUTCOME_LEDGER_JOB, 0).claimTodayRun()).toBeNull();
    expect(MAIN).toContain('if (outcomeLedger.enabled) {\n    new DailyScheduler(pool, "evolution-outcome-ledger-sweep", 5).start((run) => failOnSweepFailures("evolution-outcome-ledger-sweep", (failures) => runOutcomeLedgerSweepForAllTenants(outcomeLedger.sweep, failures, run)));\n  }');
  });

  it("sluttloggen har kun tall og lukkede koder: ingen tenant-id, rad-id, nøkkel eller fritekst", () => {
    const done = lines.filter((l) => l["msg"] === "ev11_outcomes_sweep_completed");
    expect(done).toEqual([
      {
        msg: "ev11_outcomes_sweep_completed", tenants: 2, failed_tenants: 0, candidates: 5, projected: 5, capped_tenants: 0, observations_unrepresentable: 0, skipped: {},
        rows_new: { experiments: 5, decisions: 5, observations: 5, status_advances: 4 }, deleted: { decisions: 0, actions: 0, observations: 0, experiments: 0 }, retention_more_pending: false
      }
    ]);
    const text = JSON.stringify(lines);
    for (const forbidden of [A, B, "grw-", "merke-", "oex_", "odc_", "oob_", "Hypotese", "Begrunnelse"]) expect(text, forbidden).not.toContain(forbidden);
    expect(errorLines).toEqual([]);
  });

  it("rapporten for A viser tallene (rom `business`: 4 eksperimenter, 4 beslutninger, 4 observasjoner; 1 forbedret, 3 uten evidens: ingen vinner, ikke avgjort og forlatt, F-A2) og de ligger i de FØRSTE linjene av den gjengitte rapporten", async () => {
    const { report, section } = await reportOf(A, runtime);
    expect(section).toMatchObject({ ev: "EV-11", mode: "observe", status: "OK" });
    expect(section?.findings[0]).toMatch(/^Rom business: 4 eksperimenter \(registrert 0, pågår 1, avsluttet 2, avbrutt 1\), 4 beslutninger, 0 handlinger, 4 observasjoner; siste registrering \d{4}-\d{2}-\d{2}T[\d:.]+Z\.$/);
    expect(section?.findings[1]).toBe("Rom business, ads/ab_test: forbedret 1, forverret 0, ingen påvist endring 0, observert etter 0, utilstrekkelig evidens 3.");
    expect(section?.findings[2]).toBe("Rom uten rader: personal, project, home, shared.");
    const lineOf = (needle: string) => report.summary_no.split("\n").findIndex((l) => l.includes(needle));
    const headerAt = lineOf("EV-11 Utfallslager");
    expect(headerAt).toBeGreaterThan(-1);
    expect(lineOf("Rom business: 4 eksperimenter")).toBe(headerAt + 1);
    expect(lineOf("Rom business, ads/ab_test: forbedret 1")).toBe(headerAt + 2);
    expect(report.summary_no).not.toMatch(/Rom (personal|project|home|shared):/);
  }, 120_000);

  it("tenant B står aldri i A sin rapport (og omvendt): hver tenant ser kun egne tall", async () => {
    const { section } = await reportOf(B, runtime);
    expect(section?.findings[0]).toMatch(/^Rom business: 1 eksperimenter \(registrert 0, pågår 0, avsluttet 1, avbrutt 0\), 1 beslutninger, 0 handlinger, 1 observasjoner;/);
    expect(section?.findings[1]).toBe("Rom business, ads/ab_test: forbedret 1, forverret 0, ingen påvist endring 0, observert etter 0, utilstrekkelig evidens 0.");
    expect(JSON.stringify(section)).not.toContain(A);
    const probe = await reportOf("tenant-ev11-flow-finnes-ikke", runtime);
    expect(probe.section?.findings[0]).toBe("Ingen rader ennå i noe lærbart rom (personal, business, project, home, shared).");
    expect((await readLedger(reader, B)).experiments.map((e) => e.idempotency_key)).not.toEqual(expect.arrayContaining(seededA.map((s) => `grw-exp:${s.experiment_id}`)));
  }, 180_000);

  it("en gjentakelse (planleggerens nye forsøk eller neste natt) gir 0 nye rader og en uendret seksjon", async () => {
    const before = [await ledgerRowCounts(db.adminPool, A), await ledgerRowCounts(db.adminPool, B)];
    const first = (await reportOf(A, runtime)).section;
    lines.length = 0;
    await jobOf(runtime)(scheduledRun(2));
    expect(lines).toEqual([
      {
        msg: "ev11_outcomes_sweep_completed", tenants: 2, failed_tenants: 0, candidates: 5, projected: 5, capped_tenants: 0, observations_unrepresentable: 0, skipped: {},
        rows_new: { experiments: 0, decisions: 0, observations: 0, status_advances: 0 }, deleted: { decisions: 0, actions: 0, observations: 0, experiments: 0 }, retention_more_pending: false
      }
    ]);
    expect([await ledgerRowCounts(db.adminPool, A), await ledgerRowCounts(db.adminPool, B)]).toEqual(before);
    expect((await reportOf(A, runtime)).section).toEqual(first);
  }, 180_000);

  it("eierens innsyn: eksporten av rommet har alle fire radtyper uten påstander og uten fritekst, og kun for ett (tenant, rom)", async () => {
    const exported = await exportOutcomeLedger(db.appPool, { tenant_id: A, memory_space_id: "business" }, { person_id: OWNER });
    expect(exported).toMatchObject({ kind: OUTCOME_EXPORT_KIND, tenant_id: A, memory_space_id: "business", truncated: false });
    expect([exported.experiments.length, exported.decisions.length, exported.actions.length, exported.observations.length]).toEqual([4, 4, 0, 4]);
    expect(JSON.stringify(exported)).not.toMatch(/merke-|Hypotese|Begrunnelse|"claim"/);
    await expect(exportOutcomeLedger(db.appPool, { tenant_id: A, memory_space_id: "health" as never }, { person_id: OWNER })).rejects.toMatchObject({ reason: "space_not_learnable" });
    expect((await exportOutcomeLedger(db.appPool, { tenant_id: A, memory_space_id: "personal" }, { person_id: OWNER })).experiments).toEqual([]);
  });

  it("tverr-rom er nektet for alle (også med eierens person), `health` og `guest` er aldri lærbare, og et annet rom er tomt", async () => {
    const guard = new CrossSpaceGuard({ pool: db.appPool });
    for (const purpose of ["read", "aggregate", "learn"] as const) {
      expect(await guard.check({ tenant_id: A, source_space: "business", target_space: "personal", purpose }, { person_id: OWNER })).toEqual({ ok: false, reason: "cross_space_denied" });
    }
    expect(await guard.check({ tenant_id: A, source_space: "business", target_space: "health" as never, purpose: "read" }, { person_id: OWNER })).toEqual({ ok: false, reason: "space_not_learnable" });
    await expect(reader.counts({ tenant_id: A, memory_space_id: "health" as never })).rejects.toMatchObject({ reason: "space_not_learnable" });
    await expect(reader.counts({ tenant_id: A, memory_space_id: "guest" as never })).rejects.toMatchObject({ reason: "space_not_learnable" });
    expect((await reader.counts({ tenant_id: A, memory_space_id: "personal" })).observations).toBe(0);
    // lesingen tar nøyaktig ett (tenant, rom): en liste av rom er ikke et gyldig omfang
    await expect(reader.counts({ tenant_id: A, memory_space_id: ["business", "personal"] as never })).rejects.toMatchObject({ reason: "invalid_input" });
  });

  it("romsletting (Q-20) av A/business: lagerets rader og kilderadene forsvinner, seksjonen viser 0, B er urørt, og neste jobb fører ingenting tilbake", async () => {
    const scope = { type: "memory_space" as const, tenant_id: A, memory_space_id: "business" as const };
    const bBefore = await ledgerRowCounts(db.adminPool, B);
    const preview = await erasure.previewErasure(scope);
    expect(await ledgerRowCounts(db.adminPool, A)).toEqual({ experiments: 4, decisions: 4, actions: 0, observations: 4 });
    const result = await erasure.executeErasure({ scope, requestId: "req-ev11-flow-space", identity: identity(A), expectedCounts: preview.affected });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe("completed");
    expect(await ledgerRowCounts(db.adminPool, A)).toEqual(ZERO);
    expect(await ledgerRowCounts(db.adminPool, B)).toEqual(bBefore);
    expect(await growthDigest(db.adminPool, A)).toMatch(/^marketing_experiments:0:/);
    expect(await ledgerText(db.adminPool, A)).toBe("");
    const { section } = await reportOf(A, runtime);
    expect(section?.status).toBe("OK");
    expect(section?.findings[0]).toBe("Ingen rader ennå i noe lærbart rom (personal, business, project, home, shared).");
    expect((await reportOf(B, runtime)).section?.findings[0]).toMatch(/^Rom business: 1 eksperimenter/);
    lines.length = 0;
    await jobOf(runtime)(scheduledRun(3));
    expect(lines).toEqual([expect.objectContaining({ msg: "ev11_outcomes_sweep_completed", tenants: 2, candidates: 1, projected: 1, rows_new: { experiments: 0, decisions: 0, observations: 0, status_advances: 0 } })]);
    expect(await ledgerRowCounts(db.adminPool, A)).toEqual(ZERO);
    expect(await ledgerRowCounts(db.adminPool, B)).toEqual(bBefore);
  }, 240_000);
});

describe("D: feil og konfigurasjon gir lukkede koder, UNKNOWN og aldri en delvis oppstart", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation((line?: unknown) => {
      errorLines.push(String(line));
    });
  });

  it("en leser som kaster for ETT rom gir en UNKNOWN-seksjon (`EV-extra-1`, `målingen feilet`), uten feiltekst og uten fabrikkert null; resten av rapporten står", async () => {
    const throwing: OutcomeLedgerReader = {
      decisionTree: (scope, id) => reader.decisionTree(scope, id),
      listByCursor: (scope, cursor, limit) => reader.listByCursor(scope, cursor, limit),
      trackRecord: (scope, key) => reader.trackRecord(scope, key),
      counts: (scope) => (scope.memory_space_id === "home" ? Promise.reject(Object.assign(new Error("connection refused host=10.9.9.9 password=hunter2"), { code: "ECONNREFUSED" })) : reader.counts(scope))
    };
    const runtime = await outcomeLedgerOrExit(db.appPool, "api", ON, { reader: throwing, log: () => undefined });
    const { report, section } = await reportOf(B, runtime);
    expect(section).toBeUndefined();
    const failed = report.sections.find((s) => s.ev === "EV-extra-1");
    expect(failed).toMatchObject({ status: "UNKNOWN", title_no: "Seksjon", observed_at: null, findings: [] });
    expect(failed?.summary_no).toMatch(/^Ikke målt: målingen feilet \(/);
    expect(JSON.stringify(report)).not.toMatch(/10\.9\.9\.9|hunter2|ECONNREFUSED connection/);
    expect(report.sections.length).toBeGreaterThan(5);
    expect(report.sections.filter((s) => s.ev !== "EV-extra-1").every((s) => s.ev.startsWith("EV-"))).toBe(true);
  }, 120_000);

  it("en tenants feil stopper ikke de andre, eskalerer med lukkede koder (aldri feilteksten), og neste kjøring fullfører den som feilet", async () => {
    const good = await addTenant(db.adminPool, "tenant-ev11-flow-good");
    const bad = await addTenant(db.adminPool, "tenant-ev11-flow-bad");
    await seedExperiment(services, good, { tag: "good", control: { impressions: 2000, clicks: 100 }, treatments: [{ key: "b", arm: { impressions: 2000, clicks: 160 } }] });
    await seedExperiment(services, bad, { tag: "bad", control: { impressions: 2000, clicks: 100 }, treatments: [{ key: "b", arm: { impressions: 2000, clicks: 160 } }] });
    const real = new OutcomeRecorder(db.appPool, { source: "growth_experiment_projector" });
    const failing: OutcomeRecorderPort = {
      registerExperiment: (ctx, input) => (ctx.tenant_id === bad ? Promise.reject(new Error("boom-hemmelig-detalj")) : real.registerExperiment(ctx, input)),
      advanceExperimentStatus: (ctx, update) => real.advanceExperimentStatus(ctx, update),
      recordDecision: (ctx, input) => real.recordDecision(ctx, input),
      recordAction: (ctx, input) => real.recordAction(ctx, input),
      recordObservation: (ctx, input) => real.recordObservation(ctx, input)
    };
    const lines: Array<Record<string, unknown>> = [];
    const flaky = await outcomeLedgerOrExit(db.appPool, "api", ON, { recorder: failing, log: (line) => lines.push(line) });
    const error = await jobOf(flaky)(scheduledRun(1)).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(SweepFailedError);
    const message = (error as SweepFailedError).message;
    expect(message).toContain("evolution-outcome-ledger-sweep: 1 tenant-feil");
    expect(message).toContain(`${bad}/projection: projection_failed:Error`);
    expect(message).not.toContain("boom-hemmelig-detalj");
    expect((error as SweepFailedError).failures).toEqual([expect.objectContaining({ tenant_id: bad, scope: "projection" })]);
    expect(await ledgerRowCounts(db.adminPool, good)).toEqual({ experiments: 1, decisions: 1, actions: 0, observations: 1 });
    expect(await ledgerRowCounts(db.adminPool, bad)).toEqual(ZERO);
    expect(lines.find((l) => l["msg"] === "ev11_outcomes_sweep_completed")).toMatchObject({ failed_tenants: 1 });
    expect(errorLines.join("\n")).toContain("ev11_outcomes_projection_failed");
    expect(errorLines.join("\n")).not.toContain("boom-hemmelig-detalj");
    // Neste kjøring (ekte skriver): den som feilet føres, og den som var ferdig står uendret.
    const healthy = await outcomeLedgerOrExit(db.appPool, "api", ON, { log: () => undefined });
    await jobOf(healthy)(scheduledRun(2));
    expect(await ledgerRowCounts(db.adminPool, bad)).toEqual({ experiments: 1, decisions: 1, actions: 0, observations: 1 });
    expect(await ledgerRowCounts(db.adminPool, good)).toEqual({ experiments: 1, decisions: 1, actions: 0, observations: 1 });
  }, 240_000);

  it("en ukjent flaggverdi nekter oppstart (kode 1) med kun en fast kode i loggen, og en ugyldig oppbevaring nektes kun når flagget er PÅ", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit:${String(code)}`);
    }) as never);
    for (const value of ["On", "true", "1", "ON", "yes", " on"]) {
      errorLines.length = 0;
      await expect(outcomeLedgerOrExit(db.appPool, "api", { [OUTCOME_LEDGER_FLAG]: value }), value).rejects.toThrow("exit:1");
      const line = JSON.parse(errorLines[0] as string) as { msg: string; problems: string[] };
      expect(line).toMatchObject({ msg: "ev11_outcomes_config_invalid_refusing_to_start", problems: ["ev11_flag_invalid"] });
      expect(errorLines[0]).not.toContain(value === "On" ? '"On"' : `"${value}"`);
    }
    errorLines.length = 0;
    await expect(outcomeLedgerOrExit(db.appPool, "api", { [OUTCOME_LEDGER_FLAG]: "on", JARVIS_EV_OUTCOME_RETENTION_DAYS: "7" })).rejects.toThrow("exit:1");
    expect(JSON.parse(errorLines[0] as string)).toMatchObject({ problems: ["ev11_retention_days_invalid"] });
    expect(exit).toHaveBeenCalledWith(1);
    expect((await outcomeLedgerOrExit(db.appPool, "api", { [OUTCOME_LEDGER_FLAG]: "off", JARVIS_EV_OUTCOME_RETENTION_DAYS: "7" })).enabled).toBe(false);
  });
});
