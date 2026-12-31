/**
 * WP-EV4: stabile, korte feilkoder. ToolGateway viser dem som `tool_failed:<kode>` (kuttet ved 80 tegn), så kodene bærer aldri innhold (ingen prompt, svar eller hemmelighet).
 * Ingen kode inneholder ord gatewayen leser som «ukjent utfall» (tidsavbrudd/transport): et avslag herfra betyr at ingenting ble gjort.
 */
export type EvalLabErrorCode =
  | "invalid_input"
  | "space_not_allowed"
  | "secret_detected"
  | "task_exists"
  | "task_not_found"
  | "task_room_mismatch"
  | "weakening_not_approved"
  | "budget_not_set"
  | "price_missing"
  | "provider_not_available"
  | "nothing_to_run"
  | "run_not_found"
  | "request_reused"
  | "comparison_open"
  | "outputs_already_revealed"
  | "outputs_not_revealed"
  | "assessment_not_needed"
  | "nothing_to_compare"
  | "runs_not_comparable"
  | "comparison_not_found"
  | "verdict_incomplete"
  | "already_judged"
  | "run_in_progress"
  | "run_incomplete";

export class EvalLabError extends Error {
  constructor(
    readonly code: EvalLabErrorCode,
    readonly detail?: string
  ) {
    super(detail === undefined ? code : `${code}:${detail}`);
    this.name = "EvalLabError";
  }
}
