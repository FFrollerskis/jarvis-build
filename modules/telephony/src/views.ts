import type { CallEventView, CallSessionView, TelephonyNumberView } from "./contract.ts";
import type { EventRow, NumberRow, SessionRow } from "./store.ts";

/** Rad -> eierens visning. Sesjonsvisningen har ALDRI manus, idempotensnøkkel eller helt mottakernummer (kun maskert hint). */
const iso = (value: Date | null): string | null => (value === null ? null : value.toISOString());

export function sessionView(row: SessionRow): CallSessionView {
  return {
    call_id: row.call_id, direction: row.direction, state: row.state, version: row.version, number_id: row.number_id, remote_hint: row.remote_hint, purpose: row.purpose,
    identity_id: row.identity_id, identity_confidence: row.identity_confidence, emergency: row.emergency, automation_stopped: row.automation_stopped, end_reason: row.end_reason,
    callback_of: row.callback_of, created_at: row.created_at.toISOString(), updated_at: row.updated_at.toISOString(), closed_at: iso(row.closed_at)
  };
}

export function eventView(row: EventRow): CallEventView {
  return {
    seq: row.seq, from_state: row.from_state, to_state: row.to_state, event_type: row.event_type, reason_code: row.reason_code, actor_kind: row.actor_kind, channel: row.channel,
    identity_id: row.identity_id, identity_confidence: row.identity_confidence, occurred_at: row.occurred_at.toISOString()
  };
}

export function numberView(row: NumberRow): TelephonyNumberView {
  return {
    number_id: row.number_id, e164: row.e164, transfer_e164: row.transfer_e164, max_active_inbound: row.max_active_inbound, status: row.status,
    created_at: row.created_at.toISOString(), revoked_at: iso(row.revoked_at)
  };
}
