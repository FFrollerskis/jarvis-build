export type FinetunePortId = "value" | "plateau" | "dataset" | "rights_privacy" | "economics" | "security" | "lifecycle" | "exit_criterion";
export interface FinetunePortConfig {
  id: string;
  title_no: string;
  requirement_no: string;
  required_items: string[];
}
export interface FinetuneAdmissionConfig {
  schema_version: string;
  note_no: string;
  max_evidence_age_days: number;
  plateau_max_score_spread: number;
  ports: FinetunePortConfig[];
}
export interface FinetuneAdmissionMissing {
  id: string;
  code: string;
  label_no: string;
}
export interface FinetuneAdmissionVerdict {
  admissible: boolean;
  /** Alltid false: kode starter og aktiverer aldri noe. */
  activation_decision: false;
  owner_decision_required: true;
  missing: FinetuneAdmissionMissing[];
  message_no: string;
}
export const PORT_IDS: readonly FinetunePortId[];
export const REQUIRED_ITEMS: Readonly<Record<FinetunePortId, readonly string[]>>;
export const ADMISSIBLE_TASK_FAMILIES: readonly string[];
export const LIMITS: Readonly<{ max_evidence_age_days: number; plateau_max_score_spread: number; min_eval_periods: number; max_eval_periods: number; min_eval_period_days: number }>;
/** Inndata er `unknown` med vilje: JSON-data som ikke er nøyaktig riktig form gir «ikke adgang», aldri et kast. */
export function finetuneAdmissionVerdict(taskFamily: unknown, evidence: unknown, config: unknown, now: Date): FinetuneAdmissionVerdict;
