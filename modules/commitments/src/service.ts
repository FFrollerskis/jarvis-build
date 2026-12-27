/**
 * The commitment engine's commands and read models (WP-JX3a a1, HF5 JX-3). The engine owns state and responsibility; memory explains and is a source.
 *
 * Every command runs in ONE transaction: the state change, its event row and its audit row commit together or not at all. Order inside it: take the row lock, look the idempotency key up (a replay answers
 * exactly as the first call did, without a new row; the same key with another request is refused), decide (`machine.ts`), write. `already_done` changes nothing and writes no event, but its key and answer
 * are remembered like an applied one, so the same key can never be carried out later. A refusal remembers nothing. The learning event is handed to the publisher only after the commit (a failing publisher
 * never changes the outcome).
 *
 * Who is acting (`actor_kind`) comes from the caller's context, set by trusted composition code; command input cannot carry it (strict schemas). The title never leaves `commitment_items`: events, audit
 * rows, payloads and logs carry only ids, enums, counters and timestamps.
 */
import { createHash } from "node:crypto";
import { EVENT_TYPE_REGISTRY, newSpanId, newTraceId, type MemorySpace } from "@jarvis/contracts";
import { lockErasureFenceForWrite, writeAudit, type RetrievalGuard } from "@jarvis/core";
import type pg from "pg";
import type { z } from "zod";
import {
  CancelCommandSchema,
  CommitmentContextSchema,
  COMMITMENT_COMPONENT_ID,
  COMMITMENT_ID_FORMAT,
  COMMITMENT_SNOOZE_MAX_DAYS,
  closureStateFor,
  CreateCommitmentSchema,
  DELIVERY_STATE_BY_STATE,
  isTerminalState,
  ItemCommandSchema,
  ListOpenSchema,
  MarkFailedSchema,
  OWNER_CANCEL_REASONS,
  ScheduleCommitmentSchema,
  SnoozeCommandSchema,
  SOURCE_CANCEL_REASONS,
  type CommandResult,
  type CommitmentCancelReason,
  type CommitmentChannel,
  type CommitmentClosedReason,
  type CommitmentContext,
  type CommitmentReasonCode,
  type CommitmentRefusal,
  type CommitmentState,
  type CommitmentSubjectKind,
  type CommitmentView,
  type GetResult,
  type ListOpenResult
} from "./contract.ts";
import { COMMAND_ACTORS, decide, type CommitmentCommand } from "./machine.ts";
import { NOOP_COMMITMENT_PUBLISHER, SYSTEM_COMMITMENT_CLOCK, SYSTEM_COMMITMENT_IDS, type CommitmentClock, type CommitmentEventDraft, type CommitmentEventPublisher, type CommitmentIds } from "./ports.ts";
import { CommitmentStorageError, CommitmentStore, SecretShapedMetadataError, TitleContainsSecretError, type CommitmentOutcome, type CommitmentRow } from "./store.ts";

export interface CommitmentServiceDeps {
  readonly pool: pg.Pool;
  readonly clock?: CommitmentClock;
  readonly ids?: CommitmentIds;
  readonly publisher?: CommitmentEventPublisher;
  readonly guard?: RetrievalGuard;
}

type Context = z.output<typeof CommitmentContextSchema>;
interface Outcome {
  readonly result: CommandResult;
  readonly draft?: CommitmentEventDraft;
}

const EARLIEST_INSTANT = Date.parse("1970-01-01T00:00:00.000Z");
const LATEST_INSTANT = Date.parse("9999-12-31T23:59:59.999Z");

const refused = (code: CommitmentRefusal): { ok: false; code: CommitmentRefusal } => ({ ok: false, code });
const answered = (outcome: "applied" | "already_done", commitmentId: string, state: CommitmentState, version: number): CommandResult => ({
  ok: true,
  outcome,
  commitment_id: commitmentId,
  state,
  version
});
const iso = (value: Date | null): string | null => (value === null ? null : value.toISOString());

/** A valid instant as `toISOString()` writes it (so the same moment compares equal), or null outside the supported range. */
function instant(value: string): string | null {
  const at = Date.parse(value);
  return Number.isFinite(at) && at >= EARLIEST_INSTANT && at <= LATEST_INSTANT ? new Date(at).toISOString() : null;
}

/** The fingerprint of a request (channel and key excluded: a retry from another channel is the same request). Only the hash is stored. */
const requestDigest = (command: CommitmentCommand, actorKind: string, fields: unknown): string => createHash("sha256").update(JSON.stringify([command, actorKind, fields]), "utf8").digest("hex");

/** A driver error (node-postgres `DatabaseError`, recognized by `severity`) is replaced by one that carries only the SQLSTATE and the constraint name. */
const withoutRowData = (error: unknown): unknown => {
  if (typeof error !== "object" || error === null || !("severity" in error)) return error;
  const { code, constraint } = error as { code?: unknown; constraint?: unknown };
  return new CommitmentStorageError(typeof code === "string" ? code : "unknown", typeof constraint === "string" ? constraint : null);
};

/** Both uniqueness rules on a key: the history's (brief L10) and the remembered answers' (which also covers `already_done`). */
const KEY_CONSTRAINTS: readonly string[] = ["commitment_events_idempotency_key", "commitment_command_keys_pkey"];
const isKeyConflict = (error: unknown): boolean =>
  typeof error === "object" && error !== null && (error as { code?: unknown }).code === "23505" && KEY_CONSTRAINTS.includes((error as { constraint?: unknown }).constraint as string);

function toView(row: CommitmentRow): CommitmentView {
  return {
    commitment_id: row.commitment_id,
    memory_space_id: row.memory_space_id,
    kind: row.kind,
    owner_person_id: row.owner_person_id,
    subject_kind: row.subject_kind,
    subject_id: row.subject_id,
    title: row.title,
    due_at: iso(row.due_at),
    state: row.state,
    priority: row.priority,
    provenance: row.provenance,
    confidence: row.confidence,
    sensitivity: row.sensitivity,
    snoozed_until: iso(row.snoozed_until),
    closed_at: iso(row.closed_at),
    closed_reason: row.closed_reason,
    version: row.version,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString()
  };
}

/** Groups in order of first appearance, so the most urgent group of the sorted list comes first. */
function groupBy<K>(items: readonly CommitmentView[], keyOf: (item: CommitmentView) => { key: string; value: K } | null): Array<K & { commitment_ids: string[] }> {
  const groups: Array<{ key: string; value: K; ids: string[] }> = [];
  for (const item of items) {
    const found = keyOf(item);
    if (found === null) continue;
    let group = groups.find((g) => g.key === found.key);
    if (group === undefined) {
      group = { key: found.key, value: found.value, ids: [] };
      groups.push(group);
    }
    group.ids.push(item.commitment_id);
  }
  return groups.map((g) => ({ ...g.value, commitment_ids: g.ids }));
}

export class CommitmentService {
  private readonly store: CommitmentStore;
  private readonly clock: CommitmentClock;
  private readonly ids: CommitmentIds;
  private readonly publisher: CommitmentEventPublisher;

  constructor(deps: CommitmentServiceDeps) {
    this.store = new CommitmentStore(deps.pool, deps.guard !== undefined ? { guard: deps.guard } : {});
    this.clock = deps.clock ?? SYSTEM_COMMITMENT_CLOCK;
    this.ids = deps.ids ?? SYSTEM_COMMITMENT_IDS;
    this.publisher = deps.publisher ?? NOOP_COMMITMENT_PUBLISHER;
  }

  /** Creates a commitment in `pending`. The owner's own statement is `explicit`; anything else states its provenance (and a confidence). */
  async create(context: CommitmentContext, input: unknown): Promise<CommandResult> {
    const ctx = CommitmentContextSchema.safeParse(context);
    if (!ctx.success) return refused("invalid_context");
    const parsed = CreateCommitmentSchema.safeParse(input);
    if (!parsed.success) return refused("invalid_input");
    const data = parsed.data;
    if (!COMMAND_ACTORS.create.includes(ctx.data.actor_kind)) return refused("actor_not_allowed");
    const owner = data.owner_person_id ?? ctx.data.actor_person_id;
    const provenance = data.provenance ?? (ctx.data.actor_kind === "owner" ? "explicit" : undefined);
    if (owner === undefined || provenance === undefined || (provenance !== "explicit" && data.confidence === undefined)) return refused("invalid_input");
    if (!ctx.data.memory_spaces.includes(data.memory_space_id)) return refused("space_not_authorized");
    const dueAt = data.due_at === undefined ? null : instant(data.due_at);
    if (data.due_at !== undefined && dueAt === null) return refused("invalid_time");

    const fields = {
      memory_space_id: data.memory_space_id,
      kind: data.kind,
      owner_person_id: owner,
      subject: data.subject === undefined ? null : [data.subject.kind, data.subject.id],
      title: data.title,
      due_at: dueAt,
      priority: data.priority,
      provenance,
      confidence: data.confidence ?? null,
      sensitivity: data.sensitivity
    };
    const digest = requestDigest("create", ctx.data.actor_kind, fields);
    const spaces = ctx.data.memory_spaces;
    const tenant = ctx.data.tenant_id;

    return this.commit(async (client) => {
      const known = await this.store.readCommandKey(client, tenant, spaces, data.idempotency_key);
      // The digest includes the command name, so a key used by another command never matches.
      if (known !== null) return { result: known.request_digest !== digest ? refused("idempotency_key_reused") : answered(known.outcome, known.commitment_id, known.state, known.version) };
      const commitmentId = this.ids.commitmentId();
      await this.store.insertItem(client, {
        commitment_id: commitmentId,
        tenant_id: tenant,
        memory_space_id: data.memory_space_id,
        kind: data.kind,
        owner_person_id: owner,
        subject_kind: (data.subject?.kind ?? null) as CommitmentSubjectKind | null,
        subject_id: data.subject?.id ?? null,
        title: data.title,
        due_at: dueAt,
        priority: data.priority,
        provenance,
        confidence: data.confidence ?? null,
        sensitivity: data.sensitivity,
        created_by_person_id: ctx.data.actor_person_id ?? "system",
        task_id: ctx.data.task_id ?? null,
        session_id: ctx.data.session_id ?? null
      });
      const reason: CommitmentReasonCode = ctx.data.actor_kind === "owner" ? "owner_request" : ctx.data.actor_kind === "source_sync" ? "source_import" : "system_action";
      await this.writeHistory(client, ctx.data, {
        command: "create",
        commitmentId,
        memorySpace: data.memory_space_id,
        from: null,
        to: "pending",
        eventType: "created",
        channel: data.channel,
        reason,
        key: data.idempotency_key,
        digest,
        version: 1
      });
      return { result: answered("applied", commitmentId, "pending", 1) };
    }, spaces, tenant);
  }

  /** Sets or changes the due time and puts the commitment (back) in `scheduled`. A triggered commitment is snoozed instead. */
  async schedule(context: CommitmentContext, input: unknown): Promise<CommandResult> {
    return this.command("schedule", ScheduleCommitmentSchema, context, input);
  }

  async markTriggered(context: CommitmentContext, input: unknown): Promise<CommandResult> {
    return this.command("mark_triggered", ItemCommandSchema, context, input);
  }

  async markDelivered(context: CommitmentContext, input: unknown): Promise<CommandResult> {
    return this.command("mark_delivered", ItemCommandSchema, context, input);
  }

  async markFailed(context: CommitmentContext, input: unknown): Promise<CommandResult> {
    return this.command("mark_failed", MarkFailedSchema, context, input);
  }

  async acknowledge(context: CommitmentContext, input: unknown): Promise<CommandResult> {
    return this.command("acknowledge", ItemCommandSchema, context, input);
  }

  async snooze(context: CommitmentContext, input: unknown): Promise<CommandResult> {
    return this.command("snooze", SnoozeCommandSchema, context, input);
  }

  async complete(context: CommitmentContext, input: unknown): Promise<CommandResult> {
    return this.command("complete", ItemCommandSchema, context, input);
  }

  async cancel(context: CommitmentContext, input: unknown): Promise<CommandResult> {
    return this.command("cancel", CancelCommandSchema, context, input);
  }

  /** One commitment of the caller's tenant and spaces; unknown, another tenant and another space all answer `not_found`. */
  async get(context: CommitmentContext, commitmentId: string): Promise<GetResult> {
    const ctx = CommitmentContextSchema.safeParse(context);
    if (!ctx.success) return refused("invalid_context");
    if (typeof commitmentId !== "string" || !COMMITMENT_ID_FORMAT.test(commitmentId)) return refused("invalid_input");
    return this.store.transaction(ctx.data.tenant_id, ctx.data.memory_spaces, async (client) => {
      const row = await this.store.readItem(client, ctx.data.tenant_id, ctx.data.memory_spaces, commitmentId, false);
      return row === null ? refused("not_found") : { ok: true as const, item: toView(row) };
    });
  }

  /** Open commitments (everything not completed or cancelled) of the caller's tenant and spaces, soonest first, grouped by person, subject and space. */
  async listOpen(context: CommitmentContext, input: unknown = {}): Promise<ListOpenResult> {
    const ctx = CommitmentContextSchema.safeParse(context);
    if (!ctx.success) return refused("invalid_context");
    const parsed = ListOpenSchema.safeParse(input);
    if (!parsed.success) return refused("invalid_input");
    const limit = parsed.data.limit;
    const rows = await this.store.transaction(ctx.data.tenant_id, ctx.data.memory_spaces, (client) => this.store.readOpenItems(client, ctx.data.tenant_id, ctx.data.memory_spaces, limit + 1));
    const items = rows.slice(0, limit).map(toView);
    return {
      ok: true,
      items,
      by_person: groupBy(items, (item) => ({ key: item.owner_person_id, value: { person_id: item.owner_person_id } })),
      by_subject: groupBy(items, (item) =>
        item.subject_kind === null || item.subject_id === null ? null : { key: `${item.subject_kind}:${item.subject_id}`, value: { subject_kind: item.subject_kind, subject_id: item.subject_id } }
      ),
      by_space: groupBy(items, (item) => ({ key: item.memory_space_id, value: { memory_space_id: item.memory_space_id } })),
      truncated: rows.length > limit
    };
  }

  // -------------------------------------------------------------------------------------------------------------------------------------------------------------------

  private async command(
    command: Exclude<CommitmentCommand, "create">,
    schema: typeof ItemCommandSchema | typeof ScheduleCommitmentSchema | typeof SnoozeCommandSchema | typeof MarkFailedSchema | typeof CancelCommandSchema,
    context: CommitmentContext,
    input: unknown
  ): Promise<CommandResult> {
    const ctx = CommitmentContextSchema.safeParse(context);
    if (!ctx.success) return refused("invalid_context");
    const parsed = schema.safeParse(input);
    if (!parsed.success) return refused("invalid_input");
    if (!COMMAND_ACTORS[command].includes(ctx.data.actor_kind)) return refused("actor_not_allowed");
    const data = parsed.data as z.output<typeof ItemCommandSchema> & { due_at?: string; until?: string; reason?: string };

    const dueAt = data.due_at === undefined ? undefined : instant(data.due_at);
    const until = data.until === undefined ? undefined : instant(data.until);
    if (dueAt === null || until === null) return refused("invalid_time");
    let cancelReason: CommitmentCancelReason | undefined;
    if (command === "cancel") {
      const allowed: readonly string[] = ctx.data.actor_kind === "owner" ? OWNER_CANCEL_REASONS : SOURCE_CANCEL_REASONS;
      const chosen = data.reason ?? (ctx.data.actor_kind === "owner" ? "owner_cancelled" : "source_cancelled");
      if (!allowed.includes(chosen)) return refused("invalid_input");
      cancelReason = chosen as CommitmentCancelReason;
    }

    const commitmentId = data.commitment_id;
    const fields = { commitment_id: commitmentId, due_at: dueAt ?? null, until: until ?? null, reason: cancelReason ?? data.reason ?? null };
    const digest = requestDigest(command, ctx.data.actor_kind, fields);
    const tenant = ctx.data.tenant_id;
    const spaces = ctx.data.memory_spaces;

    return this.commit(async (client) => {
      const row = await this.store.readItem(client, tenant, spaces, commitmentId, true);
      if (row === null) return { result: refused("not_found") };
      const known = await this.store.readCommandKey(client, tenant, spaces, data.idempotency_key);
      if (known !== null) {
        if (known.commitment_id !== commitmentId || known.request_digest !== digest) return { result: refused("idempotency_key_reused") };
        return { result: answered(known.outcome, commitmentId, known.state, known.version) };
      }
      if (command === "snooze" && until !== undefined) {
        const now = this.clock.now().getTime();
        const at = Date.parse(until);
        if (!(at > now && at <= now + COMMITMENT_SNOOZE_MAX_DAYS * 86_400_000)) return { result: refused("invalid_time") };
      }
      const decision = decide(command, { state: row.state, due_at: iso(row.due_at), snoozed_until: iso(row.snoozed_until) }, {
        ...(dueAt !== undefined ? { due_at: dueAt } : {}),
        ...(until !== undefined ? { until } : {})
      });
      if (decision.kind === "refuse") return { result: refused(decision.code) };
      if (decision.kind === "already_done") {
        // Nothing changes and no event is written, but the key is remembered: the same request must never be carried out later.
        await this.rememberKey(client, ctx.data, { key: data.idempotency_key, commitmentId, memorySpace: row.memory_space_id, digest, outcome: "already_done", state: row.state, version: row.version, channel: data.channel });
        return { result: answered("already_done", commitmentId, row.state, row.version) };
      }

      const version = row.version + 1;
      const closing = isTerminalState(decision.to);
      const closedReason: CommitmentClosedReason | null = !closing
        ? null
        : command === "cancel"
          ? (cancelReason as CommitmentClosedReason)
          : ctx.data.actor_kind === "owner"
            ? "owner_completed"
            : "source_completed";
      const reason: CommitmentReasonCode =
        closedReason ??
        (command === "schedule"
          ? "due_time_set"
          : command === "mark_triggered"
            ? "due_reached"
            : command === "mark_delivered"
              ? "delivery_confirmed"
              : command === "mark_failed"
                ? (data.reason as CommitmentReasonCode)
                : "owner_request");
      await this.store.updateItem(client, tenant, commitmentId, {
        state: decision.to,
        due_at: command === "schedule" ? (dueAt as string) : row.due_at,
        snoozed_until: decision.to === "snoozed" ? (until as string) : null,
        closed_reason: closedReason,
        version
      });
      const occurredAt = await this.writeHistory(client, ctx.data, {
        command,
        commitmentId,
        memorySpace: row.memory_space_id,
        from: row.state,
        to: decision.to,
        eventType: decision.event_type,
        channel: data.channel,
        reason,
        key: data.idempotency_key,
        digest,
        version
      });
      const result = answered("applied", commitmentId, decision.to, version);
      if (!closing) return { result };
      return { result, draft: this.closedDraft(ctx.data, row, decision.to, closedReason, occurredAt) };
    }, spaces, tenant);
  }

  /** The answer of a successful command, under its idempotency key, in the caller's transaction. */
  private rememberKey(
    client: pg.PoolClient,
    ctx: Context,
    answer: { key: string; commitmentId: string; memorySpace: string; digest: string; outcome: CommitmentOutcome; state: CommitmentState; version: number; channel: CommitmentChannel }
  ): Promise<void> {
    return this.store.insertCommandKey(client, {
      tenant_id: ctx.tenant_id,
      idempotency_key: answer.key,
      commitment_id: answer.commitmentId,
      memory_space_id: answer.memorySpace,
      request_digest: answer.digest,
      outcome: answer.outcome,
      state: answer.state,
      version: answer.version,
      actor_kind: ctx.actor_kind,
      actor_person_id: ctx.actor_person_id ?? null,
      channel: answer.channel,
      task_id: ctx.task_id ?? null,
      session_id: ctx.session_id ?? null
    });
  }

  /** One event row, the remembered key and one audit row, in the caller's transaction. Returns the event's time (the database's). */
  private async writeHistory(
    client: pg.PoolClient,
    ctx: Context,
    write: {
      command: CommitmentCommand;
      commitmentId: string;
      memorySpace: string;
      from: CommitmentState | null;
      to: CommitmentState;
      eventType: Parameters<CommitmentStore["insertEvent"]>[1]["event_type"];
      channel: CommitmentChannel;
      reason: CommitmentReasonCode;
      key: string;
      digest: string;
      version: number;
    }
  ): Promise<Date> {
    const written = await this.store.insertEvent(client, {
      event_id: this.ids.eventId(),
      tenant_id: ctx.tenant_id,
      commitment_id: write.commitmentId,
      memory_space_id: write.memorySpace,
      from_state: write.from,
      to_state: write.to,
      event_type: write.eventType,
      actor_kind: ctx.actor_kind,
      actor_person_id: ctx.actor_person_id ?? null,
      channel: write.channel,
      reason_code: write.reason,
      idempotency_key: write.key,
      request_digest: write.digest,
      task_id: ctx.task_id ?? null,
      session_id: ctx.session_id ?? null
    });
    if (written.seq !== write.version) throw new Error("commitment_history_out_of_step");
    await this.rememberKey(client, ctx, { key: write.key, commitmentId: write.commitmentId, memorySpace: write.memorySpace, digest: write.digest, outcome: "applied", state: write.to, version: write.version, channel: write.channel });
    await writeAudit(
      client,
      { tenant_id: ctx.tenant_id, person_id: ctx.actor_kind === "owner" ? (ctx.actor_person_id as string) : "system", ...(ctx.session_id !== undefined ? { session_id: ctx.session_id } : {}) },
      {
        type: "commitment_event",
        action: write.command,
        decision: "allow",
        payload: { commitment_ref: write.commitmentId, event_type: write.eventType, from_state: write.from, to_state: write.to, version: write.version, channel: write.channel, actor_kind: ctx.actor_kind },
        ...(ctx.task_id !== undefined ? { task_id: ctx.task_id } : {}),
        ...(ctx.trace_id !== undefined ? { trace_id: ctx.trace_id } : {})
      }
    );
    return written.occurred_at;
  }

  /** `CommitmentClosed` (contract_only): references, enums and time only. The source reference is the commitment until a source link is the state source (a2). */
  private closedDraft(ctx: Context, row: CommitmentRow, to: CommitmentState, closedReason: CommitmentClosedReason | null, occurredAt: Date): CommitmentEventDraft {
    const person = ctx.actor_person_id;
    const actorRef = ctx.actor_kind === "owner" && person !== undefined && /^[A-Za-z0-9._-]{1,128}$/.test(person) ? `user:${person}` : `service:${COMMITMENT_COMPONENT_ID}`;
    return {
      event_id: this.ids.busEventId(),
      event_type: "CommitmentClosed",
      payload_schema_version: EVENT_TYPE_REGISTRY.get("CommitmentClosed")?.payload_schema_version ?? "1.0.0",
      trace_id: ctx.trace_id ?? newTraceId(),
      span_id: newSpanId(),
      tenant_id: ctx.tenant_id,
      memory_space_id: row.memory_space_id,
      actor_ref: actorRef,
      source_system: COMMITMENT_COMPONENT_ID,
      ...(ctx.task_id !== undefined ? { task_id: ctx.task_id } : {}),
      ...(ctx.session_id !== undefined ? { session_id: ctx.session_id } : {}),
      occurred_at: occurredAt.toISOString(),
      payload: {
        commitment_ref: row.commitment_id,
        delivery_state: DELIVERY_STATE_BY_STATE[row.state],
        closure_state: closureStateFor(to, closedReason),
        source_ref: `commitment:${row.commitment_id}`
      },
      dedupe_key: `commitment_closed:${row.commitment_id}`,
      trust_level: "internal"
    };
  }

  /**
   * Runs a command in one transaction and publishes afterwards. A lost race on the idempotency key (two first calls at once) is retried once: the retry finds the committed event and replays it; a key that
   * belongs to something the caller cannot see stays refused.
   */
  private async commit(work: (client: pg.PoolClient) => Promise<Outcome>, spaces: readonly MemorySpace[], tenantId: string): Promise<CommandResult> {
    let outcome: Outcome | undefined;
    for (let attempt = 0; outcome === undefined; attempt += 1) {
      try {
        outcome = await this.store.transaction(tenantId, spaces, async (client) => {
          // Write side of the erasure fence, first in the transaction: an erasure waits for this command and this command waits for an erasure, so "completed" cannot leave a concurrent create behind.
          await lockErasureFenceForWrite(client, tenantId);
          return work(client);
        });
      } catch (error) {
        if (error instanceof TitleContainsSecretError) return refused("title_contains_secret");
        if (error instanceof SecretShapedMetadataError) return refused("invalid_input");
        if (!isKeyConflict(error)) throw withoutRowData(error);
        if (attempt > 0) return refused("idempotency_key_reused");
      }
    }
    if (outcome.draft !== undefined) await this.publish(outcome.draft);
    return outcome.result;
  }

  private async publish(draft: CommitmentEventDraft): Promise<void> {
    try {
      const checked = EVENT_TYPE_REGISTRY.validatePayload(draft.event_type, draft.payload_schema_version, draft.payload);
      if (!checked.ok) throw new Error(checked.code);
      await this.publisher.publish(draft);
    } catch (error) {
      const name = error instanceof Error ? error.name : "non_error";
      console.error(JSON.stringify({ msg: "commitment_event_publish_failed", event_type: draft.event_type, error: name }));
    }
  }
}
