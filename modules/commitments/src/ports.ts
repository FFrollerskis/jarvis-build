/**
 * Ports of the commitment engine (WP-JX3a a1, brief L9): a clock, ids and the learning-event publisher. All are injected; the defaults below do no I/O.
 *
 * `CommitmentClosed` and `ReminderMissed` are `contract_only`: no composition root injects a publisher, so the default no-op is what runs. A publisher that throws never changes the outcome of a command (the state
 * is committed first).
 */
import { randomBytes, randomUUID } from "node:crypto";

export interface CommitmentClock {
  now(): Date;
}

export const SYSTEM_COMMITMENT_CLOCK: CommitmentClock = Object.freeze({ now: () => new Date() });

export interface CommitmentIds {
  commitmentId(): string;
  eventId(): string;
  /** Id of the learning event handed to the publisher (a UUID, as EventEnvelope v2 requires). */
  busEventId(): string;
}

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** 26 base32 characters from 16 random bytes: the same shape as the other opaque ids in the schema (`conn_`, `pver_`). */
function opaque(prefix: string): string {
  const bytes = randomBytes(16);
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return `${prefix}_${out}`;
}

export const SYSTEM_COMMITMENT_IDS: CommitmentIds = Object.freeze({
  commitmentId: () => opaque("cmt"),
  eventId: () => opaque("cme"),
  busEventId: () => randomUUID()
});

/** The draft of a learning event: the EventEnvelope v2 fields the engine knows (the transport adds the envelope version and the observation time). */
export interface CommitmentEventDraft {
  readonly event_id: string;
  readonly event_type: "CommitmentClosed" | "ReminderMissed";
  readonly payload_schema_version: string;
  readonly trace_id: string;
  readonly span_id: string;
  readonly tenant_id: string;
  readonly memory_space_id: string;
  readonly actor_ref: string;
  readonly source_system: string;
  readonly task_id?: string;
  readonly session_id?: string;
  readonly occurred_at: string;
  readonly payload: Readonly<Record<string, string>>;
  readonly dedupe_key: string;
  readonly trust_level: "internal";
}

export interface CommitmentEventPublisher {
  publish(event: CommitmentEventDraft): Promise<void>;
}

export const NOOP_COMMITMENT_PUBLISHER: CommitmentEventPublisher = Object.freeze({ publish: async (): Promise<void> => undefined });
