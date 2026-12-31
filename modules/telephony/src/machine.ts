import type { CallDirection, CallEventType, CallState } from "./contract.ts";

/**
 * WP-JX5a: DEN ENE overgangstabellen for `call_session`. Migrasjon 223 speiler den som en lukket CHECK på hendelsesraden (`retning:fra>til:hendelse`), og en test sammenligner de to.
 * En endring kommer som en NY migrasjon, aldri som redigering av 223.
 *
 * Regler som tabellen uttrykker (og testene låser): `dialing` nås kun fra `queued`; `unknown` går aldri tilbake til kø/oppringing; terminale tilstander forlates aldri (unntatt en retting av innringeren);
 * nødsituasjoner går kun til et menneske eller en tilbakeringing.
 */
export interface Transition {
  readonly from: CallState | null;
  readonly to: CallState;
  readonly event: CallEventType;
}

const t = (from: CallState | null, event: CallEventType, to: CallState): Transition => Object.freeze({ from, to, event });
const each = (froms: readonly CallState[], event: CallEventType, to: CallState): Transition[] => froms.map((from) => t(from, event, to));

const OUTBOUND: readonly Transition[] = Object.freeze([
  t(null, "enqueued", "queued"),
  t("queued", "dispatch_started", "dialing"),
  t("dialing", "dispatch_denied", "queued"),
  t("dialing", "provider_accepted", "ringing"),
  t("dialing", "provider_rejected", "failed"),
  t("dialing", "outcome_unknown", "unknown"),
  t("dialing", "recovered", "ringing"),
  t("dialing", "recovered", "failed"),
  t("dialing", "recovered", "unknown"),
  t("unknown", "recovered", "ringing"),
  t("queued", "canceled", "canceled"),
  t("queued", "expired", "expired"),
  t("ringing", "answered", "active"),
  t("unknown", "answered", "active"),
  ...each(["ringing", "active", "unknown"], "ended", "completed"),
  ...each(["ringing", "active", "unknown"], "failed", "failed"),
  ...each(["ringing", "active"], "timed_out", "unknown"),
  t("unknown", "owner_closed", "completed"),
  t("unknown", "owner_closed", "failed"),
  // Uavklart for lenge (30 dager): en nøytral slutt-tilstand, aldri «fullført»/«feilet» uten bevis. Nummer og manus slettes, deretter vanlig oppbevaring.
  t("unknown", "expired", "expired"),
  // Nødord på en utgående samtale (kan bare komme fra en leverandør som sender tale vi ikke ba om): automatikken merkes stoppet, tilstanden endres ikke.
  ...(["ringing", "active", "unknown"] as const).map((state) => t(state, "emergency_detected", state))
]);

const INBOUND_OPEN: readonly CallState[] = ["ringing", "active", "overflow", "transfer_pending"];

const INBOUND: readonly Transition[] = Object.freeze([
  t(null, "received", "ringing"),
  t("ringing", "accepted", "active"),
  t("ringing", "overflowed", "overflow"),
  ...each(["ringing", "active", "overflow"], "transfer_requested", "transfer_pending"),
  ...each(["ringing", "active", "overflow"], "callback_requested", "callback_pending"),
  t("transfer_pending", "transfer_completed", "transferred"),
  t("transfer_pending", "transfer_failed", "callback_pending"),
  ...each(["ringing", "active", "overflow"], "emergency_detected", "transfer_pending"),
  ...each(["ringing", "active", "overflow"], "emergency_detected", "callback_pending"),
  t("transfer_pending", "emergency_detected", "transfer_pending"),
  t("callback_pending", "emergency_detected", "callback_pending"),
  ...each(INBOUND_OPEN, "ended", "callback_pending"),
  ...each(INBOUND_OPEN, "failed", "callback_pending"),
  ...each(INBOUND_OPEN, "timed_out", "callback_pending"),
  t("callback_pending", "callback_resolved", "completed"),
  t("callback_pending", "callback_expired", "expired"),
  t("callback_pending", "canceled", "canceled"),
  ...(["ringing", "active", "overflow", "transfer_pending", "callback_pending", "completed", "transferred", "canceled", "expired"] as const)
    .map((state) => t(state, "caller_match_corrected", state))
]);

export const TRANSITIONS: Readonly<Record<CallDirection, readonly Transition[]>> = Object.freeze({ outbound: OUTBOUND, inbound: INBOUND });

export function transitionsFrom(direction: CallDirection, from: CallState | null): readonly Transition[] {
  return TRANSITIONS[direction].filter((x) => x.from === from);
}

export function isAllowedTransition(direction: CallDirection, from: CallState | null, event: CallEventType, to: CallState): boolean {
  return TRANSITIONS[direction].some((x) => x.from === from && x.event === event && x.to === to);
}

/** Nøkkelen databasens CHECK bruker: `retning:fra>til:hendelse` (tom fra-tilstand ved opprettelse). */
export function transitionKey(direction: CallDirection, from: CallState | null, event: CallEventType, to: CallState): string {
  return `${direction}:${from ?? ""}>${to}:${event}`;
}

export function allTransitionKeys(): string[] {
  return (Object.keys(TRANSITIONS) as CallDirection[]).flatMap((direction) => TRANSITIONS[direction].map((x) => transitionKey(direction, x.from, x.event, x.to)));
}
