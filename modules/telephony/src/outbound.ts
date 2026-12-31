import { createHash } from "node:crypto";
import type { JsonValue, MemorySpace } from "@jarvis/contracts";
import {
  DEFAULT_MARKETING_PORT, OutboundFunnel, PROVIDER_CREDENTIAL_REFS, ProviderRejectedError, normalizeRecipient, parseCallParams, recipientHash, recipientHint,
  type AdapterMap, type ChannelAdapter, type CommsConfig, type CommsProvider, type CommsStore, type ContentHasher, type ExecResult, type FunnelContext, type MarketingBasisPort, type ParsedOutbound
} from "@jarvis/comms";
import type { ConversationGraphService } from "@jarvis/conversation-graph";
import { PolicyDeniedError, afterAcceptedMutation, isProvenPreSendTransportError } from "@jarvis/tool-gateway";
import { TelephonyRejectedError, type TelephonyAdapter } from "./adapter.ts";
import { TELEPHONY_SPACES, type CallSessionView } from "./contract.ts";
import { ownerEvent, type TelephonyContext } from "./context.ts";
import type { BrakeCheck } from "./inbound.ts";
import type { EnqueueCallInput } from "./params.ts";
import type { Client, EventContext, MarketingEvidence, NumberRow, SessionRow, TelephonyStore } from "./store.ts";
import { sessionView } from "./views.ts";

/**
 * WP-JX5a L5: den utgående køen. Alt kontrolleres deterministisk FØR noe legges i kø og IGJEN før utsending, med `comms` sine regler gjennom dens offentlige flate (`OutboundFunnel`: mottaker, avmelding, formål, grunnlag,
 * AI-opplysning først, ringevindu, ratetak, hemmelighetsskann, journal). Jarvis eier kø og tilstand; leverandøren får kun «ring dette nummeret med dette manuset».
 *
 * Utsendelse er to faser: `queued -> dialing` committes FØR leverandøren kalles, og ETT kall ringer høyst én gang. Et uavklart utfall blir `unknown` og ringes ALDRI automatisk på nytt. Kun et utfall der det er BEVIST at
 * ingen samtale ble startet (avslag i policyen, brems, feil før sending) legger samtalen tilbake i køen.
 */
export const MARKETING_EVIDENCE_MAX_AGE_MS = 24 * 3_600_000;
export const QUEUE_TTL_MS = 72 * 3_600_000;
export const MAX_QUEUED_CALLS = 50;
/** Avslag som kun handler om klokken: en kø er nettopp for å ringe senere, så de stopper aldri innleggelsen (men alltid utsendelsen). */
const TIME_BOUND_CODES: ReadonlySet<string> = new Set(["outside_call_window", "call_closed_sunday_or_holiday"]);

/** Journalens forespørsels-id for ETT utsendelsesforsøk (kravets versjon skiller forsøkene, så et bevislig usendt forsøk kan gjøres på nytt). */
export const dialRequestId = (callId: string, claimVersion: number): string => `tel-${callId}-${claimVersion}`;

export type DialAttempt = Awaited<ReturnType<CommsStore["findAttempt"]>>;

/**
 * Avgjør et anrop som står i `dialing` ut fra journalen (ETT sted, brukt både etter en feil og av gjenopprettingen). `live` = vi vet at DENNE prosessen nettopp mislyktes: et bevislig usendt forsøk går tilbake til køen.
 * Gjenoppretting etter krasj legger aldri tilbake i køen (aldri automatisk nytt anrop).
 */
export async function settleDialing(
  store: TelephonyStore, client: Client, session: SessionRow, attempt: DialAttempt,
  options: { readonly provider: string | null; readonly context: EventContext; readonly mode: "live" | "recovery"; readonly rejected?: boolean }
): Promise<void> {
  const { context, mode } = options;
  if (attempt !== null && attempt.status === "sent" && attempt.provider_message_id !== null && options.provider !== null) {
    await store.transition(client, session, { to: "ringing", event: "recovered", reason: "journal_says_sent", context, patch: { provider: options.provider, provider_call_id: attempt.provider_message_id, comms_log_id: attempt.log_id } });
    return;
  }
  if (attempt !== null && attempt.status !== "failed") {
    await store.transition(client, session, { to: "unknown", event: mode === "live" ? "outcome_unknown" : "recovered", reason: "outcome_unknown", context });
    return;
  }
  if (options.rejected === true) {
    await store.transition(client, session, { to: "failed", event: "provider_rejected", reason: "provider_rejected", context, patch: { end_reason: "provider_rejected" } });
  } else if (mode === "live") {
    await store.transition(client, session, { to: "queued", event: "dispatch_denied", reason: "not_sent", context });
  } else {
    await store.transition(client, session, { to: "failed", event: "recovered", reason: "not_sent", context, patch: { end_reason: "not_sent" } });
  }
}

export interface OutboundDeps {
  readonly store: TelephonyStore;
  readonly comms: CommsStore;
  readonly graph: Pick<ConversationGraphService, "resolveIdentityByChannel" | "resolveIdentityByPhone" | "listChannelLinks" | "readIdentity">;
  readonly config: CommsConfig;
  readonly contentHasher: () => Promise<ContentHasher | null>;
  readonly adapter: TelephonyAdapter | null;
  readonly brakeClear: BrakeCheck;
  /** ALLE eierens tenants: et av dem sine numre er aldri en mottaker. */
  readonly ownerTenants: readonly string[];
  readonly marketing?: MarketingBasisPort;
  readonly warn?: (event: Record<string, unknown>) => void;
}

const funnelContext = (ctx: TelephonyContext): FunnelContext => ({ tenantId: ctx.tenantId, space: ctx.space as MemorySpace, actor: ctx.actor, source: "tool" });

function callRequest(requestId: string, accountRef: string, recipient: string, session: { purpose: string | null; purpose_basis: string | null; purpose_basis_note: string | null }, text: string): ParsedOutbound {
  const parsed = parseCallParams({
    request_id: requestId, channel: "phone", account_ref: accountRef, recipient, purpose: session.purpose, text,
    ...(session.purpose_basis !== null ? { purpose_basis: session.purpose_basis } : {}), ...(session.purpose_basis_note !== null ? { purpose_basis_note: session.purpose_basis_note } : {})
  });
  if (!parsed.ok) throw new PolicyDeniedError(`telephony_policy_denied:${parsed.code}`.slice(0, 120));
  return parsed.value;
}

/** Svaret for et anrop som allerede er forbi køen (aldri en ny ringing). */
function alreadyPlaced(session: SessionRow): { external_id: string; data: Record<string, JsonValue> } {
  if ((session.state === "ringing" || session.state === "active" || session.state === "completed") && session.provider_call_id !== null) {
    return { external_id: session.provider_call_id, data: { call_id: session.call_id, state: session.state, deduplicated: true } };
  }
  if (session.state === "unknown") throw new Error("outcome_unknown:telephony_call_unresolved");
  if (session.state === "dialing") throw new Error("outcome_unknown:telephony_call_in_flight");
  throw new PolicyDeniedError("telephony_call_not_queued");
}

export class OutboundService {
  constructor(private readonly deps: OutboundDeps) {}

  private callsEnabled(): boolean {
    const c = this.deps.config;
    return c.outbound && c.channels.has("phone") && c.calls;
  }

  /** `true` kun når bremsen BEVISELIG er av; en feil ved avlesningen regnes som på. */
  private async clear(): Promise<boolean> {
    try {
      return (await this.deps.brakeClear()) === true;
    } catch {
      return false;
    }
  }

  private funnel(adapters: AdapterMap): OutboundFunnel {
    const d = this.deps;
    return new OutboundFunnel({
      store: d.comms, graph: d.graph, adapters, config: d.config, clock: () => d.store.now(), contentHasher: d.contentHasher,
      ...(d.marketing !== undefined ? { marketing: d.marketing } : {}), ...(d.warn !== undefined ? { warn: d.warn } : {})
    });
  }

  private freshEvidence(evidence: MarketingEvidence | null): boolean {
    if (evidence === null || evidence.reservation_register !== "not_reserved" || evidence.prior_consent !== true) return false;
    const age = this.deps.store.now().getTime() - Date.parse(evidence.checked_at);
    return age >= -60_000 && age <= MARKETING_EVIDENCE_MAX_AGE_MS;
  }

  private async marketingEvidence(ctx: TelephonyContext, recipient: string): Promise<MarketingEvidence> {
    const port = this.deps.marketing ?? DEFAULT_MARKETING_PORT;
    const reservation = await port.reservationRegister(recipient, "phone").catch(() => "unverified" as const);
    const consent = await port.priorConsent(ctx.tenantId, ctx.space as MemorySpace, "phone", recipientHash(ctx.tenantId, "phone", recipient)).catch(() => false);
    if (reservation !== "not_reserved" || consent !== true) throw new PolicyDeniedError("telephony_marketing_check_failed");
    return { checked_at: this.deps.store.now().toISOString(), reservation_register: "not_reserved", prior_consent: true };
  }

  /** Er mottakeren et av eierens egne numre (hvilken som helst eier-tenant, hvilket som helst rom)? Jarvis ringer aldri seg selv. */
  private ownNumber(tenantId: string, e164: string): Promise<boolean> {
    const { store, ownerTenants } = this.deps;
    return store.txAllSpaces(tenantId, (client) => store.anyOwnerTenant(client, tenantId, ownerTenants, (owned) => store.isOwnNumber(client, owned, e164)));
  }

  private async activeNumber(client: Client, ctx: TelephonyContext, numberId: string): Promise<NumberRow> {
    const number = await this.deps.store.readNumber(client, ctx.tenantId, numberId, [ctx.space]);
    if (number === null || number.status !== "active") throw new PolicyDeniedError("telephony_number_not_active");
    return number;
  }

  private replay(existing: SessionRow, digest: string, ctx: TelephonyContext): { call: CallSessionView; deduplicated: true } {
    if (existing.request_digest !== digest || existing.memory_space_id !== ctx.space) throw new PolicyDeniedError("idempotency_key_collision");
    return { call: sessionView(existing), deduplicated: true };
  }

  /** Legg ett utgående anrop i kø. Ingen ringing her: `place` ringer, og kontrollerer alt på nytt. */
  async enqueue(ctx: TelephonyContext, input: EnqueueCallInput): Promise<{ call: CallSessionView; deduplicated: boolean }> {
    if (!this.callsEnabled()) throw new PolicyDeniedError("telephony_calls_not_enabled");
    if ((input.recipient === undefined) === (input.callback_of === undefined)) throw new PolicyDeniedError("telephony_recipient_or_callback_required");
    const hasher = await this.deps.contentHasher().catch(() => null);
    if (hasher === null) throw new PolicyDeniedError("telephony_policy_denied:content_hash_key_unavailable");
    const key = `out:${createHash("sha256").update(input.request_id, "utf8").digest("hex")}`;
    const digest = hasher.hmac("request", ctx.tenantId, JSON.stringify([
      "telephony-enqueue-v1", ctx.space, input.number_id, input.recipient ?? null, input.callback_of ?? null, input.purpose, input.purpose_basis ?? null, input.purpose_basis_note ?? null, input.text
    ]));

    const first = await this.deps.store.tx(ctx.tenantId, [ctx.space], async (client) => {
      const existing = await this.deps.store.findByIdempotencyKey(client, ctx.tenantId, key, [ctx.space]);
      if (existing !== null) return { replay: this.replay(existing, digest, ctx) } as const;
      const number = await this.activeNumber(client, ctx, input.number_id);
      let recipient: string;
      if (input.callback_of !== undefined) {
        const source = await this.deps.store.readSession(client, ctx.tenantId, input.callback_of, [ctx.space]);
        if (source === null || source.direction !== "inbound" || source.state !== "callback_pending") throw new PolicyDeniedError("telephony_callback_not_pending");
        if (source.remote_e164 === null) throw new PolicyDeniedError("telephony_callback_number_unknown");
        recipient = source.remote_e164;
      } else {
        const normalized = normalizeRecipient("phone", input.recipient);
        if (!normalized.ok) throw new PolicyDeniedError("telephony_recipient_invalid");
        recipient = normalized.value;
      }
      return { number, recipient } as const;
    });
    if ("replay" in first) return first.replay;
    const { number, recipient } = first;
    if (await this.ownNumber(ctx.tenantId, recipient)) throw new PolicyDeniedError("telephony_recipient_is_own_number");

    const policyInput = { purpose: input.purpose, purpose_basis: input.purpose_basis ?? null, purpose_basis_note: input.purpose_basis_note ?? null };
    const funnel = this.funnel({});
    const fctx = funnelContext(ctx);
    const evaluation = await funnel.evaluate(fctx, callRequest(`tel-enqueue-${key.slice(4, 36)}`, number.e164, recipient, policyInput, input.text));
    const blocking = evaluation.decision.denial_codes.filter((code) => !TIME_BOUND_CODES.has(code));
    if (blocking.length > 0) {
      await funnel.recordDenial(fctx, evaluation);
      throw new PolicyDeniedError(`telephony_policy_denied:${blocking.slice(0, 4).join(".")}`.slice(0, 120));
    }
    const contentSha256 = evaluation.content_sha256;
    if (contentSha256 === null) throw new PolicyDeniedError("telephony_policy_denied:content_hash_key_unavailable");
    const evidence = input.purpose === "marketing" ? await this.marketingEvidence(ctx, recipient) : undefined;
    const remoteHash = recipientHash(ctx.tenantId, "phone", recipient);

    // Alle rom: køtaket og «ett åpent anrop per mottaker» gjelder tenant-bredt. Raden skrives i eierens rom.
    return this.deps.store.txAllSpaces(ctx.tenantId, async (client) => {
      await this.deps.store.lock(client, ctx.tenantId, "queue");
      const again = await this.deps.store.findByIdempotencyKey(client, ctx.tenantId, key, TELEPHONY_SPACES);
      if (again !== null) return this.replay(again, digest, ctx);
      if ((await this.deps.store.countQueued(client, ctx.tenantId)) >= MAX_QUEUED_CALLS) throw new PolicyDeniedError("telephony_queue_full");
      if (await this.deps.store.hasOpenOutbound(client, ctx.tenantId, remoteHash)) throw new PolicyDeniedError("telephony_recipient_already_queued");
      const row = await this.deps.store.createSession(client, {
        tenant_id: ctx.tenantId, space: ctx.space, direction: "outbound", number_id: number.number_id, idempotency_key: key, request_digest: digest,
        remote_hash: remoteHash, remote_hint: recipientHint("phone", recipient), remote_e164: recipient, script: input.text, purpose: input.purpose,
        ...(input.purpose_basis !== undefined ? { purpose_basis: input.purpose_basis } : {}), ...(input.purpose_basis_note !== undefined ? { purpose_basis_note: input.purpose_basis_note } : {}),
        content_sha256: contentSha256, ...(evidence !== undefined ? { marketing_check: evidence } : {}), ...(input.callback_of !== undefined ? { callback_of: input.callback_of } : {}),
        expires_at: new Date(this.deps.store.now().getTime() + QUEUE_TTL_MS)
      }, { event_type: "enqueued", reason: "owner_request", context: ownerEvent(ctx) });
      return { call: sessionView(row), deduplicated: false };
    });
  }

  /** En køet tilbakeringing ringes bare mens kilden (den innkommende samtalen) fortsatt venter: avbrutt, utløpt eller utført kilde stopper den. Låsen holder kilden fast til kravet er committet. */
  private async sourcePending(client: Client, ctx: TelephonyContext, sourceId: string): Promise<boolean> {
    const source = await this.deps.store.lockSession(client, ctx.tenantId, sourceId, [ctx.space]);
    return source !== null && source.direction === "inbound" && source.state === "callback_pending";
  }

  /** Kontrollene som må holde for å ringe et køet anrop (brukt av preflight og av utsendelsen). */
  private async blockers(client: Client, ctx: TelephonyContext, session: SessionRow): Promise<{ codes: string[]; number: NumberRow | null }> {
    const codes: string[] = [];
    if (session.callback_of !== null && !(await this.sourcePending(client, ctx, session.callback_of))) codes.push("telephony_callback_not_pending");
    if (session.expires_at === null || session.expires_at.getTime() <= this.deps.store.now().getTime()) codes.push("telephony_call_expired");
    const number = await this.deps.store.readNumber(client, ctx.tenantId, session.number_id, [ctx.space]);
    if (number === null || number.status !== "active") codes.push("telephony_number_not_active");
    if (session.remote_e164 === null || session.script === null) codes.push("telephony_call_incomplete");
    if (session.purpose === "marketing" && !this.freshEvidence(session.marketing_check)) codes.push("telephony_marketing_check_stale");
    return { codes, number: codes.length === 0 ? number : null };
  }

  /** Fersk, ren lesing (preflight/readback for `place_call`): ville vi ringt akkurat nå? Aldri nummer eller manus i svaret. */
  async check(ctx: TelephonyContext, callId: string): Promise<Record<string, JsonValue>> {
    const read = await this.deps.store.tx(ctx.tenantId, [ctx.space], async (client) => {
      const session = await this.deps.store.readSession(client, ctx.tenantId, callId, [ctx.space]);
      if (session === null || session.direction !== "outbound") return null;
      return { session, ...(session.state === "queued" ? await this.blockers(client, ctx, session) : { codes: ["telephony_call_not_queued"], number: null }) };
    });
    if (read === null) return { exists: false, call_id: callId, allowed: false, denial_codes: ["telephony_call_not_found"] };
    const { session, number } = read;
    const codes = [...read.codes];
    if (!this.callsEnabled()) codes.push("telephony_calls_not_enabled");
    if (!(await this.clear())) codes.push("telephony_brake_active");
    if (this.deps.adapter === null) codes.push("telephony_provider_not_configured");
    if (session.remote_e164 !== null && (await this.ownNumber(ctx.tenantId, session.remote_e164))) codes.push("telephony_recipient_is_own_number");
    if (number !== null && session.remote_e164 !== null && session.script !== null) {
      const evaluation = await this.funnel({}).evaluate(funnelContext(ctx), callRequest(`tel-check-${callId}`, number.e164, session.remote_e164, session, session.script));
      codes.push(...evaluation.decision.denial_codes);
    }
    return {
      exists: true, call_id: callId, state: session.state, allowed: codes.length === 0, denial_codes: codes, channel: "phone", kind: "call", purpose: session.purpose,
      recipient: { hint: session.remote_hint ?? "ukjent" }
    };
  }

  /** Leverandør-credentialen for et køet anrop: avsendernummerets autoriserte konto i comms (ukjent = `null` = fail-closed). */
  async credentialRefFor(ctx: TelephonyContext, callId: string): Promise<string | null> {
    const number = await this.deps.store.tx(ctx.tenantId, [ctx.space], async (client) => {
      const session = await this.deps.store.readSession(client, ctx.tenantId, callId, [ctx.space]);
      return session === null ? null : this.deps.store.readNumber(client, ctx.tenantId, session.number_id, [ctx.space]);
    });
    if (number === null) return null;
    const account = await this.deps.comms.findActiveAccount(ctx.tenantId, ctx.space as MemorySpace, "phone", number.e164);
    return account === null ? null : PROVIDER_CREDENTIAL_REFS[account.provider];
  }

  /** Ring ETT køet anrop. Krever at alt fortsatt holder; kravet (`dialing`) committes før leverandøren kalles. */
  async place(ctx: TelephonyContext, callId: string, credential: string): Promise<{ external_id: string; data: Record<string, JsonValue> }> {
    if (!this.callsEnabled()) throw new PolicyDeniedError("telephony_calls_not_enabled");
    if (!(await this.clear())) throw new PolicyDeniedError("telephony_brake_active");
    const adapter = this.deps.adapter;
    if (adapter === null) throw new PolicyDeniedError("telephony_provider_not_configured");
    const target = await this.deps.store.tx(ctx.tenantId, [ctx.space], (client) => this.deps.store.readSession(client, ctx.tenantId, callId, [ctx.space]));
    if (target !== null && target.remote_e164 !== null && (await this.ownNumber(ctx.tenantId, target.remote_e164))) throw new PolicyDeniedError("telephony_recipient_is_own_number");

    const claim = await this.deps.store.tx(ctx.tenantId, [ctx.space], async (client) => {
      const session = await this.deps.store.lockSession(client, ctx.tenantId, callId, [ctx.space]);
      if (session === null || session.direction !== "outbound") throw new PolicyDeniedError("telephony_call_not_found");
      if (session.state !== "queued") return { placed: alreadyPlaced(session) } as const;
      const { codes, number } = await this.blockers(client, ctx, session);
      if (number === null) throw new PolicyDeniedError(codes[0] ?? "telephony_call_not_queued");
      const claimed = await this.deps.store.transition(client, session, { to: "dialing", event: "dispatch_started", reason: "owner_dispatch", context: ownerEvent(ctx) });
      return { claimed, number, recipient: session.remote_e164 as string, script: session.script as string } as const;
    });
    if ("placed" in claim) return claim.placed;

    const { claimed } = claim;
    const requestId = dialRequestId(callId, claimed.version);
    let result: ExecResult;
    try {
      const parsed = callRequest(requestId, claim.number.e164, claim.recipient, claimed, claim.script);
      result = await this.funnel(this.bridges(ctx, claimed, adapter)).execute(funnelContext(ctx), parsed, credential);
    } catch (err) {
      await this.settleAfterFailure(ctx, claimed, requestId, err).catch(() => this.deps.warn?.({ msg: "telephony_dispatch_settle_failed", call_id: callId }));
      throw err;
    }
    // Leverandøren HAR akseptert: feiler noe herfra, er utfallet ukjent (aldri «feilet», så ingen ny ringing).
    await afterAcceptedMutation("telephony_settle_failed", () => this.deps.store.tx(ctx.tenantId, [ctx.space], async (client) => {
      const current = await this.deps.store.lockSession(client, ctx.tenantId, callId, [ctx.space]);
      if (current === null || (current.state !== "dialing" && current.state !== "unknown")) {
        this.deps.warn?.({ msg: "telephony_dispatch_state_moved", call_id: callId });
        return;
      }
      await this.deps.store.transition(client, current, {
        to: "ringing", event: current.state === "dialing" ? "provider_accepted" : "recovered", reason: "provider_accepted", context: ownerEvent(ctx),
        patch: { provider: adapter.provider, provider_call_id: result.external_id, comms_log_id: String(result.data["log_id"]) }
      });
    }));
    return { external_id: result.external_id, data: { call_id: callId, state: "ringing", provider: adapter.provider, channel: "phone", ai_disclosure_applied: result.data["ai_disclosure_applied"] ?? null } };
  }

  private async settleAfterFailure(ctx: TelephonyContext, claimed: SessionRow, requestId: string, err: unknown): Promise<void> {
    const attempt = await this.deps.comms.findAttempt(ctx.tenantId, ctx.space as MemorySpace, requestId);
    await this.deps.store.tx(ctx.tenantId, [ctx.space], async (client) => {
      const current = await this.deps.store.lockSession(client, ctx.tenantId, claimed.call_id, [ctx.space]);
      if (current === null || current.state !== "dialing" || current.version !== claimed.version) return;
      await settleDialing(this.deps.store, client, current, attempt, { provider: this.deps.adapter?.provider ?? null, context: ownerEvent(ctx), mode: "live", rejected: err instanceof ProviderRejectedError });
    });
  }

  /** Funnelens adapterflate over telefoniporten: siste kontroll (brems, kravet fortsatt vårt) rett før ringingen. Alt som ikke beviselig feilet før sending er ukjent utfall. */
  private bridges(ctx: TelephonyContext, claimed: SessionRow, adapter: TelephonyAdapter): AdapterMap {
    const bridge = (provider: CommsProvider): ChannelAdapter => ({
      provider,
      send: async () => {
        throw new Error("telephony_adapter_send_not_supported");
      },
      call: async (target, credential) => {
        if (!(await this.clear())) throw new PolicyDeniedError("telephony_brake_active");
        // Kravet, avsendernummeret og (for en tilbakeringing) kilden leses på nytt i SAMME transaksjon rett før ringingen: det som er tilbakekalt eller avbrutt etter at kravet ble tatt ringer aldri.
        const fresh = await this.deps.store.tx(ctx.tenantId, [ctx.space], async (client) => ({
          session: await this.deps.store.readSession(client, ctx.tenantId, claimed.call_id, [ctx.space]),
          number: await this.deps.store.readNumber(client, ctx.tenantId, claimed.number_id, [ctx.space]),
          sourcePending: claimed.callback_of === null || (await this.sourcePending(client, ctx, claimed.callback_of))
        }));
        const current = fresh.session;
        if (current === null || current.state !== "dialing" || current.version !== claimed.version) throw new PolicyDeniedError("telephony_claim_lost");
        if (fresh.number === null || fresh.number.status !== "active") throw new PolicyDeniedError("telephony_number_not_active");
        if (!fresh.sourcePending) throw new PolicyDeniedError("telephony_callback_not_pending");
        try {
          const placed = await adapter.placeCall({ from: target.account_ref, to: target.recipient, script: target.script, idempotency_key: dialRequestId(claimed.call_id, claimed.version) }, credential);
          return { provider_message_id: placed.provider_call_id };
        } catch (err) {
          if (err instanceof TelephonyRejectedError) throw new ProviderRejectedError(provider, err.code);
          if (isProvenPreSendTransportError(err)) throw err;
          throw new Error("outcome_unknown:telephony_transport");
        }
      }
    });
    return { twilio: bridge("twilio"), telnyx: bridge("telnyx") };
  }
}
