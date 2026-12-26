// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import {
  MC_AUTHORITY_V2_ENV, MC_COMPANY_LOCK_ENV, MC_CONNECTIONS_ENV, MC_DEVICE_TRUST_ENV, MC_FINANCE_ORG_ENV, MC_MEMBERSHIP_V2_SWITCH, MC_ORG_SESSIONS_SWITCH, MC_PER_ORG_FANOUT_ENV, MC_RECOVERY_ENV, MC_VAULT_V2_ENV, STEPUP_CHANNEL_BINDING_ENV,
  assertGuardSwitches, authorityV2Mode, companyLockMode, connectionsMode, deviceTrustMode, financeOrgMode, guardSwitchState, parseStepUpBindingMode, perOrgFanoutMode, recoveryMode, vaultV2Mode, type GuardSwitchSpec
} from "@jarvis/contracts";
import { AUDIT_CHAIN_ENV, auditChainMode, policyAuditSinkConfigFromEnv } from "@jarvis/core";
import { budgetConfigFromEnv, claudeBudgetConfigFromEnv } from "@jarvis/model-gateway";
import {
  CLASS_C_PIPELINE_FLAG, PERSONAL_HOME_CRITICAL_SWITCH, REQUEST_DIGEST_MODES, githubReposUnlocked, ledgerReconcileFlagOn, parseClassCMode, requestDigestMode, toolCallAbortEnabled
} from "@jarvis/tool-gateway";
import { MEMORY_AUTO_APPROVE_SWITCH, environmentMode, modeOrInvalid } from "./guard-switches.ts";
import { LOCAL_MODEL_ALLOW_TAILSCALE_FLAG, LOCAL_MODEL_URL_GUARD_SWITCH } from "./local-model-endpoints.ts";
import { PLATFORM_VAULT_SWITCH } from "./platform-vault-wiring.ts";
import { RESTRICTED_CONTEXT_GUARD_SWITCH } from "./restricted-context-guard.ts";
import { flagOn } from "./vision-flags.ts";

/**
 * WP-SECFIX8 (H2/H3): ALLE vernebrytere i api og worker. Begge komposisjonsrøttene kaller `assertRuntimeGuardSwitches` FØRST (før helse-modus, credential-sjekk og database), så en skrivefeil i en boolsk
 * bryter stopper oppstarten uavhengig av når bryteren ellers leses. Flerverdige modus-flagg (klasse C, request-digest, MC-observe/enforce, tool-ledger m.fl.) valideres der de leses, med samme regel: ukjent verdi
 * stopper. `effectiveGuardModes` gir oppstartslinjen og eierens `/infra/status`-felt: navn og EFFEKTIV modus, aldri en verdi.
 */
export const RUNTIME_GUARD_SWITCHES: readonly GuardSwitchSpec[] = Object.freeze([
  MC_MEMBERSHIP_V2_SWITCH, MC_ORG_SESSIONS_SWITCH, PLATFORM_VAULT_SWITCH, LOCAL_MODEL_URL_GUARD_SWITCH, RESTRICTED_CONTEXT_GUARD_SWITCH, MEMORY_AUTO_APPROVE_SWITCH, PERSONAL_HOME_CRITICAL_SWITCH
]);

/** Kaster `GuardSwitchInvalidError` med ALLE ugyldige brytere samlet. */
export function assertRuntimeGuardSwitches(env: Readonly<Record<string, string | undefined>> = process.env): void {
  assertGuardSwitches(env, RUNTIME_GUARD_SWITCHES);
}

// ------------------------------------------------------------------------------------------------------------------------------------------------ H3

type Env = Readonly<Record<string, string | undefined>>;
export type GuardProcess = "api" | "worker";

export interface GuardMode {
  readonly name: string;
  readonly mode: string;
}

export interface GuardModeRow {
  readonly name: string;
  /** Prosessene som FÅR variabelen (`infra/local/service-env.mjs`, låst av `wpsecfix8-mode-hygiene.test.ts`). */
  readonly processes: readonly GuardProcess[];
  readonly mode: (env: Env) => string;
}

const BOTH: readonly GuardProcess[] = Object.freeze(["api", "worker"]);
const API_ONLY: readonly GuardProcess[] = Object.freeze(["api"]);
const WORKER_ONLY: readonly GuardProcess[] = Object.freeze(["worker"]);
const exactOn = (env: Env, name: string): string => (env[name] === "on" ? "on" : "off");
const fromSpec = (spec: GuardSwitchSpec, processes: readonly GuardProcess[]): GuardModeRow => ({ name: spec.name, processes, mode: (env) => guardSwitchState(env, spec) });
const fromMode = (name: string, read: (env: Env) => string): GuardModeRow => ({ name, processes: BOTH, mode: (env) => modeOrInvalid(env, name, read(env)) });

export const GUARD_MODE_ROWS: readonly GuardModeRow[] = Object.freeze([
  { name: CLASS_C_PIPELINE_FLAG, processes: BOTH, mode: (env) => { const c = parseClassCMode(env[CLASS_C_PIPELINE_FLAG]); return c.invalid ? "invalid" : c.mode; } },
  {
    name: "JARVIS_TOOL_REQUEST_DIGEST", processes: BOTH,
    mode: (env) => { const raw = (env["JARVIS_TOOL_REQUEST_DIGEST"] ?? "").trim().toLowerCase(); return raw === "" || (REQUEST_DIGEST_MODES as readonly string[]).includes(raw) ? requestDigestMode(env) : "invalid"; }
  },
  {
    name: "JARVIS_TOOL_LEDGER_RECONCILE", processes: BOTH,
    mode: (env) => { const raw = (env["JARVIS_TOOL_LEDGER_RECONCILE"] ?? "").trim().toLowerCase(); return raw === "" || raw === "off" || raw === "on" ? (ledgerReconcileFlagOn(env) ? "on" : "off") : "invalid"; }
  },
  { name: "JARVIS_TOOL_CALL_ABORT", processes: BOTH, mode: (env) => (toolCallAbortEnabled(env) ? "on" : "off") },
  fromSpec(MC_MEMBERSHIP_V2_SWITCH, BOTH),
  fromSpec(MC_ORG_SESSIONS_SWITCH, BOTH),
  fromMode(MC_COMPANY_LOCK_ENV, companyLockMode),
  fromMode(MC_DEVICE_TRUST_ENV, deviceTrustMode),
  fromMode(MC_AUTHORITY_V2_ENV, authorityV2Mode),
  fromMode(MC_VAULT_V2_ENV, vaultV2Mode),
  fromMode(MC_CONNECTIONS_ENV, connectionsMode),
  fromMode(MC_RECOVERY_ENV, recoveryMode),
  fromMode(MC_FINANCE_ORG_ENV, financeOrgMode),
  fromMode(MC_PER_ORG_FANOUT_ENV, perOrgFanoutMode),
  // WP-MC13b: revisjonskjedens jobber (kun worker; api leser ikke flagget).
  { name: AUDIT_CHAIN_ENV, processes: WORKER_ONLY, mode: (env) => modeOrInvalid(env, AUDIT_CHAIN_ENV, auditChainMode(env)) },
  fromSpec(PLATFORM_VAULT_SWITCH, BOTH),
  fromSpec(LOCAL_MODEL_URL_GUARD_SWITCH, BOTH),
  // Løsninger av en vakt (kun eksakt `on`; alt annet gir den strenge oppførselen): vises fordi «på» betyr at vakten er svakere.
  { name: LOCAL_MODEL_ALLOW_TAILSCALE_FLAG, processes: BOTH, mode: (env) => exactOn(env, LOCAL_MODEL_ALLOW_TAILSCALE_FLAG) },
  fromSpec(RESTRICTED_CONTEXT_GUARD_SWITCH, BOTH),
  fromSpec(MEMORY_AUTO_APPROVE_SWITCH, BOTH),
  { name: "JARVIS_GITHUB_ALLOW_OTHER_REPOS", processes: BOTH, mode: (env) => (githubReposUnlocked(env) ? "on" : "off") },
  { name: "JARVIS_GITHUB_APP_ALLOW_PAT_FALLBACK", processes: BOTH, mode: (env) => (env["JARVIS_GITHUB_APP_ALLOW_PAT_FALLBACK"] === "true" ? "on" : "off") },
  { name: "JARVIS_POLICY_AUDIT_SINK", processes: BOTH, mode: (env) => policyAuditSinkConfigFromEnv(env).mode },
  {
    name: "JARVIS_CLAUDE_BUDGET_HARD_STOP", processes: BOTH,
    mode: (env) => { const budget = claudeBudgetConfigFromEnv(env); return budget === null ? "inactive" : budget.hard_stop ? "on" : "off"; }
  },
  { name: "JARVIS_ENV", processes: BOTH, mode: environmentMode },
  { name: STEPUP_CHANNEL_BINDING_ENV, processes: API_ONLY, mode: (env) => parseStepUpBindingMode(env[STEPUP_CHANNEL_BINDING_ENV]).mode },
  // Herdingen virker kun med step-up-bindingen på `enforce` (porten i main.ts fjerner flagget ellers), så `on` uten den vises `off`. Porten bygges kun i main.ts: her parses bare modusen.
  {
    name: PERSONAL_HOME_CRITICAL_SWITCH.name, processes: API_ONLY,
    mode: (env) => { const state = guardSwitchState(env, PERSONAL_HOME_CRITICAL_SWITCH); return state === "on" && !parseStepUpBindingMode(env[STEPUP_CHANNEL_BINDING_ENV]).enforced ? "off" : state; }
  },
  // Lempelser uten egen bryterfeil (kun den avtalte sannverdien lemper): vises fordi «på» betyr at en vakt er svakere. Samme lesing som `budgetConfigFromEnv` og `healSection` i evolution-source.ts (låst av tester).
  { name: "JARVIS_BUDGET_APPROVED", processes: BOTH, mode: (env) => (budgetConfigFromEnv({ JARVIS_BUDGET_APPROVED: env["JARVIS_BUDGET_APPROVED"] }).spend_approved ? "on" : "off") },
  { name: "JARVIS_EV_PREAPPROVED_FAILOVER", processes: API_ONLY, mode: (env) => ((env["JARVIS_EV_PREAPPROVED_FAILOVER"] ?? "").trim().toLowerCase() === "true" ? "on" : "off") },
  { name: "JARVIS_VISION_ALLOW_TAILSCALE", processes: API_ONLY, mode: (env) => (flagOn(env["JARVIS_VISION_ALLOW_TAILSCALE"]) ? "on" : "off") },
  // Samme regel som `parseCommsConfig` (`?.trim() === "off"` slår av); parseren kalles bevisst ikke herfra (step-up-vakten begrenser hvem som får kalle den), og `wpsecfix8-mode-hygiene.test.ts` låser at reglene er like.
  { name: "JARVIS_COMMS_QUIET_HOURS", processes: API_ONLY, mode: (env) => (env["JARVIS_COMMS_QUIET_HOURS"]?.trim() === "off" ? "off" : "on") }
] satisfies GuardModeRow[]);

/** En leser som kaster (ugyldig tilleggsverdi) gir `invalid`; oppstarten har sin egen kontroll og stopper der. */
function safely(read: () => string): string {
  try {
    return read();
  } catch {
    return "invalid";
  }
}

/** `extra` = rader fra lesere som ikke kan importeres her (Security Event Plane: kun `mc-security-events.ts` leser flagget). */
export function effectiveGuardModes(env: Env, role: GuardProcess, extra: readonly GuardMode[] = []): Record<string, string> {
  const rows = GUARD_MODE_ROWS.filter((row) => row.processes.includes(role)).map((row) => ({ name: row.name, mode: safely(() => row.mode(env)) }));
  return Object.fromEntries([...rows, ...extra].map((row) => [row.name, row.mode]));
}
