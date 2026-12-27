/**
 * The pure decision of a command against the current state (WP-JX3a a1, brief L10). No I/O and no clock: the service applies the answer inside its transaction.
 *  - `apply`: the transition is legal; `to` and `event_type` are in `COMMITMENT_TRANSITIONS`.
 *  - `already_done`: the commitment is already where the command wants it: no event, no write.
 *  - `refuse`: a fixed code. A terminal commitment refuses every command that would change it (there is no reopen).
 */
import { isTerminalState, type CommitmentActorKind, type CommitmentEventType, type CommitmentState } from "./contract.ts";

export const COMMITMENT_COMMANDS = Object.freeze(["create", "schedule", "mark_triggered", "mark_delivered", "mark_failed", "acknowledge", "snooze", "complete", "cancel"] as const);
export type CommitmentCommand = (typeof COMMITMENT_COMMANDS)[number];

/** Who may issue which command. Delivery marks belong to the engine (system) alone: an owner never claims a reminder was delivered. */
export const COMMAND_ACTORS: Readonly<Record<CommitmentCommand, readonly CommitmentActorKind[]>> = Object.freeze({
  create: Object.freeze(["owner", "system", "source_sync"] as const),
  schedule: Object.freeze(["owner", "system", "source_sync"] as const),
  mark_triggered: Object.freeze(["system"] as const),
  mark_delivered: Object.freeze(["system"] as const),
  mark_failed: Object.freeze(["system"] as const),
  acknowledge: Object.freeze(["owner"] as const),
  snooze: Object.freeze(["owner"] as const),
  complete: Object.freeze(["owner", "source_sync"] as const),
  cancel: Object.freeze(["owner", "source_sync"] as const)
});

export interface CurrentCommitment {
  readonly state: CommitmentState;
  /** ISO instants as `toISOString()` writes them, so that the same moment always compares equal. */
  readonly due_at: string | null;
  readonly snoozed_until: string | null;
}

export type Decision =
  | { readonly kind: "apply"; readonly to: CommitmentState; readonly event_type: CommitmentEventType }
  | { readonly kind: "already_done" }
  | { readonly kind: "refuse"; readonly code: "illegal_transition" | "commitment_terminal" };

const apply = (to: CommitmentState, event_type: CommitmentEventType): Decision => ({ kind: "apply", to, event_type });
const DONE: Decision = Object.freeze({ kind: "already_done" });
const ILLEGAL: Decision = Object.freeze({ kind: "refuse", code: "illegal_transition" });
const TERMINAL: Decision = Object.freeze({ kind: "refuse", code: "commitment_terminal" });

/** `due_at` (schedule) and `until` (snooze) are the only parameters a decision depends on. */
export function decide(command: Exclude<CommitmentCommand, "create">, current: CurrentCommitment, params: { due_at?: string; until?: string } = {}): Decision {
  const { state } = current;
  if (command === "complete") return state === "completed" ? DONE : state === "cancelled" ? TERMINAL : apply("completed", "completed");
  if (command === "cancel") return state === "cancelled" ? DONE : state === "completed" ? TERMINAL : apply("cancelled", "cancelled");
  if (isTerminalState(state)) return TERMINAL;
  switch (command) {
    case "schedule":
      if (state === "scheduled" && params.due_at === current.due_at) return DONE;
      if (state === "pending") return apply("scheduled", "scheduled");
      if (state === "scheduled" || state === "delivered" || state === "acknowledged" || state === "snoozed" || state === "failed") return apply("scheduled", "rescheduled");
      return ILLEGAL;
    case "mark_triggered":
      if (state === "triggered") return DONE;
      return state === "scheduled" ? apply("triggered", "triggered") : ILLEGAL;
    case "mark_delivered":
      if (state === "delivered") return DONE;
      return state === "triggered" ? apply("delivered", "delivered") : ILLEGAL;
    case "mark_failed":
      if (state === "failed") return DONE;
      return state === "scheduled" || state === "triggered" ? apply("failed", "delivery_failed") : ILLEGAL;
    case "acknowledge":
      if (state === "acknowledged") return DONE;
      return state === "delivered" ? apply("acknowledged", "acknowledged") : ILLEGAL;
    case "snooze":
      if (state === "snoozed" && params.until === current.snoozed_until) return DONE;
      return state === "scheduled" || state === "triggered" || state === "delivered" || state === "acknowledged" || state === "snoozed" ? apply("snoozed", "snoozed") : ILLEGAL;
  }
  return ILLEGAL;
}
