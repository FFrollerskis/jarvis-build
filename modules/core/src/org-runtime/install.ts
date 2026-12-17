import type { SweepExclusionCode } from "@jarvis/contracts";
import type { OrgRuntime } from "./planner.ts";
import { OrgRuntimeError, isOrgRuntimeError, runInOrgRuntime } from "./scope.ts";
import type { SweepName } from "./sweep-registry.ts";

/**
 * WP-MC9 del a (A2/A5): installasjonspunktet og de to krokene sveipene kaller. Uten en installert runtime er begge krokene RENE gjennomløp (`sweepTargets` gir listen urørt, `inOrgRuntime` kjører kroppen urørt): flagget AV gir byte-identisk oppførsel med før MC9. Selve installasjonen
 * (`installOrgRuntime`) kalles kun fra wiring-modulen i `apps/api` (del b); en vakt-test feiler på produksjonskode som kaller den andre steder.
 * `runInOrgRuntime` (scope.ts) er selve kontekstinngangen: den eksporteres IKKE fra `@jarvis/core`, og kun de to kallene i `inOrgRuntime` under bruker den (fiksrunde 1, F4; samme vakt-test feiler enhver annen bruk i produksjonskode).
 *
 * To håndhevingspunkter, én avgjørelse: `sweepTargets` innsnevrer LISTEN (enforce), `inOrgRuntime` tar SAMME avgjørelse én gang til per iterasjon (listen kan være 30 s gammel) og kjører kroppen i orgens kjøretidskontekst. `observe` endrer aldri et utfall: hele den gamle listen, kroppen kjører,
 * og en feil i selve kroken svelges (loggføres med kode/feilklasse, aldri innhold). `enforce` svelger ingenting: en uventet planleggerfeil forplanter seg, og en tenant uten lesbare fakta (`unavailable`) står igjen i listen og feiler per iterasjon med den typede feilen `org_facts_unavailable`, som sveipets
 * eksisterende `catch` bokfører (D-442) uten at kroppen kjører.
 */
let installed: OrgRuntime | null = null;

/** Installerer prosessens runtime. Én om gangen: en andre installasjon kaster `org_runtime_install_conflict` (to eiere av samme prosess er en feil, ikke en overstyring). Returnerer en idempotent frigjøringsfunksjon (testene og nedstengingen bruker den). */
export function installOrgRuntime(runtime: OrgRuntime): () => void {
  if (installed !== null) throw new OrgRuntimeError("org_runtime_install_conflict");
  installed = runtime;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (installed === runtime) installed = null;
  };
}

export function isOrgRuntimeInstalled(): boolean {
  return installed !== null;
}

function logHookFailure(msg: string, sweep: string, err: unknown): void {
  // Kun sveipnavn og kode/feilklasse: aldri feilmelding, tenant eller innhold.
  console.error(JSON.stringify({ msg, sweep, code: isOrgRuntimeError(err) ? err.code : undefined, error: isOrgRuntimeError(err) ? undefined : err instanceof Error ? err.name : "non_error" }));
}

/**
 * Sveipets tenant-liste. `list` er det EKSISTERENDE katalogkallet (`listBusinessTenantIds`/`listAllTenantIds`), uendret. Uten runtime og i `observe` er svaret den gamle listen urørt (i `observe` revideres `would_exclude` som sideeffekt); i `enforce` er svaret en
 * DELMENGDE av den gamle listen i samme rekkefølge (en vilkårlig runtime kan aldri utvide den: alt utenfor den gamle listen filtreres bort her).
 */
export async function sweepTargets(name: SweepName, list: () => Promise<string[]>): Promise<string[]> {
  const legacy = await list();
  const runtime = installed;
  if (runtime === null) return legacy;
  if (runtime.mode === "observe") {
    try {
      await runtime.plan(name, legacy);
    } catch (err) {
      logHookFailure("org_runtime_observe_plan_failed", name, err);
    }
    return legacy;
  }
  const plan = await runtime.plan(name, legacy);
  const listed = new Set(legacy);
  return plan.targets.filter((tenantId) => listed.has(tenantId));
}

export type OrgRuntimeRun<T> = { readonly ran: true; readonly value: T } | { readonly ran: false; readonly code: SweepExclusionCode };

/**
 * Kjører kroppen for én tenant i orgens kjøretidskontekst. Uten runtime: `fn()` urørt. `enforce`: ekskludert -> `{ ran: false, code }` (policy, IKKE en feil; kroppen kjører ikke og kallestedet booker ingen feil), utilgjengelige fakta -> kaster `org_facts_unavailable` (en FEIL som sveipets `catch` bokfører),
 * ellers kjører `fn` i konteksten. `observe`: kjører ALLTID `fn` (revisjon `would_exclude` som sideeffekt); feiler selve kroken FØR `fn` startet, kjører `fn` uten kontekst (som før MC9), og en feil fra `fn` selv forplanter seg uendret.
 */
export async function inOrgRuntime<T>(name: SweepName, tenantId: string, fn: () => Promise<T>): Promise<OrgRuntimeRun<T>> {
  const runtime = installed;
  if (runtime === null) return { ran: true, value: await fn() };
  if (runtime.mode === "observe") {
    let started = false;
    const body = (): Promise<T> => {
      started = true;
      return fn();
    };
    try {
      await runtime.admit(name, tenantId);
      return { ran: true, value: await runInOrgRuntime(runtime.contextFor(name, tenantId), body) };
    } catch (err) {
      if (started) throw err;
      logHookFailure("org_runtime_observe_hook_failed", name, err);
      return { ran: true, value: await fn() };
    }
  }
  const decision = await runtime.admit(name, tenantId);
  if (decision.kind === "exclude") return { ran: false, code: decision.code };
  if (decision.kind === "unavailable") throw new OrgRuntimeError("org_facts_unavailable");
  return { ran: true, value: await runInOrgRuntime(runtime.contextFor(name, tenantId), fn) };
}

/**
 * For sveip UTEN omsluttende try rundt kroppen (neonomics, wallester, åpne løkker, ...): kroppen kjøres i `try { await inOrgRuntime(...) } catch (err) { failures?.record(tenantId, orgRuntimeFailure(err), "org_runtime") }`. Den typede runtime-feilen returneres (kallestedet bokfører den), men
 * ALT ANNET kastes videre uendret: en feil som før MC9 forplantet seg ut av sveipet, gjør det fortsatt (kroken gjør ikke en gammel feil om til en stille hopp-over).
 */
export function orgRuntimeFailure(err: unknown): OrgRuntimeError {
  if (isOrgRuntimeError(err)) return err;
  throw err;
}
