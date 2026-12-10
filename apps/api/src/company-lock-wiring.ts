import type pg from "pg";
import { companyLockConfigProblems, companyLockMode, type CompanyLockMode, type CompanyLockSignal, type CompanyLockSignalSink, type DeviceTrustPolicy } from "@jarvis/contracts";
import { CompanyLockService, PgApprovalPromptLedger, PgCompanyLockRiskSource, PgInitiatorDeviceCheck, PgSecondDeviceEvidenceVerifier, redactForLog, type PromptGuardPort } from "@jarvis/core";
import type { SecondDeviceWiring } from "./authority-v2-wiring.ts";

/**
 * WP-MC4b (HF3 MC-4 del b, K3/K4/K8/K11): oppstarten av Company Lock, prompt-vernet og andre-enhet-kilden i api- OG worker-prosessen, KUN med `JARVIS_MC_COMPANY_LOCK=observe` eller `enforce` (eksakt). Flagget leses ÉN gang per prosess, her (og i den rene kontrollen under).
 *
 * AV (usatt, tom streng eller `off`): ingenting skjer - ingen databaselesing, ingen endring, og alle deler under er tomme objekter eller `undefined` (som spres inn i `SessionGrantService`, `OrgSessionService`, `ConfirmationStore` og `authorityV2ForProcess` uten effekt),
 * så prosessen er identisk med main (ingen ny SQL i utstedelse, verify eller org-switch; ingen prompt-ledger; ingen andre-enhet-kilde: en policy som krever en andre enhet gir fortsatt `second_device_unavailable`).
 * UKJENT verdi (en skrivefeil, `Enforce`, `true`) eller PÅ uten org-sesjoner: api OG worker nekter å starte (kode 1), og meldingen bærer kun problemkoden, aldri verdien.
 * PÅ: (1) api og worker sjekker at migrasjon 168 er kjørt (kolonnen, policytabellen og prompt-ledgeren finnes; ellers stopper oppstarten); (2) `service` er `CompanyLockService` (modus, lock-policyer, risikokilde og signalmottaker); (3) `promptGuard` er prompt-ledgeren (anti-MFA-fatigue; `enforce` nekter, `observe`
 * skriver kun bevis); (4) KUN i api og KUN med `enforce`: `secondDevice` er den ekte andre-enhet-kilden og den servereide initiator-vakten (workeren utsteder aldri grants og har ingen initierende enhet). Signalmottakeren er en strukturert loggline (kun id-er og faste koder; ingen avhengighet til MC-13a).
 */
export interface CompanyLockRuntime {
  readonly mode: CompanyLockMode;
  readonly enabled: boolean;
  /** Lock-tjenesten når flagget er PÅ; `undefined` ellers. */
  readonly service: CompanyLockService | undefined;
  /** Valg til `new SessionGrantService(pool, { ...opts, ...runtime.grants })`: `{}` med flagget AV (og i worker). */
  readonly grants: { companyLock?: CompanyLockService };
  /**
   * Valg til `authorityV2ForProcess(pool, { ...args, ...runtime.secondDevice(trustPolicy) })`: andre-enhet-kilden og initiator-vakten (kun api med `enforce`), `{}` ellers. En funksjon fordi tillitspolicyen (MC-4a) først er kjent når device trust er startet;
   * org-sesjoner og lock må startes FØR det (lock-tjenesten er en avhengighet til org-sesjonene).
   */
  readonly secondDevice: (trustPolicy?: DeviceTrustPolicy) => { secondDevice?: SecondDeviceWiring };
  /** Prompt-ledgeren til `new ConfirmationStore(pool, undefined, runtime.promptGuard)`; `undefined` med flagget AV. */
  readonly promptGuard: PromptGuardPort | undefined;
}

export const COMPANY_LOCK_OFF: CompanyLockRuntime = Object.freeze({ mode: "off", enabled: false, service: undefined, grants: Object.freeze({}), secondDevice: () => ({}), promptGuard: undefined });

/** Kastes ved en ugyldig konfigurasjon. Meldingen bærer kun problemkodene (aldri verdier). */
export class CompanyLockConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`company_lock_config_invalid: ${problems.join(",")}`);
    this.name = "CompanyLockConfigError";
  }
}

const CONFIG_HINT = "JARVIS_MC_COMPANY_LOCK må være off, observe eller enforce, og observe/enforce krever org-sesjoner (docs/runbooks/WPMC4B_COMPANY_LOCK_RECOVERY.md)";

/** Ren kontroll av miljøet (ingen database): kaster `CompanyLockConfigError` ved en ukjent verdi eller PÅ uten org-sesjoner. AV og tom kaster aldri. */
export function assertCompanyLockConfig(env: Readonly<Record<string, string | undefined>> = process.env): void {
  const problems = companyLockConfigProblems(env);
  if (problems.length > 0) throw new CompanyLockConfigError(problems);
}

/** Signalmottakeren i produksjon: én strukturert loggline per signal (kun id-er og faste koder; aldri tekst fra en bruker). Ingen avhengighet til MC-13a: en senere produsent kan koble samme port til Security Event Plane. */
export class LoggingCompanyLockSignalSink implements CompanyLockSignalSink {
  constructor(private readonly log: (line: Record<string, unknown>) => void = (line) => console.log(JSON.stringify(line))) {}

  emit(signal: CompanyLockSignal): void {
    this.log({
      msg: "mc_company_lock_signal", kind: signal.kind, tenant_id: signal.tenant_id, code: signal.code, at_ms: signal.at_ms,
      ...(signal.person_id !== undefined ? { person_id: signal.person_id } : {}), ...(signal.device_id !== undefined ? { device_id: signal.device_id } : {}), ...(signal.count !== undefined ? { count: signal.count } : {})
    });
  }
}

export interface CompanyLockStartupArgs {
  pool: pg.Pool;
  env?: Readonly<Record<string, string | undefined>>;
  /** `api` (standard) bygger også andre-enhet-kilden (med `enforce`); `worker` bygger kun lock-tjenesten og prompt-ledgeren. */
  role?: "api" | "worker";
  log?: (line: Record<string, unknown>) => void;
}

/** Kaster ved en ugyldig konfigurasjon eller en manglende migrasjon (`companyLockOrExit` stopper prosessen). Uten flagget leses ingenting. */
export async function startCompanyLock(args: CompanyLockStartupArgs): Promise<CompanyLockRuntime> {
  const env = args.env ?? process.env;
  // Konfigurasjonen kontrolleres FØRST (også når verdien ville tolkes som `off`): en ukjent verdi er aldri en stille `off`.
  assertCompanyLockConfig(env);
  const mode = companyLockMode(env);
  if (mode === "off") return COMPANY_LOCK_OFF;
  // Migrasjon 168: kolonnen og tabellene finnes? En feil her (42703/42P01) betyr at `migrate` ikke er kjørt; aldri tolket som «alt i orden».
  await args.pool.query("SELECT last_seen_at FROM session_grants LIMIT 0");
  await args.pool.query("SELECT version, policy_digest FROM org_lock_policies LIMIT 0");
  await args.pool.query("SELECT event_id, parameters_hash FROM approval_prompt_events LIMIT 0");
  const log = args.log ?? ((line: Record<string, unknown>) => console.log(JSON.stringify(line)));
  const role = args.role ?? "api";
  log({ msg: "mc_company_lock_enabled", mode, role });
  const service = new CompanyLockService({ mode, risk: new PgCompanyLockRiskSource(args.pool), signals: new LoggingCompanyLockSignalSink(log) });
  const promptGuard = new PgApprovalPromptLedger({ lock: service });
  // Andre-enhet-kilden kun i api og kun med `enforce` (observe skriver kun `company_lock.would_deny`; uten den gir en policy som krever en andre enhet fortsatt `second_device_unavailable`).
  const secondDevice = (trustPolicy?: DeviceTrustPolicy): { secondDevice?: SecondDeviceWiring } =>
    role === "api" && mode === "enforce"
      ? {
          secondDevice: {
            verifier: new PgSecondDeviceEvidenceVerifier(args.pool, { ...(trustPolicy !== undefined ? { trustPolicy } : {}), onDenied: (event) => log({ msg: "mc_second_device_denied", code: event.code, tenant_id: event.tenant_id }) }),
            initiator: new PgInitiatorDeviceCheck(args.pool)
          }
        }
      : {};
  return { mode, enabled: true, service, grants: role === "api" ? { companyLock: service } : {}, secondDevice, promptGuard };
}

/** Prosess-inngangen (api og worker): en ugyldig konfigurasjon eller en manglende migrasjon avslutter prosessen (kode 1) med en tydelig melding - ingen stille delvis oppstart. */
export async function companyLockOrExit(pool: pg.Pool, env: Readonly<Record<string, string | undefined>> = process.env, role: "api" | "worker" = "api"): Promise<CompanyLockRuntime> {
  try {
    return await startCompanyLock({ pool, env, role });
  } catch (err) {
    if (err instanceof CompanyLockConfigError) {
      console.error(JSON.stringify({ msg: "mc_company_lock_config_invalid_refusing_to_start", problems: err.problems, hint: CONFIG_HINT }));
    } else {
      console.error(JSON.stringify({ msg: "mc_company_lock_startup_failed_refusing_to_start", detail: redactForLog(err instanceof Error ? err.message : String(err), 200), hint: "er migrasjon 168 kjørt? (docs/runbooks/WPMC4B_COMPANY_LOCK_RECOVERY.md)" }));
    }
    process.exit(1);
  }
}
