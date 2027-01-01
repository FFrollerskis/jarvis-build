import { assertGuardSwitches, guardSwitchState, type GuardSwitchSpec } from "@jarvis/contracts";

/**
 * WP-MCE1: `JARVIS_EMPIRE` (kun eksakt «on» slår på; usatt, tom og «off» er AV; alt annet nekter oppstart, verdien gjengis aldri). AV er identisk med main: ingen SQL, rute, verktøy eller seksjon. PÅ krever `JARVIS_MC_MEMBERSHIP_V2`
 * (organisasjonsprofiler og livssyklus) og migrasjon 191.
 */
export const EMPIRE_SWITCH: GuardSwitchSpec = Object.freeze({ name: "JARVIS_EMPIRE", on: Object.freeze(["on"]), off: Object.freeze(["off"]), fallback: "off" as const });

export function empireFlagOn(env: Readonly<Record<string, string | undefined>>): boolean {
  assertGuardSwitches(env, [EMPIRE_SWITCH]);
  return guardSwitchState(env, EMPIRE_SWITCH) === "on";
}
