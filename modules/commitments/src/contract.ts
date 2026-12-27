/**
 * @jarvis/commitments contract (WP-JX3a a1, HF5 JX-3): the closed vocabulary of the commitment engine.
 *
 * Everything else in the module, and the CHECK constraints of migration `220_commitment_core.sql`, derive from this file: a test generates the CHECK text from these tables and compares it with the migration.
 * The migration is append-only, so a change here is a NEW migration, never an edit of 220.
 *
 * The title of a commitment is personal data. It exists in exactly one place (`commitment_items.title`) and in the read models that return it to the owner; events, payloads, audit rows and logs carry only
 * references, enums, counters and timestamps.
 */
import { DataSensitivitySchema, MemorySpaceSchema } from "@jarvis/contracts";
import { z } from "zod";

export const COMMITMENT_COMPONENT_ID = "jx.commitments";

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// States, events and the transition table

export const COMMITMENT_STATES = Object.freeze(["pending", "scheduled", "triggered", "delivered", "acknowledged", "snoozed", "completed", "cancelled", "failed"] as const);
export type CommitmentState = (typeof COMMITMENT_STATES)[number];

/** Terminal states: nothing but history may be added afterwards. There is no reopen. */
export const TERMINAL_COMMITMENT_STATES: readonly CommitmentState[] = Object.freeze(["completed", "cancelled"]);
export const isTerminalState = (state: CommitmentState): boolean => TERMINAL_COMMITMENT_STATES.includes(state);
export const OPEN_COMMITMENT_STATES: readonly CommitmentState[] = Object.freeze(COMMITMENT_STATES.filter((s) => !TERMINAL_COMMITMENT_STATES.includes(s)));

export const COMMITMENT_EVENT_TYPES = Object.freeze([
  "created",
  "scheduled",
  "rescheduled",
  "triggered",
  "delivered",
  "delivery_failed",
  "delivery_unknown",
  "acknowledged",
  "snoozed",
  "snooze_expired",
  "escalated",
  "caught_up",
  "expired",
  "completed",
  "cancelled",
  "source_linked",
  "source_closed",
  "source_rescheduled",
  "source_gone",
  "conflict_recorded"
] as const);
export type CommitmentEventType = (typeof COMMITMENT_EVENT_TYPES)[number];

const staying = (states: readonly CommitmentState[]): string[] => states.map((s) => `${s}>${s}`);

/**
 * The ONE transition table: per event type, the legal `from>to` pairs (an empty `from` is the creation). `s>s` pairs are events without a state change.
 * Source events that do not change state (`source_linked`, `source_gone`, `conflict_recorded`) are legal in every state, terminal ones included.
 */
export const COMMITMENT_TRANSITIONS: Readonly<Record<CommitmentEventType, readonly string[]>> = Object.freeze({
  created: Object.freeze([">pending"]),
  scheduled: Object.freeze(["pending>scheduled", "delivered>scheduled", "acknowledged>scheduled", "failed>scheduled"]),
  rescheduled: Object.freeze(["scheduled>scheduled", "delivered>scheduled", "acknowledged>scheduled", "snoozed>scheduled", "failed>scheduled"]),
  triggered: Object.freeze(["scheduled>triggered"]),
  delivered: Object.freeze(["triggered>delivered"]),
  delivery_failed: Object.freeze(["scheduled>failed", "triggered>failed", "triggered>triggered"]),
  delivery_unknown: Object.freeze(["triggered>triggered"]),
  acknowledged: Object.freeze(["delivered>acknowledged"]),
  snoozed: Object.freeze(["scheduled>snoozed", "triggered>snoozed", "delivered>snoozed", "acknowledged>snoozed", "snoozed>snoozed"]),
  snooze_expired: Object.freeze(["snoozed>scheduled"]),
  escalated: Object.freeze(["delivered>scheduled", "acknowledged>scheduled", "failed>scheduled"]),
  caught_up: Object.freeze(["scheduled>scheduled", "triggered>triggered", "delivered>scheduled", "acknowledged>scheduled", "failed>scheduled", "snoozed>scheduled"]),
  expired: Object.freeze(["scheduled>scheduled", "scheduled>failed", "triggered>triggered", "triggered>failed"]),
  completed: Object.freeze(OPEN_COMMITMENT_STATES.map((s) => `${s}>completed`)),
  cancelled: Object.freeze(OPEN_COMMITMENT_STATES.map((s) => `${s}>cancelled`)),
  source_linked: Object.freeze(staying(COMMITMENT_STATES)),
  source_closed: Object.freeze([...OPEN_COMMITMENT_STATES.map((s) => `${s}>completed`), ...OPEN_COMMITMENT_STATES.map((s) => `${s}>cancelled`)]),
  source_rescheduled: Object.freeze([...staying(OPEN_COMMITMENT_STATES), "delivered>scheduled", "acknowledged>scheduled", "snoozed>scheduled", "failed>scheduled"]),
  source_gone: Object.freeze(staying(COMMITMENT_STATES)),
  conflict_recorded: Object.freeze(staying(COMMITMENT_STATES))
});

export const transitionKey = (from: CommitmentState | null, to: CommitmentState, type: CommitmentEventType): string => `${from ?? ""}>${to}:${type}`;

/** Every legal `from>to:type`, in the order of the event types. The DB CHECK `commitment_events_transition_ck` holds exactly this list. */
export function transitionTriples(): string[] {
  return COMMITMENT_EVENT_TYPES.flatMap((type) => COMMITMENT_TRANSITIONS[type].map((pair) => `${pair}:${type}`));
}

export function isAllowedTransition(from: CommitmentState | null, to: CommitmentState, type: CommitmentEventType): boolean {
  return (COMMITMENT_TRANSITIONS[type] as readonly string[] | undefined)?.includes(`${from ?? ""}>${to}`) === true;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Closed vocabularies

export const COMMITMENT_KINDS = Object.freeze(["commitment", "standalone_reminder"] as const);
export type CommitmentKind = (typeof COMMITMENT_KINDS)[number];
export const COMMITMENT_PRIORITIES = Object.freeze(["low", "normal", "high"] as const);
export type CommitmentPriority = (typeof COMMITMENT_PRIORITIES)[number];
export const COMMITMENT_PROVENANCES = Object.freeze(["explicit", "deterministic", "ai_assisted"] as const);
export type CommitmentProvenance = (typeof COMMITMENT_PROVENANCES)[number];
export const COMMITMENT_SUBJECT_KINDS = Object.freeze(["person", "contact", "company", "project"] as const);
export type CommitmentSubjectKind = (typeof COMMITMENT_SUBJECT_KINDS)[number];
export const COMMITMENT_ACTOR_KINDS = Object.freeze(["owner", "system", "source_sync"] as const);
export type CommitmentActorKind = (typeof COMMITMENT_ACTOR_KINDS)[number];
export const COMMITMENT_CHANNELS = Object.freeze(["web", "phone", "watch", "voice", "telegram", "system"] as const);
export type CommitmentChannel = (typeof COMMITMENT_CHANNELS)[number];

/** Sources a commitment can point at (never a foreign key to them: a deleted source is a marked link, never a lost commitment). */
export const COMMITMENT_SOURCE_KINDS = Object.freeze(["business_followup", "business_open_loop", "comms_meeting_commitment", "legacy_commitment", "memory_item", "manual"] as const);
export type CommitmentSourceKind = (typeof COMMITMENT_SOURCE_KINDS)[number];
export const COMMITMENT_SOURCE_ROLES = Object.freeze(["state_source", "provenance"] as const);
export type CommitmentSourceRole = (typeof COMMITMENT_SOURCE_ROLES)[number];
export const COMMITMENT_PROJECTION_STATES = Object.freeze(["in_sync", "writeback_pending", "conflict", "source_gone"] as const);
export type CommitmentProjectionState = (typeof COMMITMENT_PROJECTION_STATES)[number];

/** Why a commitment was closed; which list applies follows the terminal state (DB CHECK `commitment_items_closed_ck`). */
export const COMMITMENT_CLOSED_REASONS = Object.freeze({
  completed: Object.freeze(["owner_completed", "source_completed", "imported_completed"] as const),
  cancelled: Object.freeze(["owner_cancelled", "source_cancelled", "source_dismissed", "wrongly_created", "duplicate", "imported_cancelled"] as const)
});
export type CommitmentClosedReason = (typeof COMMITMENT_CLOSED_REASONS)["completed"][number] | (typeof COMMITMENT_CLOSED_REASONS)["cancelled"][number];

/** Closed list of reason codes on events (never free text). The closing codes are the closed reasons. */
export const COMMITMENT_REASON_CODES = Object.freeze([
  "owner_request",
  "system_action",
  "source_import",
  "legacy_import",
  "due_time_set",
  "new_occurrence",
  "due_reached",
  "delivery_confirmed",
  "channel_unavailable",
  "send_failed",
  "attempts_exhausted",
  "outcome_uncertain",
  "snooze_elapsed",
  "not_acknowledged",
  "downtime_catch_up",
  "stale_overdue",
  "source_sync",
  "source_due_changed",
  "source_deleted",
  "terminal_mismatch",
  ...COMMITMENT_CLOSED_REASONS.completed,
  ...COMMITMENT_CLOSED_REASONS.cancelled
] as const);
export type CommitmentReasonCode = (typeof COMMITMENT_REASON_CODES)[number];

/** Reasons a delivery attempt can fail with. */
export const COMMITMENT_FAILURE_REASONS = Object.freeze(["channel_unavailable", "send_failed", "attempts_exhausted", "outcome_uncertain"] as const);
export type CommitmentFailureReason = (typeof COMMITMENT_FAILURE_REASONS)[number];
/** Reasons an owner can give for cancelling (the engine picks the source reasons itself). */
export const OWNER_CANCEL_REASONS = Object.freeze(["owner_cancelled", "wrongly_created", "duplicate"] as const);
export const SOURCE_CANCEL_REASONS = Object.freeze(["source_cancelled", "source_dismissed"] as const);
export const CANCEL_REASONS = Object.freeze([...OWNER_CANCEL_REASONS, ...SOURCE_CANCEL_REASONS] as const);
export type CommitmentCancelReason = (typeof CANCEL_REASONS)[number];

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Identifiers and limits (the DB CHECKs use the same patterns)

export const COMMITMENT_ID_FORMAT = /^cmt_[a-z2-7]{26}$/;
export const COMMITMENT_EVENT_ID_FORMAT = /^cme_[a-z2-7]{26}$/;
export const COMMITMENT_LINK_ID_FORMAT = /^cml_[a-z2-7]{26}$/;
/** Person, tenant-owned subject, task, session and source ids: id-safe, never free text. */
export const COMMITMENT_REF_FORMAT = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
export const COMMITMENT_IDEMPOTENCY_KEY_FORMAT = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
export const COMMITMENT_TITLE_MAX_LENGTH = 300;
/** A snooze can reach at most one year ahead. */
export const COMMITMENT_SNOOZE_MAX_DAYS = 366;
export const COMMITMENT_LIST_DEFAULT_LIMIT = 100;
export const COMMITMENT_LIST_MAX_LIMIT = 200;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Refusals: every command answers either with a result or with exactly one of these codes (never with a message that echoes input)

export const COMMITMENT_REFUSALS = Object.freeze([
  "invalid_input",
  "invalid_context",
  "actor_not_allowed",
  "space_not_authorized",
  "not_found",
  "illegal_transition",
  "commitment_terminal",
  "idempotency_key_reused",
  "title_contains_secret",
  "invalid_time"
] as const);
export type CommitmentRefusal = (typeof COMMITMENT_REFUSALS)[number];

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Caller context (set by trusted composition code, never taken from command input)

const Ref = z.string().regex(COMMITMENT_REF_FORMAT);

export const CommitmentContextSchema = z
  .object({
    tenant_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/),
    memory_spaces: z.array(MemorySpaceSchema).min(1).max(7),
    actor_kind: z.enum(COMMITMENT_ACTOR_KINDS),
    actor_person_id: Ref.optional(),
    task_id: Ref.optional(),
    session_id: Ref.optional(),
    trace_id: z.string().regex(/^[0-9a-f]{32}$/).optional()
  })
  .strict()
  .refine((ctx) => ctx.actor_kind !== "owner" || ctx.actor_person_id !== undefined, { message: "owner_requires_person" })
  .refine((ctx) => !ctx.memory_spaces.includes("health") || ctx.memory_spaces.length === 1, { message: "health_space_must_be_isolated" });
export type CommitmentContext = z.input<typeof CommitmentContextSchema>;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Command inputs: strict (an unknown field such as `actor_kind` is refused), ids and enums only, the title being the single free text

const IsoInstant = z.string().datetime({ offset: true });
const IdempotencyKey = z.string().regex(COMMITMENT_IDEMPOTENCY_KEY_FORMAT);
const CommitmentId = z.string().regex(COMMITMENT_ID_FORMAT);
const Channel = z.enum(COMMITMENT_CHANNELS);

// PostgreSQL cannot store a NUL character: refused here, so that the command answers with a code instead of a database error.
const NUL = String.fromCharCode(0);
const Title = z
  .string()
  .min(1)
  .max(COMMITMENT_TITLE_MAX_LENGTH)
  .refine((v) => v.trim().length > 0, { message: "title_blank" })
  .refine((v) => !v.includes(NUL), { message: "title_has_nul" });

export const CreateCommitmentSchema = z
  .object({
    idempotency_key: IdempotencyKey,
    channel: Channel,
    memory_space_id: MemorySpaceSchema,
    kind: z.enum(COMMITMENT_KINDS),
    /** Defaults to the acting person. Required when the actor has none (system, source sync). */
    owner_person_id: Ref.optional(),
    subject: z.object({ kind: z.enum(COMMITMENT_SUBJECT_KINDS), id: Ref }).strict().optional(),
    title: Title,
    due_at: IsoInstant.optional(),
    priority: z.enum(COMMITMENT_PRIORITIES).default("normal"),
    /** Defaults to `explicit` for the owner; required otherwise. */
    provenance: z.enum(COMMITMENT_PROVENANCES).optional(),
    confidence: z.number().min(0).max(1).optional(),
    sensitivity: DataSensitivitySchema.default("PRIVATE")
  })
  .strict();
export type CreateCommitmentInput = z.input<typeof CreateCommitmentSchema>;

export const ItemCommandSchema = z.object({ idempotency_key: IdempotencyKey, channel: Channel, commitment_id: CommitmentId }).strict();
export type ItemCommandInput = z.input<typeof ItemCommandSchema>;

export const ScheduleCommitmentSchema = ItemCommandSchema.extend({ due_at: IsoInstant }).strict();
export type ScheduleCommitmentInput = z.input<typeof ScheduleCommitmentSchema>;

export const SnoozeCommandSchema = ItemCommandSchema.extend({ until: IsoInstant }).strict();
export type SnoozeCommandInput = z.input<typeof SnoozeCommandSchema>;

export const MarkFailedSchema = ItemCommandSchema.extend({ reason: z.enum(COMMITMENT_FAILURE_REASONS) }).strict();
export type MarkFailedInput = z.input<typeof MarkFailedSchema>;

export const CancelCommandSchema = ItemCommandSchema.extend({ reason: z.enum(CANCEL_REASONS).optional() }).strict();
export type CancelCommandInput = z.input<typeof CancelCommandSchema>;

export const ListOpenSchema = z.object({ limit: z.number().int().min(1).max(COMMITMENT_LIST_MAX_LIMIT).default(COMMITMENT_LIST_DEFAULT_LIMIT) }).strict();
export type ListOpenInput = z.input<typeof ListOpenSchema>;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Results and read models

export type CommandResult =
  | { readonly ok: true; readonly outcome: "applied" | "already_done"; readonly commitment_id: string; readonly state: CommitmentState; readonly version: number }
  | { readonly ok: false; readonly code: CommitmentRefusal };

export interface CommitmentView {
  readonly commitment_id: string;
  readonly memory_space_id: string;
  readonly kind: CommitmentKind;
  readonly owner_person_id: string;
  readonly subject_kind: CommitmentSubjectKind | null;
  readonly subject_id: string | null;
  readonly title: string;
  readonly due_at: string | null;
  readonly state: CommitmentState;
  readonly priority: CommitmentPriority;
  readonly provenance: CommitmentProvenance;
  readonly confidence: number | null;
  readonly sensitivity: z.infer<typeof DataSensitivitySchema>;
  readonly snoozed_until: string | null;
  readonly closed_at: string | null;
  readonly closed_reason: CommitmentClosedReason | null;
  readonly version: number;
  readonly created_at: string;
  readonly updated_at: string;
}

export type GetResult = { readonly ok: true; readonly item: CommitmentView } | { readonly ok: false; readonly code: CommitmentRefusal };

/** Open commitments of the caller's tenant and spaces, in one deterministic order, grouped by person, subject and space. */
export type ListOpenResult =
  | {
      readonly ok: true;
      readonly items: readonly CommitmentView[];
      readonly by_person: ReadonlyArray<{ readonly person_id: string; readonly commitment_ids: readonly string[] }>;
      readonly by_subject: ReadonlyArray<{ readonly subject_kind: CommitmentSubjectKind; readonly subject_id: string; readonly commitment_ids: readonly string[] }>;
      readonly by_space: ReadonlyArray<{ readonly memory_space_id: string; readonly commitment_ids: readonly string[] }>;
      readonly truncated: boolean;
    }
  | { readonly ok: false; readonly code: CommitmentRefusal };

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Mapping to the learning events (CI0 minimum): a locked table, checked by tests

export type CommitmentClosureState = "open" | "closed" | "ignored" | "delayed" | "wrongly_created";
export type CommitmentDeliveryState = "delivered" | "not_delivered" | "unknown";

export function closureStateFor(state: CommitmentState, closedReason: CommitmentClosedReason | null): CommitmentClosureState {
  if (state === "snoozed") return "delayed";
  if (state === "completed") return "closed";
  if (state === "cancelled") return closedReason === "wrongly_created" || closedReason === "duplicate" ? "wrongly_created" : "ignored";
  return "open";
}

/** What the state a commitment left says about whether its reminder reached anyone. Without a delivery record the honest answer is `unknown`. */
export const DELIVERY_STATE_BY_STATE: Readonly<Record<CommitmentState, CommitmentDeliveryState>> = Object.freeze({
  pending: "unknown",
  scheduled: "unknown",
  triggered: "unknown",
  delivered: "delivered",
  acknowledged: "delivered",
  snoozed: "unknown",
  completed: "unknown",
  cancelled: "unknown",
  failed: "not_delivered"
});

/** Outcomes of one delivery attempt (recorded by the reminder part of JX3a) and what they mean for `delivery_state`. */
export const COMMITMENT_DELIVERY_OUTCOMES = Object.freeze(["reserved", "sent", "failed", "unknown", "held", "caught_up", "expired"] as const);
export type CommitmentDeliveryOutcome = (typeof COMMITMENT_DELIVERY_OUTCOMES)[number];
export const DELIVERY_STATE_BY_OUTCOME: Readonly<Record<CommitmentDeliveryOutcome, CommitmentDeliveryState>> = Object.freeze({
  reserved: "unknown",
  sent: "delivered",
  failed: "not_delivered",
  unknown: "unknown",
  held: "not_delivered",
  caught_up: "not_delivered",
  expired: "not_delivered"
});
