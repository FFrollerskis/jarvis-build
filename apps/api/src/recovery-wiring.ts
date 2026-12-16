import type pg from "pg";
import {
  MC_RECOVERY_SOURCE_KEY_ENV, RECOVERY_CONTACT_SECRET_KEY_RE, configuredConfirmWindowS, configuredCoolingOffS, recoveryConfigProblems, recoveryMode,
  type IdentityRecoveryPort, type RecoveryMode, type RecoverySignal, type RecoverySignalSink
} from "@jarvis/contracts";
import {
  ChainedAlertChannelConfigSource, EnvAlertChannelConfigSource, PgRecoveryContactSource, RecoveryContactService, RecoveryNotifier, RecoveryService, SecretProviderAlertChannelConfigSource, redactForLog,
  type AlertChannelConfigSource, type AlertTransport, type DeviceTrustService, type IndependentChannelKind, type RecoverySecretReader
} from "@jarvis/core";
import { createSmsAlertTransport, createTelegramAlertTransport } from "./security-alert-channel.ts";
import type { RecoveryApiDeps } from "./recovery-routes.ts";

/**
 * WP-MC4b (HF3 MC-4 del b, K5/K6/K8/K9/K11): oppstarten av recovery i api-prosessen, KUN med `JARVIS_MC_RECOVERY=on` (eksakt). Flagget leses ÉN gang per prosess, her (og i den rene kontrollen under; worker har kun kontrollen).
 *
 * AV (usatt, tom streng eller `off`): ingenting skjer - ingen databaselesing, ingen timer, ingen rute, og `api()` er et tomt objekt (som spres inn i `ApiDeps` uten effekt), så prosessen er identisk med main (alle recovery-stier gir den vanlige 404-en).
 * UKJENT verdi (en skrivefeil, `ON`, `true`) eller PÅ uten medlemskap v2, device trust (`observe`/`enforce`) eller med en ugyldig nedkjøling: api OG worker nekter å starte (kode 1), og meldingen bærer kun problemkoden, aldri verdien.
 * PÅ: (1) api sjekker at migrasjon 167 er kjørt; (2) `RecoveryService` over de EKSISTERENDE MC-13a-transportene (SMS og Telegram, plattformkanalen fra miljø og så hemmelighetsleverandøren) og `DeviceTrustService` som `recovery_started`-mottaker (MC-4a; uendret); (3) `RecoveryContactService`
 * (kontakter, test-send og bytte); (4) et sveip hvert minutt (`tick`: varsler en stående forespørsel, blokkerer en hengt utsendelse, flytter utløpt nedkjøling til `awaiting_approval`, utløper (også en UBEKREFTET uautentisert start etter bekreftelsesfristen, uten å ha rørt noen enhet), rydder forsøkslageret,
 * aktiverer et ferdig kontaktbytte og sender bytte-varselet på nytt til den gamle kontakten til det er levert). Godkjenning og fullføring er IKKE her (admin-banen: `ops/nas/recovery.sh`). Fiks-runde 1: `JARVIS_RECOVERY_SOURCE_KEY` (valgfri, minst 32 tegn) er HMAC-nøkkelen for kilde-/subjektreferansene i forsøkslageret,
 * `JARVIS_MC_RECOVERY_CONFIRM_WINDOW_S` (valgfri, 3600 til 604800, standard 86400) er bekreftelsesfristen for en uautentisert start.
 * Signalmottakeren er en strukturert loggline (kun id-er og faste koder; ingen avhengighet til MC-13a). Succession har ingen rute: den finnes kun som tjeneste og ops-CLI.
 */
export interface RecoveryRuntime {
  readonly mode: RecoveryMode;
  readonly enabled: boolean;
  readonly service: RecoveryService | undefined;
  readonly contacts: RecoveryContactService | undefined;
  /** `...runtime.api()` i `createApiServer`-avhengighetene: `{}` med flagget AV. */
  api(): { recovery?: RecoveryApiDeps };
  /** Stopper sveipet (nedstenging og tester). */
  readonly stop: () => void;
}

const NOOP_STOP = (): void => undefined;
export const RECOVERY_OFF: RecoveryRuntime = Object.freeze({ mode: "off", enabled: false, service: undefined, contacts: undefined, api: () => ({}), stop: NOOP_STOP });

/** Sveipets periode (ms): nedkjølingen er timer, så et minutt er mer enn presist nok. */
export const RECOVERY_SWEEP_MS = 60_000;

/** Kastes ved en ugyldig konfigurasjon. Meldingen bærer kun problemkodene (aldri verdier). */
export class RecoveryConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`recovery_config_invalid: ${problems.join(",")}`);
    this.name = "RecoveryConfigError";
  }
}

const CONFIG_HINT = "JARVIS_MC_RECOVERY må være off eller on; on krever medlemskap v2, device trust (observe eller enforce) og en gyldig nedkjøling (docs/runbooks/WPMC4B_COMPANY_LOCK_RECOVERY.md)";

/** Ren kontroll av miljøet (ingen database): kaster `RecoveryConfigError` ved en ukjent verdi eller PÅ uten forutsetningene. AV og tom kaster aldri. */
export function assertRecoveryConfig(env: Readonly<Record<string, string | undefined>> = process.env): void {
  const problems = recoveryConfigProblems(env);
  if (problems.length > 0) throw new RecoveryConfigError(problems);
}

/** Signalmottakeren i produksjon: én strukturert loggline per signal (kun id-er og faste koder). */
export class LoggingRecoverySignalSink implements RecoverySignalSink {
  constructor(private readonly log: (line: Record<string, unknown>) => void = (line) => console.log(JSON.stringify(line))) {}

  emit(signal: RecoverySignal): void {
    this.log({
      msg: "mc_recovery_signal", kind: signal.kind, tenant_id: signal.tenant_id, code: signal.code, at_ms: signal.at_ms,
      ...(signal.recovery_id !== undefined ? { recovery_id: signal.recovery_id } : {}), ...(signal.person_id !== undefined ? { person_id: signal.person_id } : {}), ...(signal.count !== undefined ? { count: signal.count } : {})
    });
  }
}

/**
 * IdP-passnøkkel-porten i produksjon: ÆRLIG «ikke koblet til». Selve tilbakestillingen hos identitetsleverandøren er `EXTERNAL`/`BLOCKED_EXTERNAL` (ingen leverandøradapter i denne pakken; CLAUDE.md regel 3): `new_passkey` og `account_recovery` kan ikke fullføres før en adapter er koblet på og gir
 * `idp_unavailable` (recoveryen forblir `approved`: prøv igjen eller avbryt); `lost_device` fullføres med innrullingsbillett uten IdP.
 */
export class UnavailableIdentityRecoveryPort implements IdentityRecoveryPort {
  resetPasskey(): Promise<{ readonly ok: false; readonly code: "idp_unavailable" }> {
    return Promise.resolve({ ok: false, code: "idp_unavailable" });
  }
}

/** Navnene en kontaktpeker kan peke på i produksjon: kun AVLEDEDE `RECOVERY_CONTACT_<16 store hex>`-navn (en peker i databasen kan aldri lese en vilkårlig hemmelighet; bindingen til (tenant, person) håndheves av databasens CHECK og av kontaktkilden; verdien brukes uansett kun som en adresse etter formkontroll). */
export const RECOVERY_CONTACT_SECRET_KEY = RECOVERY_CONTACT_SECRET_KEY_RE;

/**
 * Leser verdien en kontaktpeker viser til via hemmelighetsleverandøren (Infisical først, så miljø: den samme kjeden som resten av api). MC-5a-hvelvets stibaserte oppslag kobles av MC-9 (`DEFERRED`): i dag er `secret_key` det flate navnet og `secret_path`
 * er reservert. Kun `RECOVERY_CONTACT_*`-navn kan leses; alt annet er `missing`. En kastet feil er `unavailable`; en tom verdi er `missing`.
 */
export class ProviderRecoverySecretReader implements RecoverySecretReader {
  constructor(private readonly provider: { get(ref: string): Promise<string | null | undefined> }) {}

  async read(_path: string, key: string): Promise<{ readonly status: "found"; readonly value: string } | { readonly status: "missing" } | { readonly status: "unavailable" }> {
    if (!RECOVERY_CONTACT_SECRET_KEY.test(key)) return { status: "missing" };
    try {
      const value = await this.provider.get(key);
      return typeof value === "string" && value.trim() !== "" ? { status: "found", value } : { status: "missing" };
    } catch {
      return { status: "unavailable" };
    }
  }
}

export interface RecoveryComposeArgs {
  pool: pg.Pool;
  env?: Readonly<Record<string, string | undefined>>;
  /** MC-4a: `recovery_started`-mottakeren (nedgradering av subjektets enheter). */
  trust: DeviceTrustService;
  /** Hemmelighetsleverandøren (kanalens andre kilde og kontaktpekerne). */
  secretProvider?: { get(ref: string): Promise<string | null | undefined> };
  log?: (line: Record<string, unknown>) => void;
  /** Kun tester. */
  transports?: Partial<Record<IndependentChannelKind, AlertTransport>>;
}

/** Setter sammen tjenestene (delt av api-oppstarten og ops-CLI-en: samme kanal, samme kontaktkilde, samme signalmottaker). Ingen database leses her. */
export function composeRecovery(args: RecoveryComposeArgs): { service: RecoveryService; contacts: RecoveryContactService; notifier: RecoveryNotifier; channel: AlertChannelConfigSource; secrets: RecoverySecretReader; signals: RecoverySignalSink } {
  const env = args.env ?? process.env;
  const log = args.log ?? ((line: Record<string, unknown>) => console.log(JSON.stringify(line)));
  const sources: AlertChannelConfigSource[] = [new EnvAlertChannelConfigSource(env)];
  if (args.secretProvider !== undefined) sources.push(new SecretProviderAlertChannelConfigSource(args.secretProvider));
  const channel = new ChainedAlertChannelConfigSource(sources);
  const secrets: RecoverySecretReader = args.secretProvider !== undefined ? new ProviderRecoverySecretReader(args.secretProvider) : { read: () => Promise.resolve({ status: "missing" as const }) };
  const notifier = new RecoveryNotifier({ channel, transports: args.transports ?? { sms: createSmsAlertTransport(), telegram: createTelegramAlertTransport() } });
  const signals = new LoggingRecoverySignalSink(log);
  const sourceKey = env[MC_RECOVERY_SOURCE_KEY_ENV];
  const service = new RecoveryService({
    pool: args.pool, notifier, contacts: new PgRecoveryContactSource({ pool: args.pool, channel, secrets }), trustSignals: args.trust, signals, coolingOffS: configuredCoolingOffS(env), confirmWindowS: configuredConfirmWindowS(env),
    ...(sourceKey !== undefined && sourceKey !== "" ? { sourceKey } : {})
  });
  const contacts = new RecoveryContactService({ pool: args.pool, notifier, secrets, channel, signals });
  return { service, contacts, notifier, channel, secrets, signals };
}

export interface RecoveryStartupArgs {
  pool: pg.Pool;
  env?: Readonly<Record<string, string | undefined>>;
  /** MC-4a: `recovery_started`-mottakeren (nedgradering av subjektets enheter). Påkrevd når flagget er PÅ. */
  deviceTrust: { readonly service: DeviceTrustService | undefined };
  /** Hemmelighetsleverandøren (kanalens andre kilde og kontaktpekerne). */
  secretProvider?: { get(ref: string): Promise<string | null | undefined> };
  log?: (line: Record<string, unknown>) => void;
  /** Kun tester. */
  sweepIntervalMs?: number;
  transports?: Partial<Record<IndependentChannelKind, AlertTransport>>;
  routes?: Pick<RecoveryApiDeps, "minResponseMs" | "background" | "sleep">;
}

/** Kaster ved en ugyldig konfigurasjon eller en manglende migrasjon (`recoveryOrExit` stopper prosessen). Uten flagget leses ingenting. */
export async function startRecovery(args: RecoveryStartupArgs): Promise<RecoveryRuntime> {
  const env = args.env ?? process.env;
  // Konfigurasjonen kontrolleres FØRST (også når verdien ville tolkes som `off`): en ukjent verdi er aldri en stille `off`.
  assertRecoveryConfig(env);
  if (recoveryMode(env) === "off") return RECOVERY_OFF;
  const trust = args.deviceTrust.service;
  if (trust === undefined) throw new RecoveryConfigError(["recovery_requires_device_trust"]);
  // Migrasjon 167: tabellene finnes? En feil her (42P01) betyr at `migrate` ikke er kjørt; aldri tolket som «alt i orden».
  await args.pool.query("SELECT recovery_id, cancel_token_hash, confirm_token_hash, confirm_deadline FROM recovery_requests LIMIT 0");
  await args.pool.query("SELECT attempt_id, subject_ref, source_ref FROM recovery_attempts LIMIT 0");
  await args.pool.query("SELECT contact_id, secret_path FROM recovery_contacts LIMIT 0");
  const log = args.log ?? ((line: Record<string, unknown>) => console.log(JSON.stringify(line)));
  const { service, contacts } = composeRecovery({
    pool: args.pool, env, trust, ...(args.secretProvider !== undefined ? { secretProvider: args.secretProvider } : {}), log, ...(args.transports !== undefined ? { transports: args.transports } : {})
  });
  log({ msg: "mc_recovery_enabled", cooling_off_s: configuredCoolingOffS(env) ?? "default", confirm_window_s: configuredConfirmWindowS(env) ?? "default" });

  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    Promise.all([service.tick(), contacts.tick()]).then(
      ([summary, contact]) => {
        // Et teller-sveip uten annet arbeid (kun rydding) logges ikke hver minutt; `catalog_capped` (tenantkatalogen er kuttet) logges alltid.
        const worked = summary.advanced + summary.blocked + summary.awaiting_approval + summary.expired + summary.unconfirmed_expired + contact.activated + contact.notified;
        if (worked > 0 || summary.catalog_capped || contact.catalog_capped) {
          log({
            msg: "mc_recovery_sweep", advanced: summary.advanced, blocked: summary.blocked, awaiting_approval: summary.awaiting_approval, expired: summary.expired, unconfirmed_expired: summary.unconfirmed_expired,
            attempts_pruned: summary.attempts_pruned, catalog_capped: summary.catalog_capped || contact.catalog_capped, contacts_activated: contact.activated, contacts_notified: contact.notified
          });
        }
      },
      (err: unknown) => log({ msg: "mc_recovery_sweep_failed", code: (err as { code?: unknown } | null)?.code ?? "unknown" })
    ).finally(() => {
      running = false;
    });
  }, args.sweepIntervalMs ?? RECOVERY_SWEEP_MS);
  timer.unref();
  return { mode: "on", enabled: true, service, contacts, api: () => ({ recovery: { service, contacts, ...(args.routes ?? {}) } }), stop: () => clearInterval(timer) };
}

/** Prosess-inngangen (api): en ugyldig konfigurasjon eller en manglende migrasjon avslutter prosessen (kode 1) med en tydelig melding - ingen stille delvis oppstart. */
export async function recoveryOrExit(
  pool: pg.Pool,
  deviceTrust: { readonly service: DeviceTrustService | undefined },
  secretProvider?: { get(ref: string): Promise<string | null | undefined> },
  env: Readonly<Record<string, string | undefined>> = process.env
): Promise<RecoveryRuntime> {
  try {
    return await startRecovery({ pool, env, deviceTrust, ...(secretProvider !== undefined ? { secretProvider } : {}) });
  } catch (err) {
    if (err instanceof RecoveryConfigError) {
      console.error(JSON.stringify({ msg: "mc_recovery_config_invalid_refusing_to_start", problems: err.problems, hint: CONFIG_HINT }));
    } else {
      console.error(JSON.stringify({ msg: "mc_recovery_startup_failed_refusing_to_start", detail: redactForLog(err instanceof Error ? err.message : String(err), 200), hint: "er migrasjon 167 kjørt? (docs/runbooks/WPMC4B_COMPANY_LOCK_RECOVERY.md)" }));
    }
    process.exit(1);
  }
}

/** Worker-inngangen: kun den rene konfigurasjonskontrollen (workeren har ingen recovery-rute og kjører ikke sveipet). Ugyldig konfigurasjon avslutter prosessen (kode 1). */
export function recoveryConfigOrExit(env: Readonly<Record<string, string | undefined>> = process.env): void {
  try {
    assertRecoveryConfig(env);
  } catch (err) {
    console.error(JSON.stringify({ msg: "mc_recovery_config_invalid_refusing_to_start", problems: err instanceof RecoveryConfigError ? err.problems : ["unknown"], hint: CONFIG_HINT }));
    process.exit(1);
  }
}
