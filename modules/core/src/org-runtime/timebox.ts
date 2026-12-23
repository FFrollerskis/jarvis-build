import type pg from "pg";

/**
 * WP-MC9 del a, fiksrunde 1 (F1): TIDSGRENSER PÅ PLANLEGGERENS FAKTALESINGER. De tre lesingene (`readOrg`, `readExternalOwnerTenants`, `readConnections`) kjører FØR sveipets kropp på den delte poolen, og poolen har ingen `statement_timeout`/`lock_timeout`: en langvarig tabelllås på
 * en av tabellene lesingene bruker lot `plan()` henge i BÅDE `enforce` og `observe`, og den daglige planleggeren som eier jobben fornyer claimet mens den henger (ingen annen instans overtar). Kroppen kjørte aldri (ingen fail-open), men sveipet sto stille uten signal. To lag:
 *  1. SERVEREN AVBRYTER (`timeboxedPool`): HVER transaksjon som åpnes via den innpakkede poolen (alle tre lesestiene bruker `withTenantTransaction`, som kun kaller `pool.connect()`) starter med transaksjonslokale `lock_timeout` og `statement_timeout`, rett ETTER `BEGIN` og FØR tenant-konteksten.
 *     En setning som venter på en lås eller går for lenge avbrytes av Postgres (SQLSTATE `55P03`/`57014`), transaksjonen ruller tilbake og forbindelsen frigjøres: en hengende lesing holder ikke en pooltilkobling. Grensene er `SET LOCAL`-aktige (`set_config(..., true)`): ingenting lekker til neste bruker av forbindelsen.
 *  2. DEN YTRE GRENSEN (`boundedFactsRead`): `Promise.race` mot en timer (ryddes alltid i `finally`) rundt HELE lesingen, slik at også ventetid på en pooltilkobling og en server som ikke svarer avgrenses. Samme mønster som `bounded()` i `connections/gate.ts`.
 * Begge lag gir den samme typede feilen `OrgFactsTimeoutError` (`org_facts_timeout`; aldri DB-tekst, tenant eller verdi). Planleggeren er uendret: enhver lesefeil er allerede `unavailable` (`enforce` = feil i iterasjonen, `observe` = svelget og logget, kroppen kjører).
 *
 * Verdiene: tidsgrensen `T` (standard `ORG_FACTS_TIMEOUT_MS` = 5 s, som MC6a-porten) er den ytre grensen og `statement_timeout`; `lock_timeout` er `T/2` (en låsventing er den kjente hengekilden og skal gi opp først, med `55P03`; `statement_timeout` tar en treg setning uten låsventing, `57014`).
 * Grensene slår inn per setning/låsventing, så en avbrutt lesing kan holde en forbindelse i høyst `T` etter at den ytre grensen har gitt feil. KJENT AVGRENSNING: en forbindelse som er brutt på nettverksnivå uten svar avbrytes kun av den ytre grensen (serveren kan ikke avbryte det den ikke når).
 */
export const ORG_FACTS_TIMEOUT_MS = 5_000;
export const ORG_FACTS_TIMEOUT_BOUNDS = Object.freeze({ min: 1, max: 60_000 });

/** Lesingen ble ikke ferdig innen tidsgrensen (den ytre grensen, eller serveren avbrøt en setning på grunn av `lock_timeout`/`statement_timeout`). Fast melding: aldri tenant, verdi eller DB-tekst. */
export class OrgFactsTimeoutError extends Error {
  readonly code = "org_facts_timeout" as const;

  constructor() {
    super("org_facts_timeout");
    this.name = "OrgFactsTimeoutError";
  }
}

export class OrgFactsConfigError extends Error {
  constructor(readonly code: "timeout_invalid") {
    super(`org_facts_config_invalid: ${code}`);
    this.name = "OrgFactsConfigError";
  }
}

/** Heltall `ORG_FACTS_TIMEOUT_BOUNDS.min`..`max` (ms); alt annet (0, negativt, desimal, NaN, uendelig, ikke et tall) kaster `OrgFactsConfigError("timeout_invalid")`. */
export function assertOrgFactsTimeout(timeoutMs: number): void {
  if (!Number.isInteger(timeoutMs) || timeoutMs < ORG_FACTS_TIMEOUT_BOUNDS.min || timeoutMs > ORG_FACTS_TIMEOUT_BOUNDS.max) throw new OrgFactsConfigError("timeout_invalid");
}

export interface OrgFactsDbLimits {
  readonly lockTimeoutMs: number;
  readonly statementTimeoutMs: number;
}

/** Serversidegrensene for en tidsgrense `T`: `lock_timeout` = `T/2` (minst 1 ms), `statement_timeout` = `T`. */
export function orgFactsDbLimits(timeoutMs: number): OrgFactsDbLimits {
  return { lockTimeoutMs: Math.max(1, Math.floor(timeoutMs / 2)), statementTimeoutMs: timeoutMs };
}

const LIMITS_SQL = "SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)";
const BEGIN = /^\s*BEGIN\b/i;
type AnyCall = (...args: unknown[]) => unknown;

function bound(target: object, prop: string | symbol): unknown {
  const value = Reflect.get(target, prop, target) as unknown;
  return typeof value === "function" ? (value as AnyCall).bind(target) : value;
}

/** Klienten med grensene lagt på rett etter `BEGIN` (resultatet av `BEGIN` returneres uendret; `release` og alt annet går rett til den ekte klienten). */
function limitClient(client: pg.PoolClient, limits: OrgFactsDbLimits): pg.PoolClient {
  return new Proxy(client, {
    get(target, prop) {
      if (prop === "query") {
        return async (...args: unknown[]): Promise<unknown> => {
          const result = await (target.query as unknown as AnyCall).apply(target, args);
          if (typeof args[0] === "string" && BEGIN.test(args[0])) await target.query(LIMITS_SQL, [`${limits.lockTimeoutMs}ms`, `${limits.statementTimeoutMs}ms`]);
          return result;
        };
      }
      return bound(target, prop);
    }
  });
}

const UNSUPPORTED = (): never => {
  throw new TypeError("org_facts_pool_unsupported");
};

/**
 * En pool med samme grensesnitt som `pool`, der hver transaksjon åpnet via `connect()` (promise-formen) får `lock_timeout`/`statement_timeout` transaksjonslokalt som FØRSTE setning etter `BEGIN`. Lesestiene bruker kun denne ene veien (`withTenantTransaction`); `pool.query` og
 * callback-formen av `connect` ville gitt en forbindelse UTEN grenser og kaster derfor `TypeError("org_facts_pool_unsupported")` (feiler høyt og lukket, aldri en stille grenseløs vei). `limits` valideres ikke her (kallestedet har validert tidsgrensen).
 */
export function timeboxedPool(pool: pg.Pool, limits: OrgFactsDbLimits): pg.Pool {
  return new Proxy(pool, {
    get(target, prop) {
      if (prop === "connect") {
        return (...args: unknown[]): unknown => {
          if (args.length > 0) return UNSUPPORTED();
          return target.connect().then((client) => limitClient(client, limits));
        };
      }
      if (prop === "query") return UNSUPPORTED;
      return bound(target, prop);
    }
  });
}

/** Serveren avbrøt en setning på grunn av `lock_timeout` (`55P03`) eller `statement_timeout` (`57014`). */
function isServerTimeout(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const code = (err as { code?: unknown }).code;
  return code === "55P03" || code === "57014";
}

/**
 * Den ytre grensen: `read()` må bli ferdig innen `timeoutMs`, ellers avvises med `OrgFactsTimeoutError` (også mens `read()` fortsatt venter på en pooltilkobling). Timeren ryddes ALLTID (`finally`). En serverside-avbrytelse (`55P03`/`57014`) gir samme typede feil;
 * enhver annen feil passerer uendret (planleggeren gjør dem alle om til `unavailable` uten å vise teksten). En avbrutt lesing fortsetter i bakgrunnen til serveren avbryter den; den kan ikke lenger påvirke noe (resultatet forkastes, en senere feil er håndtert av `Promise.race`).
 */
export async function boundedFactsRead<T>(timeoutMs: number, read: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new OrgFactsTimeoutError()), timeoutMs);
  });
  try {
    return await Promise.race([read(), timeout]);
  } catch (err) {
    throw isServerTimeout(err) ? new OrgFactsTimeoutError() : err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
