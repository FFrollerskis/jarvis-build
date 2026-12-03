export interface JxActivationPhase {
  title_no: string;
  activation_requires: string[];
}
export interface JxActivationFile {
  phases: Record<string, JxActivationPhase>;
}
export type JxPortStatusEntry = string | { status: string; weak_evidence?: boolean };
export interface JxActivationMissing {
  id: string;
  status: string;
  unknown: boolean;
  label_no: string;
}
export interface JxActivationVerdict {
  phase: string;
  title_no: string;
  /** Alltid false: kode aktiverer aldri noe. */
  activation_decision: false;
  owner_decision_required: true;
  ready_for_owner_decision: boolean;
  requires: string[];
  met: string[];
  missing: JxActivationMissing[];
  message_no: string;
}
export function jxActivationVerdict(phase: string, portStatus: Record<string, JxPortStatusEntry>, activation: JxActivationFile): JxActivationVerdict;
