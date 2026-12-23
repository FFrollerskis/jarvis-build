import { AsyncLocalStorage } from "node:async_hooks";
import { OrgRuntimeContextSchema, type OrgRuntimeContext, type OrgRuntimeErrorCode } from "@jarvis/contracts";

/**
 * WP-MC9 del a (A2): AMBIENT ORG-KONTEKST. Én iterasjon av et per-tenant-sveip kjører under nøyaktig ÉN `OrgRuntimeContext` (ÉN org, ÉN miljø, ÉT kapabilitetssett). Konteksten er en `AsyncLocalStorage` i `modules/core` (tool-gateway kan ikke importeres herfra:
 * sirkulær avhengighet; mønsteret er det samme som `modules/tool-gateway/src/job-scope.ts`). Den settes KUN av `inOrgRuntime` (install.ts) og lekker aldri ut av iterasjonen: den er knyttet til den asynkrone kjeden under `fn`, ikke til prosessen
 * (`enterWith` brukes bevisst ALDRI: den ville latt konteksten bli stående i kalleren og i neste iterasjon).
 *
 * Nesting: å gå inn i en ANNEN tenant fra innsiden av en kontekst kaster (`org_runtime_nested_org`); samme tenant er lov og den YTTERSTE konteksten gjelder (en indre kontekst kan aldri utvide eller bytte kapabilitet).
 * Del a leser ikke konteksten noe sted utenom testene: del b kobler `currentOrgRuntime()` til porten i ToolGateway.
 */
export class OrgRuntimeError extends Error {
  constructor(readonly code: OrgRuntimeErrorCode) {
    // Kun den lukkede koden: aldri tenant-id, innhold eller verdi (meldingen havner i sveipets `failures`, i loggen og i `last_error`).
    super(`org_runtime_error: ${code}`);
    this.name = "OrgRuntimeError";
  }
}

export function isOrgRuntimeError(err: unknown): err is OrgRuntimeError {
  return err instanceof OrgRuntimeError;
}

const storage = new AsyncLocalStorage<Readonly<OrgRuntimeContext>>();

/** Konteksten for gjeldende asynkrone kjede, eller `undefined` utenfor en `runInOrgRuntime`. Alltid frosset. */
export function currentOrgRuntime(): Readonly<OrgRuntimeContext> | undefined {
  return storage.getStore();
}

function frozenCopy(ctx: OrgRuntimeContext): Readonly<OrgRuntimeContext> {
  const capability = Object.freeze({
    ...(ctx.capability.sweep !== undefined ? { sweep: ctx.capability.sweep } : {}),
    connector_ids: Object.freeze([...ctx.capability.connector_ids]) as unknown as string[],
    ...(ctx.capability.secret_ref_ids !== undefined ? { secret_ref_ids: Object.freeze([...ctx.capability.secret_ref_ids]) as unknown as string[] } : {})
  });
  return Object.freeze({
    tenant_id: ctx.tenant_id, environment: ctx.environment, job_class: ctx.job_class, ...(ctx.job_id !== undefined ? { job_id: ctx.job_id } : {}), capability
  });
}

/**
 * Kjører `fn` under `ctx`. Konteksten valideres mot `OrgRuntimeContextSchema` FØR noe kjøres (en ugyldig kontekst kaster `org_runtime_context_invalid`, aldri en stille korreksjon). Kaller `fn` seg selv inn i en annen tenant, kaster det
 * `org_runtime_nested_org`; samme tenant beholder den ytterste konteksten. Returnerer det `fn` returnerer (også et løfte), og feil fra `fn` passerer uendret.
 * INTERN inngang (fiksrunde 1, F4): barrelen (`index.ts`) eksporterer den ikke, og en vakt-test feller all bruk i produksjonskode utenom `inOrgRuntime` i install.ts, så en org kun kan velges av planleggerens avgjørelse.
 */
export function runInOrgRuntime<T>(ctx: OrgRuntimeContext, fn: () => T): T {
  const parsed = OrgRuntimeContextSchema.safeParse(ctx);
  if (!parsed.success) throw new OrgRuntimeError("org_runtime_context_invalid");
  const outer = storage.getStore();
  if (outer !== undefined) {
    if (outer.tenant_id !== parsed.data.tenant_id) throw new OrgRuntimeError("org_runtime_nested_org");
    return fn();
  }
  return storage.run(frozenCopy(parsed.data), fn);
}
