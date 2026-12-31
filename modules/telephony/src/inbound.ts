/**
 * WP-JX5a L4/L6: INNKOMMENDE hendelser fra leverandøren. Rekkefølgen er fast og fail-closed: størrelse -> signatur -> form -> ruting. Tenant og minneområde avgjøres av nummeret som ble RINGT (aldri av
 * innringeren eller en modell). Innringer-ID kan forfalskes: identitetsoppslaget gir kun en konfidens til eieren og gir ALDRI tilgang til data (svaret er det samme for kjente og ukjente). Ytringer
 * klassifiseres av nødregelen og lagres aldri.
 */
import { createHmac } from "node:crypto";
import { isRelationshipEvidence, normalizeRecipient, recipientHash, recipientHint } from "@jarvis/comms";
import type { ConversationGraphService } from "@jarvis/conversation-graph";
import { assertOrgDirectWrite } from "@jarvis/core";
import { TELEPHONY_WEBHOOK_SECRET_REF, type Instruction, type ProviderEvent, type TelephonyAdapter, type WebhookRequest } from "./adapter.ts";
import { TELEPHONY_SPACES, isTerminalState, type CallState, type ResponseCode, type TelephonySpace } from "./contract.ts";
import { classifyUtterance } from "./emergency.ts";
import { TelephonyError } from "./errors.ts";
import { instructionsFor } from "./responses.ts";
import type { Client, Delivery, EventContext, NumberRow, SessionRow, TelephonyStore } from "./store.ts";

export const MAX_WEBHOOK_BYTES = 256 * 1024;
export const CALLBACK_TTL_MS = 14 * 24 * 60 * 60 * 1000;
/** Korteste godtatte signaturhemmelighet (samme gulv som innholds-pepperen): en kort nøkkel kan gjettes, og da kan hendelser forfalskes. */
export const MIN_WEBHOOK_SECRET_CHARS = 32;
const WEBHOOK_SESSION_ID = "telephony-webhook";

/** `true` KUN når nødbryteren beviselig er av. Alt annet (på eller uleselig) stopper automatikken. */
export type BrakeCheck = () => Promise<boolean>;

export interface InboundDeps {
  readonly store: TelephonyStore;
  readonly adapter: TelephonyAdapter;
  readonly graph: Pick<ConversationGraphService, "resolveIdentityByPhone" | "listChannelLinks">;
  readonly secrets: { get(ref: string): Promise<string | null | undefined> };
  readonly brakeClear: BrakeCheck;
  readonly tenants: readonly string[];
  readonly warn?: (event: Record<string, unknown>) => void;
}

export interface WebhookReply {
  readonly status: number;
  readonly content_type: string;
  readonly body: string;
}

type Identity = { identity_id: string | null; identity_confidence: "unknown" | "uncertain" | "matched" };
const UNKNOWN_CALLER: Identity = { identity_id: null, identity_confidence: "unknown" };

const errorReply = (status: number, code: string): WebhookReply => ({ status, content_type: "application/json", body: JSON.stringify({ error: code }) });

export class InboundService {
  constructor(private readonly deps: InboundDeps) {}

  async handle(request: WebhookRequest): Promise<WebhookReply> {
    if (request.rawBody.length > MAX_WEBHOOK_BYTES) return errorReply(413, "telephony_body_too_large");
    const secret = (await this.deps.secrets.get(TELEPHONY_WEBHOOK_SECRET_REF)) ?? "";
    if (secret.length < MIN_WEBHOOK_SECRET_CHARS) return errorReply(503, "telephony_not_configured");
    const { adapter, store } = this.deps;
    if (!adapter.verifyWebhook(request, secret, store.now())) return errorReply(401, "telephony_signature_invalid");
    const event = adapter.parseEvent(request.rawBody);
    if (event === null) return errorReply(400, "telephony_event_invalid");
    const hmac = createHmac("sha256", secret).update(request.rawBody).digest("hex");
    // L6: ved nødord får innringeren nødnumrene selv om ruting eller lagring svikter (DB, organisasjon uten skrivetilgang, konflikt, ukjent samtale). Teksten vurderes her og lagres aldri.
    const urgent = event.type === "speech" && classifyUtterance(event.utterance).emergency;
    try {
      const reply = event.type === "incoming_call" ? await this.incoming(event, hmac) : await this.followUp(event, hmac);
      return urgent && reply.status !== 200 ? this.emergencyFallback(reply.status) : reply;
    } catch (err) {
      if (urgent) return this.emergencyFallback(500);
      if (err instanceof TelephonyError) return errorReply(409, err.code);
      throw err;
    }
  }

  private emergencyFallback(status: number): WebhookReply {
    this.deps.warn?.({ msg: "telephony_emergency_not_recorded", status });
    return this.respond("emergency_callback", null);
  }

  private render(instructions: readonly Instruction[]): WebhookReply {
    return { status: 200, ...this.deps.adapter.renderInstructions(instructions) };
  }

  private respond(code: ResponseCode, transferTo: string | null): WebhookReply {
    return this.render(instructionsFor(code, transferTo));
  }

  private async clear(): Promise<boolean> {
    try {
      return await this.deps.brakeClear();
    } catch {
      return false;
    }
  }

  /** Leverandørens hendelser merkes med personen som registrerte nummeret (person + tenant på alt). */
  private context(number: NumberRow): EventContext {
    return { actor_kind: "provider", channel: "webhook", actor: { person_id: number.created_by_person_id, session_id: WEBHOOK_SESSION_ID } };
  }

  /** Nummeret som ble ringt avgjør tenant. Et ukjent nummer gir ingen spor. */
  private async route(e164: string): Promise<{ tenant: string; number: NumberRow } | null> {
    for (const tenant of this.deps.tenants) {
      const number = await this.deps.store.txAllSpaces(tenant, (client) => this.deps.store.findActiveNumberByE164(client, tenant, e164, TELEPHONY_SPACES));
      if (number !== null) return { tenant, number };
    }
    return null;
  }

  private async routeCall(providerCallId: string): Promise<{ tenant: string; session: SessionRow } | null> {
    for (const tenant of this.deps.tenants) {
      const session = await this.deps.store.txAllSpaces(tenant, (client) => this.deps.store.findByProviderCall(client, tenant, this.deps.adapter.provider, providerCallId, TELEPHONY_SPACES));
      if (session !== null) return { tenant, session };
    }
    return null;
  }

  /** Kun EKSAKT treff; «matched» krever en lenke som teller som relasjonsbevis. Alltid bare et hint: ingen data hentes for innringeren. */
  private async identify(tenant: string, space: TelephonySpace, e164: string): Promise<Identity> {
    try {
      const identity = await this.deps.graph.resolveIdentityByPhone(tenant, space, e164);
      if (identity === null) return UNKNOWN_CALLER;
      const links = await this.deps.graph.listChannelLinks(tenant, space, identity.identity_id);
      const strong = links.some((l) => l.status === "active" && l.channel_identifier === e164 && isRelationshipEvidence({ confidence: Number(l.confidence), match_method: String(l.match_method) }));
      return { identity_id: identity.identity_id, identity_confidence: strong ? "matched" : "uncertain" };
    } catch {
      return UNKNOWN_CALLER;
    }
  }

  /** Samme leveranse igjen = samme svar, ingen ny virkning. Et ANNET innhold under samme hendelses-id avvises. */
  private async replay(client: Client, tenant: string, space: TelephonySpace, eventId: string, hmac: string, clear: boolean): Promise<WebhookReply | null> {
    const { store, adapter } = this.deps;
    const prior = await store.findDelivery(client, tenant, adapter.provider, eventId);
    if (prior === null) return null;
    if (prior.payload_hmac !== hmac) return errorReply(409, "telephony_event_conflict");
    const session = await store.lockSession(client, tenant, prior.call_id, [space]);
    const number = session === null ? null : await store.readNumber(client, tenant, session.number_id, [session.memory_space_id]);
    // Samme regel som for en ny ytring: et tilbakekalt nummer (eller bremsen) gir aldri en ny overføringsinstruksjon, og med bremsen på startes ingen lytting.
    const code: ResponseCode = !clear && prior.response_code === "greet_gather" ? "brake_callback" : prior.response_code;
    return this.respond(code, clear && number?.status === "active" ? number.transfer_e164 : null);
  }

  private delivery(eventId: string, code: ResponseCode, hmac: string): Delivery {
    return { provider: this.deps.adapter.provider, provider_event_id: eventId, response_code: code, payload_hmac: hmac };
  }

  private expiry(): Date {
    return new Date(this.deps.store.now().getTime() + CALLBACK_TTL_MS);
  }

  private async incoming(event: Extract<ProviderEvent, { type: "incoming_call" }>, hmac: string): Promise<WebhookReply> {
    const { store, adapter } = this.deps;
    const route = await this.route(event.service_number);
    // Ukjent eller tilbakekalt nummer: legg på. Ingenting lagres om den som ringte.
    if (route === null) return this.render([{ kind: "hangup" }]);
    const { tenant } = route;
    await assertOrgDirectWrite(tenant, "telephony_webhook");
    const space = route.number.memory_space_id;
    const normalized = event.remote_number === null ? null : normalizeRecipient("phone", event.remote_number);
    const remote = normalized?.ok === true ? normalized.value : null;
    const identity = remote === null ? UNKNOWN_CALLER : await this.identify(tenant, space, remote);
    const clear = await this.clear();
    return store.tx(tenant, [space], async (client) => {
      await store.lock(client, tenant, `call:${adapter.provider}:${event.provider_call_id}`);
      const replayed = await this.replay(client, tenant, space, event.event_id, hmac, clear);
      if (replayed !== null) return replayed;
      // Samme anrop med ny hendelses-id: ingen ny virkning. Med bremsen på får innringeren brems-meldingen, ikke tausheten.
      if ((await store.findByProviderCall(client, tenant, adapter.provider, event.provider_call_id, [space])) !== null) return this.respond(clear ? "acknowledge" : "brake_callback", null);
      const found = await store.findActiveNumberByE164(client, tenant, event.service_number, [space]);
      if (found === null || found.memory_space_id !== space) return this.render([{ kind: "hangup" }]);
      await store.lock(client, tenant, `number:${found.number_id}`);
      // Tilbakekallingen tar samme lås: lest på nytt ETTER den, så et nummer som ble tilbakekalt mens vi ventet aldri tar imot.
      const number = await store.readNumber(client, tenant, found.number_id, [space]);
      if (number === null || number.status !== "active") return this.render([{ kind: "hangup" }]);
      const busy = await store.countActiveInbound(client, tenant, number.number_id);
      const context = this.context(number);
      let session = await store.createSession(
        client,
        {
          tenant_id: tenant, space, direction: "inbound", number_id: number.number_id, idempotency_key: `in:${adapter.provider}:${event.provider_call_id}`, provider: adapter.provider, provider_call_id: event.provider_call_id,
          ...(remote === null ? {} : { remote_hash: recipientHash(tenant, "phone", remote), remote_hint: recipientHint("phone", remote), remote_e164: remote }),
          identity_id: identity.identity_id, identity_confidence: identity.identity_confidence
        },
        { event_type: "received", reason: remote === null ? "caller_withheld" : "incoming", context }
      );
      if (!clear) {
        await store.transition(client, session, { to: "callback_pending", event: "callback_requested", reason: "brake_active", context, patch: { expires_at: this.expiry() }, delivery: this.delivery(event.event_id, "brake_callback", hmac) });
        return this.respond("brake_callback", null);
      }
      if (busy >= number.max_active_inbound) {
        session = await store.transition(client, session, { to: "overflow", event: "overflowed", reason: "capacity", context });
        const transfer = number.transfer_e164;
        const code: ResponseCode = transfer === null ? "overflow_callback" : "overflow_transfer";
        await store.transition(client, session, {
          to: transfer === null ? "callback_pending" : "transfer_pending", event: transfer === null ? "callback_requested" : "transfer_requested", reason: "capacity", context,
          ...(transfer === null ? { patch: { expires_at: this.expiry() } } : {}), delivery: this.delivery(event.event_id, code, hmac)
        });
        return this.respond(code, transfer);
      }
      await store.transition(client, session, { to: "active", event: "accepted", reason: "automated_greeting", context, delivery: this.delivery(event.event_id, "greet_gather", hmac) });
      return this.respond("greet_gather", null);
    });
  }

  private async followUp(event: Exclude<ProviderEvent, { type: "incoming_call" }>, hmac: string): Promise<WebhookReply> {
    const { store, adapter } = this.deps;
    const found = await this.routeCall(event.provider_call_id);
    if (found === null) return errorReply(404, "telephony_call_unknown");
    const { tenant } = found;
    await assertOrgDirectWrite(tenant, "telephony_webhook");
    const space = found.session.memory_space_id;
    // Ytringen vurderes FØR transaksjonen og forlater aldri denne funksjonen.
    const verdict = event.type === "speech" ? classifyUtterance(event.utterance) : null;
    const clear = await this.clear();
    return store.tx(tenant, [space], async (client) => {
      await store.lock(client, tenant, `call:${adapter.provider}:${event.provider_call_id}`);
      const replayed = await this.replay(client, tenant, space, event.event_id, hmac, clear);
      if (replayed !== null) return replayed;
      const session = await store.findByProviderCall(client, tenant, adapter.provider, event.provider_call_id, [space]);
      if (session === null) return errorReply(404, "telephony_call_unknown");
      const number = await store.readNumber(client, tenant, session.number_id, [space]);
      // Nummeret i hendelsen må være sesjonens eget: en hendelse kan aldri «flyttes» til et annet nummer (og dermed en annen tenant).
      if (number === null || number.e164 !== event.service_number) return errorReply(409, "telephony_number_mismatch");
      const context = this.context(number);
      if (event.type === "speech") return this.speech(client, session, number, verdict!, context, event.event_id, hmac, clear);
      if (event.type === "status") return this.status(client, session, event.status, context, event.event_id, hmac);
      return this.transferResult(client, session, event.result, context, event.event_id, hmac);
    });
  }

  private async speech(client: Client, session: SessionRow, number: NumberRow, verdict: ReturnType<typeof classifyUtterance>, context: EventContext, eventId: string, hmac: string, clear: boolean): Promise<WebhookReply> {
    const { store } = this.deps;
    const transfer = clear && number.status === "active" ? number.transfer_e164 : null;
    if (session.direction === "outbound") {
      // Vi ber aldri om tale i utgående samtaler; kommer det likevel nødord, sies nødnumrene og samtalen avsluttes.
      if (!verdict.emergency) return this.respond("goodbye", null);
      if (session.state === "ringing" || session.state === "active" || session.state === "unknown") {
        await store.transition(client, session, {
          to: session.state, event: "emergency_detected", reason: `emergency_${verdict.category}`, context, patch: { emergency: true, automation_stopped: true }, delivery: this.delivery(eventId, "emergency_callback", hmac)
        });
      }
      return this.respond("emergency_callback", null);
    }
    if (verdict.emergency) {
      if (isTerminalState(session.state)) return this.respond("emergency_callback", null);
      const to: CallState = session.state === "transfer_pending" || session.state === "callback_pending" ? session.state : transfer === null ? "callback_pending" : "transfer_pending";
      // Svaret må stemme med tilstanden: står samtalen i tilbakeringing (overføringen feilet), instrueres ingen ny overføring - resultatet av den ville blitt ignorert.
      const code: ResponseCode = transfer === null || to === "callback_pending" ? "emergency_callback" : "emergency_transfer";
      await store.transition(client, session, {
        to, event: "emergency_detected", reason: `emergency_${verdict.category}`, context,
        patch: { emergency: true, automation_stopped: true, ...(to === "callback_pending" && session.state !== "callback_pending" ? { expires_at: this.expiry() } : {}) },
        delivery: this.delivery(eventId, code, hmac)
      });
      return this.respond(code, transfer);
    }
    if (session.state !== "active") return this.respond("acknowledge", null);
    const code: ResponseCode = transfer === null ? "handoff_callback" : "handoff_transfer";
    await store.transition(client, session, {
      to: transfer === null ? "callback_pending" : "transfer_pending", event: transfer === null ? "callback_requested" : "transfer_requested", reason: "caller_request", context,
      ...(transfer === null ? { patch: { expires_at: this.expiry() } } : {}), delivery: this.delivery(eventId, code, hmac)
    });
    return this.respond(code, transfer);
  }

  private async status(client: Client, session: SessionRow, status: Extract<ProviderEvent, { type: "status" }>["status"], context: EventContext, eventId: string, hmac: string): Promise<WebhookReply> {
    const { store } = this.deps;
    const delivery = this.delivery(eventId, "acknowledge", hmac);
    const done = this.respond("acknowledge", null);
    if (isTerminalState(session.state) || status === "ringing") return done;
    if (session.direction === "inbound") {
      if (status === "answered" || session.state === "callback_pending") return done;
      // En avsluttet innkommende samtale som ikke ble overført er et ubesvart behov: tilbakeringing.
      await store.transition(client, session, { to: "callback_pending", event: status === "completed" ? "ended" : "failed", reason: `provider_${status}`, context, patch: { expires_at: this.expiry() }, delivery });
      return done;
    }
    if (status === "answered") {
      if (session.state === "ringing" || session.state === "unknown") await store.transition(client, session, { to: "active", event: "answered", reason: "provider_answered", context, delivery });
      return done;
    }
    if (session.state !== "ringing" && session.state !== "active" && session.state !== "unknown") return done;
    if (status === "completed") {
      await store.transition(client, session, { to: "completed", event: "ended", reason: "provider_completed", context, patch: { end_reason: "completed_normal" }, delivery });
      // En BESVART tilbakeringing avslutter den ventende tilbakeringingen den gjaldt (samme rom).
      if (session.state === "active" && session.callback_of !== null) await this.resolveCallback(client, session.tenant_id, session.memory_space_id, session.callback_of, context);
      return done;
    }
    const endReason = status === "busy" ? "busy" : status === "no_answer" ? "no_answer" : "provider_error";
    await store.transition(client, session, { to: "failed", event: "failed", reason: `provider_${status}`, context, patch: { end_reason: endReason }, delivery });
    return done;
  }

  private async resolveCallback(client: Client, tenantId: string, space: TelephonySpace, callId: string, context: EventContext): Promise<void> {
    const source = await this.deps.store.lockSession(client, tenantId, callId, [space]);
    if (source === null || source.direction !== "inbound" || source.state !== "callback_pending") return;
    await this.deps.store.transition(client, source, { to: "completed", event: "callback_resolved", reason: "callback_answered", context, patch: { end_reason: "callback_resolved" } });
  }

  private async transferResult(client: Client, session: SessionRow, result: "completed" | "failed", context: EventContext, eventId: string, hmac: string): Promise<WebhookReply> {
    const { store } = this.deps;
    const done = this.respond("acknowledge", null);
    if (session.direction !== "inbound" || session.state !== "transfer_pending") return done;
    const delivery = this.delivery(eventId, "acknowledge", hmac);
    if (result === "completed") {
      await store.transition(client, session, { to: "transferred", event: "transfer_completed", reason: "human_answered", context, patch: { end_reason: "transferred_to_human" }, delivery });
      return done;
    }
    // Innringeren er fortsatt på linja: svaret skal aldri være tomme instruksjoner, men nød- eller tilbakeringingsteksten med nødnummeret. Samme kode lagres, så en gjenspilling gir det samme.
    const code: ResponseCode = session.emergency ? "emergency_callback" : "handoff_callback";
    await store.transition(client, session, { to: "callback_pending", event: "transfer_failed", reason: "human_unavailable", context, patch: { expires_at: this.expiry() }, delivery: this.delivery(eventId, code, hmac) });
    return this.respond(code, null);
  }
}
