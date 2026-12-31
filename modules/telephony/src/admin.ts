import type { MemorySpace } from "@jarvis/contracts";
import { normalizeRecipient } from "@jarvis/comms";
import type { ConversationGraphService } from "@jarvis/conversation-graph";
import { TELEPHONY_SPACES, type CallDirection, type CallEventView, type CallSessionView, type CallState, type TelephonyNumberView } from "./contract.ts";
import { ownerEvent, type TelephonyContext } from "./context.ts";
import { TelephonyError } from "./errors.ts";
import type { ConfigureNumberInput } from "./params.ts";
import type { Client, NumberRow, SessionRow, TelephonyStore } from "./store.ts";
import { eventView, numberView, sessionView } from "./views.ts";

/**
 * WP-JX5a: eierens administrasjon og oversikt (tjenestenumre, lesing, avbryte, avklare, rette innringerens identitet). Virker også uten utgående samtaler (kun innkommende). Ingenting her ringer noen.
 */
const DEFAULT_LIMIT = 50;
/** Konservativ standard: én samtidig innkommende samtale per nummer (resten går til menneske eller tilbakeringing). */
const DEFAULT_CAPACITY = 1;

function phone(raw: string): string {
  const normalized = normalizeRecipient("phone", raw);
  if (!normalized.ok) throw new TelephonyError("telephony_number_invalid");
  return normalized.value;
}

export class AdminService {
  /** `ownerTenants`: ALLE eierens tenants. Egne numre og overføringsmål gjelder på tvers av dem (en sløyfe stopper ikke ved en tenantgrense). */
  constructor(private readonly store: TelephonyStore, private readonly graph: Pick<ConversationGraphService, "readIdentity">, private readonly ownerTenants: readonly string[]) {}

  async configureNumber(ctx: TelephonyContext, input: ConfigureNumberInput): Promise<TelephonyNumberView> {
    const e164 = input.e164 === undefined ? undefined : phone(input.e164);
    const transfer = input.transfer_e164 === undefined || input.transfer_e164 === null ? input.transfer_e164 : phone(input.transfer_e164);
    // Ingen overføringssløyfe: målet er aldri et av eierens tjenestenumre, og et tjenestenummer er aldri et overføringsmål (alle eier-tenants og alle rom). Kontrollene og skrivingen skjer i ÉN transaksjon under
    // nummerlåsen til HVER eier-tenant (tatt i fast rekkefølge), så to samtidige registreringer ikke begge kan bestå kontrollen. Raden som endres eller opprettes ligger alltid i `ctx.tenantId` og `ctx.space`.
    return this.store.txAllSpaces(ctx.tenantId, async (client) => {
      for (const tenantId of [...new Set([ctx.tenantId, ...this.ownerTenants])].sort()) await this.store.lock(client, tenantId, "numbers");
      const anywhere = (probe: (tenantId: string) => Promise<boolean>): Promise<boolean> => this.store.anyOwnerTenant(client, ctx.tenantId, this.ownerTenants, probe);
      if (typeof transfer === "string" && (await anywhere((tenantId) => this.store.isOwnNumber(client, tenantId, transfer)))) throw new TelephonyError("telephony_transfer_is_own_number");
      if (e164 !== undefined && (await anywhere((tenantId) => this.store.isTransferTarget(client, tenantId, e164)))) throw new TelephonyError("telephony_number_is_transfer_target");
      let existing: NumberRow | null;
      if (input.number_id !== undefined) {
        existing = await this.store.readNumber(client, ctx.tenantId, input.number_id, TELEPHONY_SPACES);
        if (existing === null || existing.memory_space_id !== ctx.space || existing.status !== "active") throw new TelephonyError("telephony_number_not_found");
        if (e164 !== undefined && e164 !== existing.e164) throw new TelephonyError("telephony_number_is_immutable");
      } else {
        if (e164 === undefined) throw new TelephonyError("telephony_number_required");
        existing = await this.store.findActiveNumberByE164(client, ctx.tenantId, e164, TELEPHONY_SPACES);
        if (existing !== null && existing.memory_space_id !== ctx.space) throw new TelephonyError("telephony_number_in_use");
      }
      const next = {
        transfer_e164: transfer === undefined ? (existing?.transfer_e164 ?? null) : transfer,
        max_active_inbound: input.max_active_inbound ?? existing?.max_active_inbound ?? DEFAULT_CAPACITY
      };
      if (next.transfer_e164 !== null && next.transfer_e164 === (existing?.e164 ?? e164)) throw new TelephonyError("telephony_transfer_is_own_number");
      if (existing === null) return numberView(await this.store.insertNumber(client, { tenant_id: ctx.tenantId, space: ctx.space, e164: e164 as string, ...next, actor: ctx.actor }));
      return numberView(await this.store.updateNumber(client, ctx.tenantId, existing.number_id, next));
    });
  }

  /** Eierens stopp er idempotent: et allerede tilbakekalt nummer (egen tenant og rom) er i ønsket tilstand. Låsen er den samme som innkommende opptak tar på nummeret. */
  async revokeNumber(ctx: TelephonyContext, numberId: string): Promise<TelephonyNumberView> {
    return this.store.tx(ctx.tenantId, [ctx.space], async (client) => {
      await this.store.lock(client, ctx.tenantId, `number:${numberId}`);
      const current = await this.store.readNumber(client, ctx.tenantId, numberId, [ctx.space]);
      if (current?.status === "revoked") return numberView(current);
      return numberView(await this.store.revokeNumber(client, ctx.tenantId, numberId));
    });
  }

  async listNumbers(ctx: TelephonyContext, limit = DEFAULT_LIMIT): Promise<TelephonyNumberView[]> {
    return this.store.tx(ctx.tenantId, [ctx.space], async (client) => (await this.store.listNumbers(client, ctx.tenantId, [ctx.space], limit)).map(numberView));
  }

  async listCalls(ctx: TelephonyContext, filter: { direction?: CallDirection; state?: CallState; limit?: number }): Promise<CallSessionView[]> {
    return this.store.tx(ctx.tenantId, [ctx.space], async (client) => (await this.store.listSessions(client, ctx.tenantId, [ctx.space], { ...filter, limit: filter.limit ?? DEFAULT_LIMIT })).map(sessionView));
  }

  /** Én samtale med historikk. Det hele nummeret vises KUN når en tilbakeringing venter (eieren må kunne ringe tilbake). */
  async getCall(ctx: TelephonyContext, callId: string): Promise<{ call: CallSessionView; events: CallEventView[]; remote_number?: string }> {
    return this.store.tx(ctx.tenantId, [ctx.space], async (client) => {
      const row = await this.store.readSession(client, ctx.tenantId, callId, [ctx.space]);
      if (row === null) throw new TelephonyError("telephony_call_not_found");
      const events = (await this.store.readEvents(client, ctx.tenantId, callId, [ctx.space])).map(eventView);
      return { call: sessionView(row), events, ...(row.state === "callback_pending" && row.remote_e164 !== null ? { remote_number: row.remote_e164 } : {}) };
    });
  }

  private change(ctx: TelephonyContext, callId: string, apply: (row: SessionRow, client: Client) => Promise<SessionRow>): Promise<CallSessionView> {
    return this.store.tx(ctx.tenantId, [ctx.space], async (client) => {
      const row = await this.store.lockSession(client, ctx.tenantId, callId, [ctx.space]);
      if (row === null) throw new TelephonyError("telephony_call_not_found");
      return sessionView(await apply(row, client));
    });
  }

  /** Avbryt et køet anrop eller en ventende tilbakeringing. Gjentatt avbrytelse er uten virkning. Et anrop som allerede er i gang kan ikke avbrytes her. */
  async cancel(ctx: TelephonyContext, callId: string): Promise<CallSessionView> {
    return this.change(ctx, callId, async (row, client) => {
      if (row.state === "canceled") return row;
      if (row.state !== "queued" && row.state !== "callback_pending") throw new TelephonyError("telephony_call_not_cancelable");
      return this.store.transition(client, row, { to: "canceled", event: "canceled", reason: "owner_canceled", context: ownerEvent(ctx), patch: { end_reason: "canceled_by_owner" } });
    });
  }

  /** Eieren avklarer et `unknown` anrop (fullført/feilet) eller en utført tilbakeringing. */
  async close(ctx: TelephonyContext, callId: string, outcome: "completed" | "failed"): Promise<CallSessionView> {
    return this.change(ctx, callId, async (row, client) => {
      if (row.state === "unknown") return this.store.transition(client, row, { to: outcome, event: "owner_closed", reason: "owner_closed", context: ownerEvent(ctx), patch: { end_reason: "owner_closed" } });
      if (row.state === "callback_pending" && outcome === "completed") return this.store.transition(client, row, { to: "completed", event: "callback_resolved", reason: "callback_resolved", context: ownerEvent(ctx), patch: { end_reason: "callback_resolved" } });
      if (row.state === outcome && (row.end_reason === "owner_closed" || row.end_reason === "callback_resolved")) return row;
      throw new TelephonyError("telephony_call_not_closable");
    });
  }

  /** Eierens retting av hvem innringeren var (eller «ingen»). Endrer kun hintet; ingen tilgang følger av det. */
  async correctCallerMatch(ctx: TelephonyContext, callId: string, identityId: string | null): Promise<CallSessionView> {
    if (identityId !== null && (await this.graph.readIdentity(ctx.tenantId, ctx.space as MemorySpace, identityId)) === null) throw new TelephonyError("telephony_identity_not_found");
    return this.change(ctx, callId, async (row, client) => {
      if (row.direction !== "inbound") throw new TelephonyError("telephony_call_not_inbound");
      if (row.identity_id === identityId && row.identity_confidence === "owner_corrected") return row;
      return this.store.transition(client, row, { to: row.state, event: "caller_match_corrected", reason: "owner_correction", context: ownerEvent(ctx), patch: { identity_id: identityId, identity_confidence: "owner_corrected" } });
    });
  }
}
