import type pg from "pg";
import {
  DEFAULT_DEVICE_TRUST_POLICY,
  ExternalTenantInOwnerTenantsError,
  assertNoExternalTenantInOwnerTenants,
  authorityV2ConfigProblems,
  authorityV2Mode,
  type AuthoritySignal,
  type AuthoritySignalSink,
  type AuthorityV2Mode,
  type DeviceTrustPolicy,
  type PolicyVersionSource
} from "@jarvis/contracts";
import {
  AuthorityPolicyService, InitiatorAwareAuthorityV2Gate, PgApprovalConsumerV2, PgApproverRegistryV2, PgAuthorityAuditWriter, PgAuthorityFacts, PgPolicyVersionSource, findExternalOwnerTenants,
  type DeviceTrustGate, type InitiatorDeviceCheck, type PgDeviceRegistry
} from "@jarvis/core";
import { AuthorityV2Gate, type AuthorityConfig, type SecondDeviceEvidenceVerifier } from "@jarvis/policy";

/**
 * WP-MC4b (K2): andre-enhet-kilden (`PgSecondDeviceEvidenceVerifier`) og den servereide initiator-vakten, KUN med `JARVIS_MC_COMPANY_LOCK=enforce` (`company-lock-wiring.ts`). Uten den (flagget AV eller `observe`) er gaten NØYAKTIG MC-7s (`secondDevice` utelatt: en policy som
 * krever en andre enhet gir fortsatt `second_device_unavailable`).
 */
export interface SecondDeviceWiring {
  readonly verifier: SecondDeviceEvidenceVerifier;
  readonly initiator: InitiatorDeviceCheck;
}

/**
 * WP-MC7 (HF3 MC-7, D-497): oppstarten av authority v2 i api- OG worker-prosessen (begge bygger en `PolicyGateway`), KUN med `JARVIS_MC_AUTHORITY_V2=observe` eller `enforce` (eksakt). Flagget leses ÉN gang per prosess, her (og i den rene kontrollen under).
 *
 * AV (usatt, tom streng eller `off`): ingenting skjer - ingen databaselesing, ingen endring, og delene under er tomme objekter (som spres inn i `PolicyGateway`/`SessionGrantService`/`classDPipeline` uten effekt), så prosessen er identisk med main:
 * ingen gate, ingen ny SQL i godkjenner-oppslaget, ingen policy-lesing, ingen revisjon.
 * UKJENT verdi (en skrivefeil, `Enforce`, `true`): api OG worker nekter å starte (kode 1), og meldingen bærer kun problemkoden, aldri verdien. En skrivefeil kan dermed aldri ende som en stille `off` (ingen håndheving) eller en stille `enforce`.
 * PÅ: (1) oppstarten sjekker at migrasjon 160/163/165/166 er kjørt (kolonnene/tabellene finnes; ellers stopper den); (2) AU6-vakten: en ekstern organisasjon i `owner_tenants` er aldri en suveren eier-tenant (`enforce`: nekter å starte; `observe`: loggfører og
 * sender signalet `external_tenant_in_owner_tenants`); (3) `policy` gir `PolicyGateway` gaten (`observe`: kun revisjon, ALDRI en atferdsendring; `enforce`: håndhever); (4) `applyToDevices` slår på MC-4a-tilliten for v1-godkjennere; (5) `grants` (KUN `enforce`) gir MC-3 policy_version-kilden
 * (grants bindes til policyversjonen); (6) `classD` (KUN `enforce`) legger organisasjon/mål/beløp til eier-varselet. Se docs/runbooks/WPMC7_AUTHORITY_V2.md.
 */
export interface AuthorityV2Runtime {
  readonly mode: AuthorityV2Mode;
  readonly enabled: boolean;
  /** Gaten (observe/enforce); `undefined` med flagget AV. */
  readonly gate: AuthorityV2Gate | undefined;
  /** Policytjenesten (status/historikk/seeding); `undefined` med flagget AV. */
  readonly policies: AuthorityPolicyService | undefined;
  /** Valg til `new PolicyGateway({ ...opts, ...runtime.policy })`: `{}` med flagget AV. */
  readonly policy: { authorityV2?: AuthorityV2Gate };
  /** Valg til `new SessionGrantService(pool, { ...opts, ...runtime.grants })`: `{}` uten `enforce` (observe endrer aldri atferd). */
  readonly grants: { policyVersion?: PolicyVersionSource };
  /** Valg til `classDPipeline: { enforce: true, ...runtime.classD }`: `{}` uten `enforce`. */
  readonly classD: { approvalSummary?: true };
  /** Kobler MC-4a-tilliten på v1-godkjennerregisteret (`PgDeviceRegistry.approverFor`); en no-op med flagget AV. Kalles ÉN gang ved oppstart, før noen forespørsel. */
  applyToDevices(registry: PgDeviceRegistry): void;
}

const noop = (): void => undefined;
export const AUTHORITY_V2_OFF: AuthorityV2Runtime = Object.freeze({
  mode: "off", enabled: false, gate: undefined, policies: undefined, policy: Object.freeze({}), grants: Object.freeze({}), classD: Object.freeze({}), applyToDevices: noop
});

/** Kastes ved en ugyldig konfigurasjon. Meldingen bærer kun problemkodene (aldri verdier). */
export class AuthorityV2ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`authority_v2_config_invalid: ${problems.join(",")}`);
    this.name = "AuthorityV2ConfigError";
  }
}

const CONFIG_HINT = "JARVIS_MC_AUTHORITY_V2 må være off, observe eller enforce (docs/runbooks/WPMC7_AUTHORITY_V2.md)";

/** Ren kontroll av miljøet (ingen database): kaster `AuthorityV2ConfigError` ved en ukjent verdi. AV og tom kaster aldri. */
export function assertAuthorityV2Config(env: Readonly<Record<string, string | undefined>> = process.env): void {
  const problems = authorityV2ConfigProblems(env);
  if (problems.length > 0) throw new AuthorityV2ConfigError(problems);
}

/**
 * Signalmottakeren i produksjon: en strukturert loggline (kun id-er og faste koder; aldri parametre, beløp eller hemmeligheter). Det finnes ingen avhengighet til en sikkerhetshendelsesplattform i denne pakken (MC-13b kobler den, DEFERRED): her er mottakeren
 * loggen, og en feil i den kan aldri endre en avgjørelse (gaten teller og ignorerer den).
 */
export function loggingAuthoritySignalSink(log: (line: Record<string, unknown>) => void = (line) => console.log(JSON.stringify(line))): AuthoritySignalSink {
  return { emit: (signal: AuthoritySignal) => { log({ msg: "authority_signal", ...signal }); } };
}

export interface AuthorityV2StartupArgs {
  pool: pg.Pool;
  /** Eier-konfigurasjonen prosessen allerede bruker (samme `owner_tenants` som `PolicyGateway.authority`). */
  authority: AuthorityConfig;
  /** MC-4a-tilliten hvis den er på (`deviceTrust.service`); uten den gjelder standardpolicyen. */
  deviceTrust?: { readonly service: DeviceTrustGate | undefined } | undefined;
  env?: Readonly<Record<string, string | undefined>>;
  log?: (line: Record<string, unknown>) => void;
  signals?: AuthoritySignalSink;
  /** WP-MC4b K2: se `SecondDeviceWiring` (kun `JARVIS_MC_COMPANY_LOCK=enforce`). Utelatt = main. */
  secondDevice?: SecondDeviceWiring | undefined;
}

/** Spørringer som beviser at migrasjonene er kjørt (en feil her er aldri tolket som «alt i orden»). `LIMIT 0`: ingen rader leses. */
const SCHEMA_PROBES: ReadonlyArray<readonly [string, string]> = [
  ["160", "SELECT status, org_roles, limits, valid_from, valid_to, membership_epoch FROM person_tenants LIMIT 0"],
  ["163", "SELECT trust_state, device_kind_source FROM devices LIMIT 0"],
  ["163", "SELECT evidence_kind FROM device_posture_evidence LIMIT 0"],
  ["165", "SELECT tenant_id, version, policy, policy_digest FROM authority_policies LIMIT 0"],
  ["166", "SELECT contract_version, policy_version, request_digest, amount_minor, currency, target, approver_epoch FROM approvals LIMIT 0"]
];

/** Kaster ved en ugyldig konfigurasjon, en manglende migrasjon eller (enforce) en ekstern tenant i owner_tenants (`authorityV2OrExit` stopper prosessen). Uten flagget leses ingenting. */
export async function startAuthorityV2(args: AuthorityV2StartupArgs): Promise<AuthorityV2Runtime> {
  const env = args.env ?? process.env;
  // Konfigurasjonen kontrolleres FØRST (også når verdien ville tolkes som `off`): en ukjent verdi er aldri en stille `off`.
  assertAuthorityV2Config(env);
  const mode = authorityV2Mode(env);
  if (mode === "off") return AUTHORITY_V2_OFF;
  const log = args.log ?? ((line: Record<string, unknown>) => console.log(JSON.stringify(line)));
  const signals = args.signals ?? loggingAuthoritySignalSink(log);
  for (const [, sql] of SCHEMA_PROBES) await args.pool.query(sql);

  // AU6: en EKSTERN organisasjon i `owner_tenants` ville gjort plattformeieren suveren (autonom klasse D uten godkjenning) i en annen juridisk enhet. `enforce` nekter oppstart; `observe` måler (logg + signal) slik at eieren ser det FØR `enforce`.
  const external = await findExternalOwnerTenants(args.pool, args.authority.owner_tenants);
  if (external.length > 0) {
    if (mode === "enforce") assertNoExternalTenantInOwnerTenants(args.authority.owner_tenants, external);
    for (const tenant of external) {
      log({ msg: "authority_v2_external_tenant_in_owner_tenants_observed", tenant_id: tenant, effect: "enforce_nekter_oppstart", fix: "fjern tenanten fra JARVIS_OWNER_EXTRA_TENANTS" });
      try {
        await signals.emit({ kind: "external_tenant_in_owner_tenants", tenant_id: tenant, at_ms: Date.now(), code: "external_tenant_in_owner_tenants" });
      } catch {
        // et signal kan aldri stoppe oppstarten i observe
      }
    }
  }

  const trustPolicy: DeviceTrustPolicy = args.deviceTrust?.service?.policy ?? DEFAULT_DEVICE_TRUST_POLICY;
  const gateOptions = {
    mode,
    authority: args.authority,
    facts: new PgAuthorityFacts(args.pool),
    registry: new PgApproverRegistryV2(args.pool),
    consumer: new PgApprovalConsumerV2(args.pool),
    audit: new PgAuthorityAuditWriter(args.pool),
    signals,
    trustPolicy
  };
  // WP-MC4b K2: uten `secondDevice` er gaten ordrett MC-7s; med den får gaten kilden og den servereide initiator-vakten (subklasse; MC-7-filene er uendret).
  const gate = args.secondDevice === undefined
    ? new AuthorityV2Gate(gateOptions)
    : new InitiatorAwareAuthorityV2Gate({ ...gateOptions, secondDevice: args.secondDevice.verifier }, { initiator: args.secondDevice.initiator, audit: gateOptions.audit, signals });
  log({ msg: "mc_authority_v2_enabled", mode, owner_tenants: args.authority.owner_tenants.length, external_owner_tenants: external.length });
  const enforce = mode === "enforce";
  return {
    mode,
    enabled: true,
    gate,
    policies: new AuthorityPolicyService(args.pool),
    policy: { authorityV2: gate },
    grants: enforce ? { policyVersion: new PgPolicyVersionSource(args.pool) } : {},
    classD: enforce ? { approvalSummary: true } : {},
    applyToDevices: (registry: PgDeviceRegistry) => registry.setApproverTrust({ mode, policy: trustPolicy })
  };
}

/**
 * Argumentene prosess-inngangene (`main.ts` og `worker-main.ts`) gir: eierens person og DEN SAMME tenantlisten (`ownerTenantsOrExit`) som Policy Gateway og credentialBinding bruker. Formen er bevisst en annen enn `AuthorityConfig` (`tenants` i stedet for `owner_tenants`): kildevakten
 * `wpd2-owner-tenants-wiring` teller de to bokstavelige `owner_tenants: ownerTenants` i api og worker (policy-autoritet og credentialBinding), og authority v2 skal ikke legge til en tredje uavhengig kopi av eierlisten.
 */
export interface AuthorityV2ProcessArgs {
  readonly owner_person_id: string;
  readonly tenants: readonly string[];
  readonly deviceTrust?: AuthorityV2StartupArgs["deviceTrust"];
  /** WP-MC4b K2: andre-enhet-kilden (kun `JARVIS_MC_COMPANY_LOCK=enforce`). */
  readonly secondDevice?: AuthorityV2StartupArgs["secondDevice"];
}

/** Prosess-inngangen for api og worker: bygger `AuthorityConfig` fra eierlisten og starter (`authorityV2OrExit`). */
export function authorityV2ForProcess(pool: pg.Pool, args: AuthorityV2ProcessArgs, env: Readonly<Record<string, string | undefined>> = process.env): Promise<AuthorityV2Runtime> {
  return authorityV2OrExit(
    pool,
    { authority: { owner_person_id: args.owner_person_id, owner_tenants: [...args.tenants] }, ...(args.deviceTrust !== undefined ? { deviceTrust: args.deviceTrust } : {}), ...(args.secondDevice !== undefined ? { secondDevice: args.secondDevice } : {}) },
    env
  );
}

/** Prosess-inngangen (api og worker): en ugyldig konfigurasjon, en manglende migrasjon eller et brudd på AU6-vakten avslutter prosessen (kode 1) med en tydelig melding - ingen stille delvis oppstart. */
export async function authorityV2OrExit(
  pool: pg.Pool, args: Omit<AuthorityV2StartupArgs, "pool" | "env">, env: Readonly<Record<string, string | undefined>> = process.env
): Promise<AuthorityV2Runtime> {
  try {
    return await startAuthorityV2({ ...args, pool, env });
  } catch (err) {
    if (err instanceof AuthorityV2ConfigError) {
      console.error(JSON.stringify({ msg: "mc_authority_v2_config_invalid_refusing_to_start", problems: err.problems, hint: CONFIG_HINT }));
    } else if (err instanceof ExternalTenantInOwnerTenantsError) {
      console.error(JSON.stringify({ msg: "external_tenant_in_owner_tenants_refusing_to_start", tenants: err.tenants, detail: err.message }));
    } else {
      console.error(JSON.stringify({ msg: "mc_authority_v2_startup_failed_refusing_to_start", detail: err instanceof Error ? err.message : String(err), hint: "er migrasjon 160/163/165/166 kjørt? (docs/runbooks/WPMC7_AUTHORITY_V2.md)" }));
    }
    process.exit(1);
  }
}
