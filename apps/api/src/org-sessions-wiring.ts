import type pg from "pg";
import { MC_ORG_SESSIONS_SWITCH, assertGuardSwitches, orgSessionsConfigProblems, orgSessionsEnabled, switchStepUpMode, type IdpHealthSource, type StepUpBindingMode } from "@jarvis/contracts";
import { OrgSessionService, type CompanyLockService, type DeviceService, type IdentityService, type SessionGrantService, type SessionService } from "@jarvis/core";
import { ownerStepUpDenial } from "@jarvis/tool-gateway";
import type { OrgSessionsApiDeps } from "./org-session-routes.ts";

/**
 * WP-MC3 (HF3 MC-3, K9): oppstarten av org-sesjoner i api- OG worker-prosessen, KUN med `JARVIS_MC_ORG_SESSIONS=true` (eksakt; `false`, tom og usatt er AV; alt annet stopper oppstarten, WP-SECFIX8). Flagget leses ÉN gang per prosess, her.
 *
 * AV: ingenting skjer - ingen databaselesing, ingen endring, og begge delene under er tomme objekter (som spres inn i `SessionGrantService` og `ApiDeps` uten effekt), så prosessen er identisk med main (ingen ny rute, `issueOn`/`verify` kjører de gamle setningene).
 * PÅ: (1) konfigurasjonen kontrolleres (krever `JARVIS_MC_MEMBERSHIP_V2=true`; ukjent `JARVIS_MC_SWITCH_STEPUP` stopper oppstarten) - api OG worker nekter å starte med en tydelig melding (kun kodene, aldri verdier); (2) api sjekker at migrasjon 162 er kjørt
 * (kolonnene finnes); (3) `grants` gir `SessionGrantService` org-bindingen, og `api(...)` bygger `OrgSessionService` og rutene. IdP-helsen er en port som er `healthy` til en ekte kilde kobles på (`DEFERRED`, se docs/runbooks/WPMC3_ORG_SESSIONS.md).
 */
export interface OrgSessionsServices {
  devices: DeviceService;
  sessions: SessionService;
  identity: IdentityService;
  grants: SessionGrantService;
  channelBindingMode?: StepUpBindingMode | undefined;
}

export interface OrgSessionsRuntime {
  readonly enabled: boolean;
  /** Valg til `new SessionGrantService(pool, { ...opts, ...runtime.grants })`: `{}` med flagget AV. */
  readonly grants: { orgSessions?: true; idpHealth?: IdpHealthSource };
  /** `...runtime.api(services)` i `createApiServer`-avhengighetene: `{}` med flagget AV. */
  api(services: OrgSessionsServices): { orgSessions?: OrgSessionsApiDeps };
}

export const ORG_SESSIONS_OFF: OrgSessionsRuntime = Object.freeze({ enabled: false, grants: Object.freeze({}), api: () => ({}) });

/** Meldingen ved en ugyldig konfigurasjon: kun regelen i ord (flaggnavnene står i runbooken; medlemskapsflagget leses kun i `mc-membership.ts`). */
const CONFIG_HINT = "org-sesjoner krever at medlemskap v2 også er slått på, og en kjent verdi for step-up-valget (docs/runbooks/WPMC3_ORG_SESSIONS.md)";

/** Kastes ved en ugyldig konfigurasjon. Meldingen bærer kun problemkodene (aldri verdier). */
export class OrgSessionsConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`org_sessions_config_invalid: ${problems.join(",")}`);
    this.name = "OrgSessionsConfigError";
  }
}

/** Ren kontroll av miljøet (ingen database): kaster ved en ugyldig flaggverdi (`GuardSwitchInvalidError`) og `OrgSessionsConfigError` ved PÅ uten medlemskap v2 PÅ eller en ukjent step-up-verdi. AV kaster aldri. */
export function assertOrgSessionsConfig(env: Readonly<Record<string, string | undefined>> = process.env): void {
  assertGuardSwitches(env, [MC_ORG_SESSIONS_SWITCH]);
  const problems = orgSessionsConfigProblems(env);
  if (problems.length > 0) throw new OrgSessionsConfigError(problems);
}

export interface OrgSessionsStartupArgs {
  pool: pg.Pool;
  env?: Readonly<Record<string, string | undefined>>;
  /** Porten for IdP-helse (standard `healthy`). Wiring mot en ekte helsekilde er `DEFERRED`. */
  idpHealth?: IdpHealthSource;
  /** WP-MC4b: Company Lock (kun `JARVIS_MC_COMPANY_LOCK=observe|enforce`; `company-lock-wiring.ts`). Utelatt = `OrgSessionService` er NØYAKTIG MC-3s (ingen tier-lesing ved org-switch). */
  companyLock?: CompanyLockService | undefined;
  log?: (line: Record<string, unknown>) => void;
}

/** Kaster ved en ugyldig konfigurasjon eller en manglende migrasjon (kalleren avgjør hva det betyr; `orgSessionsOrExit` stopper prosessen). Uten flagget leses ingenting. */
export async function startOrgSessions(args: OrgSessionsStartupArgs): Promise<OrgSessionsRuntime> {
  const env = args.env ?? process.env;
  // WP-SECFIX8: en skrivefeil i flagget stopper oppstarten før noe annet, også når den ville tolkes som AV.
  assertGuardSwitches(env, [MC_ORG_SESSIONS_SWITCH]);
  if (!orgSessionsEnabled(env)) return ORG_SESSIONS_OFF;
  assertOrgSessionsConfig(env);
  // Migrasjon 162: kolonnene finnes? En feil her (42703) betyr at `migrate` ikke er kjørt; aldri tolket som «alt i orden».
  await args.pool.query("SELECT membership_epoch, policy_version FROM session_grants LIMIT 0");
  const log = args.log ?? ((line: Record<string, unknown>) => console.log(JSON.stringify(line)));
  const mode = switchStepUpMode(env);
  log({ msg: "mc_org_sessions_enabled", switch_stepup: mode, idp_health_port: args.idpHealth === undefined ? "default_healthy" : "injected" });
  return {
    enabled: true,
    grants: { orgSessions: true, ...(args.idpHealth !== undefined ? { idpHealth: args.idpHealth } : {}) },
    api: (services) => ({
      orgSessions: {
        service: new OrgSessionService({
          pool: args.pool,
          devices: services.devices,
          sessions: services.sessions,
          identity: services.identity,
          grants: services.grants,
          channelBindingMode: services.channelBindingMode,
          switchStepUp: mode,
          // Step-up = signert enhetsøkt fra en eier-kanal: DEN SAMME regelen som gatewayen og kontrollflatene håndhever (`ownerStepUpDenial`; core kan ikke importere Tool Gateway).
          stepUpSatisfied: (identity) => ownerStepUpDenial(identity) === undefined,
          ...(args.companyLock !== undefined ? { companyLock: args.companyLock } : {})
        })
      }
    })
  };
}

/** Prosess-inngangen (api): en ugyldig konfigurasjon eller en manglende migrasjon avslutter prosessen (kode 1) med en tydelig melding - ingen stille delvis oppstart. */
export async function orgSessionsOrExit(pool: pg.Pool, env: Readonly<Record<string, string | undefined>> = process.env, idpHealth?: IdpHealthSource, companyLock?: CompanyLockService): Promise<OrgSessionsRuntime> {
  try {
    return await startOrgSessions({ pool, env, ...(idpHealth !== undefined ? { idpHealth } : {}), ...(companyLock !== undefined ? { companyLock } : {}) });
  } catch (err) {
    if (err instanceof OrgSessionsConfigError) {
      console.error(JSON.stringify({ msg: "mc_org_sessions_config_invalid_refusing_to_start", problems: err.problems, hint: CONFIG_HINT }));
    } else {
      console.error(JSON.stringify({ msg: "mc_org_sessions_startup_failed_refusing_to_start", detail: err instanceof Error ? err.message : String(err), hint: "er migrasjon 162 kjørt? (docs/runbooks/WPMC3_ORG_SESSIONS.md)" }));
    }
    process.exit(1);
  }
}

/** Worker-inngangen: kun den rene konfigurasjonskontrollen (workeren utsteder aldri sesjoner og trenger ingen database her). Ugyldig konfigurasjon avslutter prosessen (kode 1). */
export function orgSessionsConfigOrExit(env: Readonly<Record<string, string | undefined>> = process.env): void {
  try {
    assertOrgSessionsConfig(env);
  } catch (err) {
    console.error(JSON.stringify({ msg: "mc_org_sessions_config_invalid_refusing_to_start", problems: err instanceof OrgSessionsConfigError ? err.problems : ["unknown"], hint: CONFIG_HINT }));
    process.exit(1);
  }
}
