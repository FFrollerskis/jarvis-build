// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { GuardSwitchInvalidError, MC_MEMBERSHIP_V2_SWITCH, assertGuardSwitches, type GuardSwitchSpec } from "@jarvis/contracts";
import { PLATFORM_VAULT_SWITCH } from "./platform-vault-wiring.ts";

/**
 * WP-SECFIX8 (H2): LETT fil (kun `@jarvis/contracts` og plattformvakten) med de boolske bryterne som ikke eies av en annen fil, og kontrollen for `migrate` og eier-CLI-ene. api og worker bruker `guard-modes.ts`,
 * som har hele lista. Ingen leverandør og ingen Tool Gateway: `migrate` får ingen ny avhengighet.
 *
 *  - `JARVIS_MEMORY_AUTO_APPROVE` (standard PÅ; `false` slår den av - INFO-5: `False` skal aldri stille bety «behold auto-godkjenning»).
 *  - `JARVIS_MIGRATE_PLAN_ONLY` (standard AV; `true` = kun plan - `True` skal aldri stille kjøre den EKTE migreringen).
 */
export const MEMORY_AUTO_APPROVE_SWITCH: GuardSwitchSpec = Object.freeze({ name: "JARVIS_MEMORY_AUTO_APPROVE", on: Object.freeze(["true"]), off: Object.freeze(["false"]), fallback: "on" as const });
export const MIGRATE_PLAN_ONLY_SWITCH: GuardSwitchSpec = Object.freeze({ name: "JARVIS_MIGRATE_PLAN_ONLY", on: Object.freeze(["true"]), off: Object.freeze(["false"]), fallback: "off" as const });

/** De boolske bryterne `migrate` faktisk leser. */
export const MIGRATE_GUARD_SWITCHES: readonly GuardSwitchSpec[] = Object.freeze([MIGRATE_PLAN_ONLY_SWITCH, PLATFORM_VAULT_SWITCH, MC_MEMBERSHIP_V2_SWITCH]);

/** Engangsjobber og CLI-er: avslutter prosessen med en ren melding (bryternavn og gyldige verdier, aldri den mottatte verdien) FØR noe annet skjer. */
export function guardSwitchesOrExit(env: Readonly<Record<string, string | undefined>>, specs: readonly GuardSwitchSpec[], exitCode: number): void {
  try {
    assertGuardSwitches(env, specs);
  } catch (err) {
    const switches = err instanceof GuardSwitchInvalidError ? err.switches.map((spec) => ({ name: spec.name, valid: [...spec.on, ...spec.off, "tom eller usatt"] })) : "ukjent";
    console.error(JSON.stringify({ msg: "guard_switch_invalid_refusing_to_start", switches }));
    process.exit(exitCode);
  }
}
