// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import {
  OUTCOME_LEARNABLE_SPACES,
  type OutcomeClaimCounts,
  type OutcomeLearnableSpace,
  type OutcomeLedgerCounts,
  type OutcomeLedgerReader,
  type OutcomeRecorderPort,
  type RunCorrelation,
  type SweepFailureCollector
} from "@jarvis/contracts";
import { inOrgRuntime, listBusinessTenantIds, orgRuntimeFailure, sweepTargets } from "@jarvis/core";
import type { EvolutionSection } from "@jarvis/executive";
import { PgOutcomeLedgerReader, retentionDaysFromEnv, type OutcomeSuccessTaskReader } from "@jarvis/outcome-ledger";
import { OutcomeRecorder, runOutcomeRetention } from "@jarvis/outcome-ledger/writer";
import type { EvolutionContext } from "./evolution-source.ts";
import { failureCode, PROJECTOR_SOURCE, projectTenant, type ProjectionRun, type ProjectorDeps } from "./outcome-ledger-projector.ts";

/**
 * WP-EV11 punkt 8: KOBLINGEN av utfalls- og evidenslageret (HF2 EV-11) i api-prosessen, KUN med `JARVIS_EV_OUTCOME_LEDGER=on` (eksakt). Flagget leses ÉN gang per prosess, her. Koblingen er det ENESTE stedet som bygger skriveporten og oppbevaringsjobben (importgraf-vakten i modulen).
 *
 * AV (usatt, tom streng eller `off`): ingenting skjer. Ingen databaselesing, ingen planlagt jobb, ingen rapportseksjon, ingen logglinje; runtime-objektet er fryst og alle metodene er tomme (prosessen er identisk med main).
 * UKJENT verdi (`On`, `true`, `1`, en skrivefeil): api nekter å starte (kode 1), og meldingen bærer kun en fast kode, aldri verdien. PÅ: `JARVIS_EV_OUTCOME_RETENTION_DAYS` må være tom eller et heltall 30-3650 (ellers nektes oppstart; den kontrolleres kun når flagget er PÅ),
 * og migrasjon 285 må være kjørt (en lesing mot lageret ved oppstart; mangler tabellene nektes oppstart i stedet for å starte halvt).
 *
 * Hva som kobles (og kun dette): (1) rapportseksjonen EV-11 i Evolusjonsrapporten (kun tellinger, ett kall per lærbare rom, aldri radinnhold), (2) den planlagte jobben `evolution-outcome-ledger-sweep` (kl. 05, Europe/Oslo) som fører avgjorte vekst-eksperimenter inn i lageret (første produsent) og deretter
 * sletter beslutningstrær som er eldre enn oppbevaringsgrensen. Ingen rute, ingen modellverktøy, ingen ny hendelsestype og ingen endring i Policy Gateway. Lageret er EVIDENS: ingenting her aktiverer læring eller endrer en terskel, et budsjett, et autonominivå eller en modellvei.
 * WP-MC9a: jobben er et ORDINÆRT fan-out-sveip, `runOutcomeLedgerSweepForAllTenants` (rad 24 i sveipregisteret): tenant-listen går gjennom `sweepTargets` og hver tenant kjører i `inOrgRuntime`. Uten en installert MC9-runtime er begge krokene rene gjennomløp: oppførselen er da den samme som før.
 * Se docs/runbooks/WPEV11_OUTCOME_LEDGER.md.
 */
export const OUTCOME_LEDGER_FLAG = "JARVIS_EV_OUTCOME_LEDGER";
/** Jobbnavnet (må stå ordrett i `main.ts` og i `MAINTENANCE_JOBS`: `packages/contracts/src/task-family.ts`). */
export const OUTCOME_LEDGER_JOB = "evolution-outcome-ledger-sweep";
export const OUTCOME_LEDGER_SWEEP_HOUR = 5;
/** Høyst så mange forretnings-tenanter per kjøring (samme tak som de andre sveipene). */
export const SWEEP_TENANT_LIMIT = 200;
/** Høyst så mange påstandslinjer i rapportseksjonen (en lang rapport går til modellen); resten telles i én sluttlinje. */
export const MAX_CLAIM_LINES = 24;
/** En tenant som ikke finnes: oppstartslesingen gir 0 rader hvis tabellene finnes og kaster hvis migrasjonen mangler. */
const PROBE_TENANT = "ev11-startup-probe";

export type OutcomeLedgerConfigProblem = "ev11_flag_invalid" | "ev11_retention_days_invalid";
type Env = Readonly<Record<string, string | undefined>>;
export type OutcomeLedgerProcessKind = "api";

/** Ren kontroll av miljøet (ingen database). AV (usatt, tom, `off`) gir aldri et problem, heller ikke med en ugyldig oppbevaringsverdi; kun eksakt `on` er PÅ; alt annet er en ukjent verdi. */
export function outcomeLedgerConfigProblems(env: Env = process.env): OutcomeLedgerConfigProblem[] {
  const raw = env[OUTCOME_LEDGER_FLAG];
  if (raw === undefined || raw === "" || raw === "off") return [];
  if (raw !== "on") return ["ev11_flag_invalid"];
  return retentionDaysFromEnv(env).ok ? [] : ["ev11_retention_days_invalid"];
}

/** Kastes ved en ugyldig konfigurasjon. Meldingen bærer kun problemkodene (aldri verdier). */
export class OutcomeLedgerConfigError extends Error {
  constructor(readonly problems: readonly OutcomeLedgerConfigProblem[]) {
    super(`ev11_config_invalid: ${problems.join(",")}`);
    this.name = "OutcomeLedgerConfigError";
  }
}

const CONFIG_HINT = "JARVIS_EV_OUTCOME_LEDGER må være off eller on; med on må JARVIS_EV_OUTCOME_RETENTION_DAYS være tom eller et heltall 30-3650, og migrasjon 285 må være kjørt (docs/runbooks/WPEV11_OUTCOME_LEDGER.md)";

// ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Rapportseksjonen EV-11 (kun tellinger)
// ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const CLAIM_LABELS_NO: ReadonlyArray<readonly [keyof OutcomeClaimCounts, string]> = [
  ["improved", "forbedret"],
  ["worsened", "forverret"],
  ["no_detectable_change", "ingen påvist endring"],
  ["observed_after", "observert etter"],
  ["insufficient_evidence", "utilstrekkelig evidens"]
];

const claimText = (claims: OutcomeClaimCounts): string => CLAIM_LABELS_NO.map(([key, label]) => `${label} ${claims[key]}`).join(", ");

/** Et rom uten en eneste rad i noen av de fire tabellene (og uten påstandsgrupper eller avkorting: et rom med noe som helst å vise er aldri tomt). */
const isEmpty = (c: OutcomeLedgerCounts): boolean =>
  !c.truncated && c.claims_by_domain_method.length === 0 && c.experiments_by_status.registered + c.experiments_by_status.running + c.experiments_by_status.closed + c.experiments_by_status.aborted + c.decisions + c.actions + c.observations === 0;

function spaceLine(space: OutcomeLearnableSpace, c: OutcomeLedgerCounts): string {
  const s = c.experiments_by_status;
  const experiments = s.registered + s.running + s.closed + s.aborted;
  const last = c.last_registered_at === null ? "ingen registrering ennå" : `siste registrering ${c.last_registered_at}`;
  const cut = c.truncated ? "; påstandstellingen er avkortet til de nyeste observasjonene" : "";
  return `Rom ${space}: ${experiments} eksperimenter (registrert ${s.registered}, pågår ${s.running}, avsluttet ${s.closed}, avbrutt ${s.aborted}), ${c.decisions} beslutninger, ${c.actions} handlinger, ${c.observations} observasjoner; ${last}${cut}.`;
}

/**
 * Seksjonen «EV-11 utfallslager». Ett `counts()`-kall PER lærbare rom (hvert rom for seg: ingen sum, ingen aggregering og ingen sammenligning på tvers av rom, heller ikke i sammendraget). Kun tall og faste ord: aldri radinnhold, aldri en nøkkel eller id fra en rad.
 * Tallene gjelder rapportens egen tenant; den første produsenten fører under forretnings-tenanter. En feil fra lageret KASTES (rapporten gjør den til en UNKNOWN-seksjon): aldri en fabrikkert null.
 */
export function outcomeLedgerSection(reader: OutcomeLedgerReader, retentionDays: number): (ctx: EvolutionContext) => Promise<EvolutionSection> {
  return async (ctx: EvolutionContext): Promise<EvolutionSection> => {
    const perSpace: Array<{ readonly space: OutcomeLearnableSpace; readonly counts: OutcomeLedgerCounts }> = [];
    for (const space of OUTCOME_LEARNABLE_SPACES) perSpace.push({ space, counts: await reader.counts({ tenant_id: ctx.tenantId, memory_space_id: space }) });
    const cutSpaces = perSpace.filter((p) => p.counts.truncated).map((p) => p.space);
    const claimLines: string[] = [];
    for (const { space, counts } of perSpace) {
      for (const group of counts.claims_by_domain_method) claimLines.push(`Rom ${space}, ${group.domain}/${group.method}: ${claimText(group.claims)}.`);
    }
    const shownClaims = claimLines.slice(0, MAX_CLAIM_LINES);
    const hiddenClaims = claimLines.length - shownClaims.length;
    const filled = perSpace.filter((p) => !isEmpty(p.counts));
    const empty = perSpace.filter((p) => isEmpty(p.counts)).map((p) => p.space);
    // Det som bærer tall kommer FØRST (den gjengitte rapporten viser bare de første fire linjene per seksjon): rom med rader, påstandene, og en eksplisitt linje om rommene uten rader (aldri en stille utelatelse).
    const findings = [
      ...filled.map((p) => spaceLine(p.space, p.counts)),
      ...shownClaims,
      ...(hiddenClaims > 0 ? [`... og ${hiddenClaims} flere påstandsgrupper (ikke vist).`] : []),
      ...(empty.length === 0 ? [] : [filled.length === 0 ? `Ingen rader ennå i noe lærbart rom (${empty.join(", ")}).` : `Rom uten rader: ${empty.join(", ")}.`]),
      "Tallene gjelder rapportens egen tenant og telles per minnerom (aldri summert på tvers). Den første produsenten (avgjorte vekst-eksperimenter) fører under forretnings-tenanter, så en annen tenant står uten rader til flere produsenter er koblet på.",
      `Oppbevaring: ${retentionDays} dager (JARVIS_EV_OUTCOME_RETENTION_DAYS); beslutningstrær som er eldre slettes av den nattlige jobben, og eierens rett til sletting gjelder uavhengig av dette.`,
      "Tverr-rom: nektet for alle (deny-all); health og guest er aldri lærbare.",
      "Læring er IKKE aktivert: lageret er evidens og endrer aldri en terskel, et budsjett, et autonominivå eller en modellvei. En påstand (forbedret, forverret) er en statistisk påstand fra en forhåndsregistrert test, aldri en tillatelse."
    ];
    return {
      ev: "EV-11",
      title_no: "Utfallslager",
      mode: "observe",
      status: cutSpaces.length > 0 ? "ATTENTION" : "OK",
      summary_no:
        cutSpaces.length > 0
          ? `Utfallslageret er på (evidens, ikke myndighet), men påstandstellingen er avkortet til de nyeste observasjonene i: ${cutSpaces.join(", ")}.`
          : "Utfallslageret er på (evidens, ikke myndighet); tallene gjelder denne tenanten og står per minnerom, aldri summert på tvers.",
      findings,
      source: "utfallslageret (kun tellinger per rom; aldri radinnhold)",
      observed_at: ctx.now.toISOString()
    };
  };
}

// ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Den planlagte jobben
// ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface OutcomeLedgerSweepSummary {
  readonly tenants: number;
  /** Tenanter der minst ett steg (føring eller oppbevaring) feilet, pluss tenanter der org-runtime ikke kunne avgjøre org-en (`org_facts_unavailable`, kun med MC9 i `enforce`). En policy-ekskludert org er ikke en feil og telles ikke her. */
  readonly failed_tenants: number;
  readonly candidates: number;
  readonly projected: number;
  /** Tenanter der taket på eksperimenter per kjøring ble nådd (det kan finnes flere). */
  readonly capped_tenants: number;
  readonly observations_unrepresentable: number;
  /** Lukkede hoppe-årsaker (`SKIP_REASONS`, `rejected_<grunn>`) med antall. */
  readonly skipped: Readonly<Record<string, number>>;
  readonly rows_new: { readonly experiments: number; readonly decisions: number; readonly observations: number; readonly status_advances: number };
  readonly deleted: { readonly decisions: number; readonly actions: number; readonly observations: number; readonly experiments: number };
  readonly retention_more_pending: boolean;
}

const emptySummary = (): OutcomeLedgerSweepSummary => ({
  tenants: 0, failed_tenants: 0, candidates: 0, projected: 0, capped_tenants: 0, observations_unrepresentable: 0, skipped: {},
  rows_new: { experiments: 0, decisions: 0, observations: 0, status_advances: 0 }, deleted: { decisions: 0, actions: 0, observations: 0, experiments: 0 }, retention_more_pending: false
});

/** Korrelasjonen en kjøring uten planlegger får (tester og manuell kjøring); jobben får alltid sin egen fra `DailyScheduler`. */
const MANUAL_RUN: RunCorrelation = Object.freeze({ task_id: `sched:${OUTCOME_LEDGER_JOB}:manual`, trace_id: `sched-${OUTCOME_LEDGER_JOB}-manual` });

/** Det jobben kjører mot: porter (`pool`, skriveren og leseren) pluss oppbevaringsgrensen og loggen fra oppstarten. Bygges KUN av `startOutcomeLedger` (flagget PÅ) og gis av `main.ts` til `runOutcomeLedgerSweepForAllTenants`. */
export interface OutcomeLedgerSweepDeps extends ProjectorDeps {
  readonly retentionDays: number;
  readonly log: (line: Record<string, unknown>) => void;
}

/** Flagget AV: fryst, ingen jobb og ingen seksjon (`sweep` finnes ikke, så `main.ts` kan aldri nå en AV-jobb: den planlegges bare bak `enabled`). */
export interface OutcomeLedgerRuntimeOff {
  readonly enabled: false;
  readonly retention_days: null;
  /** `undefined` med flagget AV (rapporten er da uendret). */
  readonly section: undefined;
  /** WP-EV2: `undefined` med flagget AV (ingen lesing av vellykkede utfall). */
  readonly successTasks?: undefined;
  /** En tom no-op med flagget AV. */
  runSweep(failures?: SweepFailureCollector, run?: RunCorrelation): Promise<OutcomeLedgerSweepSummary>;
}

export interface OutcomeLedgerRuntimeOn {
  readonly enabled: true;
  /** Oppbevaringsgrensen i dager. */
  readonly retention_days: number;
  /** Seksjonen til `extraSections` i Evolusjonsrapporten. */
  readonly section: (ctx: EvolutionContext) => Promise<EvolutionSection>;
  /** Det `main.ts` gir fan-out-funksjonen `runOutcomeLedgerSweepForAllTenants` (WP-MC9a). */
  readonly sweep: OutcomeLedgerSweepDeps;
  /** WP-EV2: den smale lesingen av vellykkede utfall (kun task-id) til tjenestemålene. Utelatt når leseren ikke har den. */
  readonly successTasks?: OutcomeSuccessTaskReader;
  /** Jobben: fører og rydder alle forretnings-tenanter, hver tenant isolert (en feil stopper aldri de andre og samles i `failures`). Et tynt kall til `runOutcomeLedgerSweepForAllTenants(sweep, ...)`. Idempotent: en ny kjøring er trygg. */
  runSweep(failures?: SweepFailureCollector, run?: RunCorrelation): Promise<OutcomeLedgerSweepSummary>;
}

/** Diskriminert på `enabled`: `if (runtime.enabled)` gir tilgang til `sweep` uten en ikke-null-påstand. */
export type OutcomeLedgerRuntime = OutcomeLedgerRuntimeOff | OutcomeLedgerRuntimeOn;

export const OUTCOME_LEDGER_OFF: OutcomeLedgerRuntimeOff = Object.freeze({
  enabled: false,
  retention_days: null,
  section: undefined,
  runSweep: async (): Promise<OutcomeLedgerSweepSummary> => emptySummary()
});

/** Hva kroppen gir tilbake for ÉN tenant som faktisk kjørte: om minst ett steg (føring eller oppbevaring) feilet. Kallestedet teller kun en tenant som kjørte; en policy-ekskludert org har ikke noe utfall. */
interface TenantRunOutcome {
  readonly failed: boolean;
}

/**
 * Fan-out-funksjonen til den planlagte jobben `evolution-outcome-ledger-sweep` (WP-MC9a, sveipregisterets rad 24; `scheduler_link: direct`): fører avgjorte vekst-eksperimenter inn i lageret og sletter utløpte beslutningstrær, for hver forretnings-tenant.
 *  - Listen går gjennom `sweepTargets` (MC9-planleggeren kan i `enforce` innsnevre den, aldri utvide den) og HVER tenant kjører i `inOrgRuntime` (samme avgjørelse én gang til per iterasjon, i orgens egen kontekst). Uten en installert runtime er begge krokene rene gjennomløp: samme liste, samme rekkefølge, samme tellere,
 *    samme logglinjer og samme `failures`-faser (`projection`/`retention`) som før MC9.
 *  - Én tenants feil stopper aldri de andre: føring og oppbevaring har hver sin `try` (kroppens feil forlater aldri `inOrgRuntime`). En policy-EKSKLUDERT org (`ran: false`) er ikke en feil: hverken føring eller oppbevaring kjører, og den telles ikke som feilet (revisjonsraden `org_runtime.fanout_excluded` bærer fortellingen; oppbevaringen
 *    kjører da ikke for den orgen). En TYPET runtime-feil (`org_facts_unavailable`: orgens fakta lot seg ikke lese i `enforce`, så kroppen kjørte ikke) bokføres som en FEIL (`org_runtime`), telles i `failed_tenants` og logges med den faste koden alene. ALT annet kastes videre uendret.
 *  - Kun tall og lukkede koder i loggen: aldri rad-id, nøkkel, tenant-id eller feiltekst.
 */
export async function runOutcomeLedgerSweepForAllTenants(deps: OutcomeLedgerSweepDeps, failures?: SweepFailureCollector, run?: RunCorrelation): Promise<OutcomeLedgerSweepSummary> {
  const { pool, retentionDays } = deps;
  const correlation = run ?? MANUAL_RUN;
  const projectionRun: ProjectionRun = { task_id: correlation.task_id, session_id: correlation.trace_id };
  const tenants = await sweepTargets("evolution-outcome-ledger-sweep", () => listBusinessTenantIds(pool, SWEEP_TENANT_LIMIT));
  const skipped: Record<string, number> = {};
  const sums = { candidates: 0, projected: 0, capped: 0, unrepresentable: 0, failedTenants: 0, morePending: false };
  const rows = { experiments: 0, decisions: 0, observations: 0, status_advances: 0 };
  const deleted = { decisions: 0, actions: 0, observations: 0, experiments: 0 };
  for (const tenantId of tenants) {
    try {
      const ran = await inOrgRuntime("evolution-outcome-ledger-sweep", tenantId, async (): Promise<TenantRunOutcome> => {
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
        return { failed };
      });
      if (!ran.ran) continue;
      if (ran.value.failed) sums.failedTenants += 1;
    } catch (error) {
      // Hit kommer kun en typet runtime-feil fra kroken (kroppen fanger sine egne); `orgRuntimeFailure` kaster alt annet videre uendret.
      const runtimeError = orgRuntimeFailure(error);
      failures?.record(tenantId, runtimeError, "org_runtime");
      sums.failedTenants += 1;
      console.error(JSON.stringify({ msg: "ev11_outcomes_org_runtime_failed", code: runtimeError.code }));
    }
  }
  const summary: OutcomeLedgerSweepSummary = {
    tenants: tenants.length, failed_tenants: sums.failedTenants, candidates: sums.candidates, projected: sums.projected, capped_tenants: sums.capped, observations_unrepresentable: sums.unrepresentable,
    skipped, rows_new: rows, deleted, retention_more_pending: sums.morePending
  };
  // Kun tall og lukkede koder (aldri rad-id, nøkkel, tenant-id eller feiltekst).
  deps.log({ msg: "ev11_outcomes_sweep_completed", ...summary });
  return summary;
}

export interface OutcomeLedgerStartupArgs {
  pool: pg.Pool;
  processKind: OutcomeLedgerProcessKind;
  env?: Env;
  log?: (line: Record<string, unknown>) => void;
  /** Overstyrer porter (tester); i drift bygges de av poolen. */
  recorder?: OutcomeRecorderPort;
  reader?: OutcomeLedgerReader;
}

/** Lesingen av vellykkede utfall (WP-EV2), bundet til leseren; `undefined` når leseren (en testport) ikke har den. */
function successTaskReaderOf(reader: OutcomeLedgerReader): OutcomeSuccessTaskReader | undefined {
  const candidate = reader as Partial<OutcomeSuccessTaskReader>;
  return typeof candidate.successOutcomeTaskIds === "function" ? { successOutcomeTaskIds: (scope, from, to) => (reader as OutcomeLedgerReader & OutcomeSuccessTaskReader).successOutcomeTaskIds(scope, from, to) } : undefined;
}

/**
 * WP-EV2/EV-8: KUN lesingen av vellykkede utfall (task-id) til tjenestemålene, for en prosess uten skriveporten, jobben og seksjonen (eierens utgivelses-CLI). `undefined` med flagget av (kun eksakt `on` er på).
 * Ingen oppstartsprobe: mangler tabellene, sier rapporten «kunne ikke leses» (utfallene inngår aldri i frys-signalene).
 */
export function successTaskReaderFromEnv(pool: pg.Pool, env: Env = process.env): OutcomeSuccessTaskReader | undefined {
  return env[OUTCOME_LEDGER_FLAG] === "on" ? successTaskReaderOf(new PgOutcomeLedgerReader(pool)) : undefined;
}

/** Kaster ved en ugyldig konfigurasjon eller en manglende migrasjon (`outcomeLedgerOrExit` stopper prosessen). Uten flagget leses ingenting. */
export async function startOutcomeLedger(args: OutcomeLedgerStartupArgs): Promise<OutcomeLedgerRuntime> {
  const env = args.env ?? process.env;
  // Konfigurasjonen kontrolleres FØRST (også når verdien ville blitt tolket som av): en ukjent verdi er aldri en stille `off`.
  const problems = outcomeLedgerConfigProblems(env);
  if (problems.length > 0) throw new OutcomeLedgerConfigError(problems);
  if (env[OUTCOME_LEDGER_FLAG] !== "on") return OUTCOME_LEDGER_OFF;
  const retention = retentionDaysFromEnv(env);
  if (!retention.ok) throw new OutcomeLedgerConfigError(["ev11_retention_days_invalid"]); // utilgjengelig etter kontrollen over, men aldri en stille antakelse
  const retentionDays = retention.days;
  const pool = args.pool;
  const log = args.log ?? ((line: Record<string, unknown>) => console.log(JSON.stringify(line)));
  const reader = args.reader ?? new PgOutcomeLedgerReader(pool);
  // Skriveren er bundet til ÉN kilde ved konstruksjonen (F-A5): den eneste produsenten i drift er vekst-projektoren, så bare dens kilde kan skrive; eierens inngang er ikke koblet (`BUILT_UNWIRED`).
  const recorder = args.recorder ?? new OutcomeRecorder(pool, { source: PROJECTOR_SOURCE });
  // Migrasjon 285: en lesing mot lageret (en tenant som ikke finnes gir 0 rader). Mangler tabellene kaster den (42P01) og oppstarten nektes: aldri «alt i orden».
  await reader.counts({ tenant_id: PROBE_TENANT, memory_space_id: "business" });
  const section = outcomeLedgerSection(reader, retentionDays);
  const sweep: OutcomeLedgerSweepDeps = { pool, recorder, reader, retentionDays, log };

  log({ msg: "ev11_outcomes_enabled", process: args.processKind, retention_days: retentionDays });
  const successTasks = successTaskReaderOf(reader);
  return { enabled: true, retention_days: retentionDays, section, sweep, ...(successTasks === undefined ? {} : { successTasks }), runSweep: (failures, run) => runOutcomeLedgerSweepForAllTenants(sweep, failures, run) };
}

/** Prosess-inngangen (api): en ugyldig konfigurasjon eller en manglende migrasjon avslutter prosessen (kode 1) med en fast kode - ingen stille delvis oppstart, og aldri verdien eller en feiltekst i loggen. */
export async function outcomeLedgerOrExit(
  pool: pg.Pool, processKind: OutcomeLedgerProcessKind, env: Env = process.env, extra: Pick<OutcomeLedgerStartupArgs, "log" | "recorder" | "reader"> = {}
): Promise<OutcomeLedgerRuntime> {
  try {
    return await startOutcomeLedger({ pool, processKind, env, ...extra });
  } catch (err) {
    if (err instanceof OutcomeLedgerConfigError) console.error(JSON.stringify({ msg: "ev11_outcomes_config_invalid_refusing_to_start", problems: err.problems, hint: CONFIG_HINT }));
    else console.error(JSON.stringify({ msg: "ev11_outcomes_startup_failed_refusing_to_start", code: failureCode(err), hint: "er migrasjon 285 kjørt? (docs/runbooks/WPEV11_OUTCOME_LEDGER.md)" }));
    process.exit(1);
  }
}
