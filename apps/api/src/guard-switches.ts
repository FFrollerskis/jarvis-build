// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import {
  GuardSwitchInvalidError, MC_CONNECTIONS_ENV, MC_MEMBERSHIP_V2_SWITCH, MC_VAULT_V2_ENV, assertGuardSwitches, connectionsMode, guardSwitchState, vaultV2Mode, type GuardSwitchSpec
} from "@jarvis/contracts";
import { PLATFORM_VAULT_SWITCH } from "./platform-vault-wiring.ts";
import { isProductionEnv } from "./seed.ts";

/**
 * WP-SECFIX8 (H2/H3): LETT fil (`@jarvis/contracts`, plattformvakten og seed) med de boolske bryterne som ikke eies av en annen fil, og alt `migrate` og eier-CLI-ene trenger. api og worker bruker `guard-modes.ts`,
 * som har hele lista. Ingen leverandør og ingen Tool Gateway: `migrate` får ingen ny avhengighet.
 *
 *  - `JARVIS_MEMORY_AUTO_APPROVE` (standard PÅ; `false` slår den av - INFO-5: `False` skal aldri stille bety «behold auto-godkjenning»).
 *  - `JARVIS_MIGRATE_PLAN_ONLY` (standard AV; `true` = kun plan - `True` skal aldri stille kjøre den EKTE migreringen).
 */
export const MEMORY_AUTO_APPROVE_SWITCH: GuardSwitchSpec = Object.freeze({ name: "JARVIS_MEMORY_AUTO_APPROVE", on: Object.freeze(["true"]), off: Object.freeze(["false"]), fallback: "on" as const });
export const MIGRATE_PLAN_ONLY_SWITCH: GuardSwitchSpec = Object.freeze({ name: "JARVIS_MIGRATE_PLAN_ONLY", on: Object.freeze(["true"]), off: Object.freeze(["false"]), fallback: "off" as const });

/** De boolske bryterne `migrate` faktisk leser. */
export const MIGRATE_GUARD_SWITCHES: readonly GuardSwitchSpec[] = Object.freeze([MIGRATE_PLAN_ONLY_SWITCH, PLATFORM_VAULT_SWITCH, MC_MEMBERSHIP_V2_SWITCH]);

type Env = Readonly<Record<string, string | undefined>>;

/** Tre-nivå-modusene (`off`/`observe`/`enforce` og `off`/`on`): leserne tolker en ukjent verdi som `off`, mens oppstarten nekter den - oversikten viser `invalid` i stedet for et falskt `off`. */
export function modeOrInvalid(env: Env, name: string, mode: string): string {
  const raw = env[name];
  return mode === "off" && raw !== undefined && raw !== "" && raw !== "off" ? "invalid" : mode;
}

/** `JARVIS_ENV`: kun `production`/`prod` er produksjon; alt annet (også usatt) seeder demo-data (`seed.ts`, H5). */
export function environmentMode(env: Env): string {
  return isProductionEnv(env["JARVIS_ENV"]) ? "production" : "not_production";
}

/** `JARVIS_EV_PREAPPROVED_FAILOVER` (lemper: leverandørbytte/gjenoppkobling kan skje uten eier): kun `true` (store/små bokstaver og omsluttende blanke tillatt) slår på. ÉN kilde for `evolution-source.ts` og oversikten. */
export function evFailoverPreapproved(env: Env): boolean {
  return (env["JARVIS_EV_PREAPPROVED_FAILOVER"] ?? "").trim().toLowerCase() === "true";
}

/**
 * En rad som leses `invalid` (ukjent verdi) skal aldri finnes i en prosess som kjører. De flerverdige flaggene stopper i sine egne lesere; dette er kontrollen der ingen egen leser kjører
 * (api uten database, tool-ledger-avstemmingen i worker, migrate). Kalles ETTER de egne leserne, så deres feilkoder vinner. Kaster med bryternavnene, aldri verdiene.
 */
export function assertNoInvalidGuardModes(modes: Readonly<Record<string, string>>): void {
  const invalid = Object.keys(modes).filter((name) => modes[name] === "invalid");
  if (invalid.length > 0) throw new Error(`guard_mode_invalid: ${invalid.join(", ")} (ukjent eller ugyldig verdi; verdien er ikke gjengitt)`);
}

/** H3: effektiv modus for bryterne `migrate` får (kun navn og modus, aldri verdier). */
export function migrateGuardModes(env: Env): Record<string, string> {
  return {
    [PLATFORM_VAULT_SWITCH.name]: guardSwitchState(env, PLATFORM_VAULT_SWITCH),
    [MC_MEMBERSHIP_V2_SWITCH.name]: guardSwitchState(env, MC_MEMBERSHIP_V2_SWITCH),
    [MC_VAULT_V2_ENV]: modeOrInvalid(env, MC_VAULT_V2_ENV, vaultV2Mode(env)),
    [MC_CONNECTIONS_ENV]: modeOrInvalid(env, MC_CONNECTIONS_ENV, connectionsMode(env)),
    JARVIS_ENV: environmentMode(env),
    [MIGRATE_PLAN_ONLY_SWITCH.name]: guardSwitchState(env, MIGRATE_PLAN_ONLY_SWITCH)
  };
}

/** Engangsjobber og CLI-er: avslutter prosessen med en ren melding (bryternavn og gyldige verdier, aldri den mottatte verdien) FØR noe annet skjer. */
export function guardSwitchesOrExit(env: Env, specs: readonly GuardSwitchSpec[], exitCode: number): void {
  try {
    assertGuardSwitches(env, specs);
  } catch (err) {
    const switches = err instanceof GuardSwitchInvalidError ? err.switches.map((spec) => ({ name: spec.name, valid: [...spec.on, ...spec.off, "tom eller usatt"] })) : "ukjent";
    console.error(JSON.stringify({ msg: "guard_switch_invalid_refusing_to_start", switches }));
    process.exit(exitCode);
  }
}

/** Som `assertNoInvalidGuardModes`, for engangsjobben `migrate`: ren melding og exit FØR database og migreringer. */
export function guardModesOrExit(modes: Readonly<Record<string, string>>, exitCode: number): void {
  try {
    assertNoInvalidGuardModes(modes);
  } catch (err) {
    console.error(JSON.stringify({ msg: "guard_mode_invalid_refusing_to_start", detail: (err as Error).message }));
    process.exit(exitCode);
  }
}
