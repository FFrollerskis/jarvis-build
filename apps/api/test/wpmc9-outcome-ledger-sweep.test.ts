import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SweepFailedError, SweepFailureCollector, failOnSweepFailures,
  type OutcomeLedgerCounts, type OutcomeLedgerReader, type OutcomeRecorderPort, type RunCorrelation
} from "@jarvis/contracts";
import {
  OrgRuntimeError, createOrgRuntime, currentOrgRuntime, installOrgRuntime, isOrgRuntimeInstalled, listBusinessTenantIds,
  type ConnectionFactsQuery, type OrgBaseFacts, type OrgFactsReader, type OrgRuntime, type OrgRuntimeAuditEntry, type SweepConnectionFacts
} from "@jarvis/core";
import { runOutcomeRetention } from "@jarvis/outcome-ledger/writer";
import type pg from "pg";
import { failureCode, projectTenant, type ProjectionRun, type TenantProjectionSummary } from "../src/outcome-ledger-projector.ts";
import {
  OUTCOME_LEDGER_FLAG, OUTCOME_LEDGER_OFF, SWEEP_TENANT_LIMIT, runOutcomeLedgerSweepForAllTenants, startOutcomeLedger,
  type OutcomeLedgerRuntime, type OutcomeLedgerSweepDeps, type OutcomeLedgerSweepSummary
} from "../src/outcome-ledger-wiring.ts";

vi.mock("@jarvis/core", async (importOriginal) => ({ ...(await importOriginal<typeof import("@jarvis/core")>()), listBusinessTenantIds: vi.fn() }));
vi.mock("@jarvis/outcome-ledger/writer", async (importOriginal) => ({ ...(await importOriginal<typeof import("@jarvis/outcome-ledger/writer")>()), runOutcomeRetention: vi.fn() }));
vi.mock("../src/outcome-ledger-projector.ts", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/outcome-ledger-projector.ts")>()), projectTenant: vi.fn() }));

/**
 * WP-MC9a (uten database): EV11-jobben `evolution-outcome-ledger-sweep` som ORDINÆRT fan-out-sveip (`runOutcomeLedgerSweepForAllTenants`, sveipregisterets rad 24). Tre ting bevises her:
 *  1. UTEN installert runtime (flagget AV for MC9, eller før `installOrgRuntime`) er funksjonen BYTE-IDENTISK med `runSweep` fra før MC9a: samme sammendrag, samme logglinjer i samme rekkefølge, samme `console.error`-linjer, samme bokføring i `failures` (fasene `projection` og `retention`)
 *     og samme kall mot føringen og oppbevaringen. Beviset er en sammenligning mot ORAKELET `preMc9RunSweep` nedenfor: den gamle `runSweep`-lukningen fra `16ec0322`, ordrett (bare løftet ut til en funksjon), kjørt på de samme mockene.
 *  2. MED en installert runtime (ekte `createOrgRuntime`, ekte krokene `sweepTargets` og `inOrgRuntime`) følger sveipet org-beslutningen: en ekskludert org kjører verken føring eller oppbevaring og er IKKE en feil; en org hvis fakta ikke kan leses (`enforce`) er en FEIL (`org_runtime`) som telles og logges med den
 *     faste koden alene; `observe` endrer aldri utfallet; en vanlig feil fra kroken kastes videre uendret.
 *  3. Flagget AV: `OUTCOME_LEDGER_OFF` er uendret (fryst, tom no-op, ingen `sweep`), og `runSweep` på en PÅ-runtime er en tynn delegasjon.
 * Hva som er fake her: `listBusinessTenantIds`, `projectTenant` og `runOutcomeRetention` er mockede (som i `wpev11-sweep.test.ts`), poolen, skriveren og leseren er proxyer som kaster ved berøring, og faktaporten og revisjonsporten til runtimen er i minnet (ingen database). Alt annet er ekte:
 * fan-out-funksjonen, `sweepTargets`, `inOrgRuntime`, `orgRuntimeFailure`, avgjørelsen mot det ekte sveipregisteret og `SweepFailureCollector`. Kjøretidsbeviset mot ekte Postgres (alle åtte scenarioer, ekte føring og oppbevaring som runtime-rollen) er `wpmc9-fanout.test.ts`.
 */
const NAME = "evolution-outcome-ledger-sweep";
const RETENTION_DAYS = 90;
const MARKER = "SECRET_MARKER_aldri_i_logg";

const touched = (name: string): object => new Proxy({}, { get: () => { throw new Error(`${name}_touched`); } });
const NO_POOL = touched("pool") as unknown as pg.Pool;
const NO_RECORDER = touched("recorder") as unknown as OutcomeRecorderPort;
const emptyCounts = (): OutcomeLedgerCounts => ({ experiments_by_status: { registered: 0, running: 0, closed: 0, aborted: 0 }, decisions: 0, actions: 0, observations: 0, claims_by_domain_method: [], last_registered_at: null, truncated: false });
const READER: OutcomeLedgerReader = {
  counts: async () => emptyCounts(),
  decisionTree: async () => { throw new Error("must_not_be_called"); },
  listByCursor: async () => { throw new Error("must_not_be_called"); },
  trackRecord: async () => { throw new Error("must_not_be_called"); }
};

const listTenants = vi.mocked(listBusinessTenantIds);
const project = vi.mocked(projectTenant);
const retention = vi.mocked(runOutcomeRetention);

// Tellerne er parvis ULIKE og ikke 0 (kandidater 3, føringer 2, ikke-representerbare 1; nye rader 1/2/3/4; slettet 1/2/3/4), så en kryssbundet teller (f.eks. handlinger lagt til beslutninger) gir et annet sammendrag enn orakelet.
const projection = (tenant: string, over: Partial<TenantProjectionSummary> = {}): TenantProjectionSummary => ({
  tenant_id: tenant, candidates: 3, capped: false, projected: 2, skipped: { design_changed: 1 }, observations_unrepresentable: 1, rows_new: { experiments: 1, decisions: 2, observations: 3, status_advances: 4 }, failed: 0, first_failure_code: null, ...over
});
const swept = (tenant: string, over: Partial<Awaited<ReturnType<typeof runOutcomeRetention>>> = {}): Awaited<ReturnType<typeof runOutcomeRetention>> => ({
  tenant_id: tenant, decisions_deleted: 1, actions_deleted: 2, observations_deleted: 3, experiments_deleted: 4, more_pending: false, ...over
});

const logLines: Array<Record<string, unknown>> = [];
let errorLines: string[] = [];
const sweepDeps = (): OutcomeLedgerSweepDeps => ({ pool: NO_POOL, recorder: NO_RECORDER, reader: READER, retentionDays: RETENTION_DAYS, log: (line) => void logLines.push(line) });

const RUN: RunCorrelation = { task_id: `sched:${NAME}:2026-12-16`, trace_id: `sched-${NAME}-2026-12-16-a1` };

let release: () => void = () => undefined;
beforeEach(() => {
  listTenants.mockReset();
  project.mockReset();
  retention.mockReset();
  logLines.length = 0;
  errorLines = [];
  vi.spyOn(console, "error").mockImplementation((line?: unknown) => { errorLines.push(String(line)); });
});
afterEach(() => {
  release();
  release = () => undefined;
  vi.restoreAllMocks();
  expect(isOrgRuntimeInstalled()).toBe(false);
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// 1. Uten runtime: byte-identisk med før MC9a
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * ORAKELET: `runSweep`-lukningen slik den stod i `startOutcomeLedger` på `16ec0322` (før WP-MC9a), ordrett, bare løftet ut til en funksjon som tar det lukningen fanget (`pool`, `retentionDays`, `log`, og `deps` = `{ pool, recorder, reader }`).
 * Den bruker `listBusinessTenantIds` direkte (ingen `sweepTargets`) og har ingen `inOrgRuntime` rundt kroppen: akkurat slik jobben var før MC9a.
 */
async function preMc9RunSweep(sweep: OutcomeLedgerSweepDeps, failures?: SweepFailureCollector, run?: RunCorrelation): Promise<OutcomeLedgerSweepSummary> {
  const { pool, retentionDays, log } = sweep;
  const deps = { pool: sweep.pool, recorder: sweep.recorder, reader: sweep.reader };
  const correlation = run ?? { task_id: `sched:${NAME}:manual`, trace_id: `sched-${NAME}-manual` };
  const projectionRun: ProjectionRun = { task_id: correlation.task_id, session_id: correlation.trace_id };
  const tenants = await listBusinessTenantIds(pool, 200);
  const skipped: Record<string, number> = {};
  const sums = { candidates: 0, projected: 0, capped: 0, unrepresentable: 0, failedTenants: 0, morePending: false };
  const rows = { experiments: 0, decisions: 0, observations: 0, status_advances: 0 };
  const deleted = { decisions: 0, actions: 0, observations: 0, experiments: 0 };
  for (const tenantId of tenants) {
    let failed = false;
    try {
      const done = await projectTenant(deps, tenantId, projectionRun, { retention_days: retentionDays });
      sums.candidates += done.candidates;
      sums.projected += done.projected;
      if (done.capped) sums.capped += 1;
      sums.unrepresentable += done.observations_unrepresentable;
      rows.experiments += done.rows_new.experiments;
      rows.decisions += done.rows_new.decisions;
      rows.observations += done.rows_new.observations;
      rows.status_advances += done.rows_new.status_advances;
      for (const [reason, count] of Object.entries(done.skipped)) skipped[reason] = (skipped[reason] ?? 0) + count;
      if (done.failed > 0) {
        failed = true;
        failures?.record(tenantId, new Error(`projection_failed:${done.first_failure_code ?? "error"}`), "projection");
        console.error(JSON.stringify({ msg: "ev11_outcomes_projection_failed", failed: done.failed, code: done.first_failure_code ?? "error" }));
      }
    } catch (error) {
      failed = true;
      const code = failureCode(error);
      failures?.record(tenantId, new Error(`projection_failed:${code}`), "projection");
      console.error(JSON.stringify({ msg: "ev11_outcomes_projection_failed", failed: 1, code }));
    }
    try {
      const swept = await runOutcomeRetention(pool, { tenant_id: tenantId, retention_days: retentionDays });
      deleted.decisions += swept.decisions_deleted;
      deleted.actions += swept.actions_deleted;
      deleted.observations += swept.observations_deleted;
      deleted.experiments += swept.experiments_deleted;
      if (swept.more_pending) sums.morePending = true;
    } catch (error) {
      failed = true;
      const code = failureCode(error);
      failures?.record(tenantId, new Error(`retention_failed:${code}`), "retention");
      console.error(JSON.stringify({ msg: "ev11_outcomes_retention_failed", code }));
    }
    if (failed) sums.failedTenants += 1;
  }
  const summary: OutcomeLedgerSweepSummary = {
    tenants: tenants.length, failed_tenants: sums.failedTenants, candidates: sums.candidates, projected: sums.projected, capped_tenants: sums.capped, observations_unrepresentable: sums.unrepresentable,
    skipped, rows_new: rows, deleted, retention_more_pending: sums.morePending
  };
  log({ msg: "ev11_outcomes_sweep_completed", ...summary });
  return summary;
}

interface Captured {
  readonly outcome: string;
  readonly log: string[];
  readonly errors: string[];
  readonly failures: ReadonlyArray<{ readonly tenant_id: string; readonly scope?: string; readonly error: string }>;
  readonly list: unknown[];
  readonly projectCalls: unknown[];
  readonly retentionCalls: unknown[];
}

type SweepFn = (deps: OutcomeLedgerSweepDeps, failures?: SweepFailureCollector, run?: RunCorrelation) => Promise<OutcomeLedgerSweepSummary>;

/** Kjører `fn` på de nåværende mockene og fanger ALT som kan observeres utenfra, i rekkefølge. */
async function capture(fn: SweepFn, options: { collector?: boolean; run?: RunCorrelation } = {}): Promise<Captured> {
  listTenants.mockClear();
  project.mockClear();
  retention.mockClear();
  logLines.length = 0;
  errorLines.length = 0;
  const failures = new SweepFailureCollector();
  let outcome: string;
  try {
    outcome = `ok:${JSON.stringify(await fn(sweepDeps(), options.collector === false ? undefined : failures, options.run))}`;
  } catch (error) {
    outcome = `rejected:${(error as Error).message}`;
  }
  return {
    outcome, log: logLines.map((l) => JSON.stringify(l)), errors: [...errorLines], failures: failures.failures.map((f) => ({ ...f })), list: listTenants.mock.calls.map((c) => c[1]),
    projectCalls: project.mock.calls.map((c) => [c[1], c[2], c[3]]), retentionCalls: retention.mock.calls.map((c) => c[1])
  };
}

interface Scenario {
  readonly title: string;
  readonly list: string[] | Error;
  readonly project?: (tenant: string) => TenantProjectionSummary | Error;
  readonly retention?: (tenant: string) => Awaited<ReturnType<typeof runOutcomeRetention>> | Error;
  readonly options?: { collector?: boolean; run?: RunCorrelation };
  /** Hva oraklet MÅ ha gjort (så sammenligningen aldri består tomt). */
  readonly oracle: (captured: Captured) => void;
}

const secretError = (code: string): Error => Object.assign(new Error(`connect failed ${MARKER}`), { code });
const REASON_ERROR = (sqlstate: string): Error => Object.assign(new Error(`serialization ${MARKER}`), { reason: "ledger_unavailable", sqlstate, name: "OutcomeLedgerError" });

const SCENARIOS: readonly Scenario[] = [
  {
    title: "en ren kjøring over tre tenanter",
    list: ["t-a", "t-b", "t-c"],
    oracle: (c) => {
      expect(c.projectCalls).toHaveLength(3);
      expect(c.retentionCalls).toHaveLength(3);
      expect(c.failures).toEqual([]);
      expect(c.errors).toEqual([]);
      expect(c.log).toHaveLength(1);
      // Hver teller summeres fra SITT felt (tre tenanter): ingen er bundet til et annet.
      expect(JSON.parse(c.log[0] ?? "{}")).toMatchObject({
        tenants: 3, failed_tenants: 0, candidates: 9, projected: 6, capped_tenants: 0, observations_unrepresentable: 3, skipped: { design_changed: 3 },
        rows_new: { experiments: 3, decisions: 6, observations: 9, status_advances: 12 }, deleted: { decisions: 3, actions: 6, observations: 9, experiments: 12 }, retention_more_pending: false
      });
    }
  },
  {
    title: "blandede feil: føring som kaster, føring som melder feilede kilder, oppbevaring som kaster, begge i samme tenant",
    list: ["t-a", "t-b", "t-c", "t-d"],
    project: (t) => (t === "t-b" ? secretError("08006") : t === "t-c" ? projection(t, { failed: 2, first_failure_code: "ledger_unavailable/pg_57014", projected: 0 }) : t === "t-d" ? secretError("57P01") : projection(t)),
    retention: (t) => (t === "t-c" || t === "t-d" ? REASON_ERROR("40001") : swept(t)),
    oracle: (c) => {
      expect(c.failures.map((f) => `${f.tenant_id}/${f.scope}`)).toEqual(["t-b/projection", "t-c/projection", "t-c/retention", "t-d/projection", "t-d/retention"]);
      expect(c.errors).toHaveLength(5);
      expect(JSON.parse(c.log[0] ?? "{}")).toMatchObject({ msg: "ev11_outcomes_sweep_completed", tenants: 4, failed_tenants: 3 });
    }
  },
  {
    title: "taket, etterslepet og hoppe-årsakene summeres på tvers av tenanter",
    list: ["t-a", "t-b"],
    project: (t) => (t === "t-a" ? projection(t, { capped: true, observations_unrepresentable: 3, skipped: { no_control: 2, design_changed: 1 } }) : projection(t, { skipped: { no_control: 1, rejected_secret_detected: 4 } })),
    retention: (t) => swept(t, { more_pending: t === "t-b" }),
    oracle: (c) => {
      expect(c.outcome).toContain("\"capped_tenants\":1");
      expect(c.outcome).toContain("\"retention_more_pending\":true");
      expect(c.outcome).toContain("\"skipped\":{\"no_control\":3,\"design_changed\":1,\"rejected_secret_detected\":4}");
    }
  },
  {
    title: "ingen forretnings-tenant",
    list: [],
    oracle: (c) => {
      expect(c.projectCalls).toEqual([]);
      expect(c.retentionCalls).toEqual([]);
      expect(c.log).toHaveLength(1);
    }
  },
  {
    title: "kjøringens korrelasjon følger med (task_id fra planleggeren, session_id = forsøkets trace_id)",
    list: ["t-a"],
    options: { run: RUN },
    oracle: (c) => expect(c.projectCalls).toEqual([["t-a", { task_id: RUN.task_id, session_id: RUN.trace_id }, { retention_days: RETENTION_DAYS }]])
  },
  {
    title: "uten planlegger: den faste manuelle korrelasjonen",
    list: ["t-a"],
    oracle: (c) => expect(c.projectCalls).toEqual([["t-a", { task_id: `sched:${NAME}:manual`, session_id: `sched-${NAME}-manual` }, { retention_days: RETENTION_DAYS }]])
  },
  {
    title: "uten feilsamler: samme tellere og logglinjer, ingenting å bokføre",
    list: ["t-a", "t-b"],
    project: (t) => (t === "t-a" ? secretError("08006") : projection(t)),
    options: { collector: false },
    oracle: (c) => {
      expect(c.failures).toEqual([]);
      expect(c.outcome).toContain("\"failed_tenants\":1");
      expect(c.errors).toHaveLength(1);
    }
  },
  {
    title: "tenant-listen kan ikke hentes: hele jobben feiler med samme feil og ingenting annet kjøres",
    list: new Error("enumeration_failed"),
    oracle: (c) => {
      expect(c.outcome).toBe("rejected:enumeration_failed");
      expect(c.projectCalls).toEqual([]);
      expect(c.log).toEqual([]);
    }
  }
];

function arrange(s: Scenario): void {
  if (s.list instanceof Error) listTenants.mockRejectedValue(s.list);
  else listTenants.mockResolvedValue(s.list);
  project.mockImplementation(async (_deps, tenant) => {
    const out = (s.project ?? ((t: string) => projection(t)))(tenant);
    if (out instanceof Error) throw out;
    return out;
  });
  retention.mockImplementation(async (_pool, options) => {
    const out = (s.retention ?? ((t: string) => swept(t)))(options.tenant_id);
    if (out instanceof Error) throw out;
    return out;
  });
}

describe("WP-MC9a: uten installert runtime er sveipet byte-identisk med `runSweep` fra før MC9a (orakel: den gamle lukningen, ordrett)", () => {
  it.each(SCENARIOS.map((s) => [s.title, s] as const))("%s", async (_title, s) => {
    arrange(s);
    const before = await capture(preMc9RunSweep, s.options);
    s.oracle(before);
    const now = await capture(runOutcomeLedgerSweepForAllTenants, s.options);
    expect(now).toEqual(before);
    // Krokene er rene gjennomløp uten runtime: nøyaktig ÉN listing (med taket 200), og ingen av dem rører noe annet enn det den gamle jobben rørte.
    expect(now.list).toEqual([SWEEP_TENANT_LIMIT]);
    expect(SWEEP_TENANT_LIMIT).toBe(200);
  });

  it("føringen får de samme portene som før (`pool`, skriveren og leseren), og ingen konteksten lekker inn i kroppen når ingen runtime er installert", async () => {
    const seen: Array<{ tenant: string; ctx: unknown; pool: unknown; recorder: unknown; reader: unknown }> = [];
    listTenants.mockResolvedValue(["t-a", "t-b"]);
    project.mockImplementation(async (deps, tenant) => {
      seen.push({ tenant, ctx: currentOrgRuntime(), pool: deps.pool, recorder: deps.recorder, reader: deps.reader });
      return projection(tenant);
    });
    retention.mockImplementation(async (_pool, options) => swept(options.tenant_id));
    await runOutcomeLedgerSweepForAllTenants(sweepDeps());
    expect(seen.map((s) => s.tenant)).toEqual(["t-a", "t-b"]);
    for (const s of seen) {
      expect(s.ctx).toBeUndefined();
      expect(s.pool).toBe(NO_POOL);
      expect(s.recorder).toBe(NO_RECORDER);
      expect(s.reader).toBe(READER);
    }
    expect(retention.mock.calls).toHaveLength(2);
    for (const call of retention.mock.calls) expect(call[0]).toBe(NO_POOL); // `toBe`: proxyen kaster ved en dyp sammenligning
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// 2. Med runtime
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

const OWNER_CONTROLLED: OrgBaseFacts = { tenant_kind: "business", profile: { ownership_relation: "owner_controlled", lifecycle_state: "active" } };
const EXTERNAL: OrgBaseFacts = { tenant_kind: "business", profile: { ownership_relation: "external", lifecycle_state: "active" } };
const NO_PROFILE: OrgBaseFacts = { tenant_kind: "business", profile: null };

/** Faktaporten i minnet: en tenant uten oppføring kan ikke leses (feilteksten bærer en markør som aldri må dukke opp i loggen, feilsamleren eller en feilmelding). */
class MemoryFacts implements OrgFactsReader {
  constructor(private readonly orgs: Readonly<Record<string, OrgBaseFacts | undefined>>, private readonly external: readonly string[] = []) {}

  async readOrg(tenantId: string): Promise<OrgBaseFacts> {
    const facts = this.orgs[tenantId];
    if (facts === undefined) throw new Error(`facts_read_failed ${MARKER}`);
    return facts;
  }

  async readExternalOwnerTenants(ownerTenants: readonly string[]): Promise<readonly string[]> {
    return this.external.filter((t) => ownerTenants.includes(t));
  }

  async readConnections(_query: ConnectionFactsQuery): Promise<SweepConnectionFacts> {
    throw new Error("readConnections_skal_ikke_kalles");
  }
}

const audits: OrgRuntimeAuditEntry[] = [];

function install(mode: "observe" | "enforce", facts: OrgFactsReader, ownerTenants: readonly string[] = []): OrgRuntime {
  audits.length = 0;
  const runtime = createOrgRuntime({ pool: NO_POOL, mode, environment: "prod", ownerTenants, connectionsMode: "off", facts, audit: { record: async (entry) => void audits.push(entry) }, signals: { emit: () => undefined }, cacheTtlMs: 0, log: () => undefined });
  release = installOrgRuntime(runtime);
  return runtime;
}

interface BodySeen {
  readonly step: "projection" | "retention";
  readonly tenant: string;
  readonly ctx: ReturnType<typeof currentOrgRuntime>;
}

/** Mockene noterer tenanten og orgens kontekst i det øyeblikket kroppen kjører (føring og oppbevaring hver for seg). */
function recordBodies(over: { project?: (tenant: string) => TenantProjectionSummary | Error } = {}): BodySeen[] {
  const seen: BodySeen[] = [];
  project.mockImplementation(async (_deps, tenant) => {
    seen.push({ step: "projection", tenant, ctx: currentOrgRuntime() });
    const out = (over.project ?? ((t: string) => projection(t)))(tenant);
    if (out instanceof Error) throw out;
    return out;
  });
  retention.mockImplementation(async (_pool, options) => {
    seen.push({ step: "retention", tenant: options.tenant_id, ctx: currentOrgRuntime() });
    return swept(options.tenant_id);
  });
  return seen;
}

const tenantsOf = (seen: readonly BodySeen[], step: BodySeen["step"]): string[] => seen.filter((s) => s.step === step).map((s) => s.tenant);

describe("WP-MC9a: med en installert runtime følger sveipet org-beslutningen (ekte krokene `sweepTargets` og `inOrgRuntime`)", () => {
  const FACTS = { "t-own": OWNER_CONTROLLED, "t-ext": EXTERNAL, "t-none": NO_PROFILE } as const;
  const LIST = ["t-own", "t-ext", "t-none"];

  /** Basislinjen: det sveipet gir uten runtime for samme data (sammendraget skal være identisk i `observe` og i `enforce` uten ekskludering). */
  async function baseline(): Promise<{ summary: string; log: string[] }> {
    listTenants.mockResolvedValue(LIST);
    recordBodies();
    const captured = await capture(runOutcomeLedgerSweepForAllTenants, { run: RUN });
    return { summary: captured.outcome, log: captured.log };
  }

  it("enforce: et org-internt sveip går til ALLE tre (eierkontrollert, ekstern og uten profil), hver krop kjører i sin EGEN orgs kontekst (ingen kapabiliteter), ingen revisjonsrad, identisk med uten runtime", async () => {
    const base = await baseline();
    const runtime = install("enforce", new MemoryFacts(FACTS));
    const plan = vi.spyOn(runtime, "plan");
    const admit = vi.spyOn(runtime, "admit");
    listTenants.mockResolvedValue(LIST);
    const seen = recordBodies();
    const captured = await capture(runOutcomeLedgerSweepForAllTenants, { run: RUN });
    expect(captured.outcome).toBe(base.summary);
    expect(captured.log).toEqual(base.log);
    expect(tenantsOf(seen, "projection")).toEqual(LIST);
    expect(tenantsOf(seen, "retention")).toEqual(LIST);
    for (const s of seen) {
      expect(s.ctx, `${s.step} ${s.tenant}`).toEqual({ tenant_id: s.tenant, environment: "prod", job_class: "scheduled", job_id: NAME, capability: { sweep: NAME, connector_ids: [] } });
    }
    expect(audits).toEqual([]);
    expect(captured.failures).toEqual([]);
    expect(captured.errors).toEqual([]);
    // Begge håndhevingspunktene, med sveipets EGET navn: listen planlegges ÉN gang, og hver tenant avgjøres ÉN gang til per iterasjon.
    expect(plan.mock.calls).toEqual([[NAME, LIST]]);
    expect(admit.mock.calls).toEqual(LIST.map((t) => [NAME, t]));
    expect(currentOrgRuntime()).toBeUndefined();
  });

  it("enforce, A6 (en ekstern org står i owner_tenants): orgen står utenfor listen, hverken føring eller oppbevaring kjører for den, den er IKKE en feil, og én revisjonsrad (med `retention: true`) bærer fortellingen", async () => {
    install("enforce", new MemoryFacts(FACTS, ["t-ext"]), ["t-own", "t-ext"]);
    listTenants.mockResolvedValue(LIST);
    const seen = recordBodies();
    const failures = new SweepFailureCollector();
    const summary = await runOutcomeLedgerSweepForAllTenants(sweepDeps(), failures, RUN);
    expect(tenantsOf(seen, "projection")).toEqual(["t-own", "t-none"]);
    expect(tenantsOf(seen, "retention")).toEqual(["t-own", "t-none"]);
    expect(summary).toMatchObject({ tenants: 2, failed_tenants: 0, candidates: 6, projected: 4, deleted: { decisions: 2, actions: 4, observations: 6, experiments: 8 } });
    expect(failures.failures).toEqual([]);
    expect(errorLines).toEqual([]);
    expect(audits).toEqual([{ tenant_id: "t-ext", type: "org_runtime.fanout_excluded", sweep: NAME, code: "external_tenant_in_owner_tenants", mode: "enforce", environment: "prod", retention: true }]);
    // `failOnSweepFailures` (slik main.ts kaller jobben): en ekskludert org gir ingen feil.
    audits.length = 0;
    await expect(failOnSweepFailures(NAME, (collector) => runOutcomeLedgerSweepForAllTenants(sweepDeps(), collector, RUN))).resolves.toBeUndefined();
  });

  it("enforce, A6 ETTER at listen er bygd (orgen ble ekstern i owner_tenants mellom listingen og iterasjonen): orgen står i listen, men kroppen kjører aldri for den (`ran: false` fra `inOrgRuntime`); den er IKKE en feil, telles ikke som feilet, og de andre behandles som vanlig", async () => {
    const real = new MemoryFacts(FACTS, ["t-ext"]);
    let listed = false;
    // En utdatert liste: A6-funnet er ikke gjort når `sweepTargets` planlegger (alle tre kommer med), men er gjort når hver tenant avgjøres på nytt i `inOrgRuntime`.
    const stale: OrgFactsReader = {
      readOrg: (tenantId) => real.readOrg(tenantId),
      readExternalOwnerTenants: (ownerTenants) => (listed ? real.readExternalOwnerTenants(ownerTenants) : Promise.resolve([])),
      readConnections: (query) => real.readConnections(query)
    };
    const runtime = install("enforce", stale, ["t-own", "t-ext"]);
    const planOriginal = runtime.plan.bind(runtime);
    vi.spyOn(runtime, "plan").mockImplementation(async (sweep, legacy) => {
      const planned = await planOriginal(sweep, legacy);
      listed = true;
      return planned;
    });
    const admit = vi.spyOn(runtime, "admit");
    listTenants.mockResolvedValue(LIST);
    const seen = recordBodies();
    const failures = new SweepFailureCollector();
    const summary = await runOutcomeLedgerSweepForAllTenants(sweepDeps(), failures, RUN);
    expect(admit.mock.calls).toEqual(LIST.map((t) => [NAME, t])); // alle tre stod i den planlagte listen og avgjøres på nytt per iterasjon
    expect(tenantsOf(seen, "projection")).toEqual(["t-own", "t-none"]);
    expect(tenantsOf(seen, "retention")).toEqual(["t-own", "t-none"]);
    expect(summary).toMatchObject({ tenants: 3, failed_tenants: 0, candidates: 6, projected: 4, deleted: { decisions: 2, actions: 4, observations: 6, experiments: 8 } });
    expect(failures.failures).toEqual([]);
    expect(errorLines).toEqual([]);
    expect(audits).toEqual([{ tenant_id: "t-ext", type: "org_runtime.fanout_excluded", sweep: NAME, code: "external_tenant_in_owner_tenants", mode: "enforce", environment: "prod", retention: true }]);
  });

  it("observe, A6: ville blitt ekskludert, men kjører likevel; sammendrag og logglinjer er identiske med uten runtime, og revisjonsraden sier `would_exclude`", async () => {
    const base = await baseline();
    install("observe", new MemoryFacts(FACTS, ["t-ext"]), ["t-own", "t-ext"]);
    listTenants.mockResolvedValue(LIST);
    const seen = recordBodies();
    const captured = await capture(runOutcomeLedgerSweepForAllTenants, { run: RUN });
    expect(captured.outcome).toBe(base.summary);
    expect(captured.log).toEqual(base.log);
    expect(tenantsOf(seen, "projection")).toEqual(LIST);
    expect(tenantsOf(seen, "retention")).toEqual(LIST);
    for (const s of seen) expect(s.ctx?.tenant_id).toBe(s.tenant);
    expect(audits).toEqual([{ tenant_id: "t-ext", type: "org_runtime.would_exclude", sweep: NAME, code: "external_tenant_in_owner_tenants", mode: "observe", environment: "prod", retention: true }]);
    expect(captured.failures).toEqual([]);
  });

  it("enforce, en orgs fakta kan ikke leses: kroppen kjører ALDRI for den (fail closed), feilen bokføres i sveipets egen kanal (`org_runtime`), telles i `failed_tenants`, og de andre tenantene behandles som vanlig", async () => {
    install("enforce", new MemoryFacts({ "t-own": OWNER_CONTROLLED, "t-none": NO_PROFILE }));
    listTenants.mockResolvedValue(LIST);
    const seen = recordBodies();
    const failures = new SweepFailureCollector();
    const summary = await runOutcomeLedgerSweepForAllTenants(sweepDeps(), failures, RUN);
    expect(tenantsOf(seen, "projection")).toEqual(["t-own", "t-none"]);
    expect(tenantsOf(seen, "retention")).toEqual(["t-own", "t-none"]);
    expect(summary).toMatchObject({ tenants: 3, failed_tenants: 1 });
    expect(failures.failures).toEqual([{ tenant_id: "t-ext", scope: "org_runtime", error: "org_runtime_error: org_facts_unavailable" }]);
    expect(errorLines.map((l) => JSON.parse(l) as unknown)).toEqual([{ msg: "ev11_outcomes_org_runtime_failed", code: "org_facts_unavailable" }]);
    // Hverken feilteksten fra faktaporten, markøren eller tenant-id-en når loggen, `console.error` eller sammendragsloggen.
    expect(JSON.stringify([errorLines, logLines])).not.toContain(MARKER);
    expect(JSON.stringify([errorLines, logLines])).not.toContain("t-ext");
    expect(audits).toEqual([]);
    // `failOnSweepFailures` eskalerer (D-442) ETTER at alle tenanter er forsøkt, med kun den lukkede koden i meldingen.
    const error = await failOnSweepFailures(NAME, (collector) => runOutcomeLedgerSweepForAllTenants(sweepDeps(), collector, RUN)).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(SweepFailedError);
    expect((error as SweepFailedError).message).toBe(`${NAME}: 1 tenant-feil (t-ext/org_runtime: org_runtime_error: org_facts_unavailable)`);
    expect(JSON.stringify((error as SweepFailedError).message)).not.toContain(MARKER);
  });

  it("enforce uten feilsamler: en org uten lesbare fakta er fortsatt en feil i tellerne, og ingenting kaster", async () => {
    install("enforce", new MemoryFacts({ "t-own": OWNER_CONTROLLED, "t-none": NO_PROFILE }));
    listTenants.mockResolvedValue(LIST);
    recordBodies();
    const summary = await runOutcomeLedgerSweepForAllTenants(sweepDeps());
    expect(summary).toMatchObject({ tenants: 3, failed_tenants: 1 });
  });

  it("observe, en orgs fakta kan ikke leses: utfallet endres ikke (alle tre kjører, ingen feil, sammendraget er det samme som uten runtime)", async () => {
    const base = await baseline();
    install("observe", new MemoryFacts({ "t-own": OWNER_CONTROLLED, "t-none": NO_PROFILE }));
    listTenants.mockResolvedValue(LIST);
    const seen = recordBodies();
    const captured = await capture(runOutcomeLedgerSweepForAllTenants, { run: RUN });
    expect(captured.outcome).toBe(base.summary);
    expect(captured.log).toEqual(base.log);
    expect(tenantsOf(seen, "projection")).toEqual(LIST);
    expect(captured.failures).toEqual([]);
    expect(captured.errors).toEqual([]);
  });

  it("kroppens egne feil beholder fasene `projection` og `retention` også under en runtime (kroppen fanger sine egne; `org_runtime` er kun for kroken), og stopper aldri de andre", async () => {
    install("enforce", new MemoryFacts(FACTS));
    listTenants.mockResolvedValue(LIST);
    const seen = recordBodies({ project: (t) => (t === "t-ext" ? secretError("08006") : projection(t)) });
    retention.mockImplementation(async (_pool, options) => {
      seen.push({ step: "retention", tenant: options.tenant_id, ctx: currentOrgRuntime() });
      if (options.tenant_id === "t-none") throw REASON_ERROR("40001");
      return swept(options.tenant_id);
    });
    const failures = new SweepFailureCollector();
    const summary = await runOutcomeLedgerSweepForAllTenants(sweepDeps(), failures, RUN);
    expect(failures.failures).toEqual([
      { tenant_id: "t-ext", scope: "projection", error: "projection_failed:pg_08006" },
      { tenant_id: "t-none", scope: "retention", error: "retention_failed:ledger_unavailable/pg_40001" }
    ]);
    expect(summary).toMatchObject({ tenants: 3, failed_tenants: 2 });
    expect(tenantsOf(seen, "retention")).toEqual(LIST); // oppbevaringen kjører også når føringen feilet
    expect(JSON.stringify([errorLines, logLines, failures.failures])).not.toContain(MARKER);
  });

  describe("en runtime som kaster fra kroken", () => {
    const hostile = (admit: OrgRuntime["admit"]): OrgRuntime => ({
      mode: "enforce",
      environment: "prod",
      plan: async (sweep: string, legacy: readonly string[]) => ({ sweep, mode: "enforce", targets: [...legacy], excluded: [], unavailable: [] }),
      admit,
      contextFor: () => { throw new Error("contextFor_skal_ikke_nås"); }
    } as unknown as OrgRuntime);

    it("en TYPET runtime-feil bokføres og logges kun med den faste koden: aldri `.message` eller `.stack` (her satt til en markør)", async () => {
      const tampered = Object.assign(new OrgRuntimeError("org_facts_unavailable"), { message: `boom ${MARKER}`, stack: `Error: stack ${MARKER}` });
      release = installOrgRuntime(hostile(async () => { throw tampered; }));
      listTenants.mockResolvedValue(["t-a"]);
      const seen = recordBodies();
      const summary = await runOutcomeLedgerSweepForAllTenants(sweepDeps(), new SweepFailureCollector(), RUN);
      expect(seen).toEqual([]);
      expect(summary).toMatchObject({ tenants: 1, failed_tenants: 1 });
      // Linjen er nøyaktig meldingen og koden, ingenting annet.
      expect(errorLines).toEqual([JSON.stringify({ msg: "ev11_outcomes_org_runtime_failed", code: "org_facts_unavailable" })]);
      expect(JSON.stringify([errorLines, logLines])).not.toContain(MARKER);
    });

    it("en vanlig feil fra kroken går ut av sveipet uendret (kroken gjør aldri en gammel feil om til en bokført org-feil eller en stille hopp-over): ingenting bokføres, ingen krop kjørte, sammendraget logges ikke", async () => {
      release = installOrgRuntime(hostile(async () => { throw new Error("hook_boom"); }));
      listTenants.mockResolvedValue(["t-a", "t-b"]);
      const seen = recordBodies();
      const failures = new SweepFailureCollector();
      await expect(runOutcomeLedgerSweepForAllTenants(sweepDeps(), failures, RUN)).rejects.toThrow("hook_boom");
      expect(failures.failures).toEqual([]);
      expect(seen).toEqual([]);
      expect(errorLines).toEqual([]);
      expect(logLines).toEqual([]);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// 3. Flagget AV og `runSweep`
// ---------------------------------------------------------------------------------------------------------------------------------------------------------

describe("WP-MC9a: flagget AV er uendret, og `runSweep` på en PÅ-runtime er en tynn delegasjon", () => {
  const ON = { [OUTCOME_LEDGER_FLAG]: "on", JARVIS_EV_OUTCOME_RETENTION_DAYS: String(RETENTION_DAYS) } as const;
  const startOn = async (): Promise<OutcomeLedgerRuntime> => startOutcomeLedger({ pool: NO_POOL, processKind: "api", env: ON, reader: READER, recorder: NO_RECORDER, log: (line) => void logLines.push(line) });

  it("AV: kjøringen er fryst, har ingen jobb eller seksjon, har ingen `sweep` (så main.ts aldri kan nå en AV-jobb), og `runSweep` er en tom no-op som aldri leser noe", async () => {
    expect(Object.isFrozen(OUTCOME_LEDGER_OFF)).toBe(true);
    expect(OUTCOME_LEDGER_OFF).toMatchObject({ enabled: false, retention_days: null, section: undefined });
    expect("sweep" in OUTCOME_LEDGER_OFF).toBe(false);
    const summary = await OUTCOME_LEDGER_OFF.runSweep(new SweepFailureCollector(), RUN);
    expect(JSON.stringify(summary)).toBe(JSON.stringify({
      tenants: 0, failed_tenants: 0, candidates: 0, projected: 0, capped_tenants: 0, observations_unrepresentable: 0, skipped: {},
      rows_new: { experiments: 0, decisions: 0, observations: 0, status_advances: 0 }, deleted: { decisions: 0, actions: 0, observations: 0, experiments: 0 }, retention_more_pending: false
    }));
    expect(listTenants).not.toHaveBeenCalled();
    expect(project).not.toHaveBeenCalled();
    expect(retention).not.toHaveBeenCalled();
    expect(logLines).toEqual([]);
    expect(errorLines).toEqual([]);
    for (const env of [{}, { [OUTCOME_LEDGER_FLAG]: "" }, { [OUTCOME_LEDGER_FLAG]: "off" }]) {
      await expect(startOutcomeLedger({ pool: NO_POOL, processKind: "api", env })).resolves.toBe(OUTCOME_LEDGER_OFF);
    }
  });

  it("PÅ: kjøringen bærer nøyaktig de porter sveipet trenger (`sweep`), og `runSweep(failures, run)` gir det samme som å kalle fan-out-funksjonen med dem (sammendrag, logglinjer, feilbokføring, kall)", async () => {
    const rt = await startOn();
    if (!rt.enabled) throw new Error("expected_enabled_runtime");
    expect(Object.keys(rt.sweep).sort()).toEqual(["log", "pool", "reader", "recorder", "retentionDays"]);
    expect(rt.sweep.retentionDays).toBe(RETENTION_DAYS);
    expect(rt.sweep.pool).toBe(NO_POOL);
    expect(rt.sweep.recorder).toBe(NO_RECORDER);
    expect(rt.sweep.reader).toBe(READER);
    expect(rt.retention_days).toBe(RETENTION_DAYS);
    logLines.length = 0; // oppstartslinjen (`ev11_outcomes_enabled`) hører ikke til sammenligningen
    const scenario = SCENARIOS[1] as Scenario;
    arrange(scenario);
    const viaFunction = await capture(runOutcomeLedgerSweepForAllTenants, { run: RUN });
    // Samme kjøring gjennom `runSweep`: `capture` bygger sine egne deps, så denne siste kjøringen går gjennom PÅ-runtimen sin egen `sweep` og `log`.
    listTenants.mockClear(); project.mockClear(); retention.mockClear();
    errorLines.length = 0;
    logLines.length = 0;
    const failures = new SweepFailureCollector();
    const summary = await rt.runSweep(failures, RUN);
    expect(`ok:${JSON.stringify(summary)}`).toBe(viaFunction.outcome);
    expect(logLines.map((l) => JSON.stringify(l))).toEqual(viaFunction.log);
    expect(errorLines).toEqual(viaFunction.errors);
    expect(failures.failures.map((f) => ({ ...f }))).toEqual(viaFunction.failures);
    expect(project.mock.calls.map((c) => [c[1], c[2], c[3]])).toEqual(viaFunction.projectCalls);
    expect(retention.mock.calls.map((c) => c[1])).toEqual(viaFunction.retentionCalls);
    expect(listTenants.mock.calls.map((c) => c[1])).toEqual([SWEEP_TENANT_LIMIT]);
  });
});
