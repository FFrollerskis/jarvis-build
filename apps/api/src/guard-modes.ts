// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import { MC_MEMBERSHIP_V2_SWITCH, MC_ORG_SESSIONS_SWITCH, assertGuardSwitches, type GuardSwitchSpec } from "@jarvis/contracts";
import { MEMORY_AUTO_APPROVE_SWITCH } from "./guard-switches.ts";
import { LOCAL_MODEL_URL_GUARD_SWITCH } from "./local-model-endpoints.ts";
import { PLATFORM_VAULT_SWITCH } from "./platform-vault-wiring.ts";
import { RESTRICTED_CONTEXT_GUARD_SWITCH } from "./restricted-context-guard.ts";

/**
 * WP-SECFIX8 (H2): ALLE boolske vernebrytere i api og worker. Begge komposisjonsrøttene kaller `assertRuntimeGuardSwitches` FØRST (før helse-modus, credential-sjekk og database), så en skrivefeil i én bryter
 * stopper oppstarten uavhengig av når bryteren ellers leses. Flerverdige modus-flagg (klasse C, request-digest, MC-observe/enforce, tool-ledger m.fl.) valideres der de leses, med samme regel: ukjent verdi stopper.
 */
export const RUNTIME_GUARD_SWITCHES: readonly GuardSwitchSpec[] = Object.freeze([
  MC_MEMBERSHIP_V2_SWITCH, MC_ORG_SESSIONS_SWITCH, PLATFORM_VAULT_SWITCH, LOCAL_MODEL_URL_GUARD_SWITCH, RESTRICTED_CONTEXT_GUARD_SWITCH, MEMORY_AUTO_APPROVE_SWITCH
]);

/** Kaster `GuardSwitchInvalidError` med ALLE ugyldige brytere samlet. */
export function assertRuntimeGuardSwitches(env: Readonly<Record<string, string | undefined>> = process.env): void {
  assertGuardSwitches(env, RUNTIME_GUARD_SWITCHES);
}
