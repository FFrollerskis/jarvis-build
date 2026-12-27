/**
 * Database access of the commitment engine (WP-JX3a a1). Every statement runs inside a tenant + memory-space transaction (`withMemoryTransaction`, the GUCs RLS reads) AND filters on the caller's tenant and
 * spaces explicitly; every row a read returns passes the retrieval guard (tenant + space) before it leaves this file (MC8b: defence in depth).
 *
 * The title is personal data: it is scanned for secrets before it is stored (refused, never stored redacted) and it is the only free text the engine writes. The identifiers a caller decides (keys, correlation
 * ids, references, person ids) are scanned too: the history is append-only, so nothing secret-shaped may reach it.
 */
import type { MemorySpace } from "@jarvis/contracts";
import { containsSecret, RetrievalGuard, scanForSecrets } from "@jarvis/core";
import { withMemoryTransaction } from "@jarvis/memory";
import type pg from "pg";
import type {
  CommitmentActorKind,
  CommitmentChannel,
  CommitmentClosedReason,
  CommitmentEventType,
  CommitmentKind,
  CommitmentPriority,
  CommitmentProvenance,
  CommitmentReasonCode,
  CommitmentState,
  CommitmentSubjectKind,
  CommitmentView,
  CommandResult
} from "./contract.ts";

/** The two ways a command can succeed. */
export type CommitmentOutcome = Extract<CommandResult, { ok: true }>["outcome"];

export interface CommitmentRow {
  readonly commitment_id: string;
  readonly tenant_id: string;
  readonly memory_space_id: string;
  readonly kind: CommitmentKind;
  readonly owner_person_id: string;
  readonly subject_kind: CommitmentSubjectKind | null;
  readonly subject_id: string | null;
  readonly title: string;
  readonly due_at: Date | null;
  readonly state: CommitmentState;
  readonly priority: CommitmentPriority;
  readonly provenance: CommitmentProvenance;
  readonly confidence: number | null;
  readonly sensitivity: CommitmentView["sensitivity"];
  readonly snoozed_until: Date | null;
  readonly closed_at: Date | null;
  readonly closed_reason: CommitmentClosedReason | null;
  readonly created_by_person_id: string;
  readonly version: number;
  readonly created_at: Date;
  readonly updated_at: Date;
}

/** The answer an idempotency key has already been given: what a replay says again. */
export interface CommitmentKeyRow {
  readonly tenant_id: string;
  readonly memory_space_id: string;
  readonly commitment_id: string;
  readonly request_digest: string;
  readonly outcome: CommitmentOutcome;
  readonly state: CommitmentState;
  readonly version: number;
}

export interface NewCommandKey extends CommitmentKeyRow {
  readonly idempotency_key: string;
  readonly actor_kind: CommitmentActorKind;
  readonly actor_person_id: string | null;
  readonly channel: CommitmentChannel;
  readonly task_id: string | null;
  readonly session_id: string | null;
}

export interface NewCommitment {
  readonly commitment_id: string;
  readonly tenant_id: string;
  readonly memory_space_id: MemorySpace;
  readonly kind: CommitmentKind;
  readonly owner_person_id: string;
  readonly subject_kind: CommitmentSubjectKind | null;
  readonly subject_id: string | null;
  readonly title: string;
  readonly due_at: string | null;
  readonly priority: CommitmentPriority;
  readonly provenance: CommitmentProvenance;
  readonly confidence: number | null;
  readonly sensitivity: CommitmentView["sensitivity"];
  readonly created_by_person_id: string;
  readonly task_id: string | null;
  readonly session_id: string | null;
}

export interface ItemChange {
  readonly state: CommitmentState;
  readonly due_at: Date | string | null;
  readonly snoozed_until: string | null;
  readonly closed_reason: CommitmentClosedReason | null;
  readonly version: number;
}

export interface NewCommitmentEvent {
  readonly event_id: string;
  readonly tenant_id: string;
  readonly commitment_id: string;
  readonly memory_space_id: string;
  readonly from_state: CommitmentState | null;
  readonly to_state: CommitmentState;
  readonly event_type: CommitmentEventType;
  readonly actor_kind: CommitmentActorKind;
  readonly actor_person_id: string | null;
  readonly channel: CommitmentChannel;
  readonly reason_code: CommitmentReasonCode;
  readonly idempotency_key: string;
  readonly request_digest: string;
  readonly task_id: string | null;
  readonly session_id: string | null;
}

export class TitleContainsSecretError extends Error {
  constructor() {
    super("title_contains_secret");
    this.name = "TitleContainsSecretError";
  }
}

export class SecretShapedMetadataError extends Error {
  constructor() {
    super("secret_shaped_metadata");
    this.name = "SecretShapedMetadataError";
  }
}

/**
 * An unexpected database refusal, reduced to codes and identifiers: PostgreSQL puts the whole failing row (the title included) in the `detail` of a CHECK violation, so the driver error is never
 * passed on, not even as `cause`.
 */
export class CommitmentStorageError extends Error {
  constructor(
    readonly code: string,
    readonly constraint: string | null
  ) {
    super(`commitment_storage_error:${code}`);
    this.name = "CommitmentStorageError";
  }
}

/** Refuses the write on a finding and never echoes the value. */
function assertNoSecretShapedMetadata(values: readonly (string | null)[]): void {
  if (values.some((value) => value !== null && containsSecret(value))) throw new SecretShapedMetadataError();
}

const ITEM_COLUMNS = `commitment_id, tenant_id, memory_space_id, kind, owner_person_id, subject_kind, subject_id, title, due_at, state, priority, provenance, confidence, sensitivity,
  snoozed_until, closed_at, closed_reason, created_by_person_id, version, created_at, updated_at`;

export class CommitmentStore {
  private readonly guard: RetrievalGuard;

  constructor(
    private readonly pool: pg.Pool,
    options: { guard?: RetrievalGuard } = {}
  ) {
    this.guard = options.guard ?? RetrievalGuard.forPool(pool);
  }

  /** A transaction bound to the tenant and the authorized spaces; nothing in this class runs outside one. */
  transaction<T>(tenantId: string, spaces: readonly MemorySpace[], fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    return withMemoryTransaction(this.pool, tenantId, spaces, fn);
  }

  /** One commitment of this tenant in these spaces, or null (the same answer for unknown, other tenant and other space). `lock` takes the row lock that serializes commands. */
  async readItem(client: pg.PoolClient, tenantId: string, spaces: readonly MemorySpace[], commitmentId: string, lock: boolean): Promise<CommitmentRow | null> {
    const { rows } = await client.query<CommitmentRow>(
      `SELECT ${ITEM_COLUMNS} FROM commitment_items WHERE tenant_id = $1 AND commitment_id = $2 AND memory_space_id = ANY($3::text[])${lock ? " FOR UPDATE" : ""}`,
      [tenantId, commitmentId, [...spaces]]
    );
    return this.guard.admit(rows, { entry: "commitments:CommitmentStore.readItem", tenantId, spaces })[0] ?? null;
  }

  /** The answer this idempotency key already got in this tenant, if the caller may see it. */
  async readCommandKey(client: pg.PoolClient, tenantId: string, spaces: readonly MemorySpace[], idempotencyKey: string): Promise<CommitmentKeyRow | null> {
    const { rows } = await client.query<CommitmentKeyRow>(
      `SELECT tenant_id, memory_space_id, commitment_id, request_digest, outcome, state, version FROM commitment_command_keys WHERE tenant_id = $1 AND idempotency_key = $2 AND memory_space_id = ANY($3::text[])`,
      [tenantId, idempotencyKey, [...spaces]]
    );
    return this.guard.admit(rows, { entry: "commitments:CommitmentStore.readCommandKey", tenantId, spaces })[0] ?? null;
  }

  /** Remembers the answer of a successful command (`applied` or `already_done`), so the key can never do anything else afterwards. */
  async insertCommandKey(client: pg.PoolClient, key: NewCommandKey): Promise<void> {
    assertNoSecretShapedMetadata([key.actor_person_id, key.idempotency_key, key.task_id, key.session_id]);
    await client.query(
      `INSERT INTO commitment_command_keys
         (tenant_id, idempotency_key, commitment_id, memory_space_id, request_digest, outcome, state, version, actor_kind, actor_person_id, channel, task_id, session_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [
        key.tenant_id,
        key.idempotency_key,
        key.commitment_id,
        key.memory_space_id,
        key.request_digest,
        key.outcome,
        key.state,
        key.version,
        key.actor_kind,
        key.actor_person_id,
        key.channel,
        key.task_id,
        key.session_id
      ]
    );
  }

  /** Open commitments of this tenant in these spaces in one deterministic order: due (soonest first, undated last), priority, age, id. */
  async readOpenItems(client: pg.PoolClient, tenantId: string, spaces: readonly MemorySpace[], limit: number): Promise<CommitmentRow[]> {
    const { rows } = await client.query<CommitmentRow>(
      `SELECT ${ITEM_COLUMNS} FROM commitment_items
        WHERE tenant_id = $1 AND memory_space_id = ANY($2::text[]) AND state NOT IN ('completed', 'cancelled')
        ORDER BY due_at ASC NULLS LAST, CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END ASC, created_at ASC, commitment_id ASC
        LIMIT $3`,
      [tenantId, [...spaces], limit]
    );
    return this.guard.admit(rows, { entry: "commitments:CommitmentStore.readOpenItems", tenantId, spaces });
  }

  async insertItem(client: pg.PoolClient, input: NewCommitment): Promise<void> {
    if (scanForSecrets(input.title).findings.length > 0) throw new TitleContainsSecretError();
    assertNoSecretShapedMetadata([input.owner_person_id, input.created_by_person_id, input.subject_id, input.task_id, input.session_id]);
    await client.query(
      `INSERT INTO commitment_items
         (commitment_id, tenant_id, memory_space_id, kind, owner_person_id, subject_kind, subject_id, title, due_at, priority, provenance, confidence, sensitivity, created_by_person_id, task_id, session_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
      [
        input.commitment_id,
        input.tenant_id,
        input.memory_space_id,
        input.kind,
        input.owner_person_id,
        input.subject_kind,
        input.subject_id,
        input.title,
        input.due_at,
        input.priority,
        input.provenance,
        input.confidence,
        input.sensitivity,
        input.created_by_person_id,
        input.task_id,
        input.session_id
      ]
    );
  }

  /** The caller holds the row lock; the expected version is a backstop, not the concurrency control. */
  async updateItem(client: pg.PoolClient, tenantId: string, commitmentId: string, change: ItemChange): Promise<void> {
    const result = await client.query(
      `UPDATE commitment_items SET state = $3, due_at = $4, snoozed_until = $5, closed_reason = $6, version = $7 WHERE tenant_id = $1 AND commitment_id = $2 AND version = $7::int - 1`,
      [tenantId, commitmentId, change.state, change.due_at, change.snoozed_until, change.closed_reason, change.version]
    );
    if (result.rowCount !== 1) throw new Error("commitment_concurrent_update");
  }

  /** The database assigns `seq` and `occurred_at`, and refuses an event that does not describe the row or does not chain on the previous one. */
  async insertEvent(client: pg.PoolClient, event: NewCommitmentEvent): Promise<{ seq: number; occurred_at: Date }> {
    assertNoSecretShapedMetadata([event.actor_person_id, event.idempotency_key, event.task_id, event.session_id]);
    const { rows } = await client.query<{ seq: number; occurred_at: Date }>(
      `INSERT INTO commitment_events
         (event_id, tenant_id, commitment_id, memory_space_id, from_state, to_state, event_type, actor_kind, actor_person_id, channel, reason_code, idempotency_key, request_digest, task_id, session_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       RETURNING seq, occurred_at`,
      [
        event.event_id,
        event.tenant_id,
        event.commitment_id,
        event.memory_space_id,
        event.from_state,
        event.to_state,
        event.event_type,
        event.actor_kind,
        event.actor_person_id,
        event.channel,
        event.reason_code,
        event.idempotency_key,
        event.request_digest,
        event.task_id,
        event.session_id
      ]
    );
    const written = rows[0];
    if (written === undefined) throw new Error("commitment_event_not_written");
    return written;
  }
}
