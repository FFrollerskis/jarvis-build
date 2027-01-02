// .ts-utvidelser kreves: filene kjøres direkte med Nodes type-stripping (ingen build-steg)
import type { DataSensitivity } from "@jarvis/contracts";
import type { withTenantTransaction } from "@jarvis/core";

/**
 * WP-CI1a (HF6 CI-1): typene i erfaringsregisteret. Modulen er PASSIV: den leser kilderader Jarvis allerede har, og skriver referanser og lukkede trekk i egne `ci_*`-tabeller. Ingen verktøy, ingen modell,
 * ingen ekstern virkning, ingen fullmakt. Alt modulen trenger utenfra injiseres som PORTER fra `apps/api` (CI0-vakten: modulen importerer kun kontrakter, navngitte kjerne-funksjoner og Node-innebygde moduler).
 */
export type LearningPool = Parameters<typeof withTenantTransaction>[0];
export type LearningClient = Parameters<Parameters<typeof withTenantTransaction>[2]>[0];

/** Minneområdene en erfaring kan ligge i. Helse og gjesterom finnes bevisst ikke (D-378): de utelates helt. */
export const LEARNING_SPACES = Object.freeze(["personal", "business", "project", "home", "shared"] as const);
export type LearningSpace = (typeof LEARNING_SPACES)[number];

export const SOURCE_IDS = Object.freeze(["tool_executions", "situation_signal_log", "tasks", "events"] as const);
export type SourceId = (typeof SOURCE_IDS)[number];
/** Kildene som gir en erfaringsrad (hendelsesloggen gir kun korreksjoner). */
export type ExperienceSourceId = Exclude<SourceId, "events">;

export type MarkDisposition = "captured" | "excluded_restricted" | "excluded_untrusted" | "space_unknown" | "invalid" | "suppressed";

export type ActionClass = "A" | "B" | "C" | "D";
export type ToolEffect = "read" | "write" | "send" | "pay" | "delete" | "control";

/** Fakta om et verktøy, fra verktøyregisteret (produsentens plikt). Ukjent verktøy gir `undefined` fra porten: da mangler fakta og ingenting læres. */
export interface ToolFacts {
  readonly action_class: ActionClass;
  readonly effect: ToolEffect;
  readonly data_sensitivity: DataSensitivity;
  /** True KUN når registerdefinisjonen faktisk håndhever en etterbetingelse for `succeeded` (klasse D med predikat eller slettesjekk). */
  readonly verified_on_success: boolean;
}

/** Lukkede fakta utledet av en jobbkontrakt i flukt (kontrakten selv lagres aldri). `data_sensitivity` utelates når den ikke kan bestemmes. */
export interface TaskFacts {
  readonly erased: boolean;
  readonly agent_profile?: string;
  readonly memory_spaces: readonly string[];
  readonly data_sensitivity?: DataSensitivity;
}

export interface SignalFacts {
  /** Domenet er begrenset (helse, syn): utelates helt. */
  readonly restricted: boolean;
  readonly data_sensitivity?: DataSensitivity;
}

/** Revisjonshendelsene modulen ber om å få skrevet: kun id-er og tellere, aldri innhold. */
export interface ExperienceAuditEvent {
  readonly type: "ci.projection" | "ci.experience_forgotten" | "ci.experience_corrected" | "ci.retention_purged";
  readonly counts: Readonly<Record<string, number>>;
  readonly experience_id?: string;
  readonly actor_person_id?: string;
  /** WP-CI1b (rettelsen): kun referanser - hendelsen, sporet, eierens økt og erfaringens jobb. */
  readonly event_id?: string;
  readonly trace_id?: string;
  readonly session_id?: string;
  readonly task_id?: string;
}

export interface ExperiencePorts {
  toolFacts(toolId: string, action: string): ToolFacts | undefined;
  taskFacts(contract: unknown): TaskFacts;
  /** Har jobbens svar eller feiltekst strengt fortrolig innhold (samme klassifisering som jobblisten)? Teksten leses kun i minnet: den lagres, logges og returneres aldri. Kan den ikke klassifiseres: `true`. */
  jobContentRestricted(job: { result: unknown; last_error: string | null }): boolean;
  signalFacts(signal: { source: string; event_type: string; domain: string; memory_space: string }): SignalFacts;
  /** Sensitivitetsgulvet området i seg selv gir (samme regel som modellgatewayen). */
  spaceSensitivity(space: LearningSpace): DataSensitivity;
  /** Rådgivende lås mot samtidig sletting; tas som FØRSTE setning i hver skrivetransaksjon. */
  fence(client: LearningClient, tenantId: string): Promise<void>;
  audit(client: LearningClient, tenantId: string, event: ExperienceAuditEvent): Promise<void>;
}

export interface RetentionWindows {
  readonly tool_executions: number;
  readonly tasks: number;
  readonly situation_signal_log: number;
  readonly events: number;
}

export type OutcomeStatus = "SUCCESS" | "FAILED" | "UNKNOWN";
export type OutcomeBasis = "postcondition" | "read_completed" | "owner_resolved" | "reported_failure" | "no_evidence" | "self_reported" | "cancelled" | "unverified" | "not_terminal";
export interface Outcome {
  readonly status: OutcomeStatus;
  readonly basis: OutcomeBasis;
}

/** Tellere fra én prosjektorrunde (kun tall). */
export interface ProjectionReport {
  captured: number;
  upgraded: number;
  excluded_restricted: number;
  excluded_untrusted: number;
  space_unknown: number;
  invalid: number;
  suppressed: number;
  missed: number;
  deltas: number;
  /** Lagrede erfaringer trukket tilbake fordi jobben er merket begrenset. */
  withdrawn: number;
  /** Rader som feilet forbigående og prøves igjen neste runde. */
  failed: number;
}

export function emptyReport(): ProjectionReport {
  return { captured: 0, upgraded: 0, excluded_restricted: 0, excluded_untrusted: 0, space_unknown: 0, invalid: 0, suppressed: 0, missed: 0, deltas: 0, withdrawn: 0, failed: 0 };
}
