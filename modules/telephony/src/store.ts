/**
 * WP-JX5a: persistens for telefonikjernen. ENESTE vei til å endre en sesjon er `transition` (og `createSession`): tilstanden og hendelsesraden skrives alltid sammen, og databasen (migrasjon 223) håndhever det.
 * Alt kjøres i en transaksjon med tenant og minneområder satt eksplisitt (`tx`); hver rad en LESING returnerer går gjennom retrieval-vakten (MC8b: forsvar i dybden bak RLS).
 */
import { withMemoryTransaction } from "@jarvis/memory";
import { containsSecret, RetrievalGuard } from "@jarvis/core";
import type { MemorySpace } from "@jarvis/contracts";
import type pg from "pg";
import {
  TELEPHONY_SPACES, isTerminalState, type ActorKind, type CallDirection, type CallEventType, type CallState, type EndReason, type EventChannel, type IdentityConfidence, type ResponseCode, type TelephonySpace
} from "./contract.ts";
import { TelephonyError } from "./errors.ts";
import { newCallId, newEventId, newNumberId } from "./ids.ts";
import { isAllowedTransition } from "./machine.ts";

export interface TelephonyActor {
  readonly person_id: string;
  readonly session_id: string;
  readonly task_id?: string;
}

export interface NumberRow {
  number_id: string;
  tenant_id: string;
  memory_space_id: TelephonySpace;
  e164: string;
  transfer_e164: string | null;
  max_active_inbound: number;
  status: "active" | "revoked";
  /** Personen som registrerte nummeret: hendelser fra leverandøren merkes med den (person/tenant på alt, regel 4). */
  created_by_person_id: string;
  created_at: Date;
  revoked_at: Date | null;
}

export interface MarketingEvidence {
  readonly checked_at: string;
  readonly reservation_register: "not_reserved";
  readonly prior_consent: true;
}

export interface SessionRow {
  call_id: string;
  tenant_id: string;
  memory_space_id: TelephonySpace;
  direction: CallDirection;
  state: CallState;
  version: number;
  number_id: string;
  provider: string | null;
  provider_call_id: string | null;
  idempotency_key: string;
  request_digest: string | null;
  remote_hash: string | null;
  remote_hint: string | null;
  remote_e164: string | null;
  script: string | null;
  purpose: string | null;
  purpose_basis: string | null;
  purpose_basis_note: string | null;
  content_sha256: string | null;
  marketing_check: MarketingEvidence | null;
  identity_id: string | null;
  identity_confidence: IdentityConfidence;
  emergency: boolean;
  automation_stopped: boolean;
  comms_log_id: string | null;
  end_reason: EndReason | null;
  expires_at: Date | null;
  callback_of: string | null;
  actor_person_id: string;
  task_id: string | null;
  session_id: string;
  source: "tool" | "webhook" | "sweep";
  created_at: Date;
  updated_at: Date;
  closed_at: Date | null;
  retention_until: Date | null;
}

export interface EventRow {
  event_id: string;
  tenant_id: string;
  call_id: string;
  memory_space_id: TelephonySpace;
  seq: number;
  from_state: CallState | null;
  to_state: CallState;
  event_type: CallEventType;
  reason_code: string;
  actor_kind: ActorKind;
  channel: EventChannel;
  identity_id: string | null;
  identity_confidence: IdentityConfidence | null;
  occurred_at: Date;
}

/** Merket på den SISTE hendelsen i en leverandør-leveranse (gjenspilling = samme svar, ingen ny virkning). */
export interface Delivery {
  readonly provider: string;
  readonly provider_event_id: string;
  readonly response_code: ResponseCode;
  readonly payload_hmac: string;
}

export interface EventContext {
  readonly actor_kind: ActorKind;
  readonly channel: EventChannel;
  readonly actor: TelephonyActor;
}

export interface NewSession {
  readonly tenant_id: string;
  readonly space: TelephonySpace;
  readonly direction: CallDirection;
  readonly number_id: string;
  readonly idempotency_key: string;
  readonly request_digest?: string;
  readonly remote_hash?: string | null;
  readonly remote_hint?: string | null;
  readonly remote_e164?: string | null;
  readonly script?: string;
  readonly purpose?: string;
  readonly purpose_basis?: string;
  readonly purpose_basis_note?: string;
  readonly content_sha256?: string;
  readonly marketing_check?: MarketingEvidence;
  readonly identity_id?: string | null;
  readonly identity_confidence?: IdentityConfidence;
  readonly provider?: string;
  readonly provider_call_id?: string;
  readonly expires_at?: Date;
  readonly callback_of?: string;
}

export interface SessionPatch {
  readonly provider?: string;
  readonly provider_call_id?: string;
  readonly identity_id?: string | null;
  readonly identity_confidence?: IdentityConfidence;
  readonly emergency?: true;
  readonly automation_stopped?: true;
  readonly comms_log_id?: string;
  readonly end_reason?: EndReason;
  readonly expires_at?: Date | null;
}

export interface TransitionInput {
  readonly to: CallState;
  readonly event: CallEventType;
  readonly reason: string;
  readonly context: EventContext;
  readonly patch?: SessionPatch;
  readonly delivery?: Delivery;
}

export interface TelephonyStoreOptions {
  readonly retentionDays: number;
  readonly clock?: () => Date;
  readonly guard?: RetrievalGuard;
}

export type Client = pg.PoolClient;

const NUMBER_COLUMNS = "number_id, tenant_id, memory_space_id, e164, transfer_e164, max_active_inbound, status, created_by_person_id, created_at, revoked_at";
const SESSION_COLUMNS = "call_id, tenant_id, memory_space_id, direction, state, version, number_id, provider, provider_call_id, idempotency_key, request_digest, remote_hash, remote_hint, remote_e164, script, purpose, purpose_basis, purpose_basis_note, content_sha256, marketing_check, identity_id, identity_confidence, emergency, automation_stopped, comms_log_id, end_reason, expires_at, callback_of, actor_person_id, task_id, session_id, source, created_at, updated_at, closed_at, retention_until";
const EVENT_COLUMNS = "event_id, tenant_id, call_id, memory_space_id, seq, from_state, to_state, event_type, reason_code, actor_kind, channel, identity_id, identity_confidence, occurred_at";

/** Sesjoner som ennå ikke er avsluttet teller mot kapasitet og kø. */
const ACTIVE_INBOUND = ["ringing", "active"];

/**
 * Forsvar i dybden for ALLE skrivere: fritekst (manus, grunnlagsnotat) og kontekst-id-er kalleren velger lagres aldri når de ser ut som en hemmelighet. Køen avviser allerede manus og notat i policyen; feilen har lukket kode (aldri teksten).
 */
function assertNoSecrets(values: readonly (string | null | undefined)[]): void {
  if (values.some((value) => typeof value === "string" && containsSecret(value))) throw new TelephonyError("telephony_content_contains_secret");
}

export class TelephonyStore {
  private readonly guard: RetrievalGuard;
  private readonly clock: () => Date;
  readonly retentionDays: number;

  constructor(private readonly pool: pg.Pool, options: TelephonyStoreOptions) {
    this.guard = options.guard ?? RetrievalGuard.forPool(pool);
    this.clock = options.clock ?? (() => new Date());
    this.retentionDays = options.retentionDays;
  }

  now(): Date {
    return this.clock();
  }

  /** Én transaksjon med tenant og rom satt eksplisitt. `read committed`: advisory-låsene ser det som er committet før de tas. */
  tx<T>(tenantId: string, spaces: readonly TelephonySpace[], fn: (client: Client) => Promise<T>): Promise<T> {
    return withMemoryTransaction(this.pool, tenantId, spaces as readonly MemorySpace[], fn, { isolation: "read committed" });
  }

  txAllSpaces<T>(tenantId: string, fn: (client: Client) => Promise<T>): Promise<T> {
    return this.tx(tenantId, TELEPHONY_SPACES, fn);
  }

  /** Transaksjonslokal advisory-lås (tenant + tema): serialiserer kapasitets- og køtellinger og leveranser for samme anrop. */
  async lock(client: Client, tenantId: string, topic: string): Promise<void> {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 223))", [`telephony:${tenantId}:${topic}`]);
  }

  /**
   * JA/NEI-lesing på tvers av eierens tenants i SAMME transaksjon (samme låser og rom): tenant-GUC-en byttes pr. tenant og settes tilbake etterpå, så RLS-grensen holder for hver lesing. Kun for egne-nummer- og
   * sløyfekontrollene: proben svarer bare ja/nei, rader forlater aldri den.
   */
  async anyOwnerTenant(client: Client, current: string, owners: readonly string[], probe: (tenantId: string) => Promise<boolean>): Promise<boolean> {
    let found = false;
    for (const tenantId of new Set([current, ...owners])) {
      await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [tenantId]);
      found = await probe(tenantId);
      if (found) break;
    }
    await client.query("SELECT set_config('jarvis.tenant_id', $1, true)", [current]);
    return found;
  }

  // ---------------------------------------------------------------- numre

  async insertNumber(client: Client, input: { tenant_id: string; space: TelephonySpace; e164: string; transfer_e164: string | null; max_active_inbound: number; actor: TelephonyActor }): Promise<NumberRow> {
    assertNoSecrets([input.actor.person_id, input.actor.task_id, input.actor.session_id]);
    try {
      const res = await client.query(
        `INSERT INTO telephony_numbers (number_id, tenant_id, memory_space_id, e164, transfer_e164, max_active_inbound, created_by_person_id, task_id, session_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${NUMBER_COLUMNS}`,
        [newNumberId(), input.tenant_id, input.space, input.e164, input.transfer_e164, input.max_active_inbound, input.actor.person_id, input.actor.task_id ?? null, input.actor.session_id]
      );
      return res.rows[0] as NumberRow;
    } catch (err) {
      // Aldri leverandørens/databasens detaljtekst videre (den kan sitere nummeret).
      if ((err as { code?: string }).code === "23505") throw new TelephonyError("telephony_number_in_use");
      throw err;
    }
  }

  async findActiveNumberByE164(client: Client, tenantId: string, e164: string, spaces: readonly TelephonySpace[]): Promise<NumberRow | null> {
    const res = await client.query(`SELECT ${NUMBER_COLUMNS} FROM telephony_numbers WHERE tenant_id = $1 AND e164 = $2 AND status = 'active'`, [tenantId, e164]);
    return this.guard.admit(res.rows as NumberRow[], { entry: "telephony:TelephonyStore.findActiveNumberByE164", tenantId, spaces })[0] ?? null;
  }

  async readNumber(client: Client, tenantId: string, numberId: string, spaces: readonly TelephonySpace[]): Promise<NumberRow | null> {
    const res = await client.query(`SELECT ${NUMBER_COLUMNS} FROM telephony_numbers WHERE tenant_id = $1 AND number_id = $2 FOR SHARE`, [tenantId, numberId]);
    return this.guard.admit(res.rows as NumberRow[], { entry: "telephony:TelephonyStore.readNumber", tenantId, spaces })[0] ?? null;
  }

  async listNumbers(client: Client, tenantId: string, spaces: readonly TelephonySpace[], limit: number): Promise<NumberRow[]> {
    const res = await client.query(`SELECT ${NUMBER_COLUMNS} FROM telephony_numbers WHERE tenant_id = $1 ORDER BY created_at DESC, number_id LIMIT $2`, [tenantId, limit]);
    return this.guard.admit(res.rows as NumberRow[], { entry: "telephony:TelephonyStore.listNumbers", tenantId, spaces });
  }

  async isOwnNumber(client: Client, tenantId: string, e164: string): Promise<boolean> {
    const res = await client.query("SELECT 1 FROM telephony_numbers WHERE tenant_id = $1 AND e164 = $2 AND status = 'active' LIMIT 1", [tenantId, e164]);
    return (res.rowCount ?? 0) > 0;
  }

  /** Er nummeret overføringsmål for et aktivt tjenestenummer (ville gitt en overføringssløyfe om det ble tjenestenummer)? */
  async isTransferTarget(client: Client, tenantId: string, e164: string): Promise<boolean> {
    const res = await client.query("SELECT 1 FROM telephony_numbers WHERE tenant_id = $1 AND transfer_e164 = $2 AND status = 'active' LIMIT 1", [tenantId, e164]);
    return (res.rowCount ?? 0) > 0;
  }

  async updateNumber(client: Client, tenantId: string, numberId: string, patch: { transfer_e164: string | null; max_active_inbound: number }): Promise<NumberRow> {
    const res = await client.query(
      `UPDATE telephony_numbers SET transfer_e164 = $3, max_active_inbound = $4 WHERE tenant_id = $1 AND number_id = $2 RETURNING ${NUMBER_COLUMNS}`,
      [tenantId, numberId, patch.transfer_e164, patch.max_active_inbound]
    );
    if (res.rowCount !== 1) throw new TelephonyError("telephony_number_not_found");
    return res.rows[0] as NumberRow;
  }

  async revokeNumber(client: Client, tenantId: string, numberId: string): Promise<NumberRow> {
    const res = await client.query(`UPDATE telephony_numbers SET status = 'revoked' WHERE tenant_id = $1 AND number_id = $2 AND status = 'active' RETURNING ${NUMBER_COLUMNS}`, [tenantId, numberId]);
    if (res.rowCount !== 1) throw new TelephonyError("telephony_number_not_found");
    return res.rows[0] as NumberRow;
  }

  // ---------------------------------------------------------------- sesjoner

  async readSession(client: Client, tenantId: string, callId: string, spaces: readonly TelephonySpace[]): Promise<SessionRow | null> {
    const res = await client.query(`SELECT ${SESSION_COLUMNS} FROM telephony_call_sessions WHERE tenant_id = $1 AND call_id = $2`, [tenantId, callId]);
    return this.guard.admit(res.rows as SessionRow[], { entry: "telephony:TelephonyStore.readSession", tenantId, spaces })[0] ?? null;
  }

  /** Med radlås: brukes før enhver endring. */
  async lockSession(client: Client, tenantId: string, callId: string, spaces: readonly TelephonySpace[]): Promise<SessionRow | null> {
    const res = await client.query(`SELECT ${SESSION_COLUMNS} FROM telephony_call_sessions WHERE tenant_id = $1 AND call_id = $2 FOR UPDATE`, [tenantId, callId]);
    return this.guard.admit(res.rows as SessionRow[], { entry: "telephony:TelephonyStore.lockSession", tenantId, spaces })[0] ?? null;
  }

  async findByProviderCall(client: Client, tenantId: string, provider: string, providerCallId: string, spaces: readonly TelephonySpace[]): Promise<SessionRow | null> {
    const res = await client.query(`SELECT ${SESSION_COLUMNS} FROM telephony_call_sessions WHERE tenant_id = $1 AND provider = $2 AND provider_call_id = $3 FOR UPDATE`, [tenantId, provider, providerCallId]);
    return this.guard.admit(res.rows as SessionRow[], { entry: "telephony:TelephonyStore.findByProviderCall", tenantId, spaces })[0] ?? null;
  }

  async findByIdempotencyKey(client: Client, tenantId: string, key: string, spaces: readonly TelephonySpace[]): Promise<SessionRow | null> {
    const res = await client.query(`SELECT ${SESSION_COLUMNS} FROM telephony_call_sessions WHERE tenant_id = $1 AND idempotency_key = $2`, [tenantId, key]);
    return this.guard.admit(res.rows as SessionRow[], { entry: "telephony:TelephonyStore.findByIdempotencyKey", tenantId, spaces })[0] ?? null;
  }

  async listSessions(client: Client, tenantId: string, spaces: readonly TelephonySpace[], filter: { direction?: CallDirection; state?: CallState; limit: number }): Promise<SessionRow[]> {
    const res = await client.query(
      `SELECT ${SESSION_COLUMNS} FROM telephony_call_sessions
        WHERE tenant_id = $1 AND ($2::text IS NULL OR direction = $2) AND ($3::text IS NULL OR state = $3)
        ORDER BY created_at DESC, call_id LIMIT $4`,
      [tenantId, filter.direction ?? null, filter.state ?? null, filter.limit]
    );
    return this.guard.admit(res.rows as SessionRow[], { entry: "telephony:TelephonyStore.listSessions", tenantId, spaces });
  }

  async readEvents(client: Client, tenantId: string, callId: string, spaces: readonly TelephonySpace[]): Promise<EventRow[]> {
    const res = await client.query(`SELECT ${EVENT_COLUMNS} FROM telephony_call_session_events WHERE tenant_id = $1 AND call_id = $2 ORDER BY seq`, [tenantId, callId]);
    return this.guard.admit(res.rows as EventRow[], { entry: "telephony:TelephonyStore.readEvents", tenantId, spaces });
  }

  async findDelivery(client: Client, tenantId: string, provider: string, providerEventId: string): Promise<{ call_id: string; response_code: ResponseCode; payload_hmac: string } | null> {
    const res = await client.query(
      "SELECT call_id, response_code, payload_hmac FROM telephony_call_session_events WHERE tenant_id = $1 AND provider = $2 AND provider_event_id = $3",
      [tenantId, provider, providerEventId]
    );
    return (res.rows[0] as { call_id: string; response_code: ResponseCode; payload_hmac: string } | undefined) ?? null;
  }

  async countActiveInbound(client: Client, tenantId: string, numberId: string): Promise<number> {
    const res = await client.query("SELECT count(*)::int AS n FROM telephony_call_sessions WHERE tenant_id = $1 AND number_id = $2 AND direction = 'inbound' AND state = ANY($3::text[])", [tenantId, numberId, ACTIVE_INBOUND]);
    return (res.rows[0] as { n: number }).n;
  }

  async countQueued(client: Client, tenantId: string): Promise<number> {
    const res = await client.query("SELECT count(*)::int AS n FROM telephony_call_sessions WHERE tenant_id = $1 AND direction = 'outbound' AND state = 'queued'", [tenantId]);
    return (res.rows[0] as { n: number }).n;
  }

  async hasOpenOutbound(client: Client, tenantId: string, remoteHash: string): Promise<boolean> {
    const res = await client.query(
      "SELECT 1 FROM telephony_call_sessions WHERE tenant_id = $1 AND remote_hash = $2 AND direction = 'outbound' AND state IN ('queued','dialing','ringing','active','unknown') LIMIT 1",
      [tenantId, remoteHash]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async createSession(client: Client, input: NewSession, event: { event_type: "enqueued" | "received"; reason: string; context: EventContext }): Promise<SessionRow> {
    const state: CallState = input.direction === "outbound" ? "queued" : "ringing";
    if (!isAllowedTransition(input.direction, null, event.event_type, state)) throw new TelephonyError("telephony_transition_not_allowed");
    assertNoSecrets([input.script, input.purpose_basis_note, event.context.actor.person_id, event.context.actor.task_id, event.context.actor.session_id]);
    const callId = newCallId();
    const res = await client.query(
      `INSERT INTO telephony_call_sessions (call_id, tenant_id, memory_space_id, direction, state, number_id, provider, provider_call_id, idempotency_key, request_digest, remote_hash, remote_hint, remote_e164,
                                            script, purpose, purpose_basis, content_sha256, marketing_check, identity_id, identity_confidence, expires_at, callback_of, actor_person_id, task_id, session_id, source, purpose_basis_note)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27) RETURNING ${SESSION_COLUMNS}`,
      [
        callId, input.tenant_id, input.space, input.direction, state, input.number_id, input.provider ?? null, input.provider_call_id ?? null, input.idempotency_key, input.request_digest ?? null,
        input.remote_hash ?? null, input.remote_hint ?? null, input.remote_e164 ?? null, input.script ?? null, input.purpose ?? null, input.purpose_basis ?? null, input.content_sha256 ?? null,
        input.marketing_check === undefined ? null : JSON.stringify(input.marketing_check), input.identity_id ?? null, input.identity_confidence ?? "unknown", input.expires_at ?? null, input.callback_of ?? null,
        event.context.actor.person_id, event.context.actor.task_id ?? null, event.context.actor.session_id, event.context.channel, input.purpose_basis_note ?? null
      ]
    );
    const row = res.rows[0] as SessionRow;
    await this.insertEvent(client, row, null, { to: state, event: event.event_type, reason: event.reason, context: event.context, ...(input.identity_id !== undefined ? { patch: { identity_id: input.identity_id, identity_confidence: input.identity_confidence ?? "unknown" } } : {}) });
    return row;
  }

  /**
   * Den ene veien til en endring. Terminale mål nullstiller nummer og manus, krever en slutt-årsak og setter oppbevaringsfristen. Versjonskontrollen gjør at to samtidige endringer aldri begge lykkes.
   */
  async transition(client: Client, current: SessionRow, input: TransitionInput): Promise<SessionRow> {
    if (!isAllowedTransition(current.direction, current.state, input.event, input.to)) throw new TelephonyError("telephony_transition_not_allowed");
    const patch = input.patch ?? {};
    const terminalNow = isTerminalState(input.to) && !isTerminalState(current.state);
    if (terminalNow && patch.end_reason === undefined) throw new TelephonyError("telephony_end_reason_required");
    const sets: string[] = ["state = $4", "version = version + 1"];
    const values: unknown[] = [current.tenant_id, current.call_id, current.version, input.to];
    const set = (column: string, value: unknown): void => {
      values.push(value);
      sets.push(`${column} = $${values.length}`);
    };
    if (patch.provider !== undefined) set("provider", patch.provider);
    if (patch.provider_call_id !== undefined) set("provider_call_id", patch.provider_call_id);
    if (patch.identity_id !== undefined) set("identity_id", patch.identity_id);
    if (patch.identity_confidence !== undefined) set("identity_confidence", patch.identity_confidence);
    if (patch.emergency === true) set("emergency", true);
    if (patch.automation_stopped === true || patch.emergency === true) set("automation_stopped", true);
    if (patch.comms_log_id !== undefined) set("comms_log_id", patch.comms_log_id);
    if (patch.end_reason !== undefined) set("end_reason", patch.end_reason);
    if (patch.expires_at !== undefined) set("expires_at", patch.expires_at);
    if (terminalNow) {
      sets.push("remote_e164 = NULL", "script = NULL");
      set("retention_until", new Date(this.clock().getTime() + this.retentionDays * 86_400_000));
    }
    const res = await client.query(`UPDATE telephony_call_sessions SET ${sets.join(", ")} WHERE tenant_id = $1 AND call_id = $2 AND version = $3 RETURNING ${SESSION_COLUMNS}`, values);
    if (res.rowCount !== 1) throw new TelephonyError("telephony_concurrent_change");
    const row = res.rows[0] as SessionRow;
    await this.insertEvent(client, row, current.state, input);
    return row;
  }

  private async insertEvent(client: Client, row: SessionRow, from: CallState | null, input: TransitionInput): Promise<void> {
    const { context, delivery, patch } = input;
    assertNoSecrets([context.actor.person_id, context.actor.task_id, context.actor.session_id]);
    await client.query(
      `INSERT INTO telephony_call_session_events (event_id, tenant_id, call_id, memory_space_id, direction, from_state, to_state, event_type, reason_code, actor_kind, actor_person_id, channel, provider,
                                                  provider_event_id, response_code, payload_hmac, identity_id, identity_confidence, task_id, session_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
      [
        newEventId(), row.tenant_id, row.call_id, row.memory_space_id, row.direction, from, input.to, input.event, input.reason, context.actor_kind, context.actor.person_id, context.channel,
        delivery?.provider ?? row.provider, delivery?.provider_event_id ?? null, delivery?.response_code ?? null, delivery?.payload_hmac ?? null,
        patch?.identity_id ?? null, patch?.identity_confidence ?? null, context.actor.task_id ?? null, context.actor.session_id
      ]
    );
  }

  // ---------------------------------------------------------------- vedlikehold

  async listDue(client: Client, tenantId: string, cutoffs: { now: Date; staleDialing: Date; staleLive: Date; staleUnknown: Date }, limit: number): Promise<SessionRow[]> {
    const res = await client.query(
      `SELECT ${SESSION_COLUMNS} FROM telephony_call_sessions
        WHERE tenant_id = $1 AND (
              (state IN ('queued', 'callback_pending') AND expires_at <= $2)
           OR (state = 'dialing' AND updated_at <= $3)
           OR (state IN ('ringing', 'active', 'overflow', 'transfer_pending') AND updated_at <= $4)
           OR (state = 'unknown' AND updated_at <= $5))
        ORDER BY updated_at, call_id LIMIT $6 FOR UPDATE SKIP LOCKED`,
      [tenantId, cutoffs.now, cutoffs.staleDialing, cutoffs.staleLive, cutoffs.staleUnknown, limit]
    );
    return res.rows as SessionRow[];
  }

  /** Oppbevaringsrydding: sletter UTLØPTE, avsluttede sesjoner med hendelser. Databasen nekter alt annet (retention-GUC gjelder kun utløpte sesjoner). */
  async purgeExpired(client: Client, tenantId: string, limit: number): Promise<number> {
    await client.query("SELECT set_config('jarvis.telephony_retention', 'true', true)");
    const due = await client.query("SELECT call_id FROM telephony_call_sessions WHERE tenant_id = $1 AND retention_until <= clock_timestamp() ORDER BY retention_until LIMIT $2 FOR UPDATE SKIP LOCKED", [tenantId, limit]);
    const ids = (due.rows as { call_id: string }[]).map((r) => r.call_id);
    if (ids.length === 0) return 0;
    await client.query("DELETE FROM telephony_call_session_events WHERE tenant_id = $1 AND call_id = ANY($2::text[])", [tenantId, ids]);
    const deleted = await client.query("DELETE FROM telephony_call_sessions WHERE tenant_id = $1 AND call_id = ANY($2::text[])", [tenantId, ids]);
    return deleted.rowCount ?? 0;
  }
}
