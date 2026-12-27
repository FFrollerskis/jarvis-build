// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type pg from "pg";
import {
  isValidTenantIdInput, parseVaultEnvironment, perOrgFanoutConfigProblems, perOrgFanoutMode,
  type ConnectionsMode, type OwnerConfig, type PerOrgFanoutConfigProblem, type PerOrgFanoutMode, type VaultEnvironment
} from "@jarvis/contracts";
import {
  PgOrgFactsReader, SWEEP_REGISTRY, createOrgRuntime, createOrgRuntimeGate, findBusinessTenantsWithoutOrgProfile, installOrgRuntime, listBusinessTenantIds, redactForLog, sweepTargets,
  type OrgFactsReader, type OrgRuntime, type OrgRuntimeGate, type OrgRuntimeSignalSink
} from "@jarvis/core";

/**
 * WP-MC9 del b (HF3 MC-9): oppstarten av org-runtimen i api- OG worker-prosessen, KUN med `JARVIS_MC_PER_ORG_FANOUT=observe` eller `enforce` (eksakt). Flagget leses ÉN gang per prosess, her (`orgRuntimeConfig`: enten modusen eller problemene, aldri en modus
 * uten kontroll). All logikk bor her og i `modules/core/src/org-runtime/`: `main.ts` og `worker-main.ts` får kun kall.
 *
 * AV (usatt, tom streng eller `off`): ingenting skjer: ingen databaselesing, ingen installert runtime (sveipkrokene er rene gjennomganger), `gateway` er et tomt objekt (spres inn i `ToolGateway` uten effekt) og rotasjonsmålingen går over eierens primærtenant som i dag.
 * PÅ krever (ellers kode 1, kun lukkede koder, aldri en verdi): gyldig `JARVIS_ENV`, en ikke-tom owner_tenants-liste med eierens primærtenant, migrasjon 160 og 175, og i `enforce` i tillegg `JARVIS_MC_MEMBERSHIP_V2=true`, en tilkoblet signalmottaker og en org-profil på HVER
 * business-tenant (kjør bakfyllingen først). Wiringen injiserer aldri en egen faktaport eller tilkoblingsleser i runtimen (den ville mistet tidsgrensene), og den bekrefter at runtimen den installerte er den sveipkroken faktisk ser.
 * Alarm (`mc_org_runtime_alarm`, kun kode, sveipnavn og antall): fakta utilgjengelige, revisjonsrad som ikke lot seg skrive, eller eierskap porten ikke kunne lese. Signalmottakeren er i dag en strukturert logglinje (`mc_org_runtime_signal`), ikke en leveringskanal;
 * kobling til Security Event Plane (MC13a) er DEFERRED. Se docs/runbooks/WPMC9_ORG_RUNTIME.md.
 */
export type OrgRuntimeProcessKind = "api" | "worker";

export interface OrgRuntimeRuntime {
  readonly mode: PerOrgFanoutMode;
  readonly enabled: boolean;
  /** Prosessens validerte miljø (kun når flagget er PÅ). */
  readonly environment: VaultEnvironment | undefined;
  /** Valg til `new ToolGateway(..., { ...runtime.gateway })`: `{}` med flagget AV. */
  readonly gateway: { orgRuntime?: OrgRuntimeGate };
  /**
   * Tenantene den daglige vault-rotasjonsmålingen går over. AV: kun `fallback`. PÅ: `fallback` først, deretter eierkontrollerte business-org-er (høyst `ROTATION_TARGET_LIMIT`); ekstern org og ukjent eierskap er DEFERRED (kun telt). Kaster ALDRI og henger aldri
   * (tidsgrense): en feil gir `[fallback]`, så det eksisterende daglige sveipet er uendret.
   */
  rotationTargets(fallback: string): Promise<readonly string[]>;
  /** Frigjør installasjonen (tester og nedstenging); en no-op med flagget AV. Runtimen har ingen timer eller poller. */
  stop(): void;
}

const noop = (): void => undefined;
export const ORG_RUNTIME_OFF: OrgRuntimeRuntime = Object.freeze({
  mode: "off", enabled: false, environment: undefined, gateway: Object.freeze({}), rotationTargets: async (fallback: string) => [fallback], stop: noop
});

export type OrgRuntimeConfigProblem =
  | PerOrgFanoutConfigProblem
  | "per_org_fanout_owner_tenants_invalid"
  | "per_org_fanout_membership_v2_required"
  | "per_org_fanout_signal_sink_missing"
  | "per_org_fanout_org_profile_missing"
  | "per_org_fanout_install_unverified";

export type OrgRuntimeConfig =
  | { readonly ok: true; readonly mode: "off" }
  | { readonly ok: true; readonly mode: "observe" | "enforce"; readonly environment: VaultEnvironment }
  | { readonly ok: false; readonly problems: readonly OrgRuntimeConfigProblem[] };

export interface OrgRuntimeConfigInput {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly ownerTenantId: string;
  readonly tenants: readonly string[];
  readonly membershipEnabled: boolean;
  readonly signalSinkConnected: boolean;
}

/** Den ENE kontrollen: enten modusen (og miljøet) eller de lukkede problemkodene, aldri begge og aldri en modus uten kontroll. Leser ingen database. */
export function orgRuntimeConfig(input: OrgRuntimeConfigInput): OrgRuntimeConfig {
  const problems: OrgRuntimeConfigProblem[] = [...perOrgFanoutConfigProblems(input.env)];
  const mode = perOrgFanoutMode(input.env);
  if (mode !== "off") {
    // En tom eller ufullstendig liste ville stille slått av A6 (kjøretidsrevalideringen av PCF-3-02).
    if (input.tenants.length === 0 || !input.tenants.every((tenantId) => isValidTenantIdInput(tenantId)) || !input.tenants.includes(input.ownerTenantId)) problems.push("per_org_fanout_owner_tenants_invalid");
    if (mode === "enforce" && !input.membershipEnabled) problems.push("per_org_fanout_membership_v2_required");
    if (mode === "enforce" && !input.signalSinkConnected) problems.push("per_org_fanout_signal_sink_missing");
  }
  if (problems.length > 0) return { ok: false, problems };
  if (mode === "off") return { ok: true, mode };
  const environment = parseVaultEnvironment(input.env["JARVIS_ENV"]);
  if (environment === null) return { ok: false, problems: ["per_org_fanout_environment_invalid"] }; // utilgjengelig etter kontrollen over, men aldri en stille antakelse
  return { ok: true, mode, environment };
}

/** Kastes ved ugyldig konfigurasjon eller et brudd på en oppstartsforutsetning. Meldingen bærer kun kodene (og et antall), aldri verdier. */
export class OrgRuntimeStartupError extends Error {
  constructor(readonly problems: readonly OrgRuntimeConfigProblem[], readonly count?: number) {
    super(`org_runtime_startup_invalid: ${problems.join(",")}`);
    this.name = "OrgRuntimeStartupError";
  }
}

export const ROTATION_TARGET_LIMIT = 25;
export const ROTATION_TARGETS_TIMEOUT_MS = 15_000;

/** Signalmottakeren i produksjon: en strukturert loggline (kun fast kode og antall). En feil i mottakeren kan aldri endre en avgjørelse (planleggeren svelger den). */
export function loggingOrgRuntimeSignalSink(log: (line: Record<string, unknown>) => void = (line) => console.log(JSON.stringify(line))): OrgRuntimeSignalSink {
  return { emit: (signal) => log({ msg: "mc_org_runtime_signal", kind: signal.kind, count: signal.count }) };
}

export type OrgRuntimeAlarmCode = "org_facts_unavailable" | "org_runtime_audit_failed" | "org_runtime_unavailable";

export interface OrgRuntimeStartupArgs {
  pool: pg.Pool;
  processKind: OrgRuntimeProcessKind;
  /** Eierens person og primærtenant (del c bruker begge). */
  owner: Pick<OwnerConfig, "owner_person_id" | "tenant_id">;
  /** Prosessens owner_tenants (samme liste som policy-autoriteten og credentialBinding bruker). */
  tenants: readonly string[];
  connections: { readonly mode: ConnectionsMode };
  membershipEnabled: boolean;
  env?: Readonly<Record<string, string | undefined>>;
  log?: (line: Record<string, unknown>) => void;
  /** Alarmlinjene (standard `console.error` av én JSON-linje). */
  alarm?: (line: Record<string, unknown>) => void;
  /** Signalmottakeren; utelatt = loggmottakeren. `null` = ingen (`enforce` nekter da å starte). */
  signals?: OrgRuntimeSignalSink | null;
  /** Kun tester. */
  rotationTargetLimit?: number;
  /** Kun tester. */
  rotationTargetsTimeoutMs?: number;
}

type Raise = (code: OrgRuntimeAlarmCode, sweep: string | undefined, count: number) => void;

/** Runtimen sveipene ser: samme avgjørelser, pluss alarm når fakta mangler. `probe` beviser at krokene faktisk treffer den installerte runtimen. */
function alarmingRuntime(runtime: OrgRuntime, probe: { seen: boolean }, raise: Raise): OrgRuntime {
  return Object.freeze({
    mode: runtime.mode,
    environment: runtime.environment,
    plan: async (sweep: string, legacyTenantIds: readonly string[]) => {
      probe.seen = true;
      const plan = await runtime.plan(sweep, legacyTenantIds);
      if (plan.unavailable.length > 0) raise("org_facts_unavailable", sweep, plan.unavailable.length);
      return plan;
    },
    admit: async (sweep: string, tenantId: string) => {
      const decision = await runtime.admit(sweep, tenantId);
      if (decision.kind === "unavailable") raise("org_facts_unavailable", sweep, 1);
      return decision;
    },
    contextFor: (sweep: string, tenantId: string) => runtime.contextFor(sweep, tenantId)
  });
}

interface RotationDeps {
  readonly pool: pg.Pool;
  readonly facts: Pick<OrgFactsReader, "readOrg">;
  readonly limit: number;
  readonly timeoutMs: number;
  readonly log: (line: Record<string, unknown>) => void;
}

/** `fallback` først, deretter eierkontrollerte business-org-er. En tenant hvis eierskap ikke kan leses utelates (telt), aldri antatt eierkontrollert. */
async function ownerControlledRotationTargets(deps: RotationDeps, fallback: string): Promise<string[]> {
  const targets = [fallback];
  const skipped = { external_deferred: 0, unknown_ownership: 0, unreadable: 0, over_limit: 0 };
  for (const tenantId of await listBusinessTenantIds(deps.pool, 200)) {
    if (tenantId === fallback) continue;
    let relation: string | undefined;
    try {
      relation = (await deps.facts.readOrg(tenantId)).profile?.ownership_relation;
    } catch {
      skipped.unreadable += 1;
      continue;
    }
    if (relation === "external") skipped.external_deferred += 1;
    else if (relation !== "owner_controlled") skipped.unknown_ownership += 1;
    else if (targets.length >= deps.limit) skipped.over_limit += 1;
    else targets.push(tenantId);
  }
  deps.log({ msg: "mc_org_runtime_rotation_targets", targets: targets.length, ...skipped });
  return targets;
}

/** Kaster aldri og henger aldri (tidsgrense): en feil gir `[fallback]`. */
async function boundedRotationTargets(deps: RotationDeps, fallback: string): Promise<readonly string[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      ownerControlledRotationTargets(deps, fallback),
      new Promise<never>((_done, fail) => {
        timer = setTimeout(() => fail(new Error("rotation_targets_timeout")), deps.timeoutMs);
        timer.unref();
      })
    ]);
  } catch (err) {
    deps.log({ msg: "mc_org_runtime_rotation_targets_failed", error: redactForLog(err, 120) });
    return [fallback];
  } finally {
    clearTimeout(timer);
  }
}

/** Oppstartsprober for migrasjon 160 og 175 (og SELECT-rettighetene): en manglende tabell eller rettighet er aldri «alt i orden». Eneste lesing i denne filen; returnerer ingen rader (`LIMIT 0`). */
const SCHEMA_PROBES: readonly string[] = [
  "SELECT kind FROM tenants LIMIT 0",
  "SELECT ownership_relation, lifecycle_state FROM organizations LIMIT 0",
  "SELECT connection_id, tenant_id, environment, connector_id, status FROM service_connections LIMIT 0"
];

/** Den daglige vault-rotasjonsmålingen (kallstedet i main.ts): HVERT rotasjonsmål i rekkefølge (eierens primærtenant først), én om gangen. */
export async function sweepRotationTargets(
  runtime: Pick<OrgRuntimeRuntime, "rotationTargets">, rotationSweep: (tenantId: string) => Promise<unknown>, ownerTenantId: string
): Promise<void> {
  for (const tenantId of await runtime.rotationTargets(ownerTenantId)) await rotationSweep(tenantId);
}

/** Kaster ved ugyldig konfigurasjon eller en manglende forutsetning (`orgRuntimeOrExit` stopper prosessen). Uten flagget leses ingenting og ingenting installeres. */
export async function startOrgRuntime(args: OrgRuntimeStartupArgs): Promise<OrgRuntimeRuntime> {
  const env = args.env ?? process.env;
  const log = args.log ?? ((line: Record<string, unknown>) => console.log(JSON.stringify(line)));
  const signals = args.signals === undefined ? loggingOrgRuntimeSignalSink(log) : args.signals;
  const config = orgRuntimeConfig({ env, ownerTenantId: args.owner.tenant_id, tenants: args.tenants, membershipEnabled: args.membershipEnabled, signalSinkConnected: signals !== null });
  if (!config.ok) throw new OrgRuntimeStartupError(config.problems);
  if (config.mode === "off") return ORG_RUNTIME_OFF;
  const { mode, environment } = config;
  for (const sql of SCHEMA_PROBES) await args.pool.query(sql);
  if (mode === "enforce") {
    // V4: en business-tenant uten org-profil har ukjent eierskap og ville mistet sveipene. Samme vindu (200) som sveipene ser.
    const missing = await findBusinessTenantsWithoutOrgProfile(args.pool);
    if (missing.length > 0) throw new OrgRuntimeStartupError(["per_org_fanout_org_profile_missing"], missing.length);
  }
  const alarm = args.alarm ?? ((line: Record<string, unknown>) => console.error(JSON.stringify(line)));
  const raise: Raise = (code, sweep, count) => {
    try {
      alarm({ msg: "mc_org_runtime_alarm", code, ...(sweep !== undefined ? { sweep } : {}), count });
    } catch {
      /* en alarm kan aldri endre en avgjørelse */
    }
  };
  const runtime = createOrgRuntime({
    pool: args.pool, mode, environment, ownerTenants: args.tenants, connectionsMode: args.connections.mode,
    ...(signals !== null ? { signals } : {}),
    log: (line) => {
      log(line);
      if (line["msg"] === "org_runtime_fanout_planned" && Number(line["audit_failed"]) > 0) raise("org_runtime_audit_failed", String(line["sweep"]), Number(line["audit_failed"]));
    }
  });
  const probe = { seen: false };
  const release = installOrgRuntime(alarmingRuntime(runtime, probe, raise));
  // Bekreft at sveipkroken faktisk ser runtimen som ble installert (en tom liste: ingen lesing, ingen revisjon, ingen logg).
  await sweepTargets("memory-retention-sweep", async () => []);
  if (!probe.seen) {
    release();
    throw new OrgRuntimeStartupError(["per_org_fanout_install_unverified"]);
  }
  const gate = createOrgRuntimeGate({
    mode,
    externalOwnerTenant: async (tenantId) => {
      const external = await runtime.externalOwnerTenant(tenantId);
      if (external === null) raise("org_runtime_unavailable", undefined, 1);
      return external;
    }
  });
  const rotation: RotationDeps = {
    pool: args.pool, facts: new PgOrgFactsReader(args.pool), limit: args.rotationTargetLimit ?? ROTATION_TARGET_LIMIT, timeoutMs: args.rotationTargetsTimeoutMs ?? ROTATION_TARGETS_TIMEOUT_MS, log
  };
  log({ msg: "mc_org_runtime_enabled", mode, environment, process: args.processKind, sweeps: SWEEP_REGISTRY.size, owner_tenants: args.tenants.length });
  return Object.freeze({
    mode, enabled: true, environment, gateway: Object.freeze({ orgRuntime: gate }),
    rotationTargets: (fallback: string) => boundedRotationTargets(rotation, fallback),
    stop: release
  });
}

const CONFIG_HINT = "JARVIS_MC_PER_ORG_FANOUT må være off, observe eller enforce; med observe/enforce må JARVIS_ENV være dev, staging, prod eller recovery og migrasjon 160/175 være kjørt; enforce krever medlemskap v2 PÅ (runbook WPMC9 §6) og org-profil på alle business-tenanter (docs/runbooks/WPMC9_ORG_RUNTIME.md)";

/** Prosess-inngangen (api og worker): en ugyldig konfigurasjon eller en manglende forutsetning avslutter prosessen (kode 1) med en tydelig melding - ingen stille delvis oppstart. */
export async function orgRuntimeOrExit(
  pool: pg.Pool, processKind: OrgRuntimeProcessKind, env: Readonly<Record<string, string | undefined>>,
  wiring: Pick<OrgRuntimeStartupArgs, "owner" | "tenants" | "connections" | "membershipEnabled">
): Promise<OrgRuntimeRuntime> {
  try {
    return await startOrgRuntime({ pool, processKind, env, ...wiring });
  } catch (err) {
    if (err instanceof OrgRuntimeStartupError) {
      console.error(JSON.stringify({ msg: "mc_org_runtime_config_invalid_refusing_to_start", problems: err.problems, ...(err.count !== undefined ? { count: err.count } : {}), hint: CONFIG_HINT }));
    } else {
      // Feilteksten kan komme fra databasedriveren (tilkoblingsstreng, vertsnavn): alltid gjennom den ene loggredaksjonen (skann først, kutt sist).
      console.error(JSON.stringify({ msg: "mc_org_runtime_startup_failed_refusing_to_start", detail: redactForLog(err, 200), hint: "er migrasjon 160 og 175 kjørt? (docs/runbooks/WPMC9_ORG_RUNTIME.md)" }));
    }
    process.exit(1);
  }
}
