import type pg from "pg";
import { deviceTrustConfigProblems, deviceTrustMode, type DeviceTrustMode } from "@jarvis/contracts";
import { DevicePostureService, DeviceTrustService, type DeviceTrustGate } from "@jarvis/core";

/**
 * WP-MC4a (HF3 MC-4 del a, K8): oppstarten av device trust i api- OG worker-prosessen, KUN med `JARVIS_MC_DEVICE_TRUST=observe` eller `enforce` (eksakt). Flagget leses ÉN gang per prosess, her (og i den rene kontrollen under).
 *
 * AV (usatt, tom streng eller `off`): ingenting skjer - ingen databaselesing, ingen endring, og begge delene under er tomme objekter (som spres inn i `SessionGrantService` og verktøyvalgene uten effekt), så prosessen er identisk med main
 * (ingen gate, ingen ny SQL i `authorizeProvenDevice`/`issueOn`/`verify`, ingen nye verktøy).
 * UKJENT verdi (en skrivefeil, `Enforce`, `true`): api OG worker nekter å starte (kode 1), og meldingen bærer kun problemkoden, aldri verdien. En skrivefeil kan dermed aldri ende som en stille `off` (ingen håndheving) eller en stille `enforce`.
 * PÅ: (1) api sjekker at migrasjon 163 er kjørt (kolonnene og evidenstabellen finnes; ellers stopper oppstarten); (2) `grants` gir `SessionGrantService` gaten (utstedelse og `verify` vurderer enhetens tillit); (3) `tools` slår på
 * «logg ut alle enheter» (`owner_controls`/`executive`). Org-switch bruker samme gate via `SessionGrantService.issueOn` (ingen egen kobling nødvendig). Se docs/runbooks/WPMC4A_DEVICE_TRUST.md.
 */
export interface DeviceTrustRuntime {
  readonly mode: DeviceTrustMode;
  readonly enabled: boolean;
  /** Tjenesten (gaten + signalporten + tilstandssti) når flagget er PÅ; `undefined` ellers. */
  readonly service: DeviceTrustService | undefined;
  /**
   * Posture-innsamlingen (K7: intern tjeneste, ratebegrenset, revidert) når flagget er PÅ; `undefined` ellers. PARTIAL: ingen api-rute kaller den ennå (en rute som tar imot klient-oppgitt posture er en egen, trygt avgrenset leveranse); mottakere
   * (MC-4b, MC-13a, en MDM-adapter) får den herfra.
   */
  readonly posture: DevicePostureService | undefined;
  /** Valg til `new SessionGrantService(pool, { ...opts, ...runtime.grants })`: `{}` med flagget AV. */
  readonly grants: { deviceTrust?: DeviceTrustGate };
  /** Valg til `ownerControlsToolDefinitions`/`executiveToolDefinitions` (`...runtime.tools`): `{}` med flagget AV. */
  readonly tools: { deviceTrust?: true };
}

export const DEVICE_TRUST_OFF: DeviceTrustRuntime = Object.freeze({ mode: "off", enabled: false, service: undefined, posture: undefined, grants: Object.freeze({}), tools: Object.freeze({}) });

/** Kastes ved en ugyldig konfigurasjon. Meldingen bærer kun problemkodene (aldri verdier). */
export class DeviceTrustConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`device_trust_config_invalid: ${problems.join(",")}`);
    this.name = "DeviceTrustConfigError";
  }
}

const CONFIG_HINT = "JARVIS_MC_DEVICE_TRUST må være off, observe eller enforce (docs/runbooks/WPMC4A_DEVICE_TRUST.md)";

/** Ren kontroll av miljøet (ingen database): kaster `DeviceTrustConfigError` ved en ukjent verdi. AV og tom kaster aldri. */
export function assertDeviceTrustConfig(env: Readonly<Record<string, string | undefined>> = process.env): void {
  const problems = deviceTrustConfigProblems(env);
  if (problems.length > 0) throw new DeviceTrustConfigError(problems);
}

export interface DeviceTrustStartupArgs {
  pool: pg.Pool;
  env?: Readonly<Record<string, string | undefined>>;
  log?: (line: Record<string, unknown>) => void;
}

/** Kaster ved en ugyldig konfigurasjon eller en manglende migrasjon (`deviceTrustOrExit` stopper prosessen). Uten flagget leses ingenting. */
export async function startDeviceTrust(args: DeviceTrustStartupArgs): Promise<DeviceTrustRuntime> {
  const env = args.env ?? process.env;
  // Konfigurasjonen kontrolleres FØRST (også når verdien ville tolkes som `off`): en ukjent verdi er aldri en stille `off`.
  assertDeviceTrustConfig(env);
  const mode = deviceTrustMode(env);
  if (mode === "off") return DEVICE_TRUST_OFF;
  // Migrasjon 163: kolonnene og tabellen finnes? En feil her (42703/42P01) betyr at `migrate` ikke er kjørt; aldri tolket som «alt i orden».
  await args.pool.query("SELECT trust_state, trust_state_source, trust_reason_code, trust_changed_at, trust_changed_by FROM devices LIMIT 0");
  await args.pool.query("SELECT evidence_kind FROM device_posture_evidence LIMIT 0");
  const log = args.log ?? ((line: Record<string, unknown>) => console.log(JSON.stringify(line)));
  log({ msg: "mc_device_trust_enabled", mode });
  const service = new DeviceTrustService(args.pool, { mode });
  const posture = new DevicePostureService({ pool: args.pool, trust: service });
  return { mode, enabled: true, service, posture, grants: { deviceTrust: service }, tools: { deviceTrust: true } };
}

/** Prosess-inngangen (api): en ugyldig konfigurasjon eller en manglende migrasjon avslutter prosessen (kode 1) med en tydelig melding - ingen stille delvis oppstart. */
export async function deviceTrustOrExit(pool: pg.Pool, env: Readonly<Record<string, string | undefined>> = process.env): Promise<DeviceTrustRuntime> {
  try {
    return await startDeviceTrust({ pool, env });
  } catch (err) {
    if (err instanceof DeviceTrustConfigError) {
      console.error(JSON.stringify({ msg: "mc_device_trust_config_invalid_refusing_to_start", problems: err.problems, hint: CONFIG_HINT }));
    } else {
      console.error(JSON.stringify({ msg: "mc_device_trust_startup_failed_refusing_to_start", detail: err instanceof Error ? err.message : String(err), hint: "er migrasjon 163 kjørt? (docs/runbooks/WPMC4A_DEVICE_TRUST.md)" }));
    }
    process.exit(1);
  }
}

/** Worker-inngangen: kun den rene konfigurasjonskontrollen (workeren utsteder aldri sesjoner og kjører ingen trust-vurdering). Ugyldig konfigurasjon avslutter prosessen (kode 1). */
export function deviceTrustConfigOrExit(env: Readonly<Record<string, string | undefined>> = process.env): void {
  try {
    assertDeviceTrustConfig(env);
  } catch (err) {
    console.error(JSON.stringify({ msg: "mc_device_trust_config_invalid_refusing_to_start", problems: err instanceof DeviceTrustConfigError ? err.problems : ["unknown"], hint: CONFIG_HINT }));
    process.exit(1);
  }
}
