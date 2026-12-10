import { AsyncLocalStorage } from "node:async_hooks";
import { VaultJobClassSchema, type VaultJobClass } from "@jarvis/contracts";

/**
 * WP-MC5b fiks-runde 1 (B-M1, HF3 §5.1 jobbklasse): den AMBIENTE JOBBKLASSEN for et verktøykall - og alle NØSTEDE `ToolGateway.execute()`-kall det gjør. Samme AsyncLocalStorage-mønster som `model-scope.ts`/`call-signal.ts`.
 *
 * FØR: resolverens regel (d) (jobbklasse) så kun `request.jobContract` på det ENE kallet. Et nøstet kall fra en transport (en jobb -> verktøy -> `gateway.execute()`) mistet klassen og fikk prosessens standard (`interactive` i api), og de ~28
 * `DailyScheduler`-sveipene i api ble aldri `scheduled`: en jobb kunne dermed løse et ref som KUN tillater `interactive`, og `scheduled`-refs var uten effekt i api.
 *
 * NÅ: klassen og jobb-id-en ligger i ett skop som settes av ÉN av to innganger, og alle nøstede kall arver det:
 *  - `ToolGateway.execute()` når kallet har en jobbkontrakt (`background_job`, `job_id = task_id`);
 *  - `DailyScheduler.start` rundt `deliver(run)` for et planlagt sveip (`scheduled`, `job_id` = jobbnavnet), KUN etter at oppstarten har aktivert det (`activateScheduledJobScopes`, kalt av `startVaultV2` med observe/enforce).
 *
 * REGLER (låst av `wpmc5b-fix1-job-scope.test.ts`):
 *  - YTTERSTE SKOP VINNER: er det allerede et skop, gjør `runWithJobScope` INGENTING (kjører `fn` uendret). Et nøstet kall (eller en transport) kan derfor aldri bytte til en annen - og dermed aldri til en BREDERE - klasse enn den jobben startet med;
 *    en nøstet jobbkontrakt inne i et sveip endrer heller ikke klassen. En ny kjede (ingen skop) starter på nytt.
 *  - Skopet er FROSSET og bærer kun en lukket klasse og en jobb-id (aldri en verdi, aldri identitet).
 *  - FLAGG AV: ingenting aktiveres og `execute()` setter intet skop (kun når en org-resolver er koblet på), så atferden er identisk med main.
 *  - KJENT GRENSE (PARTIAL, se runbook §15): kun `DailyScheduler`-sveip og jobbkontrakter setter et skop. Andre bakgrunnsløkker i api (`setInterval` utenfor `DailyScheduler`) kjører fortsatt med prosessens standardklasse.
 */

export interface JobScope {
  readonly job_class: VaultJobClass;
  readonly job_id?: string;
}

const JOB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const store = new AsyncLocalStorage<JobScope>();

/** Skopet for kallet som kjører akkurat nå, eller `undefined` (ingen jobb/sveip i kjeden: prosessens standardklasse gjelder). */
export function currentJobScope(): JobScope | undefined {
  return store.getStore();
}

/**
 * Setter skopet for `fn` og alt `fn` starter (også nøstede `execute()`-kall) - HVIS det ikke allerede finnes ett (ytterste skop vinner). En ugyldig klasse er en programmeringsfeil og kaster (aldri en stille antakelse). Jobb-id-en valideres IKKE her:
 * resolveren validerer hele scopet på ett sted (`ResolutionScopeSchema`), og en ugyldig id er der et avslag (`scope_unavailable`, fail closed) - samme oppførsel som før skopet kom.
 */
export function runWithJobScope<T>(scope: JobScope, fn: () => T): T {
  const parsed = VaultJobClassSchema.safeParse(scope.job_class);
  if (!parsed.success) throw new Error("job_scope_invalid");
  if (store.getStore() !== undefined) return fn();
  return store.run(Object.freeze({ job_class: parsed.data, ...(typeof scope.job_id === "string" ? { job_id: scope.job_id } : {}) }), fn);
}

/** Jobb-id for et planlagt sveip: jobbnavnet med tegn utenfor `[A-Za-z0-9_.:-]` erstattet av `_`, kuttet til 128; `undefined` hvis resultatet ikke er en gyldig id. */
export function scheduledJobId(jobName: string): string | undefined {
  const cleaned = String(jobName).replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 128);
  return JOB_ID_RE.test(cleaned) ? cleaned : undefined;
}

let scheduledActivations = 0;

/**
 * Slår på `scheduled`-skopet rundt planlagte sveip (kalles ÉN gang av oppstarten med observe/enforce; aldri med flagget AV). Returnerer en frigjøring (tester og nedstenging); flere aktiveringer teller.
 * Uten aktivering er `runScheduledJob` en ren gjennomkjøring: `DailyScheduler` er da identisk med main.
 */
export function activateScheduledJobScopes(): () => void {
  scheduledActivations += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    scheduledActivations -= 1;
  };
}

export function scheduledJobScopesActive(): boolean {
  return scheduledActivations > 0;
}

/** Kjører `fn` (et planlagt sveip) i `scheduled`-skopet når det er aktivert; ellers rett gjennom, uten ekstra skop. */
export function runScheduledJob<T>(jobName: string, fn: () => T): T {
  if (scheduledActivations === 0) return fn();
  const jobId = scheduledJobId(jobName);
  return runWithJobScope({ job_class: "scheduled", ...(jobId !== undefined ? { job_id: jobId } : {}) }, fn);
}
