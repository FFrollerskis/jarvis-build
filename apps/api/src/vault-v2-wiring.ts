import type pg from "pg";
import {
  parseVaultEnvironment, vaultV2ConfigProblems, vaultV2Mode, vaultV2Warnings,
  type VaultEnvironment, type VaultSignal, type VaultSignalSink, type VaultV2ConfigProblem, type VaultV2Mode
} from "@jarvis/contracts";
import {
  OrgSecretResolver, PgCredentialAgeSource, PgSecretRefReader, PgVaultAuditSink, SecretRefRegistry,
  type MachineIdentityProvider, type OrgCredentialResolver, type OrgVaultReader
} from "@jarvis/core";
import { InfisicalOrgVaultReader, infisicalOrgVaultConfigFromEnv } from "@jarvis/tool-gateway";

/**
 * WP-MC5b (HF3 MC-5 del b, K4/K9): oppstarten av vault v2 (per-org `secret_ref`-resolver, miljøvakt) i api- OG worker-prosessen, KUN med `JARVIS_MC_VAULT_V2=observe` eller `enforce` (eksakt). Flagget leses ÉN gang per prosess, her (og i den rene kontrollen under).
 *
 * AV (usatt, tom streng eller `off`): ingenting skjer - ingen databaselesing, ingen endring, `gateway` er et tomt objekt (spres inn i `ToolGateway` uten effekt) og `bindLegacyProvider` er en no-op, så prosessen er identisk med main (ingen ny lesing, ingen ny avslagskode).
 * UKJENT verdi (en skrivefeil, `Enforce`, `true`): api OG worker nekter å starte (kode 1), og meldingen bærer kun problemkoden, aldri verdien. PÅ: `JARVIS_ENV` MÅ være et lukket miljø (`dev|staging|prod|recovery`; usatt/ukjent stopper oppstarten), og med `enforce` MÅ `INFISICAL_ENV` være usatt eller
 * lik prosessmiljøet. Oppstarten sjekker at migrasjon 174 er kjørt.
 *   - `observe`: resolveren beregner og reviderer `vault.would_deny` men bruker alltid den eldre stien; ingen miljøendring på leverandørleseren (advarsel hvis `INFISICAL_ENV` avviker).
 *   - `enforce`: styrte refs løses via per-org-hvelvet med en scope-bundet identitet; den eldre `InfisicalSecretProvider` får et EKSPLISITT, validert miljø (`bindLegacyProvider`) i stedet for `INFISICAL_ENV || "dev"`.
 * Maskinidentitetene (`identity`) har INGEN produksjonskilde ennå (BLOCKED_EXTERNAL/MC9: eieren oppretter én identitet per organisasjon og miljø, en megler leverer dem kortlevd): uten en kilde nekter `enforce` styrte refs (`scope_unavailable`, fail closed) og `observe` virker fullt ut.
 * Se docs/runbooks/WPMC5B_VAULT_V2.md.
 */
export type VaultProcessKind = "api" | "worker";

export interface LegacyEnvironmentBindable {
  setEnvironment(environment: string): void;
}

/** Utfallet av den daglige rotasjonsmålingen (`rotationSweep`): `ran: false` med flagget AV; `failed` bærer kun feilklassen (aldri meldingstekst). */
export interface VaultRotationSweepOutcome {
  readonly ran: boolean;
  readonly assessed: number;
  readonly reported: number;
  readonly already_reported: number;
  readonly failed: string | null;
}

export interface VaultV2Runtime {
  readonly mode: VaultV2Mode;
  readonly enabled: boolean;
  /** Prosessens validerte miljø (kun når flagget er PÅ). */
  readonly environment: VaultEnvironment | undefined;
  /** Resolveren (observe/enforce); `undefined` med flagget AV. */
  readonly resolver: OrgSecretResolver | undefined;
  /** Valg til `new ToolGateway(..., { ...runtime.gateway })`: `{}` med flagget AV. */
  readonly gateway: { orgSecrets?: OrgCredentialResolver };
  /** EV-17-kilden for MÅLT alder (observe/enforce); `undefined` med flagget AV (EV-17-seksjonen er da uendret). Kun lesing over registeret. */
  readonly credentialAges: PgCredentialAgeSource | undefined;
  /**
   * Daglig rotasjonsmåling for én tenant (WP-MC5b K6): `vault.rotation_overdue` (revisjon, høyst én gang per døgn per ref) og signal for hvert levende ref som er `overdue`/`stale`. Endrer ALDRI en status (kalenderen er en måling, ikke en sperre; D-41). Kaster aldri: en feil logges
   * med feilklassen og gir `failed`. Kjøres av det EKSISTERENDE daglige tilkoblingssveipet (`connector-health-sweep`), ingen ny planlegger. En no-op med flagget AV.
   */
  rotationSweep(tenantId: string): Promise<VaultRotationSweepOutcome>;
  /** Gir den eldre `InfisicalSecretProvider` et EKSPLISITT, validert miljø (kun `enforce`); en no-op ellers. Kalles ÉN gang rett etter at leseren er konstruert, før noe oppslag. */
  bindLegacyProvider(provider: LegacyEnvironmentBindable): void;
}

const noop = (): void => undefined;
const SWEEP_OFF: VaultRotationSweepOutcome = Object.freeze({ ran: false, assessed: 0, reported: 0, already_reported: 0, failed: null });
export const VAULT_V2_OFF: VaultV2Runtime = Object.freeze({
  mode: "off", enabled: false, environment: undefined, resolver: undefined, gateway: Object.freeze({}), credentialAges: undefined, rotationSweep: async () => SWEEP_OFF, bindLegacyProvider: noop
});

/** Feilklassen (kun navnet, aldri meldingsteksten) til loggen. */
const errorName = (err: unknown): string => {
  const name = typeof err === "object" && err !== null ? (err as { name?: unknown }).name : undefined;
  return typeof name === "string" && /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(name) ? name : "Error";
};

/** Kastes ved en ugyldig konfigurasjon. Meldingen bærer kun problemkodene (aldri verdier). */
export class VaultV2ConfigError extends Error {
  constructor(readonly problems: readonly VaultV2ConfigProblem[]) {
    super(`vault_v2_config_invalid: ${problems.join(",")}`);
    this.name = "VaultV2ConfigError";
  }
}

const CONFIG_HINT = "JARVIS_MC_VAULT_V2 må være off, observe eller enforce; med observe/enforce må JARVIS_ENV være dev, staging, prod eller recovery, og med enforce må INFISICAL_ENV være usatt eller lik JARVIS_ENV (docs/runbooks/WPMC5B_VAULT_V2.md)";

/** Ren kontroll av miljøet (ingen database): kaster `VaultV2ConfigError` ved en ukjent modus, et manglende/ukjent miljø (PÅ) eller (enforce) et avvikende `INFISICAL_ENV`. AV og tom kaster aldri. */
export function assertVaultV2Config(env: Readonly<Record<string, string | undefined>> = process.env): void {
  const problems = vaultV2ConfigProblems(env);
  if (problems.length > 0) throw new VaultV2ConfigError(problems);
}

/** Signalmottakeren i produksjon: en strukturert loggline (kun faste koder og id-er; aldri verdi eller lokator). MC13a-kobling (Security Event Plane) kommer med hook-pakken; en feil i mottakeren kan aldri endre en avgjørelse. */
export function loggingVaultSignalSink(log: (line: Record<string, unknown>) => void = (line) => console.log(JSON.stringify(line))): VaultSignalSink {
  return { emit: (signal: VaultSignal) => { log({ msg: "vault_signal", ...signal }); } };
}

export interface VaultV2StartupArgs {
  pool: pg.Pool;
  processKind: VaultProcessKind;
  env?: Readonly<Record<string, string | undefined>>;
  log?: (line: Record<string, unknown>) => void;
  signals?: VaultSignalSink;
  /** Maskinidentiteter pr scope (`enforce`); utelatt = ingen kilde (BLOCKED_EXTERNAL/MC9): styrte refs nektes i `enforce`. */
  identity?: MachineIdentityProvider;
  /** Overstyrer hvelv-leseren (tester); i drift bygges `InfisicalOrgVaultReader` fra `INFISICAL_URL`/`INFISICAL_PROJECT_ID` og det validerte miljøet. */
  vault?: OrgVaultReader;
}

/** Kaster ved en ugyldig konfigurasjon eller en manglende migrasjon (`vaultV2OrExit` stopper prosessen). Uten flagget leses ingenting. */
export async function startVaultV2(args: VaultV2StartupArgs): Promise<VaultV2Runtime> {
  const env = args.env ?? process.env;
  // Konfigurasjonen kontrolleres FØRST (også når verdien ville tolkes som `off`): en ukjent verdi er aldri en stille `off`.
  assertVaultV2Config(env);
  const mode = vaultV2Mode(env);
  if (mode === "off") return VAULT_V2_OFF;
  const environment = parseVaultEnvironment(env["JARVIS_ENV"]);
  if (environment === null) throw new VaultV2ConfigError(["vault_v2_environment_invalid"]); // utilgjengelig etter assertVaultV2Config, men aldri en stille antakelse
  const log = args.log ?? ((line: Record<string, unknown>) => console.log(JSON.stringify(line)));
  // Migrasjon 174: tabellene finnes? En feil her (42P01) betyr at `migrate` ikke er kjørt; aldri tolket som «alt i orden».
  await args.pool.query("SELECT secret_ref_id, tenant_id, environment, vault_locator, status, last_used_at FROM secret_refs LIMIT 0");
  await args.pool.query("SELECT event_id, secret_ref_id, to_status FROM secret_ref_events LIMIT 0");
  for (const warning of vaultV2Warnings(env)) log({ msg: "mc_vault_v2_warning", code: warning });
  let vault: OrgVaultReader | undefined = args.vault;
  if (vault === undefined) {
    const config = infisicalOrgVaultConfigFromEnv(env, environment);
    if (config.ok) vault = new InfisicalOrgVaultReader(config.config);
    else log({ msg: "mc_vault_v2_warning", code: "vault_unconfigured", problems: config.problems, effect: mode === "enforce" ? "styrte_refs_nektes" : "ingen" });
  }
  if (mode === "enforce" && args.identity === undefined) log({ msg: "mc_vault_v2_warning", code: "identity_source_not_configured", effect: "styrte_refs_nektes" });
  const signals = args.signals ?? loggingVaultSignalSink(log);
  const resolver = new OrgSecretResolver({
    mode, environment, defaultJobClass: args.processKind === "api" ? "interactive" : "scheduled", registry: new PgSecretRefReader(args.pool), audit: new PgVaultAuditSink(args.pool),
    signals, ...(args.identity !== undefined ? { identity: args.identity } : {}), ...(vault !== undefined ? { vault } : {})
  });
  // Rotasjonsmålingen skriver kun revisjonsrader (aldri en status): registeret er konstruert med runtime-poolen, hvis rolle uansett ikke har skriverett til `secret_refs` utover `last_used_at`.
  const registry = new SecretRefRegistry(args.pool, { signals });
  log({ msg: "mc_vault_v2_enabled", mode, environment, process: args.processKind, vault_configured: vault !== undefined, identity_configured: args.identity !== undefined });
  return {
    mode, enabled: true, environment, resolver, gateway: { orgSecrets: resolver }, credentialAges: new PgCredentialAgeSource(args.pool, { environment }),
    rotationSweep: async (tenantId: string): Promise<VaultRotationSweepOutcome> => {
      try {
        const swept = await registry.sweepOverdue(tenantId);
        if (swept.reported > 0) log({ msg: "vault_rotation_sweep_reported", ...swept });
        return { ran: true, assessed: swept.assessed, reported: swept.reported, already_reported: swept.already_reported, failed: null };
      } catch (err) {
        const failed = errorName(err);
        log({ msg: "vault_rotation_sweep_failed", error_class: failed });
        return { ran: true, assessed: 0, reported: 0, already_reported: 0, failed };
      }
    },
    bindLegacyProvider: (provider: LegacyEnvironmentBindable) => {
      if (mode === "enforce") provider.setEnvironment(environment);
    }
  };
}

/** Prosess-inngangen (api og worker): en ugyldig konfigurasjon eller en manglende migrasjon avslutter prosessen (kode 1) med en tydelig melding - ingen stille delvis oppstart. */
export async function vaultV2OrExit(pool: pg.Pool, processKind: VaultProcessKind, env: Readonly<Record<string, string | undefined>> = process.env, extra: Pick<VaultV2StartupArgs, "identity" | "vault" | "signals" | "log"> = {}): Promise<VaultV2Runtime> {
  try {
    return await startVaultV2({ pool, processKind, env, ...extra });
  } catch (err) {
    if (err instanceof VaultV2ConfigError) {
      console.error(JSON.stringify({ msg: "mc_vault_v2_config_invalid_refusing_to_start", problems: err.problems, hint: CONFIG_HINT }));
    } else {
      console.error(JSON.stringify({ msg: "mc_vault_v2_startup_failed_refusing_to_start", detail: err instanceof Error ? err.message : String(err), hint: "er migrasjon 174 kjørt? (docs/runbooks/WPMC5B_VAULT_V2.md)" }));
    }
    process.exit(1);
  }
}
