/**
 * WP-JX5a: kontrakten for telefonikjernen. Jarvis EIER `call_session`, rutingen, køen og reglene (`JARVIS_CANONICAL`, D-64); leverandøren er kun transport bak `TelephonyAdapter`. Alle lister her er LUKKEDE
 * og speiles i migrasjon 223 (en test sammenligner). Ingen fritekst fra samtaler lagres (L7): kun id-er, enum-er, hasher og maskerte numre.
 */
export const TELEPHONY_TOOL_ID = "telephony";

export const CALL_DIRECTIONS = ["inbound", "outbound"] as const;
export type CallDirection = (typeof CALL_DIRECTIONS)[number];

/**
 * `queued` (utgående, venter på eierens utsending), `dialing` (krav tatt FØR leverandørkallet), `ringing`, `active`, `overflow` (for mange samtidige), `transfer_pending` (til et menneske), `callback_pending` (vi skal ringe tilbake),
 * `unknown` (utfallet kan ikke avgjøres: aldri automatisk nytt anrop) og de terminale `completed`, `transferred`, `failed`, `canceled`, `expired`.
 */
export const CALL_STATES = [
  "queued", "dialing", "ringing", "active", "overflow", "transfer_pending", "callback_pending", "unknown", "completed", "transferred", "failed", "canceled", "expired"
] as const;
export type CallState = (typeof CALL_STATES)[number];

export const TERMINAL_CALL_STATES = ["completed", "transferred", "failed", "canceled", "expired"] as const;
export type TerminalCallState = (typeof TERMINAL_CALL_STATES)[number];

export function isTerminalState(state: CallState): state is TerminalCallState {
  return (TERMINAL_CALL_STATES as readonly string[]).includes(state);
}

export const STATES_BY_DIRECTION: Readonly<Record<CallDirection, readonly CallState[]>> = Object.freeze({
  outbound: ["queued", "dialing", "ringing", "active", "unknown", "completed", "failed", "canceled", "expired"],
  inbound: ["ringing", "active", "overflow", "transfer_pending", "callback_pending", "completed", "transferred", "canceled", "expired"]
});

export const CALL_EVENT_TYPES = [
  "received", "accepted", "overflowed", "transfer_requested", "transfer_completed", "transfer_failed", "callback_requested", "emergency_detected", "callback_resolved", "callback_expired",
  "enqueued", "dispatch_started", "dispatch_denied", "provider_accepted", "provider_rejected", "outcome_unknown", "recovered", "answered", "ended", "failed", "timed_out", "canceled", "expired",
  "owner_closed", "caller_match_corrected"
] as const;
export type CallEventType = (typeof CALL_EVENT_TYPES)[number];

export const END_REASONS = [
  "completed_normal", "callback_resolved", "owner_closed", "transferred_to_human", "provider_rejected", "provider_error", "not_sent", "no_answer", "busy", "canceled_by_owner", "queue_expired", "callback_expired",
  "unresolved_expired"
] as const;
export type EndReason = (typeof END_REASONS)[number];

/** Slutt-årsakene hver terminal tilstand kan ha (speiles i databasens CHECK). */
export const END_REASONS_BY_STATE: Readonly<Record<TerminalCallState, readonly EndReason[]>> = Object.freeze({
  completed: ["completed_normal", "callback_resolved", "owner_closed"],
  transferred: ["transferred_to_human"],
  failed: ["provider_rejected", "provider_error", "not_sent", "no_answer", "busy", "owner_closed"],
  canceled: ["canceled_by_owner"],
  expired: ["queue_expired", "callback_expired", "unresolved_expired"]
});

export const ACTOR_KINDS = ["owner", "system", "provider"] as const;
export type ActorKind = (typeof ACTOR_KINDS)[number];

export const EVENT_CHANNELS = ["tool", "webhook", "sweep"] as const;
export type EventChannel = (typeof EVENT_CHANNELS)[number];

/** Konfidens for innringerens identitet. Innringer-ID kan forfalskes: identiteten gir ALDRI tilgang til data, den er kun et hint til eieren. */
export const IDENTITY_CONFIDENCES = ["unknown", "uncertain", "matched", "owner_corrected"] as const;
export type IdentityConfidence = (typeof IDENTITY_CONFIDENCES)[number];

export const TELEPHONY_PROVIDERS = ["fake", "twilio", "telnyx"] as const;
export type TelephonyProviderName = (typeof TELEPHONY_PROVIDERS)[number];

/** Rommene telefoni kan leve i (helse/hjem/gjest er aldri mål, som for kommunikasjonen). */
export const TELEPHONY_SPACES = ["personal", "business", "project", "shared"] as const;
export type TelephonySpace = (typeof TELEPHONY_SPACES)[number];

/** Svaret en leverandør-hendelse fikk, lagret på hendelsesraden: en gjenspilling får NØYAKTIG samme instruksjoner uten å gjøre noe nytt. Kun koder, aldri tekst eller nummer. */
export const RESPONSE_CODES = [
  "greet_gather", "emergency_transfer", "emergency_callback", "handoff_transfer", "handoff_callback", "overflow_transfer", "overflow_callback", "brake_callback", "acknowledge", "goodbye"
] as const;
export type ResponseCode = (typeof RESPONSE_CODES)[number];

/** Årsakskoden på en hendelse: små bokstaver og understrek, ALDRI sifre (et telefonnummer kan dermed aldri havne i historikken). */
export const REASON_CODE_PATTERN = /^[a-z_]{1,64}$/;

export const CALL_ID_PATTERN = /^tcl_[a-z2-7]{26}$/;
export const NUMBER_ID_PATTERN = /^tnu_[a-z2-7]{26}$/;
export const E164_PATTERN = /^\+[1-9][0-9]{7,14}$/;

/** Sesjonen slik eieren ser den (aldri manuset, aldri hele mottakernummeret utover en ventende tilbakeringing via `get_call`). */
export interface CallSessionView {
  readonly call_id: string;
  readonly direction: CallDirection;
  readonly state: CallState;
  readonly version: number;
  readonly number_id: string;
  readonly remote_hint: string | null;
  readonly purpose: string | null;
  readonly identity_id: string | null;
  readonly identity_confidence: IdentityConfidence;
  readonly emergency: boolean;
  readonly automation_stopped: boolean;
  readonly end_reason: EndReason | null;
  readonly callback_of: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly closed_at: string | null;
}

export interface CallEventView {
  readonly seq: number;
  readonly from_state: CallState | null;
  readonly to_state: CallState;
  readonly event_type: CallEventType;
  readonly reason_code: string;
  readonly actor_kind: ActorKind;
  readonly channel: EventChannel;
  readonly identity_id: string | null;
  readonly identity_confidence: IdentityConfidence | null;
  readonly occurred_at: string;
}

export interface TelephonyNumberView {
  readonly number_id: string;
  readonly e164: string;
  readonly transfer_e164: string | null;
  readonly max_active_inbound: number;
  readonly status: "active" | "revoked";
  readonly created_at: string;
  readonly revoked_at: string | null;
}
